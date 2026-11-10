// @ts-check
import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Ajv } from 'ajv';
import { SpecLock } from './lock.js';
import { resolveIntentDirectory } from './requirement-intent.js';
import { loadQualityProfile, qualityHash, readQualityInputs } from './quality-profile.js';
import { runVerification } from './verification-runner.js';
import { validateReceiptFile } from './receipts.js';
import { readPolicyArtifact } from './policy-artifacts.js';

/** @typedef {import('./quality-contracts.js').QualityCheck} QualityCheck */
/** @typedef {import('./quality-contracts.js').QualityReport} QualityReport */
/** @typedef {import('./quality-contracts.js').QualityResult} QualityResult */
const validateReport = new Ajv({ allErrors: true, strict: true }).compile(
  JSON.parse(
    readFileSync(new URL('../../config/quality-report.schema.json', import.meta.url), 'utf8')
  )
);

/** @param {string} path @param {unknown} data @param {boolean} replace */
function publishJSON(path, data, replace) {
  if (existsSync(path) && (lstatSync(path).isSymbolicLink() || !lstatSync(path).isFile()))
    throw new Error('Quality output must be a regular file');
  const tmp = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { flag: 'wx' });
    if (replace) renameSync(tmp, path);
    else linkSync(tmp, path);
  } finally {
    if (existsSync(tmp)) unlinkSync(tmp);
  }
}

/** Freeze facts only; this is not an approval.
 * @param {{projectRoot: string, specDir: string, profileFile: string, replace?: boolean}} options
 */
export function bindQualityProfile({ projectRoot, specDir, profileFile, replace = false }) {
  const loaded = loadQualityProfile(projectRoot, profileFile);
  const spec = resolveIntentDirectory(loaded.root, specDir);
  mkdirSync(spec, { recursive: true });
  const lock = new SpecLock(spec);
  if (!lock.acquire().acquired) throw new Error('Quality spec is locked');
  try {
    const path = join(spec, 'quality-inputs.json');
    publishJSON(path, loaded.inputs, replace);
    return {
      ok: true,
      path,
      binding_sha256: qualityHash(readFileSync(path)),
      authenticated: false,
    };
  } finally {
    lock.release();
  }
}

/** Reject an older passing candidate when the available command history is newer.
 * @param {string} spec
 * @param {QualityCheck} check
 * @param {string} selected
 */
function checkLatestReceipt(spec, check, selected) {
  const dir = join(spec, 'receipts', 'tests');
  const candidates = [];
  for (const name of readdirSync(dir).filter((name) => name.endsWith('.json'))) {
    const artifact = readPolicyArtifact(spec, `receipts/tests/${name}`);
    const receipt = JSON.parse(artifact.bytes.toString('utf8'));
    if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt))
      throw new Error('Malformed receipt history');
    if (
      receipt.kind !== 'test' ||
      receipt.stage !== 'verification' ||
      receipt.execution?.command !== check.command ||
      JSON.stringify(receipt.execution?.args) !== JSON.stringify(check.args)
    )
      continue;
    if (typeof receipt.created_at !== 'string' || !Number.isFinite(Date.parse(receipt.created_at)))
      throw new Error('Invalid matching receipt history timestamp');
    candidates.push({
      path: `receipts/tests/${name}`,
      created: Date.parse(receipt.created_at),
      verdict: receipt.verdict,
    });
  }
  const latest = Math.max(...candidates.map((candidate) => candidate.created));
  const current = candidates.filter((candidate) => candidate.created === latest);
  if (
    !current.some((candidate) => candidate.path === selected) ||
    current.some((candidate) => candidate.verdict !== 'pass')
  ) {
    throw new Error(
      `Quality check ${check.id} has a newer or conflicting available execution record`
    );
  }
}

/**
 * @param {import('./quality-contracts.js').LoadedQualityProfile} loaded
 * @param {QualityReport} report
 */
function validateBundle(loaded, report) {
  if (report.verdict !== 'pass' || report.errors.length)
    throw new Error('Quality execution report is not passing');
  if (
    report.profile_file !== loaded.inputs.profile_file ||
    report.profile_sha256 !== loaded.inputs.profile_sha256 ||
    report.binding_sha256 !== loaded.binding_sha256
  )
    throw new Error('Quality execution report does not match the current input binding');
  if (
    report.checks.length !== loaded.profile.checks.length ||
    new Set(report.checks.map((row) => row.id)).size !== report.checks.length
  )
    throw new Error('Quality report must contain every declared check exactly once');
}

/**
 * @param {string} root @param {string} spec @param {QualityCheck} check
 * @param {QualityReport['checks'][number]} row
 * @param {boolean} requireTrusted @param {string | Buffer | undefined} trustedPublicKey
 */
