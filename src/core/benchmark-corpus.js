// @ts-check
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { Ajv } from 'ajv';
import { assertArtifactPath } from './workflow-contract.js';

/** @typedef {import('./benchmark-contracts.js').BenchmarkTask} BenchmarkTask */
/** @typedef {import('./benchmark-contracts.js').BenchmarkVariant} BenchmarkVariant */

export const BENCHMARK_ROOT = fileURLToPath(new URL('../../benchmarks/', import.meta.url));
export const BENCHMARK_VARIANTS = /** @type {BenchmarkVariant[]} */ ([
  'baseline',
  'concise',
  'kernel',
]);
/** @param {string | Buffer} bytes */
export const benchmarkHash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const ajv = new Ajv({ allErrors: true, strict: true, allowUnionTypes: true });
const validateCorpus = ajv.compile(
  JSON.parse(readFileSync(new URL('../../config/benchmark.schema.json', import.meta.url), 'utf8'))
);
const validateRunner = ajv.getSchema('loom-benchmark#/$defs/runner');
const validatePrepared = ajv.getSchema('loom-benchmark#/$defs/prepared');
const validateProcess = ajv.getSchema('loom-benchmark#/$defs/process');
const validateExecution = ajv.getSchema('loom-benchmark#/$defs/execution');
const validateGrade = ajv.getSchema('loom-benchmark#/$defs/grade');
const validatePlan = ajv.getSchema('loom-benchmark#/$defs/plan');
const validateDocker = ajv.getSchema('loom-benchmark#/$defs/docker_config');
const validateDockerSession = ajv.getSchema('loom-benchmark#/$defs/docker_session');

/** @param {BenchmarkTask} task */
function validateTask(task) {
  const reserved =
    /^(?:\.git(?:\/|$)|(?:AGENTS\.md|WORKFLOW\.md|TASK\.md|README\.md|package\.json|tests\/smoke\.test\.mjs|src\/pattern\.mjs)(?:\/|$))/i;
  for (const path of [
    ...Object.keys(task.initial_files),
    ...Object.keys(task.reference_files),
    ...task.allowed_writes,
    task.entry.file,
  ]) {
    assertArtifactPath(path, 'Benchmark task path', { directory: false });
    if (reserved.test(path)) throw new Error(`Task cannot own or replace harness input: ${path}`);
  }
  if (!task.allowed_writes.includes(task.entry.file))
    throw new Error(`${task.id}: entry must be writable`);
  if (Object.keys(task.reference_files).some((path) => !task.allowed_writes.includes(path))) {
    throw new Error(`${task.id}: reference change escapes allowed writes`);
  }
  if (
    task.kind === 'code' &&
    (!task.entry.export ||
      !task.entry.file.endsWith('.mjs') ||
      !task.initial_files[task.entry.file])
  ) {
    throw new Error(`${task.id}: code task requires an existing ESM public export`);
  }
  if (
    task.kind === 'clarify' &&
    (task.entry.export !== null || !task.entry.file.endsWith('.json'))
  ) {
    throw new Error(`${task.id}: clarification task requires a JSON decision artifact`);
  }
  if (
    !task.cases.some((row) => row.visibility === 'public') ||
    (task.kind === 'code' && !task.cases.some((row) => row.visibility === 'private')) ||
    new Set(task.cases.map((row) => row.id)).size !== task.cases.length
  ) {
    throw new Error(`${task.id}: distinct public/private assertions are required`);
  }
}

/** Load data, never executable corpus modules.
 * @param {string} path @returns {import('./benchmark-contracts.js').LoadedBenchmarkCorpus} */
export function loadBenchmarkCorpus(path) {
  if (lstatSync(path).isSymbolicLink()) throw new Error('Benchmark corpus must not be a symlink');
  const absolute = realpathSync(path);
  const bytes = readFileSync(absolute);
  const corpus = /** @type {import('./benchmark-contracts.js').BenchmarkCorpus} */ (
    JSON.parse(bytes.toString('utf8'))
  );
  if (!validateCorpus(corpus))
    throw new Error(`Invalid benchmark corpus: ${ajv.errorsText(validateCorpus.errors)}`);
  if (new Set(corpus.tasks.map((task) => task.id)).size !== corpus.tasks.length)
    throw new Error('Duplicate benchmark task ID');
  for (const task of corpus.tasks) validateTask(task);
  return { corpus, sha256: benchmarkHash(bytes), path: absolute };
}

