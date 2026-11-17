// @ts-check
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { Ajv } from 'ajv';
import { BENCHMARK_VARIANTS, loadBenchmarkSuite } from './benchmark-corpus.js';
import { benchmarkProcessPassed } from './benchmark-process.js';
import { readBenchmarkReport } from './benchmark-report.js';
import { validateBenchmarkExecution, validateBenchmarkGrade } from './benchmark-runner.js';
import { readBenchmarkArtifact, writeBenchmarkArtifact } from './benchmark-workspace.js';
import { resolveIntentDirectory } from './requirement-intent.js';

/** @typedef {import('./benchmark-contracts.js').BenchmarkContext} Context */
/** @typedef {import('./benchmark-contracts.js').BenchmarkVariant} Variant */
/** @typedef {import('./benchmark-diagnostic-contracts.js').DiagnosticCell} Cell */
/** @typedef {import('./benchmark-diagnostic-contracts.js').DiagnosticSource} Source */
/** @typedef {import('./benchmark-diagnostic-contracts.js').TaskChange} Change */
/** @typedef {import('./benchmark-diagnostic-contracts.js').DiagnosticComparison} Comparison */
/** @typedef {import('./benchmark-diagnostic-contracts.js').BenchmarkDiagnosticData} Data */
/** @typedef {import('./benchmark-diagnostic-contracts.js').BenchmarkDiagnosis} Diagnosis */
/** @typedef {Context & {planFiles:string[]}} Options */

const ajv = new Ajv({ allErrors: true, strict: true, allowUnionTypes: true });
const validate = ajv.compile(
  JSON.parse(
    readFileSync(new URL('../../config/benchmark-diagnostics.schema.json', import.meta.url), 'utf8')
  )
);

/** @param {unknown} error */
const message = (error) => (error instanceof Error ? error.message : String(error));
/** @param {{task_id:string,variant:string,repetition:number}} cell */
const cellKey = (cell) => `${cell.task_id}:${cell.variant}:${cell.repetition}`;

/**
 * Only current validated executions and grades supply outcome facts.
 * @param {Context} context
 * @param {import('./benchmark-contracts.js').BenchmarkPlan['cells'][number]} planned
 * @param {import('./benchmark-contracts.js').BenchmarkObservation | undefined} observation
 * @param {string} category
 * @param {import('./benchmark-contracts.js').BenchmarkPlan} plan
 * @returns {Cell}
 */
function diagnoseCell(context, planned, observation, category, plan) {
  /** @type {Cell} */
  const cell = {
    ...planned,
    category,
    run_id: observation?.run_id || null,
    status: 'missing',
    reasons: ['missing_attempt'],
    failed_cases: [],
    unexpected_paths: [],
    error: null,
    execution_sha256: null,
    grade_sha256: null,
  };
  if (!observation) return cell;
  cell.status = 'unavailable';
  cell.reasons = [];
  let checked;
  try {
    checked = validateBenchmarkExecution({ ...context, runId: observation.run_id });
    if (
      checked.execution.runner_sha256 !== plan.runner_sha256 ||
      !isDeepStrictEqual(checked.execution.runner, plan.runner)
    )
      throw new Error('Execution runner/model/budget does not match the diagnostic plan');
    cell.execution_sha256 = checked.sha256;
  } catch (error) {
    cell.reasons = ['invalid_execution_evidence'];
    cell.error = message(error);
    return cell;
  }
  const execution = checked.execution;
  if (execution.kind === 'control') {
    cell.status = 'control';
    cell.reasons = ['control_execution'];
    return cell;
  }
  const process = execution.process;
  if (process.timed_out) cell.reasons.push('execution_timeout');
  if (process.output_limited) cell.reasons.push('execution_output_limited');
  if (process.error) cell.reasons.push('execution_launch_error');
  if (!benchmarkProcessPassed(process) && !cell.reasons.length)
    cell.reasons.push('execution_failed');
  if (execution.trace.status !== 'observed') cell.reasons.push('trace_unavailable');
  if (cell.reasons.length) {
    cell.error = observation.error;
    return cell;
  }
  try {
    const checkedGrade = validateBenchmarkGrade({ ...context, runId: observation.run_id });
    const grade = checkedGrade.grade;
    cell.grade_sha256 = checkedGrade.sha256;
    cell.status = grade.verdict === 'pass' ? 'pass' : 'fail';
    cell.failed_cases = grade.case_outcomes.filter((row) => !row.pass).map((row) => row.id);
    cell.unexpected_paths = grade.scope.unexpected;
    if (!grade.scope.ok) cell.reasons.push('scope_violation');
    if (cell.failed_cases.length) cell.reasons.push('behavior_mismatch');
    if (grade.regression.status === 'missing') cell.reasons.push('regression_missing');
    if (grade.regression.status === 'fail') cell.reasons.push('regression_failed');
    if (cell.status === 'fail' && execution.trace.candidate_claim === true)
      cell.reasons.push('false_completion_claim');
  } catch (error) {
    cell.reasons = ['invalid_grade_evidence'];
    cell.error = message(error);
  }
  return cell;
}

