import { afterEach, describe, expect, it } from 'vitest';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import yaml from 'js-yaml';
import {
  bindQualityProfile,
  runQualityProfile,
  validateQualityReport,
} from '../../src/core/quality-runner.js';
import { qualityHash } from '../../src/core/quality-profile.js';
import { runVerification } from '../../src/core/verification-runner.js';
import { PipelineEngine } from '../../src/core/pipeline-engine.js';
import { PipelineStateStore } from '../../src/core/state-store.js';
import { SpecLock } from '../../src/core/lock.js';
import { put, qualityProject } from '../helpers/quality-project.js';

const roots = [];
function project() {
  const p = qualityProject();
  roots.push(p.root);
  return p;
}
afterEach(() =>
  roots
    .splice(0)
    .forEach((root) =>
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    )
);
const report = (p) => JSON.parse(readFileSync(join(p.specDir, 'quality-report.json'), 'utf8'));
function check(p, options = {}) {
  return validateQualityReport({ ...p, ...options });
}
function keys() {
  const root = mkdtempSync(join(tmpdir(), 'loom-quality-keys-'));
  roots.push(root);
  const pair = generateKeyPairSync('ed25519', {
    privateKeyEncoding: { format: 'pem', type: 'pkcs8' },
    publicKeyEncoding: { format: 'pem', type: 'spki' },
  });
  const signingKeyFile = join(root, 'key.pem');
  writeFileSync(signingKeyFile, pair.privateKey);
  return { ...pair, signingKeyFile };
}