function validateCheck(root, spec, check, row, requireTrusted, trustedPublicKey) {
  const artifact = readPolicyArtifact(spec, row.receipt_file);
  if (artifact.sha256 !== row.receipt_sha256)
    throw new Error(`Quality receipt hash mismatch: ${check.id}`);
  /** @type {string[]} */
  const receiptErrors = [];
  const result = validateReceiptFile(artifact.path, receiptErrors, {
    specDir: spec,
    projectRoot: root,
    requireVersionBinding: true,
    requireSignature: requireTrusted,
    ...(trustedPublicKey ? { trustedPublicKey } : {}),
  });
  if (
    !result.ok ||
    result.receipt?.schema_version !== 2 ||
    result.receipt.kind !== 'test' ||
    result.receipt.stage !== 'verification' ||
    result.receipt.verdict !== 'pass'
  )
    throw new Error(
      `Quality check ${check.id}: ${receiptErrors.join('; ') || 'not a passing v2 execution receipt'}`
    );
  if (
    result.receipt.execution?.command !== check.command ||
    JSON.stringify(result.receipt.execution.args) !== JSON.stringify(check.args) ||
    result.receipt.execution.cwd !== root
  )
    throw new Error(`Quality command/cwd mismatch: ${check.id}`);
  checkLatestReceipt(spec, check, row.receipt_file);
  return result.authenticated === true;
}

/** Validate each actual execution rather than trusting a bundle PASS.
 * @param {{projectRoot: string, specDir: string, trustedPublicKey?: string | Buffer, requireTrusted?: boolean}} options
 * @returns {QualityResult}
 */
export function validateQualityReport({
  projectRoot,
  specDir,
  trustedPublicKey,
  requireTrusted = false,
}) {
  /** @type {string[]} */
  const errors = [];
  let authenticated = true;
  try {
    const root = resolve(projectRoot);
    const spec = resolveIntentDirectory(root, specDir);
    const loaded = readQualityInputs(root, spec);
    const value = JSON.parse(
      readPolicyArtifact(spec, 'quality-report.json').bytes.toString('utf8')
    );
    if (!validateReport(value)) throw new Error('Invalid quality execution report schema');
    const report = /** @type {QualityReport} */ (value);
    validateBundle(loaded, report);
    for (const check of loaded.profile.checks) {
      const row = report.checks.find((row) => row.id === check.id);
      if (!row) throw new Error(`Missing quality execution ${check.id}`);
      const checkAuthenticated = validateCheck(
        loaded.root,
        spec,
        check,
        row,
        requireTrusted,
        trustedPublicKey
      );
      authenticated &&= checkAuthenticated;
    }
  } catch (error) {
    errors.push(error instanceof Error ? error.message : String(error));
  }
  return {
    ok: errors.length === 0,
    errors,
    authenticated: errors.length === 0 && authenticated,
    human_review: 'not_assessed',
  };
}

/** Execute the approved command declaration; never auto-fix or infer commands.
 * @param {{projectRoot: string, specDir: string, signingKeyFile?: string}} options
 */
export async function runQualityProfile({ projectRoot, specDir, signingKeyFile }) {
  const spec = resolveIntentDirectory(projectRoot, specDir);
  const loaded = readQualityInputs(projectRoot, spec);
  const lock = new SpecLock(spec);
  if (!lock.acquire().acquired) throw new Error('Quality spec is locked');
  /** @type {QualityReport} */
  const report = {
    schema_version: 1,
    profile_file: loaded.inputs.profile_file,
    profile_sha256: loaded.inputs.profile_sha256,
    binding_sha256: loaded.binding_sha256 || '',
    verdict: 'fail',
    checks: [],
    errors: [],
    human_review: 'not_assessed',
  };
  const reportPath = join(spec, 'quality-report.json');
  try {
    publishJSON(reportPath, report, true);
    for (const check of loaded.profile.checks) {
      try {
        const result = await runVerification({
          projectRoot: loaded.root,
          specDir: spec,
          command: check.command,
          args: check.args,
          timeoutMs: check.timeout_ms || 300000,
          stage: 'verification',
          ...(signingKeyFile ? { signingKeyFile } : {}),
        });
        const artifact = readFileSync(result.receipt_path);
        report.checks.push({
          id: check.id,
          receipt_file: relative(spec, result.receipt_path).split(sep).join('/'),
          receipt_sha256: qualityHash(artifact),
        });
        if (!result.ok) report.errors.push(`Quality check ${check.id} did not pass`);
      } catch (error) {
        report.errors.push(
          `${check.id}: ${error instanceof Error ? error.message : String(error)}`
        );
      }
    }
    if (!report.errors.length && report.checks.length === loaded.profile.checks.length)
      report.verdict = 'pass';
    publishJSON(reportPath, report, true);
    const checked = validateQualityReport({ projectRoot: loaded.root, specDir: spec });
    return {
      ...checked,
      report_path: reportPath,
      checks: report.checks.length,
      semantic_verification: 'not_performed',
    };
  } finally {
    lock.release();
  }
}
