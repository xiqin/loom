/** Deterministic diff shortcut checks and baseline-revert test-strength verification. */
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, extname, join, relative, resolve, sep } from 'node:path';
import { readTaskPolicies } from './task-policies.js';
import { isSpecRuntimeOutput } from './spec-runtime.js';

const SOURCE_EXTENSIONS = new Set([
  '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx',
  '.py', '.go', '.rs', '.java', '.cs', '.rb', '.php', '.vue', '.svelte',
]);

const TEST_PATH_RE = /(?:^|\/)(?:tests?|__tests__|spec)\/|\.(?:test|spec)\.[A-Za-z0-9]+$/i;
const PLACEHOLDER_MARKER_RE = /\b(?:TODO|FIXME|XXX|HACK|NotImplementedError)\b|not\s+implemented/i;
const DISABLED_TEST_RE = /\b(?:(?:it|test|describe)\.(?:skip|only)|(?:xit|xtest|xdescribe|fit|fdescribe))\s*\(|@(?:pytest\.mark\.skip|unittest\.skip)/;
const DEBUGGER_RE = /^\s*(?:debugger\s*;?|pdb\.set_trace\s*\(\s*\)|breakpoint\s*\(\s*\))\s*(?:\/\/.*|#.*)?$/;
const INLINE_EMPTY_CATCH_RE = /\bcatch\s*(?:\([^)]*\))?\s*\{\s*\}/;
const CATCH_OPEN_RE = /\bcatch\s*(?:\([^)]*\))?\s*\{\s*$/;
const COMMENTED_CODE_LINE_RE = /^\s*(?:\/\/|#)\s*(?:const |let |var |function |class |import |export |return |if\s*\(|for\s*\(|while\s*\(|switch\s*\(|try\s*\{|catch\s*\(|def |async |await |[\w$.]+\s*\([^)]*\)\s*;?|[{}];?\s*$)/;

const SETUP_ERROR_RE = /ERR_MODULE_NOT_FOUND|Cannot find (?:module|package)|ModuleNotFoundError|ENOENT:\s*no such file or directory|command not found|is not recognized as an internal or external command/i;

function git(root, args) {
  return execFileSync('git', args, {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
  });
}

function worktreeRoot(projectRoot) {
  const root = realpathSync(resolve(projectRoot));
  const top = realpathSync(git(root, ['rev-parse', '--show-toplevel']).trim());
  if (relative(root, top) !== '') throw new Error('Diff quality projectRoot must be the Git worktree root');
  return root;
}

function isSourceFile(relPath) {
  return SOURCE_EXTENSIONS.has(extname(relPath).toLowerCase());
}

function isTestFile(relPath) {
  return TEST_PATH_RE.test(relPath.replace(/\\/g, '/'));
}

function compileOwnsFilter(specDir, taskId) {
  if (!taskId) return () => true;
  const task = readTaskPolicies(specDir).find(entry => entry.id === taskId);
  if (!task) throw new Error(`Unknown task for diff quality check: ${taskId}`);
  const rules = (task.owns || []).map(value => {
    const path = String(value).replaceAll('\\', '/');
    const directory = path.endsWith('/') || path.endsWith('/**');
    return { path: path.replace(/\/\*\*$|\/$/, ''), directory };
  });
  return relPath => rules.some(rule => relPath === rule.path || (rule.directory && relPath.startsWith(`${rule.path}/`)));
}

function parseAddedLinesByFile(diffText) {
  const byFile = new Map();
  let currentFile = null;
  let currentLine = 0;

  for (const rawLine of diffText.split(/\r?\n/)) {
    if (rawLine.startsWith('diff --git ')) {
      const match = rawLine.match(/^diff --git a\/(.+?) b\/(.+)$/);
      currentFile = match ? match[2] : null;
      currentLine = 0;
      continue;
    }
    if (rawLine.startsWith('Binary files ')) {
      currentFile = null;
      continue;
    }
    if (rawLine.startsWith('@@ ')) {
      const hunk = rawLine.match(/\+(\d+)(?:,\d+)?\s+@@/);
      currentLine = hunk ? Number(hunk[1]) : 0;
      continue;
    }
    if (!currentFile || rawLine.startsWith('+++ ')) continue;
    if (rawLine.startsWith('+')) {
      if (!byFile.has(currentFile)) byFile.set(currentFile, []);
      byFile.get(currentFile).push({ line: currentLine, text: rawLine.slice(1) });
      currentLine += 1;
    }
  }
  return byFile;
}

function scanAddedLines(relPath, addedEntries, findings) {
  const testFile = isTestFile(relPath);
  let commentedCodeRun = [];
  const flushCommentedCode = () => {
    if (commentedCodeRun.length >= 5) {
      findings.push({
        rule: 'commented-out-code',
        file: relPath,
        line: commentedCodeRun[0].line,
        snippet: commentedCodeRun[0].text.trim().slice(0, 120),
        severity: 'blocker',
      });
    }
    commentedCodeRun = [];
  };

  for (let i = 0; i < addedEntries.length; i++) {
    const { line, text } = addedEntries[i];
    const trimmed = text.trim();

    if (PLACEHOLDER_MARKER_RE.test(text)) {
      findings.push({ rule: 'placeholder-marker', file: relPath, line, snippet: trimmed.slice(0, 120), severity: 'blocker' });
    }
    if (DEBUGGER_RE.test(text)) {
      findings.push({ rule: 'debugger-leftover', file: relPath, line, snippet: trimmed.slice(0, 120), severity: 'blocker' });
    }
    if (testFile && DISABLED_TEST_RE.test(text)) {
      findings.push({ rule: 'disabled-test', file: relPath, line, snippet: trimmed.slice(0, 120), severity: 'blocker' });
    }
    if (INLINE_EMPTY_CATCH_RE.test(text)) {
      findings.push({ rule: 'empty-catch', file: relPath, line, snippet: trimmed.slice(0, 120), severity: 'blocker' });
    } else if (CATCH_OPEN_RE.test(text)) {
      // Check subsequent consecutive added lines for an empty catch body (no code and no explanatory comment).
      let j = i + 1;
      let prevLine = line;
      while (j < addedEntries.length && addedEntries[j].line === prevLine + 1 && !addedEntries[j].text.trim()) {
        prevLine = addedEntries[j].line;
        j += 1;
      }
      if (j < addedEntries.length && addedEntries[j].line === prevLine + 1 && /^\s*\}\s*(?:finally\b|$)/.test(addedEntries[j].text)) {
        findings.push({ rule: 'empty-catch', file: relPath, line, snippet: trimmed.slice(0, 120), severity: 'blocker' });
      }
    }

    if (COMMENTED_CODE_LINE_RE.test(text)) {
      const prev = commentedCodeRun.at(-1);
      if (prev && line !== prev.line + 1) flushCommentedCode();
      commentedCodeRun.push({ line, text });
    } else {
      flushCommentedCode();
    }
  }
  flushCommentedCode();
}

export function checkDiffShortcuts({ projectRoot, specDir, baseCommit, taskId } = {}) {
  const errors = [];
  const findings = [];
  const filesChecked = [];
  try {
    const root = worktreeRoot(projectRoot);
    if (typeof baseCommit !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(baseCommit)) {
      throw new Error('Diff quality gate requires a valid baseCommit (ownership_base_commit)');
    }
    git(root, ['cat-file', '-e', `${baseCommit}^{commit}`]);
    const specRelative = specDir ? relative(root, realpathSync(specDir)).split(sep).join('/') : null;
    const ownsFilter = specDir && taskId ? compileOwnsFilter(specDir, taskId) : () => true;

    const diffText = git(root, ['diff', '--no-ext-diff', '--no-renames', '--unified=0', baseCommit, '--', '.']);
    const addedByFile = parseAddedLinesByFile(diffText);

    const untracked = git(root, ['ls-files', '--others', '--exclude-standard', '-z']).split('\0').filter(Boolean);
    for (const relPath of untracked) {
      if (addedByFile.has(relPath)) continue;
      if ((specRelative && isSpecRuntimeOutput(relPath, specRelative)) || !isSourceFile(relPath) || !ownsFilter(relPath)) {
        continue;
      }
      const abs = resolve(root, relPath);
      if (!existsSync(abs) || !lstatSync(abs).isFile()) continue;
      const raw = readFileSync(abs);
      if (raw.includes(0)) continue;
      const lines = raw.toString('utf8').split(/\r?\n/).map((text, index) => ({ line: index + 1, text }));
      addedByFile.set(relPath, lines);
    }

    for (const [relPath, addedEntries] of [...addedByFile.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      if (specRelative && isSpecRuntimeOutput(relPath, specRelative)) continue;
      if (!isSourceFile(relPath) || !ownsFilter(relPath)) continue;
      filesChecked.push(relPath);
      scanAddedLines(relPath, addedEntries, findings);
    }

    for (const finding of findings) {
      errors.push(`Diff shortcut [${finding.rule}] at ${finding.file}:${finding.line}: ${finding.snippet}`);
    }
  } catch (error) {
    errors.push(error.message);
  }
  return {
    ok: errors.length === 0,
    errors,
    findings,
    files_checked: filesChecked,
    base_commit: baseCommit || null,
  };
}

function runTestCommand(testCommand, cwd, timeoutMs) {
  const result = spawnSync(testCommand.command, testCommand.args || [], {
    cwd,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
  });
  const timedOut = Boolean(result.error && result.error.code === 'ETIMEDOUT');
  return {
    exitCode: result.status,
    signal: result.signal,
    timedOut,
    launchError: result.error && !timedOut ? result.error.message : null,
    output: `${result.stdout || ''}\n${result.stderr || ''}`.trim(),
  };
}

function listTrackedFilesAtCommit(root, commit, relPaths) {
  const existing = [];
  for (const relPath of relPaths) {
    try {
      git(root, ['cat-file', '-e', `${commit}:${relPath}`]);
      existing.push(relPath);
    } catch {
      // File did not exist at baseline commit (brand-new file).
    }
  }
  return existing;
}

function collectChangedFiles(root, baseCommit, specRelative) {
  const trackedChanged = git(root, ['diff', '--no-ext-diff', '--no-renames', '--name-only', '-z', baseCommit, '--', '.'])
    .split('\0').filter(Boolean);
  const stagedChanged = git(root, ['diff', '--cached', '--no-ext-diff', '--no-renames', '--name-only', '-z', baseCommit, '--', '.'])
    .split('\0').filter(Boolean);
  const untrackedChanged = git(root, ['ls-files', '--others', '--exclude-standard', '-z'])
    .split('\0').filter(Boolean);
  return [...new Set([...trackedChanged, ...stagedChanged, ...untrackedChanged])]
    .filter(path => !specRelative || !isSpecRuntimeOutput(path, specRelative))
    .sort();
}

function isProductionSource(relPath) {
  return !isTestFile(relPath) && !relPath.startsWith('specs/') && !relPath.startsWith('qa/') && isSourceFile(relPath);
}

function materializeRevertWorktree(root, baseCommit, allChanged, revertedSet) {
  const worktreeDir = mkdtempSync(join(tmpdir(), 'loom-revert-check-'));
  let linkedNodeModules = null;
  git(root, ['worktree', 'add', '--detach', '--quiet', worktreeDir, baseCommit]);

  for (const relPath of allChanged) {
    if (revertedSet.has(relPath)) continue;
    const srcPath = resolve(root, relPath);
    const dstPath = resolve(worktreeDir, relPath);
    if (existsSync(srcPath) && lstatSync(srcPath).isFile()) {
      mkdirSync(dirname(dstPath), { recursive: true });
      copyFileSync(srcPath, dstPath);
    } else if (!existsSync(srcPath) && existsSync(dstPath)) {
      rmSync(dstPath, { force: true });
    }
  }

  const rootNodeModules = join(root, 'node_modules');
  const tmpNodeModules = join(worktreeDir, 'node_modules');
  if (existsSync(rootNodeModules) && !existsSync(tmpNodeModules)) {
    symlinkSync(rootNodeModules, tmpNodeModules, process.platform === 'win32' ? 'junction' : 'dir');
    linkedNodeModules = tmpNodeModules;
  }
  return { worktreeDir, linkedNodeModules };
}

function cleanupRevertWorktree(root, worktreeDir, linkedNodeModules) {
  if (linkedNodeModules && existsSync(linkedNodeModules)) {
    try { unlinkSync(linkedNodeModules); } catch {
      // Best-effort cleanup of node_modules link before removing temp worktree.
    }
  }
  if (worktreeDir && root) {
    try { git(root, ['worktree', 'remove', '--force', worktreeDir]); } catch {
      // Fallback cleanup below if git worktree remove fails.
    }
    try { rmSync(worktreeDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch {
      // Best-effort cleanup of temp directory.
    }
  }
}

function classifyRevertRun(revertedRun, revertedFiles) {
  if (revertedRun.timedOut) {
    return {
      ok: false,
      status: 'not_assessed',
      errors: ['Baseline-revert test execution timed out; cannot treat timeout as PASS'],
      reverted_files: revertedFiles,
    };
  }
  if (revertedRun.launchError) {
    return {
      ok: false,
      status: 'unavailable',
      errors: [`Baseline-revert test command failed to launch: ${revertedRun.launchError}`],
      reverted_files: revertedFiles,
    };
  }
  if (revertedRun.exitCode === 0) {
    return {
      ok: false,
      status: 'weak_test',
      errors: ['Test still passed after reverting modified production files to baseline'],
      reverted_files: revertedFiles,
      exit_code: 0,
    };
  }
  if (SETUP_ERROR_RE.test(revertedRun.output)) {
    return {
      ok: false,
      status: 'setup_error',
      errors: ['Baseline-revert failure appears to be a setup/module error rather than an assertion failure'],
      reverted_files: revertedFiles,
      exit_code: revertedRun.exitCode,
    };
  }
  return {
    ok: true,
    status: 'strong_test',
    errors: [],
    reverted_files: revertedFiles,
    exit_code: revertedRun.exitCode,
  };
}

function isValidTestCommand(testCommand) {
  return Boolean(
    testCommand &&
    typeof testCommand.command === 'string' &&
    testCommand.command.trim() &&
    Array.isArray(testCommand.args)
  );
}

export function checkBaselineRevertTestStrength({
  projectRoot,
  specDir,
  baseCommit,
  taskId,
  testCommand,
  timeoutMs = 60000,
  verifyCurrent = true,
} = {}) {
  let worktreeDir = null;
  let linkedNodeModules = null;
  let root = null;

  try {
    root = worktreeRoot(projectRoot);
    if (typeof baseCommit !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(baseCommit)) {
      throw new Error('Baseline-revert check requires a valid baseCommit');
    }
    git(root, ['cat-file', '-e', `${baseCommit}^{commit}`]);
    if (!isValidTestCommand(testCommand)) {
      return {
        ok: false,
        status: 'unavailable',
        errors: ['Baseline-revert check requires an explicit testCommand ({ command, args })'],
        reverted_files: [],
      };
    }

    const specRelative = specDir ? relative(root, realpathSync(specDir)).split(sep).join('/') : null;
    const ownsFilter = specDir && taskId ? compileOwnsFilter(specDir, taskId) : () => true;
    const allChanged = collectChangedFiles(root, baseCommit, specRelative);
    const candidateProduction = allChanged.filter(path => ownsFilter(path) && isProductionSource(path));
    const revertedFiles = listTrackedFilesAtCommit(root, baseCommit, candidateProduction);
    if (revertedFiles.length === 0) {
      return {
        ok: true,
        status: 'not_applicable_new_file',
        reason: 'No existing tracked production source files were modified; baseline revert is not applicable',
        errors: [],
        reverted_files: [],
      };
    }

    if (verifyCurrent) {
      const currentRun = runTestCommand(testCommand, root, timeoutMs);
      if (currentRun.timedOut) {
        return { ok: false, status: 'not_assessed', errors: ['Current test execution timed out'], reverted_files: revertedFiles };
      }
      if (currentRun.launchError || currentRun.exitCode !== 0) {
        return {
          ok: false,
          status: 'current_test_failed',
          errors: [currentRun.launchError || `Current test command failed with exit code ${currentRun.exitCode}`],
          reverted_files: revertedFiles,
        };
      }
    }

    const materialized = materializeRevertWorktree(root, baseCommit, allChanged, new Set(revertedFiles));
    worktreeDir = materialized.worktreeDir;
    linkedNodeModules = materialized.linkedNodeModules;
    return classifyRevertRun(runTestCommand(testCommand, worktreeDir, timeoutMs), revertedFiles);
  } catch (error) {
    return { ok: false, status: 'unavailable', errors: [error.message], reverted_files: [] };
  } finally {
    cleanupRevertWorktree(root, worktreeDir, linkedNodeModules);
  }
}