describe('quality execution with actual runner evidence', () => {
  it('invalidates an old bundle when runner setup throws before producing a receipt', async () => {
    const p = project();
    bindQualityProfile(p);
    await runQualityProfile(p);
    expect(await runQualityProfile({ ...p, signingKeyFile: 'missing-key.pem' })).toMatchObject({
      ok: false,
      checks: 0,
    });
    expect(report(p).verdict).toBe('fail');
  });

  it('refuses a junction at the report output without touching its destination', async () => {
    const p = project();
    bindQualityProfile(p);
    put(p.root, 'target/untouched.txt', 'Original\n');
    const link = join(p.specDir, 'quality-report.json');
    symlinkSync(join(p.root, 'target'), link, process.platform === 'win32' ? 'junction' : 'dir');
    try {
      await expect(runQualityProfile(p)).rejects.toThrow(/regular file/);
      expect(readFileSync(join(p.root, 'target/untouched.txt'), 'utf8')).toBe('Original\n');
    } finally {
      rmSync(link);
    }
  });

  it.each(['primitive', 'timestamp', 'same-time rejection'])(
    'rejects %s in available matching command history',
    async (mode) => {
      const p = project();
      bindQualityProfile(p);
      await runQualityProfile(p);
      const selected = report(p).checks[0];
      const receipt = JSON.parse(readFileSync(join(p.specDir, selected.receipt_file), 'utf8'));
      const history =
        mode === 'primitive'
          ? []
          : {
              ...receipt,
              created_at: mode === 'timestamp' ? 'not-a-date' : receipt.created_at,
              verdict: 'fail',
            };
      put(p.specDir, 'receipts/tests/conflict.json', history);
      expect(check(p).ok).toBe(false);
    }
  );

  it('runs every declared command and keeps integrity separate from authentication and human review', async () => {
    const p = project();
    p.profile.checks.push({
      ...p.profile.checks[0],
      id: 'second',
      args: ['-e', 'console.log("second actual check")'],
    });
    p.save();
    bindQualityProfile(p);
    expect(await runQualityProfile(p)).toMatchObject({
      ok: true,
      checks: 2,
      authenticated: false,
      human_review: 'not_assessed',
    });
    const result = report(p);
    expect(result.checks.map((row) => row.id)).toEqual(['test', 'second']);
    const receipt = JSON.parse(readFileSync(join(p.specDir, result.checks[0].receipt_file)));
    expect(receipt).toMatchObject({ schema_version: 2, execution: { exit_code: 0, cwd: p.root } });
    expect(readFileSync(join(p.specDir, receipt.evidence[0].log_file), 'utf8')).toContain(
      'actual check'
    );
  });

  it('requires a complete current report rather than accepting a standalone PASS', () => {
    const p = project();
    bindQualityProfile(p);
    put(p.specDir, 'quality-report.json', { verdict: 'pass' });
    expect(check(p)).toMatchObject({ ok: false, errors: [expect.stringContaining('schema')] });
  });

  it('returns insufficient evidence when no bundle exists', () => {
    const p = project();
    bindQualityProfile(p);
    expect(check(p).ok).toBe(false);
  });

  it('records a failing command without masking it with other passing checks', async () => {
    const p = project();
    p.profile.checks[0].args = ['-e', 'console.error("actual failure"); process.exit(3)'];
    p.profile.checks.push({
      ...p.profile.checks[0],
      id: 'later',
      args: ['-e', 'console.log("later pass")'],
    });
    p.save();
    bindQualityProfile(p);
    expect(await runQualityProfile(p)).toMatchObject({ ok: false, checks: 2 });
    expect(report(p)).toMatchObject({
      verdict: 'fail',
      errors: ['Quality check test did not pass'],
    });
  });

  it('invalidates an old passing bundle before an unavailable command can fail to launch', async () => {
    const p = project();
    bindQualityProfile(p);
    expect((await runQualityProfile(p)).ok).toBe(true);
    p.profile.checks[0].command = 'loom-nonexistent-quality-executable';
    p.save();
    bindQualityProfile({ ...p, replace: true });
    expect((await runQualityProfile(p)).ok).toBe(false);
    expect(report(p).verdict).toBe('fail');
  });

  it('treats arguments literally without invoking a shell', async () => {
    const p = project();
    p.profile.checks[0].args = [
      '-e',
      'console.log(process.argv[1])',
      '--',
      '; echo unsafe > injected.txt',
    ];
    p.save();
    bindQualityProfile(p);
    expect((await runQualityProfile(p)).ok).toBe(true);
    expect(check(p).ok).toBe(true);
    expect(() => readFileSync(join(p.root, 'injected.txt'))).toThrow();
  });

  it('refuses concurrent execution through the spec lock', async () => {
    const p = project();
    bindQualityProfile(p);
    const lock = new SpecLock(p.specDir);
    lock.acquire();
    try {
      await expect(runQualityProfile(p)).rejects.toThrow(/locked/);
    } finally {
      lock.release();
    }
  });

  it('fails when a nominally successful check modifies its bound source', async () => {
    const p = project();
    p.profile.checks[0].args = [
      '-e',
      'require("node:fs").writeFileSync("source.js", "changed\\n")',
    ];
    p.save();
    bindQualityProfile(p);
    expect((await runQualityProfile(p)).ok).toBe(false);
    expect(report(p).verdict).toBe('fail');
  });

  it('rejects unsigned evidence when trusted execution is required', async () => {
    const p = project();
    bindQualityProfile(p);
    await runQualityProfile(p);
    expect(check(p, { requireTrusted: true }).ok).toBe(false);
    expect(check(p, { requireTrusted: true, trustedPublicKey: keys().publicKey }).ok).toBe(false);
  });

  it('authenticates actual signed executions using an external key but rejects a different issuer', async () => {
    const p = project();
    const key = keys();
    bindQualityProfile(p);
    expect((await runQualityProfile({ ...p, signingKeyFile: key.signingKeyFile })).ok).toBe(true);
    expect(check(p, { requireTrusted: true, trustedPublicKey: key.publicKey })).toMatchObject({
      ok: true,
      authenticated: true,
    });
    expect(check(p, { requireTrusted: true, trustedPublicKey: keys().publicKey }).ok).toBe(false);
  });

  it.each([
    'log',
    'receipt',
    'missing check',
    'duplicate check',
    'binding',
    'human claim',
    'command',
  ])('rejects altered %s evidence', async (mode) => {
    const p = project();
    bindQualityProfile(p);
    await runQualityProfile(p);
    const bundle = report(p);
    const row = bundle.checks[0];
    const receipt = JSON.parse(readFileSync(join(p.specDir, row.receipt_file)));
    if (mode === 'log') put(p.specDir, receipt.evidence[0].log_file, 'Forged log\n');
    if (mode === 'receipt') put(p.specDir, row.receipt_file, { ...receipt, actor: 'changed' });
    if (mode === 'missing check') bundle.checks = [];
    if (mode === 'duplicate check') bundle.checks.push(row);
    if (mode === 'binding') bundle.binding_sha256 = '0'.repeat(64);
    if (mode === 'human claim') bundle.human_review = 'pass';
    if (mode === 'command') {
      receipt.execution.args = ['-e', 'console.log("not the declared command")'];
      receipt.evidence[0].command = JSON.stringify([
        receipt.execution.command,
        ...receipt.execution.args,
      ]);
      put(p.specDir, row.receipt_file, receipt);
      row.receipt_sha256 = qualityHash(readFileSync(join(p.specDir, row.receipt_file)));
    }
    put(p.specDir, 'quality-report.json', bundle);
    expect(check(p).ok).toBe(false);
  });

  it('rejects otherwise intact evidence after an out-of-scope source change', async () => {
    const p = project();
    bindQualityProfile(p);
    await runQualityProfile(p);
    put(p.root, 'unrelated.js', 'export const newValue = 3;\n');
    expect(check(p).errors.join('; ')).toContain('stale');
  });

  it('requires an explicit binding refresh after adopted code changes', async () => {
    const p = project();
    bindQualityProfile(p);
    await runQualityProfile(p);
    put(p.root, 'source.js', 'export const value = 2;\n');
    expect(check(p).errors.join('; ')).toContain('rebind');
    bindQualityProfile({ ...p, replace: true });
    expect(check(p).ok).toBe(false);
    expect((await runQualityProfile(p)).ok).toBe(true);
  });

  it('rejects an old PASS when the same argv later fails without changing code', async () => {
    const p = project();
    p.profile.checks[0].args = [
      '-e',
      'console.log("environment check"); process.exit(process.env.LOOM_QUALITY_PROBE_FAIL === "1" ? 1 : 0)',
    ];
    p.save();
    bindQualityProfile(p);
    await runQualityProfile(p);
    const previous = process.env.LOOM_QUALITY_PROBE_FAIL;
    process.env.LOOM_QUALITY_PROBE_FAIL = '1';
    try {
      const result = await runVerification({ ...p, ...p.profile.checks[0], stage: 'verification' });
      expect(result.ok).toBe(false);
    } finally {
      if (previous === undefined) delete process.env.LOOM_QUALITY_PROBE_FAIL;
      else process.env.LOOM_QUALITY_PROBE_FAIL = previous;
    }
    expect(check(p).errors.join('; ')).toContain('newer or conflicting');
  });
});

