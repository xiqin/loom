import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export function git(root, ...args) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

export function verificationProject() {
  const root = mkdtempSync(join(tmpdir(), 'loom-runner-'));
  const specDir = join(root, 'specs', 'feature');
  mkdirSync(join(specDir, 'tasks'), { recursive: true });
  writeFileSync(join(root, '.gitignore'), 'specs/\nignored/\n');
  writeFileSync(join(root, 'source.js'), 'export const value = 1;\n');
  writeFileSync(join(specDir, 'spec.md'), '# REQ-001 Verification\n');
  writeFileSync(join(specDir, 'plan.md'), '# Plan\n');
  writeFileSync(join(specDir, 'requirements.json'), '{"requirements":[]}\n');
  writeFileSync(join(specDir, 'tasks', 'T1.md'), '# Task 1\n');
  git(root, 'init', '--quiet');
  git(root, 'config', 'user.email', 'tests@example.invalid');
  git(root, 'config', 'user.name', 'Verification Tests');
  git(root, 'config', 'core.autocrlf', 'false');
  git(root, 'add', '.');
  git(root, 'commit', '--quiet', '-m', 'fixture');
  return { root, specDir };
}
