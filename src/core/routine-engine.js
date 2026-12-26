/**
 * routine-engine.js — 无人值守巡检引擎（loom routine）
 *
 * 落实第 4 道护栏：
 *   1. 任何定时/事件巡检必须先通过针对当前定义哈希的手动 Dry Run，方可 enable / run
 *   2. 每次执行强制在隔离 Git worktree 内运行，绝不污染主工作区
 *   3. 自动重试硬上限 <= 3 轮，强制文件变更上限、红线路径禁改与 auto_merge: false
 *   4. 产出带命令日志哈希、变更统计与未测盲区的 PR 证据包，不自动推送或自动合并
 */

import spawn from 'cross-spawn';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import yaml from 'js-yaml';

export const ROUTINE_KINDS = Object.freeze([
  'dead-code',
  'flaky-tests',
  'docs-sync',
  'dependency-audit',
  'custom',
]);
export const ROUTINE_EVENTS = Object.freeze([
  'workflow_dispatch',
  'pull_request',
  'push',
  'issues',
  'release',
]);
export const MAX_ROUTINE_RETRIES = 3;

const DEFAULT_FORBID_PATHS = Object.freeze([
  '.git/',
  '.env',
  '.loom/workflow.yaml',
  '.loom/policy.json',
]);

const MAX_OUTPUT_BYTES = 10 * 1024 * 1024;
const sha256 = (value) => createHash('sha256').update(value).digest('hex');

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function writeFileAtomic(path, content) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    writeFileSync(tmp, content, 'utf8');
    renameSync(tmp, path);
  } catch (error) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      /* Ignore cleanup error. */
    }
    throw error;
  }
}

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
  });
}

function worktreeRoot(projectRoot) {
  const root = realpathSync(resolve(projectRoot));
  const top = realpathSync(git(root, ['rev-parse', '--show-toplevel']).trim());
  if (relative(root, top) !== '') {
    throw new Error('Routine projectRoot must be the Git worktree root');
  }
  return root;
}

function routinesDir(root) {
  return join(root, '.loom', 'routines');
}

function stateFilePath(root, id) {
  return join(routinesDir(root), '.state', `${id}.json`);
}

function readRoutineState(root, id) {
  const path = stateFilePath(root, id);
  if (!existsSync(path)) {
    return {
      id,
      enabled: false,
      dry_run_passed: false,
      dry_run_definition_sha256: null,
      dry_run_at: null,
      dry_run_summary: null,
      last_run: null,
      history: [],
    };
  }
  return JSON.parse(readFileSync(path, 'utf8'));
}

function saveRoutineState(root, id, state) {
  writeFileAtomic(stateFilePath(root, id), `${JSON.stringify(state, null, 2)}\n`);
}

function validateCommandSpec(cmd, label, errors) {
  if (!isPlainObject(cmd)) {
    errors.push(`${label} must be an object`);
    return;
  }
  if (
    typeof cmd.executable !== 'string' ||
    !cmd.executable.trim() ||
    /[\r\n\0]/.test(cmd.executable)
  ) {
    errors.push(`${label}.executable must be a nonempty single-line string`);
  }
  if (cmd.args !== undefined) {
    if (
      !Array.isArray(cmd.args) ||
      cmd.args.some((a) => typeof a !== 'string' || /[\r\n\0]/.test(a))
    ) {
      errors.push(`${label}.args must be an array of single-line strings`);
    }
  }
}

function validateRoutineSchedule(schedule, errors) {
  if (schedule === undefined) return;
  if (!isPlainObject(schedule)) {
    errors.push('schedule must be an object');
    return;
  }
  if (schedule.cron !== undefined && String(schedule.cron).trim().split(/\s+/).length !== 5) {
    errors.push('schedule.cron must be a 5-field cron expression');
  }
  if (schedule.events !== undefined) {
    if (
      !Array.isArray(schedule.events) ||
      schedule.events.some((e) => !ROUTINE_EVENTS.includes(e))
    ) {
      errors.push(`schedule.events must contain only: ${ROUTINE_EVENTS.join(', ')}`);
    }
  }
}

