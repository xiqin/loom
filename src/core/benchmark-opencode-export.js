// @ts-check
import { createHash } from 'node:crypto';
import { request } from 'node:http';

/** @typedef {import('./benchmark-opencode-export-contracts.js').LocalOpenCodeExportOptions} Options */
/** @typedef {import('./benchmark-opencode-export-contracts.js').LocalOpenCodeExportResult} Result */
/** @typedef {import('./benchmark-opencode-export-contracts.js').LocalOpenCodeExportReport} Report */
/** @typedef {import('./benchmark-opencode-export-contracts.js').LocalOpenCodeExportFailure} Failure */

const KEYS = new Set(['port', 'sessionId', 'timeoutMs', 'maxBytes', 'credentials', 'signal']);

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function object(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
/** @param {unknown} value @param {number} maximum */
function integer(value, maximum) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= maximum;
}
/** Validate before launching a task; this function never opens a connection.
 * @param {Options} options */
export function validateLocalOpenCodeExportOptions(options) {
  if (
    !object(options) ||
    Object.keys(options).some((key) => !KEYS.has(key)) ||
    !integer(options.port, 65535) ||
    typeof options.sessionId !== 'string' ||
    !/^ses_[A-Za-z0-9]{1,128}$/.test(options.sessionId) ||
    !integer(options.timeoutMs, 5000) ||
    !integer(options.maxBytes, 4 * 1024 * 1024) ||
    (options.signal !== undefined && !(options.signal instanceof AbortSignal))
  )
    throw new Error('Invalid terminal export configuration');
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
      /[\0\r\n]/.test(credentials.password))
  )
    throw new Error('Invalid terminal export credentials');
}

/** @param {import('node:http').IncomingMessage} response @returns {Failure|null} */
function responseProblem(response) {
  const status = response.statusCode ?? 0;
  if (status >= 300 && status < 400) return 'redirect-rejected';
  if (status !== 200) return 'http-status';
  const type = response.headers['content-type'];
  if (typeof type !== 'string' || type.split(';')[0].trim().toLowerCase() !== 'application/json')
    return 'content-type';
  const encoding = response.headers['content-encoding'];
  if (encoding !== undefined && encoding.trim().toLowerCase() !== 'identity')
    return 'content-encoding';
  return null;
}

/** One bounded read; returned transcript stays in memory and never repairs the CLI stream.
 * @param {Options} options @returns {Promise<Result>} */
export async function collectLocalOpenCodeExport(options) {
  validateLocalOpenCodeExportOptions(options);
  const { port, sessionId, timeoutMs, maxBytes, signal } = options;
  const credentials = options.credentials ? { ...options.credentials } : undefined;
  const started = performance.now();
  /** @type {Report} */
  const report = {
    schema_version: 1,
    kind: 'opencode-readonly-terminal-export',
    authority: 'local-projection-not-execution-attestation',
    endpoint_policy: 'fixed-ipv4-loopback-get-sanitized-export-no-redirect',
    authentication: credentials ? 'basic-explicit' : 'none',
    task_verdict: 'not_assessed',
    native_cli_completion: 'not_assessed',
    content_redaction_attested: false,
    status: 'unavailable',
    failure: null,
    upstream_requests: 0,
    upstream_status: null,
    received_body_bytes: 0,
    received_sha256: createHash('sha256').digest('hex'),
    export_sha256: null,
    timeout_ms: timeoutMs,
    body_limit_bytes: maxBytes,
    duration_ms: 0,
    cleanup_closed: false,
  };
  if (signal?.aborted) {
    report.failure = 'aborted';
    report.cleanup_closed = true;
    return { report, exportText: null };
  }
  return new Promise((resolveResult) => {
    const digest = createHash('sha256');
    /** @type {Buffer[]} */
    const chunks = [];
    /** @type {import('node:http').IncomingMessage|null} */
    let body = null;
    /** @type {string|null} */
    let exportText = null;
    let finished = false;
    const timer = setTimeout(
      () => finish('deadline'),
      Math.max(1, timeoutMs - (performance.now() - started))
    );
    const abort = () => finish('aborted');
    const upstream = request({
      hostname: '127.0.0.1',
      port,
      path: `/api/experimental/session/${sessionId}/export?sanitize=true`,
      method: 'GET',
      agent: false,
      headers: {
        accept: 'application/json',
        'accept-encoding': 'identity',
        ...(credentials
          ? {
              authorization: `Basic ${Buffer.from(`${credentials.username}:${credentials.password}`).toString('base64')}`,
            }
          : {}),
      },
    });
    /** @param {Failure|null} failure */
    function finish(failure) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      report.failure = failure;
      report.received_sha256 = digest.digest('hex');
      if (failure === null) {
        report.status = 'received';
        report.export_sha256 = createHash('sha256')
          .update(/** @type {string} */ (exportText))
          .digest('hex');
      } else exportText = null;
      chunks.length = 0;
      body?.destroy();
      upstream.destroy();
    }
    upstream.on('response', (response) => {
      if (finished) {
        response.destroy();
        return;
      }
      body = response;
      report.upstream_status = response.statusCode ?? null;
      const problem = responseProblem(response);
      if (problem) return finish(problem);
      const length = response.headers['content-length'];
      if (length !== undefined && Number(length) > maxBytes) return finish('body-limit');
      response.on('data', (chunk) => {
        if (finished) return;
        digest.update(chunk);
        report.received_body_bytes += chunk.length;
        if (report.received_body_bytes > maxBytes) return finish('body-limit');
        chunks.push(chunk);
      });
      response.on('error', () => finish('network-error'));
      response.on('end', () => {
        if (finished) return;
        if (performance.now() - started >= timeoutMs) return finish('deadline');
        /** @type {unknown} */
        let parsed;
        try {
          parsed = JSON.parse(
            new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))
          );
        } catch {
          return finish('invalid-json');
        }
        if (
          !object(parsed) ||
          !object(parsed.data) ||
          !object(parsed.data.info) ||
          parsed.data.info.id !== sessionId ||
          !Array.isArray(parsed.data.messages) ||
          parsed.data.messages.length > 1000
        )
          return finish('invalid-export');
        exportText = JSON.stringify(parsed.data);
        finish(performance.now() - started >= timeoutMs ? 'deadline' : null);
      });
    });
    upstream.on('error', () => finish('network-error'));
    upstream.on('upgrade', (response, socket) => {
      report.upstream_status = response.statusCode ?? null;
      socket.destroy();
      finish('http-status');
    });
    upstream.once('close', () => {
      if (!finished) finish('network-error');
      report.duration_ms = Math.round(performance.now() - started);
      report.cleanup_closed = body === null || body.destroyed;
      resolveResult({ report, exportText });
    });
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    else {
      report.upstream_requests = 1;
      upstream.end();
    }
  });
}
