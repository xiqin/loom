// @ts-check
import { existsSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { SpecLock } from './lock.js';
import { validateBenchmarkRunner } from './benchmark-corpus.js';
import { validateBenchmarkRunPlan } from './benchmark-plan.js';
import {
  benchmarkInventory,
  benchmarkPath,
  readBenchmarkArtifact,
  readPreparedBenchmark,
  writeBenchmarkArtifact,
} from './benchmark-workspace.js';
import {
  gradeBenchmark,
  runBenchmark,
  validateBenchmarkExecution,
  validateBenchmarkGrade,
} from './benchmark-runner.js';
import {
  loadBenchmarkSandbox,
  runSandboxedBenchmark,
  validateSandboxedBenchmark,
} from './benchmark-sandbox.js';
import { benchmarkProcessPassed } from './benchmark-process.js';

/** @typedef {import('./benchmark-contracts.js').BenchmarkContext & {runId:string}} Context */
/** @typedef {Context & {runnerFile:string,planFile:string,sandboxFile:string,execute?:boolean}} Options */
/** @typedef {ReturnType<typeof readPreparedBenchmark>} Prepared */
/** @typedef {{schema_version:1,run_id:string,prepared_sha256:string,
 * sandbox:import('./benchmark-contracts.js').BenchmarkSandboxEvidence,
 * process:import('./benchmark-contracts.js').BenchmarkProcessResult|null}} Preflight */

const PROBE_ARGS = ['-e', "process.stdout.write('loom-grader-ready\\n')"];
const FILE = 'verification/completion.json';

/** @param {Prepared} loaded */
function assertFresh(loaded) {
  if (
    existsSync(join(loaded.directory, FILE)) ||
    existsSync(join(loaded.directory, 'execution.json'))
  )
    throw new Error('Attempt already started; prepare a fresh run instead of replacing history');
}

/** @param {Options} options */
function inputs(options) {
  const loaded = readPreparedBenchmark(options);
  const artifact = readBenchmarkArtifact(options.projectRoot, options.runnerFile);
  const within = relative(loaded.workspace, artifact.path);
  if (within === '' || (within !== '..' && !within.startsWith(`..${sep}`)))
    throw new Error('Runner declaration must be outside the agent workspace');
  if (!loaded.prepared.plan_sha256 || typeof options.planFile !== 'string')
    throw new Error('Verified execution requires a plan-bound preparation and explicit plan');
  const runner = validateBenchmarkRunner(JSON.parse(artifact.bytes.toString('utf8')));
  validateBenchmarkRunPlan({
    ...options,
    workspace: loaded.workspace,
    prepared: loaded.prepared,
    runner,
    runnerSha256: artifact.sha256,
  });
  const sandbox = loadBenchmarkSandbox(options.projectRoot, options.sandboxFile, loaded.workspace);
  return { loaded, sandbox };
}

/** @param {Context} options @param {Prepared} loaded @param {Preflight} preflight */
function validatePreflight(options, loaded, preflight) {
  if (
    preflight.schema_version !== 1 ||
    preflight.run_id !== options.runId ||
    preflight.prepared_sha256 !== loaded.sha256
  )
    throw new Error('Grading preflight does not match prepared inputs');
  const current = loadBenchmarkSandbox(
    options.projectRoot,
    preflight.sandbox.config_file,
    loaded.workspace
  );
  if (
    current.config_sha256 !== preflight.sandbox.config_sha256 ||
    !isDeepStrictEqual(current.config, preflight.sandbox.config)
  )
    throw new Error('Grading configuration changed after preflight');
  if (loaded.task.kind === 'clarify') {
    if (preflight.process !== null || preflight.sandbox.invocations.length !== 0)
      throw new Error('Data-only clarification cannot claim Docker preflight execution');
    return;
  }
  if (!preflight.process || preflight.sandbox.invocations.length !== 1)
    throw new Error('Missing grading preflight execution');
  // Preflight stages initial bytes; the completed candidate may legitimately differ.
  const invocation = preflight.sandbox.invocations[0];
  const staged = {
    ...loaded,
    workspace: join(loaded.directory, invocation.stage_directory),
  };
  if (
    !isDeepStrictEqual(
      { ...benchmarkInventory(staged.workspace) },
      loaded.prepared.initial_inventory
    )
  )
    throw new Error('Grading preflight did not use the frozen initial workspace');
  validateSandboxedBenchmark({
    projectRoot: options.projectRoot,
    loaded: staged,
    sandbox: preflight.sandbox,
    process: preflight.process,
    args: PROBE_ARGS,
    input: '',
  });
  if (
    !benchmarkProcessPassed(preflight.process) ||
    readBenchmarkArtifact(loaded.directory, preflight.process.stdout_file).bytes.toString(
      'utf8'
    ) !== 'loom-grader-ready\n'
  )
    throw new Error('Grading readiness command did not complete');
}

/** Recompute the verdict from current observations, never from candidate prose.
 * @param {Context} options */
function completion(options) {
  const { loaded, execution, sha256: executionHash } = validateBenchmarkExecution(options);
  const artifact = readBenchmarkArtifact(loaded.directory, 'verification/preflight.json');
  const preflight = /** @type {Preflight} */ (JSON.parse(artifact.bytes.toString('utf8')));
  validatePreflight(options, loaded, preflight);
  const available =
    benchmarkProcessPassed(execution.process) &&
    (execution.kind === 'control' || execution.trace.status === 'observed');
  const graded = available ? validateBenchmarkGrade(options) : null;
  if (
    graded &&
    (!graded.grade.sandbox ||
      graded.grade.sandbox.config_sha256 !== preflight.sandbox.config_sha256 ||
      !isDeepStrictEqual(graded.grade.sandbox.config, preflight.sandbox.config))
  )
    throw new Error('Completion grade is not bound to the preflight grading configuration');
  return {
    schema_version: 1,
    run_id: options.runId,
    status: available ? graded?.grade.verdict || 'unavailable' : 'unavailable',
    execution_sha256: executionHash,
    grade_sha256: graded?.sha256 ?? null,
    preflight_sha256: artifact.sha256,
    kind: execution.kind,
    grading_mode: loaded.task.kind === 'clarify' ? 'data-only' : 'docker-snapshot',
    candidate_claim: execution.trace.candidate_claim,
    authenticated: false,
    protected_agent_execution: false,
    protected_kernel: 'not_attested',
    human_review: 'not_assessed',
    whole_m3_complete: false,
  };
}

/** Explicit execution followed by independent completion gating.
 * @param {Options} options */
export async function executeBenchmark(options) {
  if (options.execute !== true) throw new Error('Explicit execute confirmation is required');
  const { loaded, sandbox } = inputs(options);
  assertFresh(loaded);
  if (
    !isDeepStrictEqual(
      { ...benchmarkInventory(loaded.workspace) },
      loaded.prepared.initial_inventory
    )
  )
    throw new Error('Agent attempt must start from the frozen initial workspace');
  const lock = new SpecLock(benchmarkPath(loaded.directory, 'verification'));
  if (!lock.acquire().acquired) throw new Error('Verified benchmark attempt is locked');
  try {
    assertFresh(loaded);
    writeBenchmarkArtifact(loaded.directory, FILE, {
      schema_version: 1,
      run_id: options.runId,
      status: 'running',
    });
    /** @type {Preflight} */
    const preflight = {
      schema_version: 1,
      run_id: options.runId,
      prepared_sha256: loaded.sha256,
      sandbox,
      process: null,
    };
    try {
      if (loaded.task.kind === 'code')
        preflight.process = await runSandboxedBenchmark({
          loaded,
          sandbox,
          prefix: 'verification-preflight',
          args: PROBE_ARGS,
          timeoutMs: 10000,
        });
      validatePreflight(options, loaded, preflight);
      writeBenchmarkArtifact(loaded.directory, 'verification/preflight.json', preflight);
      const current = inputs(options);
      if (
        current.loaded.sha256 !== loaded.sha256 ||
        current.sandbox.config_sha256 !== sandbox.config_sha256
      )
        throw new Error('Verified execution inputs changed during grading preflight');
      const executed = await runBenchmark(options);
      if (executed.ok) {
        await gradeBenchmark(options);
      }
      const report = completion(options);
      writeBenchmarkArtifact(loaded.directory, FILE, report, true);
      return {
        ok: report.status === 'pass',
        ...report,
        completion_file: join(loaded.directory, FILE),
      };
    } catch (error) {
      const report = {
        schema_version: 1,
        run_id: options.runId,
        status: 'unavailable',
        errors: [error instanceof Error ? error.message : String(error)],
        protected_agent_execution: false,
        protected_kernel: 'not_attested',
        whole_m3_complete: false,
      };
      writeBenchmarkArtifact(loaded.directory, FILE, report, true);
      return { ok: false, ...report, completion_file: join(loaded.directory, FILE) };
    }
  } finally {
    lock.release();
  }
}

/** Read-only integrity check; not approval or a new execution.
 * @param {Context} options */
export function validateBenchmarkCompletion(options) {
  const loaded = readPreparedBenchmark(options);
  const actual = JSON.parse(readBenchmarkArtifact(loaded.directory, FILE).bytes.toString('utf8'));
  const expected = completion(options);
  if (!isDeepStrictEqual(actual, expected))
    throw new Error('Completion report contradicts current execution, grading or preflight');
  return {
    ok: true,
    assessment_scope: 'local-completion-integrity',
    task_passed: expected.status === 'pass',
    report: expected,
  };
}
