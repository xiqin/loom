import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { collectLocalOpenCodeExport } from '../../src/core/benchmark-opencode-export.js';
import { parseBenchmarkTrace } from '../../src/core/benchmark-runner.js';
import { reconcileOpenCodeSession } from '../../src/core/benchmark-opencode-session.js';
import { readFileSync } from 'node:fs';

const SESSION = 'ses_ExportBoundaryControl';
const SECRET = 'private-export-control-canary';
const peers = [];
const envelope = (id = SESSION) => ({ data: { info: { id }, messages: [] } });
const base = (port) => ({ port, sessionId: SESSION, timeoutMs: 1000, maxBytes: 4096 });
afterEach(async () => {
  for (const peer of peers.splice(0)) {
    peer.server.closeAllConnections();
    await new Promise((done) => peer.server.close(done));
  }
});
async function server(handler) {
  const requests = [];
  const instance = createServer((request, response) => {
    requests.push({ method: request.method, url: request.url, headers: request.headers });
    handler(request, response);
  });
  await new Promise((done) => instance.listen(0, '127.0.0.1', done));
  const peer = { server: instance, port: instance.address().port, requests };
  peers.push(peer);
  return peer;
}
function json(response, value, headers = {}) {
  response.writeHead(200, { 'content-type': 'application/json', ...headers });
  response.end(JSON.stringify(value));
}
function unavailable(value, failure) {
  expect(value.exportText).toBeNull();
  expect(value.report).toMatchObject({
    status: 'unavailable',
    failure,
    export_sha256: null,
    cleanup_closed: true,
    native_cli_completion: 'not_assessed',
    task_verdict: 'not_assessed',
  });
}

describe('one bounded, explicit local GET', () => {
  it('returns the matching export in memory with separate wire and export digests', async () => {
    const peer = await server((_request, response) => json(response, envelope()));
    const result = await collectLocalOpenCodeExport(base(peer.port));
    const wire = JSON.stringify(envelope());
    expect(JSON.parse(result.exportText)).toEqual(envelope().data);
    expect(result.report).toMatchObject({
      status: 'received',
      failure: null,
      cleanup_closed: true,
      upstream_requests: 1,
      upstream_status: 200,
      received_body_bytes: Buffer.byteLength(wire),
      authentication: 'none',
      received_sha256: createHash('sha256').update(wire).digest('hex'),
      export_sha256: createHash('sha256').update(result.exportText).digest('hex'),
      native_cli_completion: 'not_assessed',
      task_verdict: 'not_assessed',
    });
    expect(peer.requests).toHaveLength(1);
    expect(peer.requests[0]).toMatchObject({
      method: 'GET',
      url: `/api/experimental/session/${SESSION}/export?sanitize=true`,
    });
    expect(peer.requests[0].headers.cookie).toBeUndefined();
    expect(peer.requests[0].headers.authorization).toBeUndefined();
  });
  it('uses only the explicitly provided Basic credentials and keeps them out of reports', async () => {
    const peer = await server((_request, response) => json(response, envelope()));
    const result = await collectLocalOpenCodeExport({
      ...base(peer.port),
      credentials: { username: 'opencode', password: SECRET },
    });
    expect(peer.requests[0].headers.authorization).toBe(
      `Basic ${Buffer.from(`opencode:${SECRET}`).toString('base64')}`
    );
    expect(result.report.authentication).toBe('basic-explicit');
    expect(JSON.stringify(result.report)).not.toContain(SECRET);
    expect(JSON.stringify(result.report)).not.toContain(SESSION);
    expect(JSON.stringify(result.report)).not.toContain('/api/');
  });
  it('does not put returned content into metadata or infer task completion', async () => {
    const data = envelope();
    data.data.messages.push({ id: 'm', type: 'assistant', content: [{ text: SECRET }] });
    const peer = await server((_request, response) => json(response, data));
    const result = await collectLocalOpenCodeExport(base(peer.port));
    expect(result.exportText).toContain(SECRET);
    expect(JSON.stringify(result.report)).not.toContain(SECRET);
    expect(result.report.task_verdict).toBe('not_assessed');
  });
  it('leaves the original incomplete CLI bytes and strict result unchanged', async () => {
    const stream = readFileSync(
      new URL('../fixtures/opencode-terminal-replay/after-wait.jsonl', import.meta.url),
      'utf8'
    );
    const before = parseBenchmarkTrace(stream, 'opencode-jsonl');
    const peer = await server((_request, response) => json(response, envelope()));
    await collectLocalOpenCodeExport(base(peer.port));
    expect(parseBenchmarkTrace(stream, 'opencode-jsonl')).toEqual(before);
    expect(before.status).toBe('unavailable');
  });
  it('keeps a received but contradictory projection unavailable in semantic reconciliation', async () => {
    const stream = readFileSync(
      new URL('../fixtures/opencode-terminal-replay/before-wait.jsonl', import.meta.url),
      'utf8'
    );
    const rows = stream
      .trim()
      .split(/\r?\n/)
      .map((line) => JSON.parse(line));
    const value = envelope(rows[0].sessionID);
    Object.assign(value.data.info, {
      agent: 'loom-terminal-control',
      model: { providerID: 'offline', id: 'fixture' },
      outcome: 'failed',
    });
    const peer = await server((_request, response) => json(response, value));
    const result = await collectLocalOpenCodeExport({
      ...base(peer.port),
      sessionId: rows[0].sessionID,
    });
    expect(result.report.status).toBe('received');
    const evidence = reconcileOpenCodeSession({
      streamText: stream,
      exportText: result.exportText,
      model: 'offline/fixture',
      agent: 'loom-terminal-control',
      startedAt: new Date(rows[0].timestamp - 1).toISOString(),
      finishedAt: new Date(rows.at(-1).timestamp + 1).toISOString(),
    });
    expect(evidence).toMatchObject({
      status: 'unavailable',
      native_completion: false,
      usage: null,
    });
    expect(parseBenchmarkTrace(stream, 'opencode-jsonl').status).toBe('observed');
  });
  it('freezes configuration bounds before callers can mutate the options object', async () => {
    const peer = await server((_request, response) =>
      response.writeHead(200, { 'content-type': 'application/json' }).end('x'.repeat(200))
    );
    const options = { ...base(peer.port), maxBytes: 100 };
    const pending = collectLocalOpenCodeExport(options);
    options.maxBytes = 4000;
    const result = await pending;
    unavailable(result, 'body-limit');
    expect(result.report.body_limit_bytes).toBe(100);
  });
});

