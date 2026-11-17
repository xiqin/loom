// @ts-check
/** @typedef {import('./benchmark-activity-contracts.js').OpenCodeActivityOptions} Options */
/** @typedef {import('./benchmark-activity-contracts.js').OpenCodeActivitySnapshot} Snapshot */
/** @typedef {import('./benchmark-activity-contracts.js').ActivityCloseReason} CloseReason */
/** @typedef {import('./benchmark-activity-contracts.js').ActivityExecutionStatus} ExecutionStatus */

const EVENTS = new Set([
  'session.execution.started',
  'session.execution.succeeded',
  'session.execution.failed',
  'session.execution.interrupted',
  'session.step.started',
  'session.step.streamed',
  'session.step.ended',
  'session.step.failed',
  'session.reasoning.started',
  'session.reasoning.delta',
  'session.reasoning.ended',
  'session.text.started',
  'session.text.delta',
  'session.text.ended',
  'session.tool.input.started',
  'session.tool.input.delta',
  'session.tool.input.ended',
  'session.tool.called',
  'session.tool.progress',
  'session.tool.success',
  'session.tool.failed',
  'session.retry.scheduled',
]);
const TERMINALS = /** @type {Map<string, ExecutionStatus>} */ (
  new Map([
    ['session.execution.succeeded', 'succeeded'],
    ['session.execution.failed', 'failed'],
    ['session.execution.interrupted', 'interrupted'],
  ])
);
const CLOSE_REASONS = new Set(['eof', 'aborted', 'error']);

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function object(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** @param {unknown} value @returns {value is number} */
function timestamp(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/** @param {Record<string,unknown>} value @param {string} key */
function identity(value, key) {
  return Object.hasOwn(value, key) && typeof value[key] === 'string' && value[key].length > 0;
}

/** Validate only metadata this observer consumes, never the body of a completion or error.
 * @param {string} type @param {Record<string,unknown>} data */
function validMetadata(type, data) {
  if (type.startsWith('session.execution.')) return true;
  if (!identity(data, 'assistantMessageID')) return false;
  if (type.startsWith('session.reasoning.') || type.startsWith('session.text.')) {
    if (!Object.hasOwn(data, 'ordinal') || !timestamp(data.ordinal)) return false;
  }
  if (type.startsWith('session.tool.') && !identity(data, 'id')) return false;
  if (type.endsWith('.delta') && (!Object.hasOwn(data, 'delta') || typeof data.delta !== 'string'))
    return false;
  return (
    type !== 'session.retry.scheduled' ||
    (Object.hasOwn(data, 'attempt') && timestamp(data.attempt) && data.attempt > 0)
  );
}

/** A passive counter for already-decoded v2.1.1 events. It performs no I/O. */
export class OpenCodeActivityObserver {
  #sessionId;
  #startedAt;
  #quietAfter;
  #cursor;
  /** @type {number|null} */
  #lastActivity = null;
  /** @type {number|null} */
  #lastHeartbeat = null;
  #heartbeats = 0;
  #ignored = 0;
  #unsupported = 0;
  #malformed = 0;
  #emptyDeltas = 0;
  /** @type {Map<string,number>} */
  #counts = new Map();
  /** @type {ExecutionStatus} */
  #execution = 'not_observed';
  /** @type {CloseReason|null} */
  #closeReason = null;

  /** @param {Options} options */
  constructor(options) {
    if (
      !object(options) ||
      typeof options.sessionId !== 'string' ||
      !options.sessionId.trim() ||
      !timestamp(options.startedAtMs) ||
      !timestamp(options.quietAfterMs) ||
      options.quietAfterMs === 0
    )
      throw new Error('Invalid activity observer configuration');
    this.#sessionId = options.sessionId;
    this.#startedAt = options.startedAtMs;
    this.#quietAfter = options.quietAfterMs;
    this.#cursor = options.startedAtMs;
  }

  /** @param {number} atMs */
  #checkTime(atMs) {
    if (!timestamp(atMs) || atMs < this.#cursor)
      throw new Error('Activity time must be a nondecreasing safe integer');
  }

  /** Event counts include repeated deliveries; they are not tokens or API requests.
   * @param {unknown} event @param {number} receivedAtMs @returns {boolean} */
  record(event, receivedAtMs) {
    this.#checkTime(receivedAtMs);
    this.#cursor = receivedAtMs;
    if (this.#closeReason !== null || this.#execution !== 'not_observed') {
      this.#ignored++;
      return false;
    }
    if (
      !object(event) ||
      !Object.hasOwn(event, 'data') ||
      !object(event.data) ||
      !identity(event.data, 'sessionID')
    ) {
      this.#malformed++;
      return false;
    }
    const data = event.data;
    if (data.sessionID !== this.#sessionId) {
      this.#ignored++;
      return false;
    }
    if (!identity(event, 'type') || !EVENTS.has(/** @type {string} */ (event.type))) {
      this.#unsupported++;
      return false;
    }
    const type = /** @type {string} */ (event.type);
    if (!validMetadata(type, data)) {
      this.#malformed++;
      return false;
    }
    this.#counts.set(type, (this.#counts.get(type) || 0) + 1);
    if (type.endsWith('.delta') && data.delta === '') {
      this.#emptyDeltas++;
      return true;
    }
    this.#lastActivity = receivedAtMs;
    this.#execution = TERMINALS.get(type) || 'not_observed';
    return true;
  }

  /** A transport heartbeat is deliberately separate from target-session activity.
   * @param {number} receivedAtMs */
  heartbeat(receivedAtMs) {
    this.#checkTime(receivedAtMs);
    this.#cursor = receivedAtMs;
    if (this.#closeReason !== null) return;
    this.#heartbeats++;
    this.#lastHeartbeat = receivedAtMs;
  }

  /** @param {number} receivedAtMs @param {CloseReason} reason */
  close(receivedAtMs, reason) {
    this.#checkTime(receivedAtMs);
    if (!CLOSE_REASONS.has(reason) || (this.#closeReason !== null && reason !== this.#closeReason))
      throw new Error('Invalid or conflicting activity stream closure');
    this.#cursor = receivedAtMs;
    this.#closeReason = reason;
  }

  /** Quiet means no supported activity was observed, never proof that a provider stopped.
   * @param {number} observedAtMs @returns {Snapshot} */
  snapshot(observedAtMs) {
    this.#checkTime(observedAtMs);
    this.#cursor = observedAtMs;
    const quietFor = observedAtMs - (this.#lastActivity ?? this.#startedAt);
    /** @type {Snapshot['activity_state']} */
    let state;
    if (this.#execution === 'succeeded') state = 'ended';
    else if (this.#execution === 'failed' || this.#execution === 'interrupted')
      state = this.#execution;
    else if (this.#closeReason !== null) state = 'unavailable';
    else if (quietFor >= this.#quietAfter) state = 'quiet';
    else state = this.#lastActivity === null ? 'waiting' : 'active';
    return {
      schema_version: 1,
      kind: 'opencode-activity-metadata',
      authority: 'local-supported-event-observation-not-attested',
      task_verdict: 'not_assessed',
      activity_state: state,
      execution_status: this.#execution,
      coverage: this.#unsupported || this.#malformed ? 'partial' : 'supported-subset',
      transport_state: this.#closeReason === null ? 'open' : 'closed',
      close_reason: this.#closeReason,
      started_at_ms: this.#startedAt,
      observed_at_ms: observedAtMs,
      quiet_after_ms: this.#quietAfter,
      last_activity_at_ms: this.#lastActivity,
      quiet_for_ms: quietFor,
      last_heartbeat_at_ms: this.#lastHeartbeat,
      heartbeat_count: this.#heartbeats,
      ignored_events: this.#ignored,
      unsupported_events: this.#unsupported,
      malformed_events: this.#malformed,
      empty_deltas: this.#emptyDeltas,
      event_counts: Object.fromEntries(this.#counts),
    };
  }
}
