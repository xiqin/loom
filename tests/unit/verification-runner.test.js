import { afterEach, describe, expect, it } from 'vitest';
import { generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runVerification } from '../../src/core/verification-runner.js';
import { validateReceiptFile, signReceipt } from '../../src/core/receipts.js';
import { isReportPassing, validateReportEvidence } from '../../src/core/artifact-checker.js';
import { validateReceiptContract } from '../../src/core/receipt-contract.js';
import { verificationProject } from '../helpers/verification-project.js';

const roots = [];
function project() {
  const value = verificationProject();
  roots.push(value.root);
  return value;
}
function keys() {
  const dir = mkdtempSync(join(tmpdir(), 'loom-signing-'));
  roots.push(dir);
  const pair = generateKeyPairSync('ed25519', {
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' }
  });
  const signingKeyFile = join(dir, 'private.pem');
  writeFileSync(signingKeyFile, pair.privateKey, { mode: 0o600 });
  return { ...pair, signingKeyFile };
}
function run(project, code = 'console.log("verified")', options = {}) {
  return runVerification({ projectRoot: project.root, specDir: project.specDir,
    command: process.execPath, args: ['-e', code], ...options });
}
function receipt(result) {
  return JSON.parse(readFileSync(result.receipt_path, 'utf8'));
}
function check(project, result, options = {}) {
  return validateReceiptFile(result.receipt_path, [], {
    specDir: project.specDir, projectRoot: project.root, requireVersionBinding: true, ...options
  });
}
function report(result) { return readFileSync(result.report_path, 'utf8'); }

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe('verification command execution', () => {
  it.each(['executing', 'verification'])('includes host fallback in %s without changing evidence verdicts', async stage => {
    const p = project();
    mkdirSync(join(p.specDir, 'task-states'));
    writeFileSync(join(p.specDir, 'task-states/T1.state.json'), JSON.stringify({
      task_id: 'T1', status: 'done', dispatch_history: [{
        role: 'implementer', outcome: 'host_fallback', target_model: 'coder', target_effort: 'high',
        actual_model: null, actual_effort: null, reason: 'tool_unavailable',
      }],
    }));
    const result = await run(p, 'console.log("verified")', { stage });
    expect(report(result)).toContain('T1 | implementer | coder | high | 未知 | 未知 | 宿主兜底 | tool_unavailable');
    expect(validateReportEvidence(p.specDir, report(result), { projectRoot: p.root }).ok).toBe(true);
  });

  it('records actual stdout/stderr and validates a version-bound local receipt without .loom', async () => {
    const p = project();
    const result = await run(p, 'console.log("actual-out"); console.error("actual-err")');
    expect(result.ok).toBe(true);
    expect(readFileSync(result.log_path, 'utf8')).toContain('actual-out');
    expect(readFileSync(result.log_path, 'utf8')).toContain('actual-err');
    expect(check(p, result)).toMatchObject({ ok: true, versionBound: true, authenticated: false });
    expect(validateReceiptContract(receipt(result))).toEqual([]);
    expect(validateReportEvidence(p.specDir, report(result), { projectRoot: p.root }).ok).toBe(true);
    expect(existsSync(join(p.root, '.loom'))).toBe(false);
    expect(result.semantic_verification).toBe('not_performed');
  });

  it('records a nonzero exit as valid failure evidence rather than a passing report', async () => {
    const p = project();
    const result = await run(p, 'console.error("assertion failed"); process.exit(7)');
    expect(result).toMatchObject({ ok: false, verdict: 'fail', exit_code: 7 });
    expect(check(p, result).ok).toBe(true);
    expect(receipt(result).execution.exit_code).toBe(7);
    expect(isReportPassing(p.specDir, 'verify-report.md', { requireEvidence: true, projectRoot: p.root })).toBe(false);
  });

  it('records spawn errors and never emits PASS for an absent executable', async () => {
    const p = project();
    const result = await run(p, '', { command: 'loom-definitely-not-installed-782316', args: [] });
    expect(result.ok).toBe(false);
    expect(receipt(result).execution.error).toMatch(/ENOENT/);
    expect(check(p, result).ok).toBe(true);
  });

  it('terminates a timed-out process and records failure', async () => {
    const p = project();
    const result = await run(p, 'setInterval(() => {}, 1000)', { timeoutMs: 500 });
    expect(result.ok).toBe(false);
    expect(receipt(result).execution.timed_out).toBe(true);
    expect(check(p, result).ok).toBe(true);
  });

  it('limits output and fails instead of accepting truncated evidence', async () => {
    const p = project();
    const result = await run(p, 'process.stdout.write(Buffer.alloc(11 * 1024 * 1024, 120))');
    expect(result.ok).toBe(false);
    expect(receipt(result).execution.output_limited).toBe(true);
    expect(readFileSync(result.log_path).length).toBeLessThan(10 * 1024 * 1024 + 2048);
  });

  it('fails if the command changes source bytes even when it exits zero', async () => {
    const p = project();
    const result = await run(p, 'require("node:fs").writeFileSync("new-source.js", "changed")');
    expect(result).toMatchObject({ ok: false, exit_code: 0 });
    expect(receipt(result).execution.snapshot_after).not.toBe(receipt(result).execution.snapshot_before);
    expect(check(p, result).errors.join(' ')).toContain('stale');
  });

  it('records failure when the post-execution snapshot cannot be read', async () => {
    const p = project();
    const result = await run(p, 'require("node:fs").renameSync(".git", "ignored-git")');
    expect(result.ok).toBe(false);
    expect(receipt(result).execution.snapshot_after).toBeNull();
    expect(readFileSync(result.log_path, 'utf8')).toContain('snapshotError');
  });

  it('passes shell metacharacters as literal argv', async () => {
    const p = project();
    const literal = 'a&b|c;$(echo hacked) "quoted" %PATH%';
    const result = await run(p, '', {
      args: ['-e', 'console.log(JSON.stringify(process.argv.slice(1)))', '--', literal]
    });
    expect(result.ok).toBe(true);
    expect(readFileSync(result.log_path, 'utf8')).toContain(JSON.stringify([literal]));
  });

  it.each([
    { timeoutMs: 0 }, { timeoutMs: NaN }, { timeoutMs: 3600001 },
    { args: ['bad\nargument'] }, { command: 'bad\rcommand' },
    { stage: 'planning' }, { requirements: ['invalid'] }, { behaviors: [null] }
  ])('rejects invalid options before running or creating artifacts: %j', async options => {
    const p = project();
    await expect(run(p, '', options)).rejects.toThrow();
    expect(existsSync(join(p.specDir, 'evidence'))).toBe(false);
  });

  it('rejects an unsafe artifact directory before executing the command', async () => {
    const p = project();
    await expect(run(p, '', { specDir: 'src/feature' })).rejects.toThrow(/specs/);
    expect(existsSync(join(p.root, 'src'))).toBe(false);
  });

  it('rejects a missing spec below a junction to source without creating outputs', async () => {
    const p = project();
    const source = join(p.root, 'src');
    mkdirSync(source);
    symlinkSync(source, join(p.root, 'qa'), process.platform === 'win32' ? 'junction' : 'dir');
    await expect(run(p, '', { specDir: 'qa/missing' })).rejects.toThrow(/specs/);
    expect(existsSync(join(source, 'missing'))).toBe(false);
  });

  it('rejects an output-directory junction outside the spec', async () => {
    const p = project();
    const outside = join(p.root, 'ignored');
    mkdirSync(outside);
    symlinkSync(outside, join(p.specDir, 'evidence'), process.platform === 'win32' ? 'junction' : 'dir');
    await expect(run(p)).rejects.toThrow(/escapes/);
  });

  it('does not store private signing keys inside the project', async () => {
    const p = project();
    const key = keys();
    const localKey = join(p.root, 'private.pem');
    writeFileSync(localKey, key.privateKey);
    await expect(run(p, '', { signingKeyFile: localKey })).rejects.toThrow(/outside/);
  });
});