describe('invalid input never starts a request', () => {
  it.each([
    ['port zero', { port: 0 }],
    ['port overflow', { port: 65536 }],
    ['port string', { port: '1234' }],
    ['empty session', { sessionId: '' }],
    ['path traversal', { sessionId: 'ses_good/../other' }],
    ['query injection', { sessionId: 'ses_good?sanitize=false' }],
    ['unbounded timeout', { timeoutMs: 5001 }],
    ['fractional timeout', { timeoutMs: 2.5 }],
    ['empty budget', { maxBytes: 0 }],
    ['oversized budget', { maxBytes: 4194305 }],
    ['arbitrary URL', { url: 'https://example.invalid' }],
    ['arbitrary method', { method: 'POST' }],
    ['invalid signal', { signal: {} }],
    ['null credentials', { credentials: null }],
    ['bad username', { credentials: { username: 'a:b', password: SECRET } }],
    ['empty password', { credentials: { username: 'opencode', password: '' } }],
    ['newline password', { credentials: { username: 'opencode', password: 'bad\nsecret' } }],
    [
      'extra credentials',
      { credentials: { username: 'opencode', password: SECRET, url: 'other' } },
    ],
  ])('rejects %s', async (_name, override) => {
    await expect(collectLocalOpenCodeExport({ ...base(1), ...override })).rejects.toThrow(
      /Invalid terminal export/
    );
  });
});

