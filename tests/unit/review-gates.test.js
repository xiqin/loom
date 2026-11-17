import { afterEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { recordReview, validateBlockingFindings, validateReviewReceipts } from '../../src/core/review-gates.js';
import { validateReceiptFile } from '../../src/core/receipts.js';
import { captureCodeSnapshot } from '../../src/core/code-snapshot.js';
import { runVerification } from '../../src/core/verification-runner.js';
import { cleanupPolicyProject, issueReview, policyProject, rewriteReview, writeFindings, writeTask } from '../helpers/policy-project.js';
import { git } from '../helpers/verification-project.js';

const projects = [];
function project() {
  const p = policyProject();
  projects.push(p);
  return p;
}
function check(p, options = {}) {
  return validateReviewReceipts({
    specDir: p.specDir, projectRoot: p.root, requiredReviewers: ['standards'],
    trustedPublicKey: p.publicKey, executionPublicKey: p.publicKey, ...options
  });
}
function checkFindings(p, options = {}) {
  return validateBlockingFindings({ specDir: p.specDir, projectRoot: p.root, trustedPublicKey: p.publicKey, ...options });
}
function finding(patch = {}) {
  return { id: 'F-1', kind: 'missing', severity: 'blocker', message: 'Atomicity needs verification',
    requirement_id: 'REQ-001', behavior_id: 'REQ-001-B01', ...patch };
}
async function execution(p, options = {}) {
  return runVerification({
    projectRoot: p.root, specDir: p.specDir, command: process.execPath,
    args: ['-e', 'console.log("verified finding regression")'],
    signingKeyFile: p.signingKeyFile, resolvedFindings: ['F-1'],
    requirements: ['REQ-001'], behaviors: ['REQ-001-B01'], ...options
  });
}
function resolveFinding(p, result, patch = {}) {
  return finding({ status: 'resolved', resolution: {
    receipt_file: `receipts/tests/${basename(result.receipt_path)}`,
    receipt_sha256: createHash('sha256').update(readFileSync(result.receipt_path)).digest('hex')
  }, ...patch });
}
afterEach(() => projects.splice(0).forEach(cleanupPolicyProject));

describe('task review receipts', () => {
  it.each([[], 'standards', ['spec', 'spec'], ['../role']].map(roles => ({ roles })))(
    'rejects invalid role matrices through the standalone public API: %j', ({ roles }) => {
      const p = project();
      expect(check(p, { requiredReviewers: roles }).errors.join(' ')).toContain('required_reviewers');
    }
  );

  it('rejects a policy gate with no declared tasks', () => {
    const p = project();
    rmSync(join(p.specDir, 'tasks', 'T1.md'));
    expect(check(p).errors.join(' ')).toContain('at least one');
  });

  it.each(['# Task without frontmatter\n', '---\ninvalid scalar\n---\n# Task\n'])(
    'rejects missing or non-object task metadata: %j', text => {
      const p = project();
      writeFileSync(join(p.specDir, 'tasks', 'T1.md'), text);
      expect(check(p).ok).toBe(false);
    }
  );

  it('records and accepts a current signed role judgment', () => {
    const p = project();
    const result = issueReview(p);
    expect(result).toMatchObject({ ok: true, verdict: 'pass', signed: true, semantic_verification: 'reviewer-declared' });
    expect(check(p)).toMatchObject({ ok: true, review_count: 1 });
    expect(JSON.parse(readFileSync(result.path, 'utf8'))).toMatchObject({ kind: 'review', schema_version: 3, task_id: 'T1' });
  });

  it('requires each default reviewer role for each task', () => {
    const p = project();
    writeTask(p, ['source.js'], 'T2');
    issueReview(p, { role: 'standards' });
    issueReview(p, { role: 'spec' });
    const result = check(p, { requiredReviewers: undefined });
    expect(result.errors).toContain('Missing review: T2/standards');
    expect(result.errors).toContain('Missing review: T2/spec');
  });

  it('accepts both default roles without claiming separate agents ran them', () => {
    const p = project();
    issueReview(p, { role: 'standards' });
    issueReview(p, { role: 'spec' });
    expect(check(p, { requiredReviewers: undefined }).ok).toBe(true);
  });

  it('does not accept an unsigned candidate as trusted review', () => {
    const p = project();
    expect(issueReview(p, { signingKeyFile: undefined }).signed).toBe(false);
    expect(check(p).errors.join(' ')).toContain('signature');
  });

  it('requires an external trusted review key', () => {
    const p = project();
    issueReview(p);
    expect(check(p, { trustedPublicKey: undefined }).errors.join(' ')).toContain('trusted public key');
  });

  it('rejects a different externally supplied key', () => {
    const p = project();
    issueReview(p);
    expect(check(p, { trustedPublicKey: project().publicKey }).ok).toBe(false);
  });

  it('rejects a report changed after signature issuance', () => {
    const p = project();
    issueReview(p);
    writeFileSync(join(p.specDir, 'evidence', 'T1-standards.md'), 'edited PASS\n');
    expect(check(p).errors.join(' ')).toContain('report hash mismatch');
  });

  it('rejects a findings ledger changed after signature issuance', () => {
    const p = project();
    issueReview(p);
    writeFindings(p, [finding({ severity: 'warning' })]);
    expect(check(p).errors.join(' ')).toContain('findings hash mismatch');
  });

  it('rejects stale evidence after an untracked source is added', () => {
    const p = project();
    issueReview(p);
    writeFileSync(join(p.root, 'new.js'), 'new source\n');
    expect(check(p).errors.join(' ')).toContain('stale');
  });

  it('rejects changed signed metadata', () => {
    const p = project();
    const result = issueReview(p);
    const receipt = JSON.parse(readFileSync(result.path, 'utf8'));
    receipt.actor = 'forged';
    writeFileSync(result.path, JSON.stringify(receipt));
    expect(check(p).errors.join(' ')).toContain('signature');
  });

  it('does not let an older PASS hide a newer rejection', () => {
    const p = project();
    const pass = issueReview(p);
    rewriteReview(p, pass, { created_at: '2026-01-01T00:00:00Z' });
    const fail = issueReview(p, { verdict: 'changes_requested' });
    rewriteReview(p, fail, { created_at: '2026-01-02T00:00:00Z' });
    expect(check(p).errors).toContain('Latest review is not pass: T1/standards');
  });

  it('allows a current PASS to supersede a historical rejection', () => {
    const p = project();
    const fail = issueReview(p, { verdict: 'fail' });
    rewriteReview(p, fail, { created_at: '2026-01-01T00:00:00Z' });
    const pass = issueReview(p);
    rewriteReview(p, pass, { created_at: '2026-01-02T00:00:00Z' });
    expect(check(p).ok).toBe(true);
  });

  it('rejects conflicting latest review timestamps', () => {
    const p = project();
    const first = issueReview(p);
    const second = issueReview(p);
    rewriteReview(p, first, { created_at: '2026-01-01T00:00:00Z' });
    rewriteReview(p, second, { created_at: '2026-01-01T00:00:00Z' });
    expect(check(p).errors.join(' ')).toContain('Ambiguous latest');
  });

  it('does not treat superseded timestamp ties as conflicting latest reviews', () => {
    const p = project();
    const first = issueReview(p);
    const second = issueReview(p);
    const third = issueReview(p);
    rewriteReview(p, first, { created_at: '2026-01-01T00:00:00Z' });
    rewriteReview(p, second, { created_at: '2026-01-01T00:00:00Z' });
    rewriteReview(p, third, { created_at: '2026-01-02T00:00:00Z' });
    expect(check(p).ok).toBe(true);
  });

  it('rejects unknown task IDs rather than accepting orphan reviews', () => {
    const p = project();
    const result = issueReview(p);
    rewriteReview(p, result, { task_id: 'T99' });
    expect(check(p).errors.join(' ')).toContain('unknown task');
  });

  it('rejects a legacy PASS receipt at a strict review gate', () => {
    const p = project();
    const result = issueReview(p);
    const receipt = JSON.parse(readFileSync(result.path, 'utf8'));
    delete receipt.schema_version;
    writeFileSync(result.path, JSON.stringify(receipt));
    expect(check(p).errors.join(' ')).toContain('v3 review');
  });

  it('rejects malformed JSON among review records', () => {
    const p = project();
    const result = issueReview(p);
    writeFileSync(result.path, '{invalid');
    expect(check(p).ok).toBe(false);
  });

  it('cannot satisfy review by deleting the receipts directory', () => {
    const p = project();
    issueReview(p);
    rmSync(join(p.specDir, 'receipts', 'reviews'), { recursive: true });
    expect(check(p).ok).toBe(false);
  });

  it('rejects a review report verdict contradicting its declared PASS before writing', () => {
    const p = project();
    const result = issueReview(p, { report: 'verdict: FAIL\nNeeds fixes.\n' });
    expect(result.ok).toBe(false);
    expect(result.errors.join(' ')).toContain('contradicts');
  });

  it('cannot override an open blocker by signing PASS', () => {
    const p = project();
    writeFindings(p, [finding()]);
    issueReview(p);
    expect(check(p).errors).toContain('Open blocker: F-1');
  });

  it('rejects report traversal outside the spec', () => {
    const p = project();
    const result = recordReview({ projectRoot: p.root, specDir: p.specDir, taskId: 'T1', role: 'standards',
      actor: 'reviewer', verdict: 'pass', reportFile: '../../source.js', findingsFile: 'findings/current.json' });
    expect(result.ok).toBe(false);
    expect(result.errors.join(' ')).toContain('escapes');
  });

  it('rejects a report directory junction escape', () => {
    const p = project();
    writeFileSync(join(p.keyDir, 'report.md'), 'external report\n');
    symlinkSync(p.keyDir, join(p.specDir, 'evidence', 'borrowed'), process.platform === 'win32' ? 'junction' : 'dir');
    const result = recordReview({ projectRoot: p.root, specDir: p.specDir, taskId: 'T1', role: 'standards',
      actor: 'reviewer', verdict: 'pass', reportFile: 'evidence/borrowed/report.md', findingsFile: 'findings/current.json' });
    expect(result.errors.join(' ')).toContain('escapes');
  });

  it('rejects an empty report after issuing a receipt', () => {
    const p = project();
    issueReview(p);
    writeFileSync(join(p.specDir, 'evidence', 'T1-standards.md'), '');
    expect(check(p).errors.join(' ')).toContain('empty');
  });

  it('rejects a review for a task that is absent at creation time', () => {
    const p = project();
    expect(issueReview(p, { taskId: 'T9' }).ok).toBe(false);
  });

  it('leaves the repository without .loom when used through the standalone API', () => {
    const p = project();
    issueReview(p);
    expect(existsSync(join(p.root, '.loom'))).toBe(false);
  });
});

describe('blocking findings and actual resolution evidence', () => {
  it('accepts an explicitly empty findings ledger', () => {
    const p = project();
    expect(checkFindings(p)).toMatchObject({ ok: true, finding_count: 0 });
  });

  it('rejects a missing ledger instead of declaring zero blockers', () => {
    const p = project();
    rmSync(join(p.specDir, 'findings', 'current.json'));
    expect(checkFindings(p).ok).toBe(false);
  });

  it.each(['error', 'blocker'])('blocks an open %s even without an explicit status', severity => {
    const p = project();
    writeFindings(p, [finding({ severity })]);
    expect(checkFindings(p).blocking).toEqual(['F-1']);
  });

  it('does not block advisory warnings', () => {
    const p = project();
    writeFindings(p, [finding({ severity: 'warning' })]);
    expect(checkFindings(p).ok).toBe(true);
  });

  it('rejects malformed ledger JSON', () => {
    const p = project();
    writeFileSync(join(p.specDir, 'findings', 'current.json'), 'not-json');
    expect(checkFindings(p).ok).toBe(false);
  });

  it('rejects a schema-invalid status instead of assuming closure', () => {
    const p = project();
    writeFindings(p, [finding({ status: 'closed' })]);
    expect(checkFindings(p).errors.join(' ')).toContain('Findings schema');
  });

  it('rejects an unsupported severity instead of ignoring it', () => {
    const p = project();
    writeFindings(p, [finding({ severity: 'HIGH' })]);
    expect(checkFindings(p).ok).toBe(false);
  });

  it('rejects duplicate finding IDs across ledgers', () => {
    const p = project();
    writeFindings(p, [finding({ severity: 'warning' })]);
    writeFindings(p, [finding({ severity: 'warning' })], 'duplicate.json');
    expect(checkFindings(p).errors.join(' ')).toContain('Duplicate finding ID');
  });

  it('rejects resolved blockers without explicit evidence', () => {
    const p = project();
    writeFindings(p, [finding({ status: 'resolved' })]);
    expect(checkFindings(p).ok).toBe(false);
  });

  it('accepts a resolution bound to a current, signed actual execution', async () => {
    const p = project();
    writeFindings(p, [finding()]);
    const result = await execution(p);
    writeFindings(p, [resolveFinding(p, result)]);
    expect(checkFindings(p)).toMatchObject({ ok: true, blocking: [] });
  });

  it('rejects an unsigned resolution receipt', async () => {
    const p = project();
    const result = await execution(p, { signingKeyFile: undefined });
    writeFindings(p, [resolveFinding(p, result)]);
    expect(checkFindings(p).blocking).toEqual(['F-1']);
  });

  it('rejects a failed execution as closure evidence', async () => {
    const p = project();
    const result = await execution(p, { args: ['-e', 'process.exit(7)'] });
    writeFindings(p, [resolveFinding(p, result)]);
    expect(checkFindings(p).ok).toBe(false);
  });

  it.each(['resolvedFindings', 'requirements', 'behaviors'])('requires explicit finding context: %s', async field => {
    const p = project();
    const result = await execution(p, { [field]: [] });
    writeFindings(p, [resolveFinding(p, result)]);
    expect(checkFindings(p).ok).toBe(false);
  });

  it('rejects a replaced closure receipt even when the replacement is otherwise valid', async () => {
    const p = project();
    const result = await execution(p);
    const closed = resolveFinding(p, result);
    closed.resolution.receipt_sha256 = 'a'.repeat(64);
    writeFindings(p, [closed]);
    expect(checkFindings(p).ok).toBe(false);
  });

  it('invalidates closure after current source changes', async () => {
    const p = project();
    const result = await execution(p);
    writeFindings(p, [resolveFinding(p, result)]);
    writeFileSync(join(p.root, 'source.js'), 'new unverified implementation\n');
    expect(checkFindings(p).errors.join(' ')).toContain('stale');
  });

  it('cannot use a receipt outside the spec as closure evidence', () => {
    const p = project();
    writeFindings(p, [finding({ status: 'resolved', resolution: {
      receipt_file: '../elsewhere.json', receipt_sha256: 'a'.repeat(64)
    } })]);
    expect(checkFindings(p).ok).toBe(false);
  });

  it('does not silently skip nested findings directories', () => {
    const p = project();
    mkdirSync(join(p.specDir, 'findings', 'hidden'));
    expect(checkFindings(p).errors.join(' ')).toContain('nested directories');
  });

  it('avoids a receipt/ledger snapshot hash cycle when findings are not ignored', async () => {
    const p = project();
    writeFileSync(join(p.root, '.gitignore'), 'ignored/\n');
    git(p.root, 'add', '.gitignore');
    git(p.root, 'commit', '--quiet', '-m', 'track specs policy');
    const before = captureCodeSnapshot(p.root, { specDir: p.specDir });
    writeFindings(p, [finding()]);
    expect(captureCodeSnapshot(p.root, { specDir: p.specDir }).sha256).toBe(before.sha256);
    const result = await execution(p);
    writeFindings(p, [resolveFinding(p, result)]);
    expect(checkFindings(p).ok).toBe(true);
    expect(validateReceiptFile(result.receipt_path, [], {
      specDir: p.specDir, projectRoot: p.root, requireRunner: true, trustedPublicKey: p.publicKey
    }).ok).toBe(true);
  });
});
