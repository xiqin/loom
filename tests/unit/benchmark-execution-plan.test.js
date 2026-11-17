import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  planBenchmark,
  readBenchmarkPlan,
  reportBenchmark,
} from '../../src/core/benchmark-report.js';
import { planBenchmark as sharedPlanner } from '../../src/core/benchmark-plan.js';
import {
  benchmarkInventory,
  prepareBenchmark,
  readPreparedBenchmark,
} from '../../src/core/benchmark-workspace.js';
import { runBenchmark, validateBenchmarkExecution } from '../../src/core/benchmark-runner.js';
import { benchmarkProject } from '../helpers/benchmark-project.js';
import { put } from '../helpers/quality-project.js';

const projects = [];
const MARKER = "require('node:fs').appendFileSync('launched.marker','control-only\\n');";
function fixture(script = MARKER) {
  const p = benchmarkProject(script);
  projects.push(p);
  return p;
}
function campaign(p, extra = {}) {
  const plan = planBenchmark({ ...p, taskIds: ['DEV-003'], repetitions: 1, ...extra });
  const prepared = prepareBenchmark({
    ...p,
    taskId: 'DEV-003',
    variant: 'concise',
    planSha256: plan.plan_sha256,
  });
  return { plan, prepared };
}
function options(p, plan, prepared) {
  return { ...p, runId: prepared.run_id, planFile: plan.plan_file, execute: true };
}
function assertNotLaunched(prepared, before) {
  expect(existsSync(join(prepared.workspace, 'launched.marker'))).toBe(false);
  expect(existsSync(join(prepared.run_directory, 'execution.json'))).toBe(false);
  expect(existsSync(join(prepared.run_directory, '.loom-run.lock'))).toBe(false);
  expect(benchmarkInventory(prepared.run_directory)).toEqual(before);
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

describe('pre-launch frozen campaign checks through the real execution API', () => {
  it('keeps the existing planner export and records a matching plan before executing once', async () => {
    expect(planBenchmark).toBe(sharedPlanner);
    const p = fixture(),
      { plan, prepared } = campaign(p);
    expect(await runBenchmark(options(p, plan, prepared))).toMatchObject({
      ok: true,
      kind: 'control',
    });
    expect(readFileSync(join(prepared.workspace, 'launched.marker'), 'utf8')).toBe(
      'control-only\n'
    );
    const checked = validateBenchmarkExecution({ ...p, runId: prepared.run_id });
    expect(checked.execution.plan_file).toBe(plan.plan_file);
    expect(checked.execution.inputs_current).toBe(true);
    expect(reportBenchmark({ ...p, planFile: plan.plan_file })).toMatchObject({
      ok: false,
      control_attempts: 1,
      declared_agent_attempts: 0,
      whole_m3_complete: false,
    });
    await expect(runBenchmark(options(p, plan, prepared))).rejects.toThrow(/already executed/);
    expect(readFileSync(join(prepared.workspace, 'launched.marker'), 'utf8')).toBe(
      'control-only\n'
    );
  });

  it('keeps overlapping bound requests from starting the same attempt twice', async () => {
    const p = fixture(`${MARKER}setTimeout(()=>{},100);`),
      { plan, prepared } = campaign(p);
    const results = await Promise.allSettled([
      runBenchmark(options(p, plan, prepared)),
      runBenchmark(options(p, plan, prepared)),
    ]);
    expect(results.filter((row) => row.status === 'fulfilled' && row.value.ok)).toHaveLength(1);
    expect(results.filter((row) => row.status === 'rejected')).toHaveLength(1);
    expect(readFileSync(join(prepared.workspace, 'launched.marker'), 'utf8')).toBe(
      'control-only\n'
    );
    expect(existsSync(join(prepared.run_directory, '.loom-run.lock'))).toBe(false);
  });

  it.each([undefined, '', null, 42])(
    'refuses a bound execution without a usable plan file %j',
    async (planFile) => {
      const p = fixture(),
        { plan, prepared } = campaign(p);
      const before = benchmarkInventory(prepared.run_directory);
      await expect(runBenchmark({ ...options(p, plan, prepared), planFile })).rejects.toThrow(
        /explicit plan file/
      );
      assertNotLaunched(prepared, before);
    }
  );

  it.each(['missing', 'traversal', 'absolute', 'malformed', 'wrong-plan', 'candidate-owned'])(
    'refuses a %s plan before process or evidence creation',
    async (mode) => {
      const p = fixture(),
        { plan, prepared } = campaign(p);
      let planFile = plan.plan_file;
      if (mode === 'missing') planFile = 'evidence/missing-plan.json';
      if (mode === 'traversal') planFile = '../outside.json';
      if (mode === 'absolute') planFile = join(p.specDir, plan.plan_file);
      if (mode === 'malformed') {
        put(p.specDir, 'evidence/malformed.json', '{');
        planFile = 'evidence/malformed.json';
      }
      if (mode === 'wrong-plan')
        planFile = planBenchmark({ ...p, taskIds: ['DEV-009'], repetitions: 1 }).plan_file;
      if (mode === 'candidate-owned') {
        planFile = `evidence/benchmark-runs/${prepared.run_id}/workspace/candidate-plan.json`;
        put(p.specDir, planFile, p.json(plan.plan_file));
      }
      const before = benchmarkInventory(prepared.run_directory);
      await expect(runBenchmark({ ...options(p, plan, prepared), planFile })).rejects.toThrow();
      assertNotLaunched(prepared, before);
    }
  );

  it.each([
    ['budget', 'changed budget'],
    ['model', 'changed control model label'],
    ['isolation', 'external-sandbox-declared'],
    ['timeout_ms', 12000],
    ['command', 'missing-runner-must-not-be-started'],
    ['args', ['-e', `${MARKER}console.log('changed argv');`]],
  ])(
    'refuses changed %s at the original frozen declaration before launch',
    async (field, value) => {
      const p = fixture(),
        { plan, prepared } = campaign(p);
      p.runner[field] = value;
      p.save();
      const before = benchmarkInventory(prepared.run_directory);
      await expect(runBenchmark(options(p, plan, prepared))).rejects.toThrow(/stale/);
      assertNotLaunched(prepared, before);
    }
  );

  it('refuses a different valid runner even when the frozen runner file is still current', async () => {
    const p = fixture(),
      { plan, prepared } = campaign(p);
    put(p.root, 'other-runner.json', { ...p.runner, budget: 'different valid runner budget' });
    const before = benchmarkInventory(prepared.run_directory);
    await expect(
      runBenchmark({
        ...options(p, plan, prepared),
        runnerFile: 'other-runner.json',
      })
    ).rejects.toThrow(/Runner\/model\/budget.*frozen benchmark plan/);
    assertNotLaunched(prepared, before);
  });

  it('refuses a changed frozen schedule before launching a valid runner', async () => {
    const p = fixture(),
      { plan, prepared } = campaign(p);
    const record = p.json(plan.plan_file);
    record.cells.pop();
    put(p.specDir, plan.plan_file, record);
    const before = benchmarkInventory(prepared.run_directory);
    await expect(runBenchmark(options(p, plan, prepared))).rejects.toThrow(/stale/);
    assertNotLaunched(prepared, before);
  });

  it.each([
    { taskId: 'DEV-009' },
    { taskId: 'DEV-003', repetition: 2 },
    { taskId: 'HOLD-001', includeHoldout: true },
    { taskId: 'DEV-003', planSha256: '0'.repeat(64) },
  ])('rejects a directly prepared out-of-plan identity $taskId/$repetition', async (extra) => {
    const p = fixture();
    const plan = planBenchmark({ ...p, taskIds: ['DEV-003'], repetitions: 1 });
    const prepared = prepareBenchmark({ ...p, planSha256: plan.plan_sha256, ...extra });
    const before = benchmarkInventory(prepared.run_directory);
    await expect(runBenchmark(options(p, plan, prepared))).rejects.toThrow(
      /frozen benchmark plan|frozen plan digest/
    );
    assertNotLaunched(prepared, before);
  });

  it.each(['split', 'variant'])('refuses corrupted prepared %s before launch', async (field) => {
    const p = fixture(),
      { plan, prepared } = campaign(p);
    const path = `evidence/benchmark-runs/${prepared.run_id}/prepared.json`;
    const record = p.json(path);
    record[field] = field === 'split' ? 'holdout' : 'not-a-variant';
    put(p.specDir, path, record);
    const before = benchmarkInventory(prepared.run_directory);
    await expect(runBenchmark(options(p, plan, prepared))).rejects.toThrow();
    assertNotLaunched(prepared, before);
  });
});

describe('current execution bindings and detached compatibility', () => {
  it.each(['delete-plan', 'edit-plan', 'edit-runner'])(
    'retains an unavailable execution when its actual control performs %s',
    async (mode) => {
      const p = fixture();
      const evidence = JSON.stringify(join(p.specDir, 'evidence'));
      const runner = JSON.stringify(join(p.root, p.runnerFile));
      p.runner.args = [
        '-e',
        [
          MARKER,
          "const fs=require('node:fs'),path=require('node:path');",
          `const file=path.join(${evidence},fs.readdirSync(${evidence}).find(name=>name.startsWith('benchmark-plan-')));`,
          `if(${JSON.stringify(mode)}==='delete-plan') fs.unlinkSync(file);`,
          'else {',
          `const target=${JSON.stringify(mode)}==='edit-runner'?${runner}:file;`,
          "const value=JSON.parse(fs.readFileSync(target,'utf8'));",
          `if(${JSON.stringify(mode)}==='edit-runner') value.budget='changed during the control';`,
          'else value.cells.pop();',
          'fs.writeFileSync(target,JSON.stringify(value));',
          '}',
        ].join(' '),
      ];
      p.save();
      const { plan, prepared } = campaign(p);
      expect(await runBenchmark(options(p, plan, prepared))).toMatchObject({ ok: false });
      expect(existsSync(join(prepared.workspace, 'launched.marker'))).toBe(true);
      const record = p.json(`evidence/benchmark-runs/${prepared.run_id}/execution.json`);
      expect(record).toMatchObject({ inputs_current: false, plan_file: plan.plan_file });
      expect(record.errors.length).toBeGreaterThan(0);
      expect(() => validateBenchmarkExecution({ ...p, runId: prepared.run_id })).toThrow();
      expect(existsSync(join(prepared.run_directory, '.loom-run.lock'))).toBe(false);
    }
  );

  it.each(['missing-reference', 'wrong-reference', 'changed-runner-hash', 'changed-runner-view'])(
    'rejects saved bound execution %s without rerunning it',
    async (mode) => {
      const p = fixture(),
        { plan, prepared } = campaign(p);
      await runBenchmark(options(p, plan, prepared));
      const file = `evidence/benchmark-runs/${prepared.run_id}/execution.json`;
      const record = p.json(file);
      if (mode === 'missing-reference') delete record.plan_file;
      if (mode === 'wrong-reference') record.plan_file = 'evidence/missing-plan.json';
      if (mode === 'changed-runner-hash') record.runner_sha256 = '0'.repeat(64);
      if (mode === 'changed-runner-view') record.runner.budget = 'altered saved view';
      put(p.specDir, file, record);
      expect(() => validateBenchmarkExecution({ ...p, runId: prepared.run_id })).toThrow();
      expect(reportBenchmark({ ...p, planFile: plan.plan_file })).toMatchObject({
        ok: false,
        declared_agent_attempts: 0,
        control_attempts: 0,
      });
      expect(readFileSync(join(prepared.workspace, 'launched.marker'), 'utf8')).toBe(
        'control-only\n'
      );
    }
  );

  it('keeps detached explicit execution available without adding campaign membership', async () => {
    const p = fixture();
    const prepared = prepareBenchmark({ ...p, taskId: 'DEV-003' });
    await expect(runBenchmark({ ...p, runId: prepared.run_id })).rejects.toThrow(/confirmation/);
    expect(await runBenchmark({ ...p, runId: prepared.run_id, execute: true })).toMatchObject({
      ok: true,
      kind: 'control',
    });
    const checked = validateBenchmarkExecution({ ...p, runId: prepared.run_id });
    expect(Object.hasOwn(checked.execution, 'plan_file')).toBe(false);
    expect(readPreparedBenchmark({ ...p, runId: prepared.run_id }).prepared.plan_sha256).toBeNull();
  });

  it('refuses attaching a detached preparation at execution without modifying it', async () => {
    const p = fixture(),
      plan = planBenchmark({ ...p, taskIds: ['DEV-003'], repetitions: 1 });
    const prepared = prepareBenchmark({ ...p, taskId: 'DEV-003' });
    const before = benchmarkInventory(prepared.run_directory);
    await expect(runBenchmark(options(p, plan, prepared))).rejects.toThrow(
      /detached.*cannot receive a plan/
    );
    assertNotLaunched(prepared, before);
  });

  it('rejects a saved plan reference added to an actual detached execution', async () => {
    const p = fixture(),
      plan = planBenchmark({ ...p, taskIds: ['DEV-003'], repetitions: 1 });
    const prepared = prepareBenchmark({ ...p, taskId: 'DEV-003' });
    await runBenchmark({ ...p, runId: prepared.run_id, execute: true });
    const file = `evidence/benchmark-runs/${prepared.run_id}/execution.json`;
    put(p.specDir, file, { ...p.json(file), plan_file: plan.plan_file });
    expect(() => validateBenchmarkExecution({ ...p, runId: prepared.run_id })).toThrow(/detached/);
  });

  it('continues to accept no-selector full plans through the old reader export', () => {
    const p = fixture(),
      plan = planBenchmark(p);
    expect(readBenchmarkPlan({ ...p, planFile: plan.plan_file }).plan.cells).toHaveLength(270);
  });
});
