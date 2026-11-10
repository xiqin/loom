// @ts-check
import { randomBytes } from 'node:crypto';
import { createServer, request } from 'node:http';
import { Transform, pipeline } from 'node:stream';
import { OpenCodeActivityStream } from './benchmark-opencode-activity-stream.js';

/** @typedef {import('./benchmark-activity-contracts.js').LocalActivityOptions} Options */
/** @typedef {import('./benchmark-activity-contracts.js').LocalActivityConnection} Connection */
/** @typedef {import('./benchmark-activity-contracts.js').LocalActivitySnapshot} Snapshot */
/** @typedef {import('./benchmark-activity-contracts.js').LocalActivityFailure} Failure */

const BODY_LIMIT = 4 * 1024 * 1024;
const KEYS = new Set(['port', 'sessionId', 'quietAfterMs', 'timeoutMs', 'credentials', 'signal']);

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function object(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** @param {unknown} value @param {number} min @param {number} max */
function integer(value, min, max) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;
}

/** @param {Options} options */
function validate(options) {
  if (
    !object(options) ||
    Object.keys(options).some((key) => !KEYS.has(key)) ||
    !integer(options.port, 1, 65535) ||
    typeof options.sessionId !== 'string' ||
    !options.sessionId.trim() ||
    !integer(options.quietAfterMs, 1, Number.MAX_SAFE_INTEGER) ||
    !integer(options.timeoutMs, 1, 2147483647) ||
    (options.signal !== undefined && !(options.signal instanceof AbortSignal))
  )
    throw new Error('Invalid local activity configuration');
  const credentials = options.credentials;
  if (
    credentials !== undefined &&
    (!object(credentials) ||
      Object.keys(credentials).some((key) => !['username', 'password'].includes(key)) ||
      typeof credentials.username !== 'string' ||
      !/^[A-Za-z0-9._-]{1,256}$/.test(credentials.username) ||
      typeof credentials.password !== 'string' ||
      !credentials.password.length ||
      credentials.password.length > 4096 ||
      credentials.password.includes('\0') ||
      /[\r\n]/.test(credentials.password))
  )
    throw new Error('Invalid local activity credentials');
}

/** @param {import('node:http').IncomingMessage} response @returns {Failure|null} */
function responseProblem(response) {
  const status = response.statusCode ?? 0;
  if (status >= 300 && status < 400) return 'redirect-rejected';
  if (status !== 200) return 'http-status';
  const type = response.headers['content-type'];
  if (typeof type !== 'string' || type.split(';')[0].trim().toLowerCase() !== 'text/event-stream')
    return 'content-type';
  const encoding = response.headers['content-encoding'];
  if (encoding !== undefined && encoding.trim().toLowerCase() !== 'identity')
    return 'content-encoding';
  return null;
}

/** Fixed direct HTTP GET, no URL discovery, ambient credentials, redirects or SSE framing.
 * @param {Options} options @returns {Promise<Connection>} */
