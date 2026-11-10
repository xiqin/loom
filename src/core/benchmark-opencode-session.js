// @ts-check
import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { Ajv } from 'ajv';
import { benchmarkHash } from './benchmark-corpus.js';
import { parseBenchmarkTrace } from './benchmark-trace.js';
import { OPEN_CODE_MISSING_TERMINAL, summarizeOpenCodeUsage } from './benchmark-opencode-trace.js';

/** @typedef {Record<string, unknown>} NativeObject */
/** @typedef {import('./benchmark-contracts.js').OpenCodeSessionEvidence} SessionEvidence */
/** @typedef {{model:string,agent:string,start:number,end:number}} SessionBounds */
const ajv = new Ajv({ allErrors: true, strict: true, allowUnionTypes: true });
const validate = ajv.compile(
  JSON.parse(
    readFileSync(new URL('../../config/benchmark-session.schema.json', import.meta.url), 'utf8')
  )
);

/** @param {unknown} value @returns {NativeObject} */
function object(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Malformed native session object');
  return /** @type {NativeObject} */ (value);
}
/** @param {unknown} value @returns {NativeObject[]} */
function objects(value) {
  if (!Array.isArray(value)) throw new Error('Malformed native session collection');
  return value.map(object);
}
/** @param {unknown} value @returns {string} */
function id(value) {
  if (typeof value !== 'string' || !value.trim())
    throw new Error('Missing native session identity');
  return value;
}
/** @param {unknown} value @returns {number} */
function stamp(value) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)
    throw new Error('Invalid native session timestamp');
  return value;
}
/** @param {unknown} text @param {string} label @returns {unknown} */
function json(text, label) {
  if (typeof text !== 'string') throw new Error(`Invalid ${label} input`);
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`Malformed ${label} JSON`);
  }
}
/** @param {unknown} value @param {string} expected */
function model(value, expected) {
  const selected = object(value);
  if (`${id(selected.providerID)}/${id(selected.id)}` !== expected)
    throw new Error('Native session model does not match the explicit pin');
}
/** @param {string} text */
function wallTime(text) {
  const value = Date.parse(text);
  if (!Number.isSafeInteger(value) || new Date(value).toISOString() !== text)
    throw new Error('Invalid original process time window');
  return value;
}

/** @param {NativeObject} exported @param {SessionBounds} bounds */
function sessionInfo(exported, bounds) {
  const info = object(exported.info);
  id(info.id);
  model(info.model, bounds.model);
  if (info.agent !== bounds.agent || info.outcome !== 'succeeded')
    throw new Error('Native session agent/outcome does not match');
  const time = object(info.time);
  if (
    stamp(time.created) < bounds.start ||
    stamp(time.idle) > bounds.end ||
    stamp(time.updated) > stamp(time.idle)
  )
    throw new Error('Native session is outside the original process window');
  return info;
}

/** @param {NativeObject} message @param {NativeObject} info
 * @param {SessionBounds} bounds @param {number} previous @param {boolean} terminal */
function assistantCompletion(message, info, bounds, previous, terminal) {
  const time = object(message.time);
  const created = stamp(time.created),
    completed = stamp(time.completed);
  if (message.agent !== bounds.agent || created < previous)
    throw new Error('Unexpected assistant identity/order');
  model(message.model, bounds.model);
  if (!isDeepStrictEqual(message.model, info.model))
    throw new Error('Exported model metadata changed within the task');
  if (completed < created || completed > bounds.end || message.error !== undefined)
    throw new Error('Incomplete/failed exported assistant message');
  if (message.finish !== (terminal ? 'stop' : 'tool-calls'))
    throw new Error('Exported assistant did not terminate normally');
  const content = objects(message.content);
  for (const part of content) {
    if (!['text', 'reasoning', 'tool'].includes(String(part.type)))
      throw new Error('Unsupported exported content type');
    if ((part.type === 'text' || part.type === 'reasoning') && typeof part.text !== 'string')
      throw new Error('Malformed exported text item');
    if (part.type === 'tool' && !['completed', 'error'].includes(String(object(part.state).status)))
      throw new Error('Incomplete exported tool state');
  }
  if (
    terminal &&
    !content.some(
      (part) => part.type === 'text' && typeof part.text === 'string' && part.text.trim()
    )
  )
    throw new Error('Exported terminal message has no text item');
  return completed;
}

