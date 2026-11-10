import { afterEach, describe, expect, it } from 'vitest';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

const cli = resolve('bin/loom.js');
const roots = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture(files = {}) {
  const root = mkdtempSync(join(tmpdir(), 'loom-tasks-cli-'));
  roots.push(root);
  const directory = join(root, 'specs/change/tasks');
  mkdirSync(directory, { recursive: true });
  for (const [name, content] of Object.entries(files))
    writeFileSync(join(directory, name), content);
  return root;
}

function run(root, ...args) {
  return spawnSync(process.execPath, [cli, 'tasks', '--spec-dir', 'specs/change', ...args], {
    cwd: root,
    encoding: 'utf8',
    timeout: 30000,
    windowsHide: true,
  });
}

function taskTree(root) {
  const directory = join(root, 'specs/change/tasks');
  return Object.fromEntries(
    readdirSync(directory).map((name) => [name, readFileSync(join(directory, name))])
  );
}

describe('real task scheduler CLI', () => {
  it('honors block dependencies in BOM/CRLF files without changing input bytes', () => {
    const root = fixture({
      'T1.md':
        '\uFEFF---\r\nowns:\r\n  - "src/a,b.js"\r\ndepends_on:\r\n  - T2.md\r\n---\r\n# First\r\n\r\nBuild first.\r\n',
      'T2.md': '---\nowns: [src/b.js]\n---\n# Second\n\nBuild second.\n',
    });
    const before = taskTree(root);
    const result = run(root);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toMatch(/Batch 1[\s\S]*T2:[\s\S]*Batch 2[\s\S]*T1:/);
    expect(result.stdout).toContain('src/a,b.js');
    expect(result.stdout).not.toContain('no "owns" declaration');
    expect(taskTree(root)).toEqual(before);
    expect(existsSync(join(root, '.loom'))).toBe(false);
  });

  it.each([false, true])(
    'rejects a directory glob write/read conflict in validate=%s mode',
    (validate) => {
      const root = fixture({
        'T1.md': '---\nowns:\n  - src/shared/**\n---\n',
        'T2.md': '---\nowns: [src/b.js]\nreads:\n  - src/shared/a.js\n---\n',
      });
      const before = taskTree(root);
      const result = run(root, ...(validate ? ['--validate'] : []));
      expect(result.status, result.stderr).toBe(validate ? 1 : 0);
      expect(result.stdout + result.stderr).toContain('write "src/shared/**"');
      if (!validate) expect(result.stdout).toContain('Serial (file conflict)');
      expect(taskTree(root)).toEqual(before);
    }
  );

  it('validates disjoint writes with shared reads', () => {
    const root = fixture({
      'T1.md': '---\nowns: [src/shared/**]\nreads: [src/types/**]\n---\n',
      'T2.md': '---\nowns: [src/shared-other/a.js]\nreads: [src/types/a.js]\n---\n',
    });
    const result = run(root, '--validate');
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('No file conflicts detected across 2 tasks');
  });

  it.each([
    ['broken YAML', '---\nowns: [src/a.js\n---\n', 'Invalid YAML'],
    ['duplicate keys', '---\nowns: []\nowns: []\n---\n', 'Invalid YAML'],
    ['unclosed header', '---\nowns: []\n', 'Unclosed YAML'],
    ['scalar document', '---\ntext\n---\n', 'YAML mapping'],
    ['array document', '---\n[src/a.js]\n---\n', 'YAML mapping'],
    ['null document', '---\nnull\n---\n', 'YAML mapping'],
    ['scalar owns', '---\nowns: src/a.js\n---\n', '"owns"'],
    ['null reads', '---\nreads: null\n---\n', '"reads"'],
    ['numeric dependency', '---\ndepends_on: [2]\n---\n', '"depends_on"'],
    ['numeric complexity', '---\ncomplexity: 3\n---\n', '"complexity"'],
  ])('fails safely for %s in both CLI modes', (_name, content, diagnostic) => {
    const root = fixture({
      'T1.md': '---\nowns: [src/good.js]\n---\n',
      'T2.md': content,
    });
    const before = taskTree(root);
    for (const args of [[], ['--validate']]) {
      const result = run(root, ...args);
      expect(result.status, result.stderr).toBe(1);
      expect(result.stderr).toContain('Invalid task metadata in T2.md');
      expect(result.stderr).toContain(diagnostic);
      expect(result.stderr).not.toMatch(/\n\s+at /);
      expect(result.stdout).not.toContain('Task Schedule');
      expect(result.stdout).not.toContain('No file conflicts');
      expect(taskTree(root)).toEqual(before);
    }
  });

  it('keeps legacy tasks schedulable with a warning but fails ownership validation', () => {
    const root = fixture({ 'T1.md': '# Legacy\n\nDo existing work.\n' });
    const before = taskTree(root);
    const schedule = run(root);
    expect(schedule.status, schedule.stderr).toBe(0);
    expect(schedule.stdout).toContain('T1: Do existing work.');
    expect(schedule.stdout).toContain('no "owns" declaration');
    const validation = run(root, '--validate');
    expect(validation.status).toBe(1);
    expect(validation.stderr).toContain('no owns declaration: T1');
    expect(taskTree(root)).toEqual(before);
  });

  it('reports empty task directories without inventing work', () => {
    const root = fixture();
    const result = run(root);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('No task files found');
  });

  it('normalizes mixed-case filenames and aliases in both modes without changing task bytes', () => {
    const root = fixture({
      't001.MD': '\uFEFF---\r\nowns: [src/start.js]\r\n---\r\n',
      'T002.md': '---\nowns: [src/end.js]\ndepends_on: [" t0001.MD "]\n---\n',
    });
    const before = taskTree(root);
    const schedule = run(root);
    expect(schedule.status, schedule.stderr).toBe(0);
    expect(schedule.stdout).toMatch(/Batch 1[\s\S]*T1:[\s\S]*Batch 2[\s\S]*T2:/);
    const validation = run(root, '--validate');
    expect(validation.status, validation.stderr).toBe(0);
    expect(validation.stdout).toContain('Dependency graph valid');
    expect(taskTree(root)).toEqual(before);
    expect(existsSync(join(root, '.loom'))).toBe(false);
  });

  it.each([
    [
      'missing dependency',
      {
        'T1.md': '---\nowns: [src/a.js]\ndepends_on: [t009.MD]\n---\n',
        'T2.md': '---\nowns: [src/independent.js]\n---\n',
      },
      'Missing dependency T9',
      ['T1.md'],
    ],
    [
      'self dependency alias',
      {
        'T01.md': '---\nowns: [src/a.js]\ndepends_on: [t0001.MD]\n---\n',
      },
      'Self dependency',
      ['T01.md', 'T1 -> T1'],
    ],
    [
      'invalid dependency reference',
      {
        'T1.md': '---\nowns: [src/a.js]\ndepends_on: [../T2.md]\n---\n',
        'T2.md': '---\nowns: [src/b.js]\n---\n',
      },
      'Invalid dependency',
      ['T1.md', '../T2.md'],
    ],
    [
      'duplicate task number',
      {
        'T1.md': '---\nowns: [src/a.js]\n---\n',
        'T01.md': '---\nowns: [src/b.js]\n---\n',
      },
      'Duplicate task ID T1',
      ['T1.md', 'T01.md'],
    ],
  ])('rejects %s before scheduling or validating success', (_name, files, diagnostic, details) => {
    const root = fixture(files);
    const before = taskTree(root);
    for (const args of [[], ['--validate']]) {
      const result = run(root, ...args);
      expect(result.status, result.stderr).toBe(1);
      expect(result.stderr).toContain(diagnostic);
      for (const detail of details) expect(result.stderr).toContain(detail);
      expect(result.stderr).not.toContain('Circular dependency');
      expect(result.stderr).not.toMatch(/\n\s+at /);
      expect(result.stdout).toBe('');
      expect(taskTree(root)).toEqual(before);
      expect(existsSync(join(root, '.loom'))).toBe(false);
    }
  });

  it('reports only the actual closed cycle before printing any schedule in both modes', () => {
    const root = fixture({
      'T0.md': '---\nowns: [src/base.js]\n---\n',
      'T9.md': '---\nowns: [src/blocked.js]\ndepends_on: [T1]\n---\n',
      'T1.md': '---\nowns: [src/a.js]\ndepends_on: [T0, T2]\n---\n',
      'T2.md': '---\nowns: [src/b.js]\ndepends_on: [T3]\n---\n',
      'T3.md': '---\nowns: [src/c.js]\ndepends_on: [T1]\n---\n',
    });
    const before = taskTree(root);
    for (const args of [[], ['--validate']]) {
      const result = run(root, ...args);
      expect(result.status, result.stderr).toBe(1);
      expect(result.stderr).toContain('Circular dependency detected: T1 -> T2 -> T3 -> T1');
      expect(result.stderr).not.toMatch(/\n\s+at /);
      expect(result.stdout).toBe('');
      expect(taskTree(root)).toEqual(before);
      expect(existsSync(join(root, '.loom'))).toBe(false);
    }
  });

  it('retains ownership validation even when shared writes have a dependency order', () => {
    const root = fixture({
      'T1.md': '---\nowns: [src/shared.js]\n---\n',
      'T2.md': '---\nowns: [src/shared.js]\ndepends_on: [T1]\n---\n',
    });
    const schedule = run(root);
    expect(schedule.status, schedule.stderr).toBe(0);
    expect(schedule.stdout).toMatch(/Batch 1[\s\S]*T1:[\s\S]*Batch 2[\s\S]*T2:/);
    const validation = run(root, '--validate');
    expect(validation.status).toBe(1);
    expect(validation.stderr).toContain('1 file ownership conflict(s)');
    expect(validation.stdout).not.toContain('Dependency graph valid');
  });

  it('explains dependency validation in the actual CLI help', () => {
    const root = fixture();
    const result = run(root, '--help');
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('Validate dependencies and file ownership');
    expect(result.stdout).not.toContain('Conflict-check only');
  });
});
