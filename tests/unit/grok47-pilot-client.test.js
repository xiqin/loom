import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { startOwnedOpenCodeService } from '../../scripts/lib/opencode-owned-service.mjs';

const client = resolve('scripts/lib/grok47-pilot-client.mjs');
const prompt =
  'Read TASK.md and the listed source. Implement only the allowed change and add the persistent regression test. The operator runs tests; keep the final Chinese candidate summary short.';
const input = () => ({
  port: 12345,
  session_id: 'ses_UnitTestNotSubmitted',
  password: randomUUID(),
  prompt,
});
function rejected(value, mode = '--execute') {
  const result = spawnSync(process.execPath, [client, mode], {
    input: typeof value === 'string' ? value : JSON.stringify(value),
    encoding: 'utf8',
    timeout: 5000,
    windowsHide: true,
  });
  expect(result.status).toBe(1);
  expect(result.stdout).toBe('');
  expect(result.stderr.trim()).toBe('PINNED_NATIVE_CLIENT_ADMISSION_REJECTED');
}

describe('fixed native pilot CLI admission', () => {
  it.each([0, -1, 65536, 1.5, '12345', null])('rejects invalid port %s', (port) => {
    rejected({ ...input(), port });
  });
  it.each(['', '../other', 'ses_bad/route', 'ses_a?resume=true'])(
    'rejects non-session identifiers %s',
    (session_id) => rejected({ ...input(), session_id })
  );
  it('rejects arbitrary prompts without echoing input credentials', () => {
    rejected({ ...input(), prompt: 'Run another task' });
  });
  it('rejects arbitrary commands and extra fields', () => {
    rejected({ ...input(), command: process.execPath });
  });
  it.each(['short', '\nsecret\n', 'space in secret'])('rejects invalid password', (password) => {
    rejected({ ...input(), password });
  });
  it('rejects malformed JSON', () => rejected('not JSON'));
  it('rejects oversized stdin', () => rejected('a'.repeat(8193)));
  it('rejects unsupported execution modes', () => rejected(input(), '--retry'));
});

describe('owned service public lifecycle failures', () => {
  it('reports spawn failure and closes idempotently without invoking a model', async () => {
    const service = startOwnedOpenCodeService({
      binary: resolve('not-an-installed-opencode-executable'),
      cwd: process.cwd(),
      env: process.env,
      password: randomUUID(),
    });
    await expect(service.ready()).rejects.toThrow('Owned service exited');
    const first = await service.close();
    expect(first.closed).toBe(true);
    expect(first.failure).toBe('owned-service-error');
    expect(await service.close()).toEqual(first);
  });
  it('rejects generation routes and empty-title creation before any HTTP request', async () => {
    const service = startOwnedOpenCodeService({
      binary: resolve('not-an-installed-opencode-executable'),
      cwd: process.cwd(),
      env: process.env,
      password: randomUUID(),
    });
    try {
      await expect(service.metadata('prompt')).rejects.toThrow('fixed metadata');
      await expect(service.metadata('create', { payload: { title: '' } })).rejects.toThrow(
        'nonempty title'
      );
      await expect(service.metadata('interrupt', { id: '../other-session' })).rejects.toThrow();
      expect(() => service.armDeadline('not-a-session', 100)).toThrow();
      expect(() => service.armDeadline('ses_Valid', 180001)).toThrow();
      expect(service.requests).toEqual([]);
    } finally {
      expect((await service.close()).closed).toBe(true);
    }
  });
});
