import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { failureSignalProject } from '../helpers/failure-signal-project.js';
import { put } from '../helpers/quality-project.js';

const cli = fileURLToPath(new URL('../../bin/loom.js', import.meta.url));
const projects = [];
function project() {
  const p = failureSignalProject();
  projects.push(p);
  return p;
}
function run(p, ...args) {
  return spawnSync(process.execPath, [cli, 'failure-signals', ...args, '--cwd', p.root], {
    encoding: 'utf8',
    windowsHide: true,
  });
}
afterEach(() => {
  for (const p of projects.splice(0)) p.cleanup();
});

describe('actual standalone failure-signals CLI', () => {
  it('inspects, executes and checks source-bound evidence without initialization', () => {
    const p = project();
    for (const args of [
      ['snapshot'],
      ['inspect', '--spec-dir', 'specs/feature'],
      ['run', '--spec-dir', 'specs/feature'],
      ['check', '--spec-dir', 'specs/feature', '--behavior', 'REQ-001-B01'],
    ]) {
      const result = run(p, ...args);
      expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
      expect(JSON.parse(result.stdout).ok).toBe(true);
    }
    expect(existsSync(join(p.root, '.loom'))).toBe(false);
    expect(run(p, 'check', '--spec-dir', 'specs/feature', '--require-trusted').status).toBe(1);
  });

  it('records and validates actual signatures with cwd-relative command options', () => {
    const p = project();
    const result = run(p, 'run', '--spec-dir', 'specs/feature', '--signing-key', p.privateKeyFile);
    expect(result.status, result.stdout).toBe(0);
    const keyFile = join(p.root, 'ignored/public.pem');
    put(p.root, 'ignored/public.pem', p.publicKey);
    const checked = run(
      p,
      'check',
      '--spec-dir',
      'specs/feature',
      '--public-key',
      keyFile,
      '--require-trusted'
    );
    expect(checked.status, checked.stdout).toBe(0);
    expect(JSON.parse(checked.stdout).authenticated).toBe(true);
  });

  it.each([
    ['invalid'],
    ['inspect'],
    ['inspect', '--spec-dir', '../outside'],
    ['check', '--spec-dir', 'specs/feature'],
    ['check', '--spec-dir', 'specs/feature', '--public-key', 'missing.pem'],
  ])('rejects invalid or unavailable CLI input %j', (args) => {
    const p = project();
    expect(run(p, ...args).status).not.toBe(0);
  });
});
