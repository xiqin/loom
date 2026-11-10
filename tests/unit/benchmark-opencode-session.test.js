import { describe, expect, it } from 'vitest';
import { benchmarkHash } from '../../src/core/benchmark-corpus.js';
import { parseBenchmarkTrace } from '../../src/core/benchmark-runner.js';
import { reconcileOpenCodeSession } from '../../src/core/benchmark-opencode-session.js';

// Local V2 protocol controls only; no host, credential or model is invoked.
function fixture({ completeStream = false } = {}) {
  const base = Date.parse('2026-10-28T01:00:00.000Z');
  const model = { providerID: 'control', id: 'not-a-model', variant: 'default' };
  const tokens = (input, output, reasoning, read) => ({
    input,
    output,
    reasoning,
    cache: { read, write: 0 },
  });
  const first = tokens(10, 3, 1, 20),
    last = tokens(4, 2, 2, 5);
  const part = (type, messageID, id, extra = {}) => ({
    type,
    sessionID: 'ses-control',
    messageID,
    id,
    ...extra,
  });
  const event = (type, time, value) => ({
    type,
    timestamp: base + time,
    sessionID: 'ses-control',
    part: value,
  });
  const rows = [
    event('step_start', 5, part('step-start', 'a1', 'p1')),
    event(
      'tool_use',
      7,
      part('tool', 'a1', 'call-1', {
        partID: 'p2',
        tool: 'read',
        state: { status: 'completed' },
      })
    ),
    event(
      'step_finish',
      10,
      part('step-finish', 'a1', 'p3', {
        reason: 'tool-calls',
        cost: 0,
        tokens: structuredClone(first),
      })
    ),
    event('step_start', 12, part('step-start', 'a2', 'p4')),
    event('text', 20, part('text', 'a2', 'p5', { text: '{"status":"candidate_complete"}' })),
  ];
  if (completeStream)
    rows.push(
      event(
        'step_finish',
        30,
        part('step-finish', 'a2', 'p6', { reason: 'stop', cost: 0, tokens: structuredClone(last) })
      )
    );
  const assistant = (id, created, completed, finish, count, content) => ({
    id,
    type: 'assistant',
    time: { created: base + created, completed: base + completed },
    agent: 'bounded-control',
    model: structuredClone(model),
    finish,
    tokens: count,
    cost: 0,
    content,
  });
  const exported = {
    info: {
      id: 'ses-control',
      agent: 'bounded-control',
      model,
      outcome: 'succeeded',
      time: { created: base + 1, updated: base + 30, idle: base + 31 },
      tokens: tokens(14, 5, 3, 25),
      cost: 0,
    },
    messages: [
      {
        id: 'switch',
        type: 'agent-switched',
        time: { created: base + 2 },
        agent: 'bounded-control',
      },
      { id: 'user', type: 'user', time: { created: base + 3 }, text: '[redacted:user-text:user]' },
      assistant('a1', 4, 10, 'tool-calls', first, [
        { type: 'tool', id: 'call-1', name: 'read', state: { status: 'completed' } },
      ]),
      assistant('a2', 11, 30, 'stop', last, [{ type: 'text', text: '[redacted:text:a2]' }]),
      { id: 'idle', type: 'idle', time: { created: base + 31 }, outcome: 'succeeded' },
    ],
  };
  const options = {
    model: 'control/not-a-model',
    agent: 'bounded-control',
    startedAt: new Date(base).toISOString(),
    finishedAt: new Date(base + 40).toISOString(),
  };
  const input = () => ({
    ...options,
    streamText: rows.map((row) => JSON.stringify(row)).join('\n') + '\n',
    exportText: JSON.stringify(exported),
  });
  return { base, rows, exported, options, input };
}

