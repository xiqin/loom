import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync, realpathSync } from 'node:fs';
import { basename, dirname, join, isAbsolute, relative, resolve } from 'node:path';
import { createHash, createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';
import { execSync } from 'node:child_process';
import { captureCodeSnapshot } from './code-snapshot.js';
import { validateReceiptContract } from './receipt-contract.js';
import { normalizeModelIdentity } from './model-identity.js';
import { readPolicyArtifact } from './policy-artifacts.js';
import { parseVerdict } from './report-verdict.js';

const VALID_KINDS = new Set(['approval', 'implementation', 'test', 'review', 'evaluation']);
const VALID_VERDICTS = new Set(['pass', 'fail', 'blocked', 'changes_requested', 'needs_context']);

function sha256File(path) {
  try {
    return createHash('sha256').update(readFileSync(path)).digest('hex');
  } catch {
    return null;
  }
}

function validateEvidence(receipt, specDir, errors, label) {
  if (receipt.evidence !== undefined && !Array.isArray(receipt.evidence)) {
    errors.push(`${label} evidence must be an array`);
    return;
  }
  const evidence = receipt.evidence || [];
  if (receipt.kind === 'test' && evidence.length === 0) {
    errors.push(`${label} test receipt requires evidence`);
  }
  for (const ev of evidence) {
    if (!ev || typeof ev !== 'object' || Array.isArray(ev)) {
      errors.push(`${label} evidence must contain objects`);
      continue;
    }
    if (typeof ev.command !== 'string' || !ev.command.trim()) errors.push(`${label} evidence missing command`);
    if (!Number.isInteger(ev.exit_code) || (receipt.verdict !== 'fail' && ev.exit_code !== 0)) {
      errors.push(`${label} evidence exit_code must be 0 unless recording failure, got ${ev.exit_code}`);
    }
    if (typeof ev.log_sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(ev.log_sha256)) {
      errors.push(`${label} evidence invalid log_sha256`);
    }
    if (typeof ev.log_file !== 'string' || !ev.log_file.trim()) {
      errors.push(`${label} evidence missing log_file`);
      continue;
    }
    const logPath = resolve(specDir, ev.log_file);
    if (isAbsolute(ev.log_file) || escapesDirectory(specDir, logPath)) {
      errors.push(`${label} evidence log_file escapes spec directory`);
      continue;
    }
    try {
      // Resolve symlinks as well as ".." before reading an evidence file.
      if (escapesDirectory(realpathSync(specDir), realpathSync(logPath))) {
        errors.push(`${label} evidence log_file escapes spec directory`);
        continue;
      }
      const log = readFileSync(logPath);
      if (!log.toString('utf8').trim()) errors.push(`${label} evidence log_file is empty`);
      if (createHash('sha256').update(log).digest('hex') !== ev.log_sha256) {
        errors.push(`${label} evidence log_sha256 mismatch`);
      }
    } catch {
      errors.push(`${label} evidence log_file missing or unreadable: ${ev.log_file}`);
    }
  }
}

function escapesDirectory(root, path) {
  const rel = relative(resolve(root), path);
  return rel === '..' || rel.startsWith('../') || rel.startsWith('..\\') || isAbsolute(rel);
}

function validateReviewArtifacts(receipt, root, errors) {
  for (const name of ['report', 'findings']) {
    try {
      const artifact = readPolicyArtifact(root, receipt.review[`${name}_file`]);
      if (artifact.sha256 !== receipt.review[`${name}_sha256`]) errors.push(`Review ${name} hash mismatch`);
      if (name === 'report') {
        const verdict = parseVerdict(artifact.bytes.toString('utf8'));
        if (verdict && (verdict === 'PASS') !== (receipt.verdict === 'pass')) errors.push('Review report verdict contradicts receipt');
      }
    } catch (error) {
      errors.push(`Review ${name}: ${error.message}`);
    }
  }
}

function safeGit(command, cwd) {
  try {
    return execSync(command, {
      cwd,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      windowsHide: true
    }).trim();
  } catch {
    return null;
  }
}

function fingerprintArtifacts(artifacts, specDir, errors) {
  const artifactFingerprints = {};
  for (const art of artifacts) {
    const abs = isAbsolute(art) ? art : join(specDir || process.cwd(), art);
    const sha = sha256File(abs);
    if (sha) artifactFingerprints[art] = sha;
    else errors.push(`Cannot fingerprint missing artifact: ${art}`);
  }
  return artifactFingerprints;
}

function receiptGitBinding(projectRoot, gitBinding) {
  let gitTree = null;
  let gitCommit = null;
  let diffSha256 = null;
  if (gitBinding && projectRoot) {
    gitTree = safeGit('git log -1 --format=%T', projectRoot);
    gitCommit = safeGit('git rev-parse HEAD', projectRoot);
    const diff = safeGit('git diff HEAD', projectRoot);
    if (diff !== null) diffSha256 = createHash('sha256').update(diff).digest('hex');
  }
  return {
    git_tree: gitTree || undefined,
    git_commit: gitCommit || undefined,
    diff_sha256: diffSha256 || undefined
  };
}

export function buildReceipt({ kind, stage, taskId, verdict, actor, specDir, artifacts = [], behaviors = [], requirements = [], evidence = [], projectRoot, gitBinding = true, execution, snapshot, review, resolvedFindings, executedBy, reviewedBy }) {
  const errors = [];
  if (!VALID_KINDS.has(kind)) errors.push(`Invalid receipt kind: ${kind}`);
  if (!stage) errors.push('Receipt requires stage');
  if (verdict && !VALID_VERDICTS.has(verdict)) errors.push(`Invalid verdict: ${verdict}`);
  if (taskId && !/^T\d+$/.test(taskId)) errors.push(`Invalid task_id: ${taskId}`);
  let normalizedExecutedBy;
  let normalizedReviewedBy;
  try {
    normalizedExecutedBy = normalizeModelIdentity(executedBy, 'executed_by');
    normalizedReviewedBy = normalizeModelIdentity(reviewedBy, 'reviewed_by');
  } catch (error) {
    errors.push(error.message);
  }
  validateEvidence({ kind, verdict, evidence }, resolve(specDir || process.cwd()), errors, 'Receipt');
  const artifactFingerprints = fingerprintArtifacts(artifacts, specDir, errors);
  const gitBindingFields = receiptGitBinding(projectRoot, gitBinding);
  const receipt = {
    ...(execution ? { schema_version: 2, execution, snapshot } : {}),
    ...(review ? { schema_version: 3, review, snapshot } : {}),
    ...(resolvedFindings ? { resolved_findings: resolvedFindings } : {}),
    ...(normalizedExecutedBy ? { executed_by: normalizedExecutedBy } : {}),
    ...(normalizedReviewedBy ? { reviewed_by: normalizedReviewedBy } : {}),
    kind,
    stage,
    task_id: taskId || undefined,
    created_at: new Date().toISOString(),
    actor: actor || undefined,
    verdict: verdict || undefined,
    artifact_fingerprints: artifactFingerprints,
    ...gitBindingFields,
    requirements,
    behaviors,
    evidence
  };
  errors.push(...validateReceiptContract(receipt));
  if (review && !errors.length) validateReviewArtifacts(receipt, resolve(specDir), errors);
  return { ok: errors.length === 0, errors, receipt };
}

function signingPayload(receipt) {
  const body = { ...receipt };
  delete body.signature;
  const ordered = value => {
    if (Array.isArray(value)) return value.map(ordered);
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.keys(value).sort().map(key => [key, ordered(value[key])]));
    }
    return value;
  };
  return Buffer.from(JSON.stringify(ordered(body)));
}

