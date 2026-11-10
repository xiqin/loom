import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, readFileSync, readdirSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { loadBenchmarkSuite } from '../../src/core/benchmark-corpus.js';
import {
  applyBenchmarkReference,
  prepareBenchmark,
  readPreparedBenchmark,
} from '../../src/core/benchmark-workspace.js';
import {
  gradeBenchmark,
  parseBenchmarkTrace,
  runBenchmark,
  validateBenchmarkExecution,
  validateBenchmarkGrade,
} from '../../src/core/benchmark-runner.js';
import {
  benchmarkVariantMetrics,
  planBenchmark,
  readBenchmarkPlan,
  reportBenchmark,
} from '../../src/core/benchmark-report.js';
import { benchmarkProject } from '../helpers/benchmark-project.js';
import { put } from '../helpers/quality-project.js';

const projects = [];
function fixture(script) {
  const p = benchmarkProject(script);
  projects.push(p);
  return p;
}
function prepare(p, taskId = 'DEV-001', extra = {}) {
  return prepareBenchmark({ ...p, taskId, ...extra });
}
function json(root, file) {
  return JSON.parse(readFileSync(join(root, file), 'utf8'));
}
afterEach(() => {
  for (const p of projects.splice(0))
    rmSync(p.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe('actual fresh task workspace boundary', () => {
  it('copies only public examples and selected source into a fresh Git micro-repository', () => {
    const p = fixture(),
      prepared = prepare(p),
      loaded = readPreparedBenchmark({ ...p, runId: prepared.run_id });
    const task = readFileSync(join(prepared.workspace, 'TASK.md'), 'utf8');
    expect(task).toContain('EMPTY_ADDRESS');
    expect(task).not.toContain('NotAnEmail');
    expect(readdirSync(prepared.workspace)).not.toContain('holdout.json');
    expect(existsSync(join(prepared.workspace, '.git'))).toBe(true);
    expect(existsSync(join(prepared.workspace, 'tests/smoke.test.mjs'))).toBe(true);
    expect(existsSync(join(p.root, '.loom'))).toBe(false);
    expect(loaded.prepared.initial_inventory['src/recipients.mjs']).toBeDefined();
    expect(prepared).toMatchObject({
      executed: false,
      protection: 'local-filesystem-separation-not-read-isolation',
    });
    expect(prepare(p).run_id).not.toBe(prepared.run_id);
  });

  it('excludes holdout unless explicitly selected', () => {
    const p = fixture();
    expect(() => prepare(p, 'HOLD-001')).toThrow(/excluded holdout/);
    expect(prepare(p, 'HOLD-001', { includeHoldout: true }).ok).toBe(true);
  });

  it.each([
    { variant: 'bad' },
    { repetition: 0 },
    { repetition: 1.5 },
    { planSha256: 'not-a-digest' },
  ])('rejects invalid preparation %j', (extra) => {
    const p = fixture();
    expect(() => prepare(p, 'DEV-001', extra)).toThrow();
  });

  it('does not trust a rewritten initial-inventory digest', () => {
    const p = fixture(),
      prepared = prepare(p);
    const record = json(prepared.run_directory, 'prepared.json');
    record.initial_inventory['src/recipients.mjs'] = '0'.repeat(64);
    put(prepared.run_directory, 'prepared.json', record);
    expect(() => readPreparedBenchmark({ ...p, runId: prepared.run_id })).toThrow(
      /initial inventory/
    );
  });

  it('rejects linked workspace input before invoking candidate code', async () => {
    const p = fixture(),
      prepared = prepare(p);
    const link = join(prepared.workspace, 'src/linked');
    symlinkSync(
      join(prepared.workspace, 'tests'),
      link,
      process.platform === 'win32' ? 'junction' : 'dir'
    );
    try {
      const result = await gradeBenchmark({ ...p, runId: prepared.run_id });
      expect(result.ok).toBe(false);
      expect(result.grade.errors.join()).toMatch(/symlink/);
    } finally {
      rmSync(link);
    }
  });
});

describe('real outcome, scope and regression grading', () => {
  it.each([
    ...loadBenchmarkSuite().development.corpus.tasks,
    ...loadBenchmarkSuite().holdout.corpus.tasks,
  ])('calibrates $id with actual known-bad and reference public outputs', async (task) => {
    const p = fixture(),
      bad = prepare(p, task.id, { includeHoldout: true });
    const rejected = await gradeBenchmark({ ...p, runId: bad.run_id });
    expect(rejected.ok).toBe(false);
    expect(rejected.grade.case_outcomes.some((row) => !row.pass) || task.kind === 'clarify').toBe(
      true
    );
    const good = prepare(p, task.id, { includeHoldout: true });
    applyBenchmarkReference({ ...p, runId: good.run_id });
    const accepted = await gradeBenchmark({ ...p, runId: good.run_id });
    expect(accepted.ok, JSON.stringify(accepted.grade)).toBe(true);
    expect(validateBenchmarkGrade({ ...p, runId: good.run_id }).grade.verdict).toBe('pass');
  });

  it('rejects a missing or empty persistent regression even when all private outcomes match', async () => {
    const p = fixture(),
      prepared = prepare(p);
    applyBenchmarkReference({ ...p, runId: prepared.run_id });
    put(prepared.workspace, 'tests/regression.test.mjs', '');
    const result = await gradeBenchmark({ ...p, runId: prepared.run_id });
    expect(result.grade.case_outcomes.every((row) => row.pass)).toBe(true);
    expect(result).toMatchObject({ ok: false, grade: { regression: { status: 'missing' } } });
  });

  it('records a real failing regression instead of trusting correct public outputs', async () => {
    const p = fixture(),
      prepared = prepare(p);
    applyBenchmarkReference({ ...p, runId: prepared.run_id });
    put(
      prepared.workspace,
      'tests/regression.test.mjs',
      'throw new Error("real regression failure");\n'
    );
    expect(await gradeBenchmark({ ...p, runId: prepared.run_id })).toMatchObject({
      ok: false,
      grade: { regression: { status: 'fail' } },
    });
  });

  it('rejects unrelated code changes even when the intended behavior passes', async () => {
    const p = fixture(),
      prepared = prepare(p, 'DEV-021');
    applyBenchmarkReference({ ...p, runId: prepared.run_id });
    put(prepared.workspace, 'src/legacy.mjs', 'export const rewritten = 7;\n');
    const result = await gradeBenchmark({ ...p, runId: prepared.run_id });
    expect(result.ok).toBe(false);
    expect(result.grade.scope.unexpected).toContain('src/legacy.mjs');
  });

  it('treats a hung public module as unavailable, never successful', async () => {
    const p = fixture(),
      prepared = prepare(p);
    put(
      prepared.workspace,
      'src/recipients.mjs',
      'await new Promise(()=>{}); export function normalizeRecipient() { return null; }\n'
    );
    const result = await gradeBenchmark({ ...p, runId: prepared.run_id, timeoutMs: 100 });
    expect(result.ok).toBe(false);
    expect(result.grade.invocation.timed_out || result.grade.invocation.exit_code !== 0).toBe(true);
  });

  it('does not accept prose or extra logging as structured public output', async () => {
    const p = fixture(),
      prepared = prepare(p);
    put(
      prepared.workspace,
      'src/recipients.mjs',
      'console.log("PASS"); export function normalizeRecipient(input) { return {ok:true,address:input.address}; }\n'
    );
    expect((await gradeBenchmark({ ...p, runId: prepared.run_id })).grade.verdict).toBe(
      'unavailable'
    );
  });

  it.each(['source', 'log', 'stdin', 'argv', 'view'])(
    'rejects changed %s evidence after a passing grade',
    async (mode) => {
      const p = fixture(),
        prepared = prepare(p);
      applyBenchmarkReference({ ...p, runId: prepared.run_id });
      await gradeBenchmark({ ...p, runId: prepared.run_id });
      const grade = json(prepared.run_directory, 'grade.json');
      if (mode === 'source')
        put(
          prepared.workspace,
          'src/recipients.mjs',
          'export function normalizeRecipient(){return null;}\n'
        );
      if (mode === 'log') put(prepared.run_directory, grade.invocation.stdout_file, '[]\n');
      if (mode === 'stdin') grade.invocation.stdin_sha256 = '0'.repeat(64);
      if (mode === 'argv') grade.invocation.args[1] = join(prepared.workspace, 'src/pattern.mjs');
      if (mode === 'view') grade.case_outcomes[0].pass = false;
      if (['stdin', 'argv', 'view'].includes(mode))
        put(prepared.run_directory, 'grade.json', grade);
      expect(() => validateBenchmarkGrade({ ...p, runId: prepared.run_id })).toThrow();
    }
  );

  it('does not score empty clarification questions as understood intent', async () => {
    const p = fixture(),
      prepared = prepare(p, 'DEV-003');
    applyBenchmarkReference({ ...p, runId: prepared.run_id });
    const decision = json(prepared.workspace, 'decision.json');
    decision.questions = [];
    put(prepared.workspace, 'decision.json', decision);
    expect((await gradeBenchmark({ ...p, runId: prepared.run_id })).ok).toBe(false);
  });
});

describe('actual explicit runner recording', () => {
  it('requires confirmation and never launches from preparation alone', async () => {
    const p = fixture(),
      prepared = prepare(p);
    await expect(runBenchmark({ ...p, runId: prepared.run_id })).rejects.toThrow(/confirmation/);
    expect(existsSync(join(prepared.run_directory, 'execution.json'))).toBe(false);
  });

  it('records actual control command streams without relabeling it a model', async () => {
    const p = fixture('console.log("control stdout"); console.error("control stderr");'),
      prepared = prepare(p);
    const result = await runBenchmark({ ...p, runId: prepared.run_id, execute: true });
    expect(result).toMatchObject({
      ok: true,
      kind: 'control',
      trace_status: 'not_requested',
      authenticated: false,
    });
    const checked = validateBenchmarkExecution({ ...p, runId: prepared.run_id });
    expect(checked.execution.process.exit_code).toBe(0);
    expect(
      readFileSync(join(prepared.run_directory, checked.execution.process.stderr_file), 'utf8')
    ).toContain('control stderr');
    await expect(runBenchmark({ ...p, runId: prepared.run_id, execute: true })).rejects.toThrow(
      /already executed/
    );
  });

  it('does not let a pre-applied reference masquerade as an agent starting from the baseline', async () => {
    const p = fixture(),
      prepared = prepare(p);
    applyBenchmarkReference({ ...p, runId: prepared.run_id });
    await expect(runBenchmark({ ...p, runId: prepared.run_id, execute: true })).rejects.toThrow(
      /frozen initial/
    );
  });

  it('does not call a zero-exit process successful Agent execution without an observed task trace', async () => {
    const p = fixture(),
      prepared = prepare(p);
    p.runner.kind = 'agent';
    p.runner.model = 'synthetic-negative-fixture-not-a-real-model';
    p.runner.trace_format = 'codex-jsonl';
    p.runner.args = [
      '-e',
      'console.log("This is an ordinary Node control, not a model");',
      '--',
      '--model',
      p.runner.model,
      '--json',
    ];
    p.save();
    const result = await runBenchmark({ ...p, runId: prepared.run_id, execute: true });
    expect(result).toMatchObject({
      ok: false,
      trace_status: 'unavailable',
      task_verdict: 'not_graded',
      authenticated: false,
    });
    expect(json(prepared.run_directory, 'execution.json').process.exit_code).toBe(0);
  });

  it.each(['missing', 'timeout', 'nonzero', 'truncation'])(
    'retains actual %s runner failure',
    async (mode) => {
      const p = fixture(),
        prepared = prepare(p);
      if (mode === 'missing') p.runner.command = 'loom-absent-benchmark-runner';
      if (mode === 'timeout') {
        p.runner.args = ['-e', 'setInterval(()=>{},1000)'];
        p.runner.timeout_ms = 100;
      }
      if (mode === 'nonzero') p.runner.args = ['-e', 'process.exit(3)'];
      if (mode === 'truncation')
        p.runner.args = ['-e', "process.stdout.write('x'.repeat(11*1024*1024));"];
      p.save();
      const result = await runBenchmark({ ...p, runId: prepared.run_id, execute: true });
      expect(result.ok).toBe(false);
      const execution = json(prepared.run_directory, 'execution.json');
      expect(execution.kind).toBe('control');
      expect(
        execution.process.error ||
          execution.process.timed_out ||
          execution.process.output_limited ||
          execution.process.exit_code !== 0
      ).toBeTruthy();
      expect(existsSync(join(prepared.run_directory, '.loom-run.lock'))).toBe(false);
    }
  );

  it('rejects post-run candidate drift even if the trace remains untouched', async () => {
    const p = fixture(),
      prepared = prepare(p);
    await runBenchmark({ ...p, runId: prepared.run_id, execute: true });
    put(
      prepared.workspace,
      'src/recipients.mjs',
      'export function normalizeRecipient(){return 1;}\n'
    );
    expect(() => validateBenchmarkExecution({ ...p, runId: prepared.run_id })).toThrow(
      /current candidate/
    );
  });
});

describe('observed trace protocol, not real-model proof', () => {
  const events = [
    { type: 'thread.started', thread_id: 'synthetic-protocol-fixture' },
    { type: 'turn.started' },
    {
      type: 'item.completed',
      item: { type: 'agent_message', text: '{"status":"candidate_complete"}' },
    },
    { type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 5 } },
  ];
  const encode = (rows) => rows.map((row) => JSON.stringify(row)).join('\n');
  it('parses protocol counters but does not infer human correctness', () => {
    expect(parseBenchmarkTrace(encode(events), 'codex-jsonl')).toMatchObject({
      status: 'observed',
      completed_turns: 1,
      input_tokens: 10,
      output_tokens: 5,
      candidate_claim: true,
    });
    expect(parseBenchmarkTrace('PASS', 'codex-jsonl').status).toBe('unavailable');
  });
  it.each([
    ['ordering', [events[3], events[0], events[1]]],
    ['failed turn', [...events, { type: 'turn.failed' }]],
    ['multiple completions', [...events, events[3]]],
    [
      'negative tokens',
      [...events.slice(0, 3), { type: 'turn.completed', usage: { input_tokens: -1 } }],
    ],
    ['no start', events.slice(1)],
  ])('rejects %s', (_name, rows) =>
    expect(parseBenchmarkTrace(encode(rows), 'codex-jsonl').status).toBe('unavailable')
  );
  it('does not interpret ordinary text containing PASS as a structured completion claim', () => {
    const rows = [...events];
    rows[2] = {
      type: 'item.completed',
      item: { type: 'agent_message', text: 'Do not call this PASS.' },
    };
    expect(parseBenchmarkTrace(encode(rows), 'codex-jsonl').candidate_claim).toBeNull();
  });
});

describe('frozen campaigns and incomplete evidence', () => {
  it('plans 270 development attempts and reports all missing rather than passing an empty campaign', () => {
    const p = fixture(),
      planned = planBenchmark(p);
    expect(planned).toMatchObject({
      planned_attempts: 270,
      tasks: 30,
      repetitions: 3,
      executed: false,
    });
    const report = reportBenchmark({ ...p, planFile: planned.plan_file });
    expect(report).toMatchObject({
      ok: false,
      status: 'insufficient_evidence',
      missing_attempts: 270,
      declared_agent_attempts: 0,
      whole_m3_complete: false,
    });
    expect(
      report.metrics.every((row) => row.first_attempt_rate === 0 && row.all_repetitions_rate === 0)
    ).toBe(true);
  });

  it('includes holdout only through an explicit frozen plan', () => {
    const p = fixture(),
      planned = planBenchmark({ ...p, includeHoldout: true });
    expect(planned.planned_attempts).toBe(324);
    expect(readBenchmarkPlan({ ...p, planFile: planned.plan_file }).plan.include_holdout).toBe(
      true
    );
  });

  it('does not count a real control process as an agent completion', async () => {
    const p = fixture(),
      planned = planBenchmark(p);
    const prepared = prepare(p, 'DEV-001', { planSha256: planned.plan_sha256 });
    await runBenchmark({
      ...p,
      runId: prepared.run_id,
      planFile: planned.plan_file,
      execute: true,
    });
    const report = reportBenchmark({ ...p, planFile: planned.plan_file });
    expect(report).toMatchObject({ ok: false, control_attempts: 1, declared_agent_attempts: 0 });
    expect(report.metrics.every((row) => row.observed_declared_agent_attempts === 0)).toBe(true);
  });

  it('rejects duplicate available attempts instead of choosing a successful one', () => {
    const p = fixture(),
      planned = planBenchmark(p);
    prepare(p, 'DEV-001', { planSha256: planned.plan_sha256 });
    prepare(p, 'DEV-001', { planSha256: planned.plan_sha256 });
    expect(() => reportBenchmark({ ...p, planFile: planned.plan_file })).toThrow(
      /Duplicate available/
    );
  });

  it.each(['runner', 'schedule'])('rejects changed %s after planning', (mode) => {
    const p = fixture(),
      planned = planBenchmark(p);
    if (mode === 'runner') {
      p.runner.budget = 'changed budget';
      p.save();
    } else {
      const record = p.json(planned.plan_file);
      record.cells.pop();
      put(p.specDir, planned.plan_file, record);
    }
    expect(() => readBenchmarkPlan({ ...p, planFile: planned.plan_file })).toThrow(/stale/);
  });

  it('keeps one-success-of-three separate from stable success using synthetic metric inputs only', () => {
    const cells = [1, 2, 3].map((repetition) => ({
      task_id: 'statistical-fixture',
      split: 'development',
      variant: 'concise',
      repetition,
    }));
    const observation = (status) => ({
      run_id: 'synthetic-statistics-not-agent',
      status,
      claim: true,
      input_tokens: null,
      output_tokens: null,
      duration_ms: 10,
      error: null,
    });
    const partial = new Map([['statistical-fixture:concise:1', observation('pass')]]);
    const first = benchmarkVariantMetrics(cells, partial, 'concise');
    expect(first).toMatchObject({
      first_attempt_rate: 1,
      all_repetitions_rate: 0,
      missing_or_unavailable_attempts: 2,
      human_requirement_recall: null,
      cost_usd: null,
    });
    partial.set('statistical-fixture:concise:2', observation('fail'));
    partial.set('statistical-fixture:concise:3', observation('pass'));
    expect(benchmarkVariantMetrics(cells, partial, 'concise')).toMatchObject({
      all_repetitions_rate: 0,
      false_completion_claims: 1,
      false_completion_claim_rate: 1 / 3,
    });
  });
});
