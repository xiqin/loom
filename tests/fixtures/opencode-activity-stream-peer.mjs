import { getEventListeners } from 'node:events';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { OpenCodeActivityStream } from '../../src/core/benchmark-opencode-activity-stream.js';

const SECRET = 'private-body-tool-error-session-canary';
const SESSION = `target-${SECRET}`;
const MAX_MESSAGE_CHARS = 1024 * 1024;

function event(type, data = {}) {
  return {
    id: `event-${SECRET}`,
    type,
    data: {
      sessionID: SESSION,
      assistantMessageID: `message-${SECRET}`,
      ordinal: 0,
      id: `tool-${SECRET}`,
      ...data,
    },
  };
}

async function until(predicate) {
  const deadline = performance.now() + 5000;
  while (!predicate()) {
    if (performance.now() >= deadline) throw new Error('Local SSE fixture timed out');
    await delay(5);
  }
}

async function drive(scenario, { stream, source, response, controller, send, sendRaw }) {
  let beforeClose;
  if (scenario.startsWith('terminal-')) {
    await send(event(`session.execution.${scenario.slice('terminal-'.length)}`));
    return;
  }
  switch (scenario) {
    case 'native-framing': {
      const delta = event('session.reasoning.delta', { delta: `分块正文-${SECRET}` });
      const json = JSON.stringify(delta);
      const split = json.indexOf('"data"');
      const bytes = Buffer.from(
        `\uFEFF: heartbeat\r\nid: ${SECRET}\r\ndata: ${json.slice(0, split)}\r\ndata: ${json.slice(split)}\r\n\r\n`
      );
      for (let offset = 0; offset < bytes.length; offset += 7) {
        response.write(bytes.subarray(offset, offset + 7));
        await delay(1);
      }
      await until(() => stream.snapshot().messages_received === 1);
      await send(event('session.execution.succeeded'));
      break;
    }
    case 'session-filter':
      await send(event('session.reasoning.delta', { delta: SECRET }));
      await send(event('session.execution.succeeded', { sessionID: `other-${SECRET}` }));
      await send(event('session.future', { sessionID: `other-${SECRET}` }));
      await delay(35);
      beforeClose = stream.snapshot();
      stream.close();
      break;
    case 'empty-and-comments':
      await send(event('session.reasoning.delta', { delta: '' }));
      response.write(': heartbeat\n\n: heartbeat\n\n');
      await delay(35);
      beforeClose = stream.snapshot();
      stream.close();
      break;
    case 'nonterminal':
      for (const type of [
        'session.reasoning.ended',
        'session.text.ended',
        'session.step.ended',
        'session.tool.success',
      ])
        await send(event(type));
      beforeClose = stream.snapshot();
      stream.close();
      break;
    case 'malformed-json':
      await sendRaw(`data: {"private":"${SECRET}"\n\n`);
      stream.close();
      break;
    case 'wrong-envelope':
      await send({ directory: SECRET, payload: event('session.execution.succeeded') });
      stream.close();
      break;
    case 'malformed-native':
      await send(event('session.reasoning.delta', { ordinal: null, delta: SECRET }));
      stream.close();
      break;
    case 'unknown-event':
      await send(event(`session.unknown-${SECRET}`, { delta: SECRET }));
      stream.close();
      break;
    case 'invalid-control':
      await send({ type: 'server.connected', data: { private: SECRET } });
      stream.close();
      break;
    case 'nonstring-message':
      source.dispatchEvent(new MessageEvent('message', { data: { private: SECRET } }));
      stream.close();
      break;
    case 'snapshot-copy': {
      const copy = stream.snapshot();
      copy.observation.event_counts.changed = 123;
      copy.observation.execution_status = 'succeeded';
      beforeClose = stream.snapshot();
      stream.close();
      break;
    }
    case 'eof':
    case 'socket-error':
      await send(event('session.reasoning.delta', { delta: SECRET }));
      if (scenario === 'eof') response.end();
      else response.destroy();
      break;
    case 'abort':
      await send(event('session.text.delta', { delta: SECRET }));
      controller.abort(new Error(SECRET));
      break;
    case 'timeout':
      await delay(35);
      beforeClose = stream.snapshot();
      break;
    case 'oversized':
      await sendRaw(`data: ${'x'.repeat(MAX_MESSAGE_CHARS + 1)}\n\n`);
      break;
    case 'limit-exact': {
      const value = event('session.text.delta', { delta: '' });
      value.data.delta = 'x'.repeat(MAX_MESSAGE_CHARS - JSON.stringify(value).length);
      await send(value);
      stream.close();
      break;
    }
    case 'duplicates':
      await send(event('session.text.delta', { delta: SECRET }));
      await send(event('session.text.delta', { delta: SECRET }));
      stream.close();
      break;
    case 'close-idempotent':
      stream.close();
      stream.close();
      controller.abort(new Error(SECRET));
      break;
    default:
      throw new Error('Unknown local scenario');
  }
  return beforeClose;
}