describe('receipt authentication and freshness', () => {
  it('authenticates with a separately supplied Ed25519 public key', async () => {
    const p = project();
    const key = keys();
    const result = await run(p, undefined, { signingKeyFile: key.signingKeyFile });
    expect(result.signed).toBe(true);
    expect(check(p, result, { requireRunner: true, trustedPublicKey: key.publicKey }))
      .toMatchObject({ ok: true, authenticated: true, versionBound: true });
    expect(validateReportEvidence(p.specDir, report(result), {
      projectRoot: p.root, requireRunner: true, trustedPublicKey: key.publicKey, expectedStage: 'verification'
    }).ok).toBe(true);
  });

  it('refuses trusted mode without an external key even when a receipt is signed', async () => {
    const p = project();
    const result = await run(p, undefined, { signingKeyFile: keys().signingKeyFile });
    expect(check(p, result, { requireRunner: true }).errors.join(' ')).toContain('trusted public key');
  });

  it('does not authenticate an unsigned local execution', async () => {
    const p = project();
    const result = await run(p);
    expect(check(p, result, { requireRunner: true, trustedPublicKey: keys().publicKey }).ok).toBe(false);
  });

  it('rejects signatures from an untrusted key', async () => {
    const p = project();
    const result = await run(p, undefined, { signingKeyFile: keys().signingKeyFile });
    expect(check(p, result, { trustedPublicKey: keys().publicKey }).ok).toBe(false);
  });

  it('rejects a changed signed field even when the log hash is intact', async () => {
    const p = project();
    const key = keys();
    const result = await run(p, undefined, { signingKeyFile: key.signingKeyFile });
    writeFileSync(result.receipt_path, JSON.stringify({ ...receipt(result), actor: 'forged' }));
    expect(check(p, result, { trustedPublicKey: key.publicKey }).errors.join(' ')).toContain('signature');
  });

  it('rejects a modified log even with a valid receipt signature', async () => {
    const p = project();
    const key = keys();
    const result = await run(p, undefined, { signingKeyFile: key.signingKeyFile });
    writeFileSync(result.log_path, 'fabricated success\n');
    expect(check(p, result, { trustedPublicKey: key.publicKey }).errors.join(' ')).toContain('log_sha256 mismatch');
  });

  it('rejects new untracked source after successful signed execution', async () => {
    const p = project();
    const key = keys();
    const result = await run(p, undefined, { signingKeyFile: key.signingKeyFile });
    writeFileSync(join(p.root, 'unverified.js'), 'unverified code\n');
    expect(check(p, result, { trustedPublicKey: key.publicKey }).errors.join(' ')).toContain('stale');
  });

  it('rejects a report that relabels signed command fields', async () => {
    const p = project();
    const result = await run(p);
    const relabeled = report(result).replace(/^evidence-command:.+$/m, 'evidence-command: ["unexecuted"]');
    expect(validateReportEvidence(p.specDir, relabeled, { projectRoot: p.root }).errors.join(' ')).toContain('do not match');
  });

  it('rejects a report receipt path traversal', async () => {
    const p = project();
    const result = await run(p);
    const changed = report(result).replace(/^evidence-receipt:.+$/m, 'evidence-receipt: ../../outside.json');
    expect(validateReportEvidence(p.specDir, changed, { projectRoot: p.root }).errors.join(' ')).toContain('escapes');
  });

  it('rejects a report receipt directory junction escape', async () => {
    const p = project();
    const result = await run(p);
    const outside = join(p.root, 'ignored');
    mkdirSync(outside);
    writeFileSync(join(outside, 'receipt.json'), JSON.stringify(receipt(result)));
    symlinkSync(outside, join(p.specDir, 'borrowed'), process.platform === 'win32' ? 'junction' : 'dir');
    const changed = report(result).replace(/^evidence-receipt:.+$/m, 'evidence-receipt: borrowed/receipt.json');
    expect(validateReportEvidence(p.specDir, changed, { projectRoot: p.root }).errors.join(' ')).toContain('escapes');
  });

  it('rejects evidence relabeled independently of its execution argv', async () => {
    const p = project();
    const result = await run(p);
    const changed = receipt(result);
    changed.evidence[0].command = 'unexecuted';
    writeFileSync(result.receipt_path, JSON.stringify(changed));
    expect(check(p, result).errors.join(' ')).toContain('does not match execution');
  });

  it('rejects malformed trusted key material with diagnostics', async () => {
    const p = project();
    const result = await run(p);
    expect(check(p, result, { trustedPublicKey: 'not-a-public-key' }).errors.join(' ')).toContain('invalid');
  });

  it('rejects a receipt borrowed from the wrong pipeline stage', async () => {
    const p = project();
    const result = await run(p, undefined, { stage: 'executing' });
    expect(validateReportEvidence(p.specDir, report(result), {
      projectRoot: p.root, expectedStage: 'verification'
    }).errors.join(' ')).toContain('stage mismatch');
  });

  it('forces receipt validation in strict mode even without requireEvidence', () => {
    const p = project();
    writeFileSync(join(p.specDir, 'verify-report.md'), 'verdict: PASS\n');
    expect(isReportPassing(p.specDir, 'verify-report.md', { requireRunner: true })).toBe(false);
  });

  it('checks a declared v2 receipt even in a legacy gate with no evidence flag', () => {
    const p = project();
    writeFileSync(join(p.specDir, 'verify-report.md'), 'verdict: PASS\nevidence-receipt: missing.json\n');
    expect(isReportPassing(p.specDir, 'verify-report.md', { projectRoot: p.root })).toBe(false);
  });

  it('rejects malformed JSON receipt structure without throwing', async () => {
    const p = project();
    const result = await run(p);
    writeFileSync(result.receipt_path, JSON.stringify({ ...receipt(result), evidence: [null] }));
    expect(check(p, result).ok).toBe(false);
  });

  it('rejects a signed failure relabeled as pass', async () => {
    const p = project();
    const key = keys();
    const result = await run(p, 'process.exit(4)');
    const forged = signReceipt({ ...receipt(result), verdict: 'pass' }, key.privateKey);
    writeFileSync(result.receipt_path, JSON.stringify(forged));
    expect(check(p, result, { trustedPublicKey: key.publicKey }).errors.join(' ')).toContain('passing execution');
  });

  it('does not infer trusted provenance from a legacy receipt', async () => {
    const p = project();
    const result = await run(p);
    const legacy = receipt(result);
    delete legacy.schema_version;
    delete legacy.snapshot;
    delete legacy.execution;
    writeFileSync(result.receipt_path, JSON.stringify(legacy));
    expect(validateReceiptFile(result.receipt_path, [], { specDir: p.specDir }).ok).toBe(true);
    expect(check(p, result, { requireRunner: true }).errors.join(' ')).toContain('v2 execution receipt');
  });
});
