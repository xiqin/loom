import { mkdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { captureCodeSnapshot, resolveVerificationDirectory } from './code-snapshot.js';
import { listPolicyArtifacts, policyArtifactPath, readPolicyArtifact } from './policy-artifacts.js';
import { validateFindingsContract, validateReceiptContract } from './receipt-contract.js';
import { buildReceipt, loadReceiptSigningKey, signReceipt, validateReceiptFile, writeReceipt } from './receipts.js';
import { readTaskPolicies } from './task-policies.js';

export const DEFAULT_REVIEWERS = Object.freeze(['standards', 'spec']);
const BLOCKING = new Set(['error', 'blocker']);

function findingsIn(specDir, file) {
  const artifact = readPolicyArtifact(specDir, file);
  const data = JSON.parse(artifact.bytes.toString('utf8'));
  const errors = validateFindingsContract(data);
  if (errors.length) throw new Error(`${file}: ${errors.join('; ')}`);
  return { ...artifact, findings: data.findings };
}

export function validateBlockingFindings({ specDir, projectRoot, trustedPublicKey }) {
  const errors = [];
  const blocking = [];
  const seen = new Set();
  const checkedReceipts = new Map();
  try {
    const files = listPolicyArtifacts(specDir, 'findings', /\.json$/);
    if (!files.length) throw new Error('Findings gate requires a findings/*.json ledger; an explicit empty findings array is allowed');
    for (const file of files) {
      for (const finding of findingsIn(specDir, file).findings) {
        if (seen.has(finding.id)) throw new Error(`Duplicate finding ID: ${finding.id}`);
        seen.add(finding.id);
        if (!BLOCKING.has(finding.severity)) continue;
        if (finding.status !== 'resolved') {
          blocking.push(finding.id);
          errors.push(`Open ${finding.severity}: ${finding.id}`);
          continue;
        }
        const { receipt_file: receiptFile, receipt_sha256: expectedHash } = finding.resolution;
        if (!/^receipts\/tests\/[^/\\]+\.json$/.test(receiptFile)) throw new Error(`Resolution for ${finding.id} must reference receipts/tests/*.json`);
        if (!checkedReceipts.has(receiptFile)) {
          const artifact = readPolicyArtifact(specDir, receiptFile);
          const checked = validateReceiptFile(artifact.path, [], {
            specDir, projectRoot, requireRunner: true, trustedPublicKey
          });
          checkedReceipts.set(receiptFile, { artifact, checked });
        }
        const { artifact, checked } = checkedReceipts.get(receiptFile);
        const receipt = checked.receipt;
        if (artifact.sha256 !== expectedHash || !checked.ok || receipt?.verdict !== 'pass' ||
          !receipt?.resolved_findings?.includes(finding.id) ||
          (finding.requirement_id && !receipt?.requirements?.includes(finding.requirement_id)) ||
          (finding.behavior_id && !receipt?.behaviors?.includes(finding.behavior_id))) {
          blocking.push(finding.id);
          errors.push(`Unverified resolution: ${finding.id}${checked.errors.length ? ` (${checked.errors.join('; ')})` : ''}`);
        }
      }
    }
  } catch (error) {
    errors.push(error.message);
  }
  return { ok: errors.length === 0, errors, blocking, finding_count: seen.size };
}

export function validateReviewReceipts({
  specDir, projectRoot, requiredReviewers = DEFAULT_REVIEWERS,
  trustedPublicKey, executionPublicKey
}) {
  const errors = [];
  const latest = new Map();
  try {
    if (!Array.isArray(requiredReviewers) || !requiredReviewers.length ||
      requiredReviewers.some(role => typeof role !== 'string' || !/^[a-z][a-z0-9-]{0,63}$/.test(role)) ||
      new Set(requiredReviewers).size !== requiredReviewers.length) {
      throw new Error('required_reviewers must be a nonempty unique role array');
    }
    const tasks = readTaskPolicies(specDir);
    const taskIds = new Set(tasks.map(task => task.id));
    const files = listPolicyArtifacts(specDir, 'receipts/reviews', /\.json$/);
    for (const file of files) {
      const artifact = readPolicyArtifact(specDir, file);
      const receipt = JSON.parse(artifact.bytes.toString('utf8'));
      const contractErrors = validateReceiptContract(receipt);
      if (contractErrors.length || receipt.schema_version !== 3 || receipt.kind !== 'review') {
        throw new Error(`Review gate requires valid v3 review receipts: ${file} ${contractErrors.join('; ')}`);
      }
      if (!taskIds.has(receipt.task_id)) throw new Error(`Review references unknown task: ${receipt.task_id}`);
      const key = `${receipt.task_id}:${receipt.review.role}`;
      const current = latest.get(key);
      if (current && Date.parse(current.receipt.created_at) === Date.parse(receipt.created_at)) {
        current.ambiguous = true;
      } else if (!current || Date.parse(receipt.created_at) > Date.parse(current.receipt.created_at)) {
        latest.set(key, { receipt, path: artifact.path, ambiguous: false });
      }
    }
    for (const task of tasks) {
      for (const role of requiredReviewers) {
        const selected = latest.get(`${task.id}:${role}`);
        if (!selected) {
          errors.push(`Missing review: ${task.id}/${role}`);
          continue;
        }
        if (selected.ambiguous) {
          errors.push(`Ambiguous latest reviews for ${task.id}:${role}`);
          continue;
        }
        const checked = validateReceiptFile(selected.path, [], {
          specDir, projectRoot, requireSignature: true, trustedPublicKey
        });
        errors.push(...checked.errors);
        if (selected.receipt.verdict !== 'pass') errors.push(`Latest review is not pass: ${task.id}/${role}`);
      }
    }
    // A reviewer PASS cannot override a known unresolved blocking finding.
    errors.push(...validateBlockingFindings({ specDir, projectRoot, trustedPublicKey: executionPublicKey }).errors);
  } catch (error) {
    errors.push(error.message);
  }
  return { ok: errors.length === 0, errors, review_count: latest.size };
}

export function recordReview({
  projectRoot, specDir, taskId, role, actor, verdict, reportFile, findingsFile, signingKeyFile
}) {
  const errors = [];
  try {
    const root = realpathSync(projectRoot);
    const spec = resolveVerificationDirectory(root, specDir);
    const task = readTaskPolicies(spec).find(task => task.id === taskId);
    if (!task) throw new Error(`Unknown review task: ${taskId}`);
    const signingKey = signingKeyFile ? loadReceiptSigningKey({ projectRoot: root, specDir: spec, signingKeyFile }) : null;
    const report = readPolicyArtifact(spec, reportFile);
    const findings = findingsIn(spec, findingsFile);
    const built = buildReceipt({
      kind: 'review', stage: 'task-review', taskId, actor, verdict, specDir: spec, gitBinding: false,
      snapshot: captureCodeSnapshot(root, { specDir: spec }),
      review: { role, report_file: reportFile, report_sha256: report.sha256,
        findings_file: findingsFile, findings_sha256: findings.sha256 }
    });
    if (!built.ok) return built;
    const receipt = signingKey ? signReceipt(built.receipt, signingKey) : built.receipt;
    mkdirSync(join(spec, 'receipts'), { recursive: true });
    policyArtifactPath(spec, 'receipts');
    mkdirSync(join(spec, 'receipts', 'reviews'), { recursive: true });
    policyArtifactPath(spec, 'receipts/reviews');
    const written = writeReceipt({ specDir: spec, subdir: 'reviews', receipt });
    return { ok: true, path: written.path, verdict, signed: Boolean(signingKey), semantic_verification: 'reviewer-declared' };
  } catch (error) {
    errors.push(error.message);
    return { ok: false, errors };
  }
}
