import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { put } from '../helpers/quality-project.js';

const root = fileURLToPath(new URL('../../', import.meta.url));
const fixtures = [];
afterEach(() => {
  for (const directory of fixtures.splice(0)) {
    const link = join(directory, 'node_modules');
    if (existsSync(link)) rmSync(link);
    rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

describe('actual repository Vitest discovery', () => {
  it('collects source-owned suites but never generated task or installed-consumer artifacts', () => {
    const directory = mkdtempSync(join(tmpdir(), 'loom-test-discovery-'));
    fixtures.push(directory);
    put(directory, 'package.json', { type: 'module' });
    put(directory, 'vitest.config.mjs', readFileSync(join(root, 'vitest.config.js')));
    put(directory, 'vitest.setup.js', '');
    const owned = ['tests/unit/owned.test.js', 'tests/e2e/owned.spec.mjs'];
    const artifacts = [
      'specs/sample/evidence/workspace/tests/generated.test.mjs',
      'qa/sample/evidence/workspace/tests/generated.test.js',
      'outputs/consumer/tests/generated.spec.js',
    ];
    for (const file of [...owned, ...artifacts])
      put(
        directory,
        file,
        'throw new Error("files-only discovery must not execute this module");\n'
      );
    symlinkSync(
      join(root, 'node_modules'),
      join(directory, 'node_modules'),
      process.platform === 'win32' ? 'junction' : 'dir'
    );
    const result = spawnSync(
      process.execPath,
      [
        join(root, 'node_modules/vitest/vitest.mjs'),
        'list',
        '--filesOnly',
        '--json',
        '--root',
        directory,
        '--config',
        join(directory, 'vitest.config.mjs'),
      ],
      { cwd: directory, encoding: 'utf8', windowsHide: true, timeout: 30000 }
    );
    expect(result.status, result.stderr).toBe(0);
    const discovered = JSON.parse(result.stdout)
      .map((row) => relative(directory, row.file).split(sep).join('/'))
      .sort();
    expect(discovered).toEqual(owned.sort());
  }, 45000);
});
