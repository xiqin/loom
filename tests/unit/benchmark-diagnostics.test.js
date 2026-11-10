import { afterEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  benchmarkTaskTransitions,
  diagnoseBenchmark,
  validateBenchmarkDiagnosis,
} from '../../src/core/benchmark-diagnostics.js';
import { planBenchmark, readBenchmarkReport } from '../../src/core/benchmark-report.js';
import { prepareBenchmark } from '../../src/core/benchmark-workspace.js';
import { gradeBenchmark, runBenchmark } from '../../src/core/benchmark-runner.js';
import { benchmarkProject } from '../helpers/benchmark-project.js';
import { put } from '../helpers/quality-project.js';

const script = fileURLToPath(
  new URL('../helpers/benchmark-diagnostic-runner.mjs', import.meta.url)
);
const projects = [];
function fixture() {
  const p = benchmarkProject();
  projects.push(p);
  return p;
}
function campaign(p, extra = {}) {
  const { scenario = 'paired', repetitions = 3, includeHoldout = false, taskIds, ...patch } = extra;
  const model = patch.model || 'synthetic-protocol-fixture-not-a-model';
  const runnerFile = `runner-${randomUUID()}.json`;
  const runner = {
    schema_version: 1,
    kind: 'agent',
    command: process.execPath,
    args: [
      script,
      '{workspace}',
      '{task}',
      '{variant}',
      '--scenario',
      scenario,
      '--model',
      model,
      '--json',
    ],
    model,
    budget: 'local protocol fixture only; zero model calls',
    isolation: 'local-workspace',
    trace_format: 'codex-jsonl',
    timeout_ms: 30000,
    ...patch,
  };
  put(p.root, runnerFile, runner);
  return {
    ...planBenchmark({ ...p, runnerFile, repetitions, includeHoldout, taskIds }),
    runnerFile,
    runner,
  };
}
async function trial(p, plan, variant = 'concise', repetition = 1) {
  const prepared = prepareBenchmark({
    ...p,
    taskId: 'DEV-001',
    variant,
    repetition,
    planSha256: plan.plan_sha256,
  });
  const run = await runBenchmark({
    ...p,
    runId: prepared.run_id,
    runnerFile: plan.runnerFile,
    planFile: plan.plan_file,
    execute: true,
  });
  if (run.ok) await gradeBenchmark({ ...p, runId: prepared.run_id });
  return prepared;
}
const diagnose = (p, ...plans) =>
  diagnoseBenchmark({ ...p, planFiles: plans.map((row) => row.plan_file) });
const cell = (result, variant) =>
  result.data.sources[0].cells.find(
    (row) => row.task_id === 'DEV-001' && row.variant === variant && row.repetition === 1
  );
