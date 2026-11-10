import { describe, expect, it } from 'vitest';
import { Readable } from 'node:stream';
import { OpenCodeActivityObserver } from '../../src/core/benchmark-opencode-activity.js';

const session = 'private-session-canary';
const message = 'private-message-canary';
const secret = 'private-body-header-tool-reasoning-canary';
const options = { sessionId: session, startedAtMs: 0, quietAfterMs: 30 };
const observer = () => new OpenCodeActivityObserver(options);
function event(type, data = {}) {
  return {
    type,
    data: {
      sessionID: session,
      assistantMessageID: message,
      ordinal: 0,
      id: 'private-tool-id-canary',
      ...(type.endsWith('.delta') ? { delta: secret } : {}),
      ...data,
    },
  };
}

describe('OpenCode activity public observer', () => {
  it('distinguishes waiting from quiet at the exact configured threshold', () => {
    const value = observer();
    expect(value.snapshot(0).activity_state).toBe('waiting');
    expect(value.snapshot(29).activity_state).toBe('waiting');
    expect(value.snapshot(30)).toMatchObject({
      activity_state: 'quiet',
      quiet_for_ms: 30,
      last_activity_at_ms: null,
      task_verdict: 'not_assessed',
    });
  });

  it('keeps reasoning-only activity visible without any text output', () => {
    const value = observer();
    value.record(event('session.step.started'), 1);
    value.record(event('session.reasoning.started'), 2);
    for (const time of [10, 35, 60, 85]) value.record(event('session.reasoning.delta'), time);
    expect(value.snapshot(100)).toMatchObject({
      activity_state: 'active',
      quiet_for_ms: 15,
      last_activity_at_ms: 85,
      event_counts: {
        'session.step.started': 1,
        'session.reasoning.started': 1,
        'session.reasoning.delta': 4,
      },
    });
    expect(JSON.stringify(value.snapshot(100))).not.toContain(secret);
  });

  it('does not let transport heartbeats conceal target inactivity', () => {
    const value = observer();
    value.record(event('session.reasoning.started'), 1);
    value.heartbeat(15);
    value.heartbeat(30);
    expect(value.snapshot(31)).toMatchObject({
      activity_state: 'quiet',
      quiet_for_ms: 30,
      last_activity_at_ms: 1,
      last_heartbeat_at_ms: 30,
      heartbeat_count: 2,
    });
  });

  it('does not let another session postpone quiet detection or end the target run', () => {
    const value = observer();
    expect(value.record(event('session.execution.succeeded', { sessionID: 'other' }), 29)).toBe(
      false
    );
    expect(value.snapshot(30)).toMatchObject({
      activity_state: 'quiet',
      ignored_events: 1,
      coverage: 'supported-subset',
      execution_status: 'not_observed',
      event_counts: {},
    });
  });

  it('counts an empty delta without treating it as substantive activity', () => {
    const value = observer();
    expect(value.record(event('session.reasoning.delta', { delta: '' }), 29)).toBe(true);
    expect(value.snapshot(30)).toMatchObject({
      activity_state: 'quiet',
      last_activity_at_ms: null,
      empty_deltas: 1,
      event_counts: { 'session.reasoning.delta': 1 },
    });
  });

  it('ignores unknown target event types and marks supported-subset evidence incomplete', () => {
    const value = observer();
    expect(value.record(event(secret), 29)).toBe(false);
    const snapshot = value.snapshot(30);
    expect(snapshot).toMatchObject({
      activity_state: 'quiet',
      unsupported_events: 1,
      coverage: 'partial',
      event_counts: {},
    });
    expect(JSON.stringify(snapshot)).not.toContain(secret);
  });

  it.each([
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
  ])('counts supported metadata for %s without exposing its body', (type) => {
    const value = observer();
    const input = event(type, {
      attempt: 1,
      error: { message: secret, headers: { authorization: secret } },
      text: secret,
      input: { token: secret },
      output: secret,
      native: { reasoningEncryptedContent: secret },
    });
    expect(value.record(input, 1)).toBe(true);
    const snapshot = value.snapshot(1);
    expect(snapshot.event_counts[type]).toBe(1);
    expect(snapshot.last_activity_at_ms).toBe(1);
    expect(snapshot.task_verdict).toBe('not_assessed');
    const serialized = JSON.stringify(snapshot);
    for (const canary of [session, message, secret, 'private-tool-id-canary'])
      expect(serialized).not.toContain(canary);
  });

  it.each([
    'session.reasoning.ended',
    'session.text.ended',
    'session.step.ended',
    'session.step.failed',
    'session.tool.success',
    'session.tool.failed',
  ])('does not convert %s into execution completion', (type) => {
    const value = observer();
    value.record(event(type), 1);
    expect(value.snapshot(1)).toMatchObject({
      activity_state: 'active',
      execution_status: 'not_observed',
      task_verdict: 'not_assessed',
    });
  });

  it.each([
    ['succeeded', 'ended'],
    ['failed', 'failed'],
    ['interrupted', 'interrupted'],
  ])('keeps explicit execution %s terminal despite late activity and EOF', (terminal, state) => {
    const value = observer();
    value.record(event(`session.execution.${terminal}`), 1);
    expect(value.record(event('session.reasoning.delta'), 2)).toBe(false);
    value.heartbeat(3);
    value.close(4, 'eof');
    expect(value.snapshot(100)).toMatchObject({
      activity_state: state,
      execution_status: terminal,
      transport_state: 'closed',
      close_reason: 'eof',
      ignored_events: 1,
      last_activity_at_ms: 1,
      task_verdict: 'not_assessed',
    });
  });

  it.each(['eof', 'aborted', 'error'])(
    'treats unfinished %s as unavailable, never successful',
    (reason) => {
      const value = observer();
      value.record(event('session.reasoning.started'), 1);
      value.close(2, reason);
      value.close(3, reason);
      value.heartbeat(4);
      expect(value.record(event('session.execution.succeeded'), 5)).toBe(false);
      expect(value.snapshot(100)).toMatchObject({
        activity_state: 'unavailable',
        execution_status: 'not_observed',
        transport_state: 'closed',
        close_reason: reason,
        heartbeat_count: 0,
        last_activity_at_ms: 1,
      });
    }
  );

  it.each([
    null,
    [],
    'raw-body-canary',
    { type: 'session.text.delta' },
    { type: 'session.text.delta', data: [] },
    event('session.text.delta', { sessionID: undefined }),
    event('session.text.delta', { assistantMessageID: '' }),
    event('session.text.delta', { ordinal: -1 }),
    event('session.text.delta', { ordinal: 0.5 }),
    event('session.text.delta', { delta: null }),
    event('session.tool.input.delta', { id: undefined }),
    event('session.tool.called', { id: '' }),
    event('session.retry.scheduled', { attempt: 0 }),
  ])('rejects malformed metadata without counting activity: %#', (input) => {
    const value = observer();
    expect(value.record(input, 29)).toBe(false);
    expect(value.snapshot(30)).toMatchObject({
      activity_state: 'quiet',
      last_activity_at_ms: null,
      malformed_events: 1,
      coverage: 'partial',
      event_counts: {},
    });
  });

  it('does not accept inherited identities as native metadata', () => {
    const value = observer();
    const data = Object.create({ sessionID: session });
    expect(value.record({ type: 'session.execution.succeeded', data }, 1)).toBe(false);
    expect(value.snapshot(1).execution_status).toBe('not_observed');
  });

  it.each([-1, NaN, Infinity, 0.1, Number.MAX_SAFE_INTEGER + 1])(
    'rejects invalid clock value %s without changing state',
    (time) => {
      const value = observer();
      const before = value.snapshot(0);
      for (const action of [
        () => value.record(event('session.execution.succeeded'), time),
        () => value.heartbeat(time),
        () => value.close(time, 'error'),
        () => value.snapshot(time),
      ])
        expect(action).toThrow('Activity time must be a nondecreasing safe integer');
      expect(value.snapshot(0)).toEqual(before);
    }
  );

  it('rejects backdated events after a snapshot without changing counts or activity', () => {
    const value = observer();
    const before = value.snapshot(20);
    expect(() => value.record(event('session.reasoning.delta'), 19)).toThrow();
    expect(value.snapshot(20)).toEqual(before);
  });

  it('rejects conflicting or unrecognized closure without echoing an error body', () => {
    const value = observer();
    expect(() => value.close(100, secret)).toThrow(
      'Invalid or conflicting activity stream closure'
    );
    expect(value.record(event('session.text.started'), 1)).toBe(true);
    value.close(2, 'eof');
    expect(() => value.close(3, 'error')).toThrow();
    expect(value.snapshot(3).close_reason).toBe('eof');
  });

  it.each([
    null,
    {},
    { ...options, sessionId: '' },
    { ...options, sessionId: ' ' },
    { ...options, startedAtMs: -1 },
    { ...options, quietAfterMs: 0 },
    { ...options, quietAfterMs: 0.5 },
  ])('rejects invalid configuration without copying it to an error: %#', (configuration) => {
    expect(() => new OpenCodeActivityObserver(configuration)).toThrow(
      'Invalid activity observer configuration'
    );
  });

  it('returns independent snapshots and does not serialize its private session context', () => {
    const value = observer();
    value.record(event('session.reasoning.delta'), 1);
    const first = value.snapshot(1);
    first.event_counts['session.reasoning.delta'] = 99;
    first.activity_state = 'ended';
    expect(value.snapshot(1)).toMatchObject({
      activity_state: 'active',
      event_counts: { 'session.reasoning.delta': 1 },
    });
    expect(JSON.stringify(value)).toBe('{}');
  });

  it('counts repeated deliveries honestly rather than reporting unique tokens or requests', () => {
    const value = observer();
    const input = event('session.reasoning.delta');
    value.record(input, 1);
    value.record(input, 1);
    const snapshot = value.snapshot(1);
    expect(snapshot.event_counts['session.reasoning.delta']).toBe(2);
    expect(snapshot).not.toHaveProperty('input_tokens');
    expect(snapshot).not.toHaveProperty('api_requests');
    expect(snapshot).not.toHaveProperty('invoice_cost_usd');
  });
});

