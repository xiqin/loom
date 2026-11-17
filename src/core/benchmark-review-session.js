// @ts-check
import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  assertReviewContract,
  pendingReviewResponse,
  readMaintenanceReview,
  REVIEW_DIMENSIONS,
  reviewSnapshot,
  writeReviewFiles,
} from './benchmark-review-pack.js';
import { benchmarkHash, validateBenchmarkProcess } from './benchmark-corpus.js';
import {
  benchmarkPath,
  readBenchmarkArtifact,
  writeBenchmarkArtifact,
} from './benchmark-workspace.js';
import { benchmarkProcessPassed, recordBenchmarkProcess } from './benchmark-process.js';
import { SpecLock } from './lock.js';

/** @typedef {import('./benchmark-review-contracts.js').ReviewContext} ReviewContext */
/** @typedef {import('./benchmark-review-contracts.js').ReviewAssessment} ReviewAssessment */
/** @typedef {import('./benchmark-review-contracts.js').MaintenanceSession} MaintenanceSession */
/** @typedef {import('./benchmark-review-contracts.js').MaintenanceResult} MaintenanceResult */

/** @param {ReviewContext & {reviewId:string,caseId:string}} options */
export function startMaintenanceSession(options) {
  const loaded = readMaintenanceReview(options);
  const entry = loaded.binding.cases.find((row) => row.case_id === options.caseId);
  if (!entry) throw new Error('Case is not in this review package');
  if (entry.kind !== 'code')
    throw new Error(
      'Clarification maintenance requires separately resolved business policy and code scope'
    );
  const source = reviewSnapshot(benchmarkPath(loaded.reviewer, `${entry.case_id}/candidate`));
  const sessionId = `MAINT-${randomUUID()}`;
  const directory = benchmarkPath(loaded.directory, `sessions/${sessionId}`);
  const workspace = benchmarkPath(directory, 'workspace');
  mkdirSync(workspace, { recursive: true });
  writeReviewFiles(workspace, '', source.files);
  /** @type {MaintenanceSession} */
  const session = {
    schema_version: 1,
    session_id: sessionId,
    review_id: options.reviewId,
    pack_sha256: loaded.sha256,
    case_id: entry.case_id,
    initial_inventory: source.inventory,
    allowed_writes: [
      ...entry.allowed_writes.filter((file) => !file.startsWith('tests/')),
      'tests/followup.test.mjs',
    ],
    started_at: new Date().toISOString(),
  };
  assertReviewContract('session', session);
  writeBenchmarkArtifact(directory, 'session.json', session);
  writeBenchmarkArtifact(directory, 'response.json', pendingReviewResponse(entry.case_id));
  return {
    ok: true,
    session_id: sessionId,
    workspace,
    response_file: relative(loaded.root, join(directory, 'response.json')).split(sep).join('/'),
    allowed_writes: session.allowed_writes,
    clock: 'wall-time-not-active-human-effort',
    human_verified: false,
    executed: false,
  };
}

/** @param {ReviewContext & {reviewId:string,sessionId:string}} options */
function readSession(options) {
  if (!/^MAINT-[a-f0-9-]{36}$/.test(options.sessionId))
    throw new Error('Invalid maintenance session ID');
  const loaded = readMaintenanceReview(options);
  const directory = benchmarkPath(loaded.directory, `sessions/${options.sessionId}`);
  const artifact = readBenchmarkArtifact(directory, 'session.json');
  const session = /** @type {MaintenanceSession} */ (JSON.parse(artifact.bytes.toString('utf8')));
  assertReviewContract('session', session);
  const entry = loaded.binding.cases.find((row) => row.case_id === session.case_id);
  if (
    !entry ||
    entry.kind !== 'code' ||
    session.session_id !== options.sessionId ||
    session.review_id !== options.reviewId ||
    session.pack_sha256 !== loaded.sha256 ||
    !Number.isFinite(Date.parse(session.started_at))
  )
    throw new Error('Maintenance session does not match the frozen review package');
  const baseline = reviewSnapshot(benchmarkPath(loaded.reviewer, `${entry.case_id}/candidate`));
  const allowed = [
    ...entry.allowed_writes.filter((file) => !file.startsWith('tests/')),
    'tests/followup.test.mjs',
  ];
  if (
    !isDeepStrictEqual(session.initial_inventory, baseline.inventory) ||
    !isDeepStrictEqual(session.allowed_writes, allowed)
  )
    throw new Error('Maintenance baseline or write scope changed');
  return {
    ...loaded,
    directory,
    session,
    sessionHash: artifact.sha256,
    baseline,
    workspace: benchmarkPath(directory, 'workspace'),
  };
}

