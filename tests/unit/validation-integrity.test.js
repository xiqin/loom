import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { buildReceipt, validateReceiptFile, writeReceipt } from '../../src/core/receipts.js';
import { runArchitectureEvaluator, runParallelEvaluators } from '../../src/core/evaluators.js';
import { buildRequirementsFromSpec } from '../../src/core/requirements.js';
import { runConverge } from '../../skills/loom-converge/scripts/converge.mjs';

const roots = [];
const hash = content => createHash('sha256').update(content).digest('hex');

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function temp() {
  const root = mkdtempSync(join(tmpdir(), 'loom-integrity-'));
  roots.push(root);
  return root;
}

function setupSpec() {
  const specDir = join(temp(), 'specs', 'feature');
  mkdirSync(join(specDir, 'tasks'), { recursive: true });
  writeFileSync(join(specDir, 'spec.md'), '# REQ-001 Save a record\n');
  const requirements = buildRequirementsFromSpec('REQ-001');
  writeFileSync(join(specDir, 'requirements.json'), JSON.stringify(requirements));
  writeFileSync(join(specDir, 'record.test.js'), 'test("save", () => expect(save(record)).toEqual(record));\n');
  writeFileSync(join(specDir, 'test.log'), 'record.test.js: passed\n');
  const refs = { tasks: ['T1'], tests: ['record.test.js'], evidence: ['test.log'] };
  writeFileSync(join(specDir, 'traceability.json'), JSON.stringify({
    requirements: { 'REQ-001': { ...refs, behaviors: { 'REQ-001-B01': refs } } }
  }));
  return { specDir, refs };
}

function saveReceipt(specDir, patch = {}) {
  const receipt = {
    kind: 'test',
    stage: 'verification',
    created_at: '2026-10-26T00:00:00.000Z',
    verdict: 'pass',
    evidence: [{
      command: 'npm test',
      exit_code: 0,
      log_file: 'test.log',
      log_sha256: hash('record.test.js: passed\n')
    }],
    ...patch
  };
  const path = join(specDir, 'receipt.json');
  writeFileSync(path, JSON.stringify(receipt));
  return path;
}

