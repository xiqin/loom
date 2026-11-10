import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { codexSmokeEnvironment } from '../../src/core/host-smoke.js';
import { runBenchmark, validateBenchmarkExecution } from '../../src/core/benchmark-runner.js';
import { prepareBenchmark } from '../../src/core/benchmark-workspace.js';
import { runSessionMetadataSmoke } from '../helpers/opencode-session-metadata.mjs';
import { startOwnedOpenCodeService } from '../../scripts/lib/opencode-owned-service.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const binary = process.argv[2] && resolve(process.argv[2]);
assert.ok(
  process.argv.length <= 5 && [undefined, '--session-metadata'].includes(process.argv[4]),
  'Only the explicit --session-metadata mode is supported'
);
const sessionMode = process.argv[4] === '--session-metadata';
assert.ok(binary && existsSync(binary), 'Pass an existing OpenCode executable');
assert.ok(process.argv[3], 'Pass a new dedicated evidence directory');
assert.equal(typeof globalThis.EventSource, 'function', 'Enable native EventSource explicitly');
const directory = resolve(process.argv[3]);
mkdirSync(directory, { recursive: false });
const temporaryRoot = realpathSync(tmpdir());
const runtime = mkdtempSync(join(temporaryRoot, 'loom-opencode-controller-'));
const password = randomUUID();
const sessionId = `diagnostic-only-${randomUUID()}`;
const authorization = `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`;
const privateValues = [password, sessionId, authorization];
const json = (path) => JSON.parse(readFileSync(path, 'utf8'));
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const fileHash = (file) => (existsSync(file) ? hash(readFileSync(file)) : null);
const sources = [
  'src/core/benchmark-runner.js',
  'src/core/benchmark-run-activity.js',
  'src/core/benchmark-corpus.js',
  'src/core/benchmark-workspace.js',
  'src/core/benchmark-process.js',
  'src/core/benchmark-opencode-local-activity.js',
  'src/core/benchmark-opencode-activity-stream.js',
  'src/core/benchmark-opencode-activity.js',
  'src/core/benchmark-activity-contracts.d.ts',
  'src/core/host-smoke.js',
  'tests/acceptance/opencode-controller-smoke.mjs',
  'tests/helpers/opencode-session-metadata.mjs',
  'scripts/lib/opencode-owned-service.mjs',
];
const globals = [
  join(homedir(), '.config/opencode/opencode.json'),
  join(homedir(), '.config/opencode/opencode.jsonc'),
  join(homedir(), '.local/share/opencode/auth.json'),
  join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'config.toml'),
];
const snapshot = (files) => Object.fromEntries(files.map((file) => [file, fileHash(file)]));
const sourceBefore = snapshot(sources.map((file) => join(root, file)));
const globalBefore = snapshot(globals);
const binaryBefore = fileHash(binary);
const requestLog = [];

async function until(predicate, timeoutMs = 7000) {
  const deadline = performance.now() + timeoutMs;
  while (!predicate()) {
    assert.ok(performance.now() < deadline, 'Local controller observation timed out');
    await delay(20);
  }
}

function isolatedEnvironment() {
  const home = join(runtime, 'home');
  const temp = join(runtime, 'tmp');
  const cwd = join(runtime, 'host');
  for (const path of [home, temp, cwd]) mkdirSync(path);
  const env = {
    ...codexSmokeEnvironment(home),
    APPDATA: join(home, 'AppData/Roaming'),
    LOCALAPPDATA: join(home, 'AppData/Local'),
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_DATA_HOME: join(home, '.local/share'),
    XDG_CACHE_HOME: join(home, '.cache'),
    XDG_STATE_HOME: join(home, '.local/state'),
    TEMP: temp,
    TMP: temp,
    CI: '1',
    NO_COLOR: '1',
    OPENCODE_PASSWORD: password,
  };
  const config = join(home, '.config/opencode');
  mkdirSync(config, { recursive: true });
  writeFileSync(
    join(config, 'opencode.json'),
    `${JSON.stringify(
      {
        plugins: [],
        mcp: {},
        skills: [],
        ...(sessionMode
          ? {
              update: 'disable',
              policies: [{ action: 'provider.use', resource: '*', effect: 'deny' }],
            }
          : {}),
      },
      null,
      2
    )}\n`,
    { flag: 'wx' }
  );
  return { env, cwd };
}

