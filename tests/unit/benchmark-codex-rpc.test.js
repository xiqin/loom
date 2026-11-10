import { describe, expect, it } from 'vitest';
import { parseCodexRpcTranscript } from '../../src/core/benchmark-codex-rpc.js';
import { benchmarkHash } from '../../src/core/benchmark-corpus.js';

// Local protocol controls only. No installed host or model is invoked.
function fixture() {
  const input = [{ type: 'text', text: 'Perform this local control task.', text_elements: [] }];
  const thread = {
    id: 'thread-control',
    model: 'control-model',
    modelProvider: 'control-provider',
    turns: [],
  };
  const turn = { id: 'turn-control', status: 'inProgress', items: [], error: null };
  const counts = {
    totalTokens: 14,
    inputTokens: 10,
    outputTokens: 4,
    cachedInputTokens: 3,
    cacheWriteInputTokens: 0,
    reasoningOutputTokens: 2,
  };
  const scope = { threadId: thread.id, turnId: turn.id };
  const rows = [],
    named = {};
  const add = (name, direction, message) => {
    const row = { direction, message };
    named[name] = row;
    rows.push(row);
    return row;
  };
  const event = (name, method, params) => add(name, 'receive', { method, params });
  const started = (name, item) => event(name, 'item/started', { ...scope, item });
  const done = (name, item) => event(name, 'item/completed', { ...scope, item });
  add('initialize', 'send', {
    id: 1,
    method: 'initialize',
    params: { clientInfo: { name: 'local-control' } },
  });
  add('initialized', 'receive', { id: 1, result: { userAgent: 'local-protocol-control' } });
  add('ack', 'send', { method: 'initialized', params: {} });
  add('threadRequest', 'send', {
    id: 2,
    method: 'thread/start',
    params: { model: thread.model, modelProvider: thread.modelProvider },
  });
  add('threadResponse', 'receive', {
    id: 2,
    result: { ...thread, thread: structuredClone(thread) },
  });
  event('threadStarted', 'thread/started', { thread: structuredClone(thread) });
  add('turnRequest', 'send', {
    id: 3,
    method: 'turn/start',
    params: { ...scope, model: thread.model, input: structuredClone(input) },
  });
  add('turnResponse', 'receive', { id: 3, result: { turn: structuredClone(turn) } });
  event('turnStarted', 'turn/started', { ...scope, turn: structuredClone(turn) });
  const user = { type: 'userMessage', id: 'user', content: structuredClone(input) };
  started('userStarted', structuredClone(user));
  done('userDone', user);
  started('reasonStarted', { type: 'reasoning', id: 'reason' });
  done('reasonDone', { type: 'reasoning', id: 'reason' });
  started('agentStarted', { type: 'agentMessage', id: 'agent', text: '' });
  event('delta', 'item/agentMessage/delta', { ...scope, itemId: 'agent', delta: 'PASS' });
  const agent = { type: 'agentMessage', id: 'agent', text: 'PASS' };
  done('agentDone', agent);
  event('usage', 'thread/tokenUsage/updated', {
    ...scope,
    tokenUsage: { total: structuredClone(counts), last: structuredClone(counts) },
  });
  event('completed', 'turn/completed', {
    ...scope,
    turn: { ...turn, status: 'completed', items: [structuredClone(agent)] },
  });
  const options = () => ({
    text: rows.map((row) => JSON.stringify(row)).join('\n') + '\n',
    model: thread.model,
    provider: thread.modelProvider,
  });
  const insert = (method, params) => {
    const row = { direction: 'receive', message: { method, params } };
    rows.splice(rows.indexOf(named.completed), 0, row);
    return row;
  };
  return { rows, named, input, counts, scope, options, insert };
}

function streamingFixture() {
  const f = fixture();
  const before = (name, method, params) => {
    const row = { direction: 'receive', message: { method, params: { ...f.scope, ...params } } };
    f.rows.splice(f.rows.indexOf(f.named[name]), 0, row);
    return row;
  };
  const part = before('reasonDone', 'item/reasoning/summaryPartAdded', {
    itemId: 'reason',
    summaryIndex: 0,
  });
  const reasoning = before('reasonDone', 'item/reasoning/summaryTextDelta', {
    itemId: 'reason',
    summaryIndex: 0,
    delta: 'thinking',
  });
  f.named.reasonDone.message.params.item.summary = ['thinking'];
  const snapshot = before('agentDone', 'item/started', {
    item: { type: 'agentMessage', id: 'agent', text: 'PASS' },
  });
  const tool = {
    id: 'command',
    type: 'commandExecution',
    status: 'completed',
    aggregatedOutput: 'ok\r\n',
  };
  const commandStart = f.insert('item/started', {
    ...f.scope,
    item: { ...tool, status: 'inProgress', aggregatedOutput: null },
  });
  const output = f.insert('item/commandExecution/outputDelta', {
    ...f.scope,
    itemId: tool.id,
    delta: 'ok\r\n',
  });
  const commandDone = f.insert('item/completed', { ...f.scope, item: tool });
  f.named.completed.message.params.turn.items.unshift(structuredClone(tool));
  return { ...f, before, part, reasoning, snapshot, commandStart, commandDone, output };
}

function disconnect(f) {
  return f.insert('error', {
    ...f.scope,
    willRetry: true,
    error: {
      message: 'PRIVATE_PROVIDER_MESSAGE',
      additionalDetails: 'PRIVATE_PROVIDER_DETAILS',
      codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: null } },
    },
  });
}

