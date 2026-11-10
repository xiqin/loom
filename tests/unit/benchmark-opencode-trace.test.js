import { afterEach, describe, expect, it } from 'vitest';
import { readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { loadBenchmarkSuite, validateBenchmarkRunner } from '../../src/core/benchmark-corpus.js';
import {
  parseBenchmarkTrace,
  runBenchmark,
  gradeBenchmark,
  validateBenchmarkExecution,
} from '../../src/core/benchmark-runner.js';
import { prepareBenchmark } from '../../src/core/benchmark-workspace.js';
import { planBenchmark, reportBenchmark } from '../../src/core/benchmark-report.js';
import {
  diagnoseBenchmark,
  validateBenchmarkDiagnosis,
} from '../../src/core/benchmark-diagnostics.js';
import { benchmarkProject } from '../helpers/benchmark-project.js';
import { put } from '../helpers/quality-project.js';

// Protocol conformance controls only. No provider or installed host is called.
function stream() {
  const event = (type, message, id, extra = {}) => ({
    type,
    sessionID: 'ses-protocol-control',
    part: {
      type: { step_start: 'step-start', step_finish: 'step-finish' }[type] || type,
      sessionID: 'ses-protocol-control',
      messageID: message,
      id,
      ...extra,
    },
  });
  const finish = (message, id, reason) =>
    event('step_finish', message, id, {
      reason,
      cost: 0,
      tokens: { input: 10, output: 3, reasoning: 2, cache: { read: 20, write: 0 } },
    });
  return [
    event('step_start', 'm1', 'p1'),
    {
      ...event('tool_use', 'm1', 'call-1', { type: 'tool', state: { status: 'completed' } }),
    },
    finish('m1', 'p3', 'tool-calls'),
    event('step_start', 'm2', 'p4'),
    event('text', 'm2', 'p5', { text: '{"status":"candidate_complete"}' }),
    finish('m2', 'p6', 'stop'),
  ];
}
const encode = (rows) => rows.map((row) => JSON.stringify(row)).join('\n') + '\n';
const parse = (rows) => parseBenchmarkTrace(encode(rows), 'opencode-jsonl');

const projects = [];
function fixture(rows, { kind = 'agent', correctCandidate = false, exitCode = 0 } = {}) {
  const p = benchmarkProject();
  projects.push(p);
  const files = correctCandidate
    ? {
        ...loadBenchmarkSuite().development.corpus.tasks[0].reference_files,
        'tests/regression.test.mjs':
          "import {normalizeRecipient} from '../src/recipients.mjs';\n" +
          "import assert from 'node:assert/strict';\n" +
          "assert.deepEqual(normalizeRecipient({address:'  '}),{ok:false,code:'EMPTY_ADDRESS'});\n",
      }
    : {};
  const script =
    `const fs = require('node:fs');` +
    `for(const [file,bytes] of Object.entries(${JSON.stringify(files)})) fs.writeFileSync(file,bytes);` +
    `process.stdout.write(${JSON.stringify(encode(rows))});process.exitCode=${exitCode};`;
  Object.assign(p.runner, {
    kind,
    model: 'explicit-local-protocol-control-not-a-model',
    budget: 'local subprocess conformance; zero inference',
    trace_format: 'opencode-jsonl',
  });
  p.runner.args = ['-e', script, '--', '--model', p.runner.model, '--format', 'json'];
  p.save();
  return p;
}
afterEach(() => {
  for (const p of projects.splice(0)) {
    const target = resolve(p.root);
    const within = relative(resolve(tmpdir()), target);
    if (!within || isAbsolute(within) || within === '..' || within.startsWith(`..${sep}`))
      throw new Error('Unsafe temporary project cleanup');
    rmSync(target, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

describe('explicit native OpenCode runner declaration', () => {
  it('accepts pinned native JSON output without requiring Codex flags', () => {
    const p = fixture(stream());
    expect(validateBenchmarkRunner(p.runner).trace_format).toBe('opencode-jsonl');
  });

  it.each([
    ['missing format', ['--model', 'pinned']],
    ['wrong format', ['--model', 'pinned', '--format', 'default']],
    ['Codex flags', ['--model', 'pinned', '--json']],
    ['different model', ['--model', 'other', '--format', 'json']],
    ['duplicate model', ['--model', 'pinned', '-m', 'other', '--format', 'json']],
    ['duplicate format', ['--model', 'pinned', '--format', 'json', '--format', 'default']],
    ['equals override', ['--model', 'pinned', '--model=other', '--format', 'json']],
    ['compact short override', ['--model', 'pinned', '-mother', '--format', 'json']],
    ['equals format', ['--model', 'pinned', '--format', 'json', '--format=default']],
  ])('rejects %s rather than guessing output/model', (_label, args) => {
    const p = fixture(stream());
    expect(() => validateBenchmarkRunner({ ...p.runner, model: 'pinned', args })).toThrow(
      /pinned model/
    );
  });
});

describe('native stream lifecycle and honest usage', () => {
  it('observes one complete task turn, not one turn per model step', () => {
    expect(parse(stream())).toEqual({
      status: 'observed',
      completed_turns: 1,
      input_tokens: null,
      output_tokens: null,
      candidate_claim: true,
      errors: [],
      opencode: {
        session_id: 'ses-protocol-control',
        started_steps: 2,
        finished_steps: 2,
        terminal: 'stop',
        usage_status: 'complete',
        counters: { input: 20, output: 6, reasoning: 4, cache_read: 40, cache_write: 0 },
        reported_cost_usd: 0,
        invoice_cost_usd: null,
        counter_semantics: 'opencode-native-step-finish-not-cross-host-normalized',
      },
    });
  });

  it('retains partial native usage without inferring final completion from prose or EOF', () => {
    const rows = stream().slice(0, -1);
    rows.at(-1).part.text = '{"status":"candidate_complete"}';
    expect(parse(rows)).toMatchObject({
      status: 'unavailable',
      completed_turns: 0,
      candidate_claim: null,
      input_tokens: null,
      output_tokens: null,
      opencode: {
        started_steps: 2,
        finished_steps: 1,
        terminal: 'missing',
        usage_status: 'partial',
        counters: { input: 10, output: 3, reasoning: 2, cache_read: 20, cache_write: 0 },
        reported_cost_usd: 0,
        invoice_cost_usd: null,
      },
    });
  });

  it.each([
    ['plain PASS', 'PASS', null],
    ['clarification', '{"status":"needs_clarification"}', false],
    ['ordinary prose', 'Candidate is ready, tests not executed.', null],
  ])('keeps %s distinct from independent task grading', (_label, text, claim) => {
    const rows = stream();
    rows[4].part.text = text;
    expect(parse(rows)).toMatchObject({ status: 'observed', candidate_claim: claim });
  });

  it('does not treat intermediate text as the final candidate claim', () => {
    const rows = stream();
    rows.splice(1, 0, {
      type: 'text',
      sessionID: rows[0].sessionID,
      part: {
        ...rows[0].part,
        id: 'intermediate',
        type: 'text',
        text: '{"status":"candidate_complete"}',
      },
    });
    rows[5].part.text = 'No structured claim';
    expect(parse(rows).candidate_claim).toBeNull();
  });

  it('retains a normal completion with absent usage as unknown, not zero', () => {
    const rows = stream();
    delete rows[2].part.tokens;
    delete rows[5].part.cost;
    expect(parse(rows)).toMatchObject({
      status: 'observed',
      opencode: {
        usage_status: 'partial',
        counters: {
          input: null,
          output: null,
          reasoning: null,
          cache_read: null,
          cache_write: null,
        },
        reported_cost_usd: null,
        invoice_cost_usd: null,
      },
    });
  });

  it('retains separate missing subcounters instead of invalidating other native counts', () => {
    const rows = stream();
    delete rows[2].part.tokens.cache;
    delete rows[2].part.tokens.reasoning;
    expect(parse(rows).opencode).toMatchObject({
      usage_status: 'partial',
      counters: { input: 20, output: 6, reasoning: null, cache_read: null, cache_write: null },
    });
  });

  it.each([
    ['no events', () => []],
    ['no start', (r) => r.slice(1)],
    [
      'mixed session',
      (r) => {
        r[4].sessionID = 'other';
        r[4].part.sessionID = 'other';
      },
    ],
    [
      'part/session mismatch',
      (r) => {
        r[4].part.sessionID = 'other';
      },
    ],
    [
      'message mismatch',
      (r) => {
        r[4].part.messageID = 'other';
      },
    ],
    [
      'missing identity',
      (r) => {
        delete r[4].part.messageID;
      },
    ],
    [
      'duplicate part',
      (r) => {
        r[4].part.id = r[0].part.id;
      },
    ],
    [
      'duplicate start',
      (r) => {
        r.splice(1, 0, r[0]);
      },
    ],
    [
      'overlapping steps',
      (r) => {
        r.splice(1, 0, r[3]);
      },
    ],
    [
      'reused message',
      (r) => {
        r[3].part.messageID = r[0].part.messageID;
      },
    ],
    [
      'no stop',
      (r) => {
        r[5].part.reason = 'tool-calls';
      },
    ],
    [
      'length termination',
      (r) => {
        r[5].part.reason = 'length';
      },
    ],
    [
      'filtered termination',
      (r) => {
        r[5].part.reason = 'content-filter';
      },
    ],
    [
      'trailing event',
      (r) => {
        r.push(r[4]);
      },
    ],
    [
      'duplicate completion',
      (r) => {
        r.push(r[5]);
      },
    ],
    [
      'fatal error',
      (r) => {
        r.push({ type: 'error', error: { message: 'provider failed' } });
      },
    ],
    [
      'unknown event',
      (r) => {
        r[4].type = 'future-protocol';
      },
    ],
    [
      'invalid part type',
      (r) => {
        r[4].part.type = 'tool';
      },
    ],
    [
      'missing native part',
      (r) => {
        delete r[4].part;
      },
    ],
    [
      'null native part',
      (r) => {
        r[4].part = null;
      },
    ],
    [
      'array usage container',
      (r) => {
        r[5].part.tokens = [];
      },
    ],
    [
      'null cache container',
      (r) => {
        r[5].part.tokens.cache = null;
      },
    ],
    [
      'unfinished tool',
      (r) => {
        r[1].part.state.status = 'running';
      },
    ],
    [
      'missing final text',
      (r) => {
        r.splice(4, 1);
      },
    ],
    [
      'nonstring text',
      (r) => {
        r[4].part.text = 4;
      },
    ],
    [
      'negative tokens',
      (r) => {
        r[5].part.tokens.input = -1;
      },
    ],
    [
      'fractional tokens',
      (r) => {
        r[5].part.tokens.output = 1.5;
      },
    ],
    [
      'null counter',
      (r) => {
        r[5].part.tokens.reasoning = null;
      },
    ],
    [
      'invalid cache',
      (r) => {
        r[5].part.tokens.cache.read = '40';
      },
    ],
    [
      'overflowing totals',
      (r) => {
        r[5].part.tokens.input = Number.MAX_SAFE_INTEGER;
      },
    ],
    [
      'negative cost',
      (r) => {
        r[5].part.cost = -1;
      },
    ],
  ])('fails closed for %s', (_label, mutate) => {
    const rows = stream();
    expect(parse(mutate(rows) || rows).status).toBe('unavailable');
  });

  it('rejects malformed JSONL, empty and mixed-host streams', () => {
    for (const text of [
      '',
      'PASS',
      'null\n',
      '[]\n',
      '{broken\n',
      encode([...stream(), { type: 'turn.completed' }]),
    ])
      expect(parseBenchmarkTrace(text, 'opencode-jsonl').status).toBe('unavailable');
    expect(parseBenchmarkTrace(encode(stream()), 'codex-jsonl').status).toBe('unavailable');
    expect(parseBenchmarkTrace('anything', 'none').status).toBe('not_requested');
    expect(parseBenchmarkTrace(encode(stream()), 'unsupported').status).toBe('unavailable');
  });

  it('accepts reasoning and recovered tool errors without making reasoning a claim', () => {
    const rows = stream();
    rows[1].part.state.status = 'error';
    rows.splice(4, 0, {
      type: 'reasoning',
      sessionID: rows[3].sessionID,
      part: {
        ...rows[3].part,
        id: 'reasoning',
        type: 'reasoning',
        text: '{"status":"needs_clarification"}',
      },
    });
    expect(parse(rows)).toMatchObject({ status: 'observed', candidate_claim: true });
  });
});

describe('real local subprocess, report and diagnostic boundaries', () => {
  async function trial(rows, options) {
    const p = fixture(rows, options);
    const plan = planBenchmark({ ...p, repetitions: 1 });
    const prepared = prepareBenchmark({
      ...p,
      taskId: 'DEV-001',
      variant: 'concise',
      planSha256: plan.plan_sha256,
    });
    const result = await runBenchmark({
      ...p,
      runId: prepared.run_id,
      planFile: plan.plan_file,
      execute: true,
    });
    return { p, plan, prepared, result, context: { ...p, runId: prepared.run_id } };
  }

  it('records/revalidates native bytes while independent grading can contradict the claim', async () => {
    const { p, plan, prepared, result, context } = await trial(stream());
    expect(result).toMatchObject({ ok: true, protected_isolation: false, authenticated: false });
    expect(validateBenchmarkExecution(context).execution.trace.opencode.finished_steps).toBe(2);
    await gradeBenchmark(context);
    const report = reportBenchmark({ ...p, planFile: plan.plan_file });
    expect(report.attempts['DEV-001:concise:1']).toMatchObject({
      status: 'fail',
      claim: true,
      native_trace: { opencode: { invoice_cost_usd: null } },
    });
    expect(report.metrics.find((r) => r.variant === 'concise').false_completion_claims).toBe(1);
    const diagnosis = diagnoseBenchmark({ ...p, planFiles: [plan.plan_file] });
    expect(
      diagnosis.data.sources[0].cells.find((r) => r.run_id === prepared.run_id).reasons
    ).toContain('false_completion_claim');
    expect(validateBenchmarkDiagnosis({ ...p, diagnosisFile: diagnosis.diagnosis_file }).ok).toBe(
      true
    );
  });

  it('does not count a passing candidate grade with missing terminal evidence as model success', async () => {
    const { p, plan, prepared, result, context } = await trial(stream().slice(0, -1), {
      correctCandidate: true,
    });
    expect(result).toMatchObject({ ok: false, trace_status: 'unavailable' });
    expect((await gradeBenchmark(context)).ok).toBe(true);
    expect(validateBenchmarkExecution(context).execution.trace.opencode.usage_status).toBe(
      'partial'
    );
    const report = reportBenchmark({ ...p, planFile: plan.plan_file });
    expect(report).toMatchObject({ ok: false, missing_attempts: 89, whole_m3_complete: false });
    expect(report.attempts['DEV-001:concise:1']).toMatchObject({
      status: 'unavailable',
      claim: null,
      native_trace: { completed_turns: 0, opencode: { terminal: 'missing' } },
    });
    expect(report.metrics.find((r) => r.variant === 'concise')).toMatchObject({
      observed_declared_agent_attempts: 0,
      first_attempt_success: 0,
      cost_usd: null,
    });
    const diagnosis = diagnoseBenchmark({ ...p, planFiles: [plan.plan_file] });
    expect(diagnosis.data.sources[0].cells.find((r) => r.run_id === prepared.run_id)).toMatchObject(
      { status: 'unavailable', reasons: ['trace_unavailable'] }
    );
  });

  it('excludes protocol controls even with a complete native trace', async () => {
    const { p, plan, context } = await trial(stream(), { kind: 'control' });
    await gradeBenchmark(context);
    expect(reportBenchmark({ ...p, planFile: plan.plan_file })).toMatchObject({
      control_attempts: 1,
      declared_agent_attempts: 0,
      whole_m3_complete: false,
    });
  });

  it('rejects a nonzero runner despite a syntactically complete trace', async () => {
    const { p, plan, result } = await trial(stream(), { exitCode: 3 });
    expect(result.ok).toBe(false);
    expect(
      reportBenchmark({ ...p, planFile: plan.plan_file }).attempts['DEV-001:concise:1'].status
    ).toBe('unavailable');
  });

  it.each(['summary', 'log'])('rejects altered native %s on current validation', async (mode) => {
    const { prepared, context } = await trial(stream());
    const execution = JSON.parse(
      readFileSync(join(prepared.run_directory, 'execution.json'), 'utf8')
    );
    if (mode === 'summary') {
      execution.trace.opencode.counters.input++;
      put(prepared.run_directory, 'execution.json', execution);
    } else {
      put(prepared.run_directory, execution.process.stdout_file, encode(stream().slice(0, -1)));
    }
    expect(() => validateBenchmarkExecution(context)).toThrow(/summary|JSONL|hash mismatch/);
  });
});
