import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { startOwnedOpenCodeService } from '../../scripts/lib/opencode-owned-service.mjs';
import { collectLocalOpenCodeExport } from '../../src/core/benchmark-opencode-export.js';

const fixtures = [];
const SESSION = 'ses_LocalOwnedCollection';
const peer = new URL('../fixtures/opencode-owned-collection-peer.cjs', import.meta.url);
const execute = promisify(execFile);

async function until(predicate) {
  const end = performance.now() + 7000;
  while (!(await predicate())) {
    assert.ok(performance.now() < end, 'Local lifecycle condition timed out');
    await delay(20);
  }
}

async function fixture(mode = 'normal') {
  const temp = realpathSync(tmpdir());
  const directory = mkdtempSync(join(temp, 'loom-owned-collection-unit-'));
  // Node treats this as its script; the production service still uses real spawn/HTTP/stop.
  writeFileSync(join(directory, 'serve'), readFileSync(peer), { flag: 'wx' });
  const password = randomUUID();
  const service = startOwnedOpenCodeService({
    binary: process.execPath,
    cwd: directory,
    env: { ...process.env, LOOM_COLLECTION_PEER: mode },
    password,
  });
  const f = {
    directory,
    temp,
    password,
    service,
    deadlines: [],
    arm(timeoutMs = 6000) {
      const value = service.armDeadline(SESSION, timeoutMs);
      this.deadlines.push(value);
      return value;
    },
  };
  fixtures.push(f);
  await service.ready();
  return f;
}

function collect(connection) {
  return collectLocalOpenCodeExport({
    ...connection,
    sessionId: SESSION,
    timeoutMs: 5000,
    maxBytes: 4096,
  });
}

