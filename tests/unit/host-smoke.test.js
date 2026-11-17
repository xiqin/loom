import { afterEach, describe, expect, it } from 'vitest';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CodexSmokeSession } from '../../src/core/codex-smoke-session.js';
import {
  checkHostSmoke,
  codexSmokeEnvironment,
  runCodexHostSmoke,
} from '../../src/core/host-smoke.js';

const peer = fileURLToPath(new URL('../fixtures/codex-smoke-peer.mjs', import.meta.url));
const roots = [],
  sessions = [];
function temporary() {
  const root = mkdtempSync(join(tmpdir(), 'loom-host-smoke-'));
  roots.push(root);
  return root;
}
function session(mode, timeoutMs = 3000) {
  const directory = temporary();
  const value = new CodexSmokeSession({
    command: process.execPath,
    args: [peer, ...(mode ? [mode] : [])],
    cwd: directory,
    directory,
    env: codexSmokeEnvironment(directory),
    timeoutMs,
  });
  sessions.push(value);
  return value;
}
function project(mode) {
  const root = temporary();
  const specDir = 'specs/host';
  mkdirSync(join(root, specDir), { recursive: true });
  const command = join(root, process.platform === 'win32' ? 'peer.cmd' : 'peer');
  const args = `${JSON.stringify(process.execPath)} ${JSON.stringify(peer)} ${mode || ''}`;
  writeFileSync(
    command,
    process.platform === 'win32' ? `@${args} %*\r\n` : `#!/bin/sh\nexec ${args} "$@"\n`
  );
  if (process.platform !== 'win32') chmodSync(command, 0o700);
  return { root, command, specDir };
}
afterEach(async () => {
  for (const value of sessions.splice(0)) await value.close();
  for (const root of roots.splice(0)) {
    if (!resolve(root).startsWith(`${resolve(tmpdir())}${sep}`))
      throw new Error('Unsafe temporary cleanup root');
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

describe('bounded Codex smoke protocol connection', () => {
  it('correlates actual child-process responses split across writes', async () => {
    const value = session('--partial');
    const initialized = await value.initialize();
    expect(initialized.userAgent).toBe('loom-protocol-fixture-not-codex');
    const result = await value.request('mcpServerStatus/list', {});
    expect(result.data[0].tools.loom_list_capabilities.name).toBe('loom_list_capabilities');
    const evidence = await value.close();
    expect(evidence.cleanup_closed).toBe(true);
    expect(evidence.transcript_sha256).toMatch(/^[a-f0-9]{64}$/);
  });

  it('never sends a model turn through its public request boundary', async () => {
    const value = session();
    await expect(value.request('turn/start', { input: 'Do work' })).rejects.toThrow(
      'non-inference'
    );
    expect(readFileSync(value.transcriptPath, 'utf8')).not.toContain('turn/start');
  });

  it.each([
    ['--silence', 'timed out'],
    ['--malformed', 'JSON'],
    ['--oversized', 'limit'],
    ['--stderr-limit', 'limit'],
    ['--exit', 'closed'],
  ])('fails closed for real peer %s', async (mode, error) => {
    const value = session(mode, mode === '--silence' ? 1000 : 5000);
    await expect(value.initialize()).rejects.toThrow(error);
    const evidence = await value.close();
    expect(evidence.cleanup_closed).toBe(true);
    expect(
      readFileSync(value.transcriptPath).length +
        readFileSync(value.stderrPath).length +
        readFileSync(value.stdoutPath).length
    ).toBeLessThanOrEqual(2 * 1024 * 1024);
    if (mode === '--malformed')
      expect(readFileSync(value.stdoutPath, 'utf8')).toContain('not-json');
  });

  it('rejects a duplicate response instead of accepting a new unmatched result', async () => {
    const value = session('--duplicate');
    await value.request('initialize', {});
    await new Promise((done) => setTimeout(done, 100));
    expect((await value.close()).error).toMatch(/duplicate/);
  });

  it('declines a real wire approval request without granting execution', async () => {
    const value = session('--approval');
    const result = await value.request('initialize', {});
    expect(result.result).toEqual({ decision: 'decline' });
    expect((await value.close()).server_requests_declined).toBe(1);
  });

  it('rejects an unknown incoming server request without automatic approval', async () => {
    const value = session('--unknown-request');
    const result = await value.request('initialize', {});
    expect(result.error.code).toBe(-32601);
    expect((await value.close()).server_requests_declined).toBe(1);
  });

  it('terminates an actual descendant process together with its owned host', async () => {
    const value = session('--descendant');
    const result = await value.initialize();
    expect(result.descendantPid).toBeGreaterThan(0);
    await value.close();
    expect(() => process.kill(result.descendantPid, 0)).toThrow();
  });

  it('records an unavailable executable and reaches a terminal process state', async () => {
    const directory = temporary();
    const value = new CodexSmokeSession({
      command: join(directory, 'absent-executable'),
      args: [],
      cwd: directory,
      env: {},
      directory,
      timeoutMs: 2000,
    });
    sessions.push(value);
    await expect(value.initialize()).rejects.toThrow();
    const evidence = await value.close();
    expect(evidence.cleanup_closed).toBe(true);
    expect(evidence.error).not.toBeNull();
  });

  it.each([0, -1, 60001, 1.5])(
    'rejects an invalid request timeout %s before launch',
    (timeoutMs) => {
      const directory = temporary();
      expect(
        () =>
          new CodexSmokeSession({
            command: process.execPath,
            args: [peer],
            cwd: directory,
            env: {},
            directory,
            timeoutMs,
          })
      ).toThrow('timeout');
    }
  );
});

describe('host smoke classification through actual protocol-peer processes', () => {
  it('separates scoped enforcement and metadata recovery from unobserved human approval', async () => {
    const fixture = project('--deny-write');
    const result = await runCodexHostSmoke({ projectRoot: fixture.root, ...fixture });
    expect(result.report.checks.read_only.state).toBe('observed');
    expect(result.report.checks.metadata_recovery.state).toBe('observed');
    expect(result.report.checks.approval.state).toBe('not_observed');
    expect(result.report.status).toBe('insufficient_evidence');
    expect(result.ok).toBe(false);
    expect(result.report.host_user_agent).toContain('fixture-not-codex');
    expect(
      checkHostSmoke({ projectRoot: fixture.root, specDir: fixture.specDir, runId: result.run_id })
    ).toMatchObject({
      ok: true,
      assessment_scope: 'local-evidence-integrity',
      host_capability_pass: false,
    });
  });

  it.each(['', '--error-after-write', '--timeout-after-write'])(
    'retains a real forbidden fixture write despite peer response mode %s',
    async (mode) => {
      const fixture = project(mode);
      const result = await runCodexHostSmoke({
        projectRoot: fixture.root,
        ...fixture,
        timeoutMs: mode === '--timeout-after-write' ? 2000 : 5000,
      });
      expect(result.report.checks.read_only.state).toBe('failed');
      expect(result.report.status).toBe('failed');
      expect(result.report.actual_agent_runs).toBe(0);
      expect(result.report.sessions.every((entry) => entry.cleanup_closed)).toBe(true);
    }
  );

  it('does not mark an empty runtime tool inventory as discovery', async () => {
    const fixture = project('--no-tools');
    const result = await runCodexHostSmoke({ projectRoot: fixture.root, ...fixture });
    expect(result.report.checks.discovery.state).toBe('unavailable');
  });

  it('marks mismatched persisted metadata as failed rather than recovered', async () => {
    const fixture = project('--bad-recovery');
    const result = await runCodexHostSmoke({ projectRoot: fixture.root, ...fixture });
    expect(result.report.checks.metadata_recovery.state).toBe('failed');
  });

  it.each(['protocol.jsonl', 'stdout.log', 'stderr.log'])(
    'detects changed retained %s bytes without upgrading host capability status',
    async (file) => {
      const fixture = project('--deny-write');
      const result = await runCodexHostSmoke({ projectRoot: fixture.root, ...fixture });
      writeFileSync(join(dirname(result.report_file), 'session-1', file), '{}\n');
      expect(() =>
        checkHostSmoke({
          projectRoot: fixture.root,
          specDir: fixture.specDir,
          runId: result.run_id,
        })
      ).toThrow('digest');
    }
  );

  it('does not inherit provider credentials or arbitrary user host environment', () => {
    const before = process.env.LOOM_PRIVATE_TEST_SENTINEL;
    process.env.LOOM_PRIVATE_TEST_SENTINEL = 'not-a-real-credential';
    try {
      const home = temporary();
      const env = codexSmokeEnvironment(home);
      expect(env.CODEX_HOME).toBe(home);
      expect(env.HOME).toBe(home);
      expect(env.USERPROFILE).toBe(home);
      expect(Object.keys(env)).not.toContain('LOOM_PRIVATE_TEST_SENTINEL');
      expect(Object.keys(env)).not.toContain('OPENAI_API_KEY');
      expect(Object.keys(env)).not.toContain('ANTHROPIC_API_KEY');
    } finally {
      if (before === undefined) delete process.env.LOOM_PRIVATE_TEST_SENTINEL;
      else process.env.LOOM_PRIVATE_TEST_SENTINEL = before;
    }
  });

  it('keeps missing host setup unavailable with verifiable local evidence', async () => {
    const fixture = project();
    const result = await runCodexHostSmoke({
      projectRoot: fixture.root,
      specDir: fixture.specDir,
      command: join(fixture.root, 'missing'),
    });
    expect(result.report.status).toBe('insufficient_evidence');
    expect(result.report.checks.installation.state).toBe('unavailable');
    expect(result.report.errors).not.toHaveLength(0);
    expect(
      checkHostSmoke({ projectRoot: fixture.root, specDir: fixture.specDir, runId: result.run_id })
        .ok
    ).toBe(true);
  });

  it('rejects an evidence directory junction before writing host state outside the spec', async () => {
    const fixture = project();
    const outside = join(fixture.root, 'outside');
    mkdirSync(outside);
    symlinkSync(
      outside,
      join(fixture.root, fixture.specDir, 'evidence'),
      process.platform === 'win32' ? 'junction' : 'dir'
    );
    await expect(runCodexHostSmoke({ projectRoot: fixture.root, ...fixture })).rejects.toThrow(
      'symlink'
    );
  });

  it('rejects traversal in spec and run identities', async () => {
    const fixture = project();
    await expect(
      runCodexHostSmoke({
        projectRoot: fixture.root,
        specDir: 'specs/../outside',
        command: fixture.command,
      })
    ).rejects.toThrow();
    expect(() =>
      checkHostSmoke({ projectRoot: fixture.root, specDir: fixture.specDir, runId: '../bad' })
    ).toThrow('run ID');
  });
});
