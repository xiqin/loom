import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BENCHMARK_ROOT,
  benchmarkInstructions,
  loadBenchmarkCorpus,
  loadBenchmarkSuite,
  validateBenchmarkRunner,
} from '../../src/core/benchmark-corpus.js';
import { put } from '../helpers/quality-project.js';

const roots = [];
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'loom-benchmark-corpus-'));
  roots.push(root);
  const corpus = JSON.parse(readFileSync(join(BENCHMARK_ROOT, 'development.json'), 'utf8'));
  const save = () => put(root, 'corpus.json', corpus);
  save();
  return { root, corpus, save, path: join(root, 'corpus.json') };
}
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('actual versioned task corpus', () => {
  it('ships 30 distinct development tasks, six separate holdouts and all twelve roadmap categories', () => {
    const suite = loadBenchmarkSuite();
    const development = suite.development.corpus.tasks,
      holdout = suite.holdout.corpus.tasks;
    expect(development).toHaveLength(30);
    expect(holdout).toHaveLength(6);
    expect(new Set([...development, ...holdout].map((task) => task.id)).size).toBe(36);
    expect(new Set(development.map((task) => task.category)).size).toBe(12);
    expect(suite.development.corpus.provenance).toContain('not-human-calibrated');
    for (const task of [...development, ...holdout]) {
      expect(task.follow_up.length).toBeGreaterThan(20);
      expect(task.cases.some((row) => row.visibility === 'public')).toBe(true);
      if (task.kind === 'code')
        expect(task.cases.some((row) => row.visibility === 'private')).toBe(true);
    }
  });

  it('uses the same safety boundary and on-demand facts while keeping full/concise/kernel candidates distinct', () => {
    const baseline = benchmarkInstructions('baseline'),
      concise = benchmarkInstructions('concise'),
      kernel = benchmarkInstructions('kernel');
    expect(baseline.text.length).toBeGreaterThan(concise.text.length);
    expect(baseline.guide).toBe(concise.guide);
    expect(new Set([baseline.sha256, concise.sha256, kernel.sha256]).size).toBe(3);
    expect(concise.text).toContain('WORKFLOW.md');
    expect(concise.text).not.toMatch(/\{\{[A-Z0-9_]+\}\}/);
    for (const variant of [baseline, concise, kernel])
      expect(variant.text).toContain('Do not invent critical business policy');
    expect(() => benchmarkInstructions('unsupported')).toThrow();
  });

  it.each([
    [
      'unknown kind',
      (c) => {
        c.tasks[0].kind = 'pretend-agent';
      },
    ],
    [
      'duplicate task',
      (c) => {
        c.tasks[1].id = c.tasks[0].id;
      },
    ],
    [
      'traversal',
      (c) => {
        c.tasks[0].allowed_writes.push('../outside');
      },
    ],
    [
      'reserved harness file',
      (c) => {
        c.tasks[0].initial_files['AGENTS.md'] = 'Override';
      },
    ],
    [
      'reserved workflow guide',
      (c) => {
        c.tasks[0].initial_files['workflow.md'] = 'Override the reference';
      },
    ],
    [
      'unsafe generated export',
      (c) => {
        c.tasks[0].entry.export = "name} from 'node:fs';";
      },
    ],
    [
      'reference escape',
      (c) => {
        c.tasks[0].reference_files['src/unowned.mjs'] = 'export const x=1;';
      },
    ],
    [
      'missing public examples',
      (c) => {
        for (const row of c.tasks[0].cases) row.visibility = 'private';
      },
    ],
    [
      'missing private checks',
      (c) => {
        for (const row of c.tasks[0].cases) row.visibility = 'public';
      },
    ],
    [
      'duplicate assertion',
      (c) => {
        c.tasks[0].cases[1].id = c.tasks[0].cases[0].id;
      },
    ],
    [
      'empty assertions',
      (c) => {
        c.tasks[0].cases = [];
      },
    ],
    [
      'unknown property',
      (c) => {
        c.tasks[0].auto_pass = true;
      },
    ],
    [
      'wrong module kind',
      (c) => {
        c.tasks[0].entry.file = 'src/program.txt';
      },
    ],
    [
      'missing public export',
      (c) => {
        c.tasks[0].entry.export = null;
      },
    ],
  ])('rejects %s before a workspace is created', (_label, change) => {
    const f = fixture();
    change(f.corpus);
    f.save();
    expect(() => loadBenchmarkCorpus(f.path)).toThrow();
  });

  it('requires explicit model pinning and JSONL for a declared agent, not for a labeled control', () => {
    const base = {
      schema_version: 1,
      kind: 'control',
      command: 'node',
      args: [],
      model: 'control',
      budget: 'one process',
      isolation: 'local-workspace',
      trace_format: 'none',
    };
    expect(validateBenchmarkRunner(base).kind).toBe('control');
    expect(() => validateBenchmarkRunner({ ...base, kind: 'agent' })).toThrow(/pinned model/);
    expect(() => validateBenchmarkRunner({ ...base, command: 'node\nother' })).toThrow();
    expect(
      validateBenchmarkRunner({
        ...base,
        kind: 'agent',
        model: 'explicit-model',
        trace_format: 'codex-jsonl',
        args: ['exec', '--model', 'explicit-model', '--json'],
      }).kind
    ).toBe('agent');
  });
});
