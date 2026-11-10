import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';

export const REPLAY_SESSION = 'ses_LoomOfflineTerminalControl';
export const REPLAY_AGENT = 'loom-terminal-control';
export const REPLAY_TEXT = '{"status":"candidate_complete"}';
export const REPLAY_PROMPT = 'LOCAL_PROTOCOL_REPLAY_ONLY_NO_MODEL';

/** A synthetic HTTP protocol peer with no provider, proxy, file tools, or service launcher. */
export async function startTerminalPeer({ scenario, directory }) {
  assert.ok(['before-wait', 'after-wait', 'missing-step'].includes(scenario));
  const password = randomUUID();
  const auth = `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`;
  const state = {
    scenario,
    requests: [],
    unexpected: [],
    protocol_prompts: 0,
    export_requests: 0,
    event_subscriptions: 0,
    events_sent: [],
    wait_pending: false,
    wait_released: false,
    projection_after_wait: false,
    terminal_emitted: false,
    stream_closed: false,
  };
  let stream;
  let waiting;
  let promptID;
  let ordinal = 0;
  const messageID = 'msg_LoomOfflineAssistant';
  let created = Date.now();
  const model = { providerID: 'offline', id: 'fixture' };
  const tokens = { input: 2, output: 3, reasoning: 0, cache: { read: 0, write: 0 } };
  const session = `/api/session/${REPLAY_SESSION}`;
  const metadata = new Map([
    ['/api/info', { version: '2.1.1' }],
    [
      '/api/location',
      {
        data: {
          directory,
          project: { id: 'prj_LoomOffline', directory, canonical: directory },
        },
      },
    ],
    [
      `/api/agent/${REPLAY_AGENT}`,
      {
        data: {
          id: REPLAY_AGENT,
          name: REPLAY_AGENT,
          mode: 'primary',
        },
      },
    ],
    [
      session,
      {
        data: {
          id: REPLAY_SESSION,
          agent: REPLAY_AGENT,
          permissions: [],
          location: { directory },
        },
      },
    ],
    [session + '/context', { data: [] }],
    [session + '/form', { data: [] }],
    [session + '/permission', { data: [] }],
  ]);
  const json = (response, value) => {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify(value));
  };
  function emit(type, data = {}) {
    assert.ok(stream && !stream.destroyed, 'Replay event stream is unavailable');
    state.events_sent.push(type);
    stream.write(
      `data: ${JSON.stringify({
        id: `evt_LoomOffline${++ordinal}`,
        type,
        created: created + ordinal,
        location: { directory },
        data: { sessionID: REPLAY_SESSION, ...data },
      })}\n\n`
    );
  }
  function emitTerminal() {
    assert.equal(state.terminal_emitted, false);
    assert.equal(state.protocol_prompts, 1);
    state.terminal_emitted = true;
    if (scenario !== 'missing-step') {
      emit('session.step.ended', {
        assistantMessageID: messageID,
        finish: 'stop',
        snapshot: 'a'.repeat(40),
        cost: 0,
        tokens,
      });
    }
    emit('session.execution.succeeded');
  }
  function releaseWait() {
    assert.ok(waiting && state.wait_pending && !state.wait_released);
    state.wait_released = true;
    state.wait_pending = false;
    waiting.writeHead(204).end();
  }
  function projection(response) {
    if (!promptID) return json(response, { data: [], cursor: {} });
    state.projection_after_wait = state.wait_released;
    if (state.wait_released && !state.terminal_emitted) emitTerminal();
    json(response, {
      data: [assistantMessage(), userMessage()],
      cursor: {},
    });
  }
  function userMessage() {
    return {
      id: promptID,
      sessionID: REPLAY_SESSION,
      type: 'user',
      time: { created },
      content: [{ type: 'text', text: REPLAY_PROMPT }],
    };
  }
  function assistantMessage() {
    return {
      id: messageID,
      sessionID: REPLAY_SESSION,
      type: 'assistant',
      agent: REPLAY_AGENT,
      model,
      finish: 'stop',
      cost: 0,
      tokens,
      time: { created: created + 2, completed: created + 5 },
      content: [{ type: 'text', text: REPLAY_TEXT }],
    };
  }
  function exportProjection(response, searchParams) {
    assert.equal(searchParams.get('sanitize'), 'true');
    assert.equal(state.export_requests++, 0, 'No export retry is allowed');
    if (!state.terminal_emitted) return response.writeHead(409).end();
    json(response, {
      data: {
        info: {
          id: REPLAY_SESSION,
          model,
          agent: REPLAY_AGENT,
          outcome: 'succeeded',
          cost: 0,
          tokens,
          time: { created, updated: created + 5, idle: created + 6 },
        },
        messages: [
          userMessage(),
          assistantMessage(),
          {
            id: 'msg_LoomOfflineIdle',
            sessionID: REPLAY_SESSION,
            type: 'idle',
            outcome: 'succeeded',
            time: { created: created + 6 },
          },
        ],
      },
    });
  }
  async function handle(request, response) {
    const { pathname, searchParams } = new URL(request.url, 'http://127.0.0.1');
    const method = request.method;
    state.requests.push({ method, route: pathname.replace(REPLAY_SESSION, ':sessionID') });
    if (request.headers.authorization !== auth) {
      response.writeHead(401).end();
      return;
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of request) {
      size += chunk.length;
      if (size > 8192) {
        response.writeHead(413).end();
        return;
      }
      chunks.push(chunk);
    }
    let body;
    if (size) body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (method === 'GET' && metadata.has(pathname)) return json(response, metadata.get(pathname));
    if (method === 'PATCH' && pathname === session) return response.writeHead(204).end();
    if (method === 'POST' && [session + '/agent', session + '/model'].includes(pathname))
      return response.writeHead(204).end();
    if (method === 'GET' && pathname === session + '/message') return projection(response);
    if (method === 'GET' && pathname === `/api/experimental/session/${REPLAY_SESSION}/export`)
      return exportProjection(response, searchParams);
    if (method === 'GET' && pathname === '/api/event') {
      assert.equal(state.event_subscriptions++, 0, 'No event reconnect is allowed');
      stream = response;
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write(`data: ${JSON.stringify({ type: 'server.connected', data: {} })}\n\n`);
      response.on('close', () => {
        state.stream_closed = true;
      });
      return;
    }
    if (method === 'POST' && pathname === session + '/prompt') {
      assert.equal(state.protocol_prompts, 0, 'Only one synthetic input is admitted');
      assert.equal(body.text, REPLAY_PROMPT);
      assert.equal(typeof body.id, 'string');
      assert.ok(body.id.length > 0);
      assert.deepEqual(body.files, []);
      assert.ok(stream && !stream.destroyed);
      state.protocol_prompts++;
      promptID = body.id;
      created = Date.now();
      emit('session.inbox.delivered', { inboxID: promptID });
      emit('session.step.started', {
        assistantMessageID: messageID,
        agent: REPLAY_AGENT,
        model,
        snapshot: 'a'.repeat(40),
      });
      emit('session.text.started', { assistantMessageID: messageID, ordinal: 0 });
      emit('session.text.ended', { assistantMessageID: messageID, ordinal: 0, text: REPLAY_TEXT });
      return json(response, { data: { id: promptID } });
    }
    if (method === 'POST' && pathname === `/api/experimental/session/${REPLAY_SESSION}/wait`) {
      assert.equal(Boolean(waiting), false, 'No wait retry is allowed');
      waiting = response;
      state.wait_pending = true;
      return;
    }
    state.unexpected.push({ method, route: pathname.replace(REPLAY_SESSION, ':sessionID') });
    response.writeHead(501).end();
  }
  const server = createServer((request, response) => {
    handle(request, response).catch(() => {
      state.unexpected.push({ method: request.method, route: 'invalid-replay-request' });
      if (!response.headersSent) response.writeHead(400);
      response.end();
    });
  });
  await new Promise((done, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', done);
  });
  let closing;
  return {
    port: server.address().port,
    password,
    state,
    emitTerminal,
    releaseWait,
    snapshot() {
      const bytes = JSON.stringify(state);
      assert.equal(bytes.includes(password), false);
      return {
        ...JSON.parse(bytes),
        metadata_sha256: createHash('sha256').update(bytes).digest('hex'),
      };
    },
    close() {
      closing ??= new Promise((done) => {
        server.closeAllConnections();
        server.close(done);
      });
      return closing;
    },
  };
}
