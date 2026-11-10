import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import {
  validateBenchmarkDockerConfig,
  validateBenchmarkGradeContract,
} from '../../src/core/benchmark-corpus.js';
import { loadBenchmarkSandbox } from '../../src/core/benchmark-sandbox.js';
import { applyBenchmarkReference, prepareBenchmark } from '../../src/core/benchmark-workspace.js';
import { gradeBenchmark, validateBenchmarkGrade } from '../../src/core/benchmark-runner.js';
import { benchmarkProject } from '../helpers/benchmark-project.js';
import { put } from '../helpers/quality-project.js';

const projects = [];
const config = {
  schema_version: 1,
  kind: 'docker',
  command: 'docker',
  context: 'fixture-local',
  image: `sha256:${'a'.repeat(64)}`,
};
function fixture(extra = {}) {
  const p = benchmarkProject();
  projects.push(p);
  put(p.root, 'sandbox.json', { ...config, ...extra });
  return p;
}
afterEach(() => {
  for (const p of projects.splice(0))
    rmSync(p.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe('explicit sandbox configuration using actual files, not Docker evidence', () => {
  it('loads only a source-bound fixed image declaration outside the candidate', () => {
    const p = fixture();
    const prepared = prepareBenchmark({ ...p, taskId: 'DEV-001' });
    const loaded = loadBenchmarkSandbox(p.root, 'sandbox.json', prepared.workspace);
    expect(loaded.config).toEqual(config);
    expect(loaded.config_sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(loaded.invocations).toEqual([]);
    put(prepared.workspace, 'sandbox.json', config);
    expect(() =>
      loadBenchmarkSandbox(prepared.workspace, 'sandbox.json', prepared.workspace)
    ).toThrow(/outside the candidate/);
  });

  it.each([
    { image: 'node:22' },
    { image: 'sha256:bad' },
    { privileged: true },
    { context: 'tcp://remote-host:2375' },
    { command: process.execPath },
    { kind: 'local-workspace' },
  ])('rejects unpinned or unsupported configuration %j', (extra) => {
    expect(() => validateBenchmarkDockerConfig({ ...config, ...extra })).toThrow();
  });

  it('does not execute candidate code on the host when selected configuration is invalid', async () => {
    const p = fixture({ image: 'mutable-tag' });
    const prepared = prepareBenchmark({ ...p, taskId: 'DEV-001' });
    const marker = join(p.root, 'must-not-exist');
    put(
      prepared.workspace,
      'src/recipients.mjs',
      [
        "import {writeFileSync} from 'node:fs';",
        `writeFileSync(${JSON.stringify(marker)}, 'unsafe fallback');`,
        'export function normalizeRecipient(){return null;}',
      ].join('\n')
    );
    const result = await gradeBenchmark({
      ...p,
      runId: prepared.run_id,
      sandboxFile: 'sandbox.json',
    });
    expect(result.ok).toBe(false);
    expect(result.grade.verdict).toBe('unavailable');
    expect(result.grade.invocation).toBeNull();
    expect(result.grade.errors.join()).toMatch(/Docker grading declaration/);
    expect(existsSync(marker)).toBe(false);
    expect(validateBenchmarkGradeContract(result.grade).verdict).toBe('unavailable');
  });

  it('retains an actual missing Docker executable error without host fallback', async () => {
    const p = fixture();
    put(p.root, 'sandbox.json', { ...config, command: join(p.root, 'missing', 'docker.exe') });
    const prepared = prepareBenchmark({ ...p, taskId: 'DEV-001' });
    const result = await gradeBenchmark({
      ...p,
      runId: prepared.run_id,
      sandboxFile: 'sandbox.json',
    });
    expect(result.ok).toBe(false);
    expect(result.grade.invocation).toBeNull();
    expect(result.grade.errors.join()).toMatch(/local context is unavailable/);
    expect(result.grade.sandbox.invocations[0].context.error).toMatch(/ENOENT/);
    expect(result.grade.sandbox.invocations[0].create).toBeNull();
    expect(existsSync(join(prepared.run_directory, '.loom-run.lock'))).toBe(false);
    expect(validateBenchmarkGradeContract(result.grade).verdict).toBe('unavailable');
  });

  it('preserves explicit unprotected local grading when no sandbox is selected', async () => {
    const p = fixture();
    const prepared = prepareBenchmark({ ...p, taskId: 'DEV-001' });
    applyBenchmarkReference({ ...p, runId: prepared.run_id });
    const result = await gradeBenchmark({ ...p, runId: prepared.run_id });
    expect(result).toMatchObject({
      ok: true,
      grading_mode: 'local-process',
      agent_isolation: 'not_assessed',
    });
    expect(result.grade.sandbox).toBeNull();
    const old = { ...result.grade };
    delete old.sandbox;
    expect(validateBenchmarkGradeContract(old).verdict).toBe('pass');
  });

  it('binds configuration even for data-only clarification without claiming Docker execution', async () => {
    const p = fixture();
    const prepared = prepareBenchmark({ ...p, taskId: 'DEV-003' });
    applyBenchmarkReference({ ...p, runId: prepared.run_id });
    const result = await gradeBenchmark({
      ...p,
      runId: prepared.run_id,
      sandboxFile: 'sandbox.json',
    });
    expect(result).toMatchObject({ ok: true, grading_mode: 'data-only' });
    expect(result.grade.sandbox.invocations).toEqual([]);
    expect(validateBenchmarkGrade({ ...p, runId: prepared.run_id }).grade.verdict).toBe('pass');
    put(p.root, 'sandbox.json', { ...config, context: 'changed' });
    expect(() => validateBenchmarkGrade({ ...p, runId: prepared.run_id })).toThrow(
      /configuration changed/
    );
  });
});
