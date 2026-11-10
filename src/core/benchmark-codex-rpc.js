// @ts-check
import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { Ajv } from 'ajv';
import { benchmarkHash } from './benchmark-corpus.js';

/** @typedef {Record<string, any>} Native */
/** @typedef {{direction:string,message:Native,index:number}} Row */
/** @typedef {{request:Row,response:Row}} Exchange */
/** @typedef {import('./benchmark-contracts.js').CodexRpcEvidence} Evidence */
/** @typedef {import('./benchmark-contracts.js').CodexRpcCounters} Counters */
const validate = new Ajv({ allErrors: true, strict: true }).compile(
  JSON.parse(
    readFileSync(new URL('../../config/benchmark-desktop.schema.json', import.meta.url), 'utf8')
  )
);
const validateRateLimits = new Ajv({
  strict: true,
  formats: {
    int32: {
      type: 'number',
      validate: (/** @type {number} */ value) =>
        Number.isInteger(value) && value >= -2147483648 && value <= 2147483647,
    },
    int64: { type: 'number', validate: Number.isSafeInteger },
  },
}).compile(
  JSON.parse(
    readFileSync(
      new URL('../../config/benchmark-desktop-rate-limits.schema.json', import.meta.url),
      'utf8'
    )
  )
);
const COUNTERS = /** @type {const} */ ([
  'totalTokens',
  'inputTokens',
  'cachedInputTokens',
  'cacheWriteInputTokens',
  'outputTokens',
  'reasoningOutputTokens',
]);
const TOOLS = new Set(['commandExecution', 'fileChange', 'mcpToolCall']);
const ITEMS = new Set(['userMessage', 'reasoning', 'agentMessage', ...TOOLS]);
const ITEM_EVENTS = new Set([
  'item/started',
  'item/completed',
  'item/agentMessage/delta',
  'item/commandExecution/outputDelta',
  'item/reasoning/summaryPartAdded',
  'item/reasoning/summaryTextDelta',
]);
const DIAGNOSTICS = new Set([
  'configWarning',
  'remoteControl/status/changed',
  'warning',
  'mcpServer/startupStatus/updated',
]);

/** @param {unknown} value @returns {Native} */
function object(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Malformed Desktop protocol object');
  return /** @type {Native} */ (value);
}
/** @param {unknown} value @returns {string} */
function identity(value) {
  if (typeof value !== 'string' || !value.trim())
    throw new Error('Missing Desktop protocol identity');
  return value;
}
/** @param {unknown} value @returns {number|string} */
function rpcId(value) {
  if (
    (typeof value !== 'number' || !Number.isSafeInteger(value)) &&
    (typeof value !== 'string' || !value.trim())
  )
    throw new Error('Invalid Desktop RPC identity');
  return /** @type {number|string} */ (value);
}
/** @param {string} text @returns {Row[]} */
function decode(text) {
  let values;
  try {
    values = text
      .split(/\r?\n/)
      .filter((line) => line.trim())
      .map((line) => JSON.parse(line));
  } catch {
    throw new Error('Malformed Desktop transcript JSONL');
  }
  return values.map((value, index) => {
    const row = object(value),
      message = object(row.message);
    if (!['send', 'receive'].includes(row.direction))
      throw new Error('Invalid Desktop transcript direction');
    if (message.jsonrpc !== undefined && message.jsonrpc !== '2.0')
      throw new Error('Unsupported Desktop JSON-RPC version');
    return { direction: row.direction, message, index };
  });
}

/** Only the supported fresh-thread exchange is accepted.
 * @param {Row[]} rows */