/** Real loopback HTTP only. No host binary, external URL, credentials or model API. */
export async function runActivityStreamScenario(scenario) {
  if (typeof globalThis.EventSource !== 'function')
    throw new Error('Run this local fixture with --experimental-eventsource');
  const controller = new AbortController();
  let response;
  let source;
  let stream;
  let responseClosed = false;
  const methods = [];
  const server = createServer((request, outgoing) => {
    methods.push(request.method);
    response = outgoing;
    outgoing.on('close', () => {
      responseClosed = true;
    });
    if (scenario === 'http-error') {
      outgoing.writeHead(503).end(SECRET);
      return;
    }
    if (scenario === 'wrong-content-type') {
      outgoing.writeHead(200, { 'content-type': 'application/json' }).end(SECRET);
      return;
    }
    outgoing.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    outgoing.flushHeaders();
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const watchdog = setTimeout(() => {
    stream?.close();
    source?.close();
    server.closeAllConnections();
  }, 10000);
  try {
    if (scenario === 'pre-abort') controller.abort(new Error(SECRET));
    source = new globalThis.EventSource(`http://127.0.0.1:${server.address().port}/event`);
    if (scenario === 'already-open') await until(() => source.readyState === 1);
    if (scenario === 'already-closed') source.close();
    const options = {
      sessionId: SESSION,
      quietAfterMs: 20,
      timeoutMs: scenario === 'timeout' ? 500 : 7000,
      signal: controller.signal,
    };
    const invalidOptions = {
      'invalid-session': { ...options, sessionId: '' },
      'invalid-quiet': { ...options, quietAfterMs: 0 },
      'invalid-signal': { ...options, signal: {} },
      'invalid-options': null,
    };
    if (
      scenario === 'already-open' ||
      scenario === 'already-closed' ||
      Object.hasOwn(invalidOptions, scenario)
    ) {
      let error;
      try {
        new OpenCodeActivityStream(
          source,
          Object.hasOwn(invalidOptions, scenario) ? invalidOptions[scenario] : options
        );
      } catch (caught) {
        error = caught.message;
      }
      return { error, state_after_rejection: source.readyState };
    }
    stream = new OpenCodeActivityStream(source, options);
    const sendRaw = async (data) => {
      const count = stream.snapshot().messages_received;
      response.write(data);
      await until(() => stream.snapshot().messages_received > count);
    };
    const send = (value) => sendRaw(`data: ${JSON.stringify(value)}\n\n`);
    let beforeClose;
    if (!['pre-abort', 'http-error', 'wrong-content-type'].includes(scenario)) {
      await until(() => response !== undefined);
      // Retry is deliberately tiny: a reconnect bug would be visible in request counts.
      response.write('retry: 1\n\n');
      if (scenario !== 'native-framing') {
        await send({ id: `connected-${SECRET}`, type: 'server.connected', data: {} });
      }
      beforeClose = await drive(scenario, { stream, source, response, controller, send, sendRaw });
    }
    const result = await stream.done;
    // A closed native EventSource is still an EventTarget; detached listeners must stay inert.
    source.dispatchEvent(
      new MessageEvent('message', {
        data: JSON.stringify(event('session.execution.succeeded')),
      })
    );
    source.dispatchEvent(new Event('error'));
    await delay(60);
    if (response) await until(() => responseClosed);
    return {
      result,
      before_close: beforeClose ?? null,
      after_close: stream.snapshot(),
      source_state: source.readyState,
      request_count: methods.length,
      methods,
      response_closed: responseClosed,
      listeners_after_close: {
        message: getEventListeners(source, 'message').length,
        error: getEventListeners(source, 'error').length,
        abort: getEventListeners(controller.signal, 'abort').length,
      },
    };
  } finally {
    clearTimeout(watchdog);
    stream?.close();
    source?.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const result = await runActivityStreamScenario(process.argv[2]);
  console.log(JSON.stringify(result));
}
