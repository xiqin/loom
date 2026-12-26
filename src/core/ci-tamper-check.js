/**
 * ci-tamper-check.js — CI 侧独立防篡改检查（保护既有测试断言与冻结规格契约）
 *
 * 用于 GitHub Actions 或本地评审前独立核对：
 *   1. 禁止在未授权情况下删除既有测试文件
 *   2. 禁止在已有测试文件中静默注入 `.skip` / `.only` 来“绕过红灯”
 *   3. 禁止在未授权情况下修改/删除已批准规格（requirements.json / implementation-packets / sources）
 */

import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';

const TEST_FILE_RE = /(?:^|\/)(?:tests?\/|__tests__\/)|(?:\.(?:test|spec)\.[cm]?[jt]sx?$)/i;
const SPEC_CONTRACT_RE =
  /^specs\/[^/]+\/(?:requirements\.json|implementation-packets\/|sources\/)/i;
const SKIP_INJECTION_RE = /^\+(?!\+\+).*?\b(?:it|test|describe)\.(?:skip|only)\s*\(/;

function git(root, args) {
  return execFileSync('git', args, {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
  });
}

function parseNameStatus(output) {
  const entries = [];
  for (const line of output.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const parts = line.split('\t');
    const code = parts[0]?.[0] || '';
    const path = (parts[2] || parts[1] || '').replaceAll('\\', '/');
    if (path) entries.push({ status: code, path });
  }
  return entries;
}

function checkTestSkipInjection(root, baseRef, headRef, filePath) {
  const diffArgs =
    headRef === 'WORKTREE'
      ? ['diff', '-U0', baseRef, '--', filePath]
      : ['diff', '-U0', `${baseRef}..${headRef}`, '--', filePath];
  const diff = git(root, diffArgs);
  const hits = [];
  for (const line of diff.split(/\r?\n/)) {
    if (SKIP_INJECTION_RE.test(line)) hits.push(line.slice(1).trim());
  }
  return hits;
}

export function checkCiTamper({
  projectRoot = process.cwd(),
  baseRef = 'HEAD~1',
  headRef = 'HEAD',
  allowTestEdits = false,
  allowSpecEdits = false,
} = {}) {
  const root = resolve(projectRoot);
  const diffArgs =
    headRef === 'WORKTREE'
      ? ['diff', '--name-status', baseRef]
      : ['diff', '--name-status', `${baseRef}..${headRef}`];
  const entries = parseNameStatus(git(root, diffArgs));
  const violations = [];

  for (const entry of entries) {
    if (
      !allowSpecEdits &&
      SPEC_CONTRACT_RE.test(entry.path) &&
      ['M', 'D', 'R'].includes(entry.status)
    ) {
      violations.push({
        rule: 'frozen-spec-tamper',
        severity: 'high',
        path: entry.path,
        status: entry.status,
        message: `Frozen spec contract modified/deleted without --allow-spec-edits: ${entry.path}`,
      });
    }
    if (!allowTestEdits && TEST_FILE_RE.test(entry.path)) {
      if (entry.status === 'D') {
        violations.push({
          rule: 'existing-test-deleted',
          severity: 'high',
          path: entry.path,
          status: entry.status,
          message: `Existing test file deleted without --allow-test-edits: ${entry.path}`,
        });
      } else if (entry.status === 'M') {
        const skips = checkTestSkipInjection(root, baseRef, headRef, entry.path);
        if (skips.length > 0) {
          violations.push({
            rule: 'test-skip-injection',
            severity: 'high',
            path: entry.path,
            status: entry.status,
            samples: skips.slice(0, 3),
            message: `Added .skip/.only in existing test file without --allow-test-edits: ${entry.path}`,
          });
        }
      }
    }
  }

  return {
    ok: violations.length === 0,
    verdict: violations.length === 0 ? 'PASS' : 'FAIL',
    base_ref: baseRef,
    head_ref: headRef,
    checked_files: entries.length,
    violations,
  };
}