export function signReceipt(receipt, privateKey) {
  const key = createPrivateKey(privateKey);
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('Receipt signing requires an Ed25519 private key');
  return { ...receipt, signature: { algorithm: 'ed25519', value: sign(null, signingPayload(receipt), key).toString('base64') } };
}

export function loadReceiptSigningKey({ projectRoot, specDir, signingKeyFile }) {
  const root = realpathSync(projectRoot);
  const spec = resolve(specDir);
  const keyPath = realpathSync(resolve(root, signingKeyFile));
  if (!escapesDirectory(root, keyPath) || !escapesDirectory(spec, keyPath)) {
    throw new Error('Signing keys must be outside the project and spec directories');
  }
  const key = readFileSync(keyPath);
  if (createPrivateKey(key).asymmetricKeyType !== 'ed25519') throw new Error('Signing key must be Ed25519');
  return key;
}

export function writeReceipt({ specDir, subdir, receipt }) {
  const dir = join(specDir, 'receipts', subdir);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const suffix = process.hrtime ? process.hrtime().join('-') : Math.random().toString(36).slice(2, 8);
  const name = `${receipt.kind}-${stamp}-${suffix}.json`;
  const path = join(dir, name);
  writeFileSync(path, JSON.stringify(receipt, null, 2) + '\n', 'utf8');
  return { ok: true, path };
}

function validateArtifactFingerprints(receipt, root, path, errors) {
  if (receipt.artifact_fingerprints !== undefined) {
    if (!receipt.artifact_fingerprints || typeof receipt.artifact_fingerprints !== 'object' || Array.isArray(receipt.artifact_fingerprints)) {
      errors.push(`Receipt ${path} artifact_fingerprints must be an object`);
    } else {
      for (const [artifact, hash] of Object.entries(receipt.artifact_fingerprints)) {
        if (typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash) || sha256File(resolve(root, artifact)) !== hash) {
          errors.push(`Receipt ${path} artifact fingerprint mismatch or missing file: ${artifact}`);
        }
      }
    }
  }
}

function authenticateReceipt(receipt, trustedPublicKey, errors) {
  let authenticated = false;
  if (!trustedPublicKey) errors.push('A trusted public key supplied outside the receipt is required');
  else {
    try {
      const key = createPublicKey(trustedPublicKey);
      authenticated = key.asymmetricKeyType === 'ed25519' &&
        receipt.signature?.algorithm === 'ed25519' &&
        verify(null, signingPayload(receipt), key, Buffer.from(receipt.signature.value, 'base64'));
      if (!authenticated) errors.push('Receipt signature missing or invalid');
    } catch {
      errors.push('Receipt signature or trusted public key is invalid');
    }
  }
  return authenticated;
}