describe('failure-closed HTTP and envelope validation', () => {
  it.each([301, 302, 307, 308])('does not follow HTTP %s redirects', async (status) => {
    const peer = await server((_request, response) =>
      response.writeHead(status, { location: '/new' }).end()
    );
    unavailable(await collectLocalOpenCodeExport(base(peer.port)), 'redirect-rejected');
    expect(peer.requests).toHaveLength(1);
  });
  it.each([401, 404, 409, 500])(
    'does not retry HTTP %s or expose its error body',
    async (status) => {
      const peer = await server((_request, response) => response.writeHead(status).end(SECRET));
      const result = await collectLocalOpenCodeExport(base(peer.port));
      unavailable(result, 'http-status');
      expect(peer.requests).toHaveLength(1);
      expect(JSON.stringify(result.report)).not.toContain(SECRET);
    }
  );
  it.each([undefined, 'text/plain', 'text/event-stream'])(
    'rejects content type %s',
    async (type) => {
      const peer = await server((_request, response) =>
        response.writeHead(200, type ? { 'content-type': type } : {}).end('{}')
      );
      unavailable(await collectLocalOpenCodeExport(base(peer.port)), 'content-type');
    }
  );
  it('rejects compressed bodies rather than silently decompressing', async () => {
    const peer = await server((_request, response) =>
      json(response, envelope(), { 'content-encoding': 'gzip' })
    );
    unavailable(await collectLocalOpenCodeExport(base(peer.port)), 'content-encoding');
  });
  it('rejects declared content length above the body budget', async () => {
    const peer = await server((_request, response) =>
      response
        .writeHead(200, {
          'content-type': 'application/json',
          'content-length': '999999',
        })
        .end('{}')
    );
    unavailable(await collectLocalOpenCodeExport(base(peer.port)), 'body-limit');
  });
  it('bounds chunked bodies without a content-length header', async () => {
    const peer = await server((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.write('x'.repeat(200));
      response.end();
    });
    unavailable(
      await collectLocalOpenCodeExport({ ...base(peer.port), maxBytes: 100 }),
      'body-limit'
    );
  });
  it.each(['{broken', '', 'not-json'])('rejects invalid JSON %s', async (text) => {
    const peer = await server((_request, response) =>
      response.writeHead(200, { 'content-type': 'application/json' }).end(text)
    );
    unavailable(await collectLocalOpenCodeExport(base(peer.port)), 'invalid-json');
  });
  it('rejects invalid UTF-8', async () => {
    const peer = await server((_request, response) =>
      response.writeHead(200, { 'content-type': 'application/json' }).end(Buffer.from([0xff]))
    );
    unavailable(await collectLocalOpenCodeExport(base(peer.port)), 'invalid-json');
  });
  it.each([
    null,
    [],
    {},
    { data: {} },
    { data: { info: {}, messages: [] } },
    envelope('ses_Foreign'),
    { data: { info: { id: SESSION }, messages: {} } },
  ])('rejects unsupported or mismatched envelopes %#', async (value) => {
    const peer = await server((_request, response) => json(response, value));
    unavailable(await collectLocalOpenCodeExport(base(peer.port)), 'invalid-export');
  });
  it('bounds the message count independently of body bytes', async () => {
    const value = envelope();
    value.data.messages = Array.from({ length: 1001 }, () => ({}));
    const peer = await server((_request, response) => json(response, value));
    unavailable(
      await collectLocalOpenCodeExport({ ...base(peer.port), maxBytes: 16384 }),
      'invalid-export'
    );
  });
});

describe('absolute deadline, cancellation and socket cleanup', () => {
  it('does not connect after cancellation', async () => {
    const peer = await server((_request, response) => json(response, envelope()));
    const controller = new AbortController();
    controller.abort();
    const result = await collectLocalOpenCodeExport({
      ...base(peer.port),
      signal: controller.signal,
    });
    unavailable(result, 'aborted');
    expect(result.report.upstream_requests).toBe(0);
    expect(peer.requests).toEqual([]);
  });
  it('cancels an in-flight request', async () => {
    const controller = new AbortController();
    const peer = await server(() => controller.abort());
    unavailable(
      await collectLocalOpenCodeExport({ ...base(peer.port), signal: controller.signal }),
      'aborted'
    );
  });
  it('bounds waiting for response headers', async () => {
    const peer = await server(() => {});
    unavailable(
      await collectLocalOpenCodeExport({ ...base(peer.port), timeoutMs: 80 }),
      'deadline'
    );
  });
  it('bounds an unfinished response body', async () => {
    const peer = await server((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.write('{"data":');
    });
    unavailable(
      await collectLocalOpenCodeExport({ ...base(peer.port), timeoutMs: 80 }),
      'deadline'
    );
  });
  it('closes on a reset before headers', async () => {
    const peer = await server((request) => request.socket.destroy());
    unavailable(await collectLocalOpenCodeExport(base(peer.port)), 'network-error');
  });
  it('closes on a truncated body after headers', async () => {
    const peer = await server((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json', 'content-length': '999' });
      response.write('{}');
      setImmediate(() => response.destroy());
    });
    unavailable(await collectLocalOpenCodeExport(base(peer.port)), 'network-error');
  });
  it('rejects protocol upgrades and closes the upgraded socket', async () => {
    const peer = await server((_request, response) =>
      response
        .writeHead(101, {
          connection: 'Upgrade',
          upgrade: 'websocket',
        })
        .end()
    );
    unavailable(await collectLocalOpenCodeExport(base(peer.port)), 'http-status');
  });
});