function validateRoutineGuardrails(guardrails, errors) {
  if (!isPlainObject(guardrails)) {
    errors.push('guardrails must be an object');
    return;
  }
  const intRange = (value, min, max, label) => {
    if (value !== undefined && (!Number.isInteger(value) || value < min || value > max)) {
      errors.push(`${label} must be an integer between ${min} and ${max}`);
    }
  };
  intRange(guardrails.max_retries, 1, MAX_ROUTINE_RETRIES, 'guardrails.max_retries');
  intRange(guardrails.timeout_ms, 1000, 3600000, 'guardrails.timeout_ms');
  intRange(guardrails.max_changed_files, 0, 500, 'guardrails.max_changed_files');
  if (guardrails.auto_merge !== undefined && guardrails.auto_merge !== false) {
    errors.push('guardrails.auto_merge must be false (unattended routines cannot auto-merge)');
  }
}

function normalizeRoutineDefinition(def) {
  const g = def.guardrails || {};
  const w = def.worktree || {};
  return {
    schema_version: 1,
    id: def.id,
    name: def.name.trim(),
    description: def.description || '',
    kind: def.kind,
    schedule: {
      cron: def.schedule?.cron || null,
      events: def.schedule?.events || ['workflow_dispatch'],
    },
    command: { executable: def.command.executable, args: def.command.args || [] },
    verify: def.verify ? { executable: def.verify.executable, args: def.verify.args || [] } : null,
    guardrails: {
      max_retries: g.max_retries ?? 1,
      timeout_ms: g.timeout_ms ?? 300000,
      max_changed_files: g.max_changed_files ?? 20,
      allow_paths: g.allow_paths || [],
      forbid_paths: [...new Set([...DEFAULT_FORBID_PATHS, ...(g.forbid_paths || [])])],
      auto_merge: false,
    },
    worktree: {
      enabled: w.enabled !== false,
      branch_prefix: w.branch_prefix || 'loom-routine/',
    },
  };
}

export function validateRoutineDefinition(def) {
  const errors = [];
  if (!isPlainObject(def)) {
    return { ok: false, errors: ['routine definition must be an object'], normalized: null };
  }
  if (def.schema_version !== 1) errors.push('schema_version must be 1');
  if (typeof def.id !== 'string' || !/^[a-z][a-z0-9-]{0,63}$/.test(def.id)) {
    errors.push('id must match ^[a-z][a-z0-9-]{0,63}$');
  }
  if (typeof def.name !== 'string' || !def.name.trim())
    errors.push('name must be a nonempty string');
  if (!ROUTINE_KINDS.includes(def.kind))
    errors.push(`kind must be one of: ${ROUTINE_KINDS.join(', ')}`);
  validateCommandSpec(def.command, 'command', errors);
  if (def.verify !== undefined) validateCommandSpec(def.verify, 'verify', errors);
  validateRoutineSchedule(def.schedule, errors);
  validateRoutineGuardrails(def.guardrails || {}, errors);
  const w = def.worktree || {};
  if (!isPlainObject(w)) errors.push('worktree must be an object');
  else if (w.enabled !== undefined && typeof w.enabled !== 'boolean')
    errors.push('worktree.enabled must be a boolean');

  if (errors.length > 0) return { ok: false, errors, normalized: null };
  return { ok: true, errors: [], normalized: normalizeRoutineDefinition(def) };
}

export function loadRoutineDefinition(projectRoot, id) {
  const root = resolve(projectRoot);
  if (typeof id !== 'string' || !/^[a-z][a-z0-9-]{0,63}$/.test(id)) {
    throw new Error(`Invalid routine id: "${id}"`);
  }
  const dir = routinesDir(root);
  const candidates = [`${id}.yaml`, `${id}.yml`, `${id}.json`].map((name) => join(dir, name));
  const found = candidates.find((path) => existsSync(path));
  if (!found) {
    throw new Error(`Routine "${id}" not found in .loom/routines/`);
  }
  const raw = readFileSync(found, 'utf8');
  const parsed = found.endsWith('.json') ? JSON.parse(raw) : yaml.load(raw);
  const checked = validateRoutineDefinition(parsed);
  if (!checked.ok) {
    throw new Error(`Invalid routine "${id}": ${checked.errors.join('; ')}`);
  }
  if (checked.normalized.id !== id) {
    throw new Error(
      `Routine file id mismatch: filename "${id}" vs definition "${checked.normalized.id}"`
    );
  }
  return {
    path: found,
    definition_sha256: sha256(raw),
    definition: checked.normalized,
  };
}

