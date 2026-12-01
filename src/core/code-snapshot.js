// @ts-check
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
} from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { isSpecRuntimeOutput } from './spec-runtime.js';
import { listRequirementSourceFiles } from './requirement-intent.js';
import { readQualityInputs } from './quality-profile.js';

/**
 * @typedef {{algorithm: 'git-worktree-sha256-v1', sha256: string,
 * git_commit: string, file_count: number, input_count: number}} CodeSnapshot
 * @typedef {{path: string, kind: 'file', executable: boolean, sha256: string} |
 * {path: string, kind: 'symlink', sha256: string} |
 * {path: string, kind: 'deleted'}} SnapshotEntry
 */

const ALGORITHM = 'git-worktree-sha256-v1';
/** @param {string | Buffer} value */
const sha256 = (value) => createHash('sha256').update(value).digest('hex');
/** @param {string} value */
const slash = (value) => value.split(sep).join('/');

/** @param {string} root @param {string[]} args */
function git(root, args) {
  return execFileSync('git', args, {
    cwd: root,
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
  });
}

/** Resolve existing ancestors before allowing output creation.
 * @param {string} projectRoot @param {string} specDir @returns {string}
 */
export function resolveVerificationDirectory(projectRoot, specDir) {
  if (!specDir) throw new Error('specDir is required');
  const requested = resolve(projectRoot, specDir);
  let ancestor = requested;
  const missing = [];
  while (!existsSync(ancestor)) {
    const parent = dirname(ancestor);
    if (parent === ancestor) throw new Error('Cannot resolve verification directory');
    missing.unshift(basename(ancestor));
    ancestor = parent;
  }
  // Resolve existing ancestors before mkdir, including a specs/ junction.
  const path = resolve(realpathSync(ancestor), ...missing);
  if (!['specs', 'qa'].includes(basename(dirname(path)))) {
    throw new Error(
      'Verification artifacts must be in specs/<name> or qa/<name>, not a source directory'
    );
  }
  return path;
}

/** @param {string} root @param {string} path @returns {SnapshotEntry} */
function fileEntry(root, path) {
  const fullPath = join(root, path);
  try {
    const stat = lstatSync(fullPath);
    if (stat.isSymbolicLink())
      return { path, kind: 'symlink', sha256: sha256(readlinkSync(fullPath)) };
    if (!stat.isFile())
      throw new Error(`Snapshot does not support directories or submodules: ${path}`);
    return {
      path,
      kind: 'file',
      executable: Boolean(stat.mode & 0o111),
      sha256: sha256(readFileSync(fullPath)),
    };
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT')
      return { path, kind: 'deleted' };
    throw error;
  }
}

/** Bind v1 serialization to worktree bytes and explicitly selected approved inputs.
 * @param {string} projectRoot
 * @param {{specDir?: string}} [options]
 * @returns {CodeSnapshot}
 */
export function captureCodeSnapshot(projectRoot, { specDir } = {}) {
  const root = realpathSync(resolve(projectRoot));
  const top = realpathSync(git(root, ['rev-parse', '--show-toplevel']).toString('utf8').trim());
  if (relative(root, top) !== '') throw new Error('projectRoot must be the Git worktree root');
  const commit = git(root, ['rev-parse', 'HEAD']).toString('utf8').trim();
  const spec = specDir ? resolveVerificationDirectory(root, specDir) : null;
  const specRelative = spec ? slash(relative(root, spec)) : null;
  const paths = [
    ...new Set(
      git(root, ['ls-files', '--cached', '--others', '--exclude-standard', '-z'])
        .toString('utf8')
        .split('\0')
        // The engine appends to the compliance history as stages advance.
        .filter(
          (path) =>
            path &&
            path !== '.loom/compliance/history.json' &&
            !isSpecRuntimeOutput(path, specRelative, { reviewReports: true })
        )
    ),
  ].sort();
  const files = paths.map((path) => fileEntry(root, path));

  // Approved inputs remain bound even when the repository ignores specs/.
  /** @type {SnapshotEntry[]} */
  const inputs = [];
  if (spec) {
    for (const path of ['spec.md', 'requirements.json', 'plan.md']) {
      inputs.push(fileEntry(spec, path));
    }
    for (const path of listRequirementSourceFiles(spec)) inputs.push(fileEntry(spec, path));
    if (existsSync(join(spec, 'quality-inputs.json'))) {
      const quality = readQualityInputs(root, spec);
      inputs.push(fileEntry(spec, 'quality-inputs.json'));
      for (const path of Object.keys(quality.inputs.files))
        inputs.push({ ...fileEntry(root, path), path: `project:${path}` });
    }
    const tasksDir = join(spec, 'tasks');
    if (existsSync(tasksDir)) {
      const stat = lstatSync(tasksDir);
      if (!stat.isDirectory() || stat.isSymbolicLink())
        throw new Error('Snapshot tasks/ must be a real directory');
      for (const path of readdirSync(tasksDir).sort()) {
        inputs.push(fileEntry(spec, `tasks/${path}`));
      }
    }
  }
  return {
    algorithm: ALGORITHM,
    sha256: sha256(
      JSON.stringify({ algorithm: ALGORITHM, commit, spec: specRelative, files, inputs })
    ),
    git_commit: commit,
    file_count: files.length,
    input_count: inputs.length,
  };
}
