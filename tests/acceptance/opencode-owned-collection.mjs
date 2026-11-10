import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startOwnedOpenCodeService } from '../../scripts/lib/opencode-owned-service.mjs';
import { codexSmokeEnvironment } from '../../src/core/host-smoke.js';
import { runBenchmark, validateBenchmarkExecution } from '../../src/core/benchmark-runner.js';
import { prepareBenchmark } from '../../src/core/benchmark-workspace.js';
import { planBenchmark } from '../../src/core/benchmark-plan.js';
import { collectLocalOpenCodeExport } from '../../src/core/benchmark-opencode-export.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const [binary, target] = process.argv.slice(2);
assert.ok(binary && target && process.argv.length === 4);
const hash = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');
const binaryHash = '39b9df25675050b1162e30d09326231bde84bf6db9c63605d1a68221bd091517';
assert.equal(hash(binary), binaryHash, 'Use only the pinned installed OpenCode binary');
const directory = resolve(target);
mkdirSync(directory);
const temp = realpathSync(tmpdir());
const runtime = mkdtempSync(join(temp, 'loom-owned-collection-native-'));
const home = join(runtime, 'home');
mkdirSync(join(home, '.config/opencode'), { recursive: true });
writeFileSync(
  join(home, '.config/opencode/opencode.json'),
  JSON.stringify({
    update: 'disable',
    plugins: [],
    mcp: {},
    skills: [],
    policies: [{ action: 'provider.use', resource: '*', effect: 'deny' }],
  }),
  { flag: 'wx' }
);
const globals = [
  join(homedir(), '.config/opencode/opencode.json'),
  join(homedir(), '.config/opencode/opencode.jsonc'),
  join(homedir(), '.local/share/opencode/auth.json'),
  join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'config.toml'),
];
const snapshot = (files) =>
  Object.fromEntries(files.map((file) => [file, existsSync(file) ? hash(file) : null]));
const globalBefore = snapshot(globals);
const sources = [
  'scripts/lib/opencode-owned-service.mjs',
  'tests/acceptance/opencode-owned-collection.mjs',
  'src/core/benchmark-runner.js',
  'src/core/benchmark-run-export.js',
  'src/core/benchmark-opencode-export.js',
  'src/core/benchmark-opencode-session.js',
  'src/core/benchmark-trace.js',
  'src/core/benchmark-corpus.js',
];
const sourceBefore = snapshot(sources.map((file) => join(root, file)));
const password = randomUUID();
const privateValues = [password, `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`];
const service = startOwnedOpenCodeService({
  binary,
  cwd: runtime,
  password,
  env: {
    ...codexSmokeEnvironment(home),
    APPDATA: join(home, 'AppData/Roaming'),
    LOCALAPPDATA: join(home, 'AppData/Local'),
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_DATA_HOME: join(home, '.local/share'),
    XDG_CACHE_HOME: join(home, '.cache'),
    XDG_STATE_HOME: join(home, '.local/state'),
    TEMP: runtime,
    TMP: runtime,
    CI: '1',
    NO_COLOR: '1',
  },
});
const watchdog = setTimeout(() => service.stop(), 65000);
const result = {
  schema_version: 1,
  authority: 'owned-native-empty-session-collection-not-model-acceptance',
  ok: false,
  stage: 'readiness',
  rows: [],
  binary_sha256: binaryHash,
  source_hashes: sourceBefore,
  prompts_submitted: 0,
  controller_model_requests: 0,
  local_node_controls_started: 0,
  model_execution_attested: false,
  candidate_work_graded: false,
  synthetic_cli_status_is_not_native_model_evidence: true,
  sessions_created: 0,
  sessions_explicitly_deleted: 0,
};