function startService(options) {
  return startOwnedOpenCodeService({ binary, password, ...options });
}

async function readiness(service) {
  const version = await service.ready();
  requestLog.push(...service.requests);
  return version;
}

function activityFile(prepared) {
  const path = join(prepared.run_directory, 'activity');
  if (!existsSync(path)) return null;
  const files = readdirSync(path).filter((name) => /^[a-f0-9-]{36}\.json$/.test(name));
  assert.ok(files.length <= 1);
  return files.length ? join(path, files[0]) : null;
}

function archive(scenario, name, source) {
  const bytes = readFileSync(source);
  const text = bytes.toString('utf8');
  for (const value of privateValues) assert.equal(text.includes(value), false);
  const file = `${scenario}/${name}`;
  writeFileSync(join(directory, file), bytes, { flag: 'wx' });
  return { file, sha256: hash(bytes) };
}

function inspectScenario(scenario, prepared, options, result, error, during) {
  assert.equal(existsSync(join(prepared.run_directory, '.loom-run.lock')), false);
  const file = activityFile(prepared);
  assert.ok(file);
  const report = json(file);
  assert.equal(report.run_id, prepared.run_id);
  assert.equal(report.prepared_sha256, fileHash(join(prepared.run_directory, 'prepared.json')));
  assert.equal(report.runner_sha256, fileHash(join(options.projectRoot, options.runnerFile)));
  assert.equal(report.observation.cleanup_closed, true);
  assert.equal(report.observation.stream.observation.execution_status, 'not_observed');
  assert.equal(report.task_verdict, 'not_assessed');
  const archived = [
    archive(scenario, 'activity.json', file),
    archive(scenario, 'prepared.json', join(prepared.run_directory, 'prepared.json')),
    archive(scenario, 'runner.json', join(options.projectRoot, options.runnerFile)),
  ];
  const executionFile = join(prepared.run_directory, 'execution.json');
  if (scenario === 'unauthorized') {
    assert.ok(error);
    assert.equal(result, null);
    assert.equal(report.phase, 'unavailable');
    assert.equal(report.controller_phase, 'not_started');
    assert.equal(report.observation.upstream_status, 401);
    assert.equal(existsSync(executionFile), false);
    assert.equal(existsSync(join(prepared.run_directory, 'agent.stdout.log')), false);
  } else {
    assert.equal(error, null);
    assert.equal(result.ok, true);
    assert.equal(result.kind, 'control');
    assert.equal(result.task_verdict, 'not_graded');
    assert.equal(result.activity.status, 'written');
    assert.equal(result.activity.report_sha256, fileHash(file));
    const { execution, sha256 } = validateBenchmarkExecution(options);
    assert.equal(report.execution_sha256, sha256);
    assert.equal(report.phase, 'finalized');
    assert.equal(report.controller_phase, 'recorded');
    assert.equal(execution.process.exit_code, 0);
    assert.equal(execution.process.timed_out, false);
    assert.equal(Object.hasOwn(execution, 'activity'), false);
    assert.equal(execution.workspace_before, execution.workspace_after);
    const stdout = readFileSync(join(prepared.run_directory, 'agent.stdout.log'), 'utf8');
    assert.equal(stdout.trim(), 'NODE_CONTROL_ONLY');
    for (const name of ['execution.json', 'agent.stdout.log', 'agent.stderr.log'])
      archived.push(archive(scenario, name, join(prepared.run_directory, name)));
    assert.ok(during);
    assert.equal(report.observation.upstream_status, 200);
    assert.equal(report.observation.stream.control_messages, 1);
    if (scenario === 'success') {
      assert.equal(during.phase, 'observing');
      assert.ok(during.snapshots_written >= 4);
      assert.equal(report.observation.stream.stop_reason, 'aborted');
    } else if (scenario === 'window-expired') {
      assert.equal(during.phase, 'observer_closed');
      assert.equal(report.observation.stream.stop_reason, 'window-expired');
    } else {
      assert.equal(during.phase, 'observer_closed');
      assert.equal(report.observation.stream.stop_reason, 'transport-error');
      assert.equal(report.observation.transport_failure, 'network-error');
    }
    archived.push(archive(scenario, 'during.json', join(options.projectRoot, 'during.json')));
  }
  return {
    scenario,
    ok: true,
    run_id: prepared.run_id,
    upstream_status: report.observation.upstream_status,
    stop_reason: report.observation.stream.stop_reason,
    execution_status: report.observation.stream.observation.execution_status,
    process_requests: scenario === 'unauthorized' ? 0 : 1,
    execution_written: existsSync(executionFile),
    snapshots_written: report.snapshots_written,
    activity_sha256: fileHash(file),
    execution_sha256: report.execution_sha256,
    lock_released: true,
    observation_closed: true,
    sensitive_values_absent: true,
    artifacts: archived,
  };
}

