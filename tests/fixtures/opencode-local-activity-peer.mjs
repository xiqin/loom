import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { connectLocalOpenCodeActivity } from '../../src/core/benchmark-opencode-local-activity.js';

const SECRET = 'local-activity-private-canary';
const credentials = { username: 'opencode', password: `fixture-${SECRET}-密码` };
const header = `Basic ${Buffer.from(`${credentials.username}:${credentials.password}`).toString('base64')}`;
const target = `session-${SECRET}`;
const LIMIT = 4 * 1024 * 1024;

async function until(predicate) {
  const deadline = performance.now() + 5000;
  while (!predicate()) {
    if (performance.now() > deadline) throw new Error('Local connection fixture timed out');
    await delay(5);
  }
}

function frame(type, data = {}) {
  return `data: ${JSON.stringify({
    id: `event-${SECRET}`,
    type,
    data,
  })}\n\n`;
}

async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
}

function respond(scenario, request, response, redirectPort) {
  if (scenario.startsWith('redirect-')) {
    response
      .writeHead(Number(scenario.slice(9)), {
        location: `http://127.0.0.1:${redirectPort}/${SECRET}`,
        'set-cookie': `private=${SECRET}`,
      })
      .end(SECRET);
    return;
  }
  if (
    ['auth-missing', 'auth-wrong'].includes(scenario) &&
    request.headers.authorization !== header
  ) {
    response.writeHead(401, { 'www-authenticate': 'Basic realm="fixture"' }).end(SECRET);
    return;
  }
  if (scenario === 'http-error') {
    response.writeHead(500).end(SECRET);
    return;
  }
  if (scenario === 'socket-error') {
    response.destroy();
    return;
  }
  if (scenario === 'upgrade') {
    response.writeHead(101, { connection: 'Upgrade', upgrade: 'websocket' }).end();
    return;
  }
  if (scenario === 'held-headers') return;
  const headers = { 'content-type': 'text/event-stream; charset=utf-8' };
  if (scenario === 'wrong-content-type') headers['content-type'] = 'application/json';
  if (scenario === 'missing-content-type') delete headers['content-type'];
  if (scenario === 'compressed') headers['content-encoding'] = 'gzip';
  if (scenario === 'identity') headers['content-encoding'] = 'identity';
  response.writeHead(200, headers);
  response.flushHeaders();
  if (['wrong-content-type', 'missing-content-type', 'compressed'].includes(scenario)) {
    response.end(SECRET);
    return;
  }
  if (scenario === 'oversized' || scenario === 'limit-exact') {
    response.end('x'.repeat(LIMIT + (scenario === 'oversized' ? 1 : 0)));
    return;
  }
  response.write('retry: 1\n\n: heartbeat\n\n');
  response.write(frame('server.connected'));
  if (scenario === 'body-error') {
    setTimeout(() => response.destroy(), 25);
    return;
  }
  if (['abort', 'timeout', 'close-twice', 'snapshot', 'relay-guards'].includes(scenario)) return;
  response.write(
    frame('session.reasoning.delta', {
      sessionID: target,
      assistantMessageID: SECRET,
      ordinal: 0,
      delta: SECRET,
    })
  );
  if (scenario === 'eof') {
    response.end();
    return;
  }
  response.write(frame('session.execution.succeeded', { sessionID: target }));
}

/** All network surfaces are owned loopback HTTP servers; no model or host command. */
export async function runLocalActivityScenario(scenario) {
  const requests = [];
  let redirectRequests = 0;
  let responseClosed = false;
  let connection;
  let beforeClose = null;
  let relayUrl;
  const relayStatuses = [];
  const NativeEventSource = globalThis.EventSource;
  const controller = new AbortController();
  const redirect = createServer((_request, response) => {
    redirectRequests++;
    response.end(SECRET);
  });
  await listen(redirect);
  const server = createServer((request, response) => {
    requests.push({
      method: request.method,
      path_is_expected: request.url === '/api/event',
      auth_matches: request.headers.authorization === header,
      auth_absent: request.headers.authorization === undefined,
      cookie_absent: request.headers.cookie === undefined,
      identity_encoding: request.headers['accept-encoding'] === 'identity',
    });
    response.on('close', () => {
      responseClosed = true;
    });
    respond(scenario, request, response, redirect.address().port);
  });
  await listen(server);
  try {
    if (scenario === 'pre-abort') controller.abort(new Error(SECRET));
    let rejection = null;
    try {
      if (scenario === 'relay-guards') {
        // Observe the network constructor argument; parsing still uses a real native EventSource.
        globalThis.EventSource = new Proxy(NativeEventSource, {
          construct(target, args) {
            relayUrl = args[0];
            return Reflect.construct(target, args);
          },
        });
      }
      const pending = connectLocalOpenCodeActivity({
        port: server.address().port,
        sessionId: target,
        quietAfterMs: 20,
        timeoutMs: ['timeout', 'held-headers'].includes(scenario) ? 500 : 7000,
        credentials: ['no-auth', 'auth-missing'].includes(scenario)
          ? undefined
          : scenario === 'auth-wrong'
            ? { ...credentials, password: `wrong-${SECRET}` }
            : credentials,
        signal: controller.signal,
      });
      if (scenario === 'abort-during-setup') controller.abort(new Error(SECRET));
      connection = await pending;
    } catch (error) {
      rejection = error.message;
    } finally {
      globalThis.EventSource = NativeEventSource;
    }
    if (rejection) return { rejection, requests, redirect_requests: redirectRequests };
    if (['abort', 'close-twice', 'snapshot', 'relay-guards'].includes(scenario)) {
      await until(() => connection.snapshot().stream.control_messages === 1);
      beforeClose = connection.snapshot();
      if (scenario === 'relay-guards') {
        for (const [url, method] of [
          [new URL('/wrong-route', relayUrl), 'GET'],
          [relayUrl, 'POST'],
          [relayUrl, 'GET'],
        ]) {
          const response = await fetch(url, {
            method,
            redirect: 'error',
            signal: AbortSignal.timeout(3000),
            headers: { cookie: SECRET, authorization: SECRET },
          });
          relayStatuses.push(response.status);
          await response.arrayBuffer();
        }
      }
      if (scenario === 'abort') controller.abort(new Error(SECRET));
      else {
        if (scenario === 'snapshot') {
          const copy = connection.snapshot();
          copy.received_body_bytes = -100;
          copy.stream.observation.execution_status = 'succeeded';
        }
        connection.close();
        connection.close();
      }
    }
    const result = await connection.done;
    await delay(50);
    if (requests.length) await until(() => responseClosed);
    return {
      result,
      before_close: beforeClose,
      after_close: connection.snapshot(),
      requests,
      redirect_requests: redirectRequests,
      response_closed: responseClosed,
      relay_statuses: relayStatuses,
    };
  } finally {
    connection?.close();
    if (connection) await connection.done;
    server.closeAllConnections();
    redirect.closeAllConnections();
    await Promise.all([
      new Promise((resolve) => server.close(resolve)),
      new Promise((resolve) => redirect.close(resolve)),
    ]);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url))
  console.log(JSON.stringify(await runLocalActivityScenario(process.argv[2])));
