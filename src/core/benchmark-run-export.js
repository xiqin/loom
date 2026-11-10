// @ts-check
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import {
  collectLocalOpenCodeExport,
  validateLocalOpenCodeExportOptions,
} from './benchmark-opencode-export.js';
import { reconcileOpenCodeSession } from './benchmark-opencode-session.js';
import { benchmarkProcessPassed } from './benchmark-process.js';
import { readBenchmarkArtifact, writeBenchmarkArtifact } from './benchmark-workspace.js';

/** @typedef {import('./benchmark-opencode-export-contracts.js').BenchmarkTerminalExportReport} Report */
/** @typedef {import('./benchmark-opencode-export-contracts.js').BenchmarkTerminalExportResult} Result */
/** @typedef {import('./benchmark-opencode-export-contracts.js').BenchmarkTerminalExportHandle} Handle */

/** Reserve the evidence path and validate secrets before any task can launch.
 * @param {{directory:string,runId:string,preparedSha256:string,runnerSha256:string,
 * runner:import('./benchmark-contracts.js').BenchmarkRunner,
 * connection?:import('./benchmark-opencode-export-contracts.js').BenchmarkTerminalExportConnection}} options
 * @returns {Handle|undefined} */
export function reserveBenchmarkTerminalExport(options) {
  const { directory, runId, preparedSha256, runnerSha256, runner } = options;
  const configured = runner.terminal_export;
  const supplied = options.connection;
  if (configured === undefined && supplied === undefined) return undefined;
  if (
    configured === undefined ||
    !supplied ||
    typeof supplied !== 'object' ||
    Array.isArray(supplied) ||
    Object.keys(supplied).some((key) => !['port', 'credentials', 'signal'].includes(key))
  )
    throw new Error('Terminal export requires a frozen policy and explicit runtime connection');
  const policy = { ...configured };
  validateLocalOpenCodeExportOptions({
    ...supplied,
    sessionId: 'ses_Preflight',
    timeoutMs: policy.timeout_ms,
    maxBytes: policy.max_bytes,
  });
  const connection = {
    ...supplied,
    credentials: supplied.credentials ? { ...supplied.credentials } : undefined,
  };
  const assertReady = () => {
    if (connection.signal?.aborted)
      throw new Error('Terminal export cancelled before process request');
  };
  assertReady();
  const file = `terminal-export/${randomUUID()}.json`;
  /** @type {Report} */
  const report = {
    schema_version: 1,
    kind: 'benchmark-opencode-terminal-export',
    authority: 'local-projection-not-execution-attestation',
    task_verdict: 'not_assessed',
    native_cli_completion: 'not_assessed',
    raw_export_persisted: false,
    run_id: runId,
    prepared_sha256: preparedSha256,
    runner_sha256: runnerSha256,
    execution_sha256: null,
    policy,
    phase: 'reserved',
    skipped: null,
    remaining_budget_ms: null,
    transport: null,
    projection: null,
    error: null,
  };
  writeBenchmarkArtifact(directory, file, report);
  /** @type {Promise<Result>|undefined} */
  let finalizing;

  return {
    assertReady,
    finish(input) {
      if (finalizing) return finalizing;
      finalizing = (async () => {
        try {
          if (input) {
            report.execution_sha256 = input.executionSha256;
            const remaining = Math.max(0, Math.floor(input.deadline - performance.now()));
            report.remaining_budget_ms = remaining;
            const sessionId = input.trace.opencode?.session_id;
            if (!benchmarkProcessPassed(input.process)) report.skipped = 'process-failed';
            else if (connection.signal?.aborted) report.skipped = 'aborted';
            else if (remaining < 1) report.skipped = 'budget-exhausted';
            else if (typeof sessionId !== 'string' || !/^ses_[A-Za-z0-9]{1,128}$/.test(sessionId))
              report.skipped = 'missing-session';
            else {
              const collected = await collectLocalOpenCodeExport({
                ...connection,
                sessionId,
                timeoutMs: Math.min(remaining, policy.timeout_ms),
                maxBytes: policy.max_bytes,
              });
              report.transport = collected.report;
              if (collected.exportText !== null)
                report.projection = reconcileOpenCodeSession({
                  streamText: input.streamText,
                  exportText: collected.exportText,
                  model: runner.model,
                  agent: policy.agent,
                  startedAt: input.process.started_at,
                  finishedAt: input.process.finished_at,
                });
            }
          } else report.skipped = 'controller-failed';
        } catch {
          report.error = 'collection-failed';
        }
        report.phase = 'finalized';
        let sha256 = null;
        try {
          writeBenchmarkArtifact(directory, file, report, true);
          sha256 = readBenchmarkArtifact(directory, file).sha256;
        } catch {
          report.error = 'artifact-write-failed';
        }
        return {
          status: sha256 !== null && report.error === null ? 'written' : 'unavailable',
          report_file: join(directory, file),
          report_sha256: sha256,
          error: report.error,
        };
      })();
      return finalizing;
    },
  };
}
