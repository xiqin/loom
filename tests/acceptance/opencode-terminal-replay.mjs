import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import {
  recordBenchmarkProcess,
  benchmarkProcessPassed,
} from '../../src/core/benchmark-process.js';
import { parseBenchmarkTrace } from '../../src/core/benchmark-runner.js';
import { collectLocalOpenCodeExport } from '../../src/core/benchmark-opencode-export.js';
import { reconcileOpenCodeSession } from '../../src/core/benchmark-opencode-session.js';
import { codexSmokeEnvironment } from '../../src/core/host-smoke.js';
import {
  REPLAY_AGENT,
  REPLAY_PROMPT,
  REPLAY_SESSION,
  startTerminalPeer,
} from '../helpers/opencode-terminal-peer.mjs';

const script = fileURLToPath(import.meta.url);
const root = resolve(dirname(script), '../..');
const binaryDigest = '39b9df25675050b1162e30d09326231bde84bf6db9c63605d1a68221bd091517';
const hash = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');

async function client() {
  let text = '';
  for await (const chunk of process.stdin) {
    text += chunk.toString('utf8');
    assert.ok(Buffer.byteLength(text) <= 4096);
  }
  const input = JSON.parse(text);
  assert.equal(hash(input.binary), binaryDigest);
  assert.ok(Number.isInteger(input.port) && input.port >= 1 && input.port <= 65535);
  assert.match(input.password, /^[a-f0-9-]{36}$/);
  const home = join(process.cwd(), 'home');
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
  const child = spawn(
    input.binary,
    [
      'run',
      '--server',
      `http://127.0.0.1:${input.port}`,
      '--session',
      REPLAY_SESSION,
      '--agent',
      REPLAY_AGENT,
      '--model',
      'offline/fixture',
      '--format',
      'json',
      REPLAY_PROMPT,
    ],
    {
      cwd: process.cwd(),
      windowsHide: true,
      stdio: ['ignore', 'inherit', 'inherit'],
      env: {
        ...codexSmokeEnvironment(home),
        APPDATA: join(home, 'AppData/Roaming'),
        LOCALAPPDATA: join(home, 'AppData/Local'),
        XDG_CONFIG_HOME: join(home, '.config'),
        XDG_DATA_HOME: join(home, '.local/share'),
        XDG_CACHE_HOME: join(home, '.cache'),
        XDG_STATE_HOME: join(home, '.local/state'),
        OPENCODE_PASSWORD: input.password,
        CI: '1',
        NO_COLOR: '1',
      },
    }
  );
  child.on('error', () => {
    process.exitCode = 1;
  });
  child.on('close', (code) => {
    process.exitCode = code ?? 1;
  });
}

async function until(predicate, running) {
  const deadline = performance.now() + 10000;
  while (!predicate()) {
    assert.equal(running.closed, false, 'Replay client exited before the expected observation');
    assert.ok(performance.now() < deadline, 'Replay handshake deadline expired');
    await delay(20);
  }
}

async function terminalCollection(peer, directory, name, processResult, streamText) {
  const snapshot = await collectLocalOpenCodeExport({
    port: peer.port,
    sessionId: REPLAY_SESSION,
    credentials: { username: 'opencode', password: peer.password },
    timeoutMs: 2000,
    maxBytes: 65536,
  });
  const projection = reconcileOpenCodeSession({
    streamText,
    exportText: snapshot.exportText,
    model: 'offline/fixture',
    agent: REPLAY_AGENT,
    startedAt: processResult.started_at,
    finishedAt: processResult.finished_at,
  });
  const evidence = {
    transport: snapshot.report,
    projection,
    cli_trace_promoted: false,
    raw_export_persisted: false,
    task_verdict: 'not_assessed',
  };
  const text = `${JSON.stringify(evidence, null, 2)}\n`;
  assert.equal(text.includes(peer.password), false);
  const file = `${name}.projection.json`;
  writeFileSync(join(directory, file), text, { flag: 'wx' });
  assert.equal(snapshot.report.status, 'received');
  assert.equal(snapshot.report.upstream_requests, 1);
  assert.equal(snapshot.report.cleanup_closed, true);
  assert.equal(projection.status, 'corroborated');
  assert.equal(projection.stream_status, name === 'before-wait' ? 'observed' : 'unavailable');
  assert.equal(projection.usage.invoice_cost_usd, null);
  return { file, sha256: hash(join(directory, file)), ...evidence };
}

