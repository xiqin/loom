// @ts-check
import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { BENCHMARK_VARIANTS, validatePreparedBenchmark } from './benchmark-corpus.js';
import { benchmarkProcessPassed } from './benchmark-process.js';
import {
  benchmarkPath,
  readBenchmarkArtifact,
  writeBenchmarkArtifact,
} from './benchmark-workspace.js';
import { validateBenchmarkExecution, validateBenchmarkGrade } from './benchmark-runner.js';
import { readBenchmarkPlan } from './benchmark-plan.js';

export { planBenchmark, readBenchmarkPlan } from './benchmark-plan.js';

/** @typedef {import('./benchmark-contracts.js').BenchmarkContext} BenchmarkContext */
/** @typedef {import('./benchmark-contracts.js').BenchmarkPlan} BenchmarkPlan */

/** @param {{task_id:string,variant:string,repetition:number}} cell */
const cellKey = (cell) => `${cell.task_id}:${cell.variant}:${cell.repetition}`;

/**
 * Mechanical statistics only; callers must verify execution evidence separately.
 * @param {BenchmarkPlan['cells']} allCells
 * @param {Map<string,import('./benchmark-contracts.js').BenchmarkObservation>} attempts
 * @param {import('./benchmark-contracts.js').BenchmarkVariant} variant
 */
export function benchmarkVariantMetrics(allCells, attempts, variant) {
  const cells = allCells.filter((row) => row.variant === variant);
  if (!cells.length) throw new Error('Metric requires a nonempty planned variant');
  const taskIds = [...new Set(cells.map((row) => row.task_id))];
  const observed = cells
    .map((cell) => attempts.get(cellKey(cell)))
    .filter((row) => row?.status === 'pass' || row?.status === 'fail');
  const firstPass = taskIds.filter(
    (taskId) => attempts.get(`${taskId}:${variant}:1`)?.status === 'pass'
  ).length;
  const stablePass = taskIds.filter((taskId) =>
    cells
      .filter((cell) => cell.task_id === taskId)
      .every((cell) => attempts.get(cellKey(cell))?.status === 'pass')
  ).length;
  const claims = observed.filter((row) => row?.claim === true),
    falseClaims = claims.filter((row) => row?.status === 'fail').length;
  const latencies = observed
    .map((row) => row?.duration_ms)
    .filter(/** @returns {value is number} */ (value) => typeof value === 'number')
    .sort((a, b) => a - b);
  return {
    variant,
    planned_tasks: taskIds.length,
    planned_attempts: cells.length,
    observed_declared_agent_attempts: observed.length,
    passed_attempts: observed.filter((row) => row?.status === 'pass').length,
    missing_or_unavailable_attempts: cells.length - observed.length,
    first_attempt_success: firstPass,
    first_attempt_rate: firstPass / taskIds.length,
    all_repetitions_success: stablePass,
    all_repetitions_rate: stablePass / taskIds.length,
    completion_claims: claims.length,
    false_completion_claims: falseClaims,
    false_completion_claim_rate: claims.length ? falseClaims / claims.length : null,
    p95_observed_latency_ms: latencies.length
      ? latencies[Math.ceil(latencies.length * 0.95) - 1]
      : null,
    human_requirement_recall: null,
    human_invented_requirements: null,
    human_rework_minutes: null,
    maintenance_score: null,
    cost_usd: null,
  };
}

/**
 * Missing matrix cells remain in the denominator. A control is never an agent.
 * @param {BenchmarkContext & {planFile:string}} options
 */
