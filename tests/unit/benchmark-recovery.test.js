import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { benchmarkHash, validateBenchmarkDockerSession } from '../../src/core/benchmark-corpus.js';
import { recoverBenchmarkSession } from '../../src/core/benchmark-recovery.js';
import { gradeBenchmark } from '../../src/core/benchmark-runner.js';
import { prepareBenchmark, readPreparedBenchmark } from '../../src/core/benchmark-workspace.js';
import { benchmarkProject } from '../helpers/benchmark-project.js';
import { put } from '../helpers/quality-project.js';

const projects = [];
const stoppedPid = Number(
  execFileSync(process.execPath, ['-p', 'process.pid'], {
    encoding: 'utf8',
    windowsHide: true,
  }).trim()
);

function fixture() {
  const p = benchmarkProject();
  projects.push(p);
  const prepared = prepareBenchmark({ ...p, taskId: 'DEV-001' });
  const sessionId = randomUUID();
  const sandboxFile = 'sandbox.json';
  const config = {
    schema_version: 1,
    kind: 'docker',
    command: join(p.root, 'not-installed', 'docker.exe'),
    context: 'missing-context',
    image: `sha256:${'a'.repeat(64)}`,
  };
  put(p.root, sandboxFile, config);
  const session = {
    schema_version: 1,
    run_id: prepared.run_id,
    prepared_sha256: prepared.prepared_sha256,
    controller: { pid: stoppedPid, host: hostname(), platform: process.platform },
    started_at: new Date().toISOString(),
    finished_at: null,
    sandbox: {
      config_file: sandboxFile,
      config_sha256: benchmarkHash(readFileSync(join(p.root, sandboxFile))),
      config,
      invocations: [
        {
          container_name: `loom-grade-${sessionId}`,
          container_id: null,
          stage_directory: `sandbox-stage-${sessionId}`,
          stage_sha256: '',
          bridge_file: null,
          output_prefix: 'observe-fixture',
          context: null,
          create: null,
          inspect: null,
          cleanup: null,
          absence: null,
          removed: false,
        },
      ],
    },
  };
  const sessionFile = `docker-session-${sessionId}.json`;
  const save = () => put(prepared.run_directory, sessionFile, session);
  save();
  return {
    ...p,
    prepared,
    session,
    save,
    sessionFile,
    options: { ...p, runId: prepared.run_id, sessionId, sandboxFile },
  };
}

