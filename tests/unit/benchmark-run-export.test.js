import { afterEach, describe, expect, it } from 'vitest';
import { createServer } from 'node:http';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { benchmarkHash } from '../../src/core/benchmark-corpus.js';
import { planBenchmark } from '../../src/core/benchmark-plan.js';
import { reserveBenchmarkTerminalExport } from '../../src/core/benchmark-run-export.js';
import { runBenchmark, validateBenchmarkExecution } from '../../src/core/benchmark-runner.js';
import { prepareBenchmark } from '../../src/core/benchmark-workspace.js';
import { benchmarkProject } from '../helpers/benchmark-project.js';
import { put } from '../helpers/quality-project.js';

const SECRET = 'terminal-collection-private-canary';
const SESSION = 'ses_LocalExportControl';
const POLICY = { agent: 'control', timeout_ms: 5000, max_bytes: 65536 };
const fixtures = [];
const read = (file) => JSON.parse(readFileSync(file, 'utf8'));

function protocol(complete) {
  const time = Date.now();
  const model = { providerID: 'offline', id: 'fixture' };
  const tokens = { input: 2, output: 3, reasoning: 0, cache: { read: 0, write: 0 } };
  const event = (type, partType, id, rest = {}) => ({
    type,
    timestamp: time,
    sessionID: SESSION,
    part: { type: partType, sessionID: SESSION, messageID: 'a1', id, ...rest },
  });
  const rows = [
    event('step_start', 'step-start', 'p1'),
    event('text', 'text', 'p2', { text: '{"status":"candidate_complete"}' }),
  ];
  if (complete)
    rows.push(event('step_finish', 'step-finish', 'p3', { reason: 'stop', tokens, cost: 0 }));
  const data = {
    info: {
      id: SESSION,
      agent: 'control',
      model,
      outcome: 'succeeded',
      time: { created: time, updated: time, idle: time },
      tokens,
      cost: 0,
    },
    messages: [
      { id: 'u1', type: 'user', time: { created: time }, text: SECRET },
      {
        id: 'a1',
        type: 'assistant',
        agent: 'control',
        model,
        time: { created: time, completed: time },
        finish: 'stop',
        tokens,
        cost: 0,
        content: [{ type: 'text', text: SECRET }],
      },
      { id: 'i1', type: 'idle', time: { created: time }, outcome: 'succeeded' },
    ],
  };
  return { rows, data };
}

async function fixture(mode = 'complete') {
  const p = benchmarkProject();
  const controller = new AbortController();
  const state = { starts: 0, exports: 0, active: 0, events: 0, data: null, authorized: false };
  const f = { p, controller, state, mode };
  fixtures.push(f);
  const server = createServer((request, response) => {
    state.active++;
    response.once('close', () => state.active--);
    if (request.url === '/api/event') {
      state.events++;
      f.source = response;
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write(
        `data: ${JSON.stringify({ id: 'connected-control', type: 'server.connected', data: {} })}\n\n`
      );
      return;
    }
    if (request.url === '/fixture') {
      state.starts++;
      const payload = protocol(mode !== 'incomplete');
      state.data = payload.data;
      if (f.source)
        f.source.write(
          `data: ${JSON.stringify({ id: 'terminal-control', type: 'session.execution.succeeded', data: { sessionID: SESSION } })}\n\n`
        );
      if (mode === 'projection-mismatch') state.data.info.agent = 'foreign';
      if (mode === 'mutate-connection') {
        f.connection.port = 1;
        f.connection.credentials.password = 'changed';
      }
      if (mode === 'abort-during-process') controller.abort(new Error(SECRET));
      if (mode === 'persist-failure') {
        const reportDir = join(f.prepared.run_directory, 'terminal-export');
        const [file] = readdirSync(reportDir);
        unlinkSync(join(reportDir, file));
        mkdirSync(join(reportDir, file));
      }
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify(payload.rows));
      return;
    }
    if (request.url === `/api/experimental/session/${SESSION}/export?sanitize=true`) {
      state.exports++;
      state.authorized =
        request.headers.authorization ===
        `Basic ${Buffer.from(`opencode:${SECRET}`).toString('base64')}`;
      if (!state.authorized || mode === 'http-error') {
        response.writeHead(503).end(SECRET);
        return;
      }
      response.writeHead(200, { 'content-type': 'application/json' });
      if (mode === 'slow' || mode === 'abort-during-export') {
        response.write('{"data":');
        if (mode === 'abort-during-export') controller.abort(new Error(SECRET));
        return;
      }
      response.end(JSON.stringify({ data: state.data }));
      return;
    }
    response.writeHead(404).end();
  });
  f.server = server;
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const port = server.address().port;
  f.connection = {
    port,
    credentials: { username: 'opencode', password: SECRET },
    signal: controller.signal,
  };
  const script = [
    `require('node:http').get('http://127.0.0.1:${port}/fixture',r=>{`,
    "let text='';r.on('data',c=>text+=c);r.on('end',()=>{",
    'for(const row of JSON.parse(text))console.log(JSON.stringify(row));',
    `setTimeout(()=>process.exit(${mode === 'nonzero' ? 3 : 0}),20);`,
    "});}).on('error',()=>process.exit(9));",
  ].join('');
  Object.assign(p.runner, {
    kind: 'agent',
    model: 'offline/fixture',
    trace_format: 'opencode-jsonl',
    timeout_ms: mode === 'slow' ? 1200 : 5000,
    terminal_export: { ...POLICY },
    args: ['-e', script, '--', '--model', 'offline/fixture', '--format', 'json'],
  });
  if (mode === 'timeout') {
    p.runner.args[1] = 'setInterval(()=>{},1000);';
    p.runner.timeout_ms = 100;
  }
  if (mode === 'spawn-failure') p.runner.command = 'loom-terminal-command-does-not-exist';
  if (mode === 'disabled') delete p.runner.terminal_export;
  if (mode === 'body-limit') p.runner.terminal_export.max_bytes = 10;
  p.save();
  if (mode === 'planned' || mode === 'plan-drift')
    f.plan = planBenchmark({ ...p, taskIds: ['DEV-001'], repetitions: 1 });
  f.prepared = prepareBenchmark({
    ...p,
    taskId: 'DEV-001',
    ...(f.plan ? { planSha256: f.plan.plan_sha256 } : {}),
  });
  f.options = {
    ...p,
    runId: f.prepared.run_id,
    execute: true,
    ...(f.plan ? { planFile: f.plan.plan_file } : {}),
    ...(mode === 'disabled' ? {} : { terminalExport: f.connection }),
  };
  if (mode === 'both-diagnostics')
    f.options.activity = {
      ...f.connection,
      sessionId: SESSION,
      quietAfterMs: 1000,
      timeoutMs: 10000,
    };
  return f;
}