function exchanges(rows) {
  const expected = ['initialize', 'initialized', 'thread/start', 'turn/start'];
  /** @type {Map<number|string, Row>} */
  const pending = new Map();
  /** @type {Map<string, Exchange>} */
  const calls = new Map();
  const ids = new Set();
  /** @type {Row[]} */
  const notifications = [];
  let sent = 0;
  for (const row of rows) {
    const msg = row.message;
    if (row.direction === 'send') {
      if (
        msg.method !== expected[sent++] ||
        Object.hasOwn(msg, 'result') ||
        Object.hasOwn(msg, 'error')
      )
        throw new Error('Unsupported or repeated Desktop client action');
      if (msg.method === 'initialized') {
        if (Object.hasOwn(msg, 'id') || !calls.has('initialize'))
          throw new Error('Invalid Desktop initialization acknowledgment');
        continue;
      }
      if (
        (msg.method === 'thread/start' && !calls.has('initialize')) ||
        (msg.method === 'turn/start' && !calls.has('thread/start'))
      )
        throw new Error('Desktop client action precedes its prerequisite response');
      const id = rpcId(msg.id);
      if (ids.has(id)) throw new Error('Duplicate Desktop client request identity');
      ids.add(id);
      pending.set(id, row);
    } else if (Object.hasOwn(msg, 'method')) {
      if (
        typeof msg.method !== 'string' ||
        Object.hasOwn(msg, 'id') ||
        Object.hasOwn(msg, 'result') ||
        Object.hasOwn(msg, 'error')
      )
        throw new Error('Unsupported Desktop server request or envelope');
      notifications.push(row);
    } else {
      const id = rpcId(msg.id),
        request = pending.get(id);
      if (!request || !Object.hasOwn(msg, 'result') || Object.hasOwn(msg, 'error'))
        throw new Error('Unmatched, duplicate or failed Desktop RPC response');
      object(msg.result);
      pending.delete(id);
      calls.set(request.message.method, { request, response: row });
    }
  }
  if (sent !== expected.length || pending.size || calls.size !== 3)
    throw new Error('Incomplete Desktop RPC exchange');
  return { calls, notifications };
}

/** @param {Map<string,Exchange>} calls @param {string} model @param {string} provider */
function session(calls, model, provider) {
  const initialization = /** @type {Exchange} */ (calls.get('initialize'));
  identity(initialization.response.message.result.userAgent);
  const thread = /** @type {Exchange} */ (calls.get('thread/start'));
  const turn = /** @type {Exchange} */ (calls.get('turn/start'));
  const selected = object(thread.response.message.result);
  const metadata = object(selected.thread);
  const threadId = identity(metadata.id);
  if (
    !Array.isArray(metadata.turns) ||
    metadata.turns.length ||
    [thread.request.message.params, selected, metadata].some(
      (value) => object(value).model !== model || value.modelProvider !== provider
    )
  )
    throw new Error('Desktop fresh-thread model/provider metadata does not match');
  const request = object(turn.request.message.params);
  if (
    request.threadId !== threadId ||
    request.model !== model ||
    (request.modelProvider !== undefined && request.modelProvider !== provider) ||
    !Array.isArray(request.input) ||
    !request.input.length ||
    request.toolOutput !== undefined
  )
    throw new Error('Desktop turn request does not match the selected task');
  for (const value of request.input) {
    const part = object(value);
    if (part.type !== 'text' || typeof part.text !== 'string' || !part.text.trim())
      throw new Error('Unsupported Desktop task input');
  }
  const started = object(turn.response.message.result.turn);
  if (started.status !== 'inProgress' || started.error != null)
    throw new Error('Desktop turn start was not accepted normally');
  return {
    threadId,
    turnId: identity(started.id),
    model,
    provider,
    input: request.input,
    threadResponse: thread.response.index,
    turnRequest: turn.request.index,
  };
}
/** @typedef {ReturnType<typeof session>} Session */

/** @param {unknown} value @returns {Counters} */
function counters(value) {
  const source = object(value);
  const result = /** @type {Counters} */ ({
    totalTokens: null,
    inputTokens: null,
    cachedInputTokens: null,
    cacheWriteInputTokens: null,
    outputTokens: null,
    reasoningOutputTokens: null,
  });
  for (const key of COUNTERS) {
    const count = source[key];
    if (
      count !== undefined &&
      (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0)
    )
      throw new Error('Invalid Desktop native usage counter');
    result[key] = count ?? null;
  }
  const { inputTokens: input, outputTokens: output, totalTokens: total } = result;
  if (
    input !== null &&
    output !== null &&
    (!Number.isSafeInteger(input + output) || (total !== null && input + output !== total))
  )
    throw new Error('Contradictory Desktop native usage total');
  for (const [child, parent] of [
    ['cachedInputTokens', 'inputTokens'],
    ['cacheWriteInputTokens', 'inputTokens'],
    ['reasoningOutputTokens', 'outputTokens'],
  ]) {
    const a = result[/** @type {keyof Counters} */ (child)];
    const b = result[/** @type {keyof Counters} */ (parent)];
    if (a !== null && b !== null && a > b)
      throw new Error('Contradictory Desktop native usage subtotal');
  }
  return result;
}
/** @param {Native[]} values @returns {Evidence['usage']} */
function usage(values) {
  /** @type {Evidence['usage']} */
  let result = null;
  for (const value of values) {
    const total = counters(value.total),
      last = counters(value.last);
    for (const key of COUNTERS) {
      const before = result?.total[key],
        current = total[key],
        recent = last[key];
      if (
        (before != null && (current === null || current < before)) ||
        (current !== null && recent !== null && recent > current)
      )
        throw new Error('Reset or contradictory Desktop cumulative usage');
    }
    result = {
      status: [...Object.values(total), ...Object.values(last)].every((count) => count !== null)
        ? 'complete'
        : 'partial',
      total,
      last,
      updates: values.length,
      invoice_cost_usd: null,
      counter_semantics: 'codex-app-server-native-not-cross-host-normalized',
    };
  }
  return result;
}

