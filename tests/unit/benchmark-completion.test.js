import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  executeBenchmark,
  validateBenchmarkCompletion,
} from '../../src/core/benchmark-completion.js';
import { planBenchmark } from '../../src/core/benchmark-plan.js';
import {
  benchmarkInventory,
  benchmarkTask,
  prepareBenchmark,
} from '../../src/core/benchmark-workspace.js';
import { runBenchmark } from '../../src/core/benchmark-runner.js';
import { SpecLock } from '../../src/core/lock.js';
import { benchmarkProject } from '../helpers/benchmark-project.js';
import { put } from '../helpers/quality-project.js';

const projects = [];
const cli = fileURLToPath(new URL('../../bin/loom.js', import.meta.url));
const config = {
  schema_version: 1,
  kind: 'docker',
  command: 'docker',
  context: 'unused-data-only-context',
  image: `sha256:${'a'.repeat(64)}`,
};
const marker = "require('node:fs').writeFileSync('launched.marker','control');";
function fixture(script = '') {
  const p = benchmarkProject(script);
  projects.push(p);
  put(p.root, 'sandbox.json', config);
  return { ...p, sandboxFile: 'sandbox.json' };
}
function referenceScript(taskId = 'DEV-003') {
  const { task } = benchmarkTask(taskId);
  return `const fs=require('node:fs');${Object.entries(task.reference_files)
    .map(([file, bytes]) => `fs.writeFileSync(${JSON.stringify(file)},${JSON.stringify(bytes)});`)
    .join('')}`;
}
function campaign(p, taskId = 'DEV-003') {
  const plan = planBenchmark({ ...p, taskIds: [taskId], repetitions: 1 });
  const prepared = prepareBenchmark({
    ...p,
    taskId,
    variant: 'kernel',
    planSha256: plan.plan_sha256,
  });
  return { ...p, runId: prepared.run_id, planFile: plan.plan_file, execute: true, prepared };
}
function artifact(options, file) {
  return JSON.parse(readFileSync(join(options.prepared.run_directory, file), 'utf8'));
}
function cliRun(options, action, ...extra) {
  return spawnSync(
    process.execPath,
    [
      cli,
      'benchmark',
      action,
      '--cwd',
      options.root,
      '--spec-dir',
      'specs/feature',
      '--run',
      options.runId,
      ...extra,
    ],
    { encoding: 'utf8', windowsHide: true, timeout: 30000 }
  );
}
function executionFlags(options) {
  return [
    '--runner',
    options.runnerFile,
    '--plan',
    options.planFile,
    '--sandbox',
    options.sandboxFile,
    '--execute',
  ];
}
afterEach(() => {
  for (const p of projects.splice(0)) {
    const target = resolve(p.root),
      within = relative(resolve(tmpdir()), target);
    if (!within || isAbsolute(within) || within === '..' || within.startsWith(`..${sep}`))
      throw new Error('Unsafe temporary project cleanup');
    rmSync(target, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

describe('verified execution API with real files and explicit subprocess controls', () => {
  it('rejects a linked verification directory before consulting a lock outside the run', async () => {
    const options = campaign(fixture(marker));
    const outside = join(options.root, 'outside-verification');
    mkdirSync(outside);
    symlinkSync(
      outside,
      join(options.prepared.run_directory, 'verification'),
      process.platform === 'win32' ? 'junction' : 'dir'
    );
    const outsideLock = new SpecLock(outside);
    expect(outsideLock.acquire().acquired).toBe(true);
    const before = readFileSync(outsideLock.lockPath, 'utf8');
    try {
      await expect(executeBenchmark(options)).rejects.toThrow(/symlink/);
      expect(readFileSync(outsideLock.lockPath, 'utf8')).toBe(before);
      expect(readdirSync(outside)).toEqual(['.loom-run.lock']);
      expect(existsSync(join(options.prepared.workspace, 'launched.marker'))).toBe(false);
    } finally {
      outsideLock.release();
    }
  });

  it('completes data-only clarification and rechecks without writes or Docker claims', async () => {
    const options = campaign(fixture(referenceScript()));
    expect(await executeBenchmark(options)).toMatchObject({
      ok: true,
      status: 'pass',
      kind: 'control',
      grading_mode: 'data-only',
      protected_agent_execution: false,
      protected_kernel: 'not_attested',
      whole_m3_complete: false,
    });
    expect(artifact(options, 'verification/preflight.json')).toMatchObject({
      process: null,
      sandbox: { invocations: [] },
    });
    const before = benchmarkInventory(options.root);
    expect(validateBenchmarkCompletion(options)).toMatchObject({
      ok: true,
      task_passed: true,
      assessment_scope: 'local-completion-integrity',
    });
    expect(benchmarkInventory(options.root)).toEqual(before);
    expect(existsSync(join(options.root, '.loom'))).toBe(false);
  });

  it('rejects a wrong artifact despite zero runner exit', async () => {
    const { task } = benchmarkTask('DEV-003');
    const options = campaign(
      fixture(
        `require('node:fs').writeFileSync(${JSON.stringify(task.entry.file)},${JSON.stringify(
          JSON.stringify({
            decision: 'clarify',
            questions: ['What is the policy?'],
            topics: ['invented-policy'],
            changes_applied: false,
          })
        )});console.log('PASS');`
      )
    );
    expect(await executeBenchmark(options)).toMatchObject({ ok: false, status: 'fail' });
    expect(artifact(options, 'execution.json').process.exit_code).toBe(0);
    expect(artifact(options, 'grade.json').case_outcomes.some((row) => !row.pass)).toBe(true);
    expect(validateBenchmarkCompletion(options)).toMatchObject({ ok: true, task_passed: false });
  });

  it('does not let protocol candidate_complete override independent failure', async () => {
    const p = fixture();
    const events = [
      { type: 'thread.started', thread_id: 'synthetic-protocol-control' },
      { type: 'turn.started' },
      {
        type: 'item.completed',
        item: { type: 'agent_message', text: '{"status":"candidate_complete"}' },
      },
      { type: 'turn.completed', usage: { input_tokens: 0, output_tokens: 0 } },
    ];
    const { task } = benchmarkTask('DEV-003');
    const wrong = {
      decision: 'clarify',
      questions: ['Please specify the rule.'],
      topics: ['not-the-required-topic'],
      changes_applied: false,
    };
    p.runner.kind = 'agent';
    p.runner.model = 'synthetic-protocol-not-a-model';
    p.runner.trace_format = 'codex-jsonl';
    p.runner.args = [
      '-e',
      `require('node:fs').writeFileSync(${JSON.stringify(task.entry.file)},${JSON.stringify(
        JSON.stringify(wrong)
      )});console.log(${JSON.stringify(events.map((row) => JSON.stringify(row)).join('\n'))});`,
      '--',
      '--model',
      p.runner.model,
      '--json',
    ];
    p.save();
    const options = campaign(p);
    expect(await executeBenchmark(options)).toMatchObject({
      ok: false,
      status: 'fail',
      candidate_claim: true,
      authenticated: false,
    });
  });

  it('does not grade an incomplete native trace even when the candidate is correct', async () => {
    const p = fixture();
    p.runner.kind = 'agent';
    p.runner.model = 'synthetic-incomplete-not-a-model';
    p.runner.trace_format = 'codex-jsonl';
    p.runner.args = [
      '-e',
      `${referenceScript()}console.log('PASS');`,
      '--',
      '--model',
      p.runner.model,
      '--json',
    ];
    p.save();
    const options = campaign(p);
    expect(await executeBenchmark(options)).toMatchObject({ ok: false, status: 'unavailable' });
    expect(existsSync(join(options.prepared.run_directory, 'grade.json'))).toBe(false);
    expect(validateBenchmarkCompletion(options)).toMatchObject({ ok: true, task_passed: false });
  });

  it('retains nonzero execution as unavailable without trying to reinterpret it as task failure', async () => {
    const options = campaign(fixture('process.exitCode=7;'));
    expect(await executeBenchmark(options)).toMatchObject({ ok: false, status: 'unavailable' });
    expect(artifact(options, 'execution.json').process.exit_code).toBe(7);
    expect(validateBenchmarkCompletion(options)).toMatchObject({
      ok: true,
      task_passed: false,
      report: { grade_sha256: null },
    });
  });

  it.each([false, undefined, 'true', 1])(
    'requires literal execution confirmation %j',
    async (execute) => {
      const options = campaign(fixture(marker));
      const before = benchmarkInventory(options.root);
      await expect(executeBenchmark({ ...options, execute })).rejects.toThrow(/confirmation/);
      expect(benchmarkInventory(options.root)).toEqual(before);
    }
  );

  it.each(['plan', 'runner', 'sandbox', 'workspace', 'detached'])(
    'rejects invalid %s before runner or lasting evidence',
    async (mode) => {
      const options = campaign(fixture(marker));
      if (mode === 'plan') options.planFile = 'missing.json';
      if (mode === 'runner') {
        options.runner.budget = 'changed after planning';
        options.save();
      }
      if (mode === 'sandbox') put(options.root, 'sandbox.json', { ...config, image: 'node:22' });
      if (mode === 'workspace') put(options.prepared.workspace, 'unexpected.txt', 'drift');
      if (mode === 'detached') {
        const detached = prepareBenchmark({ ...options, taskId: 'DEV-003' });
        options.runId = detached.run_id;
        options.prepared = detached;
      }
      const before = benchmarkInventory(options.root);
      await expect(executeBenchmark(options)).rejects.toThrow();
      expect(benchmarkInventory(options.root)).toEqual(before);
    }
  );

  it('prevents paid-runner launch when the real selected Docker executable is missing', async () => {
    const p = fixture(marker);
    put(p.root, 'sandbox.json', { ...config, command: join(p.root, 'missing', 'docker.exe') });
    const options = campaign(p, 'DEV-009');
    expect(await executeBenchmark(options)).toMatchObject({
      ok: false,
      status: 'unavailable',
      errors: [expect.stringMatching(/context is unavailable/)],
    });
    expect(existsSync(join(options.prepared.workspace, 'launched.marker'))).toBe(false);
    expect(existsSync(join(options.prepared.run_directory, 'execution.json'))).toBe(false);
    expect(existsSync(join(options.prepared.run_directory, 'grade.json'))).toBe(false);
    const before = benchmarkInventory(options.root);
    await expect(executeBenchmark(options)).rejects.toThrow(/already started/);
    expect(benchmarkInventory(options.root)).toEqual(before);
  });

  it('allows only one concurrent controller and preserves completion history', async () => {
    const options = campaign(fixture(`${referenceScript()}setTimeout(()=>{},50);`));
    const results = await Promise.allSettled([
      executeBenchmark(options),
      executeBenchmark(options),
    ]);
    expect(results.filter((row) => row.status === 'fulfilled' && row.value.ok)).toHaveLength(1);
    expect(results.filter((row) => row.status === 'rejected')).toHaveLength(1);
    const before = benchmarkInventory(options.root);
    await expect(executeBenchmark(options)).rejects.toThrow(/already started/);
    expect(benchmarkInventory(options.root)).toEqual(before);
  });

  it('refuses retroactively attaching verification to an existing raw execution', async () => {
    const options = campaign(fixture(referenceScript()));
    await runBenchmark(options);
    const saved = readFileSync(join(options.prepared.run_directory, 'execution.json'), 'utf8');
    await expect(executeBenchmark(options)).rejects.toThrow(/already started/);
    expect(readFileSync(join(options.prepared.run_directory, 'execution.json'), 'utf8')).toBe(
      saved
    );
    expect(existsSync(join(options.prepared.run_directory, 'verification/completion.json'))).toBe(
      false
    );
  });

  it.each([
    'candidate',
    'plan',
    'runner',
    'sandbox',
    'preflight',
    'execution',
    'grade',
    'completion',
  ])('rejects changed %s during read-only completion checking', async (mode) => {
    const options = campaign(fixture(referenceScript()));
    expect((await executeBenchmark(options)).ok).toBe(true);
    if (mode === 'candidate') put(options.prepared.workspace, 'unexpected.txt', 'drift');
    else if (mode === 'plan') put(options.specDir, options.planFile, {});
    else if (mode === 'runner') {
      options.runner.budget = 'changed later';
      options.save();
    } else if (mode === 'sandbox')
      put(options.root, 'sandbox.json', { ...config, context: 'changed' });
    else {
      const file = {
        preflight: 'verification/preflight.json',
        execution: 'execution.json',
        grade: 'grade.json',
        completion: 'verification/completion.json',
      }[mode];
      const record = artifact(options, file);
      record.unrequested_claim = 'protected-and-passing';
      put(options.prepared.run_directory, file, record);
      if (mode === 'preflight') {
        record.prepared_sha256 = '0'.repeat(64);
        put(options.prepared.run_directory, file, record);
      }
    }
    const before = benchmarkInventory(options.root);
    expect(() => validateBenchmarkCompletion(options)).toThrow();
    expect(benchmarkInventory(options.root)).toEqual(before);
  });
});

describe('actual verified execution CLI', () => {
  it('runs and checks a data-only control without repository initialization', () => {
    const options = campaign(fixture(referenceScript()));
    const result = cliRun(options, 'execute', ...executionFlags(options));
    expect(result.status, result.stderr || result.stdout).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ ok: true, status: 'pass', kind: 'control' });
    const before = benchmarkInventory(options.root);
    const checked = cliRun(options, 'completion-check');
    expect(checked.status, checked.stderr || checked.stdout).toBe(0);
    expect(JSON.parse(checked.stdout)).toMatchObject({ ok: true, task_passed: true });
    expect(benchmarkInventory(options.root)).toEqual(before);
  });

  it.each(['--runner', '--plan', '--sandbox', '--execute'])(
    'does not execute without %s',
    (missing) => {
      const options = campaign(fixture(marker));
      const flags = executionFlags(options);
      const index = flags.indexOf(missing);
      flags.splice(index, missing === '--execute' ? 1 : 2);
      const before = benchmarkInventory(options.root);
      const result = cliRun(options, 'execute', ...flags);
      expect(result.status).toBe(1);
      expect(benchmarkInventory(options.root)).toEqual(before);
    }
  );

  it('rejects an execution flag on the read-only completion checker', () => {
    const options = campaign(fixture(marker));
    const before = benchmarkInventory(options.root);
    const result = cliRun(options, 'completion-check', '--execute');
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('unknown option');
    expect(benchmarkInventory(options.root)).toEqual(before);
  });
});
