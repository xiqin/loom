import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

/** Own exactly one server process; retain hashes, never host output or credentials. */
export function startOwnedOpenCodeService({ binary, cwd, env, password }) {
  assert.ok(typeof password === 'string' && password.length >= 16);
  const authorization = `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`;
  const output = Object.fromEntries(
    ['stdout', 'stderr'].map((name) => [name, { bytes: 0, digest: createHash('sha256') }])
  );
  const state = { closed: false, port: null, failure: null, result: null };
  let stopping = false;
  const collectionWindows = new Set();
  function finishCollectionWindows() {
    for (const finishWindow of collectionWindows) finishWindow();
  }
  const requests = [];
  const child = spawn(binary, ['serve', '--hostname', '127.0.0.1', '--port', '0'], {
    cwd,
    env: { ...env, OPENCODE_PASSWORD: password },
    windowsHide: true,
    detached: process.platform !== 'win32',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const ended = new Promise((done) => {
    child.on('error', () => {
      state.failure = 'owned-service-error';
    });
    child.on('close', (code, signal) => {
      state.closed = true;
      state.result = { code, signal };
      finishCollectionWindows();
      done();
    });
  });
  function stop() {
    stopping = true;
    finishCollectionWindows();
    if (!child.pid || state.closed) return;
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
        timeout: 5000,
      });
    } else {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        child.kill('SIGKILL');
      }
    }
  }
  let text = '';
  for (const name of ['stdout', 'stderr']) {
    child[name].on('data', (chunk) => {
      output[name].bytes += chunk.length;
      output[name].digest.update(chunk);
      if (output.stdout.bytes + output.stderr.bytes > 2 * 1024 * 1024) {
        state.failure = 'owned-service-output-limit';
        stop();
        return;
      }
      text = (text + chunk.toString('utf8')).slice(-65536);
      const match = text.match(/http:\/\/127\.0\.0\.1:(\d+)/);
      if (match) state.port = Number(match[1]);
    });
  }

  // Deliberately exclude prompt, generate, resume, skill, and empty-title PATCH.
  const routes = {
    info: ['GET', '/api/info', 200],
    provider: ['GET', '/api/provider/seasun', 200],
    models: ['GET', '/api/model', 200],
    agent: ['GET', '/api/agent/loom-economy-pilot', 200],
    integration: ['GET', '/api/integration/:id', 200],
    create: ['POST', '/api/session', 200],
    session: ['GET', '/api/session/:id', 200],
    messages: ['GET', '/api/session/:id/message', 200],
    interrupt: ['POST', '/api/session/:id/interrupt?resume=false', 200],
    remove: ['DELETE', '/api/session/:id', 204],
    absent: ['GET', '/api/session/:id', 404],
  };
  async function metadata(operation, { id, payload } = {}) {
    assert.ok(Object.hasOwn(routes, operation), 'Only fixed metadata operations are allowed');
    const [method, route, expected] = routes[operation];
    if (route.includes(':id')) assert.match(id, /^[A-Za-z0-9_-]{1,160}$/);
    if (operation === 'create') assert.ok(payload?.title?.trim(), 'A nonempty title is required');
    else assert.equal(payload, undefined);
    assert.ok(state.port && !state.closed && !state.failure, 'Owned service is unavailable');
    const response = await fetch(
      `http://127.0.0.1:${state.port}${route.replace(':id', encodeURIComponent(id ?? ''))}`,
      {
        method,
        headers: { authorization, ...(payload ? { 'content-type': 'application/json' } : {}) },
        ...(payload ? { body: JSON.stringify(payload) } : {}),
        redirect: 'error',
        signal: AbortSignal.timeout(1500),
      }
    );
    const chunks = [];
    let bytes = 0;
    for await (const chunk of response.body ?? []) {
      bytes += chunk.length;
      if (bytes > 2 * 1024 * 1024) throw new Error('Metadata body exceeds limit');
      chunks.push(chunk);
    }
    const body = Buffer.concat(chunks);
    requests.push({
      operation,
      method,
      route,
      status: response.status,
      response_bytes: bytes,
      response_sha256: createHash('sha256').update(body).digest('hex'),
    });
    assert.equal(response.status, expected, `Metadata operation failed: ${operation}`);
    return expected === 200 ? JSON.parse(body.toString('utf8')) : null;
  }
  async function ready() {
    const deadline = performance.now() + 45000;
    while (performance.now() < deadline) {
      assert.equal(state.closed || Boolean(state.failure), false, 'Owned service exited');
      if (state.port) {
        let value;
        try {
          value = await metadata('info');
        } catch {
          const last = requests.at(-1);
          if (last?.status && last.status !== 503)
            throw new Error('Owned service readiness rejected');
        }
        if (value) {
          assert.equal(value.version, '2.1.1');
          return value.version;
        }
      }
      await delay(100);
    }
    throw new Error('Owned service readiness timed out');
  }
  async function interrupt(id) {
    try {
      const value = await metadata('interrupt', { id });
      assert.equal(typeof value.interrupted, 'boolean');
      return { status: 'observed', interrupted: value.interrupted };
    } catch {
      return { status: 'unavailable', interrupted: null };
    }
  }
  let closing;
  function close() {
    if (closing) return closing;
    closing = (async () => {
      stop();
      let timer;
      try {
        await Promise.race([ended, new Promise((done) => (timer = setTimeout(done, 8000)))]);
      } finally {
        clearTimeout(timer);
      }
      return {
        closed: state.closed,
        process_result: state.result,
        failure: state.failure,
        termination: 'owned-process-tree-forced-stop',
        output: Object.fromEntries(
          Object.entries(output).map(([name, row]) => [
            name,
            { bytes: row.bytes, sha256: row.digest.digest('hex') },
          ])
        ),
      };
    })();
    return closing;
  }
  function armDeadline(id, timeoutMs) {
    assert.match(id, /^ses_[A-Za-z0-9]+$/);
    assert.ok(Number.isSafeInteger(timeoutMs) && timeoutMs >= 100 && timeoutMs <= 180000);
    assert.ok(
      state.port && !stopping && !state.closed && !state.failure,
      'Owned service is unavailable'
    );
    const port = state.port;
    const expiresAt = performance.now() + timeoutMs;
    const collectionUntil = expiresAt - 1500;
    const collection = new AbortController();
    if (performance.now() >= collectionUntil) collection.abort();
    let finished = false;
    const deadline = { expired: false, interrupt: null };
    let pending;
    const soft = setTimeout(
      () => {
        collection.abort();
        pending = interrupt(id).then((value) => {
          deadline.interrupt = value;
        });
      },
      Math.max(0, timeoutMs - 1500)
    );
    const hard = setTimeout(() => {
      collection.abort();
      deadline.expired = true;
      stop();
    }, timeoutMs);
    function finishWindow() {
      finished = true;
      collection.abort();
      clearTimeout(soft);
      clearTimeout(hard);
      collectionWindows.delete(finishWindow);
    }
    collectionWindows.add(finishWindow);
    return {
      state: deadline,
      remainingMs() {
        return finished || stopping || state.closed || state.failure
          ? 0
          : Math.max(0, Math.floor(expiresAt - performance.now()));
      },
      get terminalExport() {
        if (
          finished ||
          stopping ||
          state.closed ||
          state.failure ||
          performance.now() >= collectionUntil
        )
          collection.abort();
        return {
          port,
          credentials: { username: 'opencode', password },
          signal: collection.signal,
        };
      },
      async finish() {
        finishWindow();
        await pending;
        return { ...deadline };
      },
    };
  }
  return { state, requests, metadata, ready, interrupt, armDeadline, stop, close };
}
