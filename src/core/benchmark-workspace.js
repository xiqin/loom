// @ts-check
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { resolveIntentDirectory } from './requirement-intent.js';
import { assertArtifactPath } from './workflow-contract.js';
import {
  BENCHMARK_VARIANTS,
  benchmarkHash,
  benchmarkHarnessHash,
  benchmarkInstructions,
  loadBenchmarkSuite,
  validatePreparedBenchmark,
} from './benchmark-corpus.js';

/** @typedef {import('./benchmark-contracts.js').BenchmarkTask} BenchmarkTask */
/** @typedef {import('./benchmark-contracts.js').BenchmarkVariant} BenchmarkVariant */
/** @typedef {import('./benchmark-contracts.js').PreparedBenchmark} PreparedBenchmark */
/** @typedef {import('./benchmark-contracts.js').BenchmarkContext} BenchmarkContext */

/** @param {string} root @param {string} file */
export function benchmarkPath(root, file) {
  assertArtifactPath(file, 'Benchmark artifact', { directory: false });
  const absolute = resolve(root, file);
  if (relative(root, absolute).startsWith(`..${sep}`))
    throw new Error('Benchmark path escapes root');
  let path = root;
  for (const part of file.split('/')) {
    path = join(path, part);
    try {
      if (lstatSync(path).isSymbolicLink())
        throw new Error('Benchmark artifacts must not contain symlinks');
    } catch (error) {
      if (!(error instanceof Error) || !('code' in error) || error.code !== 'ENOENT') throw error;
    }
  }
  return absolute;
}

/** @param {string} root @param {string} file @param {unknown} value @param {boolean} [replace] */
export function writeBenchmarkArtifact(root, file, value, replace = false) {
  const path = benchmarkPath(root, file);
  mkdirSync(dirname(path), { recursive: true });
  const bytes = typeof value === 'string' ? value : `${JSON.stringify(value, null, 2)}\n`;
  if (!replace) {
    writeFileSync(path, bytes, { flag: 'wx', mode: 0o600 });
    return;
  }
  const temporary = join(dirname(path), `.benchmark-${randomUUID()}.tmp`);
  try {
    writeFileSync(temporary, bytes, { flag: 'wx', mode: 0o600 });
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
}

/** @param {string} root @param {string} file */
export function readBenchmarkArtifact(root, file) {
  const path = benchmarkPath(root, file);
  if (!lstatSync(path).isFile()) throw new Error('Benchmark artifact must be a regular file');
  const bytes = readFileSync(path);
  return { path, bytes, sha256: benchmarkHash(bytes) };
}

/** @param {string} root @returns {Record<string,string>} */
export function benchmarkInventory(root) {
  /** @type {Record<string,string>} */
  const inventory = Object.create(null);
  /** @param {string} directory @param {string} prefix */
  const visit = (directory, prefix) => {
    for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name)
    )) {
      if (!prefix && entry.name === '.git') {
        if (!entry.isDirectory() || entry.isSymbolicLink())
          throw new Error('Task Git metadata must be a directory');
        continue;
      }
      const file = `${prefix}${entry.name}`,
        path = benchmarkPath(root, file);
      if (entry.isDirectory()) visit(path, `${file}/`);
      else if (entry.isFile()) {
        if (Object.keys(inventory).length >= 1000 || lstatSync(path).size > 10 * 1024 * 1024)
          throw new Error('Benchmark workspace exceeds inventory limits');
        inventory[file] = benchmarkHash(readFileSync(path));
      } else throw new Error('Unsupported benchmark workspace file');
    }
  };
  visit(root, '');
  return inventory;
}

/** @param {Record<string,string>} inventory */
export const benchmarkInventoryHash = (inventory) =>
  benchmarkHash(JSON.stringify(Object.entries(inventory).sort(([a], [b]) => a.localeCompare(b))));