export async function connectLocalOpenCodeActivity(options) {
  validate(options);
  if (typeof globalThis.EventSource !== 'function')
    throw new Error('Native EventSource unavailable; enable it explicitly for this process');
  if (options.signal?.aborted) throw new Error('Local activity setup was aborted');
  const port = options.port;
  const authMode = options.credentials ? 'basic-explicit' : 'none';
  let authorization = options.credentials
    ? `Basic ${Buffer.from(`${options.credentials.username}:${options.credentials.password}`).toString('base64')}`
    : undefined;
  const route = `/${randomBytes(32).toString('hex')}`;
  /** @type {import('node:http').ClientRequest|null} */
  let upstream = null;
  /** @type {import('node:http').IncomingMessage|null} */
  let body = null;
  /** @type {EventSource|null} */
  let source = null;
  /** @type {OpenCodeActivityStream|undefined} */
  let stream;
  /** @type {Failure|null} */
  let failure = null;
  /** @type {number|null} */
  let status = null;
  let requests = 0;
  let bytes = 0;
  let closing = false;
  let cleaned = false;

  const relay = createServer((incoming, outgoing) => {
    if (closing || incoming.method !== 'GET' || incoming.url !== route) {
      outgoing.writeHead(404).end();
      return;
    }
    if (requests !== 0) {
      outgoing.writeHead(409).end();
      return;
    }
    requests++;
    const headers = {
      accept: 'text/event-stream',
      'accept-encoding': 'identity',
      ...(authorization === undefined ? {} : { authorization }),
    };
    upstream = request(
      { hostname: '127.0.0.1', port, path: '/api/event', method: 'GET', agent: false, headers },
      (response) => {
        if (closing) {
          response.destroy();
          return;
        }
        body = response;
        status = response.statusCode ?? null;
        failure = responseProblem(response);
        if (failure !== null) {
          outgoing.writeHead(502).end();
          response.destroy();
          return;
        }
        outgoing.writeHead(200, {
          'content-type': 'text/event-stream',
          'cache-control': 'no-store',
        });
        outgoing.flushHeaders();
        // Record the cause before pipeline teardown can settle the native source's done promise.
        response.once('error', () => {
          if (!closing) failure ??= 'network-error';
        });
        const limiter = new Transform({
          transform(chunk, _encoding, callback) {
            if (closing) {
              callback(new Error('Local activity connection closed'));
              return;
            }
            bytes += chunk.length;
            if (bytes > BODY_LIMIT) {
              failure = 'body-limit';
              callback(new Error('Local activity body limit exceeded'));
              return;
            }
            callback(null, chunk);
          },
        });
        pipeline(response, limiter, outgoing, (error) => {
          if (error && !closing) failure ??= 'network-error';
        });
      }
    );
    authorization = undefined;
    upstream.on('error', () => {
      if (closing) return;
      failure ??= 'network-error';
      if (!outgoing.headersSent) outgoing.writeHead(502).end();
      else outgoing.destroy();
    });
    upstream.on('upgrade', (response, socket) => {
      if (closing) {
        socket.destroy();
        return;
      }
      status = response.statusCode ?? null;
      failure = 'http-status';
      socket.destroy();
      outgoing.writeHead(502).end();
    });
    upstream.end();
  });

  async function cleanup() {
    closing = true;
    source?.close();
    source = null;
    authorization = undefined;
    body?.destroy();
    body = null;
    upstream?.destroy();
    upstream = null;
    relay.closeAllConnections();
    await new Promise((resolve) => relay.close(() => resolve(undefined)));
    cleaned = true;
  }

  /** @returns {Snapshot} */
  function snapshot() {
    if (!stream) throw new Error('Local activity connection not initialized');
    return {
      schema_version: 1,
      kind: 'opencode-local-activity-metadata',
      endpoint_policy: 'fixed-ipv4-loopback-api-event-no-redirect',
      authentication: authMode,
      upstream_requests: requests,
      upstream_status: status,
      transport_failure: failure,
      received_body_bytes: bytes,
      body_limit_bytes: BODY_LIMIT,
      cleanup_closed: cleaned,
      stream: stream.snapshot(),
    };
  }

  try {
    await new Promise((resolve, reject) => {
      relay.once('error', reject);
      relay.listen(0, '127.0.0.1', () => {
        relay.removeListener('error', reject);
        resolve(undefined);
      });
    });
    if (options.signal?.aborted) throw new Error('Local activity setup was aborted');
    const address = relay.address();
    if (address === null || typeof address === 'string')
      throw new Error('Local activity relay unavailable');
    source = new globalThis.EventSource(`http://127.0.0.1:${address.port}${route}`);
    stream = new OpenCodeActivityStream(source, {
      sessionId: options.sessionId,
      quietAfterMs: options.quietAfterMs,
      timeoutMs: options.timeoutMs,
      signal: options.signal,
    });
    const active = stream;
    return {
      snapshot,
      close: () => active.close(),
      done: active.done.then(async () => {
        await cleanup();
        return snapshot();
      }),
    };
  } catch {
    await cleanup();
    throw new Error('Local activity connection setup failed');
  }
}
