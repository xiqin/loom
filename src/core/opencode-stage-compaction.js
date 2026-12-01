import { resolve } from 'node:path';
import { PipelineEngine } from './pipeline-engine.js';
import { SpecLock } from './lock.js';
import { resolveHandoffWorktree, resolvePipelineDir } from './spec-dir.js';
import { PipelineStateStore } from './state-store.js';

function resolveCompactionWorktree(projectRoot, specDir) {
  const handoff = new PipelineStateStore(specDir, { projectRoot }).readHandoff('git-worktree');
  return resolveHandoffWorktree(projectRoot, handoff);
}

export function inspectClosedStageCompression(projectRoot, specDir) {
  const root = resolve(projectRoot);
  const abs = resolvePipelineDir(root, specDir);
  let worktreeRoot;
  try {
    worktreeRoot = resolveCompactionWorktree(root, abs);
  } catch (error) {
    return { ok: false, message: error.message };
  }
  const engine = new PipelineEngine(root, abs, { worktreeRoot });
  const ctx = engine.getStageContext();
  if (!ctx) return { ok: false, message: '流水线未初始化，不能请求压缩。' };

  const stage = ctx.current_stage;
  const step = engine.getSteps().find((item) => item.id === stage);
  if (!step?.outputs?.includes(`handoffs/${stage}.json`)) {
    return {
      ok: false,
      message: `阶段 ${stage} 没有阶段交接，使用普通流水线推进入口。`,
    };
  }
  if (!engine.nextStep(stage)) {
    return {
      ok: false,
      message: `阶段 ${stage} 没有下一步，使用普通流水线推进入口完成该阶段。`,
    };
  }

  const preview = engine.advance({ probe: true });
  if (!preview.ok && !preview.retry) {
    const reason = preview.error || preview.hint || '阶段产物尚未满足推进条件';
    return { ok: false, message: `当前阶段不能推进：${reason}` };
  }
  return { ok: true, specDir: abs, stage, projectRoot: root, worktreeRoot, message: null };
}

export async function advanceClosedStage(gate, operation) {
  const lock = new SpecLock(gate.specDir);
  const held = await lock.acquireWithRetry();
  if (!held.acquired) {
    return { ok: false, error: `spec 正被 PID ${held.pid} 锁定。` };
  }
  try {
    if (operation.cancelled) return { ok: false, error: '本次阶段推进已取消。' };
    let worktreeRoot;
    try {
      worktreeRoot = resolveCompactionWorktree(gate.projectRoot, gate.specDir);
    } catch (error) {
      return { ok: false, error: error.message };
    }
    if (worktreeRoot !== gate.worktreeRoot) {
      return { ok: false, error: '工作树交接已改变，请重新核对当前阶段。' };
    }
    const engine = new PipelineEngine(gate.projectRoot, gate.specDir, { worktreeRoot });
    const current = engine.currentStage();
    if (current !== gate.stage) {
      return {
        ok: false,
        error: `当前阶段已是 ${current}，与预检阶段 ${gate.stage} 不一致。`,
      };
    }
    return engine.advance();
  } finally {
    lock.release();
  }
}