const PRESET_TEMPLATES = {
  'dead-code': {
    name: 'Weekly Dead Code & Unused Exports Sweep',
    description:
      'Scan and clean unused code in an isolated worktree, verify tests pass, and produce PR evidence.',
    cron: '0 2 * * 1',
    command: { executable: 'npm', args: ['run', 'lint'] },
    verify: { executable: 'npm', args: ['test'] },
  },
  'flaky-tests': {
    name: 'Nightly Flaky Test Check',
    description:
      'Run targeted test suite in an isolated worktree to detect non-deterministic failures.',
    cron: '0 3 * * *',
    command: { executable: 'npm', args: ['test'] },
    verify: null,
  },
  'docs-sync': {
    name: 'Generated Docs & Graph Index Sync',
    description:
      'Verify generated docs and architecture artifacts stay synchronized with source code.',
    cron: '0 4 * * 1',
    command: { executable: 'npm', args: ['run', 'generate:check'] },
    verify: null,
  },
  'dependency-audit': {
    name: 'Weekly Dependency Security Audit',
    description: 'Audit dependencies for high-severity advisories and output an audit report.',
    cron: '0 5 * * 1',
    command: { executable: 'npm', args: ['audit', '--audit-level=high'] },
    verify: null,
  },
  custom: {
    name: 'Custom Maintenance Routine',
    description:
      'User-defined routine executed in an isolated worktree after a passing manual dry-run.',
    cron: '0 2 * * 1',
    command: { executable: 'node', args: ['-e', 'console.log("replace with routine command")'] },
    verify: null,
  },
};

export function initRoutine({
  projectRoot = process.cwd(),
  id,
  preset = 'dead-code',
  force = false,
} = {}) {
  const root = resolve(projectRoot);
  if (typeof id !== 'string' || !/^[a-z][a-z0-9-]{0,63}$/.test(id)) {
    throw new Error(
      `Invalid routine id: "${id}". Use lowercase kebab-case (e.g., weekly-dead-code).`
    );
  }
  if (!ROUTINE_KINDS.includes(preset)) {
    throw new Error(`Unsupported preset "${preset}". Supported: ${ROUTINE_KINDS.join(', ')}`);
  }
  const tpl = PRESET_TEMPLATES[preset];
  const target = join(routinesDir(root), `${id}.yaml`);
  if (existsSync(target) && !force) {
    throw new Error(`Routine already exists: ${target} (use --force to overwrite)`);
  }
  const doc = {
    schema_version: 1,
    id,
    name: tpl.name,
    description: tpl.description,
    kind: preset,
    schedule: {
      cron: tpl.cron,
      events: ['workflow_dispatch'],
    },
    command: tpl.command,
    ...(tpl.verify ? { verify: tpl.verify } : {}),
    guardrails: {
      max_retries: 2,
      timeout_ms: 300000,
      max_changed_files: 20,
      auto_merge: false,
    },
    worktree: {
      enabled: true,
      branch_prefix: 'loom-routine/',
    },
  };
  const serialized = yaml.dump(doc, { lineWidth: 120, noRefs: true });
  writeFileAtomic(target, serialized);
  return {
    ok: true,
    id,
    preset,
    path: target,
    definition_sha256: sha256(serialized),
    next_step: `loom routine dry-run --id ${id}`,
  };
}