function prepareControl(name, sessionId) {
  const projectRoot = join(runtime, name);
  const specDir = 'specs/feature';
  mkdirSync(join(projectRoot, specDir), { recursive: true });
  const code = [
    'const now=Date.now();',
    `const sessionID=${JSON.stringify(sessionId)};`,
    "for(const [type,partType,id,extra] of [['step_start','step-start','p1',{}],['text','text','p2',{text:'NODE_CONTROL_ONLY'}]])",
    "console.log(JSON.stringify({type,timestamp:now,sessionID,part:{type:partType,sessionID,messageID:'control',id,...extra}}));",
    name === 'hard-deadline' ? 'setInterval(()=>{},1000);' : 'setTimeout(()=>{},30);',
  ].join('');
  const runner = {
    schema_version: 1,
    kind: 'agent',
    command: process.execPath,
    args: ['-e', code, '--', '--model', 'offline/fixture', '--format', 'json'],
    model: 'offline/fixture',
    budget: 'explicit-synthetic-node-control-no-model-no-terminal-event',
    isolation: 'local-workspace',
    trace_format: 'opencode-jsonl',
    timeout_ms: name === 'hard-deadline' ? 2200 : 5000,
    terminal_export: { agent: 'control', timeout_ms: 2000, max_bytes: 65536 },
  };
  writeFileSync(join(projectRoot, 'runner.json'), JSON.stringify(runner), { flag: 'wx' });
  const context = { projectRoot, specDir, runnerFile: 'runner.json' };
  const plan = planBenchmark({ ...context, taskIds: ['DEV-001'], repetitions: 1 });
  const prepared = prepareBenchmark({
    ...context,
    taskId: 'DEV-001',
    planSha256: plan.plan_sha256,
  });
  return {
    context,
    prepared,
    options: { ...context, runId: prepared.run_id, planFile: plan.plan_file, execute: true },
  };
}

async function scenario(name) {
  result.stage = name;
  const session = (
    await service.metadata('create', { payload: { title: `LOOM no-model ${name}` } })
  ).data.id;
  assert.match(session, /^ses_[A-Za-z0-9]+$/);
  privateValues.push(session);
  result.sessions_created++;
  assert.deepEqual((await service.metadata('messages', { id: session })).data, []);
  const f = prepareControl(name, session);
  const deadline = service.armDeadline(session, name === 'hard-deadline' ? 2200 : 6000);
  let row;
  try {
    if (name === 'finished-window') {
      await deadline.finish();
      await assert.rejects(
        runBenchmark({ ...f.options, terminalExport: deadline.terminalExport }),
        /cancelled/
      );
      const probe = await collectLocalOpenCodeExport({
        ...deadline.terminalExport,
        sessionId: session,
        timeoutMs: 100,
        maxBytes: 4096,
      });
      assert.equal(probe.report.failure, 'aborted');
      assert.equal(probe.report.upstream_requests, 0);
      assert.equal(existsSync(join(f.prepared.run_directory, 'agent.stdout.log')), false);
      row = { scenario: name, ok: true, process_requests: 0, zero_export_requests: true };
    } else {
      const executed = await runBenchmark({
        ...f.options,
        terminalExport: deadline.terminalExport,
      });
      result.local_node_controls_started++;
      const checked = validateBenchmarkExecution({ ...f.context, runId: f.prepared.run_id });
      const exportReport = JSON.parse(readFileSync(executed.terminal_export.report_file, 'utf8'));
      assert.equal(
        hash(executed.terminal_export.report_file),
        executed.terminal_export.report_sha256
      );
      assert.equal(exportReport.execution_sha256, checked.sha256);
      assert.equal(executed.ok, false);
      assert.equal(executed.trace_status, 'unavailable');
      assert.equal(exportReport.raw_export_persisted, false);
      row = {
        scenario: name,
        ok: true,
        process_requests: 1,
        execution_sha256: checked.sha256,
        prepared_sha256: checked.execution.prepared_sha256,
        runner_sha256: checked.execution.runner_sha256,
        diagnostic_sha256: executed.terminal_export.report_sha256,
        synthetic_cli_incomplete_retained: true,
        export_transport: exportReport.transport,
        export_skipped: exportReport.skipped,
        projection_status: exportReport.projection?.status ?? 'not_requested',
        process_timed_out: checked.execution.process.timed_out,
      };
      if (name === 'empty-session') {
        assert.equal(exportReport.transport.status, 'received');
        assert.equal(exportReport.transport.upstream_requests, 1);
        assert.equal(exportReport.transport.cleanup_closed, true);
        assert.equal(exportReport.projection.status, 'unavailable');
        assert.deepEqual((await service.metadata('messages', { id: session })).data, []);
        row.empty_session_still_empty = true;
      } else {
        assert.equal(checked.execution.process.timed_out, true);
        assert.equal(exportReport.skipped, 'process-failed');
        assert.equal(exportReport.transport, null);
        const closed = await service.close();
        assert.equal(closed.closed, true);
        assert.equal(deadline.state.expired, true);
        assert.deepEqual(deadline.state.interrupt, { status: 'observed', interrupted: false });
        row.owned_hard_deadline_expired = true;
      }
    }
    assert.equal(existsSync(join(f.prepared.run_directory, '.loom-run.lock')), false);
    row.lock_released = true;
  } finally {
    await deadline.finish();
    if (!service.state.closed) {
      assert.deepEqual((await service.metadata('messages', { id: session })).data, []);
      assert.deepEqual(await service.interrupt(session), {
        status: 'observed',
        interrupted: false,
      });
      await service.metadata('remove', { id: session });
      await service.metadata('absent', { id: session });
      result.sessions_explicitly_deleted++;
    }
  }
  return row;
}

