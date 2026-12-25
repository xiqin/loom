import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { readTaskPolicies } from './task-policies.js';
import { isSpecRuntimeOutput } from './spec-runtime.js';

function git(root, args) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 });
}

function worktreeRoot(projectRoot) {
  const root = realpathSync(resolve(projectRoot));
  const top = realpathSync(git(root, ['rev-parse', '--show-toplevel']).trim());
  if (relative(root, top) !== '') throw new Error('Ownership projectRoot must be the Git worktree root');
  return root;
}

export function captureOwnershipBase(projectRoot) {
  const root = worktreeRoot(projectRoot);
  return git(root, ['rev-parse', '--verify', 'HEAD']).trim();
}

function listChangedSince(root, baseCommit, specRelative) {
  // NUL-delimited paths handle whitespace, quotes and binary/rename-only changes.
  const tracked = git(root, ['diff', '--no-ext-diff', '--no-renames', '--name-only', '-z', baseCommit, '--', '.']);
  const staged = git(root, ['diff', '--cached', '--no-ext-diff', '--no-renames', '--name-only', '-z', baseCommit, '--', '.']);
  const untracked = git(root, ['ls-files', '--others', '--exclude-standard', '-z']);
  return [...new Set((tracked + staged + untracked).split('\0').filter(Boolean))]
    .filter(path => !specRelative || !isSpecRuntimeOutput(path, specRelative))
    .sort();
}

function digestPath(root, relPath) {
  const abs = resolve(root, relPath);
  if (!existsSync(abs)) return { worktree: null, staged: stagedDigest(root, relPath) };
  const stat = lstatSync(abs);
  const worktree = stat.isFile()
    ? createHash('sha256').update(readFileSync(abs)).digest('hex')
    : stat.isSymbolicLink()
      ? `symlink:${realpathSync(abs)}`
      : 'non-file';
  return { worktree, staged: stagedDigest(root, relPath) };
}

function stagedDigest(root, relPath) {
  try {
    const out = git(root, ['ls-files', '-s', '--', relPath]).trim();
    if (!out) return null;
    return out.split(/\s+/)[1] || null;
  } catch {
    return null;
  }
}

export function captureTaskBaseline(projectRoot, { specDir } = {}) {
  const root = worktreeRoot(projectRoot);
  const head = git(root, ['rev-parse', '--verify', 'HEAD']).trim();
  const specRelative = specDir ? relative(root, realpathSync(specDir)).split(sep).join('/') : null;
  const dirtyPaths = listChangedSince(root, head, specRelative);
  const dirty_digests = Object.fromEntries(dirtyPaths.map(path => [path, digestPath(root, path)]));
  return { head, dirty_digests };
}

function ownershipRule(value) {
  if (typeof value !== 'string' || !value.trim()) throw new Error('owns must contain nonempty paths');
  const path = value.replaceAll('\\', '/');
  const directory = path.endsWith('/') || path.endsWith('/**');
  const normalized = path.replace(/\/\*\*$|\/$/, '');
  if (isAbsolute(path) || /^[A-Za-z]:/.test(path) || /[*?\0\r\n]/.test(normalized) ||
    normalized.split('/').some(part => !part || part === '.' || part === '..') ||
    normalized === '.git' || normalized.startsWith('.git/')) {
    throw new Error(`Unsafe or unsupported owns path: ${value}`);
  }
  return { path: normalized, directory };
}

function canonicalChangedPath(root, path) {
  let existing = resolve(root, path);
  const missing = [];
  for (;;) {
    try { lstatSync(existing); break; }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      missing.unshift(basename(existing));
      existing = dirname(existing);
    }
  }
  const canonical = relative(root, resolve(realpathSync(existing), ...missing)).split(sep).join('/');
  if (canonical === '..' || canonical.startsWith('../') || isAbsolute(canonical)) {
    throw new Error(`Changed path resolves outside the project: ${path}`);
  }
  return canonical;
}

export function validateOwnership({ projectRoot, specDir, baseCommit, taskId } = {}) {
  const errors = [];
  let changed = [];
  let outside = [];
  try {
    const root = worktreeRoot(projectRoot);
    if (typeof baseCommit !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(baseCommit)) {
      throw new Error('Ownership gate requires the initialization ownership_base_commit; explicit migration is needed for older state');
    }
    git(root, ['cat-file', '-e', `${baseCommit}^{commit}`]);
    const tasks = readTaskPolicies(specDir);
    const selectedTasks = taskId ? tasks.filter(task => task.id === taskId) : tasks;
    if (taskId && selectedTasks.length === 0) throw new Error(`Unknown task for ownership check: ${taskId}`);
    const rules = selectedTasks.flatMap(task => {
      if (!Array.isArray(task.owns) || !task.owns.length) throw new Error(`${task.id} must declare a nonempty owns array`);
      return task.owns.map(ownershipRule);
    });
    const specRelative = relative(root, realpathSync(specDir)).split(sep).join('/');
    changed = listChangedSince(root, baseCommit, specRelative);
    const owned = path => rules.some(rule => path === rule.path || (rule.directory && path.startsWith(`${rule.path}/`)));
    outside = changed.filter(path => !owned(path) || !owned(canonicalChangedPath(root, path)));
    for (const path of outside) {
      errors.push(taskId ? `Changed path is outside ${taskId} owns: ${path}` : `Changed path is outside task owns: ${path}`);
    }
  } catch (error) {
    errors.push(error.message);
  }
  return { ok: errors.length === 0, errors, changed, outside, base_commit: baseCommit, ...(taskId ? { task_id: taskId } : {}) };
}

export function validateTaskOwnership({ projectRoot, specDir, taskId, baseline } = {}) {
  const errors = [];
  let changed = [];
  let outside = [];
  try {
    if (!taskId) throw new Error('Task ownership check requires taskId');
    if (!baseline || typeof baseline.head !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(baseline.head)) {
      throw new Error('Task ownership check requires a valid task baseline');
    }
    const root = worktreeRoot(projectRoot);
    git(root, ['cat-file', '-e', `${baseline.head}^{commit}`]);
    const tasks = readTaskPolicies(specDir);
    const task = tasks.find(entry => entry.id === taskId);
    if (!task) throw new Error(`Unknown task for ownership check: ${taskId}`);
    if (!Array.isArray(task.owns) || !task.owns.length) throw new Error(`${task.id} must declare a nonempty owns array`);
    const rules = task.owns.map(ownershipRule);
    const specRelative = relative(root, realpathSync(specDir)).split(sep).join('/');
    const dirtyDigests = baseline.dirty_digests || {};
    const candidates = listChangedSince(root, baseline.head, specRelative);
    const committedSinceBase = new Set(
      git(root, ['diff', '--no-ext-diff', '--no-renames', '--name-only', '-z', `${baseline.head}..HEAD`, '--', '.'])
        .split('\0').filter(Boolean)
    );
    changed = candidates.filter(path => {
      if (committedSinceBase.has(path)) return true;
      if (!Object.hasOwn(dirtyDigests, path)) return true;
      const before = dirtyDigests[path];
      const after = digestPath(root, path);
      return before.worktree !== after.worktree || before.staged !== after.staged;
    });
    const owned = path => rules.some(rule => path === rule.path || (rule.directory && path.startsWith(`${rule.path}/`)));
    outside = changed.filter(path => !owned(path) || !owned(canonicalChangedPath(root, path)));
    for (const path of outside) errors.push(`Changed path is outside ${taskId} owns: ${path}`);
  } catch (error) {
    errors.push(error.message);
  }
  return { ok: errors.length === 0, errors, changed, outside, task_id: taskId, base_head: baseline?.head || null };
}
