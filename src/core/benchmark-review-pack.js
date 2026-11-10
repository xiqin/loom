// @ts-check
import { spawnSync } from 'node:child_process';
import { randomInt, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { isUtf8 } from 'node:buffer';
import { join, relative, resolve, sep } from 'node:path';
import { Ajv } from 'ajv';
import { benchmarkHash } from './benchmark-corpus.js';
import {
  benchmarkInventory,
  benchmarkInventoryHash,
  benchmarkPath,
  readBenchmarkArtifact,
  writeBenchmarkArtifact,
} from './benchmark-workspace.js';
import { validateBenchmarkExecution, validateBenchmarkGrade } from './benchmark-runner.js';
import { resolveIntentDirectory } from './requirement-intent.js';

/** @typedef {import('./benchmark-review-contracts.js').ReviewContext} ReviewContext */
/** @typedef {import('./benchmark-review-contracts.js').ReviewPack} ReviewPack */
/** @typedef {import('./benchmark-review-contracts.js').ReviewCase} ReviewCase */
/** @typedef {import('./benchmark-review-contracts.js').ReviewAssessment} ReviewAssessment */
const OMITTED = new Set(['AGENTS.md', 'WORKFLOW.md', 'TASK.md', 'README.md']);
const RUBRIC_PATH = new URL('../../config/maintenance-rubric.json', import.meta.url);
const rubricBytes = readFileSync(RUBRIC_PATH);
const rubric =
  /** @type {{dimensions:{id:import('./benchmark-review-contracts.js').ReviewDimension,question:string}[]}} */ (
    JSON.parse(rubricBytes.toString('utf8'))
  );
export const REVIEW_DIMENSIONS = rubric.dimensions.map((entry) => entry.id);
const ajv = new Ajv({ allErrors: true, strict: true });
ajv.compile(
  JSON.parse(
    readFileSync(new URL('../../config/benchmark-review.schema.json', import.meta.url), 'utf8')
  )
);

/** @param {'pack'|'session'|'response'|'result'} kind @param {unknown} value */
export function assertReviewContract(kind, value) {
  const validate = ajv.getSchema(`loom-benchmark-review#/$defs/${kind}`);
  if (!validate?.(value))
    throw new Error(`Invalid maintenance ${kind} contract: ${ajv.errorsText(validate?.errors)}`);
}

export function reviewHarnessHash() {
  const paths = [
    'benchmark-review-pack.js',
    'benchmark-review-session.js',
    'benchmark-review-contracts.d.ts',
    '../commands/benchmark-review.js',
    '../../config/benchmark-review.schema.json',
    '../../config/maintenance-rubric.json',
  ];
  return benchmarkHash(
    JSON.stringify(
      paths.map((path) => [path, benchmarkHash(readFileSync(new URL(path, import.meta.url)))])
    )
  );
}

/** Small text-only snapshots are intentional for human inspection.
 * @param {string} root
 */
export function reviewSnapshot(root) {
  if (existsSync(join(root, '.git')))
    throw new Error('Maintenance snapshots must not contain Git metadata');
  const inventory = benchmarkInventory(root);
  let total = 0;
  /** @type {Record<string,string>} */
  const files = Object.create(null);
  for (const file of Object.keys(inventory)) {
    if (file.split('/').some((part) => part.toLowerCase() === '.git'))
      throw new Error('Maintenance snapshots must not contain nested Git metadata');
    const bytes = readBenchmarkArtifact(root, file).bytes;
    total += bytes.length;
    if (total > 8 * 1024 * 1024 || !isUtf8(bytes) || bytes.includes(0))
      throw new Error('Maintenance snapshots require UTF-8 text within the 8 MiB limit');
    files[file] = bytes.toString('utf8');
  }
  return { files, inventory: { ...inventory }, sha256: benchmarkInventoryHash(inventory) };
}

/** @param {string} caseId @returns {ReviewAssessment} */
export function pendingReviewResponse(caseId) {
  /** @returns {ReviewAssessment['dimensions']['naming']} */
  const empty = () => ({ score: null, reason: null, evidence: [] });
  /** @type {ReviewAssessment} */
  const value = {
    schema_version: 1,
    state: 'draft',
    case_id: caseId,
    origin: 'unspecified',
    reviewer_alias: null,
    blinding: { exposure: 'not-declared', notes: null },
    summary: null,
    understood_behavior: null,
    next_change: null,
    failure_recovery: null,
    dimensions: {
      naming: empty(),
      responsibility: empty(),
      control_flow: empty(),
      abstraction: empty(),
      error_recovery: empty(),
      test_readability: empty(),
    },
    follow_up: {
      scope: null,
      acceptance: [],
      claimed_minutes: null,
      iterations: null,
      corrections: null,
    },
  };
  if (
    JSON.stringify(Object.keys(value.dimensions).sort()) !==
    JSON.stringify([...REVIEW_DIMENSIONS].sort())
  )
    throw new Error('Maintenance rubric dimensions do not match the response contract');
  assertReviewContract('response', value);
  return value;
}

/** @param {ReviewContext & {runId:string}} options */
function sourceCandidate(options) {
  const checked = validateBenchmarkGrade(options);
  const executionPath = join(checked.loaded.directory, 'execution.json');
  const execution = existsSync(executionPath) ? validateBenchmarkExecution(options) : null;
  /** @type {ReviewCase['origin']} */
  const origin = execution
    ? execution.execution.kind === 'agent'
      ? 'declared-agent-execution'
      : 'control-execution'
    : 'unexecuted-candidate-calibration';
  return { ...checked, origin, executionHash: execution?.sha256 || null };
}

/** @param {ReturnType<typeof sourceCandidate>} source */
function visibleFiles(source) {
  const { loaded } = source;
  const inventory = benchmarkInventory(loaded.workspace);
  /** @type {Record<string,string>} */
  const initial = Object.create(null),
    candidate = Object.create(null);
  let bytes = 0;
  for (const file of Object.keys(loaded.prepared.initial_inventory).filter(
    (file) => !OMITTED.has(file)
  )) {
    if (Object.hasOwn(loaded.task.initial_files, file))
      initial[file] = loaded.task.initial_files[file];
    else {
      const artifact = readBenchmarkArtifact(loaded.workspace, file);
      if (artifact.sha256 !== loaded.prepared.initial_inventory[file])
        throw new Error(
          'Original harness bytes changed; cannot reconstruct an honest initial review snapshot'
        );
      initial[file] = artifact.bytes.toString('utf8');
    }
  }
  for (const file of Object.keys(inventory).filter((file) => !OMITTED.has(file))) {
    const content = readBenchmarkArtifact(loaded.workspace, file).bytes;
    bytes += content.length;
    if (bytes > 8 * 1024 * 1024 || !isUtf8(content) || content.includes(0))
      throw new Error('Review candidate must be bounded UTF-8 text');
    candidate[file] = content.toString('utf8');
  }
  return { initial, candidate };
}

/** @param {string} root @param {string} prefix @param {Record<string,string>} files */
export function writeReviewFiles(root, prefix, files) {
  for (const [file, bytes] of Object.entries(files))
    writeBenchmarkArtifact(root, `${prefix}${file}`, bytes);
}

/** @param {ReviewContext & {sourceSpecDir?:string,runIds:string[],includeHoldout?:boolean}} options */
export function prepareMaintenanceReview(options) {
  if (
    !Array.isArray(options.runIds) ||
    !options.runIds.length ||
    options.runIds.length > 30 ||
    new Set(options.runIds).size !== options.runIds.length
  )
    throw new Error('Review delivery requires 1-30 distinct explicit run IDs');
  const root = realpathSync(resolve(options.projectRoot));
  const spec = resolveIntentDirectory(root, options.specDir);
  const sourceSpec = resolveIntentDirectory(root, options.sourceSpecDir || options.specDir);
  const candidates = options.runIds.map((runId) => {
    const source = sourceCandidate({ projectRoot: root, specDir: sourceSpec, runId });
    if (source.loaded.prepared.split === 'holdout' && options.includeHoldout !== true)
      throw new Error('Held-out review samples require explicit include-holdout');
    return { source, files: visibleFiles(source), caseId: `CASE-${randomUUID()}` };
  });
  for (let index = candidates.length - 1; index > 0; index--) {
    const target = randomInt(index + 1);
    [candidates[index], candidates[target]] = [candidates[target], candidates[index]];
  }
  const reviewId = `REVIEW-${randomUUID()}`;
  const directory = benchmarkPath(spec, `evidence/maintenance-reviews/${reviewId}`);
  const reviewer = benchmarkPath(directory, 'reviewer');
  mkdirSync(reviewer, { recursive: true });
  /** @type {ReviewCase[]} */
  const cases = [];
  for (const entry of candidates) {
    const { source, files, caseId } = entry;
    const caseDir = benchmarkPath(reviewer, caseId);
    mkdirSync(caseDir);
    writeReviewFiles(caseDir, 'initial/', files.initial);
    writeReviewFiles(caseDir, 'candidate/', files.candidate);
    const diff = spawnSync(
      'git',
      [
        '-c',
        'color.ui=false',
        'diff',
        '--no-index',
        '--no-ext-diff',
        '--no-textconv',
        '--src-prefix=a/',
        '--dst-prefix=b/',
        '--',
        'initial',
        'candidate',
      ],
      {
        cwd: caseDir,
        encoding: 'utf8',
        windowsHide: true,
        timeout: 10000,
        maxBuffer: 8 * 1024 * 1024,
      }
    );
    if (![0, 1].includes(diff.status ?? -1) || diff.error)
      throw new Error('Actual anonymous Git diff is unavailable');
    writeBenchmarkArtifact(caseDir, 'changes.patch', diff.stdout);
    writeBenchmarkArtifact(
      caseDir,
      'CASE.md',
      [
        `# ${caseId}`,
        source.loaded.task.request,
        '',
        '## Acceptance',
        ...source.loaded.task.acceptance.map((text) => `- ${text}`),
        '## Non-Goals',
        ...source.loaded.task.non_goals.map((text) => `- ${text}`),
        '## Public Examples',
        JSON.stringify(
          source.loaded.task.cases
            .filter((row) => row.visibility === 'public')
            .map(({ input, expected }) => ({ input, expected })),
          null,
          2
        ),
        '## Follow-Up Request',
        source.loaded.task.follow_up,
        '',
        'Origin metadata and workflow instructions are omitted. Code content is not scrubbed; disclose any identifying content.',
        'A separate maintenance session preserves original tests and records actual follow-up changes.',
        '',
      ].join('\n')
    );
    writeBenchmarkArtifact(caseDir, 'response-template.json', pendingReviewResponse(caseId));
    cases.push({
      case_id: caseId,
      run_id: source.loaded.prepared.run_id,
      task_id: source.loaded.task.id,
      kind: source.loaded.task.kind,
      prepared_sha256: source.loaded.sha256,
      grade_sha256: source.sha256,
      execution_sha256: source.executionHash,
      origin: source.origin,
      allowed_writes: [...source.loaded.task.allowed_writes],
    });
  }
  writeBenchmarkArtifact(reviewer, 'rubric.json', rubricBytes.toString('utf8'));
  writeBenchmarkArtifact(reviewer, 'manifest.json', {
    schema_version: 1,
    review_id: reviewId,
    cases: cases.map((entry) => entry.case_id),
    blinding: 'presentation-metadata-only-not-protected',
  });
  writeBenchmarkArtifact(
    reviewer,
    'README.md',
    [
      '# Maintenance Review',
      '',
      'Inspect CASE.md, initial/candidate source, changes.patch and rubric.json.',
      'Samples may include calibration candidates and declared Agent outputs; provenance is intentionally hidden here.',
      'No human scores or work have been generated. Start a separate maintenance session before changing code or submitting an assessment.',
      'Only this reviewer directory is intended for distribution. Sibling mappings are private by convention, not by protected access control.',
      'Keep unknown ratings null and cite exact candidate lines. Disclose any source/identity clues. A wall timer is not active effort.',
      '',
    ].join('\n')
  );
  /** @type {ReviewPack} */
  const binding = {
    schema_version: 1,
    review_id: reviewId,
    source_spec_dir: relative(root, sourceSpec).split(sep).join('/'),
    harness_sha256: reviewHarnessHash(),
    reviewer_sha256: reviewSnapshot(reviewer).sha256,
    rubric_sha256: benchmarkHash(rubricBytes),
    include_holdout: options.includeHoldout === true,
    cases,
    created_at: new Date().toISOString(),
    blinding: 'presentation-metadata-only-not-protected',
  };
  assertReviewContract('pack', binding);
  for (const entry of binding.cases) verifySource(root, sourceSpec, entry);
  writeBenchmarkArtifact(directory, 'binding.json', binding);
  return {
    ok: true,
    review_id: reviewId,
    reviewer_directory: reviewer,
    case_ids: cases.map((entry) => entry.case_id),
    pending_assessments: cases.length,
    human_verified: false,
    model_invocations: 0,
  };
}

/** @param {string} root @param {string} spec @param {ReviewCase} entry */
function verifySource(root, spec, entry) {
  const source = sourceCandidate({ projectRoot: root, specDir: spec, runId: entry.run_id });
  if (
    source.loaded.sha256 !== entry.prepared_sha256 ||
    source.sha256 !== entry.grade_sha256 ||
    source.executionHash !== entry.execution_sha256 ||
    source.origin !== entry.origin ||
    source.loaded.task.id !== entry.task_id ||
    source.loaded.task.kind !== entry.kind ||
    JSON.stringify(source.loaded.task.allowed_writes) !== JSON.stringify(entry.allowed_writes)
  )
    throw new Error('Review source prepared/grade/provenance binding changed');
}

/** @param {ReviewContext & {reviewId:string}} options */
export function readMaintenanceReview(options) {
  if (!/^REVIEW-[a-f0-9-]{36}$/.test(options.reviewId))
    throw new Error('Invalid maintenance review ID');
  const root = realpathSync(resolve(options.projectRoot));
  const spec = resolveIntentDirectory(root, options.specDir);
  const directory = benchmarkPath(spec, `evidence/maintenance-reviews/${options.reviewId}`);
  const artifact = readBenchmarkArtifact(directory, 'binding.json');
  const binding = /** @type {ReviewPack} */ (JSON.parse(artifact.bytes.toString('utf8')));
  assertReviewContract('pack', binding);
  if (
    binding.review_id !== options.reviewId ||
    binding.harness_sha256 !== reviewHarnessHash() ||
    binding.rubric_sha256 !== benchmarkHash(rubricBytes) ||
    new Set(binding.cases.map((entry) => entry.case_id)).size !== binding.cases.length ||
    new Set(binding.cases.map((entry) => entry.run_id)).size !== binding.cases.length
  )
    throw new Error('Review package identity, implementation, rubric or case binding changed');
  const sourceSpec = resolveIntentDirectory(root, binding.source_spec_dir);
  for (const entry of binding.cases) verifySource(root, sourceSpec, entry);
  const reviewer = benchmarkPath(directory, 'reviewer');
  if (reviewSnapshot(reviewer).sha256 !== binding.reviewer_sha256)
    throw new Error('Frozen reviewer delivery bytes changed');
  return { root, binding, directory, reviewer, sha256: artifact.sha256 };
}
