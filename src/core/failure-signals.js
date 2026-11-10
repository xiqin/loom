// @ts-check
import { createHash, randomUUID } from 'node:crypto';
import {
  lstatSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { Ajv } from 'ajv';
import { captureCodeSnapshot } from './code-snapshot.js';
import { SpecLock } from './lock.js';
import { readPolicyArtifact } from './policy-artifacts.js';
import { resolveIntentDirectory, validateRequirementIntent } from './requirement-intent.js';
import { validateReceiptFile } from './receipts.js';
import { runVerification } from './verification-runner.js';
import { assertArtifactPath } from './workflow-contract.js';

/**
 * @typedef {import('./failure-signal-contracts.js').Signal} Signal
 * @typedef {import('./failure-signal-contracts.js').LoadedSignals} LoadedSignals
 * @typedef {import('./failure-signal-contracts.js').FailureSignalReport} FailureSignalReport
 * @typedef {import('./failure-signal-contracts.js').ExecutionRef} ExecutionRef
 * @typedef {import('./failure-signal-contracts.js').ExecutionCommand} ExecutionCommand
 * @typedef {import('./failure-signal-contracts.js').ExecutionReceipt} ExecutionReceipt
 * @typedef {import('./failure-signal-contracts.js').ExecutionTrust} ExecutionTrust
 */

const MANIFEST = 'sources/failure-signals.json';
const REPORT = 'failure-signal-report.json';
const MARKER = 'LOOM_OBSERVATION ';
/** @param {string | Buffer} bytes */
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const ajv = new Ajv({ allErrors: true, strict: true });
const validateManifest = ajv.compile(
  JSON.parse(
    readFileSync(new URL('../../config/failure-signals.schema.json', import.meta.url), 'utf8')
  )
);
const validateObservation = ajv.getSchema('loom-failure-signals#/$defs/observation');
const validateReport = ajv.getSchema('loom-failure-signals#/$defs/report');

/** @param {{id: string, version: number}} ref */
function sourceKey(ref) {
  return `${ref.id}@${ref.version}`;
}
/** @param {Signal} signal */
function requirementId(signal) {
  return signal.behavior_id.split('-B')[0];
}

/**
 * @param {LoadedSignals} loaded @param {Signal} signal
 * @param {{id: string, status: string, behaviors: {id: string, status: string}[],
 * intent: {source_refs: {id: string, version: number}[]}}[]} requirements
 */
function validateSignal(loaded, signal, requirements) {
  const requirement = requirements.find((entry) => entry.id === requirementId(signal));
  const behavior = requirement?.behaviors.find((entry) => entry.id === signal.behavior_id);
  if (
    !requirement ||
    !behavior ||
    requirement.status === 'superseded' ||
    behavior.status === 'superseded'
  ) {
    throw new Error(`${signal.id}: unknown or superseded behavior`);
  }
  const approved = new Set(requirement.intent.source_refs.map(sourceKey));
  if (signal.source_refs.some((ref) => !approved.has(sourceKey(ref)))) {
    throw new Error(
      `${signal.id}: source reference is not part of the approved requirement intent`
    );
  }
  assertArtifactPath(signal.probe_file, 'Probe file', { directory: false });
  readPolicyArtifact(loaded.spec, signal.probe_file);
  if (signal.baseline) {
    if (!isAbsolute(signal.baseline.project_root))
      throw new Error('Baseline project_root must be absolute');
    const baseline = realpathSync(signal.baseline.project_root);
    if (baseline === loaded.root) throw new Error('A bugfix baseline must be a separate Git root');
    if (captureCodeSnapshot(baseline).sha256 !== signal.baseline.snapshot_sha256) {
      throw new Error(`${signal.id}: frozen baseline snapshot is stale`);
    }
  }
}

/** @param {string} projectRoot @param {string} specDir @returns {LoadedSignals} */
function loadInputs(projectRoot, specDir) {
  const root = realpathSync(resolve(projectRoot));
  const spec = resolveIntentDirectory(root, specDir);
  const artifact = readPolicyArtifact(spec, MANIFEST);
  const manifest = /** @type {import('./failure-signal-contracts.js').FailureSignalManifest} */ (
    JSON.parse(artifact.bytes.toString('utf8'))
  );
  if (!validateManifest(manifest))
    throw new Error(`Invalid failure signals: ${ajv.errorsText(validateManifest.errors)}`);
  const ledger = JSON.parse(readPolicyArtifact(spec, 'requirements.json').bytes.toString('utf8'));
  const intent = validateRequirementIntent(spec, ledger);
  if (!intent.ok || intent.readiness !== 'ready') {
    throw new Error(`Failure signals require ready v2 intent: ${intent.errors.join('; ')}`);
  }
  const requirements = Array.isArray(ledger.requirements)
    ? ledger.requirements
    : Object.entries(ledger.requirements).map(([id, entry]) => ({ ...entry, id }));
  const loaded = { root, spec, manifest, manifestHash: artifact.sha256 };
  const ids = new Set();
  const probes = new Set();
  for (const signal of manifest.signals) {
    if (ids.has(signal.id)) throw new Error(`Duplicate signal ${signal.id}`);
    ids.add(signal.id);
    const probe = JSON.stringify([signal.probe_file, signal.args]);
    if (probes.has(probe)) throw new Error('Signals must not repeat the same probe/argv');
    probes.add(probe);
    validateSignal(loaded, signal, requirements);
  }
  const paths = new Set();
  for (const file of manifest.regression.files) {
    assertArtifactPath(file.path, 'Regression file', { directory: false });
    if (paths.has(file.path)) throw new Error('Duplicate regression file');
    paths.add(file.path);
    if (readPolicyArtifact(root, file.path).sha256 !== file.sha256) {
      throw new Error(`Regression file hash mismatch: ${file.path}`);
    }
  }
  return loaded;
}

/** Inspect real declared inputs without execution or approval claims.
 * @param {import('./failure-signal-contracts.js').SignalContext} options */
export function inspectFailureSignals({ projectRoot, specDir }) {
  const loaded = loadInputs(projectRoot, specDir);
  return {
    ok: true,
    manifest_sha256: loaded.manifestHash,
    signals: loaded.manifest.signals,
    regression: loaded.manifest.regression,
    executed: false,
    authenticated: false,
    semantic_verification: 'not_performed',
  };
}

/** @param {string} spec @param {FailureSignalReport} report */
function publishReport(spec, report) {
  const path = join(spec, REPORT);
  try {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink() || !stat.isFile())
      throw new Error('Failure-signal report must be a regular file');
  } catch (error) {
    if (!(error instanceof Error) || !('code' in error) || error.code !== 'ENOENT') throw error;
  }
  const temporary = join(spec, `.failure-signal-${randomUUID()}.tmp`);
  try {
    writeFileSync(temporary, `${JSON.stringify(report, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
}

/** @param {LoadedSignals} loaded @param {Signal} signal */
function probeCommand(loaded, signal) {
  return {
    command: process.execPath,
    args: [join(loaded.spec, signal.probe_file), ...signal.args],
  };
}

/**
 * @param {LoadedSignals} loaded @param {ExecutionCommand} command
 * @param {string} projectRoot @param {string[]} behaviors @param {string | undefined} signingKeyFile
 */
async function executeReference(loaded, command, projectRoot, behaviors, signingKeyFile) {
  const result = await runVerification({
    projectRoot,
    specDir: loaded.spec,
    ...command,
    stage: 'verification',
    behaviors,
    requirements: [...new Set(behaviors.map((id) => id.split('-B')[0]))],
    ...(signingKeyFile ? { signingKeyFile } : {}),
  });
  return {
    receipt_file: relative(loaded.spec, result.receipt_path).split(sep).join('/'),
    receipt_sha256: hash(readFileSync(result.receipt_path)),
  };
}

/** @param {string} spec @param {ExecutionReceipt} receipt @param {string} selected */
function latestExecution(spec, receipt, selected) {
  const matching = [];
  for (const file of readdirSync(join(spec, 'receipts/tests')).filter((file) =>
    file.endsWith('.json')
  )) {
    const value = JSON.parse(
      readPolicyArtifact(spec, `receipts/tests/${file}`).bytes.toString('utf8')
    );
    if (!value || typeof value !== 'object' || Array.isArray(value))
      throw new Error('Malformed execution history');
    if (
      value.kind !== 'test' ||
      value.stage !== 'verification' ||
      value.execution?.command !== receipt.execution.command ||
      value.execution.cwd !== receipt.execution.cwd ||
      !isDeepStrictEqual(value.execution.args, receipt.execution.args)
    )
      continue;
    const created = typeof value.created_at === 'string' ? Date.parse(value.created_at) : NaN;
    if (!Number.isFinite(created)) throw new Error('Invalid matching execution timestamp');
    matching.push({ path: `receipts/tests/${file}`, created });
  }
  const newest = Math.max(...matching.map((entry) => entry.created));
  const latest = matching.filter((entry) => entry.created === newest);
  if (latest.length !== 1 || latest[0].path !== selected) {
    throw new Error('A newer or ambiguous matching execution is available');
  }
}

/**
 * @param {LoadedSignals} loaded @param {ExecutionRef | null | undefined} reference
 * @param {string} root @param {ExecutionCommand} command @param {string[]} behaviors
 * @param {ExecutionTrust} trust
 */
function validateExecution(loaded, reference, root, command, behaviors, trust) {
  if (!reference) throw new Error('Missing execution reference');
  const artifact = readPolicyArtifact(loaded.spec, reference.receipt_file);
  if (artifact.sha256 !== reference.receipt_sha256)
    throw new Error('Execution receipt hash mismatch');
  /** @type {string[]} */
  const errors = [];
  const checked = validateReceiptFile(artifact.path, errors, {
    specDir: loaded.spec,
    projectRoot: root,
    requireVersionBinding: true,
    requireSignature: trust.requireTrusted,
    trustedPublicKey: trust.trustedPublicKey,
  });
  const receipt = /** @type {ExecutionReceipt | undefined} */ (checked.receipt);
  if (
    !checked.ok ||
    receipt?.schema_version !== 2 ||
    receipt.kind !== 'test' ||
    receipt.stage !== 'verification' ||
    receipt.verdict !== 'pass'
  ) {
    throw new Error(
      `Execution unavailable or invalid: ${errors.join('; ') || receipt?.verdict || 'missing receipt'}`
    );
  }
  if (
    receipt.execution.cwd !== root ||
    receipt.execution.command !== command.command ||
    !isDeepStrictEqual(receipt.execution.args, command.args) ||
    behaviors.some(
      (id) => !receipt.behaviors.includes(id) || !receipt.requirements.includes(id.split('-B')[0])
    )
  ) {
    throw new Error('Execution command/cwd/behavior references do not match declared inputs');
  }
  latestExecution(loaded.spec, receipt, reference.receipt_file);
  return { receipt, authenticated: checked.authenticated === true };
}

/** @param {LoadedSignals} loaded @param {ReturnType<typeof validateExecution>} checked @param {Signal} signal */
function observe(loaded, checked, signal) {
  const evidence = checked.receipt.evidence;
  if (evidence.length !== 1) throw new Error('Probe requires exactly one recorded execution log');
  const text = readPolicyArtifact(loaded.spec, evidence[0].log_file).bytes.toString('utf8');
  const lines = text.split(/\r?\n/).filter((line) => line.startsWith(MARKER));
  if (lines.length !== 1) throw new Error('Probe requires exactly one LOOM_OBSERVATION record');
  const observation = JSON.parse(lines[0].slice(MARKER.length));
  if (!validateObservation?.(observation)) throw new Error('Invalid observation protocol');
  if (observation.status === 'unavailable')
    throw new Error(`Probe unavailable: ${observation.reason}`);
  return isDeepStrictEqual(observation.value, signal.expected);
}

/** @param {LoadedSignals} loaded @param {FailureSignalReport} report @param {string[]} requiredBehaviors */
function validateBundle(loaded, report, requiredBehaviors) {
  if (!validateReport?.(report)) throw new Error('Invalid failure-signal report schema');
  if (report.verdict !== 'pass' || report.errors.length)
    throw new Error(`Failure-signal report is not passing: ${report.errors.join('; ')}`);
  if (report.manifest_sha256 !== loaded.manifestHash)
    throw new Error('Failure-signal manifest changed');
  if (
    report.signals.length !== loaded.manifest.signals.length ||
    new Set(report.signals.map((row) => row.id)).size !== report.signals.length
  ) {
    throw new Error('Every declared signal must have exactly one execution entry');
  }
  if (
    !Array.isArray(requiredBehaviors) ||
    new Set(requiredBehaviors).size !== requiredBehaviors.length ||
    requiredBehaviors.some((id) => typeof id !== 'string' || !/^REQ-\d{3,}-B\d{2,}$/.test(id))
  ) {
    throw new Error('Required failure-signal behavior IDs are invalid');
  }
  const covered = new Set(loaded.manifest.signals.map((signal) => signal.behavior_id));
  for (const id of requiredBehaviors) {
    if (!covered.has(id))
      throw new Error(`Required behavior has no independent observation: ${id}`);
  }
}

/** @param {LoadedSignals} loaded @param {FailureSignalReport} report @param {string[]} requiredBehaviors @param {ExecutionTrust} trust */
function checkBundle(loaded, report, requiredBehaviors, trust) {
  validateBundle(loaded, report, requiredBehaviors);
  let authenticated = true;
  const observations = [];
  for (const signal of loaded.manifest.signals) {
    const row = report.signals.find((row) => row.id === signal.id);
    if (!row) throw new Error(`Missing signal ${signal.id}`);
    const command = probeCommand(loaded, signal);
    if (signal.baseline) {
      const baseline = validateExecution(
        loaded,
        row.baseline,
        realpathSync(signal.baseline.project_root),
        command,
        [signal.behavior_id],
        trust
      );
      authenticated &&= baseline.authenticated;
      if (observe(loaded, baseline, signal))
        throw new Error(`${signal.id}: baseline did not reproduce the declared mismatch`);
    } else if (row.baseline)
      throw new Error('An invariant must not claim historical baseline evidence');
    const current = validateExecution(
      loaded,
      row.current,
      loaded.root,
      command,
      [signal.behavior_id],
      trust
    );
    authenticated &&= current.authenticated;
    if (!observe(loaded, current, signal))
      throw new Error(`${signal.id}: current observation contradicts the declared expectation`);
    observations.push({
      id: signal.id,
      baseline: signal.baseline ? 'mismatch_observed' : 'not_claimed',
      current: 'matches_declared_expectation',
    });
  }
  const regression = validateExecution(
    loaded,
    report.regression,
    loaded.root,
    loaded.manifest.regression,
    [...new Set(loaded.manifest.signals.map((signal) => signal.behavior_id))],
    trust
  );
  authenticated &&= regression.authenticated;
  return { authenticated, observations };
}

/** Check actual logs/receipts rather than trusting a bundle PASS.
 * @param {import('./failure-signal-contracts.js').SignalCheckOptions} options */
export function validateFailureSignalReport({
  projectRoot,
  specDir,
  requiredBehaviors = [],
  requireTrusted = false,
  trustedPublicKey,
}) {
  try {
    const loaded = loadInputs(projectRoot, specDir);
    const report = JSON.parse(readPolicyArtifact(loaded.spec, REPORT).bytes.toString('utf8'));
    const result = checkBundle(loaded, report, requiredBehaviors, {
      requireTrusted,
      trustedPublicKey,
    });
    return { ok: true, errors: [], ...result, semantic_verification: 'not_performed' };
  } catch (error) {
    return {
      ok: false,
      errors: [error instanceof Error ? error.message : String(error)],
      authenticated: false,
      semantic_verification: 'not_performed',
    };
  }
}

/** Execute a supplied probe, not an inferred shell command or automatic repair.
 * @param {import('./failure-signal-contracts.js').SignalRunOptions} options */
export async function runFailureSignals({ projectRoot, specDir, signingKeyFile }) {
  const loaded = loadInputs(projectRoot, specDir);
  if (signingKeyFile) signingKeyFile = resolve(loaded.root, signingKeyFile);
  const lock = new SpecLock(loaded.spec);
  if (!lock.acquire().acquired) throw new Error('Failure-signal spec is locked');
  /** @type {FailureSignalReport} */
  const report = {
    schema_version: 1,
    manifest_sha256: loaded.manifestHash,
    verdict: 'fail',
    signals: [],
    regression: null,
    errors: [],
    created_at: new Date().toISOString(),
  };
  try {
    publishReport(loaded.spec, report);
    for (const signal of loaded.manifest.signals) {
      /** @type {FailureSignalReport['signals'][number]} */
      const row = { id: signal.id };
      report.signals.push(row);
      const command = { ...probeCommand(loaded, signal), timeoutMs: signal.timeout_ms || 300000 };
      if (signal.baseline)
        row.baseline = await executeReference(
          loaded,
          command,
          realpathSync(signal.baseline.project_root),
          [signal.behavior_id],
          signingKeyFile
        );
      row.current = await executeReference(
        loaded,
        command,
        loaded.root,
        [signal.behavior_id],
        signingKeyFile
      );
    }
    report.regression = await executeReference(
      loaded,
      { ...loaded.manifest.regression, timeoutMs: loaded.manifest.regression.timeout_ms || 300000 },
      loaded.root,
      [...new Set(loaded.manifest.signals.map((signal) => signal.behavior_id))],
      signingKeyFile
    );
    report.verdict = 'pass';
    // Re-read all bound inputs after execution; code/intent/probe drift is not repair.
    checkBundle(loadInputs(projectRoot, specDir), report, [], { requireTrusted: false });
  } catch (error) {
    report.verdict = 'fail';
    report.errors.push(error instanceof Error ? error.message : String(error));
  } finally {
    try {
      publishReport(loaded.spec, report);
    } finally {
      lock.release();
    }
  }
  const checked = validateFailureSignalReport({ projectRoot, specDir });
  return { ...checked, report_path: join(loaded.spec, REPORT), execution_errors: report.errors };
}
