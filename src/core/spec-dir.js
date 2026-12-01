import { isAbsolute, relative, resolve, sep } from 'node:path';
import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';

const ALLOWED_PIPELINE_ROOTS = new Set(['specs', 'qa']);

export function resolvePipelineDir(projectRoot, specDir) {
  if (!specDir) throw new Error('spec_dir is required');

  const root = resolve(projectRoot);
  const abs = resolve(root, specDir);
  const rel = relative(root, abs);

  if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(`spec_dir escapes project root or points at project root: ${specDir}`);
  }

  const parts = rel.split(sep).filter(Boolean);
  if (parts.length < 2 || !ALLOWED_PIPELINE_ROOTS.has(parts[0])) {
    throw new Error(`spec_dir must be specs/<name> or qa/<name>, got: ${specDir}`);
  }

  return abs;
}

export function resolveRepositoryWorktree(projectRoot, declared) {
  if (typeof declared !== 'string' || !declared.trim()) {
    throw new Error('git-worktree 交接未提供有效的工作树路径。');
  }
  const gitPath = (cwd, flag) =>
    realpathSync(
      execFileSync('git', ['rev-parse', '--path-format=absolute', flag], {
        cwd,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      }).replace(/\r?\n$/, '')
    );
  let worktreeRoot;
  let sameRepository;
  try {
    worktreeRoot = realpathSync(resolve(projectRoot, declared));
    sameRepository =
      !relative(worktreeRoot, gitPath(worktreeRoot, '--show-toplevel')) &&
      !relative(gitPath(projectRoot, '--git-common-dir'), gitPath(worktreeRoot, '--git-common-dir'));
  } catch {
    throw new Error(`无法核对 git-worktree 交接中的工作树：${declared}`);
  }
  if (!sameRepository) {
    throw new Error(`git-worktree 交接路径不是当前仓库的工作树根目录：${declared}`);
  }
  return worktreeRoot;
}

export function resolveHandoffWorktree(projectRoot, handoff) {
  if (handoff?.status !== 'done' || !Object.hasOwn(handoff, 'worktree')) return null;
  return resolveRepositoryWorktree(projectRoot, handoff.worktree);
}
