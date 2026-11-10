// @ts-check
import { BENCHMARK_VARIANTS, loadBenchmarkSuite } from '../core/benchmark-corpus.js';
import { prepareBenchmark, benchmarkTask } from '../core/benchmark-workspace.js';
import { gradeBenchmark, runBenchmark, runBenchmarkControls } from '../core/benchmark-runner.js';
import { planBenchmark, readBenchmarkPlan, reportBenchmark } from '../core/benchmark-report.js';
import { resolve } from 'node:path';
import { recoverBenchmarkSession } from '../core/benchmark-recovery.js';
import { diagnoseBenchmark, validateBenchmarkDiagnosis } from '../core/benchmark-diagnostics.js';
import { inspectDesktopTranscript } from '../core/benchmark-transcript.js';
import { executeBenchmark, validateBenchmarkCompletion } from '../core/benchmark-completion.js';

/** @param {unknown} value @param {string} label */
function required(value, label) {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${label} is required`);
  return value;
}

/** @param {unknown} value */
function requiredPlans(value) {
  return Array.isArray(value)
    ? value.map((file) => required(file, 'plan'))
    : [required(value, 'plan')];
}

/** @param {unknown} value */
function optionalPlanFile(value) {
  return value === undefined ? undefined : required(value, 'plan');
}

/** @param {{task?:string,includeHoldout?:boolean}} options */
function inspectTaskInputs(options) {
  const suite = loadBenchmarkSuite();
  if (options.task) {
    const { task, loaded } = benchmarkTask(options.task, options.includeHoldout === true);
    return {
      ok: true,
      split: loaded.corpus.split,
      task: {
        id: task.id,
        title: task.title,
        kind: task.kind,
        category: task.category,
        request: task.request,
        acceptance: task.acceptance,
        non_goals: task.non_goals,
        allowed_writes: task.allowed_writes,
        examples: task.cases
          .filter((row) => row.visibility === 'public')
          .map(({ input, expected }) => ({ input, expected })),
      },
      executed: false,
    };
  }
  return {
    ok: true,
    development_tasks: suite.development.corpus.tasks.length,
    holdout_tasks: suite.holdout.corpus.tasks.length,
    tasks: [
      ...suite.development.corpus.tasks,
      ...(options.includeHoldout ? suite.holdout.corpus.tasks : []),
    ].map(({ id, title, category, kind }) => ({ id, title, category, kind })),
    provenance: suite.development.corpus.provenance,
    holdout_excluded: options.includeHoldout !== true,
    executed: false,
  };
}

/**
 * @typedef {{cwd?:string,specDir?:string,task?:string,variant?:string,repetition?:string,repetitions?:string,
 * includeHoldout?:boolean,runner?:string,run?:string,plan?:string|string[],execute?:boolean,sandbox?:string,session?:string,diagnosis?:string,
 * transcript?:string,model?:string,provider?:string,tasks?:string[]}} CommandOptions
 */
/** @param {import('../core/benchmark-contracts.js').BenchmarkContext} context @param {CommandOptions} options */
function prepareTask(context, options) {
  const taskId = required(options.task, 'task'),
    variant = options.variant || 'concise';
  if (
    !BENCHMARK_VARIANTS.includes(
      /** @type {import('../core/benchmark-contracts.js').BenchmarkVariant} */ (variant)
    )
  )
    throw new Error('Invalid benchmark variant');
  const repetition = options.repetition === undefined ? 1 : Number(options.repetition);
  const planFile = optionalPlanFile(options.plan);
  const frozen = planFile ? readBenchmarkPlan({ ...context, planFile }) : null;
  if (
    frozen &&
    !frozen.plan.cells.some(
      (row) => row.task_id === taskId && row.variant === variant && row.repetition === repetition
    )
  )
    throw new Error('Requested task/variant/repetition is not in the frozen plan');
  return prepareBenchmark({
    ...context,
    taskId,
    variant: /** @type {import('../core/benchmark-contracts.js').BenchmarkVariant} */ (variant),
    repetition,
    includeHoldout: options.includeHoldout === true,
    ...(frozen ? { planSha256: frozen.sha256 } : {}),
  });
}

/** @param {string} action @param {CommandOptions} options */
export default async function benchmarkCommand(action, options) {
  const projectRoot = resolve(options.cwd || process.cwd());
  try {
    /** @type {{ok:boolean} & Record<string,unknown>} */
    let result;
    if (action === 'inspect') result = inspectTaskInputs(options);
    else {
      const context = { projectRoot, specDir: required(options.specDir, 'spec-dir') };
      if (action === 'inspect-desktop') {
        if (options.execute === true)
          throw new Error('Desktop inspection does not accept execution');
        result = inspectDesktopTranscript({
          ...context,
          transcriptFile: required(options.transcript, 'transcript'),
          model: required(options.model, 'model'),
          provider: required(options.provider, 'provider'),
        });
      } else if (action === 'plan')
        result = planBenchmark({
          ...context,
          runnerFile: required(options.runner, 'runner'),
          repetitions: options.repetitions === undefined ? 3 : Number(options.repetitions),
          includeHoldout: options.includeHoldout === true,
          taskIds: options.tasks,
        });
      else if (action === 'prepare') result = prepareTask(context, options);
      else if (action === 'run')
        result = await runBenchmark({
          ...context,
          runId: required(options.run, 'run'),
          runnerFile: required(options.runner, 'runner'),
          planFile: optionalPlanFile(options.plan),
          execute: options.execute === true,
        });
      else if (action === 'execute')
        result = await executeBenchmark({
          ...context,
          runId: required(options.run, 'run'),
          runnerFile: required(options.runner, 'runner'),
          planFile: required(options.plan, 'plan'),
          sandboxFile: required(options.sandbox, 'sandbox'),
          execute: options.execute === true,
        });
      else if (action === 'completion-check')
        result = validateBenchmarkCompletion({
          ...context,
          runId: required(options.run, 'run'),
        });
      else if (action === 'grade')
        result = await gradeBenchmark({
          ...context,
          runId: required(options.run, 'run'),
          sandboxFile: options.sandbox,
        });
      else if (action === 'controls')
        result = await runBenchmarkControls({
          ...context,
          includeHoldout: options.includeHoldout === true,
          sandboxFile: options.sandbox,
        });
      else if (action === 'recover')
        result = await recoverBenchmarkSession({
          ...context,
          runId: required(options.run, 'run'),
          sessionId: required(options.session, 'session'),
          sandboxFile: required(options.sandbox, 'sandbox'),
          execute: options.execute === true,
        });
      else if (action === 'diagnose')
        result = diagnoseBenchmark({
          ...context,
          planFiles: requiredPlans(options.plan),
        });
      else if (action === 'diagnosis-check')
        result = validateBenchmarkDiagnosis({
          ...context,
          diagnosisFile: required(options.diagnosis, 'diagnosis'),
        });
      else if (action === 'report')
        result = reportBenchmark({ ...context, planFile: required(options.plan, 'plan') });
      else throw new Error(`Unknown benchmark action: ${action}`);
    }
    if (!result.ok) process.exitCode = 1;
    console.log(JSON.stringify(result, null, 2));
    return result;
  } catch (error) {
    const result = { ok: false, errors: [error instanceof Error ? error.message : String(error)] };
    console.log(JSON.stringify(result, null, 2));
    process.exitCode = 1;
    return result;
  }
}
