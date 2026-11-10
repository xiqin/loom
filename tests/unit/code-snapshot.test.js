import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { captureCodeSnapshot, resolveVerificationDirectory } from '../../src/core/code-snapshot.js';
import { git, verificationProject } from '../helpers/verification-project.js';

const roots = [];
function project() {
  const value = verificationProject();
  roots.push(value.root);
  return value;
}
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe('worktree code snapshots', () => {
  it('is deterministic for unchanged bytes and HEAD', () => {
    const { root, specDir } = project();
    expect(captureCodeSnapshot(root, { specDir })).toEqual(captureCodeSnapshot(root, { specDir }));
  });

  it('retains exact v1 public result fields', () => {
    const { root, specDir } = project();
    expect(captureCodeSnapshot(root, { specDir })).toEqual({
      algorithm: 'git-worktree-sha256-v1',
      sha256: expect.stringMatching(/^[a-f0-9]{64}$/),
      git_commit: git(root, 'rev-parse', 'HEAD'),
      file_count: 2,
      input_count: 4,
    });
  });

  it('binds filenames containing spaces without splitting the Git inventory', () => {
    const { root, specDir } = project();
    const before = captureCodeSnapshot(root, { specDir });
    writeFileSync(join(root, 'source with spaces.js'), 'export const value = 2;\n');
    const after = captureCodeSnapshot(root, { specDir });
    expect(after.sha256).not.toBe(before.sha256);
    expect(after.file_count).toBe(before.file_count + 1);
    expect(after).toEqual(captureCodeSnapshot(root, { specDir }));
  });

  it('rejects a missing artifact directory argument explicitly', () => {
    const { root } = project();
    expect(() => resolveVerificationDirectory(root, '')).toThrow('specDir is required');
  });

  it.each(['untracked', 'modified', 'deleted', 'binary', 'staged'])(
    'binds %s source content',
    (change) => {
      const { root, specDir } = project();
      const before = captureCodeSnapshot(root, { specDir }).sha256;
      if (change === 'untracked') writeFileSync(join(root, 'new.js'), 'new content\n');
      if (change === 'modified') writeFileSync(join(root, 'source.js'), 'changed\n');
      if (change === 'deleted') rmSync(join(root, 'source.js'));
      if (change === 'binary') writeFileSync(join(root, 'new.bin'), Buffer.from([0, 255, 13, 10]));
      if (change === 'staged') {
        writeFileSync(join(root, 'new.js'), 'new content\n');
        git(root, 'add', 'new.js');
      }
      expect(captureCodeSnapshot(root, { specDir }).sha256).not.toBe(before);
    }
  );

  it.each(['spec.md', 'plan.md', 'requirements.json', 'tasks/T1.md'])(
    'binds ignored approved input %s',
    (path) => {
      const { root, specDir } = project();
      const before = captureCodeSnapshot(root, { specDir }).sha256;
      writeFileSync(join(specDir, path), 'changed input\n');
      expect(captureCodeSnapshot(root, { specDir }).sha256).not.toBe(before);
    }
  );

  it('excludes verification outputs even when specs are not ignored', () => {
    const { root, specDir } = project();
    writeFileSync(join(root, '.gitignore'), 'ignored/\n');
    const before = captureCodeSnapshot(root, { specDir }).sha256;
    mkdirSync(join(specDir, 'evidence'));
    mkdirSync(join(specDir, 'receipts'));
    writeFileSync(join(specDir, 'evidence', 'run.log'), 'output\n');
    writeFileSync(join(specDir, 'receipts', 'test.json'), '{}\n');
    writeFileSync(join(specDir, 'test-report.md'), 'verdict: PASS\n');
    writeFileSync(join(specDir, 'verify-report.md'), 'verdict: PASS\n');
    writeFileSync(join(specDir, '.loom-run.lock'), 'runtime lock\n');
    writeFileSync(join(specDir, 'pipeline.state.json'), '{"current_stage":"verification"}\n');
    writeFileSync(join(specDir, 'progress.md'), '# Runtime progress\n');
    expect(captureCodeSnapshot(root, { specDir }).sha256).toBe(before);
  });

  it('does not claim to bind ignored project files', () => {
    const { root, specDir } = project();
    const before = captureCodeSnapshot(root, { specDir }).sha256;
    mkdirSync(join(root, 'ignored'));
    writeFileSync(join(root, 'ignored', 'cache'), 'ignored data\n');
    expect(captureCodeSnapshot(root, { specDir }).sha256).toBe(before);
  });

  it('rejects a subdirectory instead of silently hashing a different Git root', () => {
    const { root } = project();
    expect(() => captureCodeSnapshot(join(root, 'specs'))).toThrow(/worktree root/);
  });

  it('supports a linked Git worktree', () => {
    const { root } = project();
    const worktree = join(root, 'ignored', 'linked');
    git(root, 'worktree', 'add', '--quiet', '--detach', worktree);
    expect(captureCodeSnapshot(worktree).git_commit).toBe(git(root, 'rev-parse', 'HEAD'));
  });

  it('rejects submodule directories rather than omitting their content', () => {
    const { root } = project();
    const commit = git(root, 'rev-parse', 'HEAD');
    git(root, 'update-index', '--add', '--cacheinfo', `160000,${commit},vendor`);
    mkdirSync(join(root, 'vendor'));
    expect(() => captureCodeSnapshot(root)).toThrow(/submodules/);
  });

  it('rejects an artifact path in a source directory', () => {
    const { root } = project();
    expect(() => resolveVerificationDirectory(root, 'src/feature')).toThrow(/specs/);
  });

  it('rejects a tasks directory junction outside the spec', () => {
    const { root, specDir } = project();
    rmSync(join(specDir, 'tasks'), { recursive: true });
    const outside = join(root, 'ignored');
    mkdirSync(outside);
    symlinkSync(outside, join(specDir, 'tasks'), process.platform === 'win32' ? 'junction' : 'dir');
    expect(() => captureCodeSnapshot(root, { specDir })).toThrow(/real directory/);
  });

  it('resolves junction ancestors before accepting an as-yet missing spec', () => {
    const { root } = project();
    const source = join(root, 'src');
    mkdirSync(source);
    symlinkSync(source, join(root, 'qa'), process.platform === 'win32' ? 'junction' : 'dir');
    expect(() => resolveVerificationDirectory(root, 'qa/new-feature')).toThrow(/specs/);
  });

  it('requires an initial commit before claiming a version-bound snapshot', () => {
    const { root } = project();
    const empty = join(root, 'ignored', 'empty');
    mkdirSync(empty, { recursive: true });
    git(empty, 'init', '--quiet');
    expect(() => captureCodeSnapshot(empty)).toThrow();
  });

  it('does not accept a non-Git directory', () => {
    const { root } = project();
    expect(() => captureCodeSnapshot(join(root, '.git'))).toThrow();
  });
});