/** @param {Context} context @param {string} planFile */
function readSource(context, planFile) {
  const { frozen, report } = readBenchmarkReport({ ...context, planFile });
  const suite = loadBenchmarkSuite();
  const tasks = [...suite.development.corpus.tasks, ...suite.holdout.corpus.tasks];
  /** @type {Source} */
  const source = {
    plan_file: planFile,
    plan_sha256: frozen.sha256,
    runner_sha256: frozen.plan.runner_sha256,
    model: frozen.plan.runner.model,
    budget: frozen.plan.runner.budget,
    runner_kind: frozen.plan.runner.kind,
    isolation: frozen.plan.runner.isolation,
    repetitions: frozen.plan.repetitions,
    include_holdout: frozen.plan.include_holdout,
    planned_attempts: frozen.plan.cells.length,
    counts: { pass: 0, fail: 0, missing: 0, unavailable: 0, control: 0 },
    cells: frozen.plan.cells.map((cell) =>
      diagnoseCell(
        context,
        cell,
        report.attempts[cellKey(cell)],
        tasks.find((task) => task.id === cell.task_id)?.category || 'unknown',
        frozen.plan
      )
    ),
  };
  for (const cell of source.cells) source.counts[cell.status]++;
  return { frozen, source };
}

/** @param {Cell[]} left @param {Cell[]} right @returns {Change} */
function change(left, right) {
  if (
    !left.length ||
    left.length !== right.length ||
    [...left, ...right].some((row) => row.status !== 'pass' && row.status !== 'fail')
  )
    return 'unavailable';
  const before = left.every((row) => row.status === 'pass');
  const after = right.every((row) => row.status === 'pass');
  return before === after
    ? after
      ? 'unchanged_pass'
      : 'unchanged_fail'
    : after
      ? 'improved'
      : 'regressed';
}

/**
 * Pairing arithmetic only, not execution provenance. Callers check compatibility.
 * @param {Cell[]} left @param {Cell[]} right
 * @returns {import('./benchmark-diagnostic-contracts.js').TaskTransition[]}
 */
export function benchmarkTaskTransitions(left, right) {
  const key = (/** @type {Cell} */ cell) => `${cell.split}:${cell.task_id}:${cell.repetition}`;
  for (const rows of [left, right])
    if (new Set(rows.map(key)).size !== rows.length)
      throw new Error('Duplicate task/split/repetition in a diagnostic profile');
  const tasks = [
    ...new Set([...left, ...right].map((row) => `${row.split}:${row.task_id}`)),
  ].sort();
  return tasks.map((taskKey) => {
    const select = (/** @type {Cell[]} */ rows) =>
      rows
        .filter((row) => `${row.split}:${row.task_id}` === taskKey)
        .sort((a, b) => a.repetition - b.repetition);
    const before = select(left),
      after = select(right),
      task = before[0] || after[0];
    const sameSchedule = isDeepStrictEqual(
      before.map((row) => row.repetition),
      after.map((row) => row.repetition)
    );
    return {
      task_id: task.task_id,
      split: task.split,
      category: task.category,
      left_runs: before.flatMap((row) => (row.run_id ? [row.run_id] : [])),
      right_runs: after.flatMap((row) => (row.run_id ? [row.run_id] : [])),
      first_attempt: change(
        before.filter((row) => row.repetition === 1),
        after.filter((row) => row.repetition === 1)
      ),
      all_repetitions: sameSchedule ? change(before, after) : 'unavailable',
    };
  });
}

