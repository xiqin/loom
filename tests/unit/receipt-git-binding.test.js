import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildReceipt } from '../../src/core/receipts.js';
import { git, verificationProject } from '../helpers/verification-project.js';

const roots = [];
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe('receipt Git binding for large changes', () => {
  it.each([false, true])('retains the full diff digest when staged=%s', (staged) => {
    const project = verificationProject();
    roots.push(project.root);
    writeFileSync(join(project.root, 'source.js'), `export const value = "${'x'.repeat(2 * 1024 * 1024)}";\n`);
    if (staged) git(project.root, 'add', 'source.js');

    const diff = execFileSync('git', ['diff', 'HEAD'], {
      cwd: project.root,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      windowsHide: true
    }).trim();
    expect(Buffer.byteLength(diff)).toBeGreaterThan(1024 * 1024);
    const expected = createHash('sha256').update(diff).digest('hex');
    const statusBefore = git(project.root, 'status', '--porcelain');

    const built = buildReceipt({
      kind: 'approval',
      stage: 'planning',
      verdict: 'pass',
      specDir: project.specDir,
      projectRoot: project.root
    });

    expect(built.ok).toBe(true);
    expect(built.receipt.diff_sha256).toBe(expected);
    expect(built.receipt.git_commit).toBe(git(project.root, 'rev-parse', 'HEAD'));
    expect(built.receipt.git_tree).toBe(git(project.root, 'log', '-1', '--format=%T'));
    expect(git(project.root, 'status', '--porcelain')).toBe(statusBefore);
  });
});
