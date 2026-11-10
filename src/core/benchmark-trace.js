// @ts-check
import { parseOpenCodeTrace } from './benchmark-opencode-trace.js';

/** @typedef {import('./benchmark-contracts.js').BenchmarkTrace} BenchmarkTrace */
/** @param {unknown} error */
const message = (error) => (error instanceof Error ? error.message : String(error));

/** @param {{type:string,thread_id?:unknown}[]} events */
function validateTaskTrace(events) {
  const starts = events
    .map((event, index) => ({ event, index }))
    .filter((row) => row.event.type === 'thread.started');
  const turnsStarted = events
    .map((event, index) => ({ event, index }))
    .filter((row) => row.event.type === 'turn.started');
  if (
    starts.length !== 1 ||
    typeof starts[0].event.thread_id !== 'string' ||
    !starts[0].event.thread_id.trim()
  )
    throw new Error('No unique observed thread start');
  if (events.some((event) => event.type === 'error' || event.type === 'turn.failed'))
    throw new Error('Trace contains a failed turn');
  if (events.filter((event) => event.type === 'turn.completed').length !== 1)
    throw new Error('Exactly one completed task turn is required');
  if (
    turnsStarted.length !== 1 ||
    starts[0].index >= turnsStarted[0].index ||
    turnsStarted[0].index >= events.findIndex((event) => event.type === 'turn.completed')
  )
    throw new Error('Task trace event ordering is invalid');
}

/** Parse observed events, not command-name substrings or final prose.
 * @param {string} text @param {import('./benchmark-contracts.js').BenchmarkRunner['trace_format']} format @returns {BenchmarkTrace} */
export function parseBenchmarkTrace(text, format) {
  /** @type {BenchmarkTrace} */
  const result = {
    status: format === 'none' ? 'not_requested' : 'unavailable',
    completed_turns: 0,
    input_tokens: null,
    output_tokens: null,
    candidate_claim: null,
    errors: [],
  };
  if (format === 'none') return result;
  try {
    if (!['codex-jsonl', 'opencode-jsonl'].includes(format))
      throw new Error('Unsupported benchmark trace format');
    const events = text
      .split(/\r?\n/)
      .filter((line) => line.trim())
      .map((line) => JSON.parse(line));
    if (
      events.some(
        (event) =>
          !event ||
          typeof event !== 'object' ||
          Array.isArray(event) ||
          typeof event.type !== 'string'
      )
    )
      throw new Error('Malformed JSONL event');
    if (format === 'opencode-jsonl') {
      parseOpenCodeTrace(events, result);
      result.status = 'observed';
      return result;
    }
    validateTaskTrace(events);
    const turns = events.filter((event) => event.type === 'turn.completed');
    result.completed_turns = turns.length;
    for (const field of ['input_tokens', 'output_tokens']) {
      const count = turns[0].usage?.[field];
      if (count !== undefined && (!Number.isSafeInteger(count) || count < 0))
        throw new Error('Invalid trace token count');
    }
    result.input_tokens = turns[0].usage?.input_tokens ?? null;
    result.output_tokens = turns[0].usage?.output_tokens ?? null;
    const replies = events.filter(
      (event) => event.type === 'item.completed' && event.item?.type === 'agent_message'
    );
    const final = replies.at(-1)?.item?.text;
    if (typeof final === 'string') {
      try {
        const payload = JSON.parse(final);
        if (payload?.status === 'candidate_complete') result.candidate_claim = true;
        else if (payload?.status === 'needs_clarification') result.candidate_claim = false;
      } catch {
        /* Ordinary prose is not a machine-observed completion claim. */
      }
    }
    result.status = 'observed';
  } catch (error) {
    result.errors.push(message(error));
  }
  return result;
}