afterEach(() => {
  for (const p of projects.splice(0)) {
    const target = resolve(p.root);
    const within = relative(resolve(tmpdir()), target);
    if (!within || isAbsolute(within) || within.startsWith(`..${sep}`) || within === '..')
      throw new Error('Refusing cleanup outside the temporary project directory');
    rmSync(target, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

describe('public grading recovery with real files/processes, not fabricated native evidence', () => {
  it.each([
    { value: 'false' },
    { value: 'true' },
    { value: 1 },
    { value: {} },
    { value: [] },
    { value: null },
  ])('rejects non-boolean authorization %j before native invocation', async ({ value }) => {
    const p = fixture();
    await expect(recoverBenchmarkSession({ ...p.options, execute: value })).rejects.toThrow(
      /execute must be boolean/
    );
    expect(readdirSync(p.prepared.run_directory).some((file) => file.endsWith('.log'))).toBe(false);
  });

  it('persists a schema-valid session on an actual executable launch failure', async () => {
    const p = fixture();
    const result = await gradeBenchmark({ ...p.options });
    expect(result.grade.verdict).toBe('unavailable');
    const file = readdirSync(p.prepared.run_directory).find(
      (name) => name.startsWith('docker-session-') && name !== p.sessionFile
    );
    const session = validateBenchmarkDockerSession(
      JSON.parse(readFileSync(join(p.prepared.run_directory, file), 'utf8'))
    );
    expect(session.controller.pid).toBe(process.pid);
    expect(session.prepared_sha256).toBe(p.prepared.prepared_sha256);
    expect(session.finished_at).not.toBeNull();
    expect(session.sandbox.invocations[0].context.error).toMatch(/ENOENT/);
    expect(session.sandbox.invocations[0].create).toBeNull();
  });

  it('records the actual unavailable executable and releases the recovery lock', async () => {
    const p = fixture();
    const result = await recoverBenchmarkSession({ ...p.options, execute: true });
    expect(result).toMatchObject({ ok: false, status: 'unavailable', executed: false });
    expect(result.records.context.error).toMatch(/ENOENT/);
    expect(result.records.remove).toBeUndefined();
    expect(
      existsSync(join(p.prepared.run_directory, `docker-recovery-${p.options.sessionId}.lock`))
    ).toBe(false);
    expect(existsSync(join(p.prepared.run_directory, 'grade.json'))).toBe(false);
    expect(JSON.parse(readFileSync(result.report_file, 'utf8')).ok).toBe(false);
  });

  it('can inspect an older harness session without treating it as a current grade', async () => {
    const p = fixture();
    const preparedFile = join(p.prepared.run_directory, 'prepared.json');
    const prepared = JSON.parse(readFileSync(preparedFile, 'utf8'));
    prepared.harness_sha256 = '0'.repeat(64);
    put(p.prepared.run_directory, 'prepared.json', prepared);
    p.session.prepared_sha256 = benchmarkHash(readFileSync(preparedFile));
    p.save();
    expect(() => readPreparedBenchmark(p.options)).toThrow(/stale/);
    const result = await recoverBenchmarkSession(p.options);
    expect(result.errors).toEqual(['Docker recovery context failed']);
    expect(result.records.context.error).toMatch(/ENOENT/);
  });

  it.each([
    [
      'live controller',
      (p) => {
        p.session.controller.pid = process.pid;
      },
      /still active/,
    ],
    [
      'foreign host',
      (p) => {
        p.session.controller.host += '-foreign';
      },
      /different host/,
    ],
    [
      'foreign platform',
      (p) => {
        p.session.controller.platform = 'foreign';
      },
      /different host/,
    ],
    [
      'invalid PID',
      (p) => {
        p.session.controller.pid = 0;
      },
      /schema/,
    ],
    [
      'wrong run',
      (p) => {
        p.session.run_id = `RUN-${randomUUID()}`;
      },
      /prepared identity/,
    ],
    [
      'prepared digest',
      (p) => {
        p.session.prepared_sha256 = '0'.repeat(64);
      },
      /prepared identity/,
    ],
    [
      'wrong name',
      (p) => {
        p.session.sandbox.invocations[0].container_name = `loom-grade-${randomUUID()}`;
      },
      /session identity/,
    ],
    [
      'multiple invocations',
      (p) => {
        p.session.sandbox.invocations.push(p.session.sandbox.invocations[0]);
      },
      /exactly one/,
    ],
    [
      'changed config',
      (p) => {
        put(p.root, 'sandbox.json', { ...p.session.sandbox.config, context: 'drift' });
      },
      /configuration changed/,
    ],
  ])('refuses %s before launching Docker', async (_label, mutate, expected) => {
    const p = fixture();
    mutate(p);
    p.save();
    await expect(recoverBenchmarkSession({ ...p.options, execute: true })).rejects.toThrow(
      expected
    );
    expect(readdirSync(p.prepared.run_directory).some((file) => file.endsWith('.log'))).toBe(false);
  });

  it('does not break an existing per-session recovery lock', async () => {
    const p = fixture();
    const lockFile = `docker-recovery-${p.options.sessionId}.lock`;
    put(p.prepared.run_directory, lockFile, 'retained-owner-record');
    await expect(recoverBenchmarkSession(p.options)).rejects.toThrow(/EEXIST/);
    expect(readFileSync(join(p.prepared.run_directory, lockFile), 'utf8')).toBe(
      'retained-owner-record'
    );
    expect(readdirSync(p.prepared.run_directory).some((file) => file.endsWith('.log'))).toBe(false);
  });

  it('rejects traversal without reading another session', async () => {
    const p = fixture();
    await expect(
      recoverBenchmarkSession({ ...p.options, sessionId: '../../outside' })
    ).rejects.toThrow(/Invalid benchmark recovery/);
  });
});