describe('Desktop account rate-limit diagnostics', () => {
  function snapshot() {
    return {
      limitId: 'PRIVATE_LIMIT',
      limitName: 'PRIVATE_NAME',
      normalModelSlug: 'quota-alias',
      primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 1793348000 },
      secondary: { usedPercent: 75 },
      credits: { hasCredits: true, unlimited: false, balance: 'PRIVATE_BALANCE' },
      individualLimit: {
        limit: 'PRIVATE_SPEND',
        used: 'PRIVATE_USED',
        remainingPercent: 20,
        resetsAt: 1793348000,
      },
      spendControlReached: false,
      planType: 'pro',
      rateLimitReachedType: 'rate_limit_reached',
    };
  }

  it.each([
    ['empty sparse snapshot', {}],
    ['limit identifier only', { limitId: 'codex' }],
    ['populated snapshot', snapshot()],
    ['unavailable metadata', Object.fromEntries(Object.keys(snapshot()).map((key) => [key, null]))],
    [
      'integer format boundaries',
      {
        primary: {
          usedPercent: -2147483648,
          resetsAt: -Number.MAX_SAFE_INTEGER,
          windowDurationMins: Number.MAX_SAFE_INTEGER,
        },
        secondary: { usedPercent: 2147483647, resetsAt: null, windowDurationMins: null },
      },
    ],
    ['non-clamped native percentage', { primary: { usedPercent: 101 } }],
    ['optional credit balance', { credits: { hasCredits: false, unlimited: true } }],
  ])('validates %s without changing completion, counts or evidence shape', (_name, rateLimits) => {
    const f = fixture();
    const before = parseCodexRpcTranscript(f.options());
    f.insert('account/rateLimits/updated', { rateLimits });
    const options = f.options();
    const result = parseCodexRpcTranscript(options);
    expect({ ...result, transcript_sha256: before.transcript_sha256 }).toEqual(before);
    expect(f.options()).toEqual(options);
    expect(JSON.stringify(result)).not.toContain('PRIVATE_');
  });

  it.each(['before thread', 'after terminal'])(
    'accepts a valid account-wide update %s without binding it as a task event',
    (position) => {
      const f = fixture();
      const before = parseCodexRpcTranscript(f.options());
      const row = f.insert('account/rateLimits/updated', { rateLimits: {} });
      f.rows.splice(f.rows.indexOf(row), 1);
      if (position === 'before thread')
        f.rows.splice(f.rows.indexOf(f.named.threadRequest), 0, row);
      else f.rows.push(row);
      expect({
        ...parseCodexRpcTranscript(f.options()),
        transcript_sha256: before.transcript_sha256,
      }).toEqual(before);
    }
  );

  it('accepts rolling snapshots and repeats without summing them into token usage', () => {
    const f = fixture();
    for (const usedPercent of [90, 90, 5])
      f.insert('account/rateLimits/updated', {
        rateLimits: { primary: { usedPercent } },
      });
    const result = parseCodexRpcTranscript(f.options());
    expect(result.native_completion).toBe(true);
    expect(result.usage).toMatchObject({ total: f.counts, last: f.counts, updates: 1 });
    expect(result.warnings_observed).toBe(0);
  });

  it('does not invent native usage from account fields or arbitrary extensions', () => {
    const f = fixture();
    f.rows.splice(f.rows.indexOf(f.named.usage), 1);
    f.insert('account/rateLimits/updated', {
      ...f.scope,
      rateLimits: { ...snapshot(), futureMetadata: 'PRIVATE_EXTENSION' },
      tokenUsage: { total: f.counts, last: f.counts },
    });
    const result = parseCodexRpcTranscript(f.options());
    expect(result).toMatchObject({ native_completion: true, usage: null });
    expect(JSON.stringify(result)).not.toContain('PRIVATE_');
  });

  it('cannot replace terminal completion with rate-limit state or a completed-looking extension', () => {
    const f = fixture();
    f.rows.pop();
    f.insert('account/rateLimits/updated', {
      rateLimits: { spendControlReached: false },
      turn: { id: f.scope.turnId, status: 'completed' },
    });
    expect(parseCodexRpcTranscript(f.options())).toMatchObject({
      status: 'unavailable',
      native_completion: false,
      usage: null,
      errors: ['Desktop terminal completion is missing'],
    });
  });

  it.each([
    [
      'missing snapshot',
      (p) => {
        delete p.rateLimits;
      },
    ],
    [
      'null snapshot',
      (p) => {
        p.rateLimits = null;
      },
    ],
    [
      'array snapshot',
      (p) => {
        p.rateLimits = [];
      },
    ],
    [
      'string snapshot',
      (p) => {
        p.rateLimits = 'PRIVATE_INVALID';
      },
    ],
    [
      'numeric identifier',
      (p) => {
        p.rateLimits.limitId = 1;
      },
    ],
    [
      'numeric name',
      (p) => {
        p.rateLimits.limitName = 1;
      },
    ],
    [
      'numeric model alias',
      (p) => {
        p.rateLimits.normalModelSlug = 1;
      },
    ],
    [
      'unknown plan',
      (p) => {
        p.rateLimits.planType = 'PRIVATE_UNKNOWN';
      },
    ],
    [
      'invalid reached type',
      (p) => {
        p.rateLimits.rateLimitReachedType = 'PRIVATE_UNKNOWN';
      },
    ],
    [
      'truthy spend flag',
      (p) => {
        p.rateLimits.spendControlReached = 'false';
      },
    ],
    [
      'array window',
      (p) => {
        p.rateLimits.primary = [];
      },
    ],
    [
      'missing primary percent',
      (p) => {
        delete p.rateLimits.primary.usedPercent;
      },
    ],
    [
      'missing secondary percent',
      (p) => {
        delete p.rateLimits.secondary.usedPercent;
      },
    ],
    [
      'null percent',
      (p) => {
        p.rateLimits.primary.usedPercent = null;
      },
    ],
    [
      'string percent',
      (p) => {
        p.rateLimits.primary.usedPercent = '25';
      },
    ],
    [
      'fractional percent',
      (p) => {
        p.rateLimits.primary.usedPercent = 0.5;
      },
    ],
    [
      'oversized int32',
      (p) => {
        p.rateLimits.primary.usedPercent = 2147483648;
      },
    ],
    [
      'undersized int32',
      (p) => {
        p.rateLimits.primary.usedPercent = -2147483649;
      },
    ],
    [
      'string reset',
      (p) => {
        p.rateLimits.primary.resetsAt = '1793348000';
      },
    ],
    [
      'fractional reset',
      (p) => {
        p.rateLimits.primary.resetsAt = 0.5;
      },
    ],
    [
      'unsafe reset',
      (p) => {
        p.rateLimits.primary.resetsAt = Number.MAX_SAFE_INTEGER + 1;
      },
    ],
    [
      'unsafe window',
      (p) => {
        p.rateLimits.primary.windowDurationMins = Number.MAX_SAFE_INTEGER + 1;
      },
    ],
    [
      'fractional window',
      (p) => {
        p.rateLimits.primary.windowDurationMins = 0.5;
      },
    ],
    [
      'missing credit state',
      (p) => {
        delete p.rateLimits.credits.hasCredits;
      },
    ],
    [
      'missing unlimited state',
      (p) => {
        delete p.rateLimits.credits.unlimited;
      },
    ],
    [
      'truthy credit state',
      (p) => {
        p.rateLimits.credits.hasCredits = 1;
      },
    ],
    [
      'null unlimited state',
      (p) => {
        p.rateLimits.credits.unlimited = null;
      },
    ],
    [
      'numeric balance',
      (p) => {
        p.rateLimits.credits.balance = 10;
      },
    ],
    [
      'missing spend limit',
      (p) => {
        delete p.rateLimits.individualLimit.limit;
      },
    ],
    [
      'missing spend usage',
      (p) => {
        delete p.rateLimits.individualLimit.used;
      },
    ],
    [
      'missing spend percent',
      (p) => {
        delete p.rateLimits.individualLimit.remainingPercent;
      },
    ],
    [
      'missing spend reset',
      (p) => {
        delete p.rateLimits.individualLimit.resetsAt;
      },
    ],
    [
      'numeric spend limit',
      (p) => {
        p.rateLimits.individualLimit.limit = 10;
      },
    ],
    [
      'numeric spend usage',
      (p) => {
        p.rateLimits.individualLimit.used = 10;
      },
    ],
    [
      'fractional spend percent',
      (p) => {
        p.rateLimits.individualLimit.remainingPercent = 0.5;
      },
    ],
    [
      'oversized spend percent',
      (p) => {
        p.rateLimits.individualLimit.remainingPercent = 2147483648;
      },
    ],
    [
      'null spend reset',
      (p) => {
        p.rateLimits.individualLimit.resetsAt = null;
      },
    ],
    [
      'unsafe spend reset',
      (p) => {
        p.rateLimits.individualLimit.resetsAt = Number.MAX_SAFE_INTEGER + 1;
      },
    ],
    [
      'mixed thread',
      (p) => {
        p.threadId = 'PRIVATE_OTHER_THREAD';
      },
    ],
    [
      'mixed turn',
      (p) => {
        p.turnId = 'PRIVATE_OTHER_TURN';
      },
    ],
    [
      'null thread',
      (p) => {
        p.threadId = null;
      },
    ],
  ])('refuses %s without echoing private account metadata', (_name, mutate) => {
    const f = fixture();
    const params = { rateLimits: snapshot() };
    mutate(params);
    f.insert('account/rateLimits/updated', params);
    const result = parseCodexRpcTranscript(f.options());
    expect(result).toMatchObject({ status: 'unavailable', native_completion: false, usage: null });
    expect(result.errors.length).toBeGreaterThan(0);
    expect(JSON.stringify(result)).not.toContain('PRIVATE_');
  });

  it.each([
    'unknown method',
    'server request',
    'array params',
    'invalid terminal',
    'invalid usage',
  ])('does not hide %s when rate-limit diagnostics are present', (kind) => {
    const f = fixture();
    const row = f.insert('account/rateLimits/updated', { rateLimits: {} });
    if (kind === 'unknown method') row.message.method = 'account/unknown/updated';
    else if (kind === 'server request') row.message.id = 'server-action';
    else if (kind === 'array params') row.message.params = [];
    else if (kind === 'invalid terminal') f.named.completed.message.params.turn.id = 'other';
    else f.named.usage.message.params.tokenUsage.total.outputTokens = -1;
    expect(parseCodexRpcTranscript(f.options())).toMatchObject({
      status: 'unavailable',
      native_completion: false,
      usage: null,
    });
  });
});