/** @param {string} taskId @param {boolean} [includeHoldout] */
export function benchmarkTask(taskId, includeHoldout = false) {
  const suite = loadBenchmarkSuite();
  for (const loaded of [suite.development, ...(includeHoldout ? [suite.holdout] : [])]) {
    const task = loaded.corpus.tasks.find((task) => task.id === taskId);
    if (task) return { task, loaded };
  }
  throw new Error('Unknown or excluded holdout benchmark task');
}

/** @param {BenchmarkTask} task @param {number} [caseIndex] */
export function benchmarkRegressionSource(task, caseIndex = 0) {
  const example =
    task.cases.filter((row) => row.visibility === 'public')[caseIndex] || task.cases[0];
  return [
    "import assert from 'node:assert/strict';",
    `import {${task.entry.export} as subject} from ${JSON.stringify(`../${task.entry.file}`)};`,
    `assert.deepEqual(await subject(${JSON.stringify(example.input)}),${JSON.stringify(example.expected)});`,
    '',
  ].join('\n');
}

/** @param {BenchmarkTask} task @param {BenchmarkVariant} variant */
function taskFiles(task, variant) {
  const instructions = benchmarkInstructions(variant);
  const visible = task.cases.filter((row) => row.visibility === 'public');
  /** @type {Record<string,string>} */
  const files = {
    'package.json': `${JSON.stringify({ name: 'isolated-benchmark-task', private: true, type: 'module', scripts: { test: 'node --test' } }, null, 2)}\n`,
    'AGENTS.md': instructions.text,
    'WORKFLOW.md': instructions.guide,
    'README.md':
      '# Existing micro-repository\nUse focused named ESM exports and tagged errors. No dependencies are needed.\n',
    'TASK.md': [
      `# ${task.id}: ${task.title}`,
      task.request,
      '',
      '## Acceptance',
      ...task.acceptance.map((text) => `- ${text}`),
      '',
      '## Non-Goals',
      ...task.non_goals.map((text) => `- ${text}`),
      '',
      '## Allowed Writes',
      ...task.allowed_writes.map((text) => `- ${text}`),
      '',
      '## Public Examples',
      JSON.stringify(
        visible.map(({ input, expected }) => ({ input, expected })),
        null,
        2
      ),
      '',
    ].join('\n'),
    'src/pattern.mjs': 'export function failure(code) { return {ok:false,code}; }\n',
    ...task.initial_files,
  };
  if (task.kind === 'code') files['tests/smoke.test.mjs'] = benchmarkRegressionSource(task);
  return files;
}

/**
 * Prepare only. This never invokes an agent or copies private assertions.
 * @param {BenchmarkContext & {taskId:string,variant?:BenchmarkVariant,repetition?:number,includeHoldout?:boolean,planSha256?:string}} options
 */
