import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { OpenCodeActivityStream } from '../../src/core/benchmark-opencode-activity-stream.js';
import { runActivityStreamScenario } from '../fixtures/opencode-activity-stream-peer.mjs';

const execute = promisify(execFile);
const peer = fileURLToPath(
  new URL('../fixtures/opencode-activity-stream-peer.mjs', import.meta.url)
);
const SECRET = 'private-body-tool-error-session-canary';
const options = { sessionId: 'target', quietAfterMs: 20, timeoutMs: 1000 };
const nativeSseAvailable =
  typeof globalThis.EventSource === 'function' ||
  process.allowedNodeEnvironmentFlags.has('--experimental-eventsource');
const describeNative = nativeSseAvailable ? describe : describe.skip;

async function run(scenario) {
  let stdout;
  if (typeof globalThis.EventSource === 'function') {
    stdout = JSON.stringify(await runActivityStreamScenario(scenario));
  } else {
    ({ stdout } = await execute(process.execPath, ['--experimental-eventsource', peer, scenario], {
      timeout: 15000,
      maxBuffer: 1024 * 1024,
      windowsHide: true,
    }));
  }
  const data = JSON.parse(stdout);
  expect(stdout).not.toContain(SECRET);
  if (data.result) {
    expect(data.result.observation.task_verdict).toBe('not_assessed');
    expect(data.result.observation.transport_state).toBe('closed');
    expect(data.after_close).toEqual(data.result);
    expect(data.source_state).toBe(2);
    expect(data.request_count).toBeLessThanOrEqual(1);
    expect(data.methods.every((method) => method === 'GET')).toBe(true);
    expect(data.listeners_after_close).toEqual({ message: 0, error: 0, abort: 0 });
    if (data.request_count) expect(data.response_closed).toBe(true);
  }
  return data;
}