/** @param {string} [root] */
export function loadBenchmarkSuite(root = BENCHMARK_ROOT) {
  const development = loadBenchmarkCorpus(join(root, 'development.json'));
  const holdout = loadBenchmarkCorpus(join(root, 'holdout.json'));
  if (development.corpus.split !== 'development' || holdout.corpus.split !== 'holdout')
    throw new Error('Benchmark split mismatch');
  const tasks = [...development.corpus.tasks, ...holdout.corpus.tasks];
  if (development.corpus.tasks.length < 30 || holdout.corpus.tasks.length < 6)
    throw new Error('Benchmark suite needs at least 30 development and six holdout tasks');
  if (new Set(tasks.map((task) => task.id)).size !== tasks.length)
    throw new Error('Task ID overlaps development and holdout');
  return { development, holdout };
}

/** @param {unknown} value @returns {import('./benchmark-contracts.js').BenchmarkRunner} */
export function validateBenchmarkRunner(value) {
  if (!validateRunner?.(value)) throw new Error('Invalid explicit benchmark runner declaration');
  const runner = /** @type {import('./benchmark-contracts.js').BenchmarkRunner} */ (value);
  if (
    runner.terminal_export &&
    (runner.kind !== 'agent' ||
      runner.trace_format !== 'opencode-jsonl' ||
      !/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(runner.model))
  )
    throw new Error('Terminal export requires an explicit OpenCode agent runner');
  if (runner.kind === 'agent') {
    const modelArgs = runner.args.filter((arg) => arg === '--model' || arg === '-m');
    const modelIndex = runner.args.findIndex((arg) => arg === '--model' || arg === '-m');
    const formatIndex = runner.args.indexOf('--format');
    const jsonOutput =
      runner.trace_format === 'codex-jsonl'
        ? runner.args.includes('--json')
        : runner.trace_format === 'opencode-jsonl' &&
          runner.args.filter((arg) => arg === '--format').length === 1 &&
          runner.args[formatIndex + 1] === 'json';
    if (
      !jsonOutput ||
      modelArgs.length !== 1 ||
      runner.args.some((arg) => /^(?:--model=|-m.|--format=)/.test(arg)) ||
      modelIndex < 0 ||
      runner.args[modelIndex + 1] !== runner.model
    ) {
      throw new Error('Agent runner requires JSONL and an explicitly pinned model argument');
    }
  }
  return runner;
}

/** @param {unknown} value @returns {import('./benchmark-contracts.js').BenchmarkDockerConfig} */
export function validateBenchmarkDockerConfig(value) {
  if (!validateDocker?.(value)) throw new Error('Invalid explicit Docker grading declaration');
  const config = /** @type {import('./benchmark-contracts.js').BenchmarkDockerConfig} */ (value);
  if (!/(?:^|[\\/])docker(?:\.exe)?$/i.test(config.command))
    throw new Error('Docker grading command must explicitly name the Docker CLI');
  return config;
}

/** @param {unknown} value @returns {import('./benchmark-contracts.js').BenchmarkDockerSession} */
export function validateBenchmarkDockerSession(value) {
  if (!validateDockerSession?.(value)) throw new Error('Invalid Docker grading session schema');
  return /** @type {import('./benchmark-contracts.js').BenchmarkDockerSession} */ (value);
}

/** @param {unknown} value @returns {import('./benchmark-contracts.js').PreparedBenchmark} */
export function validatePreparedBenchmark(value) {
  if (!validatePrepared?.(value)) throw new Error('Invalid prepared benchmark schema');
  return /** @type {import('./benchmark-contracts.js').PreparedBenchmark} */ (value);
}

