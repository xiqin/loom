import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { benchmarkHash, validateBenchmarkDockerSession } from '../../src/core/benchmark-corpus.js';
import { recoverBenchmarkSession } from '../../src/core/benchmark-recovery.js';
import { loadBenchmarkSandbox } from '../../src/core/benchmark-sandbox.js';
import {
  benchmarkProcessPassed,
  recordBenchmarkProcess,
} from '../../src/core/benchmark-process.js';
import {
  applyBenchmarkReference,
  benchmarkInventory,
  benchmarkInventoryHash,
  prepareBenchmark,
  readPreparedBenchmark,
  writeBenchmarkArtifact,
} from '../../src/core/benchmark-workspace.js';
import { gradeBenchmark, validateBenchmarkGrade } from '../../src/core/benchmark-runner.js';

const [selectedSpec, selectedSandbox] = process.argv.slice(2);
if (!selectedSpec || !selectedSandbox)
  throw new Error('Pass an existing spec and an explicit pinned local Docker declaration');
const projectRoot = process.cwd(),
  specDir = resolve(selectedSpec);
const context = { projectRoot, specDir };
const output = join(specDir, `evidence/docker-recovery-acceptance-${randomUUID()}`);
mkdirSync(output, { recursive: true });
const save = (file, value) => writeBenchmarkArtifact(output, file, value);
// Mutations use an evidence-local runtime copy, never the frozen source input.
const configBytes = readFileSync(resolve(selectedSandbox));
writeFileSync(join(output, 'runtime.json'), configBytes);
const sandboxFile = relative(projectRoot, join(output, 'runtime.json')).split(sep).join('/');
const prepared = prepareBenchmark({ ...context, taskId: 'DEV-001' });
const config = loadBenchmarkSandbox(projectRoot, sandboxFile, prepared.workspace).config;
const nativeRecords = {},
  negatives = [],
  recoveryReports = [],
  gradeReferences = [];
const sentinelSession = randomUUID(),
  sentinelName = `loom-grade-${sentinelSession}`;
let child,
  terminal = null,
  session,
  sessionId,
  sentinelId,
  failure = null;
let candidateBefore,
  recovered = false;
const stdout = (record, directory = output) =>
  readFileSync(join(directory, record.stdout_file), 'utf8').trim();