describe('local asynchronous decoded-event stream', () => {
  it('separates continuing reasoning from a CLI-like stream with no deltas', async () => {
    const complete = observer();
    const startsOnly = observer();
    const stream = Readable.from([
      { at: 0, value: event('session.execution.started') },
      { at: 1, value: event('session.step.started') },
      { at: 2, value: event('session.reasoning.started') },
      { at: 10, value: event('session.reasoning.delta') },
      { at: 35, value: event('session.reasoning.delta') },
      { at: 60, value: event('session.reasoning.delta') },
      { at: 85, value: event('session.reasoning.delta') },
    ]);
    for await (const row of stream) {
      complete.record(row.value, row.at);
      if (row.value.type !== 'session.reasoning.delta') startsOnly.record(row.value, row.at);
    }
    expect(complete.snapshot(100).activity_state).toBe('active');
    expect(startsOnly.snapshot(100).activity_state).toBe('quiet');
    expect(complete.snapshot(100).task_verdict).toBe('not_assessed');
  });

  it('does not treat asynchronous EOF as an execution-completed event', async () => {
    const value = observer();
    for await (const row of Readable.from([
      { at: 1, value: event('session.step.started') },
      { at: 2, value: event('session.reasoning.started') },
    ]))
      value.record(row.value, row.at);
    value.close(3, 'eof');
    expect(value.snapshot(3)).toMatchObject({
      activity_state: 'unavailable',
      execution_status: 'not_observed',
      task_verdict: 'not_assessed',
    });
  });
});
