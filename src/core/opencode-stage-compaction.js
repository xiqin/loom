/**
 * OpenCode 阶段压缩协调。
 *
 * 宿主压缩发生在当前回合结束之后。这里只负责：
 *   1. 推进前预检（probe，不写阶段）
 *   2. 判断压缩完成/失败事件是否属于这次请求
 *   3. 在见证完成事件后才推进
 * 工具返回、handoff 和调用方声明都不是压缩证明。
 */

import { resolve } from 'node:path';
import { PipelineEngine } from './pipeline-engine.js';
import { SpecLock } from './lock.js';
import { resolvePipelineDir } from './spec-dir.js';
import { STAGE_COMPACTION_TOOL } from './compression-guidance.js';

const CLOCK_SKEW_MS = 2000;

export function eventTimeMs(event) {
  const raw = event?.created ?? event?.data?.created ?? event?.properties?.created ?? event?.time?.created;
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return null;
  return raw < 1e12 ? raw * 1000 : raw;
}

function eventData(event) {
  if (event?.data && typeof event.data === 'object') return event.data;
  if (event?.properties && typeof event.properties === 'object') return event.properties;
  return {};
}

function errorDetail(error) {
  if (!error) return '未知错误';
  if (typeof error === 'string') return error;
  if (typeof error.message === 'string' && error.message.trim()) return error.message;
  return '宿主返回了失败状态';
}

/**
 * 压缩事件是否对得上这次请求。
 * 缺少时间戳时接受该事件，避免宿主省略 created 时永远无法推进。
 * @returns {'ignore' | 'complete' | 'fail'}
 */
export function classifyCompactionEvent(event, record) {
  if (!record || !event?.type) return 'ignore';
  if (event.type !== 'session.compaction.ended' && event.type !== 'session.compaction.failed') return 'ignore';
  const data = eventData(event);
  if (data.sessionID !== record.sessionID) return 'ignore';
  if (record.compactID && data.inputID && data.inputID !== record.compactID) return 'ignore';
  const when = eventTimeMs(event);
  if (when != null && when + CLOCK_SKEW_MS < record.requestedAt) return 'ignore';
  return event.type === 'session.compaction.failed' ? 'fail' : 'complete';
}

export function inspectClosedStageCompression(projectRoot, specDir) {
  const root = resolve(projectRoot);
  const abs = resolvePipelineDir(root, specDir);
  const engine = new PipelineEngine(root, abs);
  const ctx = engine.getStageContext();
  if (!ctx) return { ok: false, message: '流水线未初始化，不能请求压缩。' };

  const stage = ctx.current_stage;
  const step = engine.getSteps().find((item) => item.id === stage);
  const requires = Boolean(step?.outputs?.includes(`handoffs/${stage}.json`));
  if (!requires) {
    return {
      ok: false,
      message: `阶段 ${stage} 不要求宿主压缩。请直接推进，不要调用 ${STAGE_COMPACTION_TOOL}。`,
    };
  }
  if (!engine.nextStep(stage)) {
    return {
      ok: false,
      message: `阶段 ${stage} 没有下一步。终止阶段不通过 ${STAGE_COMPACTION_TOOL} 推进。`,
    };
  }

  const preview = engine.advance({ compressionConfirmed: false, probe: true });
  if (!preview.compression_required || preview.ok) {
    const reason = preview.error || preview.hint || '阶段产物尚未满足压缩前条件';
    return { ok: false, message: `还不能请求压缩：${reason}` };
  }
  return { ok: true, specDir: abs, stage, projectRoot: root, message: null };
}

export async function advanceWitnessedStage(record) {
  const lock = new SpecLock(record.specDir);
  const held = await lock.acquireWithRetry();
  if (!held.acquired) {
    return { ok: false, error: `spec 正被 PID ${held.pid} 锁定，压缩已完成但没有推进。` };
  }
  try {
    const engine = new PipelineEngine(record.projectRoot, record.specDir);
    const current = engine.currentStage();
    if (current !== record.stage) {
      return {
        ok: false,
        error: `当前阶段已是 ${current}，与请求压缩时的 ${record.stage} 不一致，拒绝推进。`,
      };
    }
    return engine.advance({ compressionConfirmed: true });
  } finally {
    lock.release();
  }
}

export function failureText(record, event) {
  return `宿主原生压缩失败，流水线仍停在 ${record.stage}。不要伪造 compression_confirmed。${errorDetail(eventData(event).error)}`;
}

export function continuationText(record, advance) {
  if (!advance?.ok) {
    return `宿主原生压缩已完成，但流水线没有从 ${record.stage} 推进：${advance?.error || '未知错误'}。不要把 compression_confirmed 伪造成真。请按错误补齐事实；若门禁仍要求压缩，再调用 ${STAGE_COMPACTION_TOOL}。`;
  }
  const from = advance.from || record.stage;
  const dest = advance.to || advance.stage || '下一阶段';
  if (advance.retry) {
    return `宿主原生压缩已完成，流水线已从 ${from} 回流到 ${dest}。不要再次压缩，不要设置 compression_confirmed。请按回流原因继续：${advance.reason || ''}`;
  }
  if (advance.complete) {
    return `宿主原生压缩已完成，阶段 ${from} 已结束。不要再次压缩，不要设置 compression_confirmed。`;
  }
  return `宿主原生压缩已完成，流水线已从 ${from} 推进到 ${dest}。不要再次压缩，不要设置 compression_confirmed。请读取当前阶段技能和 handoff，继续执行 ${dest}。`;
}

export function acceptedCompactionText(stage) {
  return `已请求宿主原生压缩（阶段 ${stage}）。压缩在本回合结束后才执行，现在还没有发生。立刻结束本回合：不要再调用工具，不要调用 loom_advance_pipeline，不要把 compression_confirmed 设为真。压缩完成事件出现后，插件会推进流水线并继续下一阶段。`;
}
