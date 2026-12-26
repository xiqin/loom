import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import spawn from 'cross-spawn';

const repository = fileURLToPath(new URL('../../', import.meta.url));
const directory = mkdtempSync(join(tmpdir(), 'loom-package-entry-'));
const consumer = join(directory, 'consumer');
const installed = join(consumer, 'node_modules', 'loom-engineering');
let packed;

function node(cwd, source) {
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', source], {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 15000,
  });
  expect(result.error ?? null, result.stderr).toBeNull();
  expect(result.status, result.stderr).toBe(0);
  return JSON.parse(result.stdout);
}

beforeAll(() => {
  const result = spawn.sync(
    'npm',
    [
      'pack',
      '--ignore-scripts',
      '--json',
      '--pack-destination',
      directory,
      '--cache',
      join(directory, 'cache'),
    ],
    { cwd: repository, encoding: 'utf8', windowsHide: true, timeout: 30000 }
  );
  expect(result.error ?? null, result.stderr).toBeNull();
  expect(result.status, result.stderr).toBe(0);
  [packed] = JSON.parse(result.stdout);
  mkdirSync(join(consumer, 'node_modules'), { recursive: true });
  const extracted = spawn.sync(
    'tar',
    ['-xzf', join(directory, packed.filename), '-C', join(consumer, 'node_modules')],
    { encoding: 'utf8', windowsHide: true, timeout: 15000 }
  );
  expect(extracted.error ?? null, extracted.stderr).toBeNull();
  expect(extracted.status, extracted.stderr).toBe(0);
  renameSync(join(consumer, 'node_modules', 'package'), installed);

  // npm pack omits dependencies. Supply the locked runtime tree without a registry lookup.
  const lock = JSON.parse(readFileSync(join(repository, 'package-lock.json'), 'utf8'));
  for (const [path, entry] of Object.entries(lock.packages)) {
    if (path.startsWith('node_modules/') && !entry.dev) {
      cpSync(join(repository, path), join(consumer, path), { recursive: true });
    }
  }
}, 45000);