/** @typedef {{type:string,completed:boolean,text:string|null,deltas:string,hasDeltas:boolean,
 * status:string|null,start:Native,snapshot:boolean,summaries:string[]}} Item */
/** @param {Native} params @param {Map<string,Item>} items @param {string} type */
function activeItem(params, items, type) {
  const item = items.get(identity(params.itemId));
  if (!item || item.completed || item.type !== type)
    throw new Error('Desktop stream has no matching active item');
  return item;
}
/** @param {string} method @param {Native} params @param {Map<string,Item>} items */
function streamEvent(method, params, items) {
  if (method === 'item/agentMessage/delta' || method === 'item/commandExecution/outputDelta') {
    const type = method === 'item/agentMessage/delta' ? 'agentMessage' : 'commandExecution';
    const item = activeItem(params, items, type);
    if (typeof params.delta !== 'string' || item.snapshot)
      throw new Error('Invalid Desktop stream delta');
    item.deltas += params.delta;
    item.hasDeltas = true;
    return;
  }
  const item = activeItem(params, items, 'reasoning');
  const index = params.summaryIndex;
  if (!Number.isSafeInteger(index) || index < 0)
    throw new Error('Invalid Desktop reasoning summary index');
  if (method === 'item/reasoning/summaryPartAdded') {
    if (index !== item.summaries.length)
      throw new Error('Duplicate or skipped Desktop reasoning summary part');
    item.summaries.push('');
  } else {
    if (index >= item.summaries.length || typeof params.delta !== 'string')
      throw new Error('Desktop reasoning delta has no summary part');
    item.summaries[index] += params.delta;
  }
}
/** @param {Item} item @param {Native} value */
function agentSnapshot(item, value) {
  // Native streaming can reannounce an agent item with its exact accumulated text.
  if (
    item.type !== 'agentMessage' ||
    value.type !== item.type ||
    item.completed ||
    item.snapshot ||
    item.start.text !== '' ||
    !item.hasDeltas ||
    !item.deltas ||
    value.text !== item.deltas ||
    !isDeepStrictEqual({ ...value, text: '' }, item.start)
  )
    throw new Error('Duplicate Desktop item start');
  item.snapshot = true;
}
/** @param {Row} row @param {Map<string,Item>} items @param {unknown[]} input */
function itemEvent(row, items, input) {
  const params = object(row.message.params),
    method = row.message.method;
  if (method !== 'item/started' && method !== 'item/completed') {
    streamEvent(method, params, items);
    return;
  }
  const value = object(params.item),
    id = identity(value.id);
  if (!ITEMS.has(value.type)) throw new Error('Unsupported Desktop item type');
  if (method === 'item/started') {
    const prior = items.get(id);
    if (prior) {
      agentSnapshot(prior, value);
      return;
    }
    items.set(id, {
      type: value.type,
      completed: false,
      text: null,
      deltas: '',
      hasDeltas: false,
      status: null,
      start: value,
      snapshot: false,
      summaries: [],
    });
    return;
  }
  const item = items.get(id);
  if (!item || item.completed || item.type !== value.type)
    throw new Error('Unmatched or duplicate Desktop item completion');
  if (TOOLS.has(value.type) && !['completed', 'failed', 'declined'].includes(value.status))
    throw new Error('Desktop tool item has no terminal state');
  if (TOOLS.has(value.type)) item.status = value.status;
  if (value.type === 'userMessage' && !isDeepStrictEqual(value.content, input))
    throw new Error('Desktop user message contradicts the requested input');
  if (value.type === 'agentMessage') {
    if (typeof value.text !== 'string' || (item.hasDeltas && item.deltas !== value.text))
      throw new Error('Desktop completed text contradicts its deltas');
    item.text = value.text;
  }
  if (value.type === 'commandExecution' && item.hasDeltas && value.aggregatedOutput !== item.deltas)
    throw new Error('Desktop completed output contradicts its deltas');
  if (
    value.type === 'reasoning' &&
    item.summaries.length &&
    !isDeepStrictEqual(value.summary, item.summaries)
  )
    throw new Error('Desktop completed reasoning contradicts its summary deltas');
  item.completed = true;
}
/** @param {Native} terminal @param {Map<string,Item>} items @param {string} lastAgentId */
function terminalItems(terminal, items, lastAgentId) {
  if (
    !Array.isArray(terminal.items) ||
    !items.size ||
    [...items.values()].some((item) => !item.completed) ||
    [...items.values()].filter((item) => item.type === 'userMessage').length !== 1
  )
    throw new Error('Incomplete Desktop item lifecycle');
  const seen = new Set();
  let agentText = false;
  for (const value of terminal.items) {
    const part = object(value),
      id = identity(part.id),
      item = items.get(id);
    if (seen.has(id) || !item || part.type !== item.type)
      throw new Error('Desktop terminal summary has unmatched items');
    seen.add(id);
    if (TOOLS.has(part.type) && part.status !== item.status)
      throw new Error('Desktop terminal tool state contradicts item evidence');
    if (part.type === 'agentMessage') {
      if (part.text !== item.text)
        throw new Error('Desktop terminal text contradicts item evidence');
      agentText ||= id === lastAgentId && Boolean(item.text?.trim());
    }
  }
  if (!agentText) throw new Error('Desktop terminal agent message is missing');
}