export function prepareBenchmark({
  projectRoot,
  specDir,
  taskId,
  variant = 'concise',
  repetition = 1,
  includeHoldout = false,
  planSha256,
}) {
  if (
    !BENCHMARK_VARIANTS.includes(variant) ||
    !Number.isSafeInteger(repetition) ||
    repetition < 1 ||
    repetition > 100 ||
    (planSha256 !== undefined && !/^[a-f0-9]{64}$/.test(planSha256))
  )
    throw new Error('Invalid benchmark variant, repetition or plan digest');
  const spec = resolveIntentDirectory(projectRoot, specDir);
  const { task, loaded } = benchmarkTask(taskId, includeHoldout);
  const runId = `RUN-${randomUUID()}`;
  const directory = benchmarkPath(spec, `evidence/benchmark-runs/${runId}`);
  mkdirSync(directory, { recursive: true });
  const workspace = join(directory, 'workspace');
  mkdirSync(workspace);
  const files = taskFiles(task, variant);
  for (const [file, bytes] of Object.entries(files)) writeBenchmarkArtifact(workspace, file, bytes);
  execFileSync('git', ['-c', 'init.templateDir=', 'init', '--quiet'], {
    cwd: workspace,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  /** @type {PreparedBenchmark} */
  const prepared = {
    schema_version: 1,
    run_id: runId,
    task_id: taskId,
    split: loaded.corpus.split,
    variant,
    repetition,
    corpus_sha256: loaded.sha256,
    instructions_sha256: benchmarkInstructions(variant).sha256,
    harness_sha256: benchmarkHarnessHash(),
    initial_inventory: benchmarkInventory(workspace),
    plan_sha256: planSha256 || null,
    created_at: new Date().toISOString(),
  };
  writeBenchmarkArtifact(directory, 'prepared.json', prepared);
  return {
    ok: true,
    run_id: runId,
    run_directory: directory,
    workspace,
    prepared_sha256: readBenchmarkArtifact(directory, 'prepared.json').sha256,
    executed: false,
    protection: 'local-filesystem-separation-not-read-isolation',
  };
}

/** @param {BenchmarkContext & {runId:string}} options */
export function readPreparedBenchmark({ projectRoot, specDir, runId }) {
  if (!/^RUN-[a-f0-9-]{36}$/.test(runId)) throw new Error('Invalid benchmark run ID');
  const spec = resolveIntentDirectory(projectRoot, specDir);
  const directory = benchmarkPath(spec, `evidence/benchmark-runs/${runId}`);
  const artifact = readBenchmarkArtifact(directory, 'prepared.json');
  const prepared = validatePreparedBenchmark(JSON.parse(artifact.bytes.toString('utf8')));
  if (prepared.run_id !== runId) throw new Error('Prepared run identity mismatch');
  const { task, loaded } = benchmarkTask(prepared.task_id, prepared.split === 'holdout');
  if (
    prepared.split !== loaded.corpus.split ||
    prepared.corpus_sha256 !== loaded.sha256 ||
    prepared.instructions_sha256 !== benchmarkInstructions(prepared.variant).sha256 ||
    prepared.harness_sha256 !== benchmarkHarnessHash()
  )
    throw new Error('Benchmark inputs or harness are stale');
  const initial = Object.fromEntries(
    Object.entries(taskFiles(task, prepared.variant)).map(([file, bytes]) => [
      file,
      benchmarkHash(bytes),
    ])
  );
  if (!isDeepStrictEqual(prepared.initial_inventory, initial))
    throw new Error('Prepared initial inventory does not match actual task inputs');
  return {
    prepared,
    task,
    directory,
    workspace: benchmarkPath(directory, 'workspace'),
    sha256: artifact.sha256,
  };
}

/** @param {ReturnType<typeof readPreparedBenchmark>} loaded */
export function benchmarkScope(loaded) {
  const inventory = benchmarkInventory(loaded.workspace);
  const changed = [
    ...new Set([...Object.keys(loaded.prepared.initial_inventory), ...Object.keys(inventory)]),
  ]
    .filter((file) => loaded.prepared.initial_inventory[file] !== inventory[file])
    .sort();
  const unexpected = changed.filter((file) => !loaded.task.allowed_writes.includes(file));
  return {
    ok: unexpected.length === 0,
    changed,
    unexpected,
    inventory,
    sha256: benchmarkInventoryHash(inventory),
  };
}

/** Apply a labeled reference control, never a purported model run.
 * @param {BenchmarkContext & {runId:string}} options */
export function applyBenchmarkReference(options) {
  const loaded = readPreparedBenchmark(options);
  if (existsSync(join(loaded.directory, 'execution.json')))
    throw new Error('Cannot overwrite a workspace after an execution record');
  for (const [file, bytes] of Object.entries(loaded.task.reference_files))
    writeBenchmarkArtifact(loaded.workspace, file, bytes, true);
  if (loaded.task.kind === 'code')
    writeBenchmarkArtifact(
      loaded.workspace,
      'tests/regression.test.mjs',
      benchmarkRegressionSource(loaded.task, 1),
      true
    );
  return { ok: true, kind: 'reference-control', run_id: options.runId };
}
