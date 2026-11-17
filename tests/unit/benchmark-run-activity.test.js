import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { runActivityControllerScenario } from '../fixtures/benchmark-run-activity-peer.mjs';

const execute = promisify(execFile);
const peer = fileURLToPath(new URL('../fixtures/benchmark-run-activity-peer.mjs', import.meta.url));
const available =
  typeof globalThis.EventSource === 'function' ||
  process.allowedNodeEnvironmentFlags.has('--experimental-eventsource');
const describeNative = available ? describe : describe.skip;

async function run(scenario) {
  const noNativeRequired = ['disabled', 'unconfirmed', 'missing-capability'].includes(scenario);
  const value =
    typeof globalThis.EventSource === 'function' || noNativeRequired
      ? await runActivityControllerScenario(scenario)
      : JSON.parse(
          (
            await execute(process.execPath, ['--experimental-eventsource', peer, scenario], {
              windowsHide: true,
              timeout: 20000,
              maxBuffer: 1024 * 1024,
            })
          ).stdout
        );
  expect(value.lock_released).toBe(true);
  expect(value.event_closed).toBe(true);
  expect(value.private_values_absent).toBe(true);
  expect(value.metadata_copied_into_runner).toBe(false);
  expect(value.metadata_copied_into_plan).toBe(false);
  expect(value.execution_has_activity).toBe(false);
  expect(value.process_requests).toBeLessThanOrEqual(1);
  return value;
}

describe('controller activity remains explicitly opt-in', () => {
  it('leaves default execution fields and output layout unchanged', async () => {
    const value = await run('disabled');
    expect(value.result.ok).toBe(true);
    expect(value.result).not.toHaveProperty('activity');
    expect(value.report_count).toBe(0);
    expect(value.event_requests).toBe(0);
    expect(value.process_requests).toBe(1);
    expect(value.execution_checked).toBe(true);
  });

  it('refuses unconfirmed execution before connecting or writing a sidecar', async () => {
    const value = await run('unconfirmed');
    expect(value.error).toMatch(/confirmation/);
    expect(value.report_count).toBe(0);
    expect(value.event_requests).toBe(0);
    expect(value.execution_written).toBe(false);
    expect(value.process_requests).toBe(0);
  });

  it('fails closed without native capability and never launches a task', async () => {
    const value = await run('missing-capability');
    expect(value.error).toMatch(/could not start/);
    expect(value.report.error).toBe('connection-setup-failed');
    expect(value.event_requests).toBe(0);
    expect(value.execution_written).toBe(false);
  });
});

