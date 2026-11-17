import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { connectLocalOpenCodeActivity } from '../../src/core/benchmark-opencode-local-activity.js';
import { runLocalActivityScenario } from '../fixtures/opencode-local-activity-peer.mjs';

const execute = promisify(execFile);
const peer = fileURLToPath(
  new URL('../fixtures/opencode-local-activity-peer.mjs', import.meta.url)
);
const available =
  typeof globalThis.EventSource === 'function' ||
  process.allowedNodeEnvironmentFlags.has('--experimental-eventsource');
const describeNative = available ? describe : describe.skip;
const options = { port: 65535, sessionId: 'target', quietAfterMs: 20, timeoutMs: 1000 };
afterEach(() => vi.unstubAllGlobals());

async function run(scenario) {
  const stdout =
    typeof globalThis.EventSource === 'function'
      ? JSON.stringify(await runLocalActivityScenario(scenario))
      : (
          await execute(process.execPath, ['--experimental-eventsource', peer, scenario], {
            windowsHide: true,
            timeout: 15000,
            maxBuffer: 1024 * 1024,
          })
        ).stdout;
  const data = JSON.parse(stdout);
  expect(stdout).not.toContain('local-activity-private-canary');
  expect(data.redirect_requests).toBe(0);
  expect(data.requests.length).toBeLessThanOrEqual(1);
  for (const request of data.requests) {
    expect(request.method).toBe('GET');
    expect(request.path_is_expected).toBe(true);
    expect(request.cookie_absent).toBe(true);
    expect(request.identity_encoding).toBe(true);
  }
  if (data.result) {
    expect(data.result.cleanup_closed).toBe(true);
    expect(data.result.upstream_requests).toBe(1);
    expect(data.result.stream.observation.task_verdict).toBe('not_assessed');
    expect(data.after_close).toEqual(data.result);
    expect(data.response_closed).toBe(true);
  }
  return data;
}

describeNative('fixed local OpenCode activity connection over real HTTP', () => {
  it('sends explicit Basic only to the fixed event endpoint and observes execution metadata', async () => {
    const { result, requests } = await run('auth-success');
    expect(requests[0].auth_matches).toBe(true);
    expect(result.authentication).toBe('basic-explicit');
    expect(result.transport_failure).toBeNull();
    expect(result.upstream_status).toBe(200);
    expect(result.stream.stop_reason).toBe('execution-terminal');
    expect(result.stream.observation.activity_state).toBe('ended');
    expect(result.stream.observation.event_counts).toEqual({
      'session.reasoning.delta': 1,
      'session.execution.succeeded': 1,
    });
  });

  it('does not invent credentials for an explicitly unauthenticated local source', async () => {
    const { result, requests } = await run('no-auth');
    expect(requests[0].auth_absent).toBe(true);
    expect(result.authentication).toBe('none');
    expect(result.stream.observation.activity_state).toBe('ended');
  });

  it.each(['auth-missing', 'auth-wrong'])(
    'rejects %s without challenge retry or error-body leakage',
    async (scenario) => {
      const { result } = await run(scenario);
      expect(result.upstream_status).toBe(401);
      expect(result.transport_failure).toBe('http-status');
      expect(result.stream.stop_reason).toBe('transport-error');
      expect(result.stream.messages_received).toBe(0);
    }
  );

  it.each([300, 301, 302, 303, 304, 307, 308])(
    'rejects HTTP %s without contacting its Location or forwarding auth',
    async (status) => {
      const { result } = await run(`redirect-${status}`);
      expect(result.upstream_status).toBe(status);
      expect(result.transport_failure).toBe('redirect-rejected');
      expect(result.stream.stop_reason).toBe('transport-error');
      expect(result.stream.messages_received).toBe(0);
    }
  );

  it.each([
    ['http-error', 'http-status', 500],
    ['upgrade', 'http-status', 101],
    ['wrong-content-type', 'content-type', 200],
    ['missing-content-type', 'content-type', 200],
    ['compressed', 'content-encoding', 200],
    ['socket-error', 'network-error', null],
  ])('rejects %s before treating the body as SSE', async (scenario, failure, status) => {
    const { result } = await run(scenario);
    expect(result.upstream_status).toBe(status);
    expect(result.transport_failure).toBe(failure);
    expect(result.stream.observation.activity_state).toBe('unavailable');
  });

  it('accepts explicit identity encoding', async () => {
    const { result } = await run('identity');
    expect(result.transport_failure).toBeNull();
    expect(result.stream.observation.activity_state).toBe('ended');
  });

  it('reports a mid-body socket failure after valid SSE has started', async () => {
    const { result } = await run('body-error');
    expect(result.upstream_status).toBe(200);
    expect(result.transport_failure).toBe('network-error');
    expect(result.stream.stop_reason).toBe('transport-error');
    expect(result.stream.control_messages).toBe(1);
    expect(result.stream.observation.activity_state).toBe('unavailable');
  });

  it('bounds unterminated SSE body bytes before the native parser dispatches a message', async () => {
    const { result } = await run('oversized');
    expect(result.body_limit_bytes).toBe(4 * 1024 * 1024);
    expect(result.received_body_bytes).toBeGreaterThan(result.body_limit_bytes);
    expect(result.transport_failure).toBe('body-limit');
    expect(result.stream.messages_received).toBe(0);
    expect(result.stream.observation.activity_state).toBe('unavailable');
  });

  it('accepts the exact lifetime body limit without calling EOF success', async () => {
    const { result } = await run('limit-exact');
    expect(result.received_body_bytes).toBe(4 * 1024 * 1024);
    expect(result.transport_failure).toBeNull();
    expect(result.stream.stop_reason).toBe('transport-error');
    expect(result.stream.observation.execution_status).toBe('not_observed');
  });

  it('does not turn a clean EOF after reasoning activity into execution success', async () => {
    const { result } = await run('eof');
    expect(result.stream.stop_reason).toBe('transport-error');
    expect(result.stream.observation.execution_status).toBe('not_observed');
    expect(result.stream.observation.event_counts).toEqual({ 'session.reasoning.delta': 1 });
  });

  it.each(['abort', 'close-twice', 'snapshot'])(
    'cleans the upstream and relay on %s without changing final snapshots',
    async (scenario) => {
      const { result, before_close } = await run(scenario);
      expect(before_close.cleanup_closed).toBe(false);
      expect(result.stream.stop_reason).toBe('aborted');
      expect(result.transport_failure).toBeNull();
      expect(result.received_body_bytes).toBeGreaterThan(0);
      expect(result.stream.observation.execution_status).toBe('not_observed');
    }
  );

  it.each(['timeout', 'held-headers'])(
    'bounds %s without pretending the task failed',
    async (scenario) => {
      const { result } = await run(scenario);
      expect(result.stream.stop_reason).toBe('window-expired');
      expect(result.stream.observation.execution_status).toBe('not_observed');
    }
  );

  it('rejects an already aborted signal before sending a request', async () => {
    const { rejection, requests } = await run('pre-abort');
    expect(rejection).toBe('Local activity setup was aborted');
    expect(requests).toEqual([]);
  });

  it('cleans setup when the signal aborts while the relay starts', async () => {
    const { rejection, requests } = await run('abort-during-setup');
    expect(rejection).toBe('Local activity connection setup failed');
    expect(requests).toEqual([]);
  });

  it('rejects wrong relay routes, non-GET methods and repeated access without another upstream request', async () => {
    const { relay_statuses, result } = await run('relay-guards');
    expect(relay_statuses).toEqual([404, 404, 409]);
    expect(result.upstream_requests).toBe(1);
    expect(result.stream.stop_reason).toBe('aborted');
  });
});

