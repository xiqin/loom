import { afterEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { loadBenchmarkSuite } from '../../src/core/benchmark-corpus.js';
import {
  benchmarkVariantMetrics,
  planBenchmark,
  readBenchmarkPlan,
  reportBenchmark,
} from '../../src/core/benchmark-report.js';
import { benchmarkInventory, prepareBenchmark } from '../../src/core/benchmark-workspace.js';
import { runBenchmark } from '../../src/core/benchmark-runner.js';
import { benchmarkProject } from '../helpers/benchmark-project.js';
import { put } from '../helpers/quality-project.js';

const projects = [];
function fixture() {
  const p = benchmarkProject();
  projects.push(p);
  return p;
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

describe('explicit task selection through the production planner and reader', () => {
  it('freezes exactly three variants of one selected task without executing anything', () => {
    const p = fixture();
    const result = planBenchmark({ ...p, taskIds: ['DEV-009'], repetitions: 1 });
    expect(result).toMatchObject({
      ok: true,
      planned_attempts: 3,
      tasks: 1,
      repetitions: 1,
      task_selection: ['DEV-009'],
      executed: false,
    });
    const { plan, sha256 } = readBenchmarkPlan({ ...p, planFile: result.plan_file });
    expect(sha256).toBe(result.plan_sha256);
    expect(plan).toMatchObject({
      schema_version: 1,
      task_ids: ['DEV-009'],
      include_holdout: false,
    });
    expect(plan.cells).toEqual(
      ['baseline', 'concise', 'kernel'].map((variant) => ({
        task_id: 'DEV-009',
        split: 'development',
        variant,
        repetition: 1,
      }))
    );
    expect(existsSync(join(p.specDir, 'evidence/benchmark-runs'))).toBe(false);
    expect(existsSync(join(p.root, '.loom'))).toBe(false);
  });

  it('canonicalizes task order without changing the complete per-task repetition matrix', () => {
    const p = fixture();
    const result = planBenchmark({
      ...p,
      taskIds: ['DEV-018', 'DEV-003', 'DEV-009'],
      repetitions: 2,
    });
    const ordered = planBenchmark({
      ...p,
      taskIds: ['DEV-003', 'DEV-009', 'DEV-018'],
      repetitions: 2,
    });
    expect(result.plan_sha256).toBe(ordered.plan_sha256);
    const { plan } = readBenchmarkPlan({ ...p, planFile: result.plan_file });
    expect(plan.task_ids).toEqual(['DEV-003', 'DEV-009', 'DEV-018']);
    expect(plan.cells).toEqual(
      ['DEV-003', 'DEV-009', 'DEV-018'].flatMap((task_id) =>
        ['baseline', 'concise', 'kernel'].flatMap((variant) =>
          [1, 2].map((repetition) => ({
            task_id,
            split: 'development',
            variant,
            repetition,
          }))
        )
      )
    );
  });

  it.each([1, 100])('retains the supported repetition boundary %i', (repetitions) => {
    const p = fixture(),
      result = planBenchmark({ ...p, taskIds: ['DEV-009'], repetitions });
    expect(result.planned_attempts).toBe(3 * repetitions);
    expect(
      readBenchmarkPlan({ ...p, planFile: result.plan_file }).plan.cells.at(-1).repetition
    ).toBe(repetitions);
  });

  it.each([false, true])(
    'keeps no-selector version-1 plans compatible with includeHoldout=%s',
    (includeHoldout) => {
      const p = fixture(),
        result = planBenchmark({ ...p, includeHoldout });
      const { plan } = readBenchmarkPlan({ ...p, planFile: result.plan_file });
      expect(Object.hasOwn(plan, 'task_ids')).toBe(false);
      expect(plan.schema_version).toBe(1);
      expect(result).toMatchObject({
        task_selection: null,
        tasks: includeHoldout ? 36 : 30,
        planned_attempts: includeHoldout ? 324 : 270,
      });
      expect(reportBenchmark({ ...p, planFile: result.plan_file }).task_selection).toBeNull();
    }
  );

  it('retains default repetitions and accepts an explicit selection of every enabled task', () => {
    const p = fixture();
    const taskIds = loadBenchmarkSuite().development.corpus.tasks.map((task) => task.id);
    const selected = planBenchmark({ ...p, taskIds });
    const full = planBenchmark(p);
    const read = (value) => readBenchmarkPlan({ ...p, planFile: value.plan_file }).plan;
    expect(read(selected).cells).toEqual(read(full).cells);
    expect(selected.planned_attempts).toBe(270);
    expect(selected.task_selection).toEqual(taskIds);
  });

  it('requires explicit holdout inclusion even for a selected holdout-only campaign', () => {
    const p = fixture();
    const result = planBenchmark({
      ...p,
      taskIds: ['HOLD-001'],
      includeHoldout: true,
      repetitions: 1,
    });
    const { plan } = readBenchmarkPlan({ ...p, planFile: result.plan_file });
    expect(plan.cells).toHaveLength(3);
    expect(
      plan.cells.every((cell) => cell.task_id === 'HOLD-001' && cell.split === 'holdout')
    ).toBe(true);
  });

  it('canonicalizes mixed development and explicitly enabled holdout tasks in corpus order', () => {
    const p = fixture();
    const result = planBenchmark({
      ...p,
      taskIds: ['HOLD-001', 'DEV-009'],
      includeHoldout: true,
      repetitions: 1,
    });
    const { plan } = readBenchmarkPlan({ ...p, planFile: result.plan_file });
    expect(plan.task_ids).toEqual(['DEV-009', 'HOLD-001']);
    expect(plan.cells.map((cell) => cell.split)).toEqual([
      'development',
      'development',
      'development',
      'holdout',
      'holdout',
      'holdout',
    ]);
  });
});

describe('invalid task selections and frozen schedule integrity', () => {
  it.each(
    [
      [],
      null,
      'DEV-009',
      {},
      [null],
      [1],
      [''],
      [' '],
      ['DEV-009', 'DEV-009'],
      ['DEV-999'],
      ['HOLD-001'],
      [' DEV-009'],
      ['DEV-009\n'],
      ['DEV-009', 'unknown'],
    ].map((taskIds) => ({ taskIds }))
  )('refuses selection $taskIds without writing any plan or workspace', ({ taskIds }) => {
    const p = fixture(),
      before = benchmarkInventory(p.root);
    expect(() => planBenchmark({ ...p, taskIds })).toThrow();
    expect(benchmarkInventory(p.root)).toEqual(before);
  });

  it.each([null, 'true', 1])(
    'refuses non-boolean holdout declaration %j without writes',
    (includeHoldout) => {
      const p = fixture(),
        before = benchmarkInventory(p.root);
      expect(() => planBenchmark({ ...p, taskIds: ['HOLD-001'], includeHoldout })).toThrow(
        /boolean/
      );
      expect(benchmarkInventory(p.root)).toEqual(before);
    }
  );

  it.each([0, 101, 1.5, NaN])(
    'refuses invalid repetitions %j before writing a selected plan',
    (repetitions) => {
      const p = fixture(),
        before = benchmarkInventory(p.root);
      expect(() => planBenchmark({ ...p, taskIds: ['DEV-009'], repetitions })).toThrow(/1..100/);
      expect(benchmarkInventory(p.root)).toEqual(before);
    }
  );

  it.each([
    'empty-selection',
    'null-selection',
    'duplicate-selection',
    'unknown-selection',
    'excluded-holdout',
    'noncanonical-selection',
    'changed-selection',
    'removed-selection',
    'missing-cell',
    'extra-cell',
    'reordered-cells',
    'wrong-task',
    'wrong-split',
    'wrong-variant',
    'wrong-repetition',
    'increased-repetitions',
  ])('refuses persisted %s rather than inferring intent from cells', (mode) => {
    const p = fixture();
    const result = planBenchmark({ ...p, taskIds: ['DEV-003', 'DEV-009'], repetitions: 1 });
    const plan = p.json(result.plan_file);
    if (mode === 'empty-selection') plan.task_ids = [];
    if (mode === 'null-selection') plan.task_ids = null;
    if (mode === 'duplicate-selection') plan.task_ids = ['DEV-003', 'DEV-003'];
    if (mode === 'unknown-selection') plan.task_ids = ['DEV-999'];
    if (mode === 'excluded-holdout') plan.task_ids = ['HOLD-001'];
    if (mode === 'noncanonical-selection') plan.task_ids.reverse();
    if (mode === 'changed-selection') plan.task_ids = ['DEV-003'];
    if (mode === 'removed-selection') delete plan.task_ids;
    if (mode === 'missing-cell') plan.cells.pop();
    if (mode === 'extra-cell') plan.cells.push(plan.cells[0]);
    if (mode === 'reordered-cells') plan.cells.reverse();
    if (mode === 'wrong-task') plan.cells[0].task_id = 'DEV-018';
    if (mode === 'wrong-split') plan.cells[0].split = 'holdout';
    if (mode === 'wrong-variant') plan.cells[0].variant = 'concise';
    if (mode === 'wrong-repetition') plan.cells[0].repetition = 2;
    if (mode === 'increased-repetitions') plan.repetitions = 2;
    put(p.specDir, result.plan_file, plan);
    expect(() => readBenchmarkPlan({ ...p, planFile: result.plan_file })).toThrow();
  });

  it.each([
    'development_sha256',
    'holdout_sha256',
    'harness_sha256',
    'runner_sha256',
    'instructions_sha256',
    'runner',
  ])('still rejects a selected plan with changed %s', (field) => {
    const p = fixture(),
      result = planBenchmark({ ...p, taskIds: ['DEV-009'], repetitions: 1 });
    const plan = p.json(result.plan_file);
    if (field === 'runner') plan.runner.budget = 'changed frozen budget';
    else if (field === 'instructions_sha256') plan.instructions_sha256.concise = '0'.repeat(64);
    else plan[field] = '0'.repeat(64);
    put(p.specDir, result.plan_file, plan);
    expect(() => readBenchmarkPlan({ ...p, planFile: result.plan_file })).toThrow(/stale/);
  });

  it('still rejects current runner declaration drift in a selected campaign', () => {
    const p = fixture(),
      result = planBenchmark({ ...p, taskIds: ['DEV-009'], repetitions: 1 });
    p.runner.budget = 'changed actual budget';
    p.save();
    expect(() => readBenchmarkPlan({ ...p, planFile: result.plan_file })).toThrow(/stale/);
  });

  it('does not reinterpret a truncated no-selector plan as a legal subset', () => {
    const p = fixture(),
      result = planBenchmark({ ...p, repetitions: 1 });
    const plan = p.json(result.plan_file);
    plan.cells = plan.cells.filter((cell) => cell.task_id === 'DEV-009');
    put(p.specDir, result.plan_file, plan);
    expect(() => readBenchmarkPlan({ ...p, planFile: result.plan_file })).toThrow(/stale/);
  });
});

describe('selected campaign report boundaries, not model effectiveness', () => {
  it('refuses empty metric inputs instead of dividing by zero', () => {
    expect(() => benchmarkVariantMetrics([], new Map(), 'concise')).toThrow(
      /nonempty planned variant/
    );
  });

  it.each(['unexpected-file', 'unexpected-directory', 'run-id-file'])(
    'refuses an active-attempt entry of kind %s without publishing a report',
    (kind) => {
      const p = fixture();
      const result = planBenchmark({ ...p, taskIds: ['DEV-003'], repetitions: 1 });
      const name =
        kind === 'unexpected-directory'
          ? 'unexpected/marker.json'
          : kind === 'run-id-file'
            ? `RUN-${randomUUID()}`
            : 'unexpected.json';
      put(p.specDir, `evidence/benchmark-runs/${name}`, { not_a_run: true });
      const before = benchmarkInventory(p.root);
      expect(() => reportBenchmark({ ...p, planFile: result.plan_file })).toThrow(
        /Unexpected entry in active benchmark attempts/
      );
      expect(benchmarkInventory(p.root)).toEqual(before);
    }
  );

  it('keeps every selected missing attempt in the denominator and exposes selection metadata', () => {
    const p = fixture();
    const result = planBenchmark({
      ...p,
      taskIds: ['DEV-018', 'DEV-003', 'DEV-009'],
      repetitions: 2,
    });
    const report = reportBenchmark({ ...p, planFile: result.plan_file });
    expect(report).toMatchObject({
      ok: false,
      task_selection: ['DEV-003', 'DEV-009', 'DEV-018'],
      status: 'insufficient_evidence',
      missing_attempts: 18,
      declared_agent_attempts: 0,
      human_review: 'not_assessed',
      authenticated: false,
      whole_m3_complete: false,
    });
    expect(report.metrics).toHaveLength(3);
    for (const metric of report.metrics)
      expect(metric).toMatchObject({
        planned_tasks: 3,
        planned_attempts: 6,
        missing_or_unavailable_attempts: 6,
        observed_declared_agent_attempts: 0,
        first_attempt_rate: 0,
        all_repetitions_rate: 0,
        human_requirement_recall: null,
        maintenance_score: null,
        cost_usd: null,
      });
  });

  it('excludes unbound seeds and another plan while retaining actual control execution', async () => {
    const p = fixture();
    const selected = planBenchmark({ ...p, taskIds: ['DEV-003'], repetitions: 1 });
    const other = planBenchmark({ ...p, taskIds: ['DEV-003'], repetitions: 2 });
    prepareBenchmark({ ...p, taskId: 'DEV-003', variant: 'baseline' });
    prepareBenchmark({ ...p, taskId: 'DEV-003', variant: 'kernel', planSha256: other.plan_sha256 });
    const control = prepareBenchmark({
      ...p,
      taskId: 'DEV-003',
      variant: 'concise',
      planSha256: selected.plan_sha256,
    });
    await runBenchmark({
      ...p,
      runId: control.run_id,
      planFile: selected.plan_file,
      execute: true,
    });
    const report = reportBenchmark({ ...p, planFile: selected.plan_file });
    expect(report).toMatchObject({
      ok: false,
      missing_attempts: 2,
      control_attempts: 1,
      declared_agent_attempts: 0,
      task_selection: ['DEV-003'],
      whole_m3_complete: false,
    });
    expect(Object.keys(report.attempts)).toEqual(['DEV-003:concise:1']);
    expect(report.metrics.every((row) => row.observed_declared_agent_attempts === 0)).toBe(true);
  });

  it('rejects an out-of-plan task even when an API caller supplied the selected digest', () => {
    const p = fixture(),
      result = planBenchmark({ ...p, taskIds: ['DEV-003'], repetitions: 1 });
    prepareBenchmark({ ...p, taskId: 'DEV-009', planSha256: result.plan_sha256 });
    expect(() => reportBenchmark({ ...p, planFile: result.plan_file })).toThrow(
      /outside the frozen/
    );
  });

  it('rejects duplicate selected attempts instead of selecting a convenient observation', () => {
    const p = fixture(),
      result = planBenchmark({ ...p, taskIds: ['DEV-003'], repetitions: 1 });
    for (let i = 0; i < 2; i++)
      prepareBenchmark({ ...p, taskId: 'DEV-003', planSha256: result.plan_sha256 });
    expect(() => reportBenchmark({ ...p, planFile: result.plan_file })).toThrow(
      /Duplicate available/
    );
  });
});
