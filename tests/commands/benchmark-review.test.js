import { afterEach, describe, expect, it } from 'vitest';
import { rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { prepareBenchmark, applyBenchmarkReference } from '../../src/core/benchmark-workspace.js';
import { gradeBenchmark } from '../../src/core/benchmark-runner.js';
import { verificationProject } from '../helpers/verification-project.js';

const cli = fileURLToPath(new URL('../../bin/loom.js', import.meta.url));
const roots = [];
function invoke(root, args) {
  return spawnSync(
    process.execPath,
    [cli, 'benchmark-review', ...args, '--cwd', root, '--spec-dir', 'specs/feature'],
    {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 15000,
    }
  );
}
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true, maxRetries: 10 });
});

describe('benchmark maintenance review CLI', () => {
  it('delivers an actual anonymous calibration sample and keeps the report awaiting a human', async () => {
    const project = verificationProject();
    roots.push(project.root);
    const context = { projectRoot: project.root, specDir: project.specDir };
    const run = prepareBenchmark({ ...context, taskId: 'DEV-001' });
    applyBenchmarkReference({ ...context, runId: run.run_id });
    await gradeBenchmark({ ...context, runId: run.run_id });
    const prepared = invoke(project.root, ['prepare', '--runs', run.run_id]);
    expect(prepared.status).toBe(0);
    const pack = JSON.parse(prepared.stdout);
    const checked = invoke(project.root, ['check', '--pack', pack.review_id]);
    expect(checked.status).toBe(0);
    expect(JSON.parse(checked.stdout).human_verified).toBe(false);
    const started = invoke(project.root, [
      'start',
      '--pack',
      pack.review_id,
      '--case',
      pack.case_ids[0],
    ]);
    expect(started.status).toBe(0);
    const session = JSON.parse(started.stdout);
    const pending = invoke(project.root, [
      'submit',
      '--pack',
      pack.review_id,
      '--session',
      session.session_id,
      '--response',
      session.response_file,
    ]);
    expect(pending.status).toBe(1);
    expect(JSON.parse(pending.stdout).error).toContain('Explicit execute');
    const report = invoke(project.root, ['report', '--pack', pack.review_id]);
    expect(report.status).toBe(0);
    expect(JSON.parse(report.stdout)).toMatchObject({
      authenticated_human_reviews: 0,
      pending_human_cases: 1,
      human_scores: null,
    });
  });

  it('rejects unsafe or missing package identities with structured nonzero output', () => {
    const project = verificationProject();
    roots.push(project.root);
    const result = invoke(project.root, ['check', '--pack', '../unrelated']);
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stdout).error).toContain('review ID');
  });
});
