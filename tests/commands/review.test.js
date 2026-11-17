import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateReceiptFile } from '../../src/core/receipts.js';
import { validateReviewReceipts } from '../../src/core/review-gates.js';
import { cleanupPolicyProject, policyProject } from '../helpers/policy-project.js';

const cliPath = fileURLToPath(new URL('../../bin/loom.js', import.meta.url));
const projects = [];
function project() {
  const p = policyProject();
  projects.push(p);
  writeFileSync(join(p.specDir, 'evidence', 'review.md'), '# Review\nverdict: PASS\nAcceptance and standards reviewed.\n');
  return p;
}
function cli(p, args) {
  return spawnSync(process.execPath, [cliPath, ...args], { cwd: p.root, encoding: 'utf8', timeout: 30000 });
}
function record(p, options = []) {
  return cli(p, ['review', 'record', '--spec-dir', 'specs/feature', '--task', 'T1',
    '--role', 'standards', '--actor', 'cli-reviewer', '--verdict', 'pass',
    '--report-file', 'evidence/review.md', '--findings-file', 'findings/current.json', ...options]);
}
afterEach(() => projects.splice(0).forEach(cleanupPolicyProject));

describe('review recording CLI', () => {
  it('records a signed current review without initializing .loom', () => {
    const p = project();
    const result = record(p, ['--signing-key', relative(p.root, p.signingKeyFile)]);
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    const review = JSON.parse(result.stdout);
    expect(review).toMatchObject({ ok: true, signed: true, verdict: 'pass' });
    expect(validateReceiptFile(review.path, [], {
      projectRoot: p.root, specDir: p.specDir, requireSignature: true, trustedPublicKey: p.publicKey
    }).ok).toBe(true);
    expect(validateReviewReceipts({ projectRoot: p.root, specDir: p.specDir,
      requiredReviewers: ['standards'], trustedPublicKey: p.publicKey }).ok).toBe(true);
    expect(existsSync(join(p.root, '.loom'))).toBe(false);
  });

  it('labels unsigned candidate reviews instead of implying trusted provenance', () => {
    const p = project();
    const result = record(p);
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout).signed).toBe(false);
    expect(validateReviewReceipts({ projectRoot: p.root, specDir: p.specDir,
      requiredReviewers: ['standards'], trustedPublicKey: p.publicKey }).ok).toBe(false);
  });

  it('rejects a Markdown verdict that contradicts requested PASS', () => {
    const p = project();
    writeFileSync(join(p.specDir, 'evidence', 'review.md'), 'verdict: FAIL\nNeeds changes.\n');
    const result = record(p);
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stdout).errors.join(' ')).toContain('contradicts');
  });

  it('persists a rejection while returning exit 1', () => {
    const p = project();
    writeFileSync(join(p.specDir, 'evidence', 'review.md'), 'verdict: FAIL\nNeeds changes.\n');
    const result = record(p, ['--verdict', 'fail', '--signing-key', p.signingKeyFile]);
    expect(result.status).toBe(1);
    const review = JSON.parse(result.stdout);
    expect(review).toMatchObject({ ok: true, verdict: 'fail', signed: true });
    expect(existsSync(review.path)).toBe(true);
  });

  it('rejects invalid reviewer role input with structured diagnostics', () => {
    const p = project();
    const result = record(p, ['--role', '../untrusted']);
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stdout).ok).toBe(false);
  });

  it('records repeated explicit finding IDs on a real execution receipt', () => {
    const p = project();
    const result = cli(p, ['verify', 'run', '--spec-dir', 'specs/feature', '--signing-key', p.signingKeyFile,
      '--requirement', 'REQ-001', '--behavior', 'REQ-001-B01', '--resolves', 'F-1', '--resolves', 'F-2',
      '--', process.execPath, '-e', 'console.log("regressions verified")']);
    expect(result.status).toBe(0);
    const execution = JSON.parse(result.stdout);
    expect(JSON.parse(readFileSync(execution.receipt_path, 'utf8')).resolved_findings).toEqual(['F-1', 'F-2']);
    expect(basename(execution.log_path)).toMatch(/\.log$/);
  });

  it('checks a v3 review signature through the existing trusted receipt CLI', () => {
    const p = project();
    const publicKeyFile = join(p.keyDir, 'public.pem');
    writeFileSync(publicKeyFile, p.publicKey);
    const recorded = record(p, ['--signing-key', p.signingKeyFile]);
    const result = cli(p, ['verify', 'check', '--receipt', JSON.parse(recorded.stdout).path,
      '--require-trusted', '--public-key', publicKeyFile]);
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ ok: true, authenticated: true, version_bound: true });
  });

  it('rejects duplicate finding IDs before running a command', () => {
    const p = project();
    const result = cli(p, ['verify', 'run', '--spec-dir', 'specs/feature', '--resolves', 'F-1', '--resolves', 'F-1',
      '--', process.execPath, '-e', 'require("node:fs").writeFileSync("should-not-exist", "side effect")']);
    expect(result.status).toBe(1);
    expect(existsSync(join(p.root, 'should-not-exist'))).toBe(false);
    expect(JSON.parse(result.stderr).errors.join(' ')).toContain('unique');
  });
});