describe('Desktop streaming compatibility', () => {
  it('binds reasoning, command output and one exact agent snapshot without counting them as tools', () => {
    const f = streamingFixture();
    const result = parseCodexRpcTranscript(f.options());
    expect(result).toMatchObject({
      status: 'observed',
      native_completion: true,
      items_observed: 4,
      tools_observed: 1,
    });
    expect(result.diagnostics).toBeUndefined();
    expect(JSON.stringify(result)).not.toContain('thinking');
    expect(parseCodexRpcTranscript(f.options())).toEqual(result);
  });

  it('validates multiple reasoning parts and fragmented command output', () => {
    const f = streamingFixture();
    f.before('reasonDone', 'item/reasoning/summaryPartAdded', {
      itemId: 'reason',
      summaryIndex: 1,
    });
    f.before('reasonDone', 'item/reasoning/summaryTextDelta', {
      itemId: 'reason',
      summaryIndex: 1,
      delta: 'next',
    });
    f.named.reasonDone.message.params.item.summary.push('next');
    f.output.message.params.delta = 'ok';
    f.rows.splice(f.rows.indexOf(f.commandDone), 0, {
      direction: 'receive',
      message: {
        method: 'item/commandExecution/outputDelta',
        params: { ...f.scope, itemId: 'command', delta: '\r\n' },
      },
    });
    expect(parseCodexRpcTranscript(f.options()).native_completion).toBe(true);
  });

  it('retains bound transient disconnect counts when a complete lifecycle later succeeds', () => {
    const f = streamingFixture();
    disconnect(f);
    disconnect(f).message.params.error.codexErrorInfo.responseStreamDisconnected.httpStatusCode =
      502;
    const result = parseCodexRpcTranscript(f.options());
    expect(result).toMatchObject({
      status: 'observed',
      native_completion: true,
      task_verdict: 'not_assessed',
      diagnostics: {
        runtime_retry_notifications: 2,
        transport_disconnects: 2,
        completed_commands: 1,
        mcp_startup_failures: 0,
      },
      usage: { invoice_cost_usd: null },
    });
    expect(JSON.stringify(result)).not.toContain('PRIVATE_PROVIDER');
  });

  it('retains bounded prefix diagnostics but never final usage or completion for an interrupted stream', () => {
    const f = streamingFixture();
    disconnect(f);
    f.insert('mcpServer/startupStatus/updated', { threadId: f.scope.threadId, status: 'failed' });
    f.rows.pop();
    expect(parseCodexRpcTranscript(f.options())).toMatchObject({
      status: 'unavailable',
      native_completion: false,
      usage: null,
      errors: ['Desktop terminal completion is missing'],
      diagnostics: {
        runtime_retry_notifications: 1,
        transport_disconnects: 1,
        completed_commands: 1,
        mcp_startup_failures: 1,
      },
      campaign_attached: false,
      authenticated: false,
      protected_execution: 'not_attested',
    });
  });

  it('keeps missing completion unavailable even with no runtime disconnect', () => {
    const f = streamingFixture();
    f.rows.pop();
    expect(parseCodexRpcTranscript(f.options())).toMatchObject({
      status: 'unavailable',
      native_completion: false,
      usage: null,
      diagnostics: { runtime_retry_notifications: 0 },
    });
  });

  it.each(['unknown event', 'invalid usage', 'fatal error'])(
    'does not publish prefix diagnostics after %s invalidates the record',
    (kind) => {
      const f = streamingFixture();
      disconnect(f);
      f.rows.pop();
      if (kind === 'unknown event')
        f.rows.push({ direction: 'receive', message: { method: 'unknown/event', params: {} } });
      else if (kind === 'invalid usage')
        f.named.usage.message.params.tokenUsage.total.outputTokens = -1;
      else disconnect(f).message.params.willRetry = false;
      const result = parseCodexRpcTranscript(f.options());
      expect(result).toMatchObject({
        status: 'unavailable',
        native_completion: false,
        usage: null,
      });
      expect(result.diagnostics).toBeUndefined();
    }
  );

  it.each([
    [
      'unknown command',
      (f) => {
        f.output.message.params.itemId = 'missing';
      },
    ],
    [
      'wrong command type',
      (f) => {
        f.output.message.params.itemId = 'reason';
      },
    ],
    [
      'wrong stream thread',
      (f) => {
        f.output.message.params.threadId = 'other';
      },
    ],
    [
      'missing stream turn',
      (f) => {
        delete f.output.message.params.turnId;
      },
    ],
    [
      'wrong stream turn',
      (f) => {
        f.output.message.params.turnId = 'other';
      },
    ],
    [
      'nontext command delta',
      (f) => {
        f.output.message.params.delta = 10;
      },
    ],
    [
      'command output conflict',
      (f) => {
        f.commandDone.message.params.item.aggregatedOutput = 'other';
      },
    ],
    [
      'late command delta',
      (f) => {
        f.rows.splice(f.rows.indexOf(f.commandDone) + 1, 0, structuredClone(f.output));
      },
    ],
    [
      'reasoning without item',
      (f) => {
        f.reasoning.message.params.itemId = 'missing';
      },
    ],
    [
      'reasoning on agent',
      (f) => {
        f.reasoning.message.params.itemId = 'agent';
      },
    ],
    [
      'reasoning without part',
      (f) => {
        f.rows.splice(f.rows.indexOf(f.part), 1);
      },
    ],
    [
      'duplicate reasoning part',
      (f) => {
        f.rows.splice(f.rows.indexOf(f.part), 0, structuredClone(f.part));
      },
    ],
    [
      'skipped reasoning part',
      (f) => {
        f.part.message.params.summaryIndex = 1;
      },
    ],
    [
      'negative summary index',
      (f) => {
        f.reasoning.message.params.summaryIndex = -1;
      },
    ],
    [
      'fractional summary index',
      (f) => {
        f.reasoning.message.params.summaryIndex = 0.5;
      },
    ],
    [
      'unsafe summary index',
      (f) => {
        f.reasoning.message.params.summaryIndex = Number.MAX_SAFE_INTEGER + 1;
      },
    ],
    [
      'string summary index',
      (f) => {
        f.reasoning.message.params.summaryIndex = '0';
      },
    ],
    [
      'missing summary index',
      (f) => {
        delete f.reasoning.message.params.summaryIndex;
      },
    ],
    [
      'unknown summary part',
      (f) => {
        f.reasoning.message.params.summaryIndex = 1;
      },
    ],
    [
      'nontext reasoning delta',
      (f) => {
        f.reasoning.message.params.delta = null;
      },
    ],
    [
      'summary conflict',
      (f) => {
        f.named.reasonDone.message.params.item.summary = ['other'];
      },
    ],
    [
      'summary missing',
      (f) => {
        delete f.named.reasonDone.message.params.item.summary;
      },
    ],
    [
      'late reasoning delta',
      (f) => {
        f.rows.splice(f.rows.indexOf(f.named.reasonDone) + 1, 0, structuredClone(f.reasoning));
      },
    ],
    [
      'snapshot content conflict',
      (f) => {
        f.snapshot.message.params.item.text = 'other';
      },
    ],
    [
      'snapshot metadata conflict',
      (f) => {
        f.snapshot.message.params.item.phase = 'other';
      },
    ],
    [
      'snapshot type conflict',
      (f) => {
        f.snapshot.message.params.item.type = 'reasoning';
      },
    ],
    [
      'nonempty initial snapshot',
      (f) => {
        f.named.agentStarted.message.params.item.text = 'PASS';
      },
    ],
    [
      'snapshot without deltas',
      (f) => {
        f.rows.splice(f.rows.indexOf(f.named.delta), 1);
      },
    ],
    [
      'second snapshot',
      (f) => {
        f.rows.splice(f.rows.indexOf(f.named.agentDone), 0, structuredClone(f.snapshot));
      },
    ],
    [
      'delta after snapshot',
      (f) => {
        f.rows.splice(f.rows.indexOf(f.named.agentDone), 0, structuredClone(f.named.delta));
      },
    ],
    [
      'snapshot after completion',
      (f) => {
        f.rows.splice(f.rows.indexOf(f.named.agentDone) + 1, 0, structuredClone(f.snapshot));
      },
    ],
    [
      'stream after turn completion',
      (f) => {
        f.rows.push(structuredClone(f.output));
      },
    ],
    [
      'unknown stream method',
      (f) => {
        f.output.message.method = 'item/unknown/delta';
      },
    ],
  ])('refuses %s rather than hiding conflicting stream evidence', (_label, mutate) => {
    const f = streamingFixture();
    mutate(f);
    expect(parseCodexRpcTranscript(f.options())).toMatchObject({
      status: 'unavailable',
      native_completion: false,
      usage: null,
    });
  });

  it.each([
    [
      'fatal error',
      (e) => {
        e.willRetry = false;
      },
    ],
    [
      'missing retry state',
      (e) => {
        delete e.willRetry;
      },
    ],
    [
      'truthy retry state',
      (e) => {
        e.willRetry = 'true';
      },
    ],
    [
      'mixed error thread',
      (e) => {
        e.threadId = 'other';
      },
    ],
    [
      'mixed error turn',
      (e) => {
        e.turnId = 'other';
      },
    ],
    [
      'missing error thread',
      (e) => {
        delete e.threadId;
      },
    ],
    [
      'missing error turn',
      (e) => {
        delete e.turnId;
      },
    ],
    [
      'missing error body',
      (e) => {
        delete e.error;
      },
    ],
    [
      'missing error message',
      (e) => {
        delete e.error.message;
      },
    ],
    [
      'unknown retry type',
      (e) => {
        e.error.codexErrorInfo = 'other';
      },
    ],
    [
      'extra retry type',
      (e) => {
        e.error.codexErrorInfo.other = {};
      },
    ],
    [
      'missing status',
      (e) => {
        delete e.error.codexErrorInfo.responseStreamDisconnected.httpStatusCode;
      },
    ],
    [
      'negative status',
      (e) => {
        e.error.codexErrorInfo.responseStreamDisconnected.httpStatusCode = -1;
      },
    ],
    [
      'string status',
      (e) => {
        e.error.codexErrorInfo.responseStreamDisconnected.httpStatusCode = '502';
      },
    ],
    [
      'fractional status',
      (e) => {
        e.error.codexErrorInfo.responseStreamDisconnected.httpStatusCode = 502.5;
      },
    ],
    [
      'oversized status',
      (e) => {
        e.error.codexErrorInfo.responseStreamDisconnected.httpStatusCode = 65536;
      },
    ],
  ])('refuses %s without copying raw provider errors', (_label, mutate) => {
    const f = streamingFixture();
    mutate(disconnect(f).message.params);
    const result = parseCodexRpcTranscript(f.options());
    expect(result).toMatchObject({ status: 'unavailable', native_completion: false, usage: null });
    expect(result.diagnostics).toBeUndefined();
    expect(JSON.stringify(result)).not.toContain('PRIVATE_PROVIDER');
  });

  it.each(['before turn', 'after terminal'])('refuses a retry %s', (position) => {
    const f = streamingFixture();
    const error = disconnect(f);
    f.rows.splice(f.rows.indexOf(error), 1);
    if (position === 'before turn') f.rows.splice(f.rows.indexOf(f.named.turnStarted), 0, error);
    else f.rows.push(error);
    expect(parseCodexRpcTranscript(f.options()).native_completion).toBe(false);
  });
});

