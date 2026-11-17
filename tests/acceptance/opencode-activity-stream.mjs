import assert from 'node:assert/strict';
import { runActivityStreamScenario } from '../fixtures/opencode-activity-stream-peer.mjs';

const scenarios = [
  ['native-framing', 'execution-terminal'],
  ['session-filter', 'aborted'],
  ['empty-and-comments', 'aborted'],
  ['eof', 'transport-error'],
  ['socket-error', 'transport-error'],
  ['abort', 'aborted'],
  ['timeout', 'window-expired'],
];
const results = [];
for (const [scenario, expected] of scenarios) {
  const data = await runActivityStreamScenario(scenario);
  assert.equal(data.result.stop_reason, expected);
  assert.equal(data.source_state, 2);
  assert.equal(data.request_count, 1);
  assert.deepEqual(data.after_close, data.result);
  assert.deepEqual(data.listeners_after_close, { message: 0, error: 0, abort: 0 });
  assert.equal(data.result.observation.task_verdict, 'not_assessed');
  assert.equal(JSON.stringify(data).includes('private-body-tool-error-session-canary'), false);
  results.push({ scenario, ok: true, metadata: data.result });
}
console.log(
  JSON.stringify({
    schema_version: 1,
    authority: 'local-loopback-simulation-not-host-acceptance',
    native_eventsource: true,
    node: process.version,
    model_requests: 0,
    results,
  })
);