describe('local connection preflight without network', () => {
  it('fails closed when native EventSource is unavailable', async () => {
    vi.stubGlobal('EventSource', undefined);
    await expect(connectLocalOpenCodeActivity(options)).rejects.toThrow(
      'Native EventSource unavailable'
    );
  });

  it.each([
    null,
    [],
    { ...options, port: 0 },
    { ...options, port: 65536 },
    { ...options, port: '4096' },
    { ...options, port: 1.5 },
    { ...options, sessionId: '  ' },
    { ...options, quietAfterMs: 0 },
    { ...options, quietAfterMs: Infinity },
    { ...options, timeoutMs: 0 },
    { ...options, timeoutMs: 2147483648 },
    { ...options, timeoutMs: NaN },
    { ...options, signal: {} },
    { ...options, hostname: '127.0.0.2' },
    { ...options, url: 'http://user:private@outside.invalid' },
    { ...options, path: '/api/session' },
    { ...options, headers: { authorization: 'private' } },
    { ...options, proxy: 'private' },
  ])('rejects invalid configuration %# without reflecting its values', async (value) => {
    await expect(connectLocalOpenCodeActivity(value)).rejects.toThrow(
      'Invalid local activity configuration'
    );
  });

  it.each([
    null,
    {},
    { username: '', password: 'private' },
    { username: 'bad:user', password: 'private' },
    { username: 'bad user', password: 'private' },
    { username: 'opencode', password: '' },
    { username: 'opencode', password: 'bad\nprivate' },
    { username: 'opencode', password: 'bad\0private' },
    { username: 'opencode', password: 'p'.repeat(4097) },
    { username: 'opencode', password: 'private', query: 'private' },
  ])('rejects invalid credentials %# without reflecting their values', async (credentials) => {
    await expect(connectLocalOpenCodeActivity({ ...options, credentials })).rejects.toThrow(
      'Invalid local activity credentials'
    );
  });
});