export function listRoutines(projectRoot = process.cwd()) {
  const root = resolve(projectRoot);
  const dir = routinesDir(root);
  if (!existsSync(dir)) return { root, routines: [] };
  const items = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile() || !/\.(ya?ml|json)$/i.test(entry.name)) continue;
    const id = entry.name.replace(/\.(ya?ml|json)$/i, '');
    try {
      const loaded = loadRoutineDefinition(root, id);
      const state = readRoutineState(root, id);
      const dryRunFresh = Boolean(
        state.dry_run_passed && state.dry_run_definition_sha256 === loaded.definition_sha256
      );
      items.push({
        id,
        valid: true,
        name: loaded.definition.name,
        kind: loaded.definition.kind,
        schedule: loaded.definition.schedule,
        path: loaded.path,
        definition_sha256: loaded.definition_sha256,
        dry_run_passed: state.dry_run_passed === true,
        dry_run_fresh: dryRunFresh,
        enabled: state.enabled === true && dryRunFresh,
        stale_since_dry_run: state.dry_run_passed === true && !dryRunFresh,
        last_run: state.last_run || null,
      });
    } catch (error) {
      items.push({
        id,
        valid: false,
        path: join(dir, entry.name),
        error: error.message,
      });
    }
  }
  return { root, routines: items.sort((a, b) => a.id.localeCompare(b.id)) };
}

function stopProcessTree(child) {
  if (!child?.pid) return;
  try {
    if (process.platform === 'win32') {
      execFileSync('taskkill', ['/pid', String(child.pid), '/t', '/f'], {
        windowsHide: true,
        stdio: 'ignore',
      });
    } else {
      process.kill(-child.pid, 'SIGKILL');
    }
  } catch {
    try {
      child.kill('SIGKILL');
    } catch {
      /* Already exited. */
    }
  }
}

