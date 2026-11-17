import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { qualityProject } from '../helpers/quality-project.js';

const cli = fileURLToPath(new URL('../../bin/loom.js', import.meta.url));
const roots = [];
function project() {
  const p = qualityProject();
  roots.push(p.root);
  return p;
}
afterEach(() =>
  roots
    .splice(0)
    .forEach((root) =>
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    )
);
function run(p, ...args) {
  return spawnSync(process.execPath, [cli, 'quality', ...args, '--cwd', p.root], {
    encoding: 'utf8',
    windowsHide: true,
  });
}

describe('quality CLI public workflow', () => {
  it('discovers, inspects, binds, executes and checks an actual project without repository initialization', () => {
    const p = project();
    for (const args of [
      ['discover'],
      ['inspect', '--profile', p.profileFile],
      ['bind', '--profile', p.profileFile, '--spec-dir', 'specs/feature'],
      ['run', '--spec-dir', 'specs/feature'],
      ['check', '--spec-dir', 'specs/feature'],
    ]) {
      const result = run(p, ...args);
      expect(result.status, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout).ok).not.toBe(false);
    }
    expect(existsSync(join(p.root, '.loom'))).toBe(false);
    const rejected = run(p, 'check', '--spec-dir', 'specs/feature', '--require-trusted');
    expect(rejected.status).toBe(1);
  });

  it.each([
    ['invalid'],
    ['bind', '--spec-dir', 'specs/feature'],
    ['run'],
    ['inspect', '--profile', '../outside.json'],
  ])('returns a nonzero exit code for invalid CLI input %j', (args) => {
    const p = project();
    expect(run(p, ...args).status).not.toBe(0);
  });

  it('advertises only the quality CLI actions implemented by the package', () => {
    const output = execFileSync(process.execPath, [cli, 'quality', '--help'], { encoding: 'utf8' });
    expect(output).toMatch(/discover.*inspect.*bind.*run.*check/s);
  });
});
