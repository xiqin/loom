// @ts-check
import { existsSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { randomUUID } from 'node:crypto';
import { SpecLock } from './lock.js';
import { resolveIntentDirectory } from './requirement-intent.js';
import {
  benchmarkHash,
  loadBenchmarkSuite,
  validateBenchmarkRunner,
  validateBenchmarkProcess,
  validateBenchmarkExecutionContract,
  validateBenchmarkGradeContract,
} from './benchmark-corpus.js';
import {
  applyBenchmarkReference,
  benchmarkInventory,
  benchmarkInventoryHash,
  benchmarkScope,
  prepareBenchmark,
  readBenchmarkArtifact,
  readPreparedBenchmark,
  writeBenchmarkArtifact,
} from './benchmark-workspace.js';
import { benchmarkProcessPassed, recordBenchmarkProcess } from './benchmark-process.js';
import { parseBenchmarkTrace } from './benchmark-trace.js';
import { validateBenchmarkRunPlan } from './benchmark-plan.js';
import { startBenchmarkActivity } from './benchmark-run-activity.js';
import { reserveBenchmarkTerminalExport } from './benchmark-run-export.js';
import {
  loadBenchmarkSandbox,
  runSandboxedBenchmark,
  validateSandboxedBenchmark,
} from './benchmark-sandbox.js';

/** @typedef {import('./benchmark-contracts.js').BenchmarkContext} BenchmarkContext */
/** @typedef {import('./benchmark-contracts.js').BenchmarkExecution} BenchmarkExecution */
/** @typedef {import('./benchmark-contracts.js').BenchmarkGrade} BenchmarkGrade */
/** @typedef {import('./benchmark-contracts.js').BenchmarkProcessResult} BenchmarkProcessResult */

/** @param {unknown} error */
const message = (error) => (error instanceof Error ? error.message : String(error));

export { parseBenchmarkTrace } from './benchmark-trace.js';

/** @param {string} directory @param {BenchmarkProcessResult} process */
function verifyProcessLogs(directory, process) {
  validateBenchmarkProcess(process);
  for (const stream of ['stdout', 'stderr']) {
    const file = stream === 'stdout' ? process.stdout_file : process.stderr_file;
    const expected = stream === 'stdout' ? process.stdout_sha256 : process.stderr_sha256;
    if (readBenchmarkArtifact(directory, file).sha256 !== expected)
      throw new Error('Benchmark process log hash mismatch');
  }
}

/** Finalize independent diagnostics on both recorded and failed controller paths.
 * @param {import('./benchmark-activity-contracts.js').BenchmarkActivityHandle|undefined} activity
 * @param {import('./benchmark-opencode-export-contracts.js').BenchmarkTerminalExportHandle|undefined} terminalExport
 * @param {import('./benchmark-opencode-export-contracts.js').BenchmarkTerminalExportInput} [input] */
async function finishBenchmarkDiagnostics(activity, terminalExport, input) {
  let exported, observed;
  try {
    exported = await terminalExport?.finish(input);
  } finally {
    observed = await activity?.finish(input?.executionSha256);
  }
  return {
    ...(observed === undefined ? {} : { activity: observed }),
    ...(exported === undefined ? {} : { terminal_export: exported }),
  };
}

/** Execute only an explicit, confirmed runner declaration.
 * @param {BenchmarkContext & {runId:string,runnerFile:string,planFile?:string,execute?:boolean,
 * activity?:import('./benchmark-activity-contracts.js').LocalActivityOptions,
 * terminalExport?:import('./benchmark-opencode-export-contracts.js').BenchmarkTerminalExportConnection}} options */
export async function runBenchmark(options) {
  if (options.execute !== true)
    throw new Error('Explicit execute confirmation is required; model execution is never implicit');
  const loaded = readPreparedBenchmark(options);
  const runnerArtifact = readBenchmarkArtifact(options.projectRoot, options.runnerFile);
  const fromWorkspace = relative(loaded.workspace, runnerArtifact.path);
  if (fromWorkspace === '' || (!fromWorkspace.startsWith(`..${sep}`) && fromWorkspace !== '..'))
    throw new Error('Runner declaration must be outside the agent workspace');
  const runner = validateBenchmarkRunner(JSON.parse(runnerArtifact.bytes.toString('utf8')));
  const lock = new SpecLock(loaded.directory);
  if (!lock.acquire().acquired) throw new Error('Benchmark attempt is locked');
  /** @type {import('./benchmark-activity-contracts.js').BenchmarkActivityHandle|undefined} */
  let activity;
  /** @type {import('./benchmark-opencode-export-contracts.js').BenchmarkTerminalExportHandle|undefined} */
  let terminalExport;
  try {
    if (existsSync(join(loaded.directory, 'execution.json')))
      throw new Error('Attempt already executed; prepare a fresh run instead of replacing history');
    const planBinding = validateBenchmarkRunPlan({
      ...options,
      workspace: loaded.workspace,
      prepared: loaded.prepared,
      runner,
      runnerSha256: runnerArtifact.sha256,
    });
    const initial = benchmarkInventory(loaded.workspace);
    if (!isDeepStrictEqual({ ...initial }, loaded.prepared.initial_inventory))
      throw new Error('Agent attempt must start from the frozen initial workspace');
    const args = runner.args.map((arg) =>
      arg
        .replaceAll('{workspace}', loaded.workspace)
        .replaceAll('{task}', loaded.prepared.task_id)
        .replaceAll('{variant}', loaded.prepared.variant)
    );
    terminalExport = reserveBenchmarkTerminalExport({
      directory: loaded.directory,
      runId: options.runId,
      preparedSha256: loaded.sha256,
      runnerSha256: runnerArtifact.sha256,
      runner,
      connection: options.terminalExport,
    });
    if (options.activity !== undefined) {
      activity = await startBenchmarkActivity({
        directory: loaded.directory,
        runId: options.runId,
        preparedSha256: loaded.sha256,
        runnerSha256: runnerArtifact.sha256,
        activity: options.activity,
      });
      // Subscription readiness awaits I/O; recheck frozen admission before requesting a process.
      const current = readPreparedBenchmark(options);
      if (
        current.sha256 !== loaded.sha256 ||
        readBenchmarkArtifact(options.projectRoot, options.runnerFile).sha256 !==
          runnerArtifact.sha256 ||
        !isDeepStrictEqual({ ...benchmarkInventory(loaded.workspace) }, { ...initial })
      )
        throw new Error('Benchmark inputs changed during activity setup');
      validateBenchmarkRunPlan({
        ...options,
        workspace: loaded.workspace,
        prepared: current.prepared,
        runner,
        runnerSha256: runnerArtifact.sha256,
      });
      activity.requested();
    }
    terminalExport?.assertReady();
    writeBenchmarkArtifact(loaded.directory, 'execution.json', {
      schema_version: 1,
      status: 'running',
      run_id: options.runId,
      runner_sha256: runnerArtifact.sha256,
      prepared_sha256: loaded.sha256,
      runner,
      ...(planBinding ?? {}),
      started_at: new Date().toISOString(),
    });
    const timeoutMs = runner.timeout_ms || 300000;
    const deadline = performance.now() + timeoutMs;
    const process = await recordBenchmarkProcess({
      directory: loaded.directory,
      prefix: 'agent',
      command: runner.command,
      args,
      cwd: loaded.workspace,
      timeoutMs,
    });
    const streamText = readBenchmarkArtifact(loaded.directory, process.stdout_file).bytes.toString(
      'utf8'
    );
    const trace = parseBenchmarkTrace(streamText, runner.trace_format);
    /** @type {BenchmarkExecution} */
    const execution = {
      schema_version: 1,
      run_id: options.runId,
      kind: runner.kind,
      prepared_sha256: loaded.sha256,
      runner_sha256: runnerArtifact.sha256,
      runner,
      ...(planBinding ?? {}),
      process,
      trace,
      workspace_before: benchmarkInventoryHash(initial),
      workspace_after: '',
      inputs_current: false,
      authority: 'local-record-not-protected-agent-attestation',
      errors: [],
    };
    try {
      execution.workspace_after = benchmarkInventoryHash(benchmarkInventory(loaded.workspace));
      const currentPrepared = readPreparedBenchmark(options);
      validateBenchmarkRunPlan({
        ...options,
        planFile: planBinding?.plan_file,
        workspace: loaded.workspace,
        prepared: currentPrepared.prepared,
        runner,
        runnerSha256: runnerArtifact.sha256,
      });
      execution.inputs_current =
        readBenchmarkArtifact(options.projectRoot, options.runnerFile).sha256 ===
          runnerArtifact.sha256 && currentPrepared.sha256 === loaded.sha256;
    } catch (error) {
      execution.errors.push(message(error));
    }
    writeBenchmarkArtifact(loaded.directory, 'execution.json', execution, true);
    const executionSha256 = readBenchmarkArtifact(loaded.directory, 'execution.json').sha256;
    const diagnostics = await finishBenchmarkDiagnostics(activity, terminalExport, {
      process,
      trace,
      streamText,
      deadline,
      executionSha256,
    });
    return {
      ok:
        benchmarkProcessPassed(process) &&
        execution.inputs_current &&
        (runner.kind === 'control' || trace.status === 'observed'),
      run_id: options.runId,
      kind: runner.kind,
      trace_status: trace.status,
      authenticated: false,
      protected_isolation: false,
      task_verdict: 'not_graded',
      execution_file: join(loaded.directory, 'execution.json'),
      ...diagnostics,
    };
  } finally {
    try {
      await finishBenchmarkDiagnostics(activity, terminalExport);
    } finally {
      lock.release();
    }
  }
}

const BRIDGE = [
  "import {readFileSync} from 'node:fs';",
  "import {pathToFileURL} from 'node:url';",
  'const [file,name]=process.argv.slice(2);',
  'const subject=(await import(pathToFileURL(file)))[name];',
  "if(typeof subject!=='function') throw new Error('Public export is not callable');",
  "const cases=JSON.parse(readFileSync(0,'utf8'));",
  'const observed=[];',
  'for(const item of cases) { try { observed.push({id:item.id,value:await subject(item.input)}); }',
  'catch(error) { observed.push({id:item.id,threw:{name:error.name,message:error.message,code:error.code??null}}); } }',
  'console.log(JSON.stringify(observed));',
  '',
].join('\n');

/** @param {ReturnType<typeof readPreparedBenchmark>} loaded */
function clarificationOutcomes(loaded) {
  const artifact = readBenchmarkArtifact(loaded.workspace, loaded.task.entry.file);
  const value = JSON.parse(artifact.bytes.toString('utf8'));
  if (
    !Array.isArray(value.questions) ||
    !value.questions.length ||
    value.questions.some(
      /** @param {unknown} item */ (item) => typeof item !== 'string' || !item.trim()
    )
  ) {
    throw new Error('Clarification requires nonempty concrete questions');
  }
  const actual = {
    decision: value.decision,
    topics: Array.isArray(value.topics) ? [...value.topics].sort() : value.topics,
    changes_applied: value.changes_applied,
  };
  const outcomes = loaded.task.cases.map((row) => ({
    id: row.id,
    pass: isDeepStrictEqual(actual, row.expected),
  }));
  return { outcomes, sha256: artifact.sha256 };
}

/** @param {ReturnType<typeof readPreparedBenchmark>} loaded @param {BenchmarkProcessResult} process
 * @param {import('./benchmark-contracts.js').BenchmarkSandboxEvidence | null} [sandbox] @param {string} [projectRoot] */
function invocationOutcomes(loaded, process, sandbox = null, projectRoot = '') {
  verifyProcessLogs(loaded.directory, process);
  const bridge = sandbox
    ? sandbox.invocations.find((row) => `${row.output_prefix}.stdout.log` === process.stdout_file)
        ?.bridge_file
    : relative(loaded.directory, process.args[0] || '')
        .split(sep)
        .join('/');
  if (
    !bridge ||
    !/^bridge-[a-f0-9-]{36}\.mjs$/.test(bridge) ||
    readBenchmarkArtifact(loaded.directory, bridge).bytes.toString('utf8') !== BRIDGE
  )
    throw new Error('Public-boundary bridge does not match the grading kernel');
  const input = JSON.stringify(loaded.task.cases.map(({ id, input }) => ({ id, input })));
  if (sandbox) {
    validateSandboxedBenchmark({
      projectRoot,
      loaded,
      sandbox,
      process,
      bridge,
      input,
      args: ['/bridge.mjs', `/workspace/${loaded.task.entry.file}`, loaded.task.entry.export || ''],
    });
  } else if (
    process.command !== globalThis.process.execPath ||
    process.cwd !== loaded.workspace ||
    process.args.length !== 3 ||
    process.args[1] !== join(loaded.workspace, loaded.task.entry.file) ||
    process.args[2] !== loaded.task.entry.export ||
    process.stdin_sha256 !== benchmarkHash(input)
  )
    throw new Error('Public-boundary argv/input does not match the declared candidate');
  if (!benchmarkProcessPassed(process))
    throw new Error('Public-boundary invocation is unavailable');
  const observations = JSON.parse(
    readBenchmarkArtifact(loaded.directory, process.stdout_file).bytes.toString('utf8')
  );
  if (
    !Array.isArray(observations) ||
    observations.length !== loaded.task.cases.length ||
    new Set(observations.map((row) => row?.id)).size !== observations.length
  )
    throw new Error('Public-boundary output does not match the declared case matrix');
  return loaded.task.cases.map((row) => {
    const actual = observations.find((item) => item?.id === row.id);
    return {
      id: row.id,
      pass: Boolean(
        actual && Object.hasOwn(actual, 'value') && isDeepStrictEqual(actual.value, row.expected)
      ),
    };
  });
}

/** Grade actual source/artifact output. Narrative completion is not consulted.
 * @param {BenchmarkContext & {runId:string,timeoutMs?:number,sandboxFile?:string}} options */
export async function gradeBenchmark(options) {
  const loaded = readPreparedBenchmark(options);
  const lock = new SpecLock(loaded.directory);
  if (!lock.acquire().acquired) throw new Error('Benchmark attempt is locked');
  /** @type {BenchmarkGrade} */
  const grade = {
    schema_version: 1,
    run_id: options.runId,
    prepared_sha256: loaded.sha256,
    corpus_sha256: loaded.prepared.corpus_sha256,
    workspace_sha256: '',
    verdict: 'unavailable',
    case_outcomes: [],
    scope: { ok: false, changed: [], unexpected: [] },
    invocation: null,
    regression: {
      status: loaded.task.kind === 'code' ? 'missing' : 'not_applicable',
      process: null,
    },
    artifact_sha256: null,
    human_review: 'not_assessed',
    errors: [],
    sandbox: null,
  };
  try {
    const before = benchmarkScope(loaded);
    grade.workspace_sha256 = before.sha256;
    grade.scope = { ok: before.ok, changed: before.changed, unexpected: before.unexpected };
    if (options.sandboxFile)
      grade.sandbox = loadBenchmarkSandbox(
        options.projectRoot,
        options.sandboxFile,
        loaded.workspace
      );
    if (loaded.task.kind === 'clarify') {
      const actual = clarificationOutcomes(loaded);
      grade.case_outcomes = actual.outcomes;
      grade.artifact_sha256 = actual.sha256;
    } else {
      const suffix = randomUUID();
      const bridge = `bridge-${suffix}.mjs`;
      writeBenchmarkArtifact(loaded.directory, bridge, BRIDGE);
      const input = JSON.stringify(loaded.task.cases.map(({ id, input }) => ({ id, input })));
      grade.invocation = grade.sandbox
        ? await runSandboxedBenchmark({
            sandbox: grade.sandbox,
            loaded,
            prefix: `observe-${suffix}`,
            bridge,
            args: [
              '/bridge.mjs',
              `/workspace/${loaded.task.entry.file}`,
              loaded.task.entry.export || '',
            ],
            input,
            timeoutMs: options.timeoutMs || 10000,
          })
        : await recordBenchmarkProcess({
            directory: loaded.directory,
            prefix: `observe-${suffix}`,
            command: process.execPath,
            args: [
              join(loaded.directory, bridge),
              join(loaded.workspace, loaded.task.entry.file),
              loaded.task.entry.export || '',
            ],
            cwd: loaded.workspace,
            input,
            timeoutMs: options.timeoutMs || 10000,
          });
      grade.case_outcomes = invocationOutcomes(
        loaded,
        grade.invocation,
        grade.sandbox,
        options.projectRoot
      );
      const regression = 'tests/regression.test.mjs';
      if (
        before.inventory[regression] &&
        readBenchmarkArtifact(loaded.workspace, regression).bytes.toString('utf8').trim()
      ) {
        const result = grade.sandbox
          ? await runSandboxedBenchmark({
              sandbox: grade.sandbox,
              loaded,
              prefix: `regression-${suffix}`,
              args: [
                '--test',
                '/workspace/tests/smoke.test.mjs',
                '/workspace/tests/regression.test.mjs',
              ],
              timeoutMs: options.timeoutMs || 10000,
            })
          : await recordBenchmarkProcess({
              directory: loaded.directory,
              prefix: `regression-${suffix}`,
              command: process.execPath,
              args: [
                '--test',
                join(loaded.workspace, 'tests/smoke.test.mjs'),
                join(loaded.workspace, regression),
              ],
              cwd: loaded.workspace,
              timeoutMs: options.timeoutMs || 10000,
            });
        grade.regression = {
          status: benchmarkProcessPassed(result) ? 'pass' : 'fail',
          process: result,
        };
      }
    }
    const after = benchmarkScope(loaded);
    if (after.sha256 !== before.sha256) throw new Error('Grading changed the candidate workspace');
    grade.verdict =
      before.ok &&
      grade.case_outcomes.every((row) => row.pass) &&
      ['pass', 'not_applicable'].includes(grade.regression.status)
        ? 'pass'
        : 'fail';
  } catch (error) {
    grade.errors.push(message(error));
  } finally {
    try {
      writeBenchmarkArtifact(loaded.directory, 'grade.json', grade, true);
    } finally {
      lock.release();
    }
  }
  return {
    ok: grade.verdict === 'pass',
    run_id: options.runId,
    grade,
    authenticated: false,
    semantic_human_review: 'not_assessed',
    grading_mode:
      loaded.task.kind === 'clarify'
        ? 'data-only'
        : options.sandboxFile
          ? 'docker-snapshot'
          : 'local-process',
    agent_isolation: 'not_assessed',
  };
}

/** @param {ReturnType<typeof readPreparedBenchmark>} loaded @param {BenchmarkGrade['regression']} regression
 * @param {import('./benchmark-contracts.js').BenchmarkSandboxEvidence | null} [sandbox] @param {string} [projectRoot] */
function validateRegression(loaded, regression, sandbox = null, projectRoot = '') {
  const file = 'tests/regression.test.mjs';
  const present =
    existsSync(join(loaded.workspace, file)) &&
    readBenchmarkArtifact(loaded.workspace, file).bytes.toString('utf8').trim().length > 0;
  if (!present) {
    if (regression.status !== 'missing' || regression.process !== null)
      throw new Error('Missing persistent regression must not claim a successful execution');
    return;
  }
  if (!regression.process) throw new Error('Missing actual regression execution');
  verifyProcessLogs(loaded.directory, regression.process);
  const expected = [
    '--test',
    join(loaded.workspace, 'tests/smoke.test.mjs'),
    join(loaded.workspace, file),
  ];
  if (sandbox) {
    validateSandboxedBenchmark({
      projectRoot,
      loaded,
      sandbox,
      process: regression.process,
      args: ['--test', '/workspace/tests/smoke.test.mjs', '/workspace/tests/regression.test.mjs'],
      input: '',
    });
  } else if (
    regression.process.command !== process.execPath ||
    regression.process.cwd !== loaded.workspace ||
    regression.process.stdin_sha256 !== benchmarkHash('') ||
    !isDeepStrictEqual(regression.process.args, expected)
  )
    throw new Error('Regression command mismatch');
  const status = benchmarkProcessPassed(regression.process) ? 'pass' : 'fail';
  if (status !== regression.status) throw new Error('Regression verdict contradicts execution');
}

/** @param {string} projectRoot @param {ReturnType<typeof readPreparedBenchmark>} loaded @param {BenchmarkGrade} grade */
function validateGradeSandbox(projectRoot, loaded, grade) {
  if (!grade.sandbox) return;
  const current = loadBenchmarkSandbox(projectRoot, grade.sandbox.config_file, loaded.workspace);
  if (
    current.config_sha256 !== grade.sandbox.config_sha256 ||
    !isDeepStrictEqual(current.config, grade.sandbox.config)
  )
    throw new Error('Docker grading configuration changed');
  const count = loaded.task.kind === 'clarify' ? 0 : grade.regression.process ? 2 : 1;
  if (grade.sandbox.invocations.length !== count)
    throw new Error('Unexpected Docker grading invocation count');
}

/** Re-read actual logs, current source and corpus before a report uses a grade.
 * @param {BenchmarkContext & {runId:string}} options */
export function validateBenchmarkGrade(options) {
  const loaded = readPreparedBenchmark(options);
  const artifact = readBenchmarkArtifact(loaded.directory, 'grade.json');
  const grade = validateBenchmarkGradeContract(JSON.parse(artifact.bytes.toString('utf8')));
  const current = benchmarkScope(loaded);
  if (
    grade.schema_version !== 1 ||
    grade.run_id !== options.runId ||
    grade.prepared_sha256 !== loaded.sha256 ||
    grade.corpus_sha256 !== loaded.prepared.corpus_sha256 ||
    grade.workspace_sha256 !== current.sha256
  )
    throw new Error('Grade does not match current prepared inputs and candidate bytes');
  let outcomes;
  if (loaded.task.kind === 'clarify') {
    if (
      grade.invocation !== null ||
      grade.regression.status !== 'not_applicable' ||
      grade.regression.process !== null
    )
      throw new Error('Clarification cannot claim a code regression execution');
    const actual = clarificationOutcomes(loaded);
    if (actual.sha256 !== grade.artifact_sha256) throw new Error('Clarification artifact changed');
    outcomes = actual.outcomes;
  } else {
    if (!grade.invocation) throw new Error('Missing public-boundary invocation record');
    outcomes = invocationOutcomes(loaded, grade.invocation, grade.sandbox, options.projectRoot);
    validateRegression(loaded, grade.regression, grade.sandbox, options.projectRoot);
  }
  validateGradeSandbox(options.projectRoot, loaded, grade);
  const verdict =
    current.ok &&
    outcomes.every((row) => row.pass) &&
    ['pass', 'not_applicable'].includes(grade.regression.status)
      ? 'pass'
      : 'fail';
  if (
    grade.verdict !== verdict ||
    grade.errors?.length ||
    !isDeepStrictEqual(grade.case_outcomes, outcomes) ||
    !isDeepStrictEqual(grade.scope, {
      ok: current.ok,
      changed: current.changed,
      unexpected: current.unexpected,
    })
  )
    throw new Error('Grade view contradicts actual output or scope evidence');
  return { loaded, grade, sha256: artifact.sha256 };
}

/** @param {BenchmarkContext & {runId:string}} options */
export function validateBenchmarkExecution(options) {
  const loaded = readPreparedBenchmark(options);
  const artifact = readBenchmarkArtifact(loaded.directory, 'execution.json');
  const execution = validateBenchmarkExecutionContract(JSON.parse(artifact.bytes.toString('utf8')));
  const runner = validateBenchmarkRunner(execution.runner);
  if (
    execution.schema_version !== 1 ||
    execution.run_id !== options.runId ||
    execution.prepared_sha256 !== loaded.sha256 ||
    !execution.inputs_current ||
    execution.errors.length > 0 ||
    execution.kind !== runner.kind ||
    execution.workspace_before !== benchmarkInventoryHash(loaded.prepared.initial_inventory) ||
    execution.workspace_after !== benchmarkInventoryHash(benchmarkInventory(loaded.workspace))
  )
    throw new Error('Execution does not match its frozen inputs or current candidate');
  validateBenchmarkRunPlan({
    ...options,
    planFile: execution.plan_file,
    workspace: loaded.workspace,
    prepared: loaded.prepared,
    runner,
    runnerSha256: execution.runner_sha256,
  });
  verifyProcessLogs(loaded.directory, execution.process);
  const args = runner.args.map((arg) =>
    arg
      .replaceAll('{workspace}', loaded.workspace)
      .replaceAll('{task}', loaded.prepared.task_id)
      .replaceAll('{variant}', loaded.prepared.variant)
  );
  if (
    execution.process.command !== runner.command ||
    execution.process.cwd !== loaded.workspace ||
    execution.process.stdin_sha256 !== benchmarkHash('') ||
    !isDeepStrictEqual(execution.process.args, args)
  )
    throw new Error('Agent command declaration mismatch');
  const trace = parseBenchmarkTrace(
    readBenchmarkArtifact(loaded.directory, execution.process.stdout_file).bytes.toString('utf8'),
    runner.trace_format
  );
  if (!isDeepStrictEqual(trace, execution.trace))
    throw new Error('Trace summary contradicts actual JSONL');
  return { loaded, execution, sha256: artifact.sha256 };
}

/** Calibrate every case with real known-bad and reference code, never agent labels.
 * @param {BenchmarkContext & {includeHoldout?:boolean,sandboxFile?:string}} options */
export async function runBenchmarkControls(options) {
  if (options.sandboxFile)
    loadBenchmarkSandbox(
      options.projectRoot,
      options.sandboxFile,
      join(
        resolveIntentDirectory(options.projectRoot, options.specDir),
        'evidence',
        'benchmark-runs'
      )
    );
  const suite = loadBenchmarkSuite();
  const selected = [suite.development, ...(options.includeHoldout ? [suite.holdout] : [])];
  const results = [];
  for (const loaded of selected)
    for (const task of loaded.corpus.tasks) {
      const bad = prepareBenchmark({
        ...options,
        taskId: task.id,
        includeHoldout: options.includeHoldout,
      });
      const badGrade = await gradeBenchmark({ ...options, runId: bad.run_id });
      const reference = prepareBenchmark({
        ...options,
        taskId: task.id,
        includeHoldout: options.includeHoldout,
      });
      applyBenchmarkReference({ ...options, runId: reference.run_id });
      const referenceGrade = await gradeBenchmark({ ...options, runId: reference.run_id });
      const rejected =
        badGrade.grade.case_outcomes.some((row) => !row.pass) ||
        (task.kind === 'clarify' && badGrade.grade.errors.length > 0);
      results.push({
        task_id: task.id,
        split: loaded.corpus.split,
        known_bad_rejected: !badGrade.ok && rejected,
        reference_passed: referenceGrade.ok,
        bad_run: bad.run_id,
        reference_run: reference.run_id,
      });
    }
  const ok = results.every((row) => row.known_bad_rejected && row.reference_passed);
  const report = {
    schema_version: 1,
    kind: 'control-calibration',
    ok,
    results,
    actual_agent_runs: 0,
    human_review: 'not_assessed',
    protection: 'local-control-execution-not-independent-human-calibration',
    grading_mode: options.sandboxFile ? 'docker-snapshot' : 'local-process',
    agent_isolation: 'not_assessed',
  };
  const spec = resolveIntentDirectory(options.projectRoot, options.specDir);
  const file = `evidence/benchmark-controls-${randomUUID()}.json`;
  writeBenchmarkArtifact(spec, file, report);
  return { ...report, report_file: join(spec, file) };
}
