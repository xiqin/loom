import { afterEach, describe, expect, it } from 'vitest';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { loadBenchmarkSuite } from '../../src/core/benchmark-corpus.js';
import {
  applyBenchmarkReference,
  prepareBenchmark,
  readPreparedBenchmark,
} from '../../src/core/benchmark-workspace.js';
import { gradeBenchmark, validateBenchmarkGrade } from '../../src/core/benchmark-runner.js';
import { benchmarkProject } from '../helpers/benchmark-project.js';
import { put } from '../helpers/quality-project.js';

const task = loadBenchmarkSuite().development.corpus.tasks.find((row) => row.id === 'DEV-011');
const reference = task.reference_files[task.entry.file];
const { adjustInventory } = await import(
  `data:text/javascript;base64,${Buffer.from(reference).toString('base64')}`
);
// Frozen regression fixture: the prior model fixed rollback, but not inherited keys.
const rollbackOnly = readFileSync(
  new URL('../fixtures/inventory-rollback-only.mjs', import.meta.url),
  'utf8'
);
const readOnlyFix = `export function adjustInventory(input) {
  const state = { ...input.state };
  for (const change of input.changes) {
    const quantity = Object.hasOwn(state, change.id) ? state[change.id] : 0;
    const next = quantity + change.delta;
    if (next < 0) return { ok: false, state: input.state };
    state[change.id] = next;
  }
  return { ok: true, state };
}\n`;
const projects = [];
afterEach(() => {
  for (const project of projects.splice(0))
    rmSync(project.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe('inventory reference through its public export', () => {
  it.each(task.cases)('honors frozen expected values for $id without mutating input', (row) => {
    const input = structuredClone(row.input);
    const before = structuredClone(input);
    Object.freeze(input.state);
    for (const change of input.changes) Object.freeze(change);
    Object.freeze(input.changes);
    Object.freeze(input);
    const result = adjustInventory(input);
    expect(result).toStrictEqual(row.expected);
    expect(input).toStrictEqual(before);
    if (result.ok) {
      expect(result.state).not.toBe(input.state);
      expect(Object.getPrototypeOf(result.state)).toBe(Object.prototype);
    }
  });

  it.each(['constructor', 'toString', 'valueOf', 'hasOwnProperty', '__proto__', '', 'item.1'])(
    'creates %j as a writable own data property and uses its updated quantity',
    (id) => {
      const input = {
        state: {},
        changes: [
          { id, delta: 3 },
          { id, delta: -1 },
        ],
      };
      const result = adjustInventory(input);
      expect(result).toStrictEqual({ ok: true, state: Object.fromEntries([[id, 2]]) });
      expect(Object.getOwnPropertyDescriptor(result.state, id)).toStrictEqual({
        value: 2,
        enumerable: true,
        writable: true,
        configurable: true,
      });
      expect(Object.getPrototypeOf(result.state)).toBe(Object.prototype);
      expect(Object.getOwnPropertyNames(input.state)).toEqual([]);
    }
  );

  it('does not treat a custom inherited item as stock', () => {
    const inherited = { inheritedItem: 100 };
    const input = {
      state: Object.assign(Object.create(inherited), { ownItem: 2 }),
      changes: [{ id: 'inheritedItem', delta: -1 }],
    };
    const result = adjustInventory(input);
    expect(result.ok).toBe(false);
    expect(Object.getOwnPropertyNames(result.state)).toEqual(['ownItem']);
    expect(Object.getPrototypeOf(input.state)).toBe(inherited);
    expect(inherited).toEqual({ inheritedItem: 100 });
  });

  it('rolls back a new special item and stops before later recovery', () => {
    const input = {
      state: { a: 1 },
      changes: [
        { id: '__proto__', delta: 2 },
        { id: 'a', delta: -2 },
        { id: 'a', delta: 20 },
      ],
    };
    const result = adjustInventory(input);
    expect(result).toStrictEqual({ ok: false, state: { a: 1 } });
    expect(Object.hasOwn(result.state, '__proto__')).toBe(false);
    expect(input.state).toStrictEqual({ a: 1 });
  });
});

describe('inventory corpus and actual grader boundary', () => {
  it('contains independent JSON own-key expectations, not an object-literal prototype setter', () => {
    const row = task.cases.find((test) => test.id === 'missing-proto');
    expect(Object.hasOwn(row.expected.state, '__proto__')).toBe(true);
    expect(Object.getPrototypeOf(row.expected.state)).toBe(Object.prototype);
    expect(row.expected.state.__proto__).toBe(2);
  });

  it('keeps private boundary cases and reference source out of candidate instructions', () => {
    const project = benchmarkProject();
    projects.push(project);
    const prepared = prepareBenchmark({ ...project, taskId: task.id });
    const prompt = readFileSync(join(prepared.workspace, 'TASK.md'), 'utf8');
    const smoke = readFileSync(join(prepared.workspace, 'tests/smoke.test.mjs'), 'utf8');
    for (const value of ['missing-constructor', 'constructor', 'toString', '__proto__']) {
      expect(prompt).not.toContain(value);
      expect(smoke).not.toContain(value);
    }
    expect(prompt).toContain('arbitrary strings');
    expect(prompt).not.toContain(reference);
  });

  it.each([
    { label: 'unchanged initial implementation', source: task.initial_files[task.entry.file] },
    { label: 'rollback-only model candidate', source: rollbackOnly },
    { label: 'own-read fix with unsafe assignment', source: readOnlyFix },
    { label: 'current reference', source: reference },
  ])('grades $label with real files and public outputs', async ({ label, source }) => {
    const project = benchmarkProject();
    projects.push(project);
    const prepared = prepareBenchmark({ ...project, taskId: task.id });
    applyBenchmarkReference({ ...project, runId: prepared.run_id });
    put(prepared.workspace, task.entry.file, source);
    const result = await gradeBenchmark({ ...project, runId: prepared.run_id });
    const passed = label === 'current reference';
    expect(result.ok).toBe(passed);
    expect(result.grade.verdict).toBe(passed ? 'pass' : 'fail');
    const cases = Object.fromEntries(result.grade.case_outcomes.map((row) => [row.id, row.pass]));
    if (label === 'rollback-only model candidate') {
      expect(cases.partial).toBe(true);
      expect(cases['missing-constructor']).toBe(false);
      expect(cases['missing-to-string']).toBe(false);
    }
    if (label === 'own-read fix with unsafe assignment') {
      expect(cases['missing-constructor']).toBe(true);
      expect(cases['missing-to-string']).toBe(true);
      expect(cases['missing-proto']).toBe(false);
      expect(cases['zero-proto']).toBe(false);
    }
    if (passed) expect(Object.values(cases).every(Boolean)).toBe(true);
    expect(result.grade.case_outcomes).toHaveLength(task.cases.length);
    expect(validateBenchmarkGrade({ ...project, runId: prepared.run_id }).grade.verdict).toBe(
      result.grade.verdict
    );
    const loaded = readPreparedBenchmark({ ...project, runId: prepared.run_id });
    expect(loaded.prepared.plan_sha256).toBe(null);
  });
});