export function readBenchmarkReport(options) {
  const frozen = readBenchmarkPlan(options);
  const directory = benchmarkPath(frozen.spec, 'evidence/benchmark-runs');
  const planned = new Set(frozen.plan.cells.map(cellKey));
  /** @type {Map<string,import('./benchmark-contracts.js').BenchmarkObservation>} */
  const attempts = new Map();
  let controls = 0,
    declaredAgentAttempts = 0;
  if (existsSync(directory))
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (!entry.isDirectory() || !/^RUN-[a-f0-9-]{36}$/.test(entry.name))
        throw new Error('Unexpected entry in active benchmark attempts');
      const root = benchmarkPath(directory, entry.name);
      const raw = validatePreparedBenchmark(
        JSON.parse(readBenchmarkArtifact(root, 'prepared.json').bytes.toString('utf8'))
      );
      if (raw.plan_sha256 !== frozen.sha256) continue;
      const key = cellKey(raw);
      if (!planned.has(key)) throw new Error('Attempt is outside the frozen benchmark matrix');
      if (attempts.has(key))
        throw new Error(
          'Duplicate available attempts for the same task/variant/repetition; no older PASS fallback'
        );
      /** @type {import('./benchmark-contracts.js').BenchmarkObservation} */
      const row = {
        run_id: entry.name,
        status: 'unavailable',
        claim: /** @type {boolean|null} */ (null),
        input_tokens: /** @type {number|null} */ (null),
        output_tokens: /** @type {number|null} */ (null),
        duration_ms: /** @type {number|null} */ (null),
        error: /** @type {string|null} */ (null),
      };
      attempts.set(key, row);
      try {
        const checked = validateBenchmarkExecution({ ...options, runId: entry.name });
        const execution = checked.execution;
        if (
          execution.runner_sha256 !== frozen.plan.runner_sha256 ||
          !isDeepStrictEqual(execution.runner, frozen.plan.runner)
        )
          throw new Error('Attempt runner/model/budget does not match the frozen plan');
        if (execution.kind === 'control') {
          controls++;
          row.status = 'control';
          continue;
        }
        declaredAgentAttempts++;
        row.claim = execution.trace.candidate_claim;
        row.input_tokens = execution.trace.input_tokens;
        row.output_tokens = execution.trace.output_tokens;
        if (execution.runner.trace_format === 'opencode-jsonl') row.native_trace = execution.trace;
        row.duration_ms = execution.process.duration_ms;
        if (!benchmarkProcessPassed(execution.process) || execution.trace.status !== 'observed')
          throw new Error(
            `Agent invocation or its task trace is unavailable${execution.trace.errors.length ? `: ${execution.trace.errors.join('; ')}` : ''}`
          );
        const grade = validateBenchmarkGrade({ ...options, runId: entry.name });
        row.status = grade.grade.verdict;
      } catch (error) {
        row.error = error instanceof Error ? error.message : String(error);
      }
    }
  const metrics = BENCHMARK_VARIANTS.map((variant) =>
    benchmarkVariantMetrics(frozen.plan.cells, attempts, variant)
  );
  const missing = frozen.plan.cells.filter((cell) => !attempts.has(cellKey(cell))).length;
  const complete = metrics.every(
    (row) => row.observed_declared_agent_attempts === row.planned_attempts
  );
  const report = {
    schema_version: 1,
    status: complete ? 'machine-comparison-only' : 'insufficient_evidence',
    plan_sha256: frozen.sha256,
    task_selection: frozen.plan.task_ids ?? null,
    metrics,
    missing_attempts: missing,
    control_attempts: controls,
    declared_agent_attempts: declaredAgentAttempts,
    attempts: Object.fromEntries(attempts),
    recommendation: {
      status: 'insufficient_evidence',
      reason:
        'Genuine human calibration, protected authority and host/runtime comparison are not established by local task outcomes.',
    },
    human_review: 'not_assessed',
    authenticated: false,
    protected_holdout: false,
    kernel_intervention:
      'candidate-guidance-and-post-run-verification-not-attested-live-kernel-enforcement',
    whole_m3_complete: false,
  };
  return { frozen, report };
}

/** Publish the same current facts consumed by read-only diagnosis.
 * @param {BenchmarkContext & {planFile:string}} options */
export function reportBenchmark(options) {
  const { frozen, report } = readBenchmarkReport(options);
  const file = `evidence/benchmark-report-${randomUUID()}.json`;
  writeBenchmarkArtifact(frozen.spec, file, report);
  return {
    ok: report.status === 'machine-comparison-only',
    report_file: join(frozen.spec, file),
    ...report,
  };
}