describe('receipt evidence integrity', () => {
  it('F-011: rejects a syntactically valid hash when the log is missing', () => {
    const { specDir } = setupSpec();
    rmSync(join(specDir, 'test.log'));
    const result = validateReceiptFile(saveReceipt(specDir));
    expect(result.ok).toBe(false);
    expect(result.errors.join(' ')).toContain('missing or unreadable');
  });

  it('rejects a changed log instead of trusting the declared hash', () => {
    const { specDir } = setupSpec();
    writeFileSync(join(specDir, 'test.log'), 'changed output\n');
    expect(validateReceiptFile(saveReceipt(specDir)).errors.join(' ')).toContain('log_sha256 mismatch');
  });

  it('rejects a whitespace-only log even when its hash matches', () => {
    const { specDir } = setupSpec();
    writeFileSync(join(specDir, 'test.log'), ' \n');
    const path = saveReceipt(specDir, {
      evidence: [{ command: 'npm test', exit_code: 0, log_file: 'test.log', log_sha256: hash(' \n') }]
    });
    expect(validateReceiptFile(path).errors.join(' ')).toContain('log_file is empty');
  });

  it('rejects a passing test receipt without evidence', () => {
    const { specDir } = setupSpec();
    expect(validateReceiptFile(saveReceipt(specDir, { evidence: [] })).ok).toBe(false);
  });

  it.each([null, [], 'pass'])('returns diagnostics for a non-object receipt: %j', value => {
    const root = temp();
    const path = join(root, 'receipt.json');
    writeFileSync(path, JSON.stringify(value));
    expect(validateReceiptFile(path)).toMatchObject({ ok: false });
  });

  it.each([null, {}, [null], ['pass']])('rejects malformed evidence: %j', evidence => {
    const { specDir } = setupSpec();
    expect(validateReceiptFile(saveReceipt(specDir, { evidence })).ok).toBe(false);
  });

  it('rejects evidence escaping the spec directory', () => {
    const { specDir } = setupSpec();
    const path = saveReceipt(specDir, {
      evidence: [{ command: 'npm test', exit_code: 0, log_file: '../test.log', log_sha256: hash('output') }]
    });
    expect(validateReceiptFile(path).errors.join(' ')).toContain('escapes spec directory');
  });

  it('rejects symlinked evidence outside the spec directory', () => {
    const { specDir } = setupSpec();
    const outside = temp();
    writeFileSync(join(outside, 'test.log'), 'record.test.js: passed\n');
    symlinkSync(outside, join(specDir, 'external'), 'junction');
    const path = saveReceipt(specDir, {
      evidence: [{ command: 'npm test', exit_code: 0, log_file: 'external/test.log', log_sha256: hash('record.test.js: passed\n') }]
    });
    expect(validateReceiptFile(path).errors.join(' ')).toContain('escapes spec directory');
  });

  it('validates logs relative to the spec when a receipt is in receipts/tests', () => {
    const { specDir } = setupSpec();
    const built = buildReceipt({
      kind: 'test', stage: 'verification', verdict: 'pass', specDir,
      artifacts: ['record.test.js'],
      evidence: [{ command: 'npm test', exit_code: 0, log_file: 'test.log', log_sha256: hash('record.test.js: passed\n') }]
    });
    expect(built.ok).toBe(true);
    const { path } = writeReceipt({ specDir, subdir: 'tests', receipt: built.receipt });
    expect(validateReceiptFile(path).ok).toBe(true);
    writeFileSync(join(specDir, 'record.test.js'), 'changed test\n');
    expect(validateReceiptFile(path).errors.join(' ')).toContain('artifact fingerprint mismatch');
  });

  it('validates evidence during construction as well as after writing', () => {
    const { specDir } = setupSpec();
    const result = buildReceipt({
      kind: 'test', stage: 'verification', specDir,
      evidence: [{ command: 'npm test', exit_code: 0, log_file: 'missing.log', log_sha256: '0'.repeat(64) }]
    });
    expect(result.ok).toBe(false);
  });
});

describe('convergence reference integrity', () => {
  it.each([
    ['record.test.js', ''],
    ['test.log', ''],
    ['test.log', ' \n']
  ])('F-012: rejects an empty reference %s (%j)', (file, content) => {
    const { specDir } = setupSpec();
    writeFileSync(join(specDir, file), content);
    const result = runConverge(specDir);
    expect(result.ok).toBe(false);
    expect(result.report.coverage.reference_coverage).toBe('0%');
  });

  it('rejects a directory as a test reference', () => {
    const { specDir } = setupSpec();
    rmSync(join(specDir, 'record.test.js'));
    mkdirSync(join(specDir, 'record.test.js'));
    expect(runConverge(specDir).ok).toBe(false);
  });

  it.each(['https://example.com/test', 'urn:test:passed', 'sha256:abcd'])('does not count an unverified reference %s', ref => {
    const { specDir, refs } = setupSpec();
    refs.tests = [ref];
    writeFileSync(join(specDir, 'traceability.json'), JSON.stringify({
      requirements: { 'REQ-001': { ...refs, behaviors: { 'REQ-001-B01': refs } } }
    }));
    expect(runConverge(specDir).ok).toBe(false);
  });

  it('reports mapping completeness without claiming semantic verification', () => {
    const { specDir } = setupSpec();
    const result = runConverge(specDir);
    expect(result.ok).toBe(true);
    expect(result.report).toMatchObject({
      status: 'converged',
      assessment_scope: 'reference-integrity',
      semantic_verification: 'not_performed',
      classification: { 'REQ-001-B01': 'mapped' },
      coverage: { reference_coverage: '100%' }
    });
    expect(result.report.coverage).not.toHaveProperty('behavior_coverage');
  });

  it('resolves absolute references with line suffixes without stripping Windows drive letters', () => {
    const { specDir, refs } = setupSpec();
    refs.tests = [`${join(specDir, 'record.test.js')}:3:2`];
    writeFileSync(join(specDir, 'traceability.json'), JSON.stringify({
      requirements: { 'REQ-001': { ...refs, behaviors: { 'REQ-001-B01': refs } } }
    }));
    expect(runConverge(specDir).ok).toBe(true);
  });

  it('rejects a ledger with no behaviors rather than reporting 100 percent', () => {
    const { specDir } = setupSpec();
    writeFileSync(join(specDir, 'spec.md'), '# Empty spec\n');
    writeFileSync(join(specDir, 'requirements.json'), '{"requirements":[]}');
    expect(runConverge(specDir).ok).toBe(false);
  });
});

