import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { parseBenchmarkTrace } from '../../src/core/benchmark-runner.js';
import {
  REPLAY_PROMPT,
  REPLAY_SESSION,
  REPLAY_TEXT,
  startTerminalPeer,
} from '../helpers/opencode-terminal-peer.mjs';

const fixture = (name) =>
  readFileSync(new URL(`../fixtures/opencode-terminal-replay/${name}`, import.meta.url));
const provenance = JSON.parse(fixture('provenance.json'));
const peers = [];
const readers = [];
afterEach(async () => {
  for (const reader of readers.splice(0)) await reader.cancel().catch(() => {});
  for (const peer of peers.splice(0)) await peer.close();
});
async function start(scenario = 'after-wait') {
  const peer = await startTerminalPeer({ scenario, directory: process.cwd() });
  peers.push(peer);
  const request = (path, options = {}) =>
    fetch(`http://127.0.0.1:${peer.port}${path}`, {
      ...options,
      headers: {
        authorization: `Basic ${Buffer.from(`opencode:${peer.password}`).toString('base64')}`,
        'content-type': 'application/json',
        ...options.headers,
      },
      signal: AbortSignal.timeout(3000),
      redirect: 'error',
    });
  return { peer, request };
}
const prompt = (extra = {}) =>
  JSON.stringify({ id: 'msg_UnitReplay', text: REPLAY_PROMPT, files: [], ...extra });
async function subscribe(request) {
  const response = await request('/api/event');
  expect(response.status).toBe(200);
  const reader = response.body.getReader();
  readers.push(reader);
  return reader;
}
async function readUntil(reader, token) {
  let text = '';
  while (!text.includes(token)) {
    const { value, done } = await reader.read();
    expect(done).toBe(false);
    text += Buffer.from(value).toString('utf8');
  }
  return text;
}

describe('captured native CLI terminal protocol', () => {
  it.each(Object.keys(provenance.streams))(
    'retains the %s capture with declared newline normalization',
    (name) => {
      const normalized = fixture(`${name}.jsonl`).toString().replace(/\r\n/g, '\n');
      expect(createHash('sha256').update(normalized.replace(/\n/g, '\r\n')).digest('hex')).toBe(
        provenance.streams[name]
      );
    }
  );
  it('accepts a terminal step observed before wait completion', () => {
    const trace = parseBenchmarkTrace(fixture('before-wait.jsonl').toString(), 'opencode-jsonl');
    expect(trace).toMatchObject({
      status: 'observed',
      completed_turns: 1,
      candidate_claim: true,
      opencode: { terminal: 'stop', usage_status: 'complete', counters: { input: 2, output: 3 } },
    });
  });
  it.each(['after-wait', 'missing-step'])(
    'does not promote %s prose or exit zero to completion',
    (name) => {
      const text = fixture(`${name}.jsonl`).toString();
      expect(text).toContain('candidate_complete');
      const trace = parseBenchmarkTrace(text, 'opencode-jsonl');
      expect(trace).toMatchObject({
        status: 'unavailable',
        completed_turns: 0,
        candidate_claim: null,
        opencode: {
          terminal: 'missing',
          finished_steps: 0,
          usage_status: 'unavailable',
          counters: { input: null, output: null },
          invoice_cost_usd: null,
        },
      });
      expect(trace.errors).toContain('OpenCode terminal stop/text is missing; trace is incomplete');
    }
  );
});

describe('offline HTTP peer boundaries', () => {
  it('rejects requests without the per-peer password', async () => {
    const { peer, request } = await start();
    expect(
      (await request('/api/info', { headers: { authorization: 'Basic invalid' } })).status
    ).toBe(401);
    expect(peer.state.protocol_prompts).toBe(0);
  });
  it('serves only local metadata and never forwards unknown routes', async () => {
    const { peer, request } = await start();
    expect(await (await request('/api/info')).json()).toEqual({ version: '2.1.1' });
    expect((await request('/api/provider/real-provider')).status).toBe(501);
    expect(peer.state.protocol_prompts).toBe(0);
  });
  it('rejects malformed input without admitting a protocol prompt', async () => {
    const { peer, request } = await start();
    expect(
      (
        await request(`/api/session/${REPLAY_SESSION}/prompt`, {
          method: 'POST',
          body: '{broken',
        })
      ).status
    ).toBe(400);
    expect(peer.state.protocol_prompts).toBe(0);
  });
  it('rejects non-control prompt text before emitting events', async () => {
    const { peer, request } = await start();
    expect(
      (
        await request(`/api/session/${REPLAY_SESSION}/prompt`, {
          method: 'POST',
          body: prompt({ text: 'not the fixed replay input' }),
        })
      ).status
    ).toBe(400);
    expect(peer.state.protocol_prompts).toBe(0);
    expect(peer.state.events_sent).toEqual([]);
  });
  it('rejects a valid prompt before event subscription', async () => {
    const { peer, request } = await start();
    expect(
      (
        await request(`/api/session/${REPLAY_SESSION}/prompt`, {
          method: 'POST',
          body: prompt(),
        })
      ).status
    ).toBe(400);
    expect(peer.state.protocol_prompts).toBe(0);
  });
  it('rejects an empty prompt identity', async () => {
    const { peer, request } = await start();
    await subscribe(request);
    expect(
      (
        await request(`/api/session/${REPLAY_SESSION}/prompt`, {
          method: 'POST',
          body: prompt({ id: '' }),
        })
      ).status
    ).toBe(400);
    expect(peer.state.protocol_prompts).toBe(0);
  });
  it('bounds request bodies', async () => {
    const { peer, request } = await start();
    expect(
      (
        await request(`/api/session/${REPLAY_SESSION}/prompt`, {
          method: 'POST',
          body: 'x'.repeat(8193),
        })
      ).status
    ).toBe(413);
    expect(peer.state.protocol_prompts).toBe(0);
  });
  it('does not allow a foreign session to submit synthetic work', async () => {
    const { peer, request } = await start();
    expect(
      (
        await request('/api/session/ses_Foreign/prompt', {
          method: 'POST',
          body: prompt(),
        })
      ).status
    ).toBe(501);
    expect(peer.state.protocol_prompts).toBe(0);
  });
  it('delivers the terminal event after the wait response in the late control', async () => {
    const { peer, request } = await start();
    const reader = await subscribe(request);
    expect(
      (
        await request(`/api/session/${REPLAY_SESSION}/prompt`, {
          method: 'POST',
          body: prompt(),
        })
      ).status
    ).toBe(200);
    await readUntil(reader, 'session.text.ended');
    const waiting = request(`/api/experimental/session/${REPLAY_SESSION}/wait`, { method: 'POST' });
    const deadline = performance.now() + 1000;
    while (!peer.state.wait_pending) {
      expect(performance.now()).toBeLessThan(deadline);
      await delay(5);
    }
    expect(peer.state.events_sent).not.toContain('session.step.ended');
    peer.releaseWait();
    expect((await waiting).status).toBe(204);
    const projected = await (await request(`/api/session/${REPLAY_SESSION}/message`)).json();
    expect(projected.data[0].content[0].text).toBe(REPLAY_TEXT);
    expect(await readUntil(reader, 'session.execution.succeeded')).toContain('session.step.ended');
    expect(peer.snapshot()).toMatchObject({ projection_after_wait: true, protocol_prompts: 1 });
    expect(JSON.stringify(peer.snapshot())).not.toContain(peer.password);
  });
  it('refuses terminal emission and wait release before protocol admission', async () => {
    const { peer } = await start();
    expect(() => peer.emitTerminal()).toThrow();
    expect(() => peer.releaseWait()).toThrow();
  });
});