function execTracked(cmd, cwd, timeoutMs, logPath) {
  return new Promise((resolveResult) => {
    let timedOut = false;
    let outputLimited = false;
    let bytes = 0;
    let error = null;
    const fd = openSync(logPath, 'wx', 0o600);
    const child = spawn(cmd.executable, cmd.args || [], {
      cwd,
      shell: false,
      detached: process.platform !== 'win32',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const timer = setTimeout(() => {
      timedOut = true;
      stopProcessTree(child);
      child.stdout?.destroy();
      child.stderr?.destroy();
    }, timeoutMs);
    const onData = (chunk) => {
      if (outputLimited || error) return;
      const available = MAX_OUTPUT_BYTES - bytes;
      try {
        appendFileSync(fd, chunk.subarray(0, available));
      } catch (err) {
        error = err.message;
        stopProcessTree(child);
        return;
      }
      bytes += Math.min(available, chunk.length);
      if (chunk.length > available) {
        outputLimited = true;
        stopProcessTree(child);
      }
    };
    child.stdout?.on('data', onData);
    child.stderr?.on('data', onData);
    child.on('error', (err) => {
      error = err.message;
    });
    child.on('close', (exitCode, signal) => {
      clearTimeout(timer);
      try {
        closeSync(fd);
      } catch {
        /* Ignore close error. */
      }
      resolveResult({ exitCode, signal, timedOut, outputLimited, error });
    });
  });
}

function listWorktreeChanges(wtPath) {
  const tracked = git(wtPath, [
    'diff',
    '--no-ext-diff',
    '--no-renames',
    '--name-only',
    '-z',
    'HEAD',
    '--',
    '.',
  ]);
  const staged = git(wtPath, [
    'diff',
    '--cached',
    '--no-ext-diff',
    '--no-renames',
    '--name-only',
    '-z',
    'HEAD',
    '--',
    '.',
  ]);
  const untracked = git(wtPath, ['ls-files', '--others', '--exclude-standard', '-z']);
  return [...new Set((tracked + staged + untracked).split('\0').filter(Boolean))].sort();
}

function matchesPrefix(relPath, pattern) {
  const normalized = relPath.replaceAll('\\', '/');
  const clean = pattern.replaceAll('\\', '/').replace(/\/\*\*$/, '/');
  if (clean.endsWith('/')) return normalized === clean.slice(0, -1) || normalized.startsWith(clean);
  return normalized === clean || normalized.startsWith(`${clean}/`);
}

function checkGuardrails(changedFiles, guardrails) {
  const violations = [];
  if (changedFiles.length > guardrails.max_changed_files) {
    violations.push(
      `Changed files (${changedFiles.length}) exceed max_changed_files (${guardrails.max_changed_files})`
    );
  }
  for (const file of changedFiles) {
    if (guardrails.forbid_paths.some((pattern) => matchesPrefix(file, pattern))) {
      violations.push(`Changed forbidden path: ${file}`);
    }
    if (
      guardrails.allow_paths.length > 0 &&
      !guardrails.allow_paths.some((pattern) => matchesPrefix(file, pattern))
    ) {
      violations.push(`Changed path outside allow_paths: ${file}`);
    }
  }
  return { ok: violations.length === 0, violations };
}

function createIsolatedWorktree(root, { prefix, branchName = null }) {
  const baseDir = join(root, '.worktree');
  mkdirSync(baseDir, { recursive: true });
  const wtPath = join(baseDir, `${prefix}-${randomBytes(4).toString('hex')}`);
  if (branchName) {
    git(root, ['worktree', 'add', '-b', branchName, wtPath, 'HEAD']);
  } else {
    git(root, ['worktree', 'add', '--detach', wtPath, 'HEAD']);
  }
  return wtPath;
}

function removeIsolatedWorktree(root, wtPath, branchName = null) {
  try {
    git(root, ['worktree', 'remove', '--force', wtPath]);
  } catch {
    try {
      rmSync(wtPath, { recursive: true, force: true });
    } catch {
      /* Best-effort cleanup. */
    }
    try {
      git(root, ['worktree', 'prune']);
    } catch {
      /* Best-effort prune. */
    }
  }
  if (branchName) {
    try {
      git(root, ['branch', '-D', branchName]);
    } catch {
      /* Branch may already be gone. */
    }
  }
}

function isCleanSubprocessPass(res) {
  return res.exitCode === 0 && !res.signal && !res.error && !res.timedOut && !res.outputLimited;
}

async function runSingleRoutineAttempt({ attempt, definition, root, wtPath, runDir, useWorktree }) {
  if (attempt > 1 && useWorktree) {
    git(wtPath, ['reset', '--hard', 'HEAD']);
    git(wtPath, ['clean', '-fd']);
  }
  const cmdLog = join(runDir, `attempt-${attempt}-command.log`);
  const cmdRes = await execTracked(
    definition.command,
    wtPath,
    definition.guardrails.timeout_ms,
    cmdLog
  );
  const cmdOk = isCleanSubprocessPass(cmdRes);
  let verifyEntry = null;
  let verifyOk = true;
  if (cmdOk && definition.verify) {
    const verifyLog = join(runDir, `attempt-${attempt}-verify.log`);
    const verifyRes = await execTracked(
      definition.verify,
      wtPath,
      definition.guardrails.timeout_ms,
      verifyLog
    );
    verifyOk = isCleanSubprocessPass(verifyRes);
    verifyEntry = {
      ...verifyRes,
      log_file: relative(root, verifyLog).split(sep).join('/'),
      log_sha256: sha256(readFileSync(verifyLog)),
    };
  }
  const changedFiles = listWorktreeChanges(wtPath);
  const guardrails = checkGuardrails(changedFiles, definition.guardrails);
  return {
    attempt,
    ok: cmdOk && verifyOk && guardrails.ok,
    command: {
      ...cmdRes,
      log_file: relative(root, cmdLog).split(sep).join('/'),
      log_sha256: sha256(readFileSync(cmdLog)),
    },
    verify: verifyEntry,
    changed_files: changedFiles,
    guardrails,
  };
}

function renderRoutinePrEvidence({ definition, mode, report, defHash, useWorktree, attempts }) {
  const lastAttempt = attempts.at(-1);
  const changedFiles = report.changed_files;
  const guardrailResult = report.guardrails;
  const passed = report.verdict === 'PASS';
  return [
    `# 自动巡检 PR 交付凭证：${definition.name}（\`${definition.id}\`）`,
    '',
    `> **巡检结论**：${passed ? '✅ **通过**' : '❌ **未通过**'}（运行模式：\`${mode}\`，尝试轮次：${attempts.length} / ${definition.guardrails.max_retries}）`,
    `> **人工把关底线**：禁止自动合并（**Auto-Merge**: \`false\`），共改动 **${changedFiles.length}** 个文件：${changedFiles.length ? changedFiles.join(', ') : '（无文件变更）'}`,
    '',
    '## 1. 安全护栏核对结果',
    '',
    '| 护栏规则 | 阈值 / 策略 | 核对结果 |',
    '| :--- | :--- | :--- |',
    `| 单次改动文件数上限 | <= ${definition.guardrails.max_changed_files} 个文件 | ${changedFiles.length <= definition.guardrails.max_changed_files ? '✅ 通过' : '❌ 超限'} |`,
    `| 敏感红线路径禁改 | 保护 \`.env\` / \`.loom/\` 等路径 | ${guardrailResult.ok ? '✅ 通过' : `❌ 违规（${guardrailResult.violations.join('; ')}）`} |`,
    `| 隔离工作树执行 | 主工作区零污染 | ${useWorktree ? '✅ 已隔离' : '⚠️ 未启用'} |`,
    '',
    '## 2. 尚未自动验证的边界',
    '- 未测盲区：自动巡检不替代人工对业务语义合理性与线上发布风险的最终判断。',
    '- 未测盲区：`loom routine` 未执行任何远端推送（`git push`）或分支合并操作。',
    '',
    '<details>',
    '<summary>展开查看机器执行日志哈希与配置凭据（人工免读）</summary>',
    '',
    `- **Definition SHA-256**: \`${defHash}\``,
    `- **Auto-Merge**: \`false\``,
    ...(lastAttempt
      ? [
          `- **Command Log**: \`${lastAttempt.command.log_file}\` (exit=${lastAttempt.command.exitCode}, sha256=\`${lastAttempt.command.log_sha256}\`)`,
          ...(lastAttempt.verify
            ? [
                `- **Verify Log**: \`${lastAttempt.verify.log_file}\` (exit=${lastAttempt.verify.exitCode}, sha256=\`${lastAttempt.verify.log_sha256}\`)`,
              ]
            : []),
        ]
      : ['- （未执行任何尝试）']),
    '',
    '</details>',
    '',
  ].join('\n');
}

async function executeRoutineInWorktree({ root, loaded, mode, keepWorktree = false }) {
  const { definition, definition_sha256: defHash } = loaded;
  const runId = randomUUID();
  const runDir = join(routinesDir(root), 'runs', `${definition.id}-${mode}-${runId.slice(0, 8)}`);
  mkdirSync(runDir, { recursive: true });

  const date = new Date().toISOString().slice(0, 10);
  const branchName =
    mode === 'run' && definition.worktree.enabled
      ? `${definition.worktree.branch_prefix}${definition.id}-${date}-${runId.slice(0, 6)}`
      : null;
  const useWorktree = definition.worktree.enabled || mode === 'dry-run';
  const wtPath = useWorktree
    ? createIsolatedWorktree(root, { prefix: `routine-${mode}-${definition.id}`, branchName })
    : root;

  const startedAt = new Date().toISOString();
  const attempts = [];
  let succeeded = false;
  let cleanedUp = false;

  try {
    for (let attempt = 1; attempt <= definition.guardrails.max_retries; attempt++) {
      const record = await runSingleRoutineAttempt({
        attempt,
        definition,
        root,
        wtPath,
        runDir,
        useWorktree,
      });
      attempts.push(record);
      if (record.ok) {
        succeeded = true;
        break;
      }
    }
  } finally {
    const lastChanged = attempts.at(-1)?.changed_files || [];
    const shouldKeep =
      mode === 'run' && keepWorktree && succeeded && lastChanged.length > 0 && useWorktree;
    if (useWorktree && !shouldKeep) {
      removeIsolatedWorktree(root, wtPath, branchName);
      cleanedUp = true;
    }
  }

  const last = attempts.at(-1);
  const report = {
    schema: 'loom.routine-run.v1',
    mode,
    run_id: runId,
    routine_id: definition.id,
    kind: definition.kind,
    definition_sha256: defHash,
    verdict: succeeded ? 'PASS' : 'FAIL',
    started_at: startedAt,
    finished_at: new Date().toISOString(),
    attempts_used: attempts.length,
    max_retries: definition.guardrails.max_retries,
    changed_files: last?.changed_files || [],
    guardrails: last?.guardrails || { ok: true, violations: [] },
    worktree: {
      used: useWorktree,
      branch: cleanedUp ? null : branchName,
      path: cleanedUp ? null : wtPath,
      cleaned_up: cleanedUp,
    },
    auto_merge: false,
    attempts,
  };
  const reportPath = join(runDir, 'run-report.json');
  writeFileAtomic(reportPath, `${JSON.stringify(report, null, 2)}\n`);
  const prEvidencePath = join(runDir, 'pr-evidence.md');
  writeFileAtomic(
    prEvidencePath,
    renderRoutinePrEvidence({ definition, mode, report, defHash, useWorktree, attempts })
  );
  return { ok: succeeded, report, report_path: reportPath, pr_evidence_path: prEvidencePath };
}

export async function dryRunRoutine({ projectRoot = process.cwd(), id } = {}) {
  const root = worktreeRoot(projectRoot);
  const loaded = loadRoutineDefinition(root, id);
  const execution = await executeRoutineInWorktree({
    root,
    loaded,
    mode: 'dry-run',
    keepWorktree: false,
  });
  const state = readRoutineState(root, id);
  const nextState = {
    ...state,
    id,
    dry_run_passed: execution.ok,
    dry_run_definition_sha256: execution.ok ? loaded.definition_sha256 : null,
    dry_run_at: execution.report.finished_at,
    dry_run_summary: {
      run_id: execution.report.run_id,
      verdict: execution.report.verdict,
      changed_files: execution.report.changed_files,
      report_path: relative(root, execution.report_path).split(sep).join('/'),
    },
    // If dry-run failed, force disabled until fixed.
    enabled: execution.ok ? state.enabled : false,
  };
  saveRoutineState(root, id, nextState);
  return {
    ok: execution.ok,
    id,
    verdict: execution.report.verdict,
    definition_sha256: loaded.definition_sha256,
    report_path: execution.report_path,
    pr_evidence_path: execution.pr_evidence_path,
    can_enable: execution.ok,
    guardrails: execution.report.guardrails,
    changed_files: execution.report.changed_files,
  };
}

export function enableRoutine({ projectRoot = process.cwd(), id } = {}) {
  const root = resolve(projectRoot);
  const loaded = loadRoutineDefinition(root, id);
  const state = readRoutineState(root, id);
  const dryRunFresh = Boolean(
    state.dry_run_passed && state.dry_run_definition_sha256 === loaded.definition_sha256
  );
  if (!dryRunFresh) {
    return {
      ok: false,
      id,
      enabled: false,
      error: state.dry_run_passed
        ? `Routine "${id}" definition changed since last passing dry-run. Re-run \`loom routine dry-run --id ${id}\` before enabling.`
        : `Routine "${id}" requires a passing manual dry-run first. Run \`loom routine dry-run --id ${id}\` before enabling.`,
    };
  }
  state.enabled = true;
  state.enabled_at = new Date().toISOString();
  saveRoutineState(root, id, state);
  return {
    ok: true,
    id,
    enabled: true,
    definition_sha256: loaded.definition_sha256,
    schedule: loaded.definition.schedule,
  };
}

export function disableRoutine({ projectRoot = process.cwd(), id } = {}) {
  const root = resolve(projectRoot);
  loadRoutineDefinition(root, id);
  const state = readRoutineState(root, id);
  state.enabled = false;
  state.disabled_at = new Date().toISOString();
  saveRoutineState(root, id, state);
  return { ok: true, id, enabled: false };
}

export async function runRoutine({ projectRoot = process.cwd(), id, keepWorktree = false } = {}) {
  const root = worktreeRoot(projectRoot);
  const loaded = loadRoutineDefinition(root, id);
  const state = readRoutineState(root, id);
  const dryRunFresh = Boolean(
    state.dry_run_passed && state.dry_run_definition_sha256 === loaded.definition_sha256
  );
  if (!state.enabled) {
    return {
      ok: false,
      id,
      error: `Routine "${id}" is not enabled. Pass dry-run and run \`loom routine enable --id ${id}\` first.`,
    };
  }
  if (!dryRunFresh) {
    return {
      ok: false,
      id,
      error: `Routine "${id}" definition drifted since its passing dry-run. Re-run \`loom routine dry-run --id ${id}\` and re-enable.`,
    };
  }
  const execution = await executeRoutineInWorktree({ root, loaded, mode: 'run', keepWorktree });
  const runSummary = {
    run_id: execution.report.run_id,
    verdict: execution.report.verdict,
    finished_at: execution.report.finished_at,
    changed_files: execution.report.changed_files,
    report_path: relative(root, execution.report_path).split(sep).join('/'),
    pr_evidence_path: relative(root, execution.pr_evidence_path).split(sep).join('/'),
  };
  state.last_run = runSummary;
  state.history = [...(state.history || []).slice(-19), runSummary];
  saveRoutineState(root, id, state);
  return {
    ok: execution.ok,
    id,
    verdict: execution.report.verdict,
    run_id: execution.report.run_id,
    changed_files: execution.report.changed_files,
    guardrails: execution.report.guardrails,
    worktree: execution.report.worktree,
    report_path: execution.report_path,
    pr_evidence_path: execution.pr_evidence_path,
  };
}

export function exportRoutineCiWorkflow({
  projectRoot = process.cwd(),
  id,
  outPath = null,
  allowUnverifiedDraft = false,
} = {}) {
  const root = resolve(projectRoot);
  const loaded = loadRoutineDefinition(root, id);
  const state = readRoutineState(root, id);
  const dryRunFresh = Boolean(
    state.dry_run_passed && state.dry_run_definition_sha256 === loaded.definition_sha256
  );
  if (!dryRunFresh && !allowUnverifiedDraft) {
    return {
      ok: false,
      id,
      error: `Refusing to export CI workflow before a fresh passing dry-run for "${id}". Run \`loom routine dry-run --id ${id}\` first (or pass --allow-unverified-draft).`,
    };
  }
  const target = outPath
    ? isAbsolute(outPath)
      ? outPath
      : resolve(root, outPath)
    : join(root, '.github', 'workflows', `loom-routine-${id}.yml`);

  const onBlock = {};
  if (loaded.definition.schedule.cron) {
    onBlock.schedule = [{ cron: loaded.definition.schedule.cron }];
  }
  for (const ev of loaded.definition.schedule.events || ['workflow_dispatch']) {
    onBlock[ev] = {};
  }

  const workflow = {
    name: `Loom Routine: ${loaded.definition.name}`,
    on: onBlock,
    permissions: { contents: 'read', 'pull-requests': 'write' },
    jobs: {
      routine: {
        'runs-on': 'ubuntu-latest',
        steps: [
          { uses: 'actions/checkout@v4', with: { 'fetch-depth': 0 } },
          { uses: 'actions/setup-node@v4', with: { 'node-version': '24' } },
          { name: 'Install dependencies', run: 'npm ci' },
          {
            name: `Run loom routine (${id})`,
            run: `npx loom routine run --id ${id}`,
          },
        ],
      },
    },
  };
  const header = `# Generated by loom routine export-ci (definition_sha256=${loaded.definition_sha256})\n# Guardrail: auto_merge=false; review PR evidence before merging.\n`;
  writeFileAtomic(target, `${header}${yaml.dump(workflow, { lineWidth: 120, noRefs: true })}`);
  return {
    ok: true,
    id,
    path: target,
    dry_run_verified: dryRunFresh,
    definition_sha256: loaded.definition_sha256,
  };
}