async function scenario(service, name, metadata) {
  const projectRoot = join(runtime, name);
  const specDir = 'specs/feature';
  mkdirSync(join(projectRoot, specDir), { recursive: true });
  mkdirSync(join(directory, name));
  const runnerFile = 'runner.json';
  const runner = {
    schema_version: 1,
    kind: 'control',
    command: process.execPath,
    args: [
      '-e',
      `console.log('NODE_CONTROL_ONLY');setTimeout(()=>process.exit(0),${metadata ? 6500 : 2800});`,
    ],
    model: 'not-a-model-control',
    budget: 'single-local-node-control',
    isolation: 'local-workspace',
    trace_format: 'none',
    timeout_ms: metadata ? 10000 : 7000,
  };
  writeFileSync(join(projectRoot, runnerFile), `${JSON.stringify(runner, null, 2)}\n`, {
    flag: 'wx',
  });
  const prepared = prepareBenchmark({ projectRoot, specDir, taskId: 'DEV-001' });
  const options = {
    projectRoot,
    specDir,
    runnerFile,
    runId: prepared.run_id,
    execute: true,
    activity: {
      port: service.state.port,
      sessionId: metadata?.sessionId ?? sessionId,
      quietAfterMs: 100,
      timeoutMs: name === 'window-expired' ? 650 : 15000,
      ...(name === 'unauthorized' ? {} : { credentials: { username: 'opencode', password } }),
    },
  };
  let result = null;
  let error = null;
  let during = null;
  const pending = runBenchmark(options).then(
    (value) => {
      result = value;
    },
    () => {
      error = 'controller-rejected-before-execution';
    }
  );
  try {
    if (name !== 'unauthorized') {
      await until(() => {
        const log = join(prepared.run_directory, 'agent.stdout.log');
        return existsSync(log) && readFileSync(log, 'utf8').includes('NODE_CONTROL_ONLY');
      });
      if (name === 'source-stopped') service.stop();
      if (metadata)
        await metadata.whileRunning({
          readActivity: () => json(activityFile(prepared)),
        });
      await until(() => {
        const file = activityFile(prepared);
        if (!file) return false;
        const value = json(file);
        const ready =
          name === 'success'
            ? value.phase === 'observing' && value.snapshots_written >= 4
            : value.phase === 'observer_closed';
        if (!ready) return false;
        assert.equal(json(join(prepared.run_directory, 'execution.json')).status, 'running');
        during = value;
        return true;
      });
      writeFileSync(join(projectRoot, 'during.json'), `${JSON.stringify(during, null, 2)}\n`, {
        flag: 'wx',
      });
    }
    await pending;
    return inspectScenario(name, prepared, options, result, error, during);
  } finally {
    await pending;
  }
}