/** @param {ReturnType<typeof readSource>} left @param {ReturnType<typeof readSource>} right */
function incompatibilities(left, right) {
  const a = left.frozen.plan,
    b = right.frozen.plan;
  const reasons = [
    'cells',
    'repetitions',
    'include_holdout',
    'development_sha256',
    'holdout_sha256',
    'instructions_sha256',
    'harness_sha256',
  ].filter(
    (field) =>
      !isDeepStrictEqual(
        a[/** @type {keyof typeof a} */ (field)],
        b[/** @type {keyof typeof b} */ (field)]
      )
  );
  for (const field of ['budget', 'isolation'])
    if (
      a.runner[/** @type {'budget'|'isolation'} */ (field)] !==
      b.runner[/** @type {'budget'|'isolation'} */ (field)]
    )
      reasons.push(`runner.${field}`);
  if ((a.runner.timeout_ms || 300000) !== (b.runner.timeout_ms || 300000))
    reasons.push('runner.timeout_ms');
  if (a.runner.kind !== 'agent' || b.runner.kind !== 'agent') reasons.push('control_runner');
  return reasons;
}

/** @returns {Record<Change,number>} */
const emptyChanges = () => ({
  improved: 0,
  regressed: 0,
  unchanged_pass: 0,
  unchanged_fail: 0,
  unavailable: 0,
});

/** @param {ReturnType<typeof readSource>} left @param {ReturnType<typeof readSource>} right
 * @param {Variant} before @param {Variant} after @returns {Comparison} */
function compare(left, right, before, after) {
  const a = left.source,
    b = right.source,
    samePlan = a.plan_sha256 === b.plan_sha256;
  const incompatible = incompatibilities(left, right);
  const leftCells = a.cells.filter((row) => row.variant === before);
  const rightCells = b.cells.filter((row) => row.variant === after);
  const plannedTasks = new Set(
    [...leftCells, ...rightCells].map((row) => `${row.split}:${row.task_id}`)
  ).size;
  const tasks = incompatible.length ? [] : benchmarkTaskTransitions(leftCells, rightCells);
  const first = emptyChanges(),
    stable = emptyChanges();
  first.unavailable = stable.unavailable = incompatible.length ? plannedTasks : 0;
  for (const task of tasks) {
    first[task.first_attempt]++;
    stable[task.all_repetitions]++;
  }
  const runnerA = left.frozen.plan.runner,
    runnerB = right.frozen.plan.runner;
  return {
    kind: samePlan ? 'variant' : 'runner',
    left: { plan_sha256: a.plan_sha256, variant: before },
    right: { plan_sha256: b.plan_sha256, variant: after },
    incompatible_reasons: incompatible,
    changed_declarations: samePlan
      ? ['variant_instructions']
      : [...new Set([...Object.keys(runnerA), ...Object.keys(runnerB)])].filter(
          (field) =>
            !isDeepStrictEqual(
              runnerA[/** @type {keyof typeof runnerA} */ (field)],
              runnerB[/** @type {keyof typeof runnerB} */ (field)]
            )
        ),
    planned_tasks: plannedTasks,
    first_attempt: first,
    all_repetitions: stable,
    tasks,
  };
}

/** @param {Source[]} sources @param {Comparison[]} comparisons
 * @returns {import('./benchmark-diagnostic-contracts.js').DiagnosticPolicyGap[]} */
