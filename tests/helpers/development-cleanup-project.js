import { execFileSync } from 'node:child_process';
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
import { basename, dirname, join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

export const repositoryRoot = fileURLToPath(new URL('../../', import.meta.url));
export const treeFixture = join(repositoryRoot, 'tests/fixtures/development-process-tree.mjs');
const parent = realpathSync(tmpdir());
const workspaces = [];

export function workspace() {
  const path = mkdtempSync(join(parent, 'loom-dev-cleanup-'));
  workspaces.push(path);
  return path;
}
export function put(root, file, text) {
  const path = join(root, file);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}
export const readJSON = (path) => JSON.parse(readFileSync(path, 'utf8'));
export async function until(condition, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() >= deadline) throw new Error('Timed out waiting for real process condition');
    await wait(10);
  }
}
export function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
export async function treeReady(directory, timeoutMs) {
  await until(
    () => existsSync(join(directory, 'tree.json')) && existsSync(join(directory, 'leaf.json')),
    timeoutMs
  );
  return readJSON(join(directory, 'tree.json'));
}
export async function treeStopped(tree, includeOwner = false) {
  const pids = [tree.pid, tree.leaf_pid, ...(includeOwner ? [tree.owner_pid] : [])];
  await until(() => pids.every((pid) => !alive(pid)));
}
export function cleanupWorkspaces() {
  for (const path of workspaces.splice(0)) {
    const absolute = realpathSync(path);
    if (dirname(absolute) !== parent || !basename(absolute).startsWith('loom-dev-cleanup-'))
      throw new Error('Refusing cleanup outside the allocated temporary workspace');
    rmSync(absolute, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}
export function cloneRepository(project = join(workspace(), 'clone with spaces')) {
  mkdirSync(project);
  const files = execFileSync(
    'git',
    ['ls-files', '--cached', '--others', '--exclude-standard', '-z'],
    {
      cwd: repositoryRoot,
      encoding: 'utf8',
      maxBuffer: 8 * 1024 * 1024,
    }
  )
    .split('\0')
    .filter(Boolean);
  for (const file of new Set(files)) {
    const source = join(repositoryRoot, file);
    if (!existsSync(source) || !lstatSync(source).isFile()) continue;
    mkdirSync(dirname(join(project, file)), { recursive: true });
    copyFileSync(source, join(project, file));
  }
  symlinkSync(
    realpathSync(join(repositoryRoot, 'node_modules')),
    join(project, 'node_modules'),
    process.platform === 'win32' ? 'junction' : 'dir'
  );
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
  mkdirSync(join(project, 'outputs'));
  return project;
}

export function useDevelopmentFixtureLint(project) {
  // The isolated report fixtures run real ESLint with their own policy.
  put(
    project,
    'eslint.config.js',
    "export default [{ files: ['**/*.{js,mjs,cjs}'], rules: { 'no-debugger': 'error' } }];\n"
  );
}

export function waitingLintConfiguration(project, lifetimeMs = 30000) {
  const tree = join(project, 'outputs/tree');
  mkdirSync(tree);
  put(
    project,
    'eslint.config.js',
    [
      "import { spawn } from 'node:child_process';",
      "import { existsSync } from 'node:fs';",
      "import { setTimeout as wait } from 'node:timers/promises';",
      `const tree = spawn(process.execPath, ['tests/fixtures/development-process-tree.mjs', 'tree', ${JSON.stringify(tree)}, ${JSON.stringify(String(lifetimeMs))}], { stdio: 'inherit', windowsHide: true });`,
      "const closed = new Promise((done) => tree.on('close', done));",
      `while (!existsSync(${JSON.stringify(join(tree, 'release'))})) await wait(10);`,
      'await closed;',
      'export default [{ rules: {} }];',
      '',
    ].join('\n')
  );
  return tree;
}
