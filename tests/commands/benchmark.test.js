import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyBenchmarkReference, prepareBenchmark } from '../../src/core/benchmark-workspace.js';
import { planBenchmark } from '../../src/core/benchmark-report.js';
import { benchmarkProject } from '../helpers/benchmark-project.js';
import { desktopTranscript } from '../helpers/desktop-transcript.js';
import { put } from '../helpers/quality-project.js';
import { benchmarkInventory } from '../../src/core/benchmark-workspace.js';

const cli = fileURLToPath(new URL('../../bin/loom.js', import.meta.url));
const projects = [];
function fixture() {
  const p = benchmarkProject();
  projects.push(p);
  return p;
}
function run(p, ...args) {
  return spawnSync(process.execPath, [cli, 'benchmark', ...args, '--cwd', p.root], {
    encoding: 'utf8',
    windowsHide: true,
  });
}
afterEach(() => {
  for (const p of projects.splice(0))
    rmSync(p.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe('actual benchmark CLI boundaries', () => {
  it('inspects a saved Desktop transcript through the real CLI without any writes or raw text echo', () => {
    const p = fixture();
    put(p.specDir, 'evidence/desktop.jsonl', desktopTranscript());
    const before = benchmarkInventory(p.root);
    const result = run(
      p,
      'inspect-desktop',
      '--spec-dir',
      'specs/feature',
      '--transcript',
      'evidence/desktop.jsonl',
      '--model',
      'control-model',
      '--provider',
      'control-provider'
    );
    expect(result.status, result.stderr || result.stdout).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      ok: true,
      host_started: false,
      genuine_model_calls_requested: 0,
      campaign_attached: false,
      evidence: { native_completion: true, tools_observed: 0 },
    });
    expect(result.stdout).not.toContain('PRIVATE_CONTROL');
    expect(benchmarkInventory(p.root)).toEqual(before);
    expect(existsSync(join(p.root, '.loom'))).toBe(false);
  });

  it('returns nonzero JSON for an incomplete Desktop transcript rather than a passing report', () => {
    const p = fixture();
    const text = desktopTranscript().trim().split('\n').slice(0, -1).join('\n');
    put(p.specDir, 'desktop.jsonl', text);
    const result = run(
      p,
      'inspect-desktop',
      '--spec-dir',
      'specs/feature',
      '--transcript',
      'desktop.jsonl',
      '--model',
      'control-model',
      '--provider',
      'control-provider'
    );
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({
      ok: false,
      evidence: { native_completion: false },
    });
    expect(readFileSync(join(p.specDir, 'desktop.jsonl'), 'utf8')).toBe(text);
  });

  it.each(['--execute', '--runner', '--plan'])(
    'refuses Desktop inspection option %s before dispatch',
    (flag) => {
      const p = fixture(),
        before = benchmarkInventory(p.root);
      const result = run(
        p,
        'inspect-desktop',
        '--spec-dir',
        'specs/feature',
        '--transcript',
        'not-read.jsonl',
        '--model',
        'control-model',
        '--provider',
        'control-provider',
        flag
      );
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('unknown option');
      expect(benchmarkInventory(p.root)).toEqual(before);
    }
  );

  it.each(['--spec-dir', '--transcript', '--model', '--provider'])(
    'requires Desktop flag %s',
    (missing) => {
      const p = fixture();
      const flags = {
        '--spec-dir': 'specs/feature',
        '--transcript': 'not-read.jsonl',
        '--model': 'control-model',
        '--provider': 'control-provider',
      };
      const args = Object.entries(flags)
        .filter(([flag]) => flag !== missing)
        .flat();
      const result = run(p, 'inspect-desktop', ...args);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(missing);
    }
  );

  it('documents the offline command without offering execution or output-overwrite flags', () => {
    const p = fixture(),
      result = run(p, 'inspect-desktop', '--help');
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('--transcript');
    expect(result.stdout).not.toContain('--execute');
    expect(result.stdout).not.toContain('--output');
  });

  it('also rejects execution when the exported dispatcher is called directly', () => {
    const p = fixture(),
      before = benchmarkInventory(p.root);
    const module = new URL('../../src/commands/benchmark.js', import.meta.url).href;
    const options = { cwd: p.root, specDir: 'specs/feature', execute: true };
    const result = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import command from ${JSON.stringify(module)}; await command('inspect-desktop', ${JSON.stringify(options)});`,
      ],
      { encoding: 'utf8', windowsHide: true, timeout: 20000 }
    );
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stdout).errors.join()).toContain('does not accept execution');
    expect(benchmarkInventory(p.root)).toEqual(before);
  });

  it('inspects 30 task inputs without exposing reference changes or running an agent', () => {
    const p = fixture(),
      result = run(p, 'inspect');
    expect(result.status, result.stderr).toBe(0);
    const value = JSON.parse(result.stdout);
    expect(value).toMatchObject({
      development_tasks: 30,
      holdout_tasks: 6,
      holdout_excluded: true,
      executed: false,
    });
    expect(value.tasks).toHaveLength(30);
    const task = run(p, 'inspect', '--task', 'DEV-001');
    expect(task.status).toBe(0);
    expect(task.stdout).not.toContain('reference_files');
    expect(task.stdout).not.toContain('NotAnEmail');
  });

  it('prepares and actually grades a known reference without repository initialization', () => {
    const p = fixture();
    const prepared = run(p, 'prepare', '--spec-dir', 'specs/feature', '--task', 'DEV-001');
    expect(prepared.status, prepared.stdout).toBe(0);
    const value = JSON.parse(prepared.stdout);
    expect(run(p, 'grade', '--spec-dir', 'specs/feature', '--run', value.run_id).status).toBe(1);
    applyBenchmarkReference({ ...p, runId: value.run_id });
    const grade = run(p, 'grade', '--spec-dir', 'specs/feature', '--run', value.run_id);
    expect(grade.status, grade.stdout).toBe(0);
    expect(JSON.parse(grade.stdout).grade.verdict).toBe('pass');
    expect(existsSync(join(p.root, '.loom'))).toBe(false);
  });

  it('reports an empty scheduled campaign as insufficient with a nonzero exit', () => {
    const p = fixture();
    const planned = run(p, 'plan', '--spec-dir', 'specs/feature', '--runner', p.runnerFile);
    expect(planned.status, planned.stdout).toBe(0);
    const value = JSON.parse(planned.stdout);
    expect(value.planned_attempts).toBe(270);
    const report = run(p, 'report', '--spec-dir', 'specs/feature', '--plan', value.plan_file);
    expect(report.status).toBe(1);
    expect(JSON.parse(report.stdout)).toMatchObject({
      status: 'insufficient_evidence',
      missing_attempts: 270,
      whole_m3_complete: false,
    });
  });

  it('plans and prepares a bounded campaign through the real CLI without executing a runner', () => {
    const p = fixture();
    const planned = run(
      p,
      'plan',
      '--spec-dir',
      'specs/feature',
      '--runner',
      p.runnerFile,
      '--tasks',
      'DEV-009',
      '--repetitions',
      '1'
    );
    expect(planned.status, planned.stdout).toBe(0);
    const value = JSON.parse(planned.stdout);
    expect(value).toMatchObject({
      planned_attempts: 3,
      tasks: 1,
      task_selection: ['DEV-009'],
      executed: false,
    });
    const prepared = run(
      p,
      'prepare',
      '--spec-dir',
      'specs/feature',
      '--plan',
      value.plan_file,
      '--task',
      'DEV-009',
      '--variant',
      'baseline'
    );
    expect(prepared.status, prepared.stdout).toBe(0);
    const ready = JSON.parse(prepared.stdout);
    expect(
      JSON.parse(readFileSync(join(ready.run_directory, 'prepared.json'), 'utf8')).plan_sha256
    ).toBe(value.plan_sha256);
    expect(existsSync(join(ready.run_directory, 'execution.json'))).toBe(false);
    const report = run(p, 'report', '--spec-dir', 'specs/feature', '--plan', value.plan_file);
    expect(report.status).toBe(1);
    expect(JSON.parse(report.stdout)).toMatchObject({
      task_selection: ['DEV-009'],
      missing_attempts: 2,
      declared_agent_attempts: 0,
      whole_m3_complete: false,
    });
    expect(existsSync(join(p.root, '.loom'))).toBe(false);
  });

  it('canonicalizes multiple CLI task IDs and preserves default repetitions', () => {
    const p = fixture();
    const planned = run(
      p,
      'plan',
      '--spec-dir',
      'specs/feature',
      '--runner',
      p.runnerFile,
      '--tasks',
      'DEV-018',
      'DEV-003',
      'DEV-009'
    );
    expect(planned.status, planned.stdout).toBe(0);
    expect(JSON.parse(planned.stdout)).toMatchObject({
      task_selection: ['DEV-003', 'DEV-009', 'DEV-018'],
      planned_attempts: 27,
    });
  });

  it.each(
    [
      ['--tasks', 'DEV-009', 'DEV-009'],
      ['--tasks', 'unknown'],
      ['--tasks', 'HOLD-001'],
      ['--tasks'],
      ['--execute'],
    ].map((flags) => ({ flags }))
  )('refuses invalid planning flags $flags before writing a plan', ({ flags }) => {
    const p = fixture(),
      before = benchmarkInventory(p.root);
    const planned = run(
      p,
      'plan',
      '--spec-dir',
      'specs/feature',
      '--runner',
      p.runnerFile,
      ...flags
    );
    expect(planned.status).toBe(1);
    expect(benchmarkInventory(p.root)).toEqual(before);
  });

  it.each(
    [
      ['--task', 'DEV-001'],
      ['--task', 'DEV-009', '--repetition', '2'],
    ].map((flags) => ({ flags }))
  )(
    'refuses preparation outside the selected matrix $flags without creating a workspace',
    ({ flags }) => {
      const p = fixture();
      const planned = JSON.parse(
        run(
          p,
          'plan',
          '--spec-dir',
          'specs/feature',
          '--runner',
          p.runnerFile,
          '--tasks',
          'DEV-009',
          '--repetitions',
          '1'
        ).stdout
      );
      const before = benchmarkInventory(p.root);
      const rejected = run(
        p,
        'prepare',
        '--spec-dir',
        'specs/feature',
        '--plan',
        planned.plan_file,
        ...flags
      );
      expect(rejected.status).toBe(1);
      expect(JSON.parse(rejected.stdout).errors.join()).toContain('not in the frozen plan');
      expect(benchmarkInventory(p.root)).toEqual(before);
    }
  );

  it('retains a separate explicit holdout gate on plan-bound preparation', () => {
    const p = fixture();
    const planned = run(
      p,
      'plan',
      '--spec-dir',
      'specs/feature',
      '--runner',
      p.runnerFile,
      '--tasks',
      'HOLD-001',
      '--include-holdout',
      '--repetitions',
      '1'
    );
    expect(planned.status, planned.stdout).toBe(0);
    const plan = JSON.parse(planned.stdout);
    const before = benchmarkInventory(p.root);
    const args = [
      'prepare',
      '--spec-dir',
      'specs/feature',
      '--plan',
      plan.plan_file,
      '--task',
      'HOLD-001',
    ];
    const rejected = run(p, ...args);
    expect(rejected.status).toBe(1);
    expect(benchmarkInventory(p.root)).toEqual(before);
    expect(run(p, ...args, '--include-holdout').status).toBe(0);
  });

  it('will not run a supplied command without explicit execution confirmation', () => {
    const p = fixture();
    const prepared = JSON.parse(
      run(p, 'prepare', '--spec-dir', 'specs/feature', '--task', 'DEV-001').stdout
    );
    const rejected = run(
      p,
      'run',
      '--spec-dir',
      'specs/feature',
      '--run',
      prepared.run_id,
      '--runner',
      p.runnerFile
    );
    expect(rejected.status).toBe(1);
    const actual = run(
      p,
      'run',
      '--spec-dir',
      'specs/feature',
      '--run',
      prepared.run_id,
      '--runner',
      p.runnerFile,
      '--execute'
    );
    expect(actual.status, actual.stdout).toBe(0);
    expect(JSON.parse(actual.stdout).kind).toBe('control');
  });

  it.each(['missing-plan', 'wrong-plan', 'changed-budget', 'detached', 'outside-cell'])(
    'refuses actual CLI execution with %s before any runner effect',
    (mode) => {
      const p = fixture();
      p.runner.args = ['-e', "require('node:fs').writeFileSync('launched.marker','control-only');"];
      p.save();
      const plan = planBenchmark({ ...p, taskIds: ['DEV-003'], repetitions: 1 });
      const prepared = prepareBenchmark({
        ...p,
        taskId: mode === 'outside-cell' ? 'DEV-009' : 'DEV-003',
        ...(mode === 'detached' ? {} : { planSha256: plan.plan_sha256 }),
      });
      if (mode === 'changed-budget') {
        p.runner.budget = 'different post-plan budget';
        p.save();
      }
      const before = benchmarkInventory(p.root);
      const args = [
        'run',
        '--spec-dir',
        'specs/feature',
        '--run',
        prepared.run_id,
        '--runner',
        p.runnerFile,
        '--execute',
      ];
      if (mode !== 'missing-plan')
        args.push('--plan', mode === 'wrong-plan' ? 'evidence/missing-plan.json' : plan.plan_file);
      const result = run(p, ...args);
      expect(result.status, result.stdout).toBe(1);
      expect(JSON.parse(result.stdout).ok).toBe(false);
      expect(benchmarkInventory(p.root)).toEqual(before);
      expect(existsSync(join(prepared.workspace, 'launched.marker'))).toBe(false);
      expect(existsSync(join(prepared.run_directory, 'execution.json'))).toBe(false);
    }
  );

  it('executes a plan-bound local control through the actual CLI with its explicit plan reference', () => {
    const p = fixture(),
      plan = planBenchmark({ ...p, taskIds: ['DEV-003'], repetitions: 1 });
    const prepared = prepareBenchmark({ ...p, taskId: 'DEV-003', planSha256: plan.plan_sha256 });
    const result = run(
      p,
      'run',
      '--spec-dir',
      'specs/feature',
      '--run',
      prepared.run_id,
      '--runner',
      p.runnerFile,
      '--plan',
      plan.plan_file,
      '--execute'
    );
    expect(result.status, result.stdout).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      ok: true,
      kind: 'control',
      authenticated: false,
    });
    const record = JSON.parse(readFileSync(join(prepared.run_directory, 'execution.json'), 'utf8'));
    expect(record.plan_file).toBe(plan.plan_file);
    expect(record.inputs_current).toBe(true);
  });

  it('accepts explicit grading sandbox selection and fails closed on a missing declaration', () => {
    const p = fixture();
    const prepared = JSON.parse(
      run(p, 'prepare', '--spec-dir', 'specs/feature', '--task', 'DEV-001').stdout
    );
    const result = run(
      p,
      'grade',
      '--spec-dir',
      'specs/feature',
      '--run',
      prepared.run_id,
      '--sandbox',
      'missing.json'
    );
    expect(result.status).toBe(1);
    const value = JSON.parse(result.stdout);
    expect(value.grading_mode).toBe('docker-snapshot');
    expect(value.grade.verdict).toBe('unavailable');
    expect(value.grade.invocation).toBeNull();
  });

  it('rejects an invalid controls declaration before preparing the campaign', () => {
    const p = fixture();
    const result = run(p, 'controls', '--spec-dir', 'specs/feature', '--sandbox', 'missing.json');
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stdout).ok).toBe(false);
    expect(existsSync(join(p.specDir, 'evidence/benchmark-runs'))).toBe(false);
  });

  it('requires exact recovery selection and exposes destructive execution as explicit opt-in', () => {
    const p = fixture();
    const help = run(p, 'recover', '--help');
    expect(help.status, help.stderr).toBe(0);
    expect(help.stdout).toContain('--session <uuid>');
    expect(help.stdout).toContain('--execute');
    const missing = run(p, 'recover', '--spec-dir', 'specs/feature');
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain('--run');
    const invalid = run(
      p,
      'recover',
      '--spec-dir',
      'specs/feature',
      '--run',
      'outside',
      '--session',
      'invalid',
      '--sandbox',
      'missing.json',
      '--execute'
    );
    expect(invalid.status).toBe(1);
    expect(JSON.parse(invalid.stdout).errors.join()).toMatch(/Invalid benchmark recovery/);
    expect(existsSync(join(p.root, '.loom'))).toBe(false);
  });

  it('publishes an insufficient diagnosis and checks its integrity without claiming policy readiness', () => {
    const p = fixture();
    const plan = JSON.parse(
      run(p, 'plan', '--spec-dir', 'specs/feature', '--runner', p.runnerFile).stdout
    );
    const diagnosed = run(p, 'diagnose', '--spec-dir', 'specs/feature', '--plan', plan.plan_file);
    expect(diagnosed.status).toBe(1);
    const value = JSON.parse(diagnosed.stdout);
    expect(value.status).toBe('insufficient_evidence');
    expect(value.data.sources[0].counts.missing).toBe(270);
    const checked = run(
      p,
      'diagnosis-check',
      '--spec-dir',
      'specs/feature',
      '--diagnosis',
      value.diagnosis_file
    );
    expect(checked.status, checked.stdout).toBe(0);
    expect(JSON.parse(checked.stdout)).toMatchObject({
      ok: true,
      policy_ready: false,
      authenticated: false,
    });
    expect(existsSync(join(p.root, '.loom'))).toBe(false);
  });

  it.each(
    [
      ['prepare', '--spec-dir', 'specs/feature', '--task', 'HOLD-001'],
      ['prepare', '--spec-dir', 'specs/feature', '--task', 'unknown'],
      ['prepare', '--spec-dir', '../outside', '--task', 'DEV-001'],
      ['prepare', '--spec-dir', 'specs/feature', '--task', 'DEV-001', '--variant', 'invalid'],
      ['plan', '--spec-dir', 'specs/feature', '--runner', 'missing.json'],
      ['grade', '--spec-dir', 'specs/feature', '--run', '../../outside'],
    ].map((args) => ({ args }))
  )('returns nonzero for invalid or excluded input $args', ({ args }) => {
    const p = fixture();
    expect(run(p, ...args).status).not.toBe(0);
  });
});