describe('detached OpenCode native session corroboration', () => {
  it('corroborates terminal metadata and full native usage without repairing an incomplete CLI stream', () => {
    const f = fixture(),
      input = f.input();
    const result = reconcileOpenCodeSession(input);
    expect(result).toEqual({
      schema_version: 1,
      status: 'corroborated',
      stream_sha256: benchmarkHash(input.streamText),
      export_sha256: benchmarkHash(input.exportText),
      session_id: 'ses-control',
      model: 'control/not-a-model',
      completed_assistant_messages: 2,
      native_completion: true,
      stream_status: 'unavailable',
      transcript_content_verified: false,
      task_verdict: 'not_assessed',
      authenticated: false,
      campaign_attached: false,
      usage: {
        counters: { input: 14, output: 5, reasoning: 3, cache_read: 25, cache_write: 0 },
        reported_cost_usd: 0,
        invoice_cost_usd: null,
        counter_semantics: 'opencode-native-session-export-not-cross-host-normalized',
      },
      errors: [],
    });
    expect(parseBenchmarkTrace(input.streamText, 'opencode-jsonl')).toMatchObject({
      status: 'unavailable',
      completed_turns: 0,
      candidate_claim: null,
      opencode: { counters: { input: 10, output: 3 } },
    });
    expect(f.input()).toEqual(input);
  });

  it('corroborates an already complete stream without converting native success into a task grade', () => {
    const f = fixture({ completeStream: true });
    expect(reconcileOpenCodeSession(f.input())).toMatchObject({
      status: 'corroborated',
      stream_status: 'observed',
      task_verdict: 'not_assessed',
      transcript_content_verified: false,
      authenticated: false,
      campaign_attached: false,
    });
  });

  it('treats redacted text as metadata only rather than a recovered candidate claim', () => {
    const f = fixture();
    f.exported.messages[3].content[0].text = 'PASS: all requirements completed';
    const result = reconcileOpenCodeSession(f.input());
    expect(result).toMatchObject({ status: 'corroborated', transcript_content_verified: false });
    expect(result).not.toHaveProperty('candidate_claim');
  });

  it('can bind a recovered tool error without treating it as proof of task failure or success', () => {
    const f = fixture();
    f.rows[1].part.state.status = 'error';
    f.exported.messages[2].content[0].state.status = 'error';
    expect(reconcileOpenCodeSession(f.input())).toMatchObject({
      status: 'corroborated',
      task_verdict: 'not_assessed',
    });
  });

  it('binds parallel tool identities when native completion order differs from export order', () => {
    const f = fixture();
    const second = structuredClone(f.rows[1]);
    second.timestamp++;
    second.part.id = 'call-2';
    second.part.partID = 'p2-second';
    f.rows.splice(2, 0, second);
    f.exported.messages[2].content.unshift({
      type: 'tool',
      id: 'call-2',
      name: 'read',
      state: { status: 'completed' },
    });
    expect(reconcileOpenCodeSession(f.input()).status).toBe('corroborated');
  });

  it.each([
    [
      'wrong session',
      (f) => {
        f.exported.info.id = 'ses-other';
      },
    ],
    [
      'mixed message session',
      (f) => {
        f.exported.messages[2].sessionID = 'ses-other';
      },
    ],
    [
      'wrong assistant ID',
      (f) => {
        f.exported.messages[3].id = 'other';
      },
    ],
    [
      'duplicate message ID',
      (f) => {
        f.exported.messages[3].id = 'a1';
      },
    ],
    [
      'extra user turn',
      (f) => {
        f.exported.messages.splice(2, 0, { ...f.exported.messages[1], id: 'user2' });
      },
    ],
    [
      'missing user',
      (f) => {
        f.exported.messages.splice(1, 1);
      },
    ],
    [
      'assistant before user',
      (f) => {
        const [user] = f.exported.messages.splice(1, 1);
        user.time.created = f.base + 10;
        f.exported.messages.splice(2, 0, user);
      },
    ],
    [
      'extra assistant',
      (f) => {
        f.exported.messages.splice(4, 0, { ...f.exported.messages[3], id: 'a3' });
      },
    ],
    [
      'missing assistant',
      (f) => {
        f.exported.messages.splice(2, 1);
      },
    ],
    [
      'no idle',
      (f) => {
        f.exported.messages.pop();
      },
    ],
    [
      'duplicate idle',
      (f) => {
        f.exported.messages.push({ ...f.exported.messages.at(-1), id: 'idle2' });
      },
    ],
    [
      'failed idle',
      (f) => {
        f.exported.messages.at(-1).outcome = 'failed';
      },
    ],
    [
      'failed session',
      (f) => {
        f.exported.info.outcome = 'failed';
      },
    ],
    [
      'missing stop',
      (f) => {
        f.exported.messages[3].finish = 'tool-calls';
      },
    ],
    [
      'length finish',
      (f) => {
        f.exported.messages[3].finish = 'length';
      },
    ],
    [
      'premature stop',
      (f) => {
        f.exported.messages[2].finish = 'stop';
      },
    ],
    [
      'uncompleted assistant',
      (f) => {
        delete f.exported.messages[3].time.completed;
      },
    ],
    [
      'assistant error',
      (f) => {
        f.exported.messages[3].error = {};
      },
    ],
    [
      'session model mismatch',
      (f) => {
        f.exported.info.model.id = 'other';
      },
    ],
    [
      'message model mismatch',
      (f) => {
        f.exported.messages[2].model.id = 'other';
      },
    ],
    [
      'model variant drift',
      (f) => {
        f.exported.messages[2].model.variant = 'other';
      },
    ],
    [
      'session agent mismatch',
      (f) => {
        f.exported.info.agent = 'other';
      },
    ],
    [
      'message agent mismatch',
      (f) => {
        f.exported.messages[3].agent = 'other';
      },
    ],
    [
      'late agent switch',
      (f) => {
        f.exported.messages[0].time.created = f.base + 10;
      },
    ],
    [
      'wrong initial switch',
      (f) => {
        f.exported.messages[0].agent = 'other';
      },
    ],
    [
      'switch after user',
      (f) => {
        const [switched] = f.exported.messages.splice(0, 1);
        switched.time.created = f.base + 3;
        f.exported.messages.splice(1, 0, switched);
      },
    ],
    [
      'unknown message type',
      (f) => {
        f.exported.messages[0].type = 'generated';
      },
    ],
    [
      'session predates invocation',
      (f) => {
        f.exported.info.time.created = f.base - 1;
      },
    ],
    [
      'session exceeds invocation',
      (f) => {
        f.exported.info.time.idle = f.base + 100;
      },
    ],
    [
      'metadata update after idle',
      (f) => {
        f.exported.info.time.updated = f.base + 32;
      },
    ],
    [
      'metadata update before completion',
      (f) => {
        f.exported.info.time.updated = f.base + 29;
      },
    ],
    [
      'idle mismatch',
      (f) => {
        f.exported.messages.at(-1).time.created++;
      },
    ],
    [
      'assistant overlap',
      (f) => {
        f.exported.messages[3].time.created = f.base + 9;
      },
    ],
    [
      'completion before creation',
      (f) => {
        f.exported.messages[3].time.completed = f.base + 10;
      },
    ],
    [
      'completion after invocation',
      (f) => {
        f.exported.messages[3].time.completed = f.base + 100;
      },
    ],
    [
      'message outside invocation',
      (f) => {
        f.exported.messages[0].time.created = f.base - 1;
      },
    ],
    [
      'bad message timestamp',
      (f) => {
        f.exported.messages[0].time.created = 'now';
      },
    ],
    [
      'missing final text',
      (f) => {
        f.exported.messages[3].content = [];
      },
    ],
    [
      'malformed content',
      (f) => {
        f.exported.messages[3].content = null;
      },
    ],
    [
      'malformed text',
      (f) => {
        f.exported.messages[3].content[0].text = 42;
      },
    ],
    [
      'unknown content',
      (f) => {
        f.exported.messages[3].content[0].type = 'unknown';
      },
    ],
    [
      'unfinished exported tool',
      (f) => {
        f.exported.messages[2].content[0].state.status = 'running';
      },
    ],
    [
      'wrong exported tool',
      (f) => {
        f.exported.messages[2].content[0].id = 'call-other';
      },
    ],
    [
      'wrong exported tool name',
      (f) => {
        f.exported.messages[2].content[0].name = 'write';
      },
    ],
    [
      'wrong exported tool result',
      (f) => {
        f.exported.messages[2].content[0].state.status = 'error';
      },
    ],
    [
      'extra exported tool',
      (f) => {
        f.exported.messages[2].content.push({ ...f.exported.messages[2].content[0], id: 'unseen' });
      },
    ],
    [
      'duplicate exported tool',
      (f) => {
        f.exported.messages[2].content.push(f.exported.messages[2].content[0]);
      },
    ],
    [
      'wrong observed tokens',
      (f) => {
        f.rows[2].part.tokens.input++;
      },
    ],
    [
      'wrong observed cost',
      (f) => {
        f.rows[2].part.cost = 1;
      },
    ],
    [
      'wrong observed finish',
      (f) => {
        f.rows[2].part.reason = 'stop';
      },
    ],
    [
      'observation before completion',
      (f) => {
        f.rows[2].timestamp--;
      },
    ],
    [
      'observation outside invocation',
      (f) => {
        f.rows[4].timestamp = f.base + 100;
      },
    ],
    [
      'observation before message creation',
      (f) => {
        f.rows[0].timestamp = f.base + 3;
      },
    ],
    [
      'nonmonotonic observations',
      (f) => {
        f.rows[4].timestamp = f.base + 8;
      },
    ],
    [
      'wrong total input',
      (f) => {
        f.exported.info.tokens.input++;
      },
    ],
    [
      'wrong total cost',
      (f) => {
        f.exported.info.cost++;
      },
    ],
    [
      'missing native counts',
      (f) => {
        delete f.exported.messages[3].tokens;
      },
    ],
    [
      'missing session counts',
      (f) => {
        delete f.exported.info.tokens;
      },
    ],
    [
      'missing native cost',
      (f) => {
        delete f.exported.messages[3].cost;
      },
    ],
    [
      'negative native counts',
      (f) => {
        f.exported.messages[3].tokens.output = -1;
      },
    ],
    [
      'fractional native counts',
      (f) => {
        f.exported.messages[3].tokens.output = 1.5;
      },
    ],
    [
      'invalid cache structure',
      (f) => {
        f.exported.messages[3].tokens.cache = [];
      },
    ],
    [
      'overflowing counts',
      (f) => {
        f.exported.messages[3].tokens.input = Number.MAX_SAFE_INTEGER;
      },
    ],
    [
      'malformed export messages',
      (f) => {
        f.exported.messages = {};
      },
    ],
    [
      'unknown pin',
      (f) => {
        f.options.model = 'not-a-provider-pin';
      },
    ],
    [
      'blank agent',
      (f) => {
        f.options.agent = ' ';
      },
    ],
    [
      'invalid process start',
      (f) => {
        f.options.startedAt = 'invalid';
      },
    ],
    [
      'reversed process window',
      (f) => {
        f.options.finishedAt = new Date(f.base - 1).toISOString();
      },
    ],
    [
      'fatal original event',
      (f) => {
        f.rows.push({ type: 'error' });
      },
    ],
    [
      'unknown original event',
      (f) => {
        f.rows[4].type = 'unknown';
      },
    ],
  ])('refuses %s rather than manufacturing corroboration', (_label, mutate) => {
    const f = fixture();
    mutate(f);
    const result = reconcileOpenCodeSession(f.input());
    expect(result.status, JSON.stringify(result)).toBe('unavailable');
    expect(result.native_completion).toBe(false);
    expect(result.task_verdict).toBe('not_assessed');
    expect(result.campaign_attached).toBe(false);
    expect(result.errors.length).toBeGreaterThan(0);
  });

  it.each(['null', '[]', '{"info":null}', 'SECRET_INVALID_PAYLOAD'])(
    'refuses malformed export %s without echoing its content',
    (exportText) => {
      const result = reconcileOpenCodeSession({ ...fixture().input(), exportText });
      expect(result.status).toBe('unavailable');
      expect(result.errors.join()).not.toContain('SECRET_INVALID_PAYLOAD');
    }
  );

  it('refuses malformed/missing stream input and never echoes raw syntax errors', () => {
    for (const streamText of ['', 'SECRET_INVALID_STREAM', null]) {
      const result = reconcileOpenCodeSession({ ...fixture().input(), streamText });
      expect(result.status).toBe('unavailable');
      expect(result.errors.join()).not.toContain('SECRET_INVALID_STREAM');
    }
  });
});