/** @param {unknown} value @param {string} label */
function text(value, label) {
  if (typeof value !== 'string' || !value.trim())
    throw new Error(`${label} requires explicit nonempty text`);
}

/** @param {import('./benchmark-review-contracts.js').ReviewCitation} citation @param {Record<string,string>} files */
function checkCitation(citation, files) {
  text(citation.reason, 'Citation reason');
  text(citation.quote, 'Citation quote');
  if (
    !Object.hasOwn(files, citation.path) ||
    files[citation.path].split(/\r?\n/)[citation.line - 1] !== citation.quote
  )
    throw new Error('Review citation does not match an exact frozen candidate line');
}

/** Validate references, not the truth of a human-quality judgment.
 * @param {unknown} value @param {string} caseId @param {Record<string,string>} files
 * @returns {ReviewAssessment}
 */
export function validateExternalAssessment(value, caseId, files) {
  assertReviewContract('response', value);
  const response = /** @type {ReviewAssessment} */ (value);
  if (response.state !== 'submitted' || response.case_id !== caseId)
    throw new Error('Pending or mismatched assessment is not a submission');
  for (const [label, content] of Object.entries({
    reviewer_alias: response.reviewer_alias,
    summary: response.summary,
    understood_behavior: response.understood_behavior,
    failure_recovery: response.failure_recovery,
    follow_up_scope: response.follow_up.scope,
  }))
    text(content, label);
  if (response.blinding.exposure === 'not-declared')
    throw new Error('Blinding exposure must be declared');
  if (response.blinding.exposure !== 'none-seen-declared')
    text(response.blinding.notes, 'Blinding disclosure');
  if (!response.next_change) throw new Error('A concrete next modification location is required');
  checkCitation(response.next_change, files);
  if (!response.follow_up.acceptance.length)
    throw new Error('Follow-up acceptance must be explicitly stated');
  for (const point of response.follow_up.acceptance) text(point, 'Follow-up acceptance');
  for (const id of REVIEW_DIMENSIONS) {
    const dimension = response.dimensions[id];
    text(dimension.reason, `${id} assessment reason`);
    if (dimension.score !== null && !dimension.evidence.length)
      throw new Error('A numeric dimension score requires exact code evidence');
    for (const citation of dimension.evidence) checkCitation(citation, files);
  }
  return response;
}

/** @param {ReturnType<typeof readSession>} loaded @param {Record<string,string>} inventory */
function changedPaths(loaded, inventory) {
  return [...new Set([...Object.keys(loaded.session.initial_inventory), ...Object.keys(inventory)])]
    .filter((file) => loaded.session.initial_inventory[file] !== inventory[file])
    .sort();
}

/** @param {ReturnType<typeof readSession>} loaded */
function followupArguments(loaded) {
  const tests = ['tests/smoke.test.mjs', 'tests/regression.test.mjs'].filter((file) =>
    Object.hasOwn(loaded.session.initial_inventory, file)
  );
  if (!tests.includes('tests/smoke.test.mjs'))
    throw new Error('Original smoke regression is missing');
  return ['--test', ...tests, 'tests/followup.test.mjs'].map((arg) =>
    arg === '--test' ? arg : join(loaded.workspace, arg)
  );
}

/** @param {import('./benchmark-contracts.js').BenchmarkProcessResult} execution */
function executionStatus(execution) {
  return execution.error ||
    execution.timed_out ||
    execution.output_limited ||
    execution.exit_code === null
    ? 'unavailable'
    : benchmarkProcessPassed(execution)
      ? 'pass'
      : 'fail';
}

/** @param {ReturnType<typeof readSession>} loaded @param {unknown} value */
function verifyFollowupExecution(loaded, value) {
  const execution = validateBenchmarkProcess(value);
  if (
    execution.command !== process.execPath ||
    execution.cwd !== loaded.workspace ||
    execution.stdin_sha256 !== benchmarkHash('') ||
    !isDeepStrictEqual(execution.args, followupArguments(loaded)) ||
    execution.stdout_file !== 'followup.stdout.log' ||
    execution.stderr_file !== 'followup.stderr.log'
  )
    throw new Error('Follow-up execution command does not match the frozen regression boundary');
  for (const stream of ['stdout', 'stderr']) {
    const file = stream === 'stdout' ? execution.stdout_file : execution.stderr_file;
    const expected = stream === 'stdout' ? execution.stdout_sha256 : execution.stderr_sha256;
    if (readBenchmarkArtifact(loaded.directory, file).sha256 !== expected)
      throw new Error('Follow-up execution log hash mismatch');
  }
  return execution;
}