describe('detached Desktop App Server evidence', () => {
  it('supports string RPC IDs and an explicit JSON-RPC version', () => {
    const f = fixture();
    for (const row of f.rows) {
      row.message.jsonrpc = '2.0';
      if (Object.hasOwn(row.message, 'id')) row.message.id = String(row.message.id);
    }
    expect(parseCodexRpcTranscript(f.options()).status).toBe('observed');
  });

  it.each(['completed', 'declined'])(
    'retains a %s tool summary without a task verdict',
    (status) => {
      const f = fixture();
      const tool = { id: 'tool', type: 'commandExecution', status };
      f.insert('item/started', { ...f.scope, item: { ...tool, status: 'inProgress' } });
      f.insert('item/completed', { ...f.scope, item: tool });
      f.named.completed.message.params.turn.items.unshift(structuredClone(tool));
      expect(parseCodexRpcTranscript(f.options())).toMatchObject({
        status: 'observed',
        tools_observed: 1,
        task_verdict: 'not_assessed',
      });
    }
  );

  it('can use a completed native message when delta events were not retained', () => {
    const f = fixture();
    f.rows.splice(f.rows.indexOf(f.named.delta), 1);
    expect(parseCodexRpcTranscript(f.options()).status).toBe('observed');
  });

  it.each([
    [
      'unfinished tool',
      (f) => {
        f.insert('item/started', { ...f.scope, item: { id: 'tool', type: 'commandExecution' } });
        f.insert('item/completed', {
          ...f.scope,
          item: { id: 'tool', type: 'commandExecution', status: 'inProgress' },
        });
      },
    ],
    [
      'contradictory tool summary',
      (f) => {
        f.insert('item/started', { ...f.scope, item: { id: 'tool', type: 'commandExecution' } });
        f.insert('item/completed', {
          ...f.scope,
          item: { id: 'tool', type: 'commandExecution', status: 'failed' },
        });
        f.named.completed.message.params.turn.items.unshift({
          id: 'tool',
          type: 'commandExecution',
          status: 'completed',
        });
      },
    ],
    [
      'missing status identity',
      (f) => {
        f.insert('thread/status/changed', { status: { type: 'idle' } });
      },
    ],
    [
      'missing initialized host identity',
      (f) => {
        delete f.named.initialized.message.result.userAgent;
      },
    ],
    [
      'blank thread identity',
      (f) => {
        f.named.threadResponse.message.result.thread.id = ' ';
      },
    ],
    [
      'duplicate thread notification',
      (f) => {
        f.rows.splice(
          f.rows.indexOf(f.named.threadStarted),
          0,
          structuredClone(f.named.threadStarted)
        );
      },
    ],
    [
      'summary omits last agent message',
      (f) => {
        f.insert('item/started', {
          ...f.scope,
          item: { id: 'last-agent', type: 'agentMessage', text: '' },
        });
        f.insert('item/completed', {
          ...f.scope,
          item: { id: 'last-agent', type: 'agentMessage', text: 'actual final' },
        });
      },
    ],
    [
      'blank final agent text',
      (f) => {
        f.rows.splice(f.rows.indexOf(f.named.delta), 1);
        f.named.agentDone.message.params.item.text = ' ';
        f.named.completed.message.params.turn.items[0].text = ' ';
      },
    ],
  ])('refuses %s through the public boundary', (_label, mutate) => {
    const f = fixture();
    mutate(f);
    expect(parseCodexRpcTranscript(f.options())).toMatchObject({
      status: 'unavailable',
      native_completion: false,
      usage: null,
    });
  });

  it('binds the complete RPC lifecycle without promoting prose, user messages or reasoning', () => {
    const f = fixture(),
      options = f.options();
    expect(parseCodexRpcTranscript(options)).toEqual({
      schema_version: 1,
      status: 'observed',
      transcript_sha256: benchmarkHash(options.text),
      thread_id: 'thread-control',
      turn_id: 'turn-control',
      model: 'control-model',
      provider: 'control-provider',
      native_completion: true,
      items_observed: 3,
      tools_observed: 0,
      warnings_observed: 0,
      mcp_startup_failures: 0,
      usage: {
        status: 'complete',
        total: f.counts,
        last: f.counts,
        updates: 1,
        invoice_cost_usd: null,
        counter_semantics: 'codex-app-server-native-not-cross-host-normalized',
      },
      task_verdict: 'not_assessed',
      protected_execution: 'not_attested',
      provider_model_authenticated: false,
      authenticated: false,
      campaign_attached: false,
      errors: [],
    });
    expect(f.options()).toEqual(options);
  });

  it.each(['commandExecution', 'fileChange', 'mcpToolCall'])(
    'counts actual %s lifecycle items separately from neutral messages',
    (type) => {
      const f = fixture();
      f.insert('item/started', { ...f.scope, item: { id: 'tool', type, status: 'inProgress' } });
      f.insert('item/completed', { ...f.scope, item: { id: 'tool', type, status: 'failed' } });
      expect(parseCodexRpcTranscript(f.options())).toMatchObject({
        status: 'observed',
        items_observed: 4,
        tools_observed: 1,
        task_verdict: 'not_assessed',
        protected_execution: 'not_attested',
      });
    }
  );

  it('retains failed optional MCP startup and warnings without fabricating a failed model turn', () => {
    const f = fixture();
    f.insert('configWarning', { detail: 'control' });
    f.insert('remoteControl/status/changed', {});
    f.insert('warning', { threadId: f.scope.threadId, message: 'control warning' });
    f.insert('mcpServer/startupStatus/updated', { threadId: f.scope.threadId, status: 'failed' });
    f.insert('mcpServer/startupStatus/updated', { threadId: f.scope.threadId, status: 'ready' });
    f.insert('thread/settings/updated', {
      threadId: f.scope.threadId,
      threadSettings: { model: 'control-model', modelProvider: 'control-provider' },
    });
    f.insert('thread/status/changed', { threadId: f.scope.threadId, status: { type: 'idle' } });
    expect(parseCodexRpcTranscript(f.options())).toMatchObject({
      status: 'observed',
      warnings_observed: 2,
      mcp_startup_failures: 1,
    });
  });

  it('uses the last cumulative snapshot without adding duplicates or last-request counts', () => {
    const f = fixture();
    const next = structuredClone(f.named.usage.message.params);
    next.tokenUsage.total.inputTokens += 5;
    next.tokenUsage.total.totalTokens += 5;
    f.insert('thread/tokenUsage/updated', next);
    f.insert('thread/tokenUsage/updated', structuredClone(next));
    expect(parseCodexRpcTranscript(f.options()).usage).toMatchObject({
      updates: 3,
      total: { inputTokens: 15, outputTokens: 4, totalTokens: 19 },
      last: { inputTokens: 10, totalTokens: 14 },
    });
  });

  it('keeps absent usage unavailable instead of inventing zero', () => {
    const f = fixture();
    f.rows.splice(f.rows.indexOf(f.named.usage), 1);
    expect(parseCodexRpcTranscript(f.options())).toMatchObject({
      status: 'observed',
      native_completion: true,
      usage: null,
    });
  });

  it('keeps missing optional native counters null and marks partial usage', () => {
    const f = fixture();
    delete f.named.usage.message.params.tokenUsage.total.cacheWriteInputTokens;
    expect(parseCodexRpcTranscript(f.options()).usage).toMatchObject({
      status: 'partial',
      total: { cacheWriteInputTokens: null },
      invoice_cost_usd: null,
    });
  });

  it('accepts an explicitly observed all-zero native count without implying a zero invoice', () => {
    const f = fixture();
    for (const group of ['total', 'last'])
      for (const key of Object.keys(f.counts))
        f.named.usage.message.params.tokenUsage[group][key] = 0;
    expect(parseCodexRpcTranscript(f.options()).usage).toMatchObject({
      status: 'complete',
      total: { totalTokens: 0 },
      invoice_cost_usd: null,
    });
  });

  it('allows a bound final usage notification after terminal completion', () => {
    const f = fixture();
    const [usage] = f.rows.splice(f.rows.indexOf(f.named.usage), 1);
    f.rows.push(usage);
    expect(parseCodexRpcTranscript(f.options()).status).toBe('observed');
  });

  it.each([
    [
      'bad direction',
      (f) => {
        f.named.delta.direction = 'other';
      },
    ],
    [
      'wrong RPC version',
      (f) => {
        f.named.initialize.message.jsonrpc = '1.0';
      },
    ],
    [
      'duplicate request ID',
      (f) => {
        f.named.turnRequest.message.id = 2;
      },
    ],
    [
      'missing request ID',
      (f) => {
        delete f.named.initialize.message.id;
      },
    ],
    [
      'invalid request ID',
      (f) => {
        f.named.initialize.message.id = {};
      },
    ],
    [
      'failed RPC',
      (f) => {
        f.named.turnResponse.message.error = { message: 'SECRET' };
      },
    ],
    [
      'unmatched response',
      (f) => {
        f.named.turnResponse.message.id = 99;
      },
    ],
    [
      'missing response',
      (f) => {
        f.rows.splice(f.rows.indexOf(f.named.turnResponse), 1);
      },
    ],
    [
      'duplicate response',
      (f) => {
        f.rows.push(structuredClone(f.named.turnResponse));
      },
    ],
    [
      'extra client turn',
      (f) => {
        f.rows.push(structuredClone(f.named.turnRequest));
      },
    ],
    [
      'resume action',
      (f) => {
        f.named.threadRequest.message.method = 'thread/resume';
      },
    ],
    [
      'server action request',
      (f) => {
        f.named.delta.message.id = 'approval';
      },
    ],
    [
      'wrong acknowledgment',
      (f) => {
        f.named.ack.message.id = 4;
      },
    ],
    [
      'ack before response',
      (f) => {
        [f.rows[1], f.rows[2]] = [f.rows[2], f.rows[1]];
      },
    ],
    [
      'turn before thread response',
      (f) => {
        [f.rows[4], f.rows[6]] = [f.rows[6], f.rows[4]];
      },
    ],
    [
      'missing thread turns',
      (f) => {
        delete f.named.threadResponse.message.result.thread.turns;
      },
    ],
    [
      'continued thread',
      (f) => {
        f.named.threadResponse.message.result.thread.turns = [{}];
      },
    ],
    [
      'changed selected model',
      (f) => {
        f.named.threadResponse.message.result.model = 'other';
      },
    ],
    [
      'changed selected provider',
      (f) => {
        f.named.threadResponse.message.result.modelProvider = 'other';
      },
    ],
    [
      'changed thread model',
      (f) => {
        f.named.threadStarted.message.params.thread.model = 'other';
      },
    ],
    [
      'changed thread ID',
      (f) => {
        f.named.threadStarted.message.params.thread.id = 'other';
      },
    ],
    [
      'changed requested model',
      (f) => {
        f.named.turnRequest.message.params.model = 'other';
      },
    ],
    [
      'changed requested provider',
      (f) => {
        f.named.turnRequest.message.params.modelProvider = 'other';
      },
    ],
    [
      'empty task input',
      (f) => {
        f.named.turnRequest.message.params.input = [];
      },
    ],
    [
      'non-text task input',
      (f) => {
        f.named.turnRequest.message.params.input[0].type = 'image';
      },
    ],
    [
      'tool output injection',
      (f) => {
        f.named.turnRequest.message.params.toolOutput = {};
      },
    ],
    [
      'failed turn response',
      (f) => {
        f.named.turnResponse.message.result.turn.status = 'failed';
      },
    ],
    [
      'mixed thread',
      (f) => {
        f.named.agentDone.message.params.threadId = 'other';
      },
    ],
    [
      'mixed turn',
      (f) => {
        f.named.agentDone.message.params.turnId = 'other';
      },
    ],
    [
      'missing item thread',
      (f) => {
        delete f.named.agentDone.message.params.threadId;
      },
    ],
    [
      'missing usage turn',
      (f) => {
        delete f.named.usage.message.params.turnId;
      },
    ],
    [
      'duplicate turn start',
      (f) => {
        f.insert('turn/started', structuredClone(f.named.turnStarted.message.params));
      },
    ],
    [
      'duplicate terminal',
      (f) => {
        f.rows.push(structuredClone(f.named.completed));
      },
    ],
    [
      'no terminal',
      (f) => {
        f.rows.pop();
      },
    ],
    [
      'failed terminal',
      (f) => {
        f.named.completed.message.params.turn.status = 'failed';
      },
    ],
    [
      'interrupted terminal',
      (f) => {
        f.named.completed.message.params.turn.status = 'interrupted';
      },
    ],
    [
      'terminal error',
      (f) => {
        f.named.completed.message.params.turn.error = {};
      },
    ],
    [
      'wrong terminal ID',
      (f) => {
        f.named.completed.message.params.turn.id = 'other';
      },
    ],
    [
      'unknown event',
      (f) => {
        f.insert('unknown/event', {});
      },
    ],
    [
      'fatal error event',
      (f) => {
        f.insert('error', { message: 'SECRET' });
      },
    ],
    [
      'runtime model drift',
      (f) => {
        f.insert('thread/settings/updated', {
          threadId: f.scope.threadId,
          threadSettings: { model: 'other' },
        });
      },
    ],
    [
      'duplicate item start',
      (f) => {
        f.insert('item/started', structuredClone(f.named.agentStarted.message.params));
      },
    ],
    [
      'duplicate item completion',
      (f) => {
        f.insert('item/completed', structuredClone(f.named.agentDone.message.params));
      },
    ],
    [
      'unknown item type',
      (f) => {
        f.named.reasonStarted.message.params.item.type = 'unknown';
      },
    ],
    [
      'changed item type',
      (f) => {
        f.named.reasonDone.message.params.item.type = 'agentMessage';
      },
    ],
    [
      'missing completed item',
      (f) => {
        f.rows.splice(f.rows.indexOf(f.named.reasonDone), 1);
      },
    ],
    [
      'delta without start',
      (f) => {
        f.named.delta.message.params.itemId = 'other';
      },
    ],
    [
      'delta on reasoning',
      (f) => {
        f.named.delta.message.params.itemId = 'reason';
      },
    ],
    [
      'invalid delta',
      (f) => {
        f.named.delta.message.params.delta = 42;
      },
    ],
    [
      'changed delta text',
      (f) => {
        f.named.delta.message.params.delta = 'FAIL';
      },
    ],
    [
      'changed input content',
      (f) => {
        f.named.userDone.message.params.item.content[0].text = 'different';
      },
    ],
    [
      'no user item',
      (f) => {
        for (const key of ['userStarted', 'userDone'])
          f.rows.splice(f.rows.indexOf(f.named[key]), 1);
      },
    ],
    [
      'no final text',
      (f) => {
        f.named.completed.message.params.turn.items = [];
      },
    ],
    [
      'changed final text',
      (f) => {
        f.named.completed.message.params.turn.items[0].text = 'other';
      },
    ],
    [
      'unknown final item',
      (f) => {
        f.named.completed.message.params.turn.items[0].id = 'other';
      },
    ],
    [
      'duplicate final item',
      (f) => {
        f.named.completed.message.params.turn.items.push(
          f.named.completed.message.params.turn.items[0]
        );
      },
    ],
    [
      'trailing item',
      (f) => {
        f.rows.push(structuredClone(f.named.agentDone));
      },
    ],
    [
      'invalid usage object',
      (f) => {
        f.named.usage.message.params.tokenUsage = [];
      },
    ],
    [
      'missing native total',
      (f) => {
        delete f.named.usage.message.params.tokenUsage.total;
      },
    ],
    [
      'invalid total sum',
      (f) => {
        f.named.usage.message.params.tokenUsage.total.totalTokens++;
      },
    ],
    [
      'cache exceeds input',
      (f) => {
        f.named.usage.message.params.tokenUsage.total.cachedInputTokens = 11;
      },
    ],
    [
      'reasoning exceeds output',
      (f) => {
        f.named.usage.message.params.tokenUsage.total.reasoningOutputTokens = 5;
      },
    ],
    [
      'last exceeds cumulative',
      (f) => {
        f.named.usage.message.params.tokenUsage.last.inputTokens = 11;
        f.named.usage.message.params.tokenUsage.last.totalTokens++;
      },
    ],
    [
      'cumulative reset',
      (f) => {
        const next = structuredClone(f.named.usage.message.params);
        next.tokenUsage.total.cachedInputTokens--;
        f.insert('thread/tokenUsage/updated', next);
      },
    ],
    [
      'counter disappears',
      (f) => {
        const next = structuredClone(f.named.usage.message.params);
        delete next.tokenUsage.total.cachedInputTokens;
        f.insert('thread/tokenUsage/updated', next);
      },
    ],
    [
      'unsafe native sum',
      (f) => {
        f.named.usage.message.params.tokenUsage.total.inputTokens = Number.MAX_SAFE_INTEGER;
      },
    ],
  ])('refuses %s without inventing completion or echoing raw input', (_label, mutate) => {
    const f = fixture();
    mutate(f);
    const result = parseCodexRpcTranscript(f.options());
    expect(result.status, JSON.stringify(result)).toBe('unavailable');
    expect(result.native_completion).toBe(false);
    expect(result.usage).toBeNull();
    expect(result.errors.length).toBeGreaterThan(0);
    expect(result.errors.join()).not.toContain('SECRET');
    expect(result.task_verdict).toBe('not_assessed');
    expect(result.campaign_attached).toBe(false);
  });

  it.each([-1, 1.5, Number.MAX_SAFE_INTEGER + 1, '10', null])(
    'refuses invalid native count %s',
    (value) => {
      const f = fixture();
      f.named.usage.message.params.tokenUsage.total.outputTokens = value;
      expect(parseCodexRpcTranscript(f.options()).status).toBe('unavailable');
    }
  );

  it.each(['', 'SECRET_INVALID_JSON', 'null', '[]', '{"direction":"send","message":null}', null])(
    'refuses malformed transcript without echoing syntax errors',
    (text) => {
      const result = parseCodexRpcTranscript({ ...fixture().options(), text });
      expect(result.status).toBe('unavailable');
      expect(result.errors.join()).not.toContain('SECRET_INVALID_JSON');
    }
  );
});
