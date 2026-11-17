// @ts-check
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { connectLocalOpenCodeActivity } from './benchmark-opencode-local-activity.js';
import { readBenchmarkArtifact, writeBenchmarkArtifact } from './benchmark-workspace.js';

/** @typedef {import('./benchmark-activity-contracts.js').BenchmarkActivityReport} Report */
/** @typedef {import('./benchmark-activity-contracts.js').BenchmarkActivityHandle} Handle */
/** @typedef {import('./benchmark-activity-contracts.js').BenchmarkActivityResult} Result */
/** @typedef {import('./benchmark-activity-contracts.js').LocalActivityConnection} Connection */

/** A concrete sidecar lifecycle, never a task verdict or a process cancellation policy.
 * @param {{directory:string,runId:string,preparedSha256:string,runnerSha256:string,
 * activity:import('./benchmark-activity-contracts.js').LocalActivityOptions}} options
 * @returns {Promise<Handle>} */
export async function startBenchmarkActivity(options) {
  const { directory, runId, preparedSha256, runnerSha256 } = options;
  const file = `activity/${randomUUID()}.json`;
  /** @type {Report} */
  const report = {
    schema_version: 1,
    kind: 'benchmark-opencode-activity-sidecar',
    authority: 'local-diagnostics-not-execution-attestation',
    association: 'caller-declared-session-not-authenticated',
    task_verdict: 'not_assessed',
    run_id: runId,
    prepared_sha256: preparedSha256,
    runner_sha256: runnerSha256,
    execution_sha256: null,
    phase: 'connecting',
    controller_phase: 'not_started',
    snapshots_written: 0,
    error: null,
    observation: null,
  };
  /** @type {Connection|undefined} */
  let connection;
  /** @type {ReturnType<typeof setInterval>|undefined} */
  let timer;
  /** @type {Promise<Result>|undefined} */
  let finalizing;

  /** @param {boolean} [replace] */
  function persist(replace = true) {
    if (connection) report.observation = connection.snapshot();
    try {
      writeBenchmarkArtifact(
        directory,
        file,
        {
          ...report,
          snapshots_written: report.snapshots_written + 1,
        },
        replace
      );
      report.snapshots_written++;
      return true;
    } catch {
      report.error = 'artifact-write-failed';
      report.phase = 'unavailable';
      clearInterval(timer);
      connection?.close();
      return false;
    }
  }

  if (!persist(false)) throw new Error('Activity report could not be reserved');
  try {
    connection = await connectLocalOpenCodeActivity(options.activity);
    const deadline = performance.now() + 5000;
    while (true) {
      const snapshot = connection.snapshot();
      if (snapshot.stream.stop_reason !== null || performance.now() >= deadline)
        throw new Error('Activity subscription not ready');
      if (snapshot.stream.control_messages > 0) break;
      await delay(20);
    }
    report.phase = 'observing';
    if (!persist()) throw new Error('Activity report could not be updated');
  } catch {
    connection?.close();
    if (connection) {
      try {
        report.observation = await connection.done;
      } catch {
        report.error ??= 'observer-failed';
      }
    }
    report.error ??= connection ? 'subscription-not-ready' : 'connection-setup-failed';
    report.phase = 'unavailable';
    persist();
    throw new Error(`Activity observation could not start; report: ${join(directory, file)}`);
  }
  const active = connection;
  timer = setInterval(() => persist(), 1000);
  // Handle both outcomes so an observation failure never becomes an unhandled rejection.
  active.done.then(
    () => {
      clearInterval(timer);
      if (!finalizing && report.error === null) {
        report.phase = 'observer_closed';
        persist();
      }
    },
    () => {
      clearInterval(timer);
      report.error ??= 'observer-failed';
      if (!finalizing) {
        report.phase = 'unavailable';
        persist();
      }
    }
  );

  return {
    requested() {
      if (active.snapshot().stream.stop_reason !== null)
        throw new Error('Activity subscription closed before process request');
      report.controller_phase = 'requested';
      if (!persist()) throw new Error('Activity report failed before process request');
    },
    finish(executionSha256 = null) {
      if (finalizing) return finalizing;
      clearInterval(timer);
      finalizing = (async () => {
        active.close();
        try {
          report.observation = await active.done;
        } catch {
          report.error ??= 'observer-failed';
        }
        report.execution_sha256 = executionSha256;
        report.controller_phase = executionSha256 === null ? 'failed' : 'recorded';
        report.phase = report.error === null ? 'finalized' : 'unavailable';
        const written = persist();
        let sha256 = null;
        if (written) {
          try {
            sha256 = readBenchmarkArtifact(directory, file).sha256;
          } catch {
            report.error = 'artifact-write-failed';
          }
        }
        return {
          status: report.error === null && sha256 !== null ? 'written' : 'unavailable',
          report_file: join(directory, file),
          report_sha256: sha256,
          error: report.error,
        };
      })();
      return finalizing;
    },
  };
}