afterEach(async () => {
  for (const f of fixtures.splice(0)) {
    for (const deadline of f.deadlines) await deadline.finish();
    expect((await f.service.close()).closed).toBe(true);
    const target = realpathSync(f.directory);
    expect(dirname(target)).toBe(f.temp);
    expect(basename(target)).toMatch(/^loom-owned-collection-unit-/);
    rmSync(target, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

describe('owned-service collection window through real local processes', () => {
  it('provides only this service connection and a decreasing original budget', async () => {
    const f = await fixture();
    const deadline = f.arm();
    const before = deadline.remainingMs();
    const connection = deadline.terminalExport;
    expect(connection).toEqual({
      port: f.service.state.port,
      credentials: { username: 'opencode', password: f.password },
      signal: expect.any(AbortSignal),
    });
    expect(before).toBeGreaterThan(0);
    expect(before).toBeLessThanOrEqual(6000);
    await delay(25);
    expect(deadline.remainingMs()).toBeLessThan(before);
    expect((await collect(connection)).report).toMatchObject({
      status: 'received',
      upstream_requests: 1,
      cleanup_closed: true,
    });
    expect((await f.service.metadata('info')).peer).toEqual({
      exports: 1,
      interrupts: 0,
      prompts: 0,
    });
  });

  it('does not let mutation of returned connection credentials change the owner', async () => {
    const f = await fixture();
    const deadline = f.arm();
    const connection = deadline.terminalExport;
    connection.credentials.password = 'caller-change';
    connection.port = 1;
    expect((await collect(deadline.terminalExport)).report.status).toBe('received');
  });

  it('finish closes the collection window but leaves the service available', async () => {
    const f = await fixture();
    const deadline = f.arm();
    const connection = deadline.terminalExport;
    const first = await deadline.finish();
    expect(await deadline.finish()).toEqual(first);
    expect(connection.signal.aborted).toBe(true);
    expect(deadline.remainingMs()).toBe(0);
    expect((await collect(connection)).report).toMatchObject({
      failure: 'aborted',
      upstream_requests: 0,
      cleanup_closed: true,
    });
    expect((await f.service.metadata('info')).peer).toEqual({
      exports: 0,
      interrupts: 0,
      prompts: 0,
    });
  });

  it.each([100, 1500])(
    'never opens a collection window with only %s ms total',
    async (timeoutMs) => {
      const f = await fixture();
      const deadline = f.arm(timeoutMs);
      expect(deadline.terminalExport.signal.aborted).toBe(true);
      expect((await collect(deadline.terminalExport)).report.upstream_requests).toBe(0);
      await deadline.finish();
    }
  );

  it('cancels a slow response before beginning the soft interrupt', async () => {
    const f = await fixture('slow');
    const deadline = f.arm(2100);
    const pending = collect(deadline.terminalExport);
    const result = await pending;
    expect(result.report).toMatchObject({
      status: 'unavailable',
      failure: 'aborted',
      upstream_requests: 1,
      cleanup_closed: true,
    });
    expect(result.exportText).toBeNull();
    await until(() => deadline.state.interrupt !== null);
    expect(await deadline.finish()).toMatchObject({
      expired: false,
      interrupt: { status: 'observed', interrupted: false },
    });
    expect((await f.service.metadata('info')).peer).toEqual({
      exports: 1,
      interrupts: 1,
      prompts: 0,
    });
  });

  it('stops the owned process at the original hard deadline after cancelling collection', async () => {
    const f = await fixture('slow');
    const deadline = f.arm(2100);
    const result = await collect(deadline.terminalExport);
    expect(result.report.failure).toBe('aborted');
    await until(() => f.service.state.closed);
    expect(deadline.remainingMs()).toBe(0);
    expect((await deadline.finish()).expired).toBe(true);
    expect((await f.service.close()).closed).toBe(true);
  });

  it.each(['stop', 'close'])('cancels active reads when the owner calls %s', async (method) => {
    const f = await fixture('slow');
    const deadline = f.arm();
    const pending = collect(deadline.terminalExport);
    await until(async () => (await f.service.metadata('info')).peer.exports === 1);
    const closing = f.service[method]();
    expect(deadline.terminalExport.signal.aborted).toBe(true);
    expect(deadline.remainingMs()).toBe(0);
    expect((await pending).report).toMatchObject({
      failure: 'aborted',
      cleanup_closed: true,
    });
    await closing;
  });

  it('cancels collection on unexpected child exit and refuses later deadlines', async () => {
    const f = await fixture();
    const deadline = f.arm();
    const connection = deadline.terminalExport;
    const response = await fetch(`http://127.0.0.1:${connection.port}/peer/exit`, {
      headers: {
        authorization: `Basic ${Buffer.from(`opencode:${f.password}`).toString('base64')}`,
      },
      signal: AbortSignal.timeout(1000),
    });
    await response.arrayBuffer();
    await until(() => f.service.state.closed);
    expect(connection.signal.aborted).toBe(true);
    expect(deadline.remainingMs()).toBe(0);
    expect(() => f.arm()).toThrow(/unavailable/);
    expect((await collect(connection)).report.upstream_requests).toBe(0);
  });

  it('finishing one deadline leaves another live until the owner stops the service', async () => {
    const f = await fixture();
    const first = f.arm();
    const other = f.arm();
    await first.finish();
    expect(first.terminalExport.signal.aborted).toBe(true);
    expect(other.terminalExport.signal.aborted).toBe(false);
    expect((await collect(other.terminalExport)).report.status).toBe('received');
    f.service.stop();
    expect(other.terminalExport.signal.aborted).toBe(true);
    expect(() => f.arm()).toThrow(/unavailable/);
  });

  it('service close cancels all outstanding windows and is idempotent', async () => {
    const f = await fixture();
    const deadlines = [f.arm(), f.arm()];
    const first = await f.service.close();
    expect(first.closed).toBe(true);
    expect(await f.service.close()).toEqual(first);
    for (const deadline of deadlines) {
      expect(deadline.terminalExport.signal.aborted).toBe(true);
      expect(deadline.remainingMs()).toBe(0);
      expect((await deadline.finish()).expired).toBe(false);
    }
  });

  it('naturally exits after service close without requiring the caller to finish old deadlines', async () => {
    const f = await fixture();
    await f.service.close();
    const moduleURL = new URL('../../scripts/lib/opencode-owned-service.mjs', import.meta.url).href;
    const code = [
      `import {startOwnedOpenCodeService} from ${JSON.stringify(moduleURL)};`,
      "import {randomUUID} from 'node:crypto';",
      'const service=startOwnedOpenCodeService({binary:process.execPath,cwd:process.cwd(),env:process.env,password:randomUUID()});',
      "await service.ready();service.armDeadline('ses_NoTask',180000);",
      "const report=await service.close();if(!report.closed)throw new Error('not closed');",
      "console.log('OWNED_PROCESS_CLOSED_NO_DEADLINE_TIMERS');",
    ].join('');
    const result = await execute(process.execPath, ['--input-type=module', '-e', code], {
      cwd: f.directory,
      windowsHide: true,
      timeout: 5000,
    }).catch((error) => {
      expect(error.killed).toBe(true);
      expect(error.stdout.trim()).toBe('OWNED_PROCESS_CLOSED_NO_DEADLINE_TIMERS');
      throw new Error('Service was closed, but deadline timers kept the controller alive');
    });
    expect(result.stdout.trim()).toBe('OWNED_PROCESS_CLOSED_NO_DEADLINE_TIMERS');
  });
});