describe('quality facts at the pipeline, approval and handoff boundaries', () => {
  function engine(p, steps) {
    put(p.root, '.loom/workflow.yaml', yaml.dump({ pipelines: { chore: { steps } } }));
    return new PipelineEngine(p.root, p.specDir);
  }
  it('invalidates approval immediately when bound config bytes change without rebinding', () => {
    const p = project();
    const pipeline = engine(p, [
      { id: 'approved', gate: 'human-approval' },
      { id: 'verification' },
      { id: 'finish' },
    ]);
    bindQualityProfile(p);
    pipeline.initialize('chore');
    expect(pipeline.approve().ok).toBe(true);
    put(p.root, 'tool.json', { version: 2 });
    expect(pipeline.advance()).toMatchObject({
      ok: false,
      error: expect.stringContaining('Stale approval'),
    });
  });

  it('refuses a new approval against changed bound input bytes instead of fingerprinting stale facts', () => {
    const p = project();
    const pipeline = engine(p, [
      { id: 'approved', gate: 'human-approval' },
      { id: 'verification' },
    ]);
    bindQualityProfile(p);
    pipeline.initialize('chore');
    put(p.root, 'tool.json', { version: 2 });
    expect(pipeline.approve()).toMatchObject({
      ok: false,
      error: expect.stringContaining('rebind'),
    });
    expect(pipeline.currentStage()).toBe('approved');
  });

  it('invalidates a handoff immediately on actual input changes and refuses to refresh stale facts', () => {
    const p = project();
    bindQualityProfile(p);
    const store = new PipelineStateStore(p.specDir, { projectRoot: p.root });
    store.writeHandoff('planning', { status: 'done', summary: 'Bound rules.' });
    put(p.root, 'tool.json', { version: 2 });
    expect(store.findStaleHandoffs()).toEqual([
      expect.objectContaining({
        id: 'planning',
        changes: [expect.objectContaining({ path: 'quality-inputs.json', reason: 'invalid' })],
      }),
    ]);
    expect(() => store.writeHandoff('planning', { status: 'done' })).toThrow(/rebind/);
  });

  it('blocks unsigned bundles at the opt-in pipeline gate without advancing state', async () => {
    const p = project();
    const pipeline = engine(p, [{ id: 'verification', validators: ['quality-profile-pass'] }]);
    pipeline.initialize('chore');
    bindQualityProfile(p);
    await runQualityProfile(p);
    const before = pipeline.store.read();
    expect(pipeline.advance()).toMatchObject({ ok: false, validator: 'quality-profile-pass' });
    expect(pipeline.store.read()).toEqual(before);
  });
  it('passes the strict gate only for current signed commands and externally supplied trust', async () => {
    const p = project();
    const key = keys();
    const pipeline = engine(p, [{ id: 'verification', validators: ['quality-profile-pass'] }]);
    pipeline.initialize('chore');
    bindQualityProfile(p);
    await runQualityProfile({ ...p, signingKeyFile: key.signingKeyFile });
    const previous = process.env.LOOM_RECEIPT_PUBLIC_KEY;
    process.env.LOOM_RECEIPT_PUBLIC_KEY = key.publicKey;
    try {
      expect(pipeline.advance()).toMatchObject({ ok: true, complete: true });
    } finally {
      if (previous === undefined) delete process.env.LOOM_RECEIPT_PUBLIC_KEY;
      else process.env.LOOM_RECEIPT_PUBLIC_KEY = previous;
    }
  });
  it('invalidates a stage handoff after explicit rebinding', () => {
    const p = project();
    bindQualityProfile(p);
    const store = new PipelineStateStore(p.specDir, { projectRoot: p.root });
    store.writeHandoff('planning', {
      status: 'done',
      summary: 'Bound project rules.',
      artifacts: ['spec.md'],
    });
    put(p.root, 'tool.json', { version: 2 });
    bindQualityProfile({ ...p, replace: true });
    expect(store.findStaleHandoffs()).toEqual([expect.objectContaining({ id: 'planning' })]);
  });
  it('invalidates an existing approval when the quality binding changes', () => {
    const p = project();
    const pipeline = engine(p, [
      { id: 'approved', gate: 'human-approval' },
      { id: 'verification' },
      { id: 'finish' },
    ]);
    bindQualityProfile(p);
    pipeline.initialize('chore');
    expect(pipeline.approve().ok).toBe(true);
    put(p.root, 'tool.json', { version: 2 });
    bindQualityProfile({ ...p, replace: true });
    expect(pipeline.advance()).toMatchObject({
      ok: false,
      error: expect.stringContaining('Stale approval'),
    });
  });
});