afterAll(() => {
  rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe('OpenCode package server entry', () => {
  it('root and server imports expose the same existing plugin definition', () => {
    const value = node(
      consumer,
      `
      import plugin from 'loom-engineering';
      import server from 'loom-engineering/server.js';
      import original from 'loom-engineering/plugin.mjs';
      console.log(JSON.stringify({
        same: plugin === server && server === original,
        id: plugin.id,
        setup: typeof plugin.setup
      }));
    `
    );
    expect(value).toEqual({ same: true, id: 'loom-engineering', setup: 'function' });
  });

  it('preserves previously exposed deep imports and package metadata', () => {
    const value = node(
      consumer,
      `
      import { createRequire } from 'node:module';
      import { parseVerdict } from 'loom-engineering/src/core/report-verdict.js';
      const metadata = createRequire(import.meta.url)('loom-engineering/package.json');
      console.log(JSON.stringify({
        name: metadata.name,
        main: metadata.main,
        verdict: parseVerdict('verdict: PASS')
      }));
    `
    );
    expect(value).toEqual({
      name: 'loom-engineering',
      main: './plugin.mjs',
      verdict: 'PASS',
    });
  });

  it('packs both real entry files without including tests or runtime evidence', () => {
    const paths = packed.files.map((file) => file.path);
    expect(paths).toEqual(
      expect.arrayContaining([
        'server.js',
        'plugin.mjs',
        'package.json',
        'hooks/handlers/health-check.cjs',
      ])
    );
    expect(paths.some((path) => /^(tests|specs|coverage|node_modules|\.loom)\//.test(path))).toBe(
      false
    );
  });

  it('resolves the actual extracted tarball without a workspace package link', () => {
    const value = node(
      consumer,
      `
      import plugin from 'loom-engineering';
      import server from 'loom-engineering/server.js';
      console.log(JSON.stringify({
        entry: import.meta.resolve('loom-engineering'),
        server: import.meta.resolve('loom-engineering/server.js'),
        same: plugin === server,
        id: server.id,
        setup: typeof server.setup
      }));
    `
    );
    expect(value).toEqual({
      entry: pathToFileURL(join(installed, 'plugin.mjs')).href,
      server: pathToFileURL(join(installed, 'server.js')).href,
      same: true,
      id: 'loom-engineering',
      setup: 'function',
    });
  });

  it('keeps extensionless CommonJS deep resolution in the extracted distribution', () => {
    const value = node(
      consumer,
      `
      import { createRequire } from 'node:module';
      const require = createRequire(import.meta.url);
      const metadata = require('loom-engineering/package.json');
      console.log(JSON.stringify({
        name: metadata.name,
        resolved: require.resolve('loom-engineering/src/core/report-verdict'),
        server: require.resolve('loom-engineering/server')
      }));
    `
    );
    expect(value).toEqual({
      name: 'loom-engineering',
      resolved: join(installed, 'src/core/report-verdict.js'),
      server: join(installed, 'server.js'),
    });
  });

  it('declines an undeclared live fixture before starting a host or publishing observations', () => {
    const fixture = join(directory, 'incomplete-fixture');
    mkdirSync(fixture);
    writeFileSync(join(fixture, 'preflight.json'), '{}\n');
    const result = spawnSync(
      process.execPath,
      [join(repository, 'tests/acceptance/opencode-live.mjs'), process.execPath, fixture],
      { encoding: 'utf8', windowsHide: true, timeout: 5000 }
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      process.platform === 'win32'
        ? 'Fixture must declare its package root and default configuration hash baseline'
        : 'This installed-host harness currently supports Windows only'
    );
    expect(readdirSync(fixture)).toEqual(['preflight.json']);
  });

  it('requires explicit permission-mode declaration before starting a host', () => {
    const fixture = join(directory, 'undeclared-permissions');
    mkdirSync(fixture);
    writeFileSync(
      join(fixture, 'preflight.json'),
      JSON.stringify({
        home: fixture,
        workspace: fixture,
        package_root: installed,
        default_config_before: {},
      })
    );
    const result = spawnSync(
      process.execPath,
      [
        join(repository, 'tests/acceptance/opencode-live.mjs'),
        process.execPath,
        fixture,
        '--permissions',
      ],
      { encoding: 'utf8', windowsHide: true, timeout: 5000 }
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      process.platform === 'win32'
        ? 'Fixture must explicitly declare permission_probe: true'
        : 'This installed-host harness currently supports Windows only'
    );
    expect(readdirSync(fixture)).toEqual(['preflight.json']);
  });

  it('declines stale permission configuration bindings before starting a host', () => {
    const fixture = join(directory, 'stale-permissions');
    mkdirSync(join(fixture, '.config', 'opencode'), { recursive: true });
    writeFileSync(join(fixture, '.config', 'opencode', 'opencode.json'), '{}\n');
    writeFileSync(
      join(fixture, 'preflight.json'),
      JSON.stringify({
        home: fixture,
        workspace: fixture,
        package_root: installed,
        default_config_before: {},
        permission_probe: true,
        configuration_sha256: '0'.repeat(64),
      })
    );
    const result = spawnSync(
      process.execPath,
      [
        join(repository, 'tests/acceptance/opencode-live.mjs'),
        process.execPath,
        fixture,
        '--permissions',
      ],
      { encoding: 'utf8', windowsHide: true, timeout: 5000 }
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      process.platform === 'win32'
        ? 'Permission fixture configuration binding is missing or stale'
        : 'This installed-host harness currently supports Windows only'
    );
    expect(readdirSync(fixture).sort()).toEqual(['.config', 'preflight.json']);
    expect(readdirSync(join(fixture, '.config', 'opencode'))).toEqual(['opencode.json']);
  });
});