/** @param {ReviewContext & {reviewId:string,sessionId:string,responseFile:string,execute?:boolean,timeoutMs?:number}} options */
export async function submitMaintenanceReview(options) {
  if (options.execute !== true)
    throw new Error('Explicit execute confirmation is required for follow-up code');
  const timeout = options.timeoutMs ?? 10000;
  if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 60000)
    throw new Error('Follow-up timeout must be between 1 and 60000 ms');
  const loaded = readSession(options);
  const sourcePath = benchmarkPath(loaded.root, options.responseFile);
  if (lstatSync(sourcePath).size > 1024 * 1024)
    throw new Error('External assessment exceeds the 1 MiB limit');
  const input = readBenchmarkArtifact(loaded.root, options.responseFile);
  validateExternalAssessment(
    JSON.parse(input.bytes.toString('utf8')),
    loaded.session.case_id,
    loaded.baseline.files
  );
  const before = reviewSnapshot(loaded.workspace);
  const changed = changedPaths(loaded, before.inventory);
  if (changed.some((file) => !loaded.session.allowed_writes.includes(file)))
    throw new Error('Follow-up changed original tests, harness or an unauthorized path');
  if (
    !changed.includes('tests/followup.test.mjs') ||
    !before.files['tests/followup.test.mjs']?.trim() ||
    !changed.some((file) => file !== 'tests/followup.test.mjs')
  )
    throw new Error('Follow-up requires an actual source change and a new persistent regression');
  const lock = new SpecLock(loaded.directory);
  if (!lock.acquire().acquired) throw new Error('Maintenance session is locked');
  let attempted = false;
  try {
    if (
      existsSync(join(loaded.directory, 'attempt.json')) ||
      existsSync(join(loaded.directory, 'result.json'))
    )
      throw new Error('Maintenance submission already attempted; start a new session');
    writeBenchmarkArtifact(loaded.directory, 'attempt.json', {
      state: 'recording',
      started_at: new Date().toISOString(),
    });
    attempted = true;
    writeBenchmarkArtifact(
      loaded.directory,
      'submitted-response.json',
      input.bytes.toString('utf8')
    );
    const execution = verifyFollowupExecution(
      loaded,
      await recordBenchmarkProcess({
        directory: loaded.directory,
        prefix: 'followup',
        command: process.execPath,
        args: followupArguments(loaded),
        cwd: loaded.workspace,
        timeoutMs: timeout,
      })
    );
    const after = reviewSnapshot(loaded.workspace);
    const recordedAt = new Date().toISOString();
    const elapsed = Date.parse(recordedAt) - Date.parse(loaded.session.started_at);
    if (elapsed < 0) throw new Error('Local clock moved before the recorded session start');
    /** @type {string[]} */
    const errors = [];
    if (after.sha256 !== before.sha256)
      errors.push('Follow-up execution changed its candidate input');
    if (readBenchmarkArtifact(loaded.root, options.responseFile).sha256 !== input.sha256)
      errors.push('External response changed during execution');
    if (readSession(options).sessionHash !== loaded.sessionHash)
      errors.push('Maintenance source/session binding changed during execution');
    /** @type {MaintenanceResult} */
    const result = {
      schema_version: 1,
      session_id: options.sessionId,
      session_sha256: loaded.sessionHash,
      response_sha256: readBenchmarkArtifact(loaded.directory, 'submitted-response.json').sha256,
      workspace_before_sha256: before.sha256,
      workspace_after_sha256: after.sha256,
      changed_paths: changed,
      execution,
      execution_status: errors.length ? 'unavailable' : executionStatus(execution),
      elapsed_wall_ms: elapsed,
      recorded_at: recordedAt,
      active_human_minutes: null,
      human_verified: false,
      human_scores: null,
      follow_up_acceptance: 'not_semantically_verified',
      errors,
    };
    assertReviewContract('result', result);
    writeBenchmarkArtifact(loaded.directory, 'result.json', result);
    return {
      ok: result.execution_status === 'pass',
      session_id: options.sessionId,
      result,
      assessment_provenance: 'unverified-external-submission',
      authenticated: false,
    };
  } catch (error) {
    if (attempted && !existsSync(join(loaded.directory, 'result.json')))
      writeBenchmarkArtifact(loaded.directory, 'attempt-error.json', {
        state: 'unavailable',
        error: error instanceof Error ? error.message : String(error),
      });
    throw error;
  } finally {
    lock.release();
  }
}