afterEach(() => {
  for (const p of projects.splice(0)) {
    const target = resolve(p.root),
      within = relative(resolve(tmpdir()), target);
    if (!within || isAbsolute(within) || within === '..' || within.startsWith(`..${sep}`))
      throw new Error('Unsafe temporary project cleanup');
    rmSync(target, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

describe('current benchmark diagnosis over actual local protocol fixtures, not model effectiveness', () => {
  it.each([
    { files: undefined },
    { files: [] },
    { files: [''] },
    { files: [1] },
    { files: Array.from({ length: 9 }, (_, i) => `evidence/plan-${i}.json`) },
  ])('rejects malformed or oversized plan input %j before source collection', ({ files }) => {
    const p = fixture();
    expect(() => diagnoseBenchmark({ ...p, planFiles: files })).toThrow(
      /distinct spec-relative plan/
    );
  });

  it('rejects plan and saved-diagnosis paths outside the selected spec', () => {
    const p = fixture();
    expect(() => diagnoseBenchmark({ ...p, planFiles: ['../outside.json'] })).toThrow();
    expect(() => validateBenchmarkDiagnosis({ ...p, diagnosisFile: '../outside.json' })).toThrow();
  });

  it('retains all missing denominators and keeps every policy unapproved', () => {
    const p = fixture(),
      plan = campaign(p),
      result = diagnose(p, plan);
    expect(result).toMatchObject({
      ok: false,
      status: 'insufficient_evidence',
      whole_m3_complete: false,
    });
    expect(result.data.sources[0].counts).toEqual({
      pass: 0,
      fail: 0,
      missing: 270,
      unavailable: 0,
      control: 0,
    });
    expect(result.data.sources[0]).toMatchObject({ repetitions: 3, include_holdout: false });
    expect(result.data.comparisons.every((row) => row.all_repetitions.unavailable === 30)).toBe(
      true
    );
    expect(result.data.policy_gaps.map((row) => row.value)).toEqual([null, null, null, null, null]);
    expect(existsSync(join(p.specDir, 'evidence/benchmark-runs'))).toBe(false);
  });

  it('retains only selected missing denominators in diagnosis without approving policies', () => {
    const p = fixture(),
      plan = campaign(p, { taskIds: ['DEV-009'], repetitions: 1 });
    const result = diagnose(p, plan);
    expect(result).toMatchObject({
      ok: false,
      status: 'insufficient_evidence',
      whole_m3_complete: false,
    });
    expect(result.data.sources[0]).toMatchObject({
      planned_attempts: 3,
      counts: { pass: 0, fail: 0, missing: 3, unavailable: 0, control: 0 },
    });
    expect(
      result.data.comparisons.every(
        (row) => row.planned_tasks === 1 && row.all_repetitions.unavailable === 1
      )
    ).toBe(true);
    expect(result.data.policy_gaps.every((row) => row.value === null)).toBe(true);
    expect(validateBenchmarkDiagnosis({ ...p, diagnosisFile: result.diagnosis_file }).ok).toBe(
      true
    );
  });

  it('pairs equal canonical selections across runners without treating different input order as drift', () => {
    const p = fixture();
    const left = campaign(p, { taskIds: ['DEV-009', 'DEV-001'], repetitions: 1 });
    const right = campaign(p, { taskIds: ['DEV-001', 'DEV-009'], repetitions: 1 });
    const pairs = diagnose(p, left, right).data.comparisons.filter((row) => row.kind === 'runner');
    expect(pairs).toHaveLength(3);
    expect(
      pairs.every((row) => row.incompatible_reasons.length === 0 && row.planned_tasks === 2)
    ).toBe(true);
  });

  it.each([{ taskIds: ['DEV-009'] }, { taskIds: ['DEV-001', 'DEV-009'] }])(
    'refuses cross-runner pairing for a different task selection $taskIds',
    ({ taskIds }) => {
      const p = fixture();
      const left = campaign(p, { taskIds: ['DEV-001'], repetitions: 1 });
      const right = campaign(p, { taskIds, repetitions: 1 });
      const pairs = diagnose(p, left, right).data.comparisons.filter(
        (row) => row.kind === 'runner'
      );
      expect(pairs).toHaveLength(3);
      expect(
        pairs.every((row) => row.incompatible_reasons.includes('cells') && row.tasks.length === 0)
      ).toBe(true);
    }
  );

  it('limits a complete selected protocol-fixture matrix to machine diagnostics, not M3 acceptance', async () => {
    const p = fixture(),
      plan = campaign(p, { taskIds: ['DEV-001'], repetitions: 1 });
    for (const variant of ['baseline', 'concise', 'kernel']) await trial(p, plan, variant);
    const result = diagnose(p, plan);
    expect(result).toMatchObject({
      ok: true,
      status: 'machine-diagnostics-only',
      whole_m3_complete: false,
    });
    expect(result.data).toMatchObject({
      complete_machine_matrix: true,
      authenticated: false,
      human_review: 'not_assessed',
      protected_kernel: 'not_attested',
      policy_applied: false,
    });
    expect(result.data.sources[0].planned_attempts).toBe(3);
    expect(result.data.policy_gaps.every((row) => row.value === null)).toBe(true);
    expect(readBenchmarkReport({ ...p, planFile: plan.plan_file }).report.task_selection).toEqual([
      'DEV-001',
    ]);
  });

  it('reads reports and validates a saved diagnosis without writing new artifacts or configuration', () => {
    const p = fixture(),
      plan = campaign(p);
    put(p.root, 'routing-policy.json', { unchanged: true });
    const before = readdirSync(p.specDir, { recursive: true });
    readBenchmarkReport({ ...p, planFile: plan.plan_file });
    expect(readdirSync(p.specDir, { recursive: true })).toEqual(before);
    const result = diagnose(p, plan),
      files = readdirSync(p.specDir, { recursive: true });
    const policy = readFileSync(join(p.root, 'routing-policy.json'), 'utf8');
    expect(
      validateBenchmarkDiagnosis({ ...p, diagnosisFile: result.diagnosis_file })
    ).toMatchObject({
      ok: true,
      policy_ready: false,
      authenticated: false,
    });
    expect(readdirSync(p.specDir, { recursive: true })).toEqual(files);
    expect(readFileSync(join(p.root, 'routing-policy.json'), 'utf8')).toBe(policy);
  });

  it('retains exact improvements and regressions even with incomplete repetitions', async () => {
    const p = fixture(),
      plan = campaign(p);
    const baseline = await trial(p, plan, 'baseline');
    await trial(p, plan, 'concise');
    const kernel = await trial(p, plan, 'kernel');
    const result = diagnose(p, plan);
    expect(cell(result, 'baseline').reasons).toEqual(
      expect.arrayContaining(['behavior_mismatch', 'regression_missing', 'false_completion_claim'])
    );
    expect(cell(result, 'kernel').unexpected_paths).toContain('unrequested-rewrite.mjs');
    const improvement = result.data.comparisons.find(
      (row) => row.left.variant === 'baseline' && row.right.variant === 'concise'
    );
    expect(improvement.first_attempt.improved).toBe(1);
    expect(improvement.all_repetitions.unavailable).toBe(30);
    expect(improvement.tasks[0].left_runs).toContain(baseline.run_id);
    const regression = result.data.comparisons.find(
      (row) => row.left.variant === 'concise' && row.right.variant === 'kernel'
    );
    expect(regression.first_attempt.regressed).toBe(1);
    expect(regression.tasks[0].right_runs).toContain(kernel.run_id);
    expect(
      result.data.next_experiments.find((row) => row.kind === 'inspect_paired_regressions')
        .evidence_refs
    ).toContain(kernel.run_id);
  });

  it.each([
    ['missing-regression', 'regression_missing'],
    ['failing-regression', 'regression_failed'],
    ['scope', 'scope_violation'],
    ['no-trace', 'trace_unavailable'],
    ['nonzero', 'execution_failed'],
    ['timeout', 'execution_timeout'],
    ['output-limit', 'execution_output_limited'],
  ])(
    'classifies actual %s effects without using error prose as a success signal',
    async (scenario, reason) => {
      const p = fixture(),
        plan = campaign(p, {
          scenario,
          ...(scenario === 'timeout' ? { timeout_ms: 100 } : {}),
        });
      await trial(p, plan);
      const result = diagnose(p, plan),
        actual = cell(result, 'concise');
      expect(actual.reasons).toContain(reason);
      expect(actual.status).not.toBe('pass');
      if (['no-trace', 'nonzero', 'timeout', 'output-limit'].includes(scenario))
        expect(actual.status).toBe('unavailable');
    }
  );

  it('retains an actual missing-executable failure without scheduling a model retry', async () => {
    const p = fixture(),
      plan = campaign(p, { command: join(p.root, 'missing-runner') });
    await trial(p, plan);
    const result = diagnose(p, plan);
    expect(cell(result, 'concise').reasons).toContain('execution_launch_error');
    expect(result.data.policy_gaps.find((row) => row.decision === 'retry').value).toBeNull();
    expect(result.data.next_experiments.some((row) => row.kind === 'measure_bounded_retry')).toBe(
      true
    );
  });

  it('excludes real control execution even when it emits protocol-shaped data', async () => {
    const p = fixture(),
      plan = campaign(p, { kind: 'control', trace_format: 'none' });
    await trial(p, plan);
    const result = diagnose(p, plan);
    expect(result.data.sources[0].counts.control).toBe(1);
    expect(cell(result, 'concise').status).toBe('control');
    expect(
      result.data.comparisons.every((row) => row.incompatible_reasons.includes('control_runner'))
    ).toBe(true);
  });

  it('does not promote a valid execution from a different frozen runner into this plan', async () => {
    const p = fixture(),
      plan = campaign(p),
      prepared = await trial(p, plan);
    const execution = JSON.parse(
      readFileSync(join(prepared.run_directory, 'execution.json'), 'utf8')
    );
    execution.runner_sha256 = '0'.repeat(64);
    put(prepared.run_directory, 'execution.json', execution);
    const result = diagnose(p, plan);
    expect(cell(result, 'concise')).toMatchObject({
      status: 'unavailable',
      reasons: ['invalid_execution_evidence'],
    });
    expect(result.data.sources[0].counts.pass).toBe(0);
  });

  it.each(['candidate', 'execution-log', 'grade-log'])(
    'invalidates a saved diagnosis on changed %s',
    async (mode) => {
      const p = fixture(),
        plan = campaign(p),
        prepared = await trial(p, plan);
      const result = diagnose(p, plan);
      if (mode === 'candidate')
        put(prepared.workspace, 'src/recipients.mjs', 'export const changed = true;\n');
      else if (mode === 'execution-log')
        put(prepared.run_directory, 'agent.stdout.log', 'altered\n');
      else {
        const grade = JSON.parse(readFileSync(join(prepared.run_directory, 'grade.json'), 'utf8'));
        put(prepared.run_directory, grade.invocation.stdout_file, 'altered\n');
      }
      expect(() =>
        validateBenchmarkDiagnosis({ ...p, diagnosisFile: result.diagnosis_file })
      ).toThrow(/current source observations/);
      expect(cell(diagnose(p, plan), 'concise').status).toBe('unavailable');
    }
  );

  it.each(['counts', 'policy', 'complete'])('rejects a changed saved %s view', (mode) => {
    const p = fixture(),
      plan = campaign(p),
      result = diagnose(p, plan);
    const saved = JSON.parse(readFileSync(join(p.specDir, result.diagnosis_file), 'utf8'));
    if (mode === 'counts') saved.data.sources[0].counts.pass = 270;
    if (mode === 'policy') saved.data.policy_applied = true;
    if (mode === 'complete') saved.whole_m3_complete = true;
    put(p.specDir, result.diagnosis_file, saved);
    expect(() =>
      validateBenchmarkDiagnosis({ ...p, diagnosisFile: result.diagnosis_file })
    ).toThrow();
  });

  it.each([
    { budget: 'different declared budget' },
    { timeout_ms: 1234 },
    { isolation: 'external-sandbox-declared' },
    { repetitions: 2 },
    { includeHoldout: true },
  ])('refuses mixed-input pairing %j', (patch) => {
    const p = fixture(),
      left = campaign(p),
      right = campaign(p, { ...patch, model: 'another-synthetic-label-not-a-model' });
    const result = diagnose(p, left, right);
    const pairs = result.data.comparisons.filter((row) => row.kind === 'runner');
    expect(pairs).toHaveLength(3);
    expect(pairs.every((row) => row.incompatible_reasons.length && row.tasks.length === 0)).toBe(
      true
    );
  });

  it('reports changed optional declarations even when the normalized timeout is equivalent', () => {
    const p = fixture(),
      left = campaign(p, { timeout_ms: undefined }),
      right = campaign(p, { timeout_ms: 300000 });
    const pair = diagnose(p, left, right).data.comparisons.find((row) => row.kind === 'runner');
    expect(pair.changed_declarations).toContain('timeout_ms');
    expect(pair.incompatible_reasons).not.toContain('runner.timeout_ms');
  });

  it('rejects duplicate paths/content and current runner drift before publishing a diagnosis', () => {
    const p = fixture(),
      plan = campaign(p);
    expect(() => diagnose(p, plan, plan)).toThrow(/distinct/);
    put(
      p.specDir,
      'evidence/copied-plan.json',
      JSON.parse(readFileSync(join(p.specDir, plan.plan_file), 'utf8'))
    );
    expect(() =>
      diagnoseBenchmark({ ...p, planFiles: [plan.plan_file, 'evidence/copied-plan.json'] })
    ).toThrow(/Duplicate frozen/);
    put(p.root, plan.runnerFile, { ...plan.runner, budget: 'drift' });
    expect(() => diagnose(p, plan)).toThrow(/stale/);
  });

  it('rejects duplicate scheduled attempts instead of selecting an older successful observation', async () => {
    const p = fixture(),
      plan = campaign(p);
    await trial(p, plan);
    prepareBenchmark({ ...p, taskId: 'DEV-001', planSha256: plan.plan_sha256 });
    expect(() => diagnose(p, plan)).toThrow(/Duplicate available/);
  });
});

describe('pure pairing arithmetic on explicitly synthetic data, not executed/model evidence', () => {
  const row = (status, repetition = 1, split = 'development') => ({
    task_id: 'statistical-fixture',
    category: 'existing-fix',
    split,
    variant: 'concise',
    repetition,
    status,
    run_id: `RUN-${randomUUID()}`,
    reasons: [],
    failed_cases: [],
    unexpected_paths: [],
    error: null,
    execution_sha256: null,
    grade_sha256: null,
  });
  it('separates first-attempt improvement from all-repetition regression', () => {
    const before = [row('fail', 1), row('pass', 2), row('pass', 3)];
    const after = [row('pass', 1), row('fail', 2), row('pass', 3)];
    expect(benchmarkTaskTransitions(before, after)[0]).toMatchObject({
      first_attempt: 'improved',
      all_repetitions: 'unchanged_fail',
    });
    const stableBefore = [row('pass', 1), row('pass', 2), row('pass', 3)];
    expect(benchmarkTaskTransitions(stableBefore, after)[0].all_repetitions).toBe('regressed');
  });
  it('does not pair different splits or unequal repetition schedules', () => {
    expect(
      benchmarkTaskTransitions([row('pass')], [row('pass', 1, 'holdout')]).every(
        (task) => task.first_attempt === 'unavailable'
      )
    ).toBe(true);
    expect(benchmarkTaskTransitions([row('pass'), row('pass', 2)], [row('pass')])[0]).toMatchObject(
      { first_attempt: 'unchanged_pass', all_repetitions: 'unavailable' }
    );
  });
  it('keeps missing/control/unavailable attempts unknown rather than calling them valid failures', () => {
    for (const status of ['missing', 'control', 'unavailable'])
      expect(benchmarkTaskTransitions([row('pass')], [row(status)])[0].all_repetitions).toBe(
        'unavailable'
      );
  });
  it('rejects duplicate repetition identities', () => {
    expect(() => benchmarkTaskTransitions([row('pass'), row('fail')], [row('pass')])).toThrow(
      /Duplicate/
    );
  });
});