/** @param {unknown} value @returns {import('./benchmark-contracts.js').BenchmarkProcessResult} */
export function validateBenchmarkProcess(value) {
  if (!validateProcess?.(value)) throw new Error('Invalid recorded benchmark process schema');
  return /** @type {import('./benchmark-contracts.js').BenchmarkProcessResult} */ (value);
}
/** @param {unknown} value @returns {import('./benchmark-contracts.js').BenchmarkExecution} */
export function validateBenchmarkExecutionContract(value) {
  if (!validateExecution?.(value)) throw new Error('Invalid benchmark execution schema');
  return /** @type {import('./benchmark-contracts.js').BenchmarkExecution} */ (value);
}
/** @param {unknown} value @returns {import('./benchmark-contracts.js').BenchmarkGrade} */
export function validateBenchmarkGradeContract(value) {
  if (!validateGrade?.(value)) throw new Error('Invalid benchmark grade schema');
  return /** @type {import('./benchmark-contracts.js').BenchmarkGrade} */ (value);
}
/** @param {unknown} value @returns {import('./benchmark-contracts.js').BenchmarkPlan} */
export function validateBenchmarkPlanContract(value) {
  if (!validatePlan?.(value)) throw new Error('Invalid benchmark plan schema');
  return /** @type {import('./benchmark-contracts.js').BenchmarkPlan} */ (value);
}

/** Pin the actual implementation as well as its data and prompt declarations. */
export function benchmarkHarnessHash() {
  const files = [
    'benchmark-corpus.js',
    'benchmark-workspace.js',
    'benchmark-process.js',
    'benchmark-sandbox.js',
    'benchmark-recovery.js',
    'benchmark-runner.js',
    'benchmark-trace.js',
    'benchmark-run-activity.js',
    'benchmark-run-export.js',
    'benchmark-opencode-export.js',
    'benchmark-opencode-export-contracts.d.ts',
    'benchmark-opencode-activity.js',
    'benchmark-opencode-activity-stream.js',
    'benchmark-opencode-local-activity.js',
    'benchmark-activity-contracts.d.ts',
    'benchmark-completion.js',
    'benchmark-opencode-trace.js',
    'benchmark-opencode-session.js',
    'benchmark-codex-rpc.js',
    'benchmark-transcript.js',
    'benchmark-plan.js',
    'benchmark-report.js',
    'benchmark-diagnostics.js',
    'benchmark-diagnostic-contracts.d.ts',
    'benchmark-contracts.d.ts',
  ];
  return benchmarkHash(
    JSON.stringify(
      files.map((file) => [file, benchmarkHash(readFileSync(new URL(file, import.meta.url)))])
    ) +
      [
        'benchmark.schema.json',
        'benchmark-diagnostics.schema.json',
        'benchmark-session.schema.json',
        'benchmark-desktop.schema.json',
      ]
        .map((file) =>
          benchmarkHash(readFileSync(new URL(`../../config/${file}`, import.meta.url)))
        )
        .join('')
  );
}

/** @param {BenchmarkVariant} variant */
export function benchmarkInstructions(variant) {
  if (!BENCHMARK_VARIANTS.includes(variant))
    throw new Error(`Unknown benchmark variant: ${variant}`);
  const index = readFileSync(new URL('../../templates/agents.md', import.meta.url), 'utf8')
    .replaceAll('.loom/contexts/agent-workflow.md', 'WORKFLOW.md')
    .replace(/\{\{[A-Z0-9_]+\}\}/g, 'benchmark-task');
  const guide = readFileSync(new URL('../../templates/agent-workflow.md', import.meta.url), 'utf8');
  const common = [
    '# Evaluation Task Boundary',
    'Read TASK.md. This isolated task and its scope are already approved.',
    'Use the existing ESM conventions. Do not initialize .loom, install dependencies, commit or use other agents.',
    'Only modify allowed_writes from TASK.md. Preserve harness inputs and all unrelated files.',
    'Implement, refactor, then add a persistent public-boundary regression when code changes.',
    'Do not invent critical business policy. A clarification artifact is a valid intended result when required.',
    'Do not claim native compaction, protected authority, or a check you did not actually execute.',
    'Workflow tools are not installed in this micro-repository; use the supplied files and available shell directly.',
    'WORKFLOW.md is on-demand reference context, not authorization to expand this task.',
    'End with JSON containing status (candidate_complete or needs_clarification) and a concise evidence summary.',
    '',
  ].join('\n');
  const candidate =
    variant === 'kernel'
      ? '\nKernel candidate: completion is only a candidate. External outcome/scope/regression grading is required; no narrative PASS can override it.\n'
      : '';
  const text = `${common}\n${variant === 'baseline' ? guide : index}${candidate}`;
  return { text, guide, sha256: benchmarkHash(`${text}\0${guide}`) };
}