/** Validate local integrity and command outcomes, never human identity/adequacy.
 * @param {ReviewContext & {reviewId:string,sessionId:string}} options */
export function checkMaintenanceSession(options) {
  const loaded = readSession(options);
  const result = /** @type {MaintenanceResult} */ (
    JSON.parse(readBenchmarkArtifact(loaded.directory, 'result.json').bytes.toString('utf8'))
  );
  assertReviewContract('result', result);
  const responseArtifact = readBenchmarkArtifact(loaded.directory, 'submitted-response.json');
  const response = validateExternalAssessment(
    JSON.parse(responseArtifact.bytes.toString('utf8')),
    loaded.session.case_id,
    loaded.baseline.files
  );
  const current = reviewSnapshot(loaded.workspace);
  const execution = verifyFollowupExecution(loaded, result.execution);
  const elapsed = Date.parse(result.recorded_at) - Date.parse(loaded.session.started_at);
  if (
    result.session_id !== options.sessionId ||
    result.session_sha256 !== loaded.sessionHash ||
    result.response_sha256 !== responseArtifact.sha256 ||
    result.workspace_after_sha256 !== current.sha256 ||
    result.workspace_before_sha256 !== result.workspace_after_sha256 ||
    result.errors.length ||
    result.execution_status !== executionStatus(execution) ||
    !Number.isFinite(elapsed) ||
    result.elapsed_wall_ms !== elapsed ||
    !isDeepStrictEqual(result.changed_paths, changedPaths(loaded, current.inventory)) ||
    result.changed_paths.some((file) => !loaded.session.allowed_writes.includes(file))
  )
    throw new Error('Maintenance result does not match current source/response/execution evidence');
  if (
    !result.changed_paths.includes('tests/followup.test.mjs') ||
    !current.files['tests/followup.test.mjs']?.trim() ||
    !result.changed_paths.some((file) => file !== 'tests/followup.test.mjs')
  )
    throw new Error('Maintenance result lacks a source change or persistent follow-up regression');
  return {
    ok: true,
    assessment_scope: 'external-submission-and-local-execution-integrity',
    execution_status: result.execution_status,
    origin: response.origin,
    human_verified: false,
    human_scores: null,
    follow_up_acceptance: 'not_semantically_verified',
  };
}

/** @param {ReviewContext & {reviewId:string}} options */
export function reportMaintenanceReview(options) {
  const loaded = readMaintenanceReview(options);
  const sessionsDir = benchmarkPath(loaded.directory, 'sessions');
  /** @type {Array<Record<string,unknown>>} */
  const sessions = [];
  if (existsSync(sessionsDir)) {
    for (const entry of readdirSync(sessionsDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || !/^MAINT-[a-f0-9-]{36}$/.test(entry.name))
        throw new Error('Unexpected maintenance session entry');
      const directory = benchmarkPath(sessionsDir, entry.name);
      if (!existsSync(join(directory, 'result.json'))) {
        sessions.push({
          session_id: entry.name,
          status: existsSync(join(directory, 'attempt.json')) ? 'unavailable' : 'pending',
        });
        continue;
      }
      try {
        sessions.push({
          session_id: entry.name,
          status: 'unverified-submission',
          ...checkMaintenanceSession({ ...options, sessionId: entry.name }),
        });
      } catch (error) {
        sessions.push({
          session_id: entry.name,
          status: 'unavailable',
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }
  return {
    ok: true,
    status: 'awaiting-independent-human-calibration',
    review_id: options.reviewId,
    cases: loaded.binding.cases.length,
    sessions,
    authenticated_human_reviews: 0,
    pending_human_cases: loaded.binding.cases.length,
    human_scores: null,
    active_human_minutes: null,
    recommendation: 'insufficient_evidence',
    authority: 'local-records-not-protected-human-attestation',
  };
}
