import { existsSync, mkdirSync, realpathSync } from 'node:fs';
import { join, relative } from 'node:path';
import { captureCodeSnapshot, resolveVerificationDirectory } from './code-snapshot.js';
import { captureCorrectionMemory } from './memory-promotion.js';
import { evaluateReviewIndependence } from './model-policy.js';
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

function isResolutionVerified(finding, artifact, checked, expectedHash) {
  const receipt = checked.receipt;
  return (
    artifact.sha256 === expectedHash &&
    checked.ok &&
    receipt?.verdict === 'pass' &&
    Boolean(receipt?.resolved_findings?.includes(finding.id)) &&
    (!finding.requirement_id || Boolean(receipt?.requirements?.includes(finding.requirement_id))) &&
    (!finding.behavior_id || Boolean(receipt?.behaviors?.includes(finding.behavior_id)))
  );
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
        if (!isResolutionVerified(finding, artifact, checked, expectedHash)) {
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

export function readTaskExecutedBy(specDir, taskId, receipt) {
  if (receipt?.executed_by) return receipt.executed_by;
  for (const rel of [`task-states/${taskId}.state.json`, `handoffs/${taskId}.json`]) {
    const abs = join(specDir, rel);
    if (!existsSync(abs)) continue;
    try {
      const parsed = JSON.parse(readPolicyArtifact(specDir, rel).bytes.toString('utf8'));
      if (parsed?.executed_by) return parsed.executed_by;
    } catch {
      // Ignore malformed optional sidecar when reading executed_by metadata.
    }
  }
  return null;
}

function collectLatestReviews(specDir, taskIds) {
  const latest = new Map();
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
  return latest;
}

export function validateReviewReceipts({
  specDir, projectRoot, requiredReviewers = DEFAULT_REVIEWERS,
  trustedPublicKey, executionPublicKey, modelPolicy
}) {
  const errors = [];
  const warnings = [];
  const independenceByReview = {};
  let latest = new Map();
  try {
    if (!Array.isArray(requiredReviewers) || !requiredReviewers.length ||
      requiredReviewers.some(role => typeof role !== 'string' || !/^[a-z][a-z0-9-]{0,63}$/.test(role)) ||
      new Set(requiredReviewers).size !== requiredReviewers.length) {
      throw new Error('required_reviewers must be a nonempty unique role array');
    }
    const tasks = readTaskPolicies(specDir);
    latest = collectLatestReviews(specDir, new Set(tasks.map(task => task.id)));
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
        if (modelPolicy) {
          const ind = evaluateReviewIndependence(modelPolicy, {
            complexity: task.complexity,
            executedBy: readTaskExecutedBy(specDir, task.id, selected.receipt),
            reviewedBy: selected.receipt.reviewed_by || null,
          });
          independenceByReview[`${task.id}:${role}`] = ind.model_independence;
          if (!ind.ok) errors.push(...ind.errors.map(err => `${task.id}/${role}: ${err}`));
          warnings.push(...ind.warnings.map(warn => `${task.id}/${role}: ${warn}`));
        }
      }
    }
    // A reviewer PASS cannot override a known unresolved blocking finding.
    errors.push(...validateBlockingFindings({ specDir, projectRoot, trustedPublicKey: executionPublicKey }).errors);
  } catch (error) {
    errors.push(error.message);
  }
  return {
    ok: errors.length === 0,
    errors,
    ...(warnings.length ? { warnings } : {}),
    ...(modelPolicy ? { model_independence: independenceByReview } : {}),
    review_count: latest.size
  };
}

function captureReviewRejectionMemory({ root, spec, taskId, role, actor, verdict, findings }) {
  if (!['fail', 'blocked', 'changes_requested'].includes(verdict)) return;
  try {
    const primaryFinding = findings.findings?.[0];
    const summary =
      primaryFinding?.message ||
      primaryFinding?.summary ||
      primaryFinding?.description ||
      primaryFinding?.id ||
      verdict;
    const findingKey =
      primaryFinding?.rule ||
      primaryFinding?.category ||
      (primaryFinding?.kind && primaryFinding?.message
        ? `${primaryFinding.kind}-${primaryFinding.message}`
        : `${role}-${verdict}`);
    captureCorrectionMemory({
      projectRoot: root,
      reason: `Review (${role}) rejected ${taskId} [${verdict}]: ${summary}`,
      why: 'Captured immediately on non-passing review receipt to prevent repeat review rejections.',
      stage: 'task-review',
      specDir: relative(root, spec).replaceAll('\\', '/'),
      tags: ['review-rejection', role, taskId],
      rootCauseKey: findingKey,
      author: actor || 'loom-review-gate',
    });
  } catch {
    // Best-effort capture; never fail review receipt recording.
  }
}

export function recordReview({
  projectRoot, specDir, taskId, role, actor, verdict, reportFile, findingsFile, signingKeyFile,
  reviewedBy, executedBy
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
        findings_file: findingsFile, findings_sha256: findings.sha256 },
      reviewedBy,
      executedBy
    });
    if (!built.ok) return built;
    const receipt = signingKey ? signReceipt(built.receipt, signingKey) : built.receipt;
    mkdirSync(join(spec, 'receipts'), { recursive: true });
    policyArtifactPath(spec, 'receipts');
    mkdirSync(join(spec, 'receipts', 'reviews'), { recursive: true });
    policyArtifactPath(spec, 'receipts/reviews');
    const written = writeReceipt({ specDir: spec, subdir: 'reviews', receipt });
    captureReviewRejectionMemory({ root, spec, taskId, role, actor, verdict, findings });
    return { ok: true, path: written.path, verdict, signed: Boolean(signingKey), semantic_verification: 'reviewer-declared' };
  } catch (error) {
    errors.push(error.message);
    return { ok: false, errors };
  }
}
