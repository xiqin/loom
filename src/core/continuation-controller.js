/**
 * continuation-controller.js — 跨宿主通用自治长跑控制器
 *
 * 将 OpenCode 自动接续中的只读状态检查、显式绑定、暂停/恢复和阻塞识别抽离为宿主无关核心，
 * 统一适配 Claude Code (Auto / headless `-p`)、Codex CLI、OpenCode 与 CI Headless Runner。
 * 铁律：只读检查绝不自动越过 human-approval gate 或伪造状态推进。
 */

import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { PipelineEngine } from './pipeline-engine.js';
import { resolvePipelineDir } from './spec-dir.js';
import { findReadyTaskIds } from './task-start.js';

export const CONTINUATION_HOSTS = Object.freeze([
  'claude-code',
  'codex',
  'opencode',
  'ci-headless',
  'generic',
]);

function writeFileAtomic(path, content) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    writeFileSync(tmp, content, 'utf8');
    renameSync(tmp, path);
  } catch (err) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      /* Ignore cleanup error. */
    }
    throw err;
  }
}

function statePath(specAbs) {
  return join(specAbs, 'continuation.state.json');
}

export function readContinuationRecord(specAbs) {
  const path = statePath(specAbs);
  if (!existsSync(path)) return null;
  return JSON.parse(readFileSync(path, 'utf8'));
}

function saveContinuationRecord(specAbs, record) {
  writeFileAtomic(statePath(specAbs), `${JSON.stringify(record, null, 2)}\n`);
}

function hasActiveUnrecoveredFailure(state) {
  if (state.current_stage === 'failed') return true;
  if (!state.failure_reason) return false;
  const isRecovery = (entry) =>
    entry?.stage === 'failed' && entry.status === 'passed' && entry.recovery_from === 'failed';
  const lastFailureEvent = (state.stage_history || []).findLast(
    (entry) => entry?.status === 'failed' || isRecovery(entry)
  );
  return !isRecovery(lastFailureEvent);
}

/**
 * 宿主无关的只读流水线完成度与可续跑性检查。
 */
export function inspectContinuationStatus({
  projectRoot = process.cwd(),
  specDir,
  includeProgress = false,
} = {}) {
  const root = resolve(projectRoot);
  const specAbs = resolvePipelineDir(root, specDir);
  const engine = new PipelineEngine(root, specAbs);
  const state = engine.store.read();
  if (!state) return { can_continue: false, stop_reason: '流水线未初始化' };
  if (
    state.metadata?.completed === true &&
    state.metadata.completed_stage === state.current_stage
  ) {
    return { can_continue: false, stop_reason: '流水线已完成', stage: state.current_stage };
  }
  if (hasActiveUnrecoveredFailure(state)) {
    return { can_continue: false, stop_reason: '流水线失败', stage: state.current_stage };
  }
  if (!engine.getSteps().some((step) => step.id === state.current_stage)) {
    return { can_continue: false, stop_reason: '未知阶段', stage: state.current_stage };
  }
  if (engine.isGate()) {
    return {
      can_continue: false,
      stop_reason: '等待人工审批',
      stage: state.current_stage,
      is_gate: true,
    };
  }
  const handoff = engine.store.readHandoff(state.current_stage);
  if (handoff?.status === 'blocked' || handoff?.blocker) {
    return { can_continue: false, stop_reason: '阶段存在真实阻塞', stage: state.current_stage };
  }

  const tasks = engine.store.readAllTasks();
  const blockedTaskIds = tasks
    .filter((task) => task.status !== 'done' && (task.status === 'blocked' || task.blocker))
    .map((task) => task.task_id);
  let readyTaskIds = [];
  if (blockedTaskIds.length > 0) {
    if (state.current_stage !== 'executing') {
      return { can_continue: false, stop_reason: '任务存在真实阻塞', stage: state.current_stage };
    }
    try {
      readyTaskIds = findReadyTaskIds(specAbs, blockedTaskIds);
    } catch (error) {
      return {
        can_continue: false,
        stop_reason: `无法核实剩余任务的就绪状态：${error.message}`,
        stage: state.current_stage,
      };
    }
    if (readyTaskIds.length === 0) {
      return {
        can_continue: false,
        stop_reason: '任务存在真实阻塞且没有其他可启动任务',
        stage: state.current_stage,
      };
    }
  }

  return {
    can_continue: true,
    stop_reason: null,
    stage: state.current_stage,
    ready_task_ids: readyTaskIds,
    blocked_task_ids: blockedTaskIds,
    ...(includeProgress ? { progress: { stageHistory: state.stage_history, tasks, handoff } } : {}),
  };
}

