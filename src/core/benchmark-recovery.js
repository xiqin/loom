// @ts-check
import { randomUUID } from 'node:crypto';
import { closeSync, openSync, unlinkSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { validateBenchmarkDockerSession, validatePreparedBenchmark } from './benchmark-corpus.js';
import {
  benchmarkPath,
  readBenchmarkArtifact,
  writeBenchmarkArtifact,
} from './benchmark-workspace.js';
import { resolveIntentDirectory } from './requirement-intent.js';
import { loadBenchmarkSandbox } from './benchmark-sandbox.js';
import { benchmarkProcessPassed, recordBenchmarkProcess } from './benchmark-process.js';

/** @typedef {import('./benchmark-contracts.js').BenchmarkProcessResult} ProcessResult */
/** @typedef {import('./benchmark-contracts.js').BenchmarkDockerSession} Session */

/** Treat PID reuse and uncertain permissions as live, never as cleanup authority.
 * @param {Session['controller']} controller */
function requireStoppedController(controller) {
  if (controller.host !== hostname() || controller.platform !== process.platform)
    throw new Error('Docker session belongs to a different host or platform');
  try {
    process.kill(controller.pid, 0);
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ESRCH') return;
    throw new Error('Docker session controller liveness is unknown', { cause: error });
  }
  throw new Error('Docker session controller is still active; recovery refused');
}

/** @param {import('./benchmark-contracts.js').BenchmarkContext & {runId:string,sessionId:string}} options */
function readRecoverySession(options) {
  const { projectRoot, runId, sessionId } = options;
  if (
    !/^RUN-[a-f0-9-]{36}$/.test(runId) ||
    !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(sessionId)
  )
    throw new Error('Invalid benchmark recovery run or session ID');
  const spec = resolveIntentDirectory(projectRoot, options.specDir);
  const directory = benchmarkPath(spec, `evidence/benchmark-runs/${runId}`);
  const sessionFile = `docker-session-${sessionId}.json`;
  const artifact = readBenchmarkArtifact(directory, sessionFile);
  const session = validateBenchmarkDockerSession(JSON.parse(artifact.bytes.toString('utf8')));
  const preparedArtifact = readBenchmarkArtifact(directory, 'prepared.json');
  const prepared = validatePreparedBenchmark(JSON.parse(preparedArtifact.bytes.toString('utf8')));
  if (
    prepared.run_id !== runId ||
    session.run_id !== runId ||
    session.prepared_sha256 !== preparedArtifact.sha256
  )
    throw new Error('Docker recovery prepared identity mismatch');
  if (session.sandbox.invocations.length !== 1)
    throw new Error('Docker recovery requires exactly one recorded invocation');
  const audit = session.sandbox.invocations[0];
  const name = `loom-grade-${sessionId}`;
  if (audit.container_name !== name || audit.stage_directory !== `sandbox-stage-${sessionId}`)
    throw new Error('Docker recovery session identity mismatch');
  return { directory, sessionFile, artifact, session, preparedArtifact, audit, name };
}

/**
 * Recovery deliberately does not require the current harness or corpus:
 * upgrading code must not make an old, recorded orphan impossible to inspect.
 * @param {import('./benchmark-contracts.js').BenchmarkContext & {runId:string,sessionId:string,sandboxFile:string,execute?:boolean}} options
 */
export async function recoverBenchmarkSession(options) {
  const { projectRoot, runId, sessionId, sandboxFile } = options;
  if (options.execute !== undefined && typeof options.execute !== 'boolean')
    throw new Error(
      'Docker recovery execute must be boolean; only literal true authorizes deletion'
    );
  const execute = options.execute === true;
  const { directory, sessionFile, artifact, session, preparedArtifact, audit, name } =
    readRecoverySession(options);
  const sandbox = loadBenchmarkSandbox(projectRoot, sandboxFile, join(directory, 'workspace'));
  const requireCurrentInputs = () => {
    const current = loadBenchmarkSandbox(projectRoot, sandboxFile, join(directory, 'workspace'));
    if (
      sandboxFile !== session.sandbox.config_file ||
      current.config_sha256 !== session.sandbox.config_sha256 ||
      !isDeepStrictEqual(current.config, session.sandbox.config) ||
      readBenchmarkArtifact(directory, sessionFile).sha256 !== artifact.sha256 ||
      readBenchmarkArtifact(directory, 'prepared.json').sha256 !== preparedArtifact.sha256
    )
      throw new Error('Docker recovery session or configuration changed');
    requireStoppedController(session.controller);
  };
  requireCurrentInputs();
  // An existing lock is never broken automatically, even if its owner might be dead.
  const lockFile = benchmarkPath(directory, `docker-recovery-${sessionId}.lock`);
  const lock = openSync(lockFile, 'wx', 0o600);
  const attempt = randomUUID();
  /** @type {Record<string, ProcessResult>} */
  const records = {};
  /** @type {{schema_version:1,run_id:string,session_id:string,session_sha256:string,
   * execute_requested:boolean,executed:boolean,ok:boolean,status:string,container_id:string|null,
   * records:Record<string,ProcessResult>,errors:string[],authority:string,created_at:string}} */
  const report = {
    schema_version: 1,
    run_id: runId,
    session_id: sessionId,
    session_sha256: artifact.sha256,
    execute_requested: execute,
    executed: false,
    ok: false,
    status: 'unavailable',
    container_id: null,
    records,
    errors: [],
    authority: 'local-cleanup-observation-not-grade-or-agent-attestation',
    created_at: new Date().toISOString(),
  };
  /** @param {string} operation @param {string[]} args */
  const docker = async (operation, args) => {
    const record = await recordBenchmarkProcess({
      directory,
      prefix: `recovery-${operation}-${attempt}`,
      command: sandbox.config.command,
      args: ['--context', sandbox.config.context, ...args],
      cwd: directory,
      timeoutMs: 15000,
    });
    records[operation] = record;
    if (!benchmarkProcessPassed(record)) throw new Error(`Docker recovery ${operation} failed`);
    return readBenchmarkArtifact(directory, record.stdout_file).bytes.toString('utf8').trim();
  };
  const names = ['ps', '--all', '--quiet', '--no-trunc', '--filter', `name=^/${name}$`];
  const reportFile = `docker-recovery-${sessionId}-${attempt}.json`;
  try {
    const endpoint = JSON.parse(
      await docker('context', [
        'context',
        'inspect',
        sandbox.config.context,
        '--format',
        '{{json .Endpoints.docker.Host}}',
      ])
    );
    if (typeof endpoint !== 'string' || !/^(?:unix|npipe):\/\/\//.test(endpoint))
      throw new Error('Docker recovery requires an explicit local context');
    const id = await docker('find', names);
    if (!id) {
      report.ok = true;
      report.status = 'absent';
    } else {
      if (!/^[a-f0-9]{64}$/.test(id) || (audit.container_id && id !== audit.container_id))
        throw new Error('Docker recovery container identity mismatch');
      const inspection = JSON.parse(await docker('inspect', ['inspect', id]));
      const info = inspection.length === 1 ? inspection[0] : null;
      if (
        !info ||
        info.Id !== id ||
        info.Name !== `/${name}` ||
        info.Config?.Labels?.['loom.benchmark.grade'] !== name ||
        info.Config?.Image !== sandbox.config.image
      )
        throw new Error('Docker recovery native ownership mismatch');
      report.container_id = id;
      if (!execute) {
        report.ok = true;
        report.status = 'recoverable';
      } else {
        requireCurrentInputs();
        report.executed = true;
        if ((await docker('remove', ['rm', '--force', '--volumes', id])) !== id)
          throw new Error('Docker recovery removal identity mismatch');
        if ((await docker('absence', names)) !== '')
          throw new Error('Docker recovery absence was not observed');
        report.ok = true;
        report.status = 'removed';
      }
    }
  } catch (error) {
    report.errors.push(error instanceof Error ? error.message : String(error));
  } finally {
    try {
      writeBenchmarkArtifact(directory, reportFile, report);
    } finally {
      closeSync(lock);
      unlinkSync(lockFile);
    }
  }
  return { ...report, report_file: join(directory, reportFile) };
}