/** Validate one projected task without interpreting its redacted content.
 * @param {NativeObject} exported @param {SessionBounds} bounds */
function sessionMessages(exported, bounds) {
  const info = sessionInfo(exported, bounds);
  const time = object(info.time);
  const messages = objects(exported.messages);
  const identities = messages.map((message) => id(message.id));
  if (new Set(identities).size !== identities.length)
    throw new Error('Duplicate exported message identity');
  const user = messages.filter((message) => message.type === 'user');
  const assistants = messages.filter((message) => message.type === 'assistant');
  const idle = messages.filter((message) => message.type === 'idle');
  if (
    user.length !== 1 ||
    !assistants.length ||
    idle.length !== 1 ||
    messages.at(-1) !== idle[0] ||
    idle[0].outcome !== 'succeeded'
  )
    throw new Error('Export must contain exactly one completed user task');
  let previous = stamp(time.created);
  let userSeen = false;
  let priorCompletion = bounds.start;
  for (const message of messages) {
    if (message.sessionID !== undefined && message.sessionID !== info.id)
      throw new Error('Mixed exported message sessions');
    const created = stamp(object(message.time).created);
    if (created < previous || created < bounds.start || created > bounds.end)
      throw new Error('Exported message ordering/time is invalid');
    previous = created;
    if (message.type === 'agent-switched') {
      if (userSeen || message.agent !== bounds.agent)
        throw new Error('Unexpected agent switch in the exported task');
    } else if (message.type === 'user') {
      if (userSeen) throw new Error('Unexpected continued user task');
      userSeen = true;
    } else if (message.type === 'assistant') {
      if (!userSeen) throw new Error('Assistant preceded the user task');
      priorCompletion = assistantCompletion(
        message,
        info,
        bounds,
        priorCompletion,
        message === assistants.at(-1)
      );
    } else if (message.type !== 'idle') {
      throw new Error('Unsupported exported message type');
    }
  }
  if (
    stamp(object(idle[0].time).created) !== stamp(time.idle) ||
    previous < priorCompletion ||
    stamp(time.updated) < priorCompletion
  )
    throw new Error('Exported idle/completion metadata contradicts the task');
  return { info, assistants };
}

/** @param {NativeObject[]} events @param {NativeObject[]} assistants
 * @param {number} start @param {number} end */
function bindStream(events, assistants, start, end) {
  const starts = events.filter((event) => event.type === 'step_start');
  if (
    !isDeepStrictEqual(
      starts.map((event) => object(event.part).messageID),
      assistants.map((message) => message.id)
    )
  )
    throw new Error('Exported assistant identities do not match the original stream');
  for (const message of assistants) {
    const exportedTools = objects(message.content)
      .filter((part) => part.type === 'tool')
      .map((part) => id(part.id));
    const observedTools = events
      .filter((event) => event.type === 'tool_use' && object(event.part).messageID === message.id)
      .map((event) => object(event.part).id);
    // Parallel tool completion order need not match the projected declaration order.
    if (
      new Set(exportedTools).size !== exportedTools.length ||
      new Set(observedTools).size !== observedTools.length ||
      !isDeepStrictEqual([...exportedTools].sort(), [...observedTools].sort())
    )
      throw new Error('Exported tool identities do not match the original stream');
  }
  const byId = new Map(assistants.map((message) => [message.id, message]));
  let previous = start;
  for (const event of events) {
    const observed = stamp(event.timestamp);
    const part = object(event.part);
    const message = byId.get(part.messageID);
    if (
      !message ||
      observed < previous ||
      observed > end ||
      observed < stamp(object(message.time).created)
    )
      throw new Error('Original stream is outside the bound message/time window');
    previous = observed;
    if (event.type === 'step_finish') {
      if (
        part.reason !== message.finish ||
        !isDeepStrictEqual(part.tokens, message.tokens) ||
        part.cost !== message.cost ||
        observed < stamp(object(message.time).completed)
      )
        throw new Error('Observed step finish contradicts the exported native record');
    }
    if (event.type === 'tool_use') {
      const tool = objects(message.content).find(
        (item) => item.type === 'tool' && item.id === part.id
      );
      if (
        !tool ||
        tool.name !== part.tool ||
        object(tool.state).status !== object(part.state).status
      )
        throw new Error('Observed tool identity/state contradicts the export');
    }
  }
}

