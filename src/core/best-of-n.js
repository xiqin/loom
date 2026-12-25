/** Deterministic best-of-N candidate selector restricted to low-complexity tasks. */
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseTaskMetadata } from './task-scheduler.js';
import { validateOwnership } from './ownership.js';
import { checkBaselineRevertTestStrength, checkDiffShortcuts } from './diff-quality.js';
import { detectDiSmells } from './di-smell.js';

function measureDiffChurn(worktreeRoot, baseCommit) {
  try {
    const out = execFileSync(
      'git',
      ['diff', '--numstat', '--no-ext-diff', '--no-renames', baseCommit, '--', '.'],
      { cwd: worktreeRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }
    );
    let lines = 0;
    for (const row of out.split(/\r?\n/)) {
      if (!row.trim()) continue;
      const [added, deleted] = row.split('\t');
      if (/^\d+$/.test(added)) lines += Number(added);
      if (/^\d+$/.test(deleted)) lines += Number(deleted);
    }
    return lines;
  } catch {
    return Number.MAX_SAFE_INTEGER;
  }
}

function runCandidateTest(worktreeRoot, testCommand, timeoutMs) {
  const result = spawnSync(testCommand.command, testCommand.args || [], {
    cwd: worktreeRoot,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
  });
  const timedOut = Boolean(result.error && result.error.code === 'ETIMEDOUT');
  return {
    ok: !timedOut && !result.error && result.status === 0,
    exit_code: result.status,
    timed_out: timedOut,
    error: result.error ? result.error.message : null,
  };
}

function evaluateCandidate(candidate, { specDir, taskId, baseCommit, testCommand, timeoutMs }) {
  const root = resolve(candidate.worktreeRoot);
  const ownership = validateOwnership({ projectRoot: root, specDir, baseCommit, taskId });
  const shortcuts = checkDiffShortcuts({ projectRoot: root, specDir, baseCommit, taskId });
  const testRun = runCandidateTest(root, testCommand, timeoutMs);
  const strength = testRun.ok
    ? checkBaselineRevertTestStrength({
        projectRoot: root,
        specDir,
        baseCommit,
        taskId,
        testCommand,
        timeoutMs,
        verifyCurrent: false,
      })
    : { ok: false, status: 'skipped_test_failed', errors: ['Test command did not pass'] };
  const diSmell = detectDiSmells({ projectRoot: root, specDir, baseCommit, taskId });
  const diffChurn = measureDiffChurn(root, baseCommit);

  const reasons = [];
  if (!ownership.ok) reasons.push(`ownership: ${ownership.errors.join('; ')}`);
  if (!shortcuts.ok) reasons.push(`diff_shortcuts: ${shortcuts.errors.join('; ')}`);
  if (!testRun.ok) reasons.push(`test: ${testRun.error || `exit ${testRun.exit_code}`}`);
  if (!strength.ok) reasons.push(`test_strength (${strength.status}): ${strength.errors.join('; ')}`);

  return {
    id: candidate.id,
    worktree_root: root,
    eligible: reasons.length === 0,
    rejection_reasons: reasons,
    metrics: {
      ownership_ok: ownership.ok,
      shortcuts_ok: shortcuts.ok,
      test_ok: testRun.ok,
      test_strength_status: strength.status,
      di_smell_warnings: diSmell.findings.length,
      diff_churn_lines: diffChurn,
      changed_files: ownership.changed.length,
    },
  };
}

function compareCandidates(a, b) {
  if (a.eligible !== b.eligible) return a.eligible ? -1 : 1;
  const aStrong = a.metrics.test_strength_status === 'strong_test' ? 0 : 1;
  const bStrong = b.metrics.test_strength_status === 'strong_test' ? 0 : 1;
  if (aStrong !== bStrong) return aStrong - bStrong;
  if (a.metrics.di_smell_warnings !== b.metrics.di_smell_warnings) {
    return a.metrics.di_smell_warnings - b.metrics.di_smell_warnings;
  }
  if (a.metrics.diff_churn_lines !== b.metrics.diff_churn_lines) {
    return a.metrics.diff_churn_lines - b.metrics.diff_churn_lines;
  }
  if (a.metrics.changed_files !== b.metrics.changed_files) {
    return a.metrics.changed_files - b.metrics.changed_files;
  }
  return String(a.id).localeCompare(String(b.id));
}

export function selectBestLowTaskCandidate({
  specDir,
  taskId,
  baseCommit,
  candidates,
  testCommand,
  timeoutMs = 60000,
} = {}) {
  const errors = [];
  if (!specDir || !taskId) {
    return { ok: false, errors: ['specDir and taskId are required'], selected: null, candidates: [] };
  }
  const taskPath = join(resolve(specDir), 'tasks', `${taskId}.md`);
  if (!existsSync(taskPath)) {
    return { ok: false, errors: [`Missing task file: tasks/${taskId}.md`], selected: null, candidates: [] };
  }
  const meta = parseTaskMetadata(readFileSync(taskPath, 'utf8'));
  if (meta?.complexity !== 'low') {
    return {
      ok: false,
      errors: [`Best-of-N selection is restricted to low-complexity tasks; ${taskId} is "${meta?.complexity || 'unknown'}"`],
      selected: null,
      candidates: [],
    };
  }
  if (!Array.isArray(candidates) || candidates.length === 0) {
    return { ok: false, errors: ['At least one candidate ({ id, worktreeRoot }) is required'], selected: null, candidates: [] };
  }
  const ids = new Set();
  for (const c of candidates) {
    if (!c || typeof c.id !== 'string' || !c.id.trim() || typeof c.worktreeRoot !== 'string' || !c.worktreeRoot.trim()) {
      return { ok: false, errors: ['Each candidate must declare nonempty id and worktreeRoot'], selected: null, candidates: [] };
    }
    if (ids.has(c.id)) {
      return { ok: false, errors: [`Duplicate candidate id: ${c.id}`], selected: null, candidates: [] };
    }
    ids.add(c.id);
  }
  if (!testCommand || typeof testCommand.command !== 'string' || !testCommand.command.trim() || !Array.isArray(testCommand.args)) {
    return { ok: false, errors: ['Explicit testCommand ({ command, args }) is required'], selected: null, candidates: [] };
  }

  const evaluated = candidates
    .map(c => evaluateCandidate(c, { specDir: resolve(specDir), taskId, baseCommit, testCommand, timeoutMs }))
    .sort(compareCandidates);

  const selected = evaluated.find(c => c.eligible) || null;
  if (!selected) errors.push('No candidate passed all deterministic quality gates');

  return {
    ok: Boolean(selected),
    task_id: taskId,
    complexity: 'low',
    selected,
    candidates: evaluated,
    errors,
    human_review: 'not_assessed',
  };
}