describeNative('activity sidecar through the real single-task controller', () => {
  it('persists a final metadata sidecar bound to the recorded execution without grading the task', async () => {
    const value = await run('success');
    expect(value.result).toMatchObject({
      ok: true,
      kind: 'control',
      task_verdict: 'not_graded',
      activity: { status: 'written', error: null },
    });
    expect(value.activity_hash_matches).toBe(true);
    expect(value.execution_hash_matches).toBe(true);
    expect(value.bindings_match).toBe(true);
    expect(value.report).toMatchObject({
      phase: 'finalized',
      controller_phase: 'recorded',
      task_verdict: 'not_assessed',
      association: 'caller-declared-session-not-authenticated',
      observation: {
        cleanup_closed: true,
        stream: {
          stop_reason: 'execution-terminal',
          observation: {
            activity_state: 'ended',
            event_counts: {
              'session.reasoning.delta': 1,
              'session.execution.succeeded': 1,
            },
          },
        },
      },
    });
    expect(value.report.execution_sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(value.process_requests).toBe(1);
    expect(value.event_requests).toBe(1);
    expect(value.execution_checked).toBe(true);
  });

  it('works with a freshly frozen plan without storing runtime credentials in it', async () => {
    const value = await run('planned');
    expect(value.result.ok).toBe(true);
    expect(value.execution_checked).toBe(true);
    expect(value.report.controller_phase).toBe('recorded');
  });

  it('updates the artifact while the control process is still running', async () => {
    const value = await run('sampling');
    expect(value.during.controller_phase).toBe('requested');
    expect(value.during.phase).toBe('observing');
    expect(value.during.snapshots_written).toBeGreaterThanOrEqual(4);
    expect(value.report.snapshots_written).toBeGreaterThan(value.during.snapshots_written);
    expect(value.report.observation.cleanup_closed).toBe(true);
  });

  it.each(['unauthorized', 'no-handshake', 'preterminal', 'abort-before', 'invalid-config'])(
    'refuses %s before requesting the command and retains an unavailable observation',
    async (scenario) => {
      const value = await run(scenario);
      expect(value.error).toMatch(/could not start/);
      expect(value.report.phase).toBe('unavailable');
      expect(value.report.controller_phase).toBe('not_started');
      expect(value.report.execution_sha256).toBeNull();
      expect(value.execution_written).toBe(false);
      expect(value.process_requests).toBe(0);
    }
  );

  it.each(['workspace-drift', 'runner-drift', 'plan-drift'])(
    'rechecks %s after subscription readiness before launching',
    async (scenario) => {
      const value = await run(scenario);
      expect(value.error).toMatch(/changed|stale|plan/i);
      expect(value.report.controller_phase).toBe('failed');
      expect(value.report.observation.cleanup_closed).toBe(true);
      expect(value.execution_written).toBe(false);
      expect(value.process_requests).toBe(0);
    }
  );

  it.each(['source-drop', 'abort'])(
    'records %s after launch without changing the control process outcome',
    async (scenario) => {
      const value = await run(scenario);
      expect(value.result.ok).toBe(true);
      expect(value.report.observation.stream.stop_reason).toBe(
        scenario === 'source-drop' ? 'transport-error' : 'aborted'
      );
      expect(value.report.observation.stream.observation.execution_status).toBe('not_observed');
      expect(value.process.exit_code).toBe(0);
    }
  );

  it('does not let a successful observed execution hide a nonzero process result', async () => {
    const value = await run('nonzero');
    expect(value.report.observation.stream.observation.execution_status).toBe('succeeded');
    expect(value.result.ok).toBe(false);
    expect(value.process.exit_code).toBe(3);
    expect(value.result.task_verdict).toBe('not_graded');
  });

  it('retains the original process timeout and cleans the activity channel', async () => {
    const value = await run('timeout');
    expect(value.result.ok).toBe(false);
    expect(value.process.timed_out).toBe(true);
    expect(value.report.observation.cleanup_closed).toBe(true);
    expect(value.report.controller_phase).toBe('recorded');
  });

  it('does not accept another session terminal as the current execution outcome', async () => {
    const value = await run('foreign');
    expect(value.report.observation.stream.observation.ignored_events).toBe(1);
    expect(value.report.observation.stream.observation.execution_status).toBe('not_observed');
    expect(value.result.task_verdict).toBe('not_graded');
  });

  it('surfaces live and final artifact write failure without retrying the command', async () => {
    const value = await run('persist-fail');
    expect(value.result.ok).toBe(true);
    expect(value.result.activity).toMatchObject({
      status: 'unavailable',
      error: 'artifact-write-failed',
      report_sha256: null,
    });
    expect(value.process_requests).toBe(1);
    expect(value.event_requests).toBe(1);
  });

  it('rejects a linked report directory before any subscription and leaves its target untouched', async () => {
    const value = await run('linked-report');
    expect(value.error).toBe('Activity report could not be reserved');
    expect(value.outside_unchanged).toBe(true);
    expect(value.event_requests).toBe(0);
    expect(value.process_requests).toBe(0);
  });

  it('cleans the observation if process log reservation fails before spawn', async () => {
    const value = await run('log-collision');
    expect(value.error).toMatch(/EEXIST/);
    expect(value.report.controller_phase).toBe('failed');
    expect(value.report.execution_sha256).toBeNull();
    expect(value.report.observation.cleanup_closed).toBe(true);
    expect(value.process_requests).toBe(0);
  });

  it('refuses a repeated attempt before creating a new sidecar or subscribing again', async () => {
    const value = await run('repeat');
    expect(value.repeat_error).toMatch(/already executed/);
    expect(value.report_count).toBe(1);
    expect(value.event_requests).toBe(1);
    expect(value.process_requests).toBe(1);
  });
});