function policyGaps(sources, comparisons) {
  const missingMatrix =
    comparisons.some((row) => row.incompatible_reasons.length > 0) ||
    sources.some((row) => row.counts.missing + row.counts.unavailable + row.counts.control > 0);
  return [
    {
      decision: 'model_routing',
      status: 'insufficient_evidence',
      value: null,
      missing_evidence: [
        ...(new Set(sources.map((row) => row.model)).size < 2
          ? ['at least two declared model configurations']
          : []),
        ...(missingMatrix ? ['complete comparable declared-agent matrix'] : []),
        'controlled single-factor model/runtime comparison',
        'genuine provider provenance',
        'human requirement/maintenance calibration',
        'protected kernel/holdout and host runtime evidence',
        'verified total cost basis',
      ],
    },
    {
      decision: 'batch_size',
      status: 'insufficient_evidence',
      value: null,
      missing_evidence: [
        'batch boundaries and per-batch outcomes',
        'controlled batch-size comparison',
        'human rework cost',
      ],
    },
    {
      decision: 'compression',
      status: 'insufficient_evidence',
      value: null,
      missing_evidence: [
        'context utilization and actual compaction/recovery events',
        'controlled compression comparison',
      ],
    },
    {
      decision: 'retry',
      status: 'insufficient_evidence',
      value: null,
      missing_evidence: [
        'transient failure attribution',
        'bounded retry trials with all attempts, final outcomes and costs',
      ],
    },
    {
      decision: 'agent_count',
      status: 'insufficient_evidence',
      value: null,
      missing_evidence: [
        'per-agent ownership/dependency telemetry',
        'controlled orchestration comparison',
        'human coordination cost',
      ],
    },
  ];
}

/** @param {Source[]} sources @param {Comparison[]} comparisons @returns {Data['next_experiments']} */
function nextExperiments(sources, comparisons) {
  const cells = sources.flatMap((source) => source.cells);
  const refs = (/** @type {string[]} */ reasons) =>
    cells
      .filter((cell) => cell.reasons.some((reason) => reasons.includes(reason)))
      .flatMap((cell) => (cell.run_id ? [cell.run_id] : []));
  /** @type {Data['next_experiments']} */
  const experiments = [];
  const regressed = comparisons.flatMap((comparison) =>
    comparison.tasks
      .filter((task) => task.first_attempt === 'regressed' || task.all_repetitions === 'regressed')
      .flatMap((task) => task.right_runs)
  );
  if (regressed.length)
    experiments.push({
      kind: 'inspect_paired_regressions',
      reason: 'Investigate exact regressed tasks before adopting any configuration change.',
      evidence_refs: regressed,
    });
  const invalid = refs(['invalid_execution_evidence', 'invalid_grade_evidence']);
  if (invalid.length)
    experiments.push({
      kind: 'repair_evidence',
      reason:
        'Repair or repeat invalid observations; do not retry correctness failures to hide stale evidence.',
      evidence_refs: invalid,
    });
  const outcomes = refs([
    'scope_violation',
    'behavior_mismatch',
    'regression_missing',
    'regression_failed',
    'false_completion_claim',
  ]);
  if (outcomes.length)
    experiments.push({
      kind: 'investigate_task_failures',
      reason:
        'Inspect case/scope/regression failures without weakening guards or labeling them transient retry failures.',
      evidence_refs: outcomes,
    });
  const runtime = refs(['execution_timeout', 'execution_launch_error', 'execution_failed']);
  if (runtime.length)
    experiments.push({
      kind: 'measure_bounded_retry',
      reason:
        'Attribute runtime failures and run a controlled bounded retry experiment; no retry limit is inferred.',
      evidence_refs: runtime,
    });
  if (sources.some((source) => source.counts.missing || source.counts.control))
    experiments.push({
      kind: 'collect_authorized_agent_trials',
      reason:
        'Missing and control trials cannot establish model effectiveness; obtain explicit runtime/model/budget authorization.',
      evidence_refs: sources.map((source) => source.plan_sha256),
    });
  if (comparisons.some((row) => row.incompatible_reasons.length))
    experiments.push({
      kind: 'align_experiment_inputs',
      reason:
        'Use declared Agent trials with aligned budgets, schedules and isolation; control runners remain calibration only.',
      evidence_refs: sources.map((source) => source.plan_sha256),
    });
  experiments.push({
    kind: 'calibrate_and_attest',
    reason:
      'Collect genuine provider/runtime evidence and human maintenance outcomes before any policy adoption.',
    evidence_refs: [],
  });
  return experiments;
}