function validateExecutionBinding(receipt, errors) {
  if (receipt.schema_version === 2 && receipt.execution) {
    const execution = receipt.execution;
    if (receipt.evidence?.some(ev => ev?.command !== JSON.stringify([execution.command, ...(Array.isArray(execution.args) ? execution.args : [])]) ||
      ev?.exit_code !== (execution.exit_code ?? -1))) {
      errors.push('Receipt evidence does not match execution');
    }
    if (receipt.snapshot?.sha256 !== execution.snapshot_before) errors.push('Receipt snapshot does not match execution input');
    if (receipt.verdict === 'pass' && (execution.exit_code !== 0 || execution.signal !== null ||
      execution.timed_out || execution.output_limited || execution.error || execution.snapshot_before !== execution.snapshot_after)) {
      errors.push('A passing execution must exit successfully without timeout, truncation, or code changes');
    }
  }
}

function validateSnapshotBinding(receipt, projectRoot, root, errors) {
  let versionBound = false;
  if (!projectRoot || !receipt.snapshot) errors.push('Version binding requires projectRoot and a code snapshot');
  else {
    try {
      const actual = captureCodeSnapshot(projectRoot, { specDir: root });
      versionBound = actual.sha256 === receipt.snapshot.sha256;
      if (!versionBound) errors.push('Receipt code snapshot is stale');
    } catch (error) {
      errors.push(`Cannot verify receipt code snapshot: ${error.message}`);
    }
  }
  return versionBound;
}

function validateReceiptMetadata(receipt, path, errors) {
  if (!VALID_KINDS.has(receipt.kind)) errors.push(`Receipt ${path} has invalid kind: ${receipt.kind}`);
  if (!receipt.stage) errors.push(`Receipt ${path} missing stage`);
  if (!receipt.created_at) errors.push(`Receipt ${path} missing created_at`);
  if (receipt.verdict && !VALID_VERDICTS.has(receipt.verdict)) errors.push(`Receipt ${path} invalid verdict: ${receipt.verdict}`);
}

/**
 * @param {string} path
 * @param {string[]} [errors]
 * @param {{specDir?: string, projectRoot?: string, requireVersionBinding?: boolean,
 * requireRunner?: boolean, requireSignature?: boolean, trustedPublicKey?: string | Buffer}} [options]
 */
export function validateReceiptFile(path, errors = [], { specDir, projectRoot, requireVersionBinding = false, requireRunner = false, requireSignature = false, trustedPublicKey } = {}) {
  if (!existsSync(path)) {
    errors.push(`Missing receipt: ${path}`);
    return { ok: false, errors };
  }
  let receipt;
  try {
    receipt = JSON.parse(readFileSync(path, 'utf8'));
  } catch (err) {
    errors.push(`Receipt ${path} is not valid JSON: ${err.message}`);
    return { ok: false, errors };
  }
  if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) {
    errors.push(`Receipt ${path} must be an object`);
    return { ok: false, errors };
  }
  const contractErrors = validateReceiptContract(receipt);
  errors.push(...contractErrors);
  if (contractErrors.length > 0) return { ok: false, errors, receipt };
  validateReceiptMetadata(receipt, path, errors);

  const receiptDir = dirname(resolve(path));
  const root = resolve(specDir || (basename(dirname(receiptDir)) === 'receipts'
    ? dirname(dirname(receiptDir))
    : receiptDir));
  validateEvidence(receipt, root, errors, `Receipt ${path}`);
  validateArtifactFingerprints(receipt, root, path, errors);
  if (requireRunner) {
    if (receipt.schema_version !== 2 || !receipt.execution) errors.push('Runner evidence requires a v2 execution receipt');
  }
  const authenticationRequired = requireRunner || requireSignature || trustedPublicKey;
  const authenticated = authenticationRequired
    ? authenticateReceipt(receipt, trustedPublicKey, errors)
    : false;
  if (receipt.schema_version === 3) validateReviewArtifacts(receipt, root, errors);
  validateExecutionBinding(receipt, errors);
  const versionBound = requireVersionBinding || authenticationRequired
    ? validateSnapshotBinding(receipt, projectRoot, root, errors)
    : false;
  return { ok: errors.length === 0, errors, receipt, authenticated, versionBound };
}

export function validateReceiptsDir(specDir, subdir, errors = []) {
  const dir = join(specDir, 'receipts', subdir);
  if (!existsSync(dir)) {
    return { ok: true, errors, count: 0 };
  }
  const files = readdirSync(dir).filter(f => f.endsWith('.json'));
  let allOk = true;
  for (const f of files) {
    const r = validateReceiptFile(join(dir, f), errors, { specDir });
    if (!r.ok) allOk = false;
  }
  return { ok: allOk, errors, count: files.length };
}