async function native(prefix, args) {
  const result = await recordBenchmarkProcess({
    directory: output,
    prefix,
    command: config.command,
    args: ['--context', config.context, ...args],
    cwd: projectRoot,
    timeoutMs: 30000,
  });
  nativeRecords[prefix] = result;
  return result;
}
async function waitUntil(predicate, label, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await delay(100);
  }
  throw new Error(`Timed out waiting for ${label}`);
}
const options = () => ({ ...context, runId: prepared.run_id, sessionId, sandboxFile });
async function reject(label, action, pattern) {
  let result, error;
  try {
    result = await action();
    error = result.errors?.join('; ');
  } catch (caught) {
    error = caught instanceof Error ? caught.message : String(caught);
  }
  assert.match(error || '', pattern, label);
  assert.notEqual(result?.ok, true, label);
  negatives.push({ label, rejected: true, error, report_file: result?.report_file || null });
}
try {
  const sentinel = await native('unrelated-create', [
    'create',
    '--pull',
    'never',
    '--name',
    sentinelName,
    '--label',
    `loom.benchmark.recovery.probe=${sentinelSession}`,
    '--network',
    'none',
    '--entrypoint',
    'node',
    config.image,
    '-e',
    'process.exit(0)',
  ]);
  assert.ok(benchmarkProcessPassed(sentinel));
  sentinelId = stdout(sentinel);
  assert.match(sentinelId, /^[a-f0-9]{64}$/);
  writeBenchmarkArtifact(
    prepared.workspace,
    'src/recipients.mjs',
    'setInterval(() => {}, 1000);\nexport async function normalizeRecipient() { return new Promise(() => {}); }\n',
    true
  );
  candidateBefore = benchmarkInventoryHash(benchmarkInventory(prepared.workspace));
  const cli = fileURLToPath(new URL('../../bin/loom.js', import.meta.url));
  child = spawn(
    process.execPath,
    [
      cli,
      'benchmark',
      'grade',
      '--cwd',
      projectRoot,
      '--spec-dir',
      specDir,
      '--run',
      prepared.run_id,
      '--sandbox',
      sandboxFile,
    ],
    { cwd: projectRoot, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }
  );
  const childOutput = [],
    childError = [];
  child.stdout.on('data', (bytes) => childOutput.push(bytes));
  child.stderr.on('data', (bytes) => childError.push(bytes));
  child.on('error', (error) => {
    terminal = { error: error.message };
  });
  child.on('close', (code, signal) => {
    terminal = { code, signal };
  });
  await waitUntil(() => {
    const file = readdirSync(prepared.run_directory).find((name) =>
      /^docker-session-.*\.json$/.test(name)
    );
    if (!file) return false;
    session = validateBenchmarkDockerSession(
      JSON.parse(readFileSync(join(prepared.run_directory, file), 'utf8'))
    );
    sessionId = file.slice('docker-session-'.length, -'.json'.length);
    return Boolean(
      session.sandbox.invocations[0].inspect && session.sandbox.invocations[0].container_id
    );
  }, 'persisted native identity before start');
  const audit = session.sandbox.invocations[0];
  assert.equal(session.controller.pid, child.pid);
  assert.equal(session.finished_at, null);
  await waitUntil(async () => {
    const result = await native(`running-${Object.keys(nativeRecords).length}`, [
      'inspect',
      audit.container_id,
    ]);
    return benchmarkProcessPassed(result) && JSON.parse(stdout(result))[0].State.Running;
  }, 'actual running container');
  await reject(
    'live controller',
    () => recoverBenchmarkSession({ ...options(), execute: true }),
    /still active/
  );
  if (process.platform === 'win32') {
    const killed = await recordBenchmarkProcess({
      directory: output,
      prefix: 'controller-terminate',
      command: 'taskkill',
      args: ['/pid', String(child.pid), '/t', '/f'],
      cwd: projectRoot,
      timeoutMs: 15000,
    });
    nativeRecords['controller-terminate'] = killed;
    assert.ok(benchmarkProcessPassed(killed));
  } else {
    child.kill('SIGKILL');
  }
  await waitUntil(() => terminal !== null, 'terminated grading controller');
  assert.notEqual(terminal.code, 0);
  save('controller-terminal.json', { pid: child.pid, ...terminal });
  writeFileSync(join(output, 'controller.stdout.log'), Buffer.concat(childOutput));
  writeFileSync(join(output, 'controller.stderr.log'), Buffer.concat(childError));
  const orphan = await native('orphan-after-controller-termination', [
    'inspect',
    audit.container_id,
  ]);
  assert.ok(benchmarkProcessPassed(orphan));
  assert.equal(JSON.parse(stdout(orphan))[0].State.Running, true);
  const sessionPath = join(prepared.run_directory, `docker-session-${sessionId}.json`);
  const originalSession = readFileSync(sessionPath);
  save('interrupted-session.json', JSON.parse(originalSession));
  assert.equal(existsSync(join(prepared.run_directory, 'grade.json')), false);
  const preview = await recoverBenchmarkSession(options());
  assert.equal(preview.status, 'recoverable');
  assert.equal(preview.execute_requested, false);
  assert.equal(preview.executed, false);
  assert.equal(preview.records.remove, undefined);
  recoveryReports.push(preview.report_file);
  const retained = await native('orphan-after-preview', ['inspect', audit.container_id]);
  assert.ok(benchmarkProcessPassed(retained));
  assert.equal(JSON.parse(stdout(retained))[0].State.Running, true);
  await reject(
    'non-boolean execution authorization',
    () => recoverBenchmarkSession({ ...options(), execute: 'false' }),
    /execute must be boolean/
  );
  const lockFile = `docker-recovery-${sessionId}.lock`;
  writeBenchmarkArtifact(prepared.run_directory, lockFile, 'acceptance-owned-lock');
  try {
    await reject(
      'existing recovery lock',
      () => recoverBenchmarkSession({ ...options(), execute: true }),
      /EEXIST/
    );
  } finally {
    assert.equal(
      readFileSync(join(prepared.run_directory, lockFile), 'utf8'),
      'acceptance-owned-lock'
    );
    unlinkSync(join(prepared.run_directory, lockFile));
  }
  writeFileSync(resolve(sandboxFile), Buffer.concat([configBytes, Buffer.from('\n')]));
  try {
    await reject(
      'current config drift',
      () => recoverBenchmarkSession({ ...options(), execute: true }),
      /configuration changed/
    );
  } finally {
    writeFileSync(resolve(sandboxFile), configBytes);
  }
  const wrongIdentity = structuredClone(session);
  wrongIdentity.sandbox.invocations[0].container_id = '0'.repeat(64);
  save('wrong-identity-session.json', wrongIdentity);
  writeFileSync(sessionPath, `${JSON.stringify(wrongIdentity, null, 2)}\n`);
  try {
    await reject(
      'different native identity',
      () => recoverBenchmarkSession({ ...options(), execute: true }),
      /container identity mismatch/
    );
  } finally {
    writeFileSync(sessionPath, originalSession);
  }
  const wrongOwner = structuredClone(session);
  const unavailableConfig = { ...config, context: `missing-recovery-${randomUUID()}` };
  const unavailableSession = structuredClone(session);
  const unavailableBytes = Buffer.from(`${JSON.stringify(unavailableConfig, null, 2)}\n`);
  unavailableSession.sandbox.config = unavailableConfig;
  unavailableSession.sandbox.config_sha256 = benchmarkHash(unavailableBytes);
  save('unavailable-runtime-session.json', unavailableSession);
  writeFileSync(resolve(sandboxFile), unavailableBytes);
  writeFileSync(sessionPath, `${JSON.stringify(unavailableSession, null, 2)}\n`);
  try {
    await reject(
      'unavailable native context',
      () => recoverBenchmarkSession({ ...options(), execute: true }),
      /context failed/
    );
    assert.equal(existsSync(join(prepared.run_directory, lockFile)), false);
  } finally {
    writeFileSync(resolve(sandboxFile), configBytes);
    writeFileSync(sessionPath, originalSession);
  }
  const sentinelAudit = wrongOwner.sandbox.invocations[0];
  sentinelAudit.container_name = sentinelName;
  sentinelAudit.container_id = sentinelId;
  sentinelAudit.stage_directory = `sandbox-stage-${sentinelSession}`;
  writeBenchmarkArtifact(
    prepared.run_directory,
    `docker-session-${sentinelSession}.json`,
    wrongOwner
  );
  save('wrong-owner-session.json', wrongOwner);
  await reject(
    'native ownership mismatch',
    () =>
      recoverBenchmarkSession({
        ...options(),
        sessionId: sentinelSession,
        execute: true,
      }),
    /native ownership mismatch/
  );
  const command = await recordBenchmarkProcess({
    directory: output,
    prefix: 'actual-recovery-cli',
    command: process.execPath,
    args: [
      cli,
      'benchmark',
      'recover',
      '--cwd',
      projectRoot,
      '--spec-dir',
      specDir,
      '--run',
      prepared.run_id,
      '--session',
      sessionId,
      '--sandbox',
      sandboxFile,
      '--execute',
    ],
    cwd: projectRoot,
    timeoutMs: 60000,
  });
  nativeRecords['actual-recovery-cli'] = command;
  assert.ok(benchmarkProcessPassed(command), stdout(command));
  const removed = JSON.parse(stdout(command));
  assert.equal(removed.status, 'removed');
  assert.equal(removed.executed, true);
  assert.equal(removed.container_id, audit.container_id);
  recoveryReports.push(removed.report_file);
  recovered = true;
  const repeated = await recoverBenchmarkSession({ ...options(), execute: true });
  assert.equal(repeated.status, 'absent');
  assert.equal(repeated.executed, false);
  assert.equal(repeated.records.remove, undefined);
  recoveryReports.push(repeated.report_file);
  assert.equal(readFileSync(sessionPath).equals(originalSession), true);
  assert.equal(benchmarkInventoryHash(benchmarkInventory(prepared.workspace)), candidateBefore);
  assert.equal(existsSync(join(prepared.run_directory, 'grade.json')), false);
  assert.equal(existsSync(join(prepared.run_directory, 'execution.json')), false);
  const preserved = await native('unrelated-preserved', ['inspect', sentinelId]);
  assert.ok(benchmarkProcessPassed(preserved));
  assert.equal(
    JSON.parse(stdout(preserved))[0].Config.Labels['loom.benchmark.recovery.probe'],
    sentinelSession
  );
  for (const reference of [false, true]) {
    const candidate = prepareBenchmark({ ...context, taskId: 'DEV-001' });
    if (reference) applyBenchmarkReference({ ...context, runId: candidate.run_id });
    const graded = await gradeBenchmark({ ...context, runId: candidate.run_id, sandboxFile });
    assert.equal(graded.ok, reference);
    validateBenchmarkGrade({ ...context, runId: candidate.run_id });
    const loaded = readPreparedBenchmark({ ...context, runId: candidate.run_id });
    for (const entry of graded.grade.sandbox.invocations) {
      const id = entry.container_name.slice('loom-grade-'.length);
      const retainedSession = validateBenchmarkDockerSession(
        JSON.parse(readFileSync(join(loaded.directory, `docker-session-${id}.json`), 'utf8'))
      );
      assert.notEqual(retainedSession.finished_at, null);
      assert.equal(retainedSession.sandbox.invocations[0].removed, true);
    }
    gradeReferences.push({ run_id: candidate.run_id, verdict: graded.grade.verdict });
  }
} catch (error) {
  failure = error instanceof Error ? error.stack : String(error);
} finally {
  if (child && terminal === null) {
    if (process.platform === 'win32')
      await recordBenchmarkProcess({
        directory: output,
        prefix: 'emergency-controller-stop',
        command: 'taskkill',
        args: ['/pid', String(child.pid), '/t', '/f'],
        cwd: projectRoot,
        timeoutMs: 15000,
      });
    else child.kill('SIGKILL');
    await waitUntil(() => terminal !== null, 'controller cleanup');
  }
  if (session && !recovered) {
    try {
      const result = await recoverBenchmarkSession({ ...options(), execute: true });
      recoveryReports.push(result.report_file);
      if (!result.ok)
        failure = `${failure || ''}\nEmergency recovery failed: ${result.errors.join()}`;
    } catch (error) {
      failure = `${failure || ''}\nEmergency recovery failed: ${error.message}`;
    }
  }
  if (sentinelId) {
    const inspect = await native('unrelated-final-inspect', ['inspect', sentinelId]);
    assert.ok(benchmarkProcessPassed(inspect));
    const info = JSON.parse(stdout(inspect))[0];
    assert.equal(info.Id, sentinelId);
    assert.equal(info.Config.Labels['loom.benchmark.recovery.probe'], sentinelSession);
    const removal = await native('unrelated-final-remove', [
      'rm',
      '--force',
      '--volumes',
      sentinelId,
    ]);
    assert.ok(benchmarkProcessPassed(removal));
    assert.equal(stdout(removal), sentinelId);
  }
}
const reportHashes = Object.fromEntries(
  recoveryReports.map((file) => [
    relative(specDir, file).split(sep).join('/'),
    benchmarkHash(readFileSync(file)),
  ])
);
const result = {
  ok: failure === null,
  failure,
  run_id: prepared.run_id,
  session_id: sessionId || null,
  controller_terminal: terminal,
  actual_leftover_observed: Boolean(recovered),
  native_records: nativeRecords,
  negative_controls: negatives,
  recovery_report_sha256: reportHashes,
  grade_references: gradeReferences,
  source_config_sha256: benchmarkHash(readFileSync(resolve(selectedSandbox))),
  candidate_before: candidateBefore || null,
  candidate_after: benchmarkInventoryHash(benchmarkInventory(prepared.workspace)),
  genuine_model_runs: 0,
  human_review: 'not_assessed',
  whole_roadmap_complete: false,
};
save('observation.json', result);
console.log(JSON.stringify({ ...result, output }, null, 2));
if (!result.ok) process.exitCode = 1;
