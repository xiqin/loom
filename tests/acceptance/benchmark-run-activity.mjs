import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { runActivityControllerScenario } from '../fixtures/benchmark-run-activity-peer.mjs';

assert.equal(typeof globalThis.EventSource, 'function', 'Enable native EventSource explicitly');
assert.ok(process.argv[2], 'Pass a dedicated evidence output directory');
const directory = resolve(process.argv[2]);
mkdirSync(directory, { recursive: true });
const rows = [];
for (const scenario of [
  'success',
  'source-drop',
  'nonzero',
  'timeout',
  'persist-fail',
  'invalid-config',
]) {
  const row = await runActivityControllerScenario(scenario);
  assert.equal(row.lock_released, true);
  assert.equal(row.event_closed, true);
  assert.equal(row.private_values_absent, true);
  assert.ok(row.process_requests <= 1);
  if (scenario === 'invalid-config') {
    assert.equal(row.process_requests, 0);
    assert.equal(row.execution_written, false);
  } else {
    assert.equal(row.execution_checked, true);
    assert.equal(row.result.ok, !['nonzero', 'timeout'].includes(scenario));
    if (scenario === 'persist-fail') {
      assert.equal(row.result.activity.status, 'unavailable');
      assert.equal(row.result.activity.report_sha256, null);
    } else {
      assert.equal(row.activity_hash_matches, true);
      assert.equal(row.execution_hash_matches, true);
    }
  }
  if (row.report) {
    const bytes = `${JSON.stringify(row.report, null, 2)}\n`;
    const hash = createHash('sha256').update(bytes).digest('hex');
    if (row.result?.activity?.report_sha256) assert.equal(hash, row.result.activity.report_sha256);
    writeFileSync(join(directory, `${scenario}.activity.json`), bytes, { flag: 'wx' });
    row.archived_report = `${scenario}.activity.json`;
    row.archived_report_sha256 = hash;
  }
  rows.push(row);
}
const report = {
  schema_version: 1,
  authority: 'local-controller-node-controls-not-model-acceptance',
  ok: true,
  scenarios_passed: rows.length,
  model_requests: 0,
  real_host_started: false,
  rows,
};
writeFileSync(join(directory, 'result.json'), `${JSON.stringify(report, null, 2)}\n`, {
  flag: 'wx',
});
console.log(
  JSON.stringify({ directory, ok: true, scenarios_passed: rows.length, model_requests: 0 })
);