try {
  result.version = await service.ready();
  for (const name of ['empty-session', 'finished-window', 'hard-deadline'])
    result.rows.push(await scenario(name));
  result.stage = 'cleanup';
  const port = service.state.port;
  result.service = await service.close();
  assert.equal(result.service.closed, true);
  await assert.rejects(
    fetch(`http://127.0.0.1:${port}/api/info`, { signal: AbortSignal.timeout(1000) })
  );
  result.port_unreachable_after_stop = true;
  result.stage = 'verified';
  result.ok = true;
} catch (error) {
  result.failure = `Zero-model owned collection failed at ${result.stage}`;
  if (error?.code === 'ERR_ASSERTION') {
    const scalar = (value) =>
      ['string', 'number', 'boolean'].includes(typeof value) &&
      privateValues.every((secret) => !String(value).includes(secret))
        ? value
        : null;
    result.assertion = {
      operator: error.operator,
      actual: scalar(error.actual),
      expected: scalar(error.expected),
      location: error.stack?.split('\n').find((line) => line.includes(import.meta.url)) ?? null,
    };
  }
} finally {
  result.service = await service.close();
  clearTimeout(watchdog);
  result.requests = service.requests;
  result.runtime_removed = false;
  if (result.service.closed) {
    const targetPath = realpathSync(runtime);
    assert.equal(dirname(targetPath), temp);
    assert.ok(basename(targetPath).startsWith('loom-owned-collection-native-'));
    rmSync(targetPath, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    result.runtime_removed = !existsSync(targetPath);
  }
}
result.global_configuration_files_unchanged =
  JSON.stringify(globalBefore) === JSON.stringify(snapshot(globals));
result.global_before = globalBefore;
result.global_after = snapshot(globals);
result.sources_stable =
  JSON.stringify(sourceBefore) === JSON.stringify(snapshot(Object.keys(sourceBefore)));
result.binary_stable = hash(binary) === binaryHash;
result.ok &&=
  result.runtime_removed &&
  result.service.closed &&
  result.sources_stable &&
  result.binary_stable &&
  result.global_configuration_files_unchanged &&
  result.rows.length === 3;
for (const value of privateValues) assert.equal(JSON.stringify(result).includes(value), false);
writeFileSync(join(directory, 'result.json'), `${JSON.stringify(result, null, 2)}\n`, {
  flag: 'wx',
});
console.log(
  JSON.stringify({ directory, ok: result.ok, stage: result.stage, scenarios: result.rows.length })
);
if (!result.ok) process.exitCode = 1;
