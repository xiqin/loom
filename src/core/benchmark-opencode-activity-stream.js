// @ts-check
import { performance } from 'node:perf_hooks';
import { OpenCodeActivityObserver } from './benchmark-opencode-activity.js';

/** @typedef {import('./benchmark-activity-contracts.js').ActivityEventSource} Source */
/** @typedef {import('./benchmark-activity-contracts.js').OpenCodeActivityStreamOptions} Options */
/** @typedef {import('./benchmark-activity-contracts.js').OpenCodeActivityStreamSnapshot} Snapshot */
/** @typedef {import('./benchmark-activity-contracts.js').ActivityStreamStopReason} StopReason */

const MAX_MESSAGE_CHARS = 1024 * 1024;
const MAX_TIMEOUT_MS = 2147483647;

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function object(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** @param {unknown} value */
function connected(value) {
  return (
    object(value) &&
    value.type === 'server.connected' &&
    typeof value.id === 'string' &&
    value.id.length > 0 &&
    object(value.data) &&
    Object.keys(value.data).length === 0
  );
}

/** Owns a caller-created, not-yet-open EventSource; never chooses or opens an endpoint. */
export class OpenCodeActivityStream {
  /** @type {Source|null} */
  #source;
  #observer;
  #origin = performance.now();
  #signal;
  #timer;
  #messages = 0;
  #controls = 0;
  /** @type {StopReason|null} */
  #stopReason = null;
  /** @type {number|null} */
  #finishedAt = null;
  /** @type {((snapshot: Snapshot) => void)|null} */
  #resolve = null;
  /** @type {Promise<Snapshot>} */
  done;

  /** Validation failure leaves source ownership with the caller.
   * @param {Source} source @param {Options} options */
  constructor(source, options) {
    if (
      !object(options) ||
      !Number.isInteger(options.timeoutMs) ||
      options.timeoutMs < 1 ||
      options.timeoutMs > MAX_TIMEOUT_MS ||
      (options.signal !== undefined && !(options.signal instanceof AbortSignal)) ||
      !source ||
      source.readyState !== 0 ||
      typeof source.addEventListener !== 'function' ||
      typeof source.removeEventListener !== 'function' ||
      typeof source.close !== 'function'
    )
      throw new Error('Invalid activity stream configuration or source');
    this.#observer = new OpenCodeActivityObserver({
      sessionId: options.sessionId,
      startedAtMs: 0,
      quietAfterMs: options.quietAfterMs,
    });
    this.#source = source;
    this.#signal = options.signal;
    this.done = new Promise((resolve) => {
      this.#resolve = resolve;
    });
    source.addEventListener('message', this.#message);
    source.addEventListener('error', this.#error);
    this.#signal?.addEventListener('abort', this.#abort, { once: true });
    this.#timer = setTimeout(() => this.#finish('window-expired'), options.timeoutMs);
    if (this.#signal?.aborted) this.#abort();
  }

  #now() {
    return this.#finishedAt ?? Math.floor(performance.now() - this.#origin);
  }

  /** @type {EventListener} */
  #message = (message) => {
    if (this.#stopReason !== null) return;
    const now = this.#now();
    this.#messages++;
    const data = /** @type {MessageEvent<unknown>} */ (message).data;
    if (typeof data !== 'string') {
      this.#observer.record(null, now);
      return;
    }
    // This limits JSON work after dispatch, not EventSource's native framing buffer.
    if (data.length > MAX_MESSAGE_CHARS) {
      this.#observer.record(null, now);
      this.#finish('message-limit');
      return;
    }
    /** @type {unknown} */
    let value;
    try {
      value = JSON.parse(data);
    } catch {
      this.#observer.record(null, now);
      return;
    }
    if (connected(value)) {
      this.#controls++;
      return;
    }
    this.#observer.record(value, now);
    if (this.#observer.snapshot(now).execution_status !== 'not_observed')
      this.#finish('execution-terminal');
  };

  #error = () => this.#finish('transport-error');
  #abort = () => this.#finish('aborted');

  /** @param {StopReason} reason */
  #finish(reason) {
    if (this.#stopReason !== null) return;
    this.#finishedAt = this.#now();
    this.#stopReason = reason;
    clearTimeout(this.#timer);
    this.#source?.removeEventListener('message', this.#message);
    this.#source?.removeEventListener('error', this.#error);
    this.#signal?.removeEventListener('abort', this.#abort);
    this.#source?.close();
    this.#source = null;
    this.#signal = undefined;
    // EventSource exposes EOF and network failure as error, without a portable distinction.
    this.#observer.close(this.#finishedAt, reason === 'transport-error' ? 'error' : 'aborted');
    this.#resolve?.(this.snapshot());
    this.#resolve = null;
  }

  /** @returns {Snapshot} */
  snapshot() {
    return {
      schema_version: 1,
      kind: 'opencode-activity-stream-metadata',
      stop_reason: this.#stopReason,
      messages_received: this.#messages,
      control_messages: this.#controls,
      heartbeat_visibility: 'not-exposed-by-eventsource',
      observation: this.#observer.snapshot(this.#now()),
    };
  }

  close() {
    this.#finish('aborted');
  }
}