/** Native counters are observed client data, not an invoice.
 * @param {NativeObject} info @param {NativeObject[]} assistants */
function sessionUsage(info, assistants) {
  const usage = summarizeOpenCodeUsage(assistants, true);
  const aggregate = summarizeOpenCodeUsage([info], true);
  if (
    usage.usage_status !== 'complete' ||
    aggregate.usage_status !== 'complete' ||
    usage.reported_cost_usd === null ||
    aggregate.reported_cost_usd === null ||
    !isDeepStrictEqual(usage.counters, aggregate.counters) ||
    usage.reported_cost_usd !== aggregate.reported_cost_usd
  )
    throw new Error('Exported native session totals are missing or contradictory');
  return {
    counters: usage.counters,
    reported_cost_usd: usage.reported_cost_usd,
    invoice_cost_usd: /** @type {null} */ (null),
    counter_semantics: /** @type {const} */ (
      'opencode-native-session-export-not-cross-host-normalized'
    ),
  };
}

/** Corroborate metadata only; never reconstruct a missing CLI event or grade.
 * @param {{streamText:string,exportText:string,model:string,agent:string,
 * startedAt:string,finishedAt:string}} options @returns {SessionEvidence} */
export function reconcileOpenCodeSession(options) {
  /** @type {SessionEvidence} */
  const result = {
    schema_version: 1,
    status: 'unavailable',
    stream_sha256: null,
    export_sha256: null,
    session_id: null,
    model: null,
    completed_assistant_messages: 0,
    native_completion: false,
    stream_status: 'unavailable',
    transcript_content_verified: false,
    task_verdict: 'not_assessed',
    authenticated: false,
    campaign_attached: false,
    usage: null,
    errors: [],
  };
  try {
    if (typeof options.streamText !== 'string' || typeof options.exportText !== 'string')
      throw new Error('Native stream/export must be strings');
    result.stream_sha256 = benchmarkHash(options.streamText);
    result.export_sha256 = benchmarkHash(options.exportText);
    if (
      typeof options.model !== 'string' ||
      !/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(options.model)
    )
      throw new Error('Explicit provider/model is required');
    const agent = id(options.agent);
    const start = wallTime(options.startedAt),
      end = wallTime(options.finishedAt);
    if (end < start) throw new Error('Reversed original process window');
    const trace = parseBenchmarkTrace(options.streamText, 'opencode-jsonl');
    result.stream_status = trace.status;
    if (
      trace.status !== 'observed' &&
      !(trace.errors.length === 1 && trace.errors[0] === OPEN_CODE_MISSING_TERMINAL)
    )
      throw new Error('Original stream has unsupported or contradictory native evidence');
    const exported = object(json(options.exportText, 'session export'));
    const bound = sessionMessages(exported, { model: options.model, agent, start, end });
    if (bound.info.id !== trace.opencode?.session_id)
      throw new Error('Exported session identity does not match the original stream');
    const events = options.streamText
      .split(/\r?\n/)
      .filter((line) => line.trim())
      .map((line) => object(JSON.parse(line)));
    bindStream(events, bound.assistants, start, end);
    const usage = sessionUsage(bound.info, bound.assistants);
    Object.assign(result, {
      status: 'corroborated',
      session_id: bound.info.id,
      model: options.model,
      completed_assistant_messages: bound.assistants.length,
      native_completion: true,
      stream_status: trace.status,
      usage,
    });
  } catch (error) {
    result.errors.push(
      error instanceof Error ? error.message : 'Native session reconciliation failed'
    );
  }
  if (!validate(result)) throw new Error('Invalid native session evidence contract');
  return result;
}
