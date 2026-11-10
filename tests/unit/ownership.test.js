import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { captureOwnershipBase, validateOwnership } from '../../src/core/ownership.js';
import { git } from '../helpers/verification-project.js';
import { cleanupPolicyProject, policyProject, writeTask } from '../helpers/policy-project.js';

const projects = [];
function project() {
  const p = policyProject();
  projects.push(p);
  p.base = captureOwnershipBase(p.root);
  return p;
}
function check(p, options = {}) {
  return validateOwnership({ projectRoot: p.root, specDir: p.specDir, baseCommit: p.base, ...options });
}
afterEach(() => projects.splice(0).forEach(cleanupPolicyProject));

describe('actual worktree ownership', () => {
  it('accepts an owned tracked source change', () => {
    const p = project();
    writeFileSync(join(p.root, 'source.js'), 'changed bytes\n');
    expect(check(p)).toMatchObject({ ok: true, changed: ['source.js'], outside: [] });
  });

  it('rejects an untracked source outside owns', () => {
    const p = project();
    writeFileSync(join(p.root, 'unowned.js'), 'new code\n');
    expect(check(p)).toMatchObject({ ok: false, outside: ['unowned.js'] });
  });

  it('does not confuse a sibling prefix with an owned directory', () => {
    const p = project();
    writeTask(p, ['src/']);
    mkdirSync(join(p.root, 'src-other'));
    writeFileSync(join(p.root, 'src-other', 'file.js'), 'new code\n');
    expect(check(p).outside).toEqual(['src-other/file.js']);
  });

  it.each(['src/', 'src/**', 'src\\'])('supports explicit directory ownership %s', own => {
    const p = project();
    writeTask(p, [own]);
    mkdirSync(join(p.root, 'src', 'nested'), { recursive: true });
    writeFileSync(join(p.root, 'src', 'nested', 'file.js'), 'new code\n');
    expect(check(p).ok).toBe(true);
  });

  it('checks both sides of a rename', () => {
    const p = project();
    renameSync(join(p.root, 'source.js'), join(p.root, 'unowned.js'));
    expect(check(p).outside).toEqual(['unowned.js']);
    expect(check(p).changed).toEqual(['source.js', 'unowned.js']);
  });

  it('checks staged-only changes even if working bytes were restored', () => {
    const p = project();
    writeTask(p, ['different.js']);
    writeFileSync(join(p.root, 'source.js'), 'staged bytes\n');
    git(p.root, 'add', 'source.js');
    writeFileSync(join(p.root, 'source.js'), 'export const value = 1;\n');
    expect(check(p).outside).toEqual(['source.js']);
  });

  it('continues checking commits after the initialization baseline', () => {
    const p = project();
    writeFileSync(join(p.root, 'unowned.js'), 'committed bytes\n');
    git(p.root, 'add', 'unowned.js');
    git(p.root, 'commit', '--quiet', '-m', 'later task change');
    expect(check(p).outside).toEqual(['unowned.js']);
  });

  it('rejects unowned tracked deletion', () => {
    const p = project();
    writeTask(p, ['different.js']);
    rmSync(join(p.root, 'source.js'));
    expect(check(p).outside).toEqual(['source.js']);
  });

  it('handles binary files and paths containing whitespace or quotes', () => {
    const p = project();
    const filename = process.platform === 'win32' ? 'space name.bin' : 'space "quoted".bin';
    writeTask(p, [filename]);
    writeFileSync(join(p.root, filename), Buffer.from([0, 255, 13, 10]));
    expect(check(p)).toMatchObject({ ok: true, changed: [filename] });
  });

  it('does not treat reads as permission to write', () => {
    const p = project();
    writeFileSync(join(p.specDir, 'tasks', 'T1.md'), '---\nowns: [different.js]\nreads: [source.js]\n---\n# Task\n');
    writeFileSync(join(p.root, 'source.js'), 'read-only file changed\n');
    expect(check(p).ok).toBe(false);
  });

  it.each([[], '../outside', ['../outside'], ['C:/outside'], ['.'], ['src/*.js'], ['.git/config']].map(owns => ({ owns })))(
    'rejects missing or unsafe ownership %j', ({ owns }) => {
      const p = project();
      writeTask(p, owns);
      expect(check(p).ok).toBe(false);
    }
  );

  it('does not grandfather a missing initialization baseline', () => {
    const p = project();
    expect(check(p, { baseCommit: undefined }).errors.join(' ')).toContain('initialization');
  });

  it('rejects a subdirectory presented as a worktree root', () => {
    const p = project();
    expect(check(p, { projectRoot: join(p.root, 'specs') }).errors.join(' ')).toContain('worktree root');
  });

  it('rejects an unavailable baseline commit', () => {
    const p = project();
    expect(check(p, { baseCommit: 'a'.repeat(40) }).ok).toBe(false);
  });

  it('does not consider ignored caches part of the Git scope', () => {
    const p = project();
    mkdirSync(join(p.root, 'ignored'));
    writeFileSync(join(p.root, 'ignored', 'cache'), 'cache data\n');
    expect(check(p).changed).toEqual([]);
  });

  it('does not allow an owned junction to escape the repository', () => {
    const p = project();
    writeTask(p, ['owned/']);
    writeFileSync(join(p.keyDir, 'external.js'), 'external source\n');
    symlinkSync(p.keyDir, join(p.root, 'owned'), process.platform === 'win32' ? 'junction' : 'dir');
    expect(check(p).errors.join(' ')).toContain('outside the project');
  });

  it('excludes current-spec runtime artifacts but not plan inputs', () => {
    const p = project();
    writeFileSync(join(p.root, '.gitignore'), 'ignored/\n');
    git(p.root, 'add', '.gitignore');
    git(p.root, 'commit', '--quiet', '-m', 'include specs');
    writeTask(p, ['specs/feature/tasks/', 'specs/feature/spec.md', 'specs/feature/plan.md', 'specs/feature/requirements.json']);
    p.base = captureOwnershipBase(p.root);
    writeFileSync(join(p.specDir, 'evidence', 'run.log'), 'actual output\n');
    expect(check(p).outside).toEqual([]);
    writeFileSync(join(p.specDir, 'new-plan.md'), 'not approved\n');
    expect(check(p).outside).toContain('specs/feature/new-plan.md');
  });
});
