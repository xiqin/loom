import { afterAll, describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  resolveDevelopmentTests,
  supportsDevelopmentNode,
} from '../../scripts/check-development.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const temporaryRoot = realpathSync(tmpdir());
const workspaces = [];
const read = (path) => JSON.parse(readFileSync(path, 'utf8'));
const hash = (path) => createHash('sha256').update(readFileSync(path)).digest('hex');
function workspace() {
  const path = mkdtempSync(join(temporaryRoot, 'loom-dev-check-test-'));
  workspaces.push(path);
  return path;
}
function put(root, file, text) {
  const path = join(root, file);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}
function cli(args, project = root) {
  return spawnSync(process.execPath, [join(project, 'scripts/check-development.mjs'), ...args], {
    cwd: project,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 180000,
    maxBuffer: 2 * 1024 * 1024,
  });
}
function reportOf(result) {
  expect(result.error, result.stderr).toBeUndefined();
  const value = JSON.parse(result.stdout);
  expect(result.status).toBe(value.exit_code);
  expect(read(value.report_path)).toEqual(value.report);
  return value;
}
afterAll(() => {
  for (const path of workspaces) {
    const absolute = realpathSync(path);
    expect(dirname(absolute)).toBe(temporaryRoot);
    expect(basename(absolute)).toMatch(/^loom-dev-check-test-/);
    rmSync(absolute, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

describe('development Node policy', () => {
  it.each([
    ['v22.11.0', false],
    ['22.12.99', false],
    ['22.13.0', true],
    ['v22.99.0', true],
    ['20.19.0', false],
    ['23.5.0', false],
    ['24.0.0', true],
    ['v24.19.0', true],
    ['25.0.0', true],
    ['24.0.0-rc.1', false],
    ['24.0.0+local', false],
    ['', false],
  ])('classifies %s as supported=%s', (version, supported) => {
    expect(supportsDevelopmentNode(version)).toBe(supported);
  });
});

describe('development entry public boundaries', () => {
  it('canonicalizes and deduplicates exact existing test files', () => {
    const file = 'tests/unit/development-check.test.js';
    expect(resolveDevelopmentTests([file, join(root, file)])).toEqual([file]);
  });

  it.each([
    'tests/unit',
    'tests/unit/*.test.js',
    '--coverage',
    'package.json',
    '../outside.test.js',
    'tests/unit/not-present.test.js',
  ])('rejects invalid selection %s before running checks or creating output', (test) => {
    const output = join(workspace(), 'output');
    const result = cli(['--test', test, '--output', output]);
    expect(result.status).toBe(2);
    expect(JSON.parse(result.stderr).verdict).toBe('setup_error');
    expect(existsSync(output)).toBe(false);
  });

  it('reports a missing Node as an environment failure, not failing code checks', () => {
    const parent = workspace();
    const output = join(parent, 'report');
    const { report } = reportOf(cli(['--node', join(parent, 'missing-node'), '--output', output]));
    expect(report.verdict).toBe('environment_error');
    expect(report.summary).toEqual({ passed: 0, failed: 0, not_run: 10 });
    expect(report.checks.every((row) => row.status === 'not_run' && row.process === null)).toBe(
      true
    );
    expect(report.preflight.probe.error).toBeTruthy();
    expect(report.checks.find((row) => row.id === 'tests').reason).toBe('not_requested');
  });

  it('refuses to overwrite an existing report directory', () => {
    const parent = workspace();
    put(parent, 'report.json', '{"verdict":"old-failure"}\n');
    const before = hash(join(parent, 'report.json'));
    const result = cli(['--output', parent]);
    expect(result.status).toBe(2);
    expect(hash(join(parent, 'report.json'))).toBe(before);
    expect(JSON.parse(result.stderr).verdict).toBe('setup_error');
  });

  it('fails before loading development code when dependencies are absent', () => {
    const project = workspace();
    put(project, 'package.json', '{"type":"module"}\n');
    mkdirSync(join(project, 'scripts'));
    copyFileSync(
      join(root, 'scripts/check-development.mjs'),
      join(project, 'scripts/check-development.mjs')
    );
    const { report } = reportOf(cli(['--output', join(project, 'result')], project));
    expect(report.verdict).toBe('environment_error');
    expect(report.preflight.errors.join('\n')).toContain('eslint');
    expect(report.summary.failed).toBe(0);
    expect(existsSync(join(project, '.loom'))).toBe(false);
  });

  it('offers help without creating a report or executing checks', () => {
    const output = join(workspace(), 'unused');
    const result = cli(['--help', '--output', output]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('用法');
    expect(existsSync(output)).toBe(false);
  });

  it('rejects a test reached through an escaping directory junction', () => {
    const project = workspace();
    const outside = workspace();
    put(project, 'package.json', '{"type":"module"}\n');
    mkdirSync(join(project, 'scripts'));
    copyFileSync(
      join(root, 'scripts/check-development.mjs'),
      join(project, 'scripts/check-development.mjs')
    );
    mkdirSync(join(project, 'tests'));
    put(outside, 'outside.test.js', "throw new Error('must not execute');\n");
    symlinkSync(
      outside,
      join(project, 'tests/escape'),
      process.platform === 'win32' ? 'junction' : 'dir'
    );
    const output = join(project, 'result');
    const result = cli(['--test', 'tests/escape/outside.test.js', '--output', output], project);
    expect(result.status).toBe(2);
    expect(JSON.parse(result.stderr).error).toContain('tests/');
    expect(existsSync(output)).toBe(false);
  });

  it('never falls back to the full suite when the test runner receives no files', () => {
    const result = spawnSync(process.execPath, [join(root, 'scripts/lib/development-tests.mjs')], {
      cwd: root,
      encoding: 'utf8',
      windowsHide: true,
      timeout: 15000,
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('需要明确指定测试文件');
    expect(result.stdout).not.toContain('Test Files');
  });
});

describe('real cloned repository checks', () => {
  function clone() {
    const project = join(workspace(), 'clone with spaces');
    mkdirSync(project);
    const files = execFileSync(
      'git',
      ['ls-files', '--cached', '--others', '--exclude-standard', '-z'],
      {
        cwd: root,
        encoding: 'utf8',
        maxBuffer: 8 * 1024 * 1024,
      }
    )
      .split('\0')
      .filter(Boolean);
    for (const file of new Set(files)) {
      const source = join(root, file);
      if (!existsSync(source) || !lstatSync(source).isFile()) continue;
      mkdirSync(dirname(join(project, file)), { recursive: true });
      copyFileSync(source, join(project, file));
    }
    symlinkSync(
      realpathSync(join(root, 'node_modules')),
      join(project, 'node_modules'),
      process.platform === 'win32' ? 'junction' : 'dir'
    );
    mkdirSync(join(project, 'outputs'));
    execFileSync('git', ['init', '--quiet'], { cwd: project, windowsHide: true });
    execFileSync('git', ['add', '.gitignore', 'README.md'], { cwd: project, windowsHide: true });
    execFileSync(
      'git',
      [
        '-c',
        'user.name=Development fixture',
        '-c',
        'user.email=fixture@example.invalid',
        'commit',
        '--quiet',
        '-m',
        'Initial development fixture',
      ],
      { cwd: project, windowsHide: true }
    );
    return project;
  }

  it('runs six real checks without implicitly running any tests or changing source inputs', () => {
    const project = clone();
    const inputs = ['package.json', 'config/lint-baseline.json', '.generate-cache.json'];
    const before = inputs.map((file) =>
      existsSync(join(project, file)) ? hash(join(project, file)) : null
    );
    const { report, report_path } = reportOf(
      cli(['--node', process.execPath, '--output', join(project, 'outputs/default')], project)
    );
    const failures = report.checks
      .filter((row) => row.status === 'fail')
      .map((row) => ({
        id: row.id,
        stdout: readFileSync(join(dirname(report_path), row.process.stdout_file), 'utf8'),
        stderr: readFileSync(join(dirname(report_path), row.process.stderr_file), 'utf8'),
      }));
    expect(report.verdict, JSON.stringify(failures)).toBe('pass');
    expect(report.summary).toEqual({ passed: 6, failed: 0, not_run: 4 });
    expect(report.checks.find((row) => row.id === 'tests')).toMatchObject({
      status: 'not_run',
      reason: 'not_requested',
      process: null,
    });
    expect(
      inputs.map((file) => (existsSync(join(project, file)) ? hash(join(project, file)) : null))
    ).toEqual(before);
    expect(existsSync(join(project, '.loom'))).toBe(false);
  }, 180000);

  it('continues after lint failure, records test failure, and runs nested node using the selected runtime', () => {
    const project = clone();
    put(project, 'scripts/dev-negative.mjs', 'missingDevelopmentValue();\n');
    put(
      project,
      'tests/unit/dev-selected.test.js',
      [
        "import { it, expect } from 'vitest';",
        "import { execFileSync } from 'node:child_process';",
        "import { writeFileSync } from 'node:fs';",
        "it('records the actual child runtime', () => {",
        "  const nested = JSON.parse(execFileSync('node', ['-p', 'JSON.stringify({version:process.version,executable:process.execPath})'], { encoding: 'utf8' }));",
        "  writeFileSync('outputs/observed-runtime.json', JSON.stringify({ version: process.version, executable: process.execPath, nested }));",
        '  expect(nested.version).toBe(process.version);',
        '});',
        '',
      ].join('\n')
    );
    put(
      project,
      'tests/unit/dev-selected.test.jsx',
      "throw new Error('substring filters must not run this');\n"
    );
    put(
      project,
      'tests/unit/dev-failed.test.js',
      "import { it, expect } from 'vitest';\nit('fails visibly', () => { expect(1).toBe(2); });\n"
    );
    const { report, report_path } = reportOf(
      cli(
        [
          '--node',
          process.execPath,
          '--test',
          'tests/unit/dev-selected.test.js',
          '--test',
          'tests/unit/dev-selected.test.js',
          '--test',
          'tests/unit/dev-failed.test.js',
          '--output',
          join(project, 'outputs/failure'),
        ],
        project
      )
    );
    expect(report.verdict).toBe('fail');
    expect(report.summary).toEqual({ passed: 5, failed: 2, not_run: 3 });
    expect(report.selected_tests).toHaveLength(2);
    expect(report.checks.find((row) => row.id === 'lint')).toMatchObject({
      status: 'fail',
      reason: 'check_failed',
    });
    expect(report.checks.find((row) => row.id === 'generated').status).toBe('pass');
    expect(report.checks.find((row) => row.id === 'tests')).toMatchObject({
      status: 'fail',
      reason: 'check_failed',
    });
    const observed = read(join(project, 'outputs/observed-runtime.json'));
    expect(observed.version).toBe(process.version);
    expect(realpathSync(observed.executable)).toBe(realpathSync(process.execPath));
    expect(observed.nested).toEqual({ version: observed.version, executable: observed.executable });
    const testProcess = report.checks.find((row) => row.id === 'tests').process;
    const stdout = readFileSync(join(dirname(report_path), testProcess.stdout_file), 'utf8');
    expect(stdout).not.toContain('substring filters must not run this');
    expect(readFileSync(join(dirname(report_path), testProcess.stderr_file), 'utf8')).not.toContain(
      'substring filters must not run this'
    );
    for (const row of report.checks.filter((row) => row.process)) {
      expect(row.process.command).toBe(resolve(process.execPath));
      for (const stream of ['stdout', 'stderr'])
        expect(hash(join(dirname(report_path), row.process[`${stream}_file`]))).toBe(
          row.process[`${stream}_sha256`]
        );
    }
  }, 180000);

  it('runs only the exact selected file, not a substring-matching JSX sibling', () => {
    const project = clone();
    put(
      project,
      'tests/unit/dev-exact.test.js',
      "import { it, expect } from 'vitest';\nit('runs', () => { expect(1).toBe(1); });\n"
    );
    put(project, 'tests/unit/dev-exact.test.jsx', "throw new Error('must not run sibling');\n");
    const result = spawnSync(
      process.execPath,
      [
        '--import',
        pathToFileURL(join(project, 'scripts/lib/development-runtime.mjs')).href,
        join(project, 'scripts/lib/development-tests.mjs'),
        'tests/unit/dev-exact.test.js',
      ],
      { cwd: project, encoding: 'utf8', windowsHide: true, timeout: 30000 }
    );
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(result.stdout).toMatch(/1 passed/);
  }, 30000);
});