async function scenario(binary, directory, name, collect) {
  const temporary = realpathSync(tmpdir());
  const runtime = mkdtempSync(join(temporary, 'loom-terminal-replay-'));
  const peer = await startTerminalPeer({ scenario: name, directory: runtime });
  const running = { closed: false };
  const processPromise = recordBenchmarkProcess({
    directory,
    prefix: name,
    command: process.execPath,
    args: [script, '--client'],
    cwd: runtime,
    input: JSON.stringify({ binary, port: peer.port, password: peer.password }),
    timeoutMs: 15000,
  }).finally(() => {
    running.closed = true;
  });
  const stdout = join(directory, `${name}.stdout.log`);
  function events() {
    if (!existsSync(stdout)) return [];
    const text = readFileSync(stdout, 'utf8');
    return text
      .split(/\r?\n/)
      .filter(Boolean)
      .flatMap((line) => {
        try {
          return [JSON.parse(line)];
        } catch {
          return [];
        }
      });
  }
  let processResult;
  try {
    await until(
      () => peer.state.wait_pending && events().some((event) => event.type === 'text'),
      running
    );
    if (name === 'before-wait') {
      peer.emitTerminal();
      await until(() => events().some((event) => event.type === 'step_finish'), running);
    }
    peer.releaseWait();
    processResult = await processPromise;
    assert.equal(benchmarkProcessPassed(processResult), true);
    const streamText = readFileSync(stdout, 'utf8');
    const trace = parseBenchmarkTrace(streamText, 'opencode-jsonl');
    assert.equal(trace.status, name === 'before-wait' ? 'observed' : 'unavailable');
    assert.equal(trace.opencode.finished_steps, name === 'before-wait' ? 1 : 0);
    assert.equal(peer.state.events_sent.includes('session.step.ended'), name !== 'missing-step');
    assert.equal(peer.state.protocol_prompts, 1);
    const collection = collect
      ? await terminalCollection(peer, directory, name, processResult, streamText)
      : null;
    assert.equal(hash(stdout), processResult.stdout_sha256);
    assert.deepEqual(parseBenchmarkTrace(readFileSync(stdout, 'utf8'), 'opencode-jsonl'), trace);
    assert.deepEqual(peer.state.unexpected, []);
    return {
      scenario: name,
      ok: true,
      process: processResult,
      trace,
      collection,
      peer: peer.snapshot(),
      expected_incomplete_trace: name !== 'before-wait',
      late_terminal_loss_reproduced: name === 'after-wait',
      provider_requests: 0,
    };
  } catch (error) {
    const failure = error.code === 'ERR_ASSERTION' ? 'replay-assertion-failed' : 'replay-failed';
    processResult = await processPromise;
    return {
      scenario: name,
      ok: false,
      failure,
      process: processResult,
      peer: peer.snapshot(),
      provider_requests: 0,
    };
  } finally {
    await peer.close();
    await processPromise;
    assert.equal(dirname(realpathSync(runtime)), temporary);
    assert.ok(basename(runtime).startsWith('loom-terminal-replay-'));
    rmSync(runtime, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    assert.equal(existsSync(runtime), false);
  }
}

if (process.argv[2] === '--client') {
  await client();
} else {
  const [binary, target, mode] = process.argv.slice(2);
  assert.ok(binary && target && process.argv.length <= 5);
  assert.ok(mode === undefined || mode === '--collect-export');
  assert.equal(hash(binary), binaryDigest);
  const directory = resolve(target);
  mkdirSync(directory);
  const sources = [
    script,
    join(root, 'tests/helpers/opencode-terminal-peer.mjs'),
    join(root, 'src/core/benchmark-opencode-trace.js'),
    join(root, 'src/core/benchmark-runner.js'),
    join(root, 'src/core/benchmark-opencode-export.js'),
    join(root, 'src/core/benchmark-opencode-session.js'),
  ];
  const sourceBefore = Object.fromEntries(sources.map((file) => [file, hash(file)]));
  const rows = [];
  for (const name of ['before-wait', 'after-wait', 'missing-step']) {
    rows.push(await scenario(binary, directory, name, mode === '--collect-export'));
    if (!rows.at(-1).ok) break;
  }
  for (const [file, expected] of Object.entries(sourceBefore)) assert.equal(hash(file), expected);
  const result = {
    schema_version: 1,
    authority: 'synthetic-loopback-protocol-replay-not-provider-or-historical-causal-attestation',
    binary_sha256: binaryDigest,
    source_hashes: sourceBefore,
    ok: rows.length === 3 && rows.every((row) => row.ok),
    rows,
    model_requests: 0,
    terminal_export_requested: mode === '--collect-export',
    real_service_started: false,
    historical_records_changed: false,
    owned_protocol_peers_closed: true,
    isolated_runtimes_removed: true,
  };
  writeFileSync(join(directory, 'result.json'), `${JSON.stringify(result, null, 2)}\n`, {
    flag: 'wx',
  });
  console.log(
    JSON.stringify({
      directory,
      ok: result.ok,
      scenarios: rows.map((row) => ({
        scenario: row.scenario,
        ok: row.ok,
        failure: row.failure ?? null,
        trace: row.trace?.status ?? null,
      })),
    })
  );
  if (!result.ok) process.exitCode = 1;
}