export function bindContinuation({ projectRoot = process.cwd(), specDir, host = 'generic' } = {}) {
  if (!CONTINUATION_HOSTS.includes(host)) {
    throw new Error(
      `Unsupported continuation host "${host}". Supported: ${CONTINUATION_HOSTS.join(', ')}`
    );
  }
  const root = resolve(projectRoot);
  const specAbs = resolvePipelineDir(root, specDir);
  const now = new Date().toISOString();
  const relSpec = relative(root, specAbs).split(sep).join('/');
  const record = {
    schema: 'loom.continuation.v1',
    host,
    spec_dir: relSpec,
    active: true,
    pause_reason: null,
    bound_at: now,
    updated_at: now,
    rounds_completed: 0,
  };
  saveContinuationRecord(specAbs, record);
  return { ok: true, record };
}

export function pauseContinuation({
  projectRoot = process.cwd(),
  specDir,
  reason = 'user paused',
} = {}) {
  const root = resolve(projectRoot);
  const specAbs = resolvePipelineDir(root, specDir);
  const record = readContinuationRecord(specAbs);
  if (!record) return { ok: false, error: 'Continuation is not bound for this spec' };
  record.active = false;
  record.pause_reason = String(reason || 'paused').trim();
  record.updated_at = new Date().toISOString();
  saveContinuationRecord(specAbs, record);
  return { ok: true, record };
}

export function resumeContinuation({ projectRoot = process.cwd(), specDir } = {}) {
  const root = resolve(projectRoot);
  const specAbs = resolvePipelineDir(root, specDir);
  const record = readContinuationRecord(specAbs);
  if (!record) return { ok: false, error: 'Continuation is not bound for this spec' };
  record.active = true;
  record.pause_reason = null;
  record.updated_at = new Date().toISOString();
  saveContinuationRecord(specAbs, record);
  return { ok: true, record };
}

export function buildHostInvocation(host, { specDir, stage, readyTaskIds = [] }) {
  const taskHint = readyTaskIds.length ? ` 优先继续独立就绪任务：${readyTaskIds.join(', ')}。` : '';
  const prompt = `继续执行已批准的 Loom 流水线（spec: ${specDir}，当前阶段: ${stage}）。读取 progress.md、当前阶段 handoff 与源码事实并持续推进至完成、遇到真实阻塞或到达人工审批门禁。${taskHint}`;
  if (host === 'claude-code') {
    return {
      executable: 'claude',
      args: ['-p', prompt, '--permission-mode', 'acceptEdits'],
      prompt,
    };
  }
  if (host === 'codex') {
    return { executable: 'codex', args: ['exec', prompt], prompt };
  }
  if (host === 'opencode') {
    return { executable: 'opencode', args: ['run', prompt], prompt };
  }
  return { executable: 'loom', args: ['run', '--spec-dir', specDir, '--context'], prompt };
}

/**
 * 规划下一次跨宿主接续动作（只读核对绑定状态与流水线门禁，绝不绕过人工审批）。
 */
export function planNextContinuationStep({ projectRoot = process.cwd(), specDir } = {}) {
  const root = resolve(projectRoot);
  const specAbs = resolvePipelineDir(root, specDir);
  const record = readContinuationRecord(specAbs);
  if (!record) {
    return { ok: false, action: 'stop', reason: '未绑定自治接续会话（先运行 loom continue bind）' };
  }
  if (!record.active) {
    return {
      ok: true,
      action: 'stop',
      reason: `接续已暂停：${record.pause_reason || 'paused'}`,
      record,
    };
  }
  const status = inspectContinuationStatus({ projectRoot: root, specDir: specAbs });
  if (!status.can_continue) {
    return {
      ok: true,
      action: 'stop',
      reason: status.stop_reason,
      stage: status.stage || null,
      is_gate: Boolean(status.is_gate),
      record,
    };
  }
  const invocation = buildHostInvocation(record.host, {
    specDir: record.spec_dir,
    stage: status.stage,
    readyTaskIds: status.ready_task_ids,
  });
  return {
    ok: true,
    action: 'continue',
    host: record.host,
    stage: status.stage,
    ready_task_ids: status.ready_task_ids,
    blocked_task_ids: status.blocked_task_ids,
    invocation,
    record,
  };
}
