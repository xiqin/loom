import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../../bin/loom.js', import.meta.url));
const roots = [];
function project() {
  const root = mkdtempSync(join(tmpdir(), 'loom-host-cli-'));
  roots.push(root);
  mkdirSync(join(root, 'specs', 'host'), { recursive: true });
  return root;
}
function invoke(root, args) {
  return spawnSync(
    process.execPath,
    [cli, 'host-smoke', ...args, '--cwd', root, '--spec-dir', 'specs/host'],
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

describe('standalone host-smoke CLI', () => {
  it('returns nonzero and a retained unavailable report for an absent executable', () => {
    const root = project();
    const result = invoke(root, ['run', '--codex-bin', join(root, 'missing')]);
    expect(result.status).toBe(1);
    const output = JSON.parse(result.stdout);
    expect(output.recorded).toBe(true);
    expect(output.report.checks.installation.state).toBe('unavailable');
    const checked = invoke(root, ['check', '--run', output.run_id]);
    expect(checked.status).toBe(0);
    expect(JSON.parse(checked.stdout)).toMatchObject({
      assessment_scope: 'local-evidence-integrity',
      host_capability_pass: false,
    });
  });

  it('rejects invalid request limits rather than silently using defaults', () => {
    const root = project();
    const result = invoke(root, ['run', '--timeout-ms', '0']);
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stdout).error).toContain('timeout');
  });

  it('does not accept missing or invalid recorded run identities', () => {
    const root = project();
    const result = invoke(root, ['check', '--run', '../unrelated']);
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stdout).error).toContain('run ID');
  });
});