/** @param {Row} row @param {Session} selected */
function eventParams(row, selected) {
  const params = object(row.message.params);
  if (
    (params.threadId !== undefined && params.threadId !== selected.threadId) ||
    (params.turnId !== undefined && params.turnId !== selected.turnId)
  )
    throw new Error('Mixed Desktop thread/turn notifications');
  return params;
}
/** @param {Row} row @param {Session} selected @param {Native} params */
function threadMetadata(row, selected, params) {
  if (row.message.method === 'thread/started') {
    const thread = object(params.thread);
    if (
      row.index < selected.threadResponse ||
      row.index > selected.turnRequest ||
      thread.id !== selected.threadId ||
      thread.model !== selected.model ||
      thread.modelProvider !== selected.provider
    )
      throw new Error('Invalid Desktop thread notification');
  } else if (row.message.method === 'thread/settings/updated') {
    const settings = object(params.threadSettings);
    if (
      params.threadId !== selected.threadId ||
      settings.model !== selected.model ||
      settings.modelProvider !== selected.provider
    )
      throw new Error('Desktop runtime model/provider changed');
  } else if (params.threadId !== selected.threadId) {
    throw new Error('Missing Desktop status thread identity');
  }
}
/** @typedef {{threadStarted:boolean,turnStarted:boolean,completed:boolean,lastAgentId:string}} TurnState */
/** @param {Row} row @param {Native} params @param {Session} selected
 * @param {TurnState} state @param {Map<string,Item>} items */
function turnEvent(row, params, selected, state, items) {
  const turn = object(params.turn);
  if (
    !state.threadStarted ||
    params.threadId !== selected.threadId ||
    turn.id !== selected.turnId ||
    row.index <= selected.turnRequest ||
    state.completed ||
    turn.error != null
  )
    throw new Error('Invalid Desktop turn lifecycle');
  if (row.message.method === 'turn/started') {
    if (state.turnStarted || turn.status !== 'inProgress')
      throw new Error('Invalid Desktop turn start');
    state.turnStarted = true;
  } else {
    if (!state.turnStarted || turn.status !== 'completed')
      throw new Error('Desktop turn did not complete normally');
    terminalItems(turn, items, state.lastAgentId);
    state.completed = true;
  }
}

/** @param {Native} params */
function retryEvent(params) {
  const error = object(params.error);
  const info = object(error.codexErrorInfo);
  if (
    params.willRetry !== true ||
    typeof error.message !== 'string' ||
    Object.keys(info).length !== 1 ||
    !Object.hasOwn(info, 'responseStreamDisconnected')
  )
    throw new Error('Unsupported or fatal Desktop runtime error');
  const details = object(info.responseStreamDisconnected);
  const code = details.httpStatusCode;
  if (code !== null && (!Number.isInteger(code) || code < 0 || code > 65535))
    throw new Error('Invalid Desktop disconnect status');
}

/** @param {Row} row @param {Native} params @param {Session} selected
 * @param {TurnState} state @param {Map<string,Item>} items */