let service;
let serviceResult = null;
let version = null;
let failure = null;
let assertion = null;
let stage = 'version';
let runtimeRemoved = false;
const rows = [];
const sessionMetadata = sessionMode ? {} : null;
const watchdog = setTimeout(() => service?.stop(), 75000);
try {
  const options = isolatedEnvironment();
  const observed = spawnSync(binary, ['--version'], {
    ...options,
    windowsHide: true,
    encoding: 'utf8',
    timeout: 10000,
  });
  assert.equal(observed.status, 0);
  assert.equal(observed.stdout.trim(), 'opencode v2.1.1');
  stage = 'readiness';
  service = startService(options);
  version = await readiness(service);
  if (sessionMode) {
    stage = 'session-metadata';
    rows.push(
      await runSessionMetadataSmoke({
        port: service.state.port,
        credentials: { username: 'opencode', password },
        privateValues,
        report: sessionMetadata,
        runControl: (metadata) => scenario(service, 'success', metadata),
      })
    );
  } else {
    for (const name of ['unauthorized', 'success', 'window-expired', 'source-stopped']) {
      stage = name;
      rows.push(await scenario(service, name));
    }
  }
  stage = 'verified';
} catch (caught) {
  failure = `Owned controller check did not satisfy ${stage}`;
  if (caught?.code === 'ERR_ASSERTION') {
    const scalar = (value) =>
      ['string', 'boolean', 'number'].includes(typeof value) &&
      privateValues.every((secret) => !String(value).includes(secret))
        ? value
        : null;
    assertion = {
      operator: caught.operator,
      actual: scalar(caught.actual),
      expected: scalar(caught.expected),
      location: caught.stack?.split('\n').find((line) => line.includes(import.meta.url)) ?? null,
    };
  }
} finally {
  if (service) serviceResult = await service.close();
  clearTimeout(watchdog);
  if (serviceResult?.closed === false) failure ??= 'Owned service termination not confirmed';
  if (!service || serviceResult?.closed) {
    try {
      const target = realpathSync(runtime);
      assert.equal(dirname(target), temporaryRoot);
      assert.ok(basename(target).startsWith('loom-opencode-controller-'));
      rmSync(target, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      runtimeRemoved = !existsSync(target);
    } catch {
      failure ??= 'Owned runtime cleanup not confirmed';
    }
  }
}
const sourceUnchanged =
  JSON.stringify(sourceBefore) === JSON.stringify(snapshot(Object.keys(sourceBefore)));
const globalUnchanged = JSON.stringify(globalBefore) === JSON.stringify(snapshot(globals));
const binaryUnchanged = binaryBefore === fileHash(binary);
const result = {
  schema_version: 1,
  authority: 'owned-opencode-controller-smoke-not-model-acceptance',
  recorded_at: new Date().toISOString(),
  ok:
    failure === null &&
    !serviceResult?.failure &&
    sourceUnchanged &&
    globalUnchanged &&
    binaryUnchanged &&
    runtimeRemoved &&
    rows.length === (sessionMode ? 1 : 4) &&
    (!sessionMode || sessionMetadata.completed === true) &&
    serviceResult?.closed === true,
  stage,
  failure,
  assertion,
  declared_version: version,
  binary,
  binary_sha256: binaryBefore,
  binary_hash_stable: binaryUnchanged,
  request_log: requestLog,
  rows,
  service: serviceResult,
  runtime_removed: runtimeRemoved,
  source_hashes_stable: sourceUnchanged,
  sources: sourceBefore,
  global_configuration_files_unchanged: globalUnchanged,
  global_before: globalBefore,
  global_after: snapshot(globals),
  session_binding: sessionMode
    ? 'owned-session-metadata-correlation-not-model-execution-attestation'
    : 'random-diagnostic-marker-not-existing-model-session',
  ...(sessionMode ? { session_metadata: sessionMetadata } : {}),
  controller_model_requests: 0,
  prompts_submitted: 0,
  sessions_created: sessionMetadata?.sessions_created ?? 0,
  provider_activity_attested: false,
  full_suite_rerun: false,
  prior_full_suite_warning_retained: true,
};
for (const value of privateValues) assert.equal(JSON.stringify(result).includes(value), false);
writeFileSync(join(directory, 'result.json'), `${JSON.stringify(result, null, 2)}\n`, {
  flag: 'wx',
});
console.log(JSON.stringify({ directory, ok: result.ok, stage, failure, scenarios: rows.length }));
if (!result.ok) process.exitCode = 1;
