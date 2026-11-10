import assert from 'node:assert/strict';
import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { runBenchmark, validateBenchmarkExecution } from '../../src/core/benchmark-runner.js';
import { prepareBenchmark, readBenchmarkArtifact } from '../../src/core/benchmark-workspace.js';
import { planBenchmark } from '../../src/core/benchmark-plan.js';
import { benchmarkProject } from '../helpers/benchmark-project.js';
import { put } from '../helpers/quality-project.js';

const SECRET = 'controller-sidecar-private-canary';
const SESSION = `session-${SECRET}`;
const credentials = { username: 'opencode', password: SECRET };
const auth = `Basic ${Buffer.from(`opencode:${SECRET}`).toString('base64')}`;
const read = (file) => JSON.parse(readFileSync(file, 'utf8'));
const frame = (type, data = {}) => `data: ${JSON.stringify({ id: SECRET, type, data })}\n\n`;

async function until(predicate) {
  const deadline = performance.now() + 7000;
  while (!predicate()) {
    if (performance.now() >= deadline) throw new Error('Activity controller fixture timed out');
    await delay(20);
  }
}

function childScript(port, scenario) {
  const start = "require('node:fs').appendFileSync('.controller-started','1\\n');";
  if (scenario === 'timeout') return `${start} setInterval(()=>{},1000);`;
  const wait = scenario === 'sampling' ? 2300 : scenario === 'persist-fail' ? 1300 : 80;
  const code = scenario === 'nonzero' ? 3 : 0;
  return `${start} require('node:http').get({hostname:'127.0.0.1',port:${port},path:'/trigger'},r=>{r.resume();r.on('end',()=>setTimeout(()=>{console.log('NODE_CONTROL_ONLY');process.exit(${code})},${wait}));}).on('error',()=>process.exit(9));`;
}

function reports(directory) {
  const path = join(directory, 'activity');
  if (!existsSync(path) || lstatSync(path).isSymbolicLink()) return [];
  return readdirSync(path)
    .filter((file) => /^[a-f0-9-]{36}\.json$/.test(file))
    .map((file) => join(path, file));
}

function trigger(context, response) {
  const { scenario, state, prepared, controller } = context;
  if (scenario === 'persist-fail') {
    const [path] = reports(prepared.run_directory);
    assert.ok(path);
    unlinkSync(path);
    mkdirSync(path);
  }
  if (scenario === 'source-drop') state.source?.destroy();
  if (scenario === 'abort') controller.abort(new Error(SECRET));
  if (scenario === 'foreign') {
    state.source?.write(frame('session.execution.succeeded', { sessionID: `other-${SECRET}` }));
  }
  if (['success', 'planned', 'nonzero', 'repeat'].includes(scenario) && state.source) {
    state.source.write(
      frame('session.reasoning.delta', {
        sessionID: SESSION,
        assistantMessageID: SECRET,
        ordinal: 0,
        delta: SECRET,
      })
    );
    state.source.once('close', () => response.end());
    state.source.write(frame('session.execution.succeeded', { sessionID: SESSION }));
    return;
  }
  response.end();
}

function subscribe(context, request, response) {
  const { scenario, state, project, prepared, plan } = context;
  state.eventRequests++;
  state.authorized = request.headers.authorization === auth;
  response.on('close', () => {
    state.closed = true;
  });
  if (scenario === 'unauthorized' || !state.authorized) {
    response.writeHead(401).end(SECRET);
    return;
  }
  state.source = response;
  if (scenario === 'workspace-drift')
    appendFileSync(join(prepared.workspace, 'TASK.md'), '\nchanged during readiness\n');
  if (scenario === 'runner-drift') {
    project.runner.budget = 'changed during readiness';
    project.save();
  }
  if (scenario === 'plan-drift') {
    const value = project.json(plan.plan_file);
    value.cells.pop();
    put(project.specDir, plan.plan_file, value);
  }
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  response.write('retry: 1\n\n');
  if (scenario === 'no-handshake') return;
  response.write(frame('server.connected'));
  if (scenario === 'preterminal')
    response.write(frame('session.execution.succeeded', { sessionID: SESSION }));
}

function readArtifacts(context) {
  const { prepared } = context;
  const files = reports(prepared.run_directory);
  const file = files[0];
  const report = file && lstatSync(file).isFile() ? read(file) : null;
  const executionPath = join(prepared.run_directory, 'execution.json');
  const execution = existsSync(executionPath) ? read(executionPath) : null;
  const marker = join(prepared.workspace, '.controller-started');
  const processRequests = existsSync(marker)
    ? readFileSync(marker, 'utf8').trim().split('\n').length
    : 0;
  return { files, file, report, execution, processRequests };
}

function inspectBindings(context, result, artifacts) {
  const { project, prepared } = context;
  const { file, report, execution } = artifacts;
  const checked = Boolean(execution?.process);
  if (checked) validateBenchmarkExecution({ ...project, runId: prepared.run_id });
  const activityHashMatches = result?.activity?.report_sha256
    ? readBenchmarkArtifact(prepared.run_directory, `activity/${basename(file)}`).sha256 ===
      result.activity.report_sha256
    : null;
  const executionHashMatches =
    report?.execution_sha256 && checked
      ? readBenchmarkArtifact(prepared.run_directory, 'execution.json').sha256 ===
        report.execution_sha256
      : null;
  const bindingsMatch =
    report && checked
      ? report.run_id === execution.run_id &&
        report.prepared_sha256 === execution.prepared_sha256 &&
        report.runner_sha256 === execution.runner_sha256
      : null;
  return {
    activity_hash_matches: activityHashMatches,
    execution_checked: checked,
    execution_hash_matches: executionHashMatches,
    bindings_match: bindingsMatch,
  };
}