function activeTurnEvent(row, params, selected, state, items) {
  if (
    !state.turnStarted ||
    state.completed ||
    params.threadId !== selected.threadId ||
    params.turnId !== selected.turnId
  )
    throw new Error('Desktop item is outside its active turn');
  if (row.message.method === 'error') {
    retryEvent(params);
    return 1;
  }
  itemEvent(row, items, selected.input);
  if (row.message.method === 'item/completed' && params.item.type === 'agentMessage')
    state.lastAgentId = params.item.id;
  return 0;
}

/** @param {Row[]} rows @param {Session} selected */
function lifecycle(rows, selected) {
  const { threadId, turnId } = selected;
  const state = { threadStarted: false, turnStarted: false, completed: false, lastAgentId: '' };
  let warnings = 0,
    mcpFailures = 0,
    retries = 0;
  /** @type {Map<string,Item>} */
  const items = new Map();
  /** @type {Native[]} */
  const updates = [];
  for (const row of rows) {
    const msg = row.message,
      method = msg.method;
    if (['configWarning', 'remoteControl/status/changed'].includes(method)) {
      if (method === 'configWarning') warnings++;
      continue;
    }
    const params = eventParams(row, selected);
    if (method === 'account/rateLimits/updated') {
      // Account snapshots never establish task completion, token usage or billing.
      if (!validateRateLimits(params)) throw new Error('Malformed Desktop rate-limit update');
    } else if (DIAGNOSTICS.has(method)) {
      if (method === 'warning') warnings++;
      if (method === 'mcpServer/startupStatus/updated' && params.status === 'failed') mcpFailures++;
    } else if (
      ['thread/started', 'thread/settings/updated', 'thread/status/changed'].includes(method)
    ) {
      threadMetadata(row, selected, params);
      if (method === 'thread/started') {
        if (state.threadStarted) throw new Error('Duplicate Desktop thread start');
        state.threadStarted = true;
      }
    } else if (method === 'turn/started' || method === 'turn/completed') {
      turnEvent(row, params, selected, state, items);
    } else if (method === 'thread/tokenUsage/updated') {
      if (!state.turnStarted || params.threadId !== threadId || params.turnId !== turnId)
        throw new Error('Unbound Desktop usage update');
      updates.push(object(params.tokenUsage));
    } else if (ITEM_EVENTS.has(method) || method === 'error') {
      retries += activeTurnEvent(row, params, selected, state, items);
    } else {
      throw new Error('Unsupported Desktop notification');
    }
  }
  return {
    completed: state.completed,
    diagnostics: {
      runtime_retry_notifications: retries,
      transport_disconnects: retries,
      mcp_startup_failures: mcpFailures,
      completed_commands: [...items.values()].filter(
        (item) => item.type === 'commandExecution' && item.completed
      ).length,
    },
    items_observed: items.size,
    tools_observed: [...items.values()].filter((item) => TOOLS.has(item.type)).length,
    warnings_observed: warnings,
    mcp_startup_failures: mcpFailures,
    usage: usage(updates),
  };
}

/** Detached local evidence, never a task grade or protected attestation.
 * @param {{text:string,model:string,provider:string}} options @returns {Evidence} */
export function parseCodexRpcTranscript(options) {
  /** @type {Evidence} */
  const result = {
    schema_version: 1,
    status: 'unavailable',
    transcript_sha256: null,
    thread_id: null,
    turn_id: null,
    model: null,
    provider: null,
    native_completion: false,
    items_observed: 0,
    tools_observed: 0,
    warnings_observed: 0,
    mcp_startup_failures: 0,
    usage: null,
    task_verdict: 'not_assessed',
    protected_execution: 'not_attested',
    provider_model_authenticated: false,
    authenticated: false,
    campaign_attached: false,
    errors: [],
  };
  try {
    if (typeof options.text !== 'string') throw new Error('Desktop transcript must be a string');
    result.transcript_sha256 = benchmarkHash(options.text);
    const model = identity(options.model),
      provider = identity(options.provider);
    const { calls, notifications } = exchanges(decode(options.text));
    const selected = session(calls, model, provider);
    const { completed, diagnostics, ...observed } = lifecycle(notifications, selected);
    if (!completed || diagnostics.runtime_retry_notifications) result.diagnostics = diagnostics;
    if (!completed) throw new Error('Desktop terminal completion is missing');
    Object.assign(result, observed, {
      status: 'observed',
      thread_id: selected.threadId,
      turn_id: selected.turnId,
      model,
      provider,
      native_completion: true,
    });
  } catch (error) {
    result.errors.push(
      error instanceof Error ? error.message : 'Desktop transcript parsing failed'
    );
  }
  if (!validate(result)) throw new Error('Invalid Desktop transcript evidence contract');
  return result;
}