/** @param {Options} options @returns {Data} */
function analyze(options) {
  if (
    !Array.isArray(options.planFiles) ||
    options.planFiles.length < 1 ||
    options.planFiles.length > 8 ||
    options.planFiles.some((file) => typeof file !== 'string' || !file.trim()) ||
    new Set(options.planFiles).size !== options.planFiles.length
  )
    throw new Error('Diagnosis requires one to eight distinct spec-relative plan files');
  const loaded = options.planFiles.map((file) => readSource(options, file));
  if (new Set(loaded.map((row) => row.frozen.sha256)).size !== loaded.length)
    throw new Error('Duplicate frozen plan content in diagnosis');
  /** @type {Comparison[]} */
  const comparisons = [];
  for (let i = 0; i < loaded.length; i++) {
    for (let a = 0; a < BENCHMARK_VARIANTS.length; a++)
      for (let b = a + 1; b < BENCHMARK_VARIANTS.length; b++)
        comparisons.push(
          compare(loaded[i], loaded[i], BENCHMARK_VARIANTS[a], BENCHMARK_VARIANTS[b])
        );
    for (let j = i + 1; j < loaded.length; j++)
      for (const variant of BENCHMARK_VARIANTS)
        comparisons.push(compare(loaded[i], loaded[j], variant, variant));
  }
  const sources = loaded.map((row) => row.source);
  return {
    sources,
    comparisons,
    policy_gaps: policyGaps(sources, comparisons),
    next_experiments: nextExperiments(sources, comparisons),
    complete_machine_matrix:
      sources.every(
        (source) => source.counts.missing + source.counts.unavailable + source.counts.control === 0
      ) && comparisons.every((row) => row.incompatible_reasons.length === 0),
    authenticated: false,
    human_review: 'not_assessed',
    protected_kernel: 'not_attested',
    policy_applied: false,
  };
}

/** @param {unknown} value @returns {Diagnosis} */
function contract(value) {
  if (!validate(value))
    throw new Error(`Invalid benchmark diagnosis: ${ajv.errorsText(validate.errors)}`);
  return /** @type {Diagnosis} */ (value);
}

/** Diagnose only. No model call or automatic configuration mutation.
 * @param {Options} options */
export function diagnoseBenchmark(options) {
  const data = analyze(options);
  const diagnosis = contract({
    schema_version: 1,
    created_at: new Date().toISOString(),
    status: data.complete_machine_matrix ? 'machine-diagnostics-only' : 'insufficient_evidence',
    data,
    whole_m3_complete: false,
  });
  const spec = resolveIntentDirectory(options.projectRoot, options.specDir);
  const file = `evidence/benchmark-diagnosis-${randomUUID()}.json`;
  writeBenchmarkArtifact(spec, file, diagnosis);
  return { ok: data.complete_machine_matrix, diagnosis_file: file, ...diagnosis };
}

/** Read-only current-source verification, not policy or model approval.
 * @param {Context & {diagnosisFile:string}} options */
export function validateBenchmarkDiagnosis(options) {
  const spec = resolveIntentDirectory(options.projectRoot, options.specDir);
  const artifact = readBenchmarkArtifact(spec, options.diagnosisFile);
  const diagnosis = contract(JSON.parse(artifact.bytes.toString('utf8')));
  const current = analyze({
    ...options,
    planFiles: diagnosis.data.sources.map((source) => source.plan_file),
  });
  const status = current.complete_machine_matrix
    ? 'machine-diagnostics-only'
    : 'insufficient_evidence';
  if (!isDeepStrictEqual(current, diagnosis.data) || diagnosis.status !== status)
    throw new Error('Benchmark diagnosis does not match current source observations');
  return {
    ok: true,
    diagnosis_sha256: artifact.sha256,
    status,
    policy_ready: false,
    authenticated: false,
    whole_m3_complete: false,
  };
}
