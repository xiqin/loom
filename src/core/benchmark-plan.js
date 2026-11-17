// @ts-check
import { randomUUID } from 'node:crypto';
import { relative, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { resolveIntentDirectory } from './requirement-intent.js';
import {
  BENCHMARK_VARIANTS,
  benchmarkHarnessHash,
  benchmarkInstructions,
  loadBenchmarkSuite,
  validateBenchmarkRunner,
  validateBenchmarkPlanContract,
} from './benchmark-corpus.js';
import { readBenchmarkArtifact, writeBenchmarkArtifact } from './benchmark-workspace.js';

/** @typedef {import('./benchmark-contracts.js').BenchmarkContext} BenchmarkContext */
/** @typedef {import('./benchmark-contracts.js').BenchmarkPlan} BenchmarkPlan */

/** @param {boolean} includeHoldout @param {number} repetitions @param {string[]} [taskIds] */
function planCells(includeHoldout, repetitions, taskIds) {
  const suite = loadBenchmarkSuite();
  let tasks = [suite.development, ...(includeHoldout ? [suite.holdout] : [])].flatMap((loaded) =>
    loaded.corpus.tasks.map((task) => ({ task_id: task.id, split: loaded.corpus.split }))
  );
  if (taskIds !== undefined) {
    if (
      !Array.isArray(taskIds) ||
      taskIds.length === 0 ||
      taskIds.some((id) => typeof id !== 'string' || !id.trim()) ||
      new Set(taskIds).size !== taskIds.length
    )
      throw new Error('Benchmark task selection requires a nonempty list of distinct task IDs');
    const available = new Set(tasks.map((task) => task.task_id));
    for (const id of taskIds)
      if (!available.has(id)) throw new Error(`Unknown or excluded holdout benchmark task: ${id}`);
    const selected = new Set(taskIds);
    tasks = tasks.filter((task) => selected.has(task.task_id));
  }
  return tasks.flatMap((task) =>
    BENCHMARK_VARIANTS.flatMap((variant) =>
      Array.from({ length: repetitions }, (_, index) => ({
        ...task,
        variant,
        repetition: index + 1,
      }))
    )
  );
}

/** Freeze a complete comparison before execution; do not invoke models.
 * @param {BenchmarkContext & {runnerFile:string,repetitions?:number,includeHoldout?:boolean,taskIds?:string[]}} options */
export function planBenchmark({
  projectRoot,
  specDir,
  runnerFile,
  repetitions = 3,
  includeHoldout = false,
  taskIds,
}) {
  if (!Number.isSafeInteger(repetitions) || repetitions < 1 || repetitions > 100)
    throw new Error('Benchmark repetitions must be 1..100');
  if (typeof includeHoldout !== 'boolean')
    throw new Error('Benchmark includeHoldout must be boolean');
  const cells = planCells(includeHoldout, repetitions, taskIds);
  const spec = resolveIntentDirectory(projectRoot, specDir);
  const artifact = readBenchmarkArtifact(projectRoot, runnerFile);
  const runner = validateBenchmarkRunner(JSON.parse(artifact.bytes.toString('utf8')));
  const suite = loadBenchmarkSuite();
  /** @type {BenchmarkPlan} */
  const plan = {
    schema_version: 1,
    development_sha256: suite.development.sha256,
    holdout_sha256: suite.holdout.sha256,
    instructions_sha256: {
      baseline: benchmarkInstructions('baseline').sha256,
      concise: benchmarkInstructions('concise').sha256,
      kernel: benchmarkInstructions('kernel').sha256,
    },
    runner_file: runnerFile,
    runner_sha256: artifact.sha256,
    harness_sha256: benchmarkHarnessHash(),
    runner,
    repetitions,
    include_holdout: includeHoldout,
    ...(taskIds === undefined ? {} : { task_ids: [...new Set(cells.map((row) => row.task_id))] }),
    cells,
    human_review: 'not_assessed',
    protection: 'local-input-digests-not-protected-authority',
  };
  const file = `evidence/benchmark-plan-${randomUUID()}.json`;
  writeBenchmarkArtifact(spec, file, plan);
  return {
    ok: true,
    plan_file: file,
    plan_sha256: readBenchmarkArtifact(spec, file).sha256,
    planned_attempts: plan.cells.length,
    tasks: new Set(plan.cells.map((row) => row.task_id)).size,
    task_selection: plan.task_ids ?? null,
    variants: BENCHMARK_VARIANTS,
    repetitions,
    executed: false,
  };
}

/** @param {BenchmarkContext & {planFile:string}} options */
export function readBenchmarkPlan({ projectRoot, specDir, planFile }) {
  const spec = resolveIntentDirectory(projectRoot, specDir);
  const artifact = readBenchmarkArtifact(spec, planFile);
  const plan = validateBenchmarkPlanContract(JSON.parse(artifact.bytes.toString('utf8')));
  const suite = loadBenchmarkSuite();
  const runner = readBenchmarkArtifact(projectRoot, plan.runner_file);
  const expectedCells = planCells(plan.include_holdout, plan.repetitions, plan.task_ids);
  if (
    plan.development_sha256 !== suite.development.sha256 ||
    plan.holdout_sha256 !== suite.holdout.sha256 ||
    plan.harness_sha256 !== benchmarkHarnessHash() ||
    plan.runner_sha256 !== runner.sha256 ||
    !isDeepStrictEqual(
      plan.runner,
      validateBenchmarkRunner(JSON.parse(runner.bytes.toString('utf8')))
    ) ||
    BENCHMARK_VARIANTS.some(
      (variant) => plan.instructions_sha256[variant] !== benchmarkInstructions(variant).sha256
    ) ||
    (plan.task_ids !== undefined &&
      !isDeepStrictEqual(plan.task_ids, [...new Set(expectedCells.map((row) => row.task_id))])) ||
    !isDeepStrictEqual(plan.cells, expectedCells)
  )
    throw new Error('Benchmark plan inputs, model/budget or schedule are stale');
  return { plan, sha256: artifact.sha256, spec, path: artifact.path };
}

/** Validate before launch and whenever recorded execution is consumed.
 * @param {BenchmarkContext & {planFile?:string,workspace:string,
 * prepared:import('./benchmark-contracts.js').PreparedBenchmark,
 * runner:import('./benchmark-contracts.js').BenchmarkRunner,runnerSha256:string}} options
 */
export function validateBenchmarkRunPlan(options) {
  const { prepared, planFile, workspace, runner, runnerSha256 } = options;
  if (prepared.plan_sha256 === null) {
    if (planFile !== undefined)
      throw new Error('A detached benchmark attempt cannot receive a plan at execution');
    return null;
  }
  if (typeof planFile !== 'string' || !planFile.trim())
    throw new Error('A plan-bound benchmark attempt requires an explicit plan file');
  const frozen = readBenchmarkPlan({ ...options, planFile });
  const fromWorkspace = relative(workspace, frozen.path);
  if (fromWorkspace === '' || (!fromWorkspace.startsWith(`..${sep}`) && fromWorkspace !== '..'))
    throw new Error('Benchmark plan must be outside the agent workspace');
  if (frozen.sha256 !== prepared.plan_sha256)
    throw new Error('Prepared attempt does not match the selected frozen plan digest');
  if (runnerSha256 !== frozen.plan.runner_sha256 || !isDeepStrictEqual(runner, frozen.plan.runner))
    throw new Error('Runner/model/budget does not match the frozen benchmark plan');
  if (
    !frozen.plan.cells.some(
      (cell) =>
        cell.task_id === prepared.task_id &&
        cell.split === prepared.split &&
        cell.variant === prepared.variant &&
        cell.repetition === prepared.repetition
    )
  )
    throw new Error('Prepared task/split/variant/repetition is outside the frozen benchmark plan');
  return { plan_file: planFile };
}