function outcome(context, details) {
  const { scenario, prepared, project, state } = context;
  const artifacts = readArtifacts(context);
  const { files, report, execution, processRequests } = artifacts;
  return {
    scenario,
    ...details,
    report,
    report_count: files.length,
    private_values_absent:
      !report || [SECRET, SESSION, auth].every((value) => !JSON.stringify(report).includes(value)),
    ...inspectBindings(context, details.result, artifacts),
    process_requests: processRequests,
    event_requests: state.eventRequests,
    event_closed: state.eventRequests === 0 || state.closed,
    lock_released: !existsSync(join(prepared.run_directory, '.loom-run.lock')),
    execution_status: execution?.status ?? null,
    execution_written: Boolean(execution),
    process: execution?.process ?? null,
    execution_has_activity: execution ? Object.hasOwn(execution, 'activity') : false,
    model_kind: execution?.kind ?? null,
    outside_unchanged:
      scenario === 'linked-report'
        ? read(join(project.root, 'outside-report/sentinel.json')).unchanged
        : null,
    metadata_copied_into_runner: JSON.stringify(project.runner).includes(SECRET),
    metadata_copied_into_plan: context.plan
      ? JSON.stringify(project.json(context.plan.plan_file)).includes(SECRET)
      : false,
  };
}

/** Public controller + real HTTP, filesystem and Node process. Never invokes a host/model. */
export async function runActivityControllerScenario(scenario) {
  const controller = new AbortController();
  const context = {
    scenario,
    controller,
    project: null,
    prepared: null,
    plan: null,
    state: { source: null, eventRequests: 0, closed: false, authorized: false },
  };
  const server = createServer((request, response) => {
    if (request.url === '/trigger') trigger(context, response);
    else if (request.url === '/api/event') subscribe(context, request, response);
    else response.writeHead(404).end();
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const project = benchmarkProject(childScript(server.address().port, scenario));
  context.project = project;
  project.runner.timeout_ms = scenario === 'timeout' ? 500 : 7000;
  project.save();
  if (['planned', 'plan-drift'].includes(scenario))
    context.plan = planBenchmark({ ...project, taskIds: ['DEV-001'], repetitions: 1 });
  const prepared = prepareBenchmark({
    ...project,
    taskId: 'DEV-001',
    variant: 'concise',
    ...(context.plan ? { planSha256: context.plan.plan_sha256 } : {}),
  });
  context.prepared = prepared;
  const Native = globalThis.EventSource;
  let result = null;
  let error = null;
  let repeatError = null;
  let during = null;
  let pending;
  try {
    if (scenario === 'missing-capability') globalThis.EventSource = undefined;
    if (scenario === 'abort-before') controller.abort(new Error(SECRET));
    if (scenario === 'log-collision') put(prepared.run_directory, 'agent.stdout.log', 'sentinel');
    if (scenario === 'linked-report') {
      const outside = join(project.root, 'outside-report');
      mkdirSync(outside);
      put(outside, 'sentinel.json', { unchanged: true });
      symlinkSync(
        outside,
        join(prepared.run_directory, 'activity'),
        process.platform === 'win32' ? 'junction' : 'dir'
      );
    }
    const options = {
      ...project,
      runId: prepared.run_id,
      execute: scenario !== 'unconfirmed',
      ...(context.plan ? { planFile: context.plan.plan_file } : {}),
      ...(scenario === 'disabled'
        ? {}
        : {
            activity: {
              port: scenario === 'invalid-config' ? 0 : server.address().port,
              sessionId: SESSION,
              quietAfterMs: 50,
              timeoutMs: scenario === 'no-handshake' ? 150 : 6000,
              credentials,
              signal: controller.signal,
            },
          }),
    };
    try {
      pending = runBenchmark(options);
      // Retain the original promise for assertions while guaranteeing fixture cleanup on probe failure.
      pending.catch(() => {});
      if (scenario === 'sampling') {
        await until(() => {
          const [file] = reports(prepared.run_directory);
          if (!file || !existsSync(join(prepared.workspace, '.controller-started'))) return false;
          const snapshot = read(file);
          if (snapshot.snapshots_written < 4) return false;
          during = snapshot;
          return true;
        });
      }
      result = await pending;
      if (scenario === 'repeat') {
        try {
          await runBenchmark(options);
        } catch (caught) {
          repeatError = caught.message;
        }
      }
    } catch (caught) {
      error = caught.message;
    }
    globalThis.EventSource = Native;
    await until(() => context.state.eventRequests === 0 || context.state.closed);
    return outcome(context, { result, error, repeat_error: repeatError, during });
  } finally {
    if (pending) await pending.catch(() => {});
    globalThis.EventSource = Native;
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    const target = realpathSync(project.root);
    assert.equal(dirname(target), realpathSync(tmpdir()));
    assert.ok(basename(target).startsWith('loom-runner-'));
    rmSync(target, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url))
  console.log(JSON.stringify(await runActivityControllerScenario(process.argv[2])));