async function execute(f) {
  const result = await runBenchmark(f.options);
  const checked = validateBenchmarkExecution({ ...f.p, runId: f.prepared.run_id });
  expect(existsSync(join(f.prepared.run_directory, '.loom-run.lock'))).toBe(false);
  expect(checked.execution).not.toHaveProperty('terminal_export');
  if (!result.terminal_export) return { result, checked };
  const raw = readFileSync(result.terminal_export.report_file, 'utf8');
  const report = JSON.parse(raw);
  expect(benchmarkHash(raw)).toBe(result.terminal_export.report_sha256);
  expect(report.execution_sha256).toBe(checked.sha256);
  expect(report.prepared_sha256).toBe(checked.execution.prepared_sha256);
  expect(report.runner_sha256).toBe(checked.execution.runner_sha256);
  expect(raw).not.toContain(SECRET);
  expect(raw).not.toContain('127.0.0.1');
  expect(raw).not.toContain('"credentials"');
  expect(JSON.stringify(checked.execution)).not.toContain(SECRET);
  return { result, report, checked };
}

afterEach(async () => {
  for (const f of fixtures.splice(0)) {
    f.server?.closeAllConnections();
    if (f.server) await new Promise((done) => f.server.close(done));
    expect(f.state.active).toBe(0);
    const path = resolve(f.p.root);
    expect(dirname(path).toLowerCase()).toBe(resolve(tmpdir()).toLowerCase());
    expect(basename(path)).toMatch(/^loom-runner-/);
    rmSync(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

describe('explicit terminal collection through runBenchmark', () => {
  it('leaves default execution layout and result fields unchanged', async () => {
    const f = await fixture('disabled');
    const { result } = await execute(f);
    expect(result.ok).toBe(true);
    expect(result).not.toHaveProperty('terminal_export');
    expect(existsSync(join(f.prepared.run_directory, 'terminal-export'))).toBe(false);
    expect(f.state.exports).toBe(0);
  });

  it.each(['complete', 'incomplete', 'planned', 'mutate-connection'])(
    'collects %s metadata without repairing the original CLI evidence',
    async (mode) => {
      const f = await fixture(mode);
      const { result, report, checked } = await execute(f);
      expect(result.ok).toBe(mode !== 'incomplete');
      expect(result.trace_status).toBe(mode === 'incomplete' ? 'unavailable' : 'observed');
      expect(result.terminal_export.status).toBe('written');
      expect(report).toMatchObject({
        phase: 'finalized',
        skipped: null,
        task_verdict: 'not_assessed',
        native_cli_completion: 'not_assessed',
        raw_export_persisted: false,
        policy: POLICY,
        transport: { status: 'received', cleanup_closed: true },
        projection: { status: 'corroborated', stream_status: result.trace_status },
      });
      expect(report.transport.timeout_ms).toBeLessThanOrEqual(report.remaining_budget_ms);
      expect(report.transport.timeout_ms).toBeLessThan(5000);
      expect(f.state.starts).toBe(1);
      expect(f.state.exports).toBe(1);
      expect(f.state.authorized).toBe(true);
      expect(report.projection.stream_sha256).toBe(checked.execution.process.stdout_sha256);
      if (f.plan) expect(JSON.stringify(f.p.json(f.plan.plan_file))).not.toContain(SECRET);
      await expect(runBenchmark(f.options)).rejects.toThrow(/already executed/);
      expect(f.state.starts).toBe(1);
      expect(f.state.exports).toBe(1);
    }
  );

  it.each(['http-error', 'body-limit', 'projection-mismatch', 'abort-during-export', 'slow'])(
    'keeps a successful CLI verdict independent of %s',
    async (mode) => {
      const f = await fixture(mode);
      const { result, report } = await execute(f);
      expect(result.ok).toBe(true);
      expect(report.skipped).toBeNull();
      expect(report.transport.cleanup_closed).toBe(true);
      expect(f.state.exports).toBe(1);
      if (mode === 'projection-mismatch') {
        expect(report.transport.status).toBe('received');
        expect(report.projection.status).toBe('unavailable');
      } else {
        expect(report.transport.status).toBe('unavailable');
        expect(report.transport.failure).toBe(
          {
            'http-error': 'http-status',
            'body-limit': 'body-limit',
            'abort-during-export': 'aborted',
            slow: 'deadline',
          }[mode]
        );
        expect(report.projection).toBeNull();
      }
      if (mode === 'slow') {
        expect(report.transport.timeout_ms).toBeLessThan(1200);
        expect(report.transport.timeout_ms).toBeLessThanOrEqual(report.remaining_budget_ms);
      }
    }
  );

  it.each(['nonzero', 'timeout', 'spawn-failure', 'abort-during-process'])(
    'sends no export after %s',
    async (mode) => {
      const f = await fixture(mode);
      const { result, report } = await execute(f);
      expect(result.ok).toBe(mode === 'abort-during-process');
      expect(report.skipped).toBe(mode === 'abort-during-process' ? 'aborted' : 'process-failed');
      expect(report.transport).toBeNull();
      expect(f.state.exports).toBe(0);
    }
  );

  it('skips unknown session identity rather than probing or discovering sessions', async () => {
    const f = await fixture();
    f.p.runner.args[1] = "console.log('no native session');";
    f.p.save();
    const { result, report } = await execute(f);
    expect(result.ok).toBe(false);
    expect(report.skipped).toBe('missing-session');
    expect(f.state.exports).toBe(0);
  });

  it('does not change the CLI result when final sidecar persistence fails', async () => {
    const f = await fixture('persist-failure');
    const result = await runBenchmark(f.options);
    expect(result.ok).toBe(true);
    expect(result.terminal_export).toMatchObject({
      status: 'unavailable',
      report_sha256: null,
      error: 'artifact-write-failed',
    });
    expect(existsSync(join(f.prepared.run_directory, '.loom-run.lock'))).toBe(false);
    expect(
      validateBenchmarkExecution({ ...f.p, runId: f.prepared.run_id }).execution.trace.status
    ).toBe('observed');
  });

  (typeof globalThis.EventSource === 'function' ? it : it.skip)(
    'finalizes activity and terminal export independently against the same execution',
    async () => {
      const f = await fixture('both-diagnostics');
      const { result, report, checked } = await execute(f);
      expect(result.ok).toBe(true);
      expect(result.activity.status).toBe('written');
      expect(result.terminal_export.status).toBe('written');
      const activity = read(result.activity.report_file);
      expect(activity.execution_sha256).toBe(checked.sha256);
      expect(activity.observation.cleanup_closed).toBe(true);
      expect(report.execution_sha256).toBe(checked.sha256);
      expect(report.projection.status).toBe('corroborated');
      expect(f.state.events).toBe(1);
      expect(f.state.exports).toBe(1);
    }
  );
});

describe('terminal admission before launching a control command', () => {
  it('finalizes the terminal reservation when activity setup refuses its configuration', async () => {
    const f = await fixture();
    f.options.activity = {
      ...f.connection,
      sessionId: SESSION,
      quietAfterMs: 1,
      timeoutMs: -1,
    };
    await expect(runBenchmark(f.options)).rejects.toThrow(/could not start/);
    const directory = join(f.prepared.run_directory, 'terminal-export');
    const [file] = readdirSync(directory);
    expect(read(join(directory, file))).toMatchObject({
      phase: 'finalized',
      skipped: 'controller-failed',
      transport: null,
    });
    expect(f.state.events).toBe(0);
    expect(f.state.starts).toBe(0);
    expect(f.state.exports).toBe(0);
    expect(existsSync(join(f.prepared.run_directory, '.loom-run.lock'))).toBe(false);
  });
  it.each([
    'unconfirmed',
    'missing-connection',
    'missing-policy',
    'aborted',
    'bad-port',
    'bad-credentials',
    'extra-session',
    'invalid-policy',
    'wrong-format',
    'plan-drift',
  ])('rejects %s without a task or export request', async (mode) => {
    const f = await fixture(mode);
    if (mode === 'unconfirmed') f.options.execute = false;
    if (mode === 'missing-connection') delete f.options.terminalExport;
    if (mode === 'missing-policy') delete f.p.runner.terminal_export;
    if (mode === 'aborted') f.controller.abort(new Error(SECRET));
    if (mode === 'bad-port') f.connection.port = 0;
    if (mode === 'bad-credentials') f.connection.credentials = null;
    if (mode === 'extra-session') f.connection.sessionId = SESSION;
    if (mode === 'invalid-policy') f.p.runner.terminal_export.timeout_ms = 5001;
    if (mode === 'wrong-format') f.p.runner.kind = 'control';
    if (mode === 'plan-drift') f.p.runner.terminal_export.max_bytes--;
    f.p.save();
    await expect(runBenchmark(f.options)).rejects.toThrow();
    expect(f.state.starts).toBe(0);
    expect(f.state.exports).toBe(0);
    expect(existsSync(join(f.prepared.run_directory, 'execution.json'))).toBe(false);
    expect(existsSync(join(f.prepared.run_directory, '.loom-run.lock'))).toBe(false);
  });

  it('rejects a linked evidence directory before launch without changing its target', async () => {
    const f = await fixture();
    const target = join(f.p.root, 'outside');
    mkdirSync(target);
    const link = join(f.prepared.run_directory, 'terminal-export');
    symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');
    try {
      await expect(runBenchmark(f.options)).rejects.toThrow(/symlink|link/i);
      expect(readdirSync(target)).toEqual([]);
      expect(f.state.starts).toBe(0);
      expect(f.state.exports).toBe(0);
    } finally {
      unlinkSync(link);
    }
  });

  it('finalizes a reserved sidecar and releases the lock when process log reservation fails', async () => {
    const f = await fixture();
    put(f.prepared.run_directory, 'agent.stdout.log', 'existing evidence\n');
    await expect(runBenchmark(f.options)).rejects.toThrow(/EEXIST/);
    const directory = join(f.prepared.run_directory, 'terminal-export');
    const [file] = readdirSync(directory);
    expect(read(join(directory, file))).toMatchObject({
      phase: 'finalized',
      skipped: 'controller-failed',
      execution_sha256: null,
      transport: null,
    });
    expect(f.state.starts).toBe(0);
    expect(f.state.exports).toBe(0);
    expect(existsSync(join(f.prepared.run_directory, '.loom-run.lock'))).toBe(false);
  });

  it('skips an already expired outer deadline without opening an export connection', async () => {
    const f = await fixture();
    delete f.p.runner.terminal_export;
    delete f.options.terminalExport;
    f.p.save();
    const { checked } = await execute(f);
    const handle = reserveBenchmarkTerminalExport({
      directory: f.prepared.run_directory,
      runId: f.prepared.run_id,
      preparedSha256: checked.execution.prepared_sha256,
      runnerSha256: checked.execution.runner_sha256,
      runner: { ...f.p.runner, terminal_export: POLICY },
      connection: f.connection,
    });
    const input = {
      process: checked.execution.process,
      trace: checked.execution.trace,
      streamText: readFileSync(join(f.prepared.run_directory, 'agent.stdout.log'), 'utf8'),
      deadline: performance.now() - 1,
      executionSha256: checked.sha256,
    };
    const result = await handle.finish(input);
    expect(await handle.finish()).toEqual(result);
    expect(read(result.report_file)).toMatchObject({
      skipped: 'budget-exhausted',
      remaining_budget_ms: 0,
      transport: null,
    });
    expect(f.state.exports).toBe(0);
  });
});