describe('evaluation input requirements', () => {
  it('F-013: rejects an empty directory instead of returning aggregate PASS', () => {
    const result = runParallelEvaluators(temp(), { writeReceipt: false });
    expect(result.ok).toBe(false);
    expect(result.receipt.verdict).toBe('fail');
    expect(result.receipt.evaluators.every(e => e.verdict === 'fail')).toBe(true);
  });

  it('requires architecture inputs instead of treating missing inputs as no changes', () => {
    const { specDir } = setupSpec();
    expect(runArchitectureEvaluator(specDir).verdict).toBe('fail');
    expect(runArchitectureEvaluator(specDir, { diff: '', constitution: 'allow: src' }).verdict).toBe('pass');
  });

  it.each([
    { diff: {}, constitution: 'allow: src' },
    { diff: '', constitution: {} },
    { diff: 1, constitution: null }
  ])('returns diagnostics for malformed architecture inputs: %j', inputs => {
    const { specDir } = setupSpec();
    expect(runArchitectureEvaluator(specDir, inputs).verdict).toBe('fail');
  });

  it('does not accept a similarly prefixed directory as an allowed layer', () => {
    const { specDir } = setupSpec();
    const result = runArchitectureEvaluator(specDir, {
      diff: 'diff --git a/src-other/a.js b/src-other/a.js\n--- a/src-other/a.js\n+++ b/src-other/a.js\n',
      constitution: 'allow: src'
    });
    expect(result.verdict).toBe('fail');
  });

  it('checks binary changes even without patch content', () => {
    const { specDir } = setupSpec();
    const result = runArchitectureEvaluator(specDir, {
      diff: 'diff --git a/private.bin b/private.bin\nBinary files a/private.bin and b/private.bin differ\n',
      constitution: 'allow: src'
    });
    expect(result.verdict).toBe('fail');
    expect(result.errors.join(' ')).toContain('private.bin not in allowed layers');
  });

  it('checks both sides of a rename-only diff', () => {
    const { specDir } = setupSpec();
    const result = runArchitectureEvaluator(specDir, {
      diff: 'diff --git a/private/a.js b/src/a.js\nsimilarity index 100%\nrename from private/a.js\nrename to src/a.js\n',
      constitution: 'allow: src'
    });
    expect(result.verdict).toBe('fail');
  });

  it('rejects an unreadable diff format instead of silently skipping it', () => {
    const { specDir } = setupSpec();
    expect(runArchitectureEvaluator(specDir, { diff: 'changed something', constitution: 'allow: src' }).verdict).toBe('fail');
  });

  it('propagates malformed requirements to the security evaluator', () => {
    const { specDir } = setupSpec();
    writeFileSync(join(specDir, 'requirements.json'), 'not JSON');
    const result = runParallelEvaluators(specDir, { writeReceipt: false, diff: '', constitution: 'allow: src' });
    expect(result.receipt.evaluators.find(e => e.evaluator === 'security-test').verdict).toBe('fail');
  });
});
