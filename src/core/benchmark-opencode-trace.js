// @ts-check
/** @typedef {import('./benchmark-contracts.js').BenchmarkTrace} BenchmarkTrace */
/** @typedef {import('./benchmark-contracts.js').OpenCodeTrace} OpenCodeTrace */

/** @param {unknown} value @returns {Record<string, unknown>} */
function object(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Malformed OpenCode event object');
  return /** @type {Record<string, unknown>} */ (value);
}

/** @param {unknown} value @returns {string} */
function identity(value) {
  if (typeof value !== 'string' || !value.trim())
    throw new Error('Missing OpenCode session/message/part identity');
  return value;
}

/** Native fields are not normalized to Codex token semantics.
 * @param {unknown[]} values @param {boolean} [money] @returns {number|null} */
function sum(values, money = false) {
  for (const value of values)
    if (
      value !== undefined &&
      (typeof value !== 'number' ||
        !Number.isFinite(value) ||
        value < 0 ||
        (!money && !Number.isSafeInteger(value)))
    )
      throw new Error('Invalid OpenCode usage counter');
  if (!values.length || values.some((value) => value === undefined)) return null;
  const total = /** @type {number[]} */ (values).reduce((count, value) => count + value, 0);
  if (!Number.isFinite(total) || (!money && !Number.isSafeInteger(total)))
    throw new Error('OpenCode usage counter overflow');
  return total;
}

/** @param {Record<string,unknown>[]} finishes @param {boolean} complete */
export function summarizeOpenCodeUsage(finishes, complete) {
  const tokens = finishes.map((part) => (part.tokens === undefined ? {} : object(part.tokens)));
  const cache = tokens.map((row) => (row.cache === undefined ? {} : object(row.cache)));
  const counters = {
    input: sum(tokens.map((row) => row.input)),
    output: sum(tokens.map((row) => row.output)),
    reasoning: sum(tokens.map((row) => row.reasoning)),
    cache_read: sum(cache.map((row) => row.read)),
    cache_write: sum(cache.map((row) => row.write)),
  };
  const reported_cost_usd = sum(
    finishes.map((part) => part.cost),
    true
  );
  /** @type {OpenCodeTrace['usage_status']} */
  const usage_status = !finishes.length
    ? 'unavailable'
    : complete && Object.values(counters).every((value) => value !== null)
      ? 'complete'
      : 'partial';
  return { counters, reported_cost_usd, usage_status };
}

export const OPEN_CODE_MISSING_TERMINAL =
  'OpenCode terminal stop/text is missing; trace is incomplete';

const PART_TYPES = /** @type {Record<string,string>} */ ({
  step_start: 'step-start',
  step_finish: 'step-finish',
  text: 'text',
  reasoning: 'reasoning',
  tool_use: 'tool',
});

/** Validate the native envelope separately from the step lifecycle.
 * @param {Record<string,unknown>} event @param {OpenCodeTrace} native */
function eventPart(event, native) {
  if (event.type === 'error') throw new Error('OpenCode trace contains an error event');
  const expected = PART_TYPES[String(event.type)];
  if (!expected || native.terminal === 'stop')
    throw new Error('Unknown or trailing OpenCode event');
  const part = object(event.part);
  const session = identity(event.sessionID);
  if (part.type !== expected || identity(part.sessionID) !== session)
    throw new Error('OpenCode envelope/part mismatch');
  if (native.session_id !== null && native.session_id !== session)
    throw new Error('Mixed OpenCode sessions');
  native.session_id = session;
  return part;
}

/** @param {string} text @returns {boolean|null} */
function candidateClaim(text) {
  try {
    const payload = JSON.parse(text);
    if (payload?.status === 'candidate_complete') return true;
    if (payload?.status === 'needs_clarification') return false;
  } catch {
    /* Prose, including PASS, is not a structured candidate claim. */
  }
  return null;
}

/** Parse the native CLI stream without inventing a missing terminal event.
 * @param {unknown[]} events @param {BenchmarkTrace} result */
export function parseOpenCodeTrace(events, result) {
  /** @type {OpenCodeTrace} */
  const native = {
    session_id: null,
    started_steps: 0,
    finished_steps: 0,
    terminal: 'missing',
    usage_status: 'unavailable',
    counters: { input: null, output: null, reasoning: null, cache_read: null, cache_write: null },
    reported_cost_usd: null,
    invoice_cost_usd: null,
    counter_semantics: 'opencode-native-step-finish-not-cross-host-normalized',
  };
  result.opencode = native;
  const messages = new Set();
  const parts = new Set();
  /** @type {Record<string,unknown>[]} */
  const finishes = [];
  let active = '';
  let finalText = '';
  let stepText = '';
  for (const value of events) {
    const event = object(value);
    const part = eventPart(event, native);
    const message = identity(part.messageID);
    const partId = identity(part.partID ?? part.id);
    if (parts.has(partId)) throw new Error('Duplicate OpenCode part');
    parts.add(partId);
    if (event.type === 'step_start') {
      if (active || messages.has(message)) throw new Error('Invalid OpenCode step ordering');
      messages.add(message);
      active = message;
      stepText = '';
      native.started_steps++;
      continue;
    }
    if (!active || message !== active) throw new Error('OpenCode event has no matching step');
    if (event.type === 'text' || event.type === 'reasoning') {
      if (typeof part.text !== 'string') throw new Error('Malformed OpenCode text part');
      if (event.type === 'text') stepText += part.text;
    } else if (event.type === 'tool_use') {
      const state = object(part.state);
      if (!['completed', 'error'].includes(String(state.status)))
        throw new Error('OpenCode tool has no completed result');
    } else if (event.type === 'step_finish') {
      finishes.push(part);
      native.finished_steps++;
      active = '';
      if (part.reason === 'stop') {
        native.terminal = 'stop';
        finalText = stepText;
      } else if (part.reason !== 'tool-calls') {
        throw new Error('OpenCode step did not finish normally');
      }
    }
  }
  const complete = native.terminal === 'stop' && !active && Boolean(finalText.trim());
  Object.assign(native, summarizeOpenCodeUsage(finishes, complete));
  if (!complete) throw new Error(OPEN_CODE_MISSING_TERMINAL);
  result.completed_turns = 1;
  result.candidate_claim = candidateClaim(finalText);
}