describeNative('OpenCodeActivityStream through native loopback HTTP SSE', () => {
  it('parses split UTF-8, BOM, CRLF, multiline data, comments and ids without leaking payloads', async () => {
    const { result, request_count } = await run('native-framing');
    expect(request_count).toBe(1);
    expect(result.messages_received).toBe(2);
    expect(result.stop_reason).toBe('execution-terminal');
    expect(result.observation.event_counts).toEqual({
      'session.reasoning.delta': 1,
      'session.execution.succeeded': 1,
    });
    expect(result.observation.activity_state).toBe('ended');
    expect(result.observation.coverage).toBe('supported-subset');
    expect(result.observation.started_at_ms).toBe(0);
  });

  it('other sessions cannot finish observation or refresh target quiet time', async () => {
    const { before_close } = await run('session-filter');
    expect(before_close.stop_reason).toBeNull();
    expect(before_close.observation.activity_state).toBe('quiet');
    expect(before_close.observation.quiet_for_ms).toBeGreaterThanOrEqual(20);
    expect(before_close.observation.ignored_events).toBe(2);
    expect(before_close.observation.event_counts).toEqual({ 'session.reasoning.delta': 1 });
    expect(before_close.observation.coverage).toBe('supported-subset');
  });

  it('connected controls, empty deltas and invisible comment heartbeats are not model activity', async () => {
    const { result, before_close } = await run('empty-and-comments');
    expect(result.control_messages).toBe(1);
    expect(result.messages_received).toBe(2);
    expect(result.heartbeat_visibility).toBe('not-exposed-by-eventsource');
    expect(result.observation.heartbeat_count).toBe(0);
    expect(result.observation.empty_deltas).toBe(1);
    expect(before_close.observation.last_activity_at_ms).toBeNull();
    expect(before_close.observation.activity_state).toBe('quiet');
  });

  it('reasoning, text, step and tool completion leave the connection open', async () => {
    const { before_close, result } = await run('nonterminal');
    expect(before_close.observation.transport_state).toBe('open');
    expect(before_close.observation.execution_status).toBe('not_observed');
    expect(before_close.stop_reason).toBeNull();
    expect(Object.keys(result.observation.event_counts)).toHaveLength(4);
    expect(result.observation.activity_state).toBe('unavailable');
  });

  it.each([
    ['succeeded', 'ended'],
    ['failed', 'failed'],
    ['interrupted', 'interrupted'],
  ])('closes on explicit execution %s without reconnect or task grading', async (status, state) => {
    const { result } = await run(`terminal-${status}`);
    expect(result.stop_reason).toBe('execution-terminal');
    expect(result.observation.execution_status).toBe(status);
    expect(result.observation.activity_state).toBe(state);
    expect(result.observation.close_reason).toBe('aborted');
  });

  it.each([
    'malformed-json',
    'wrong-envelope',
    'malformed-native',
    'invalid-control',
    'nonstring-message',
  ])('marks %s partial without inventing activity or exposing content', async (scenario) => {
    const { result } = await run(scenario);
    expect(result.observation.coverage).toBe('partial');
    expect(result.observation.malformed_events).toBe(1);
    expect(result.observation.last_activity_at_ms).toBeNull();
    expect(result.observation.execution_status).toBe('not_observed');
  });

  it('counts unknown target types without storing their private type strings', async () => {
    const { result } = await run('unknown-event');
    expect(result.observation.unsupported_events).toBe(1);
    expect(result.observation.coverage).toBe('partial');
    expect(result.observation.event_counts).toEqual({});
  });

  it.each(['eof', 'socket-error', 'http-error', 'wrong-content-type'])(
    'closes on %s without asserting EOF, success or retrying the request',
    async (scenario) => {
      const { result, request_count } = await run(scenario);
      expect(request_count).toBe(1);
      expect(result.stop_reason).toBe('transport-error');
      expect(result.observation.close_reason).toBe('error');
      expect(result.observation.activity_state).toBe('unavailable');
      expect(result.observation.execution_status).toBe('not_observed');
    }
  );

  it('aborts an active stream and drops the private signal reason', async () => {
    const { result } = await run('abort');
    expect(result.stop_reason).toBe('aborted');
    expect(result.observation.event_counts).toEqual({ 'session.text.delta': 1 });
  });

  it('closes immediately for an already aborted signal', async () => {
    const { result } = await run('pre-abort');
    expect(result.stop_reason).toBe('aborted');
    expect(result.messages_received).toBe(0);
    expect(result.observation.activity_state).toBe('unavailable');
  });

  it('ends the finite observation window without turning quiet into a task failure', async () => {
    const { result, before_close } = await run('timeout');
    expect(before_close.observation.activity_state).toBe('quiet');
    expect(result.stop_reason).toBe('window-expired');
    expect(result.observation.observed_at_ms).toBeGreaterThanOrEqual(500);
    expect(result.observation.execution_status).toBe('not_observed');
    expect(result.observation.activity_state).toBe('unavailable');
  });

  it('rejects an oversized dispatched message before JSON parsing', async () => {
    const { result } = await run('oversized');
    expect(result.stop_reason).toBe('message-limit');
    expect(result.observation.malformed_events).toBe(1);
    expect(result.observation.coverage).toBe('partial');
    expect(result.observation.event_counts).toEqual({});
  });

  it('accepts a JSON message at the exact dispatched character limit', async () => {
    const { result } = await run('limit-exact');
    expect(result.stop_reason).toBe('aborted');
    expect(result.observation.coverage).toBe('supported-subset');
    expect(result.observation.event_counts).toEqual({ 'session.text.delta': 1 });
  });

  it('counts repeated delivery rather than deduplicated progress', async () => {
    const { result } = await run('duplicates');
    expect(result.observation.event_counts).toEqual({ 'session.text.delta': 2 });
  });

  it('repeated close and later events leave final metadata frozen and listeners detached', async () => {
    const { result } = await run('close-idempotent');
    expect(result.stop_reason).toBe('aborted');
    expect(result.observation.event_counts).toEqual({});
  });

  it('returns independent intermediate snapshots that cannot rewrite execution state', async () => {
    const { before_close, result } = await run('snapshot-copy');
    expect(before_close.observation.execution_status).toBe('not_observed');
    expect(before_close.observation.event_counts).toEqual({});
    expect(result.observation.execution_status).toBe('not_observed');
  });

  it.each(['invalid-session', 'invalid-quiet', 'invalid-signal', 'invalid-options'])(
    'rejects %s before taking ownership of a valid native source',
    async (scenario) => {
      const result = await run(scenario);
      expect(result.error).toMatch(/Invalid activity (observer|stream)/);
      expect(result.state_after_rejection).toBe(0);
    }
  );

  it.each([
    ['already-open', 1],
    ['already-closed', 2],
  ])('rejects %s sources without assuming ownership', async (scenario, state) => {
    const result = await run(scenario);
    expect(result.error).toMatch(/Invalid activity stream/);
    expect(result.state_after_rejection).toBe(state);
  });
});

describe('activity stream import and invalid input without native EventSource', () => {
  it.each([null, {}, { readyState: 1 }, { readyState: 0 }])(
    'rejects an invalid source with a fixed safe error',
    (source) => {
      expect(() => new OpenCodeActivityStream(source, options)).toThrow(
        'Invalid activity stream configuration or source'
      );
    }
  );

  it.each([0, -1, 1.5, NaN, Infinity, 2147483648, '1000', undefined])(
    'rejects invalid timeout %s before attempting a subscription',
    (timeoutMs) => {
      expect(() => new OpenCodeActivityStream(null, { ...options, timeoutMs })).toThrow(
        'Invalid activity stream configuration or source'
      );
    }
  );
});
