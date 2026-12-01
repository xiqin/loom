import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { PipelineEngine } from './pipeline-engine.js';
import { resolvePipelineDir } from './spec-dir.js';
import { findReadyTaskIds } from './task-start.js';

export const CONTINUATION_TOOL = 'loom_manage_continuation';

function eventTimeMs(event) {
  const raw =
    event.created ?? event.data?.created ?? event.properties?.created ?? event.time?.created;
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return null;
  return raw < 1e12 ? raw * 1000 : raw;
}

// 仅检查已显式绑定的任务；普通停止检查绝不推进状态或代替人工审批。
function inspect(record) {
  const engine = new PipelineEngine(
    record.projectRoot,
    resolvePipelineDir(record.projectRoot, record.specDir)
  );
  const state = engine.store.read();
  if (!state) return { stop: '流水线未初始化' };
  if (
    state.metadata?.completed === true &&
    state.metadata.completed_stage === state.current_stage
  ) {
    return { stop: '流水线已完成' };
  }
  if (state.current_stage === 'failed') return { stop: '流水线失败' };
  if (state.failure_reason) {
    // recover 保留 failure_reason；只认可最近一次失败之后的正式恢复记录。
    const isRecovery = (entry) =>
      entry?.stage === 'failed' && entry.status === 'passed' && entry.recovery_from === 'failed';
    const lastFailureEvent = (state.stage_history || []).findLast(
      (entry) => entry?.status === 'failed' || isRecovery(entry)
    );
    if (!isRecovery(lastFailureEvent)) return { stop: '流水线失败' };
  }
  if (!engine.getSteps().some((step) => step.id === state.current_stage))
    return { stop: '未知阶段' };
  if (engine.isGate()) return { stop: '等待人工审批' };
  const handoff = engine.store.readHandoff(state.current_stage);
  if (handoff?.status === 'blocked' || handoff?.blocker) return { stop: '阶段存在真实阻塞' };
  const tasks = engine.store.readAllTasks();
  const blockedTaskIds = tasks
    .filter((task) => task.status !== 'done' && (task.status === 'blocked' || task.blocker))
    .map((task) => task.task_id);
  let readyTaskIds = [];
  if (blockedTaskIds.length > 0) {
    if (state.current_stage !== 'executing') return { stop: '任务存在真实阻塞' };
    try {
      readyTaskIds = findReadyTaskIds(engine.specDir, blockedTaskIds);
    } catch (error) {
      return { stop: `无法核实剩余任务的就绪状态：${error.message}` };
    }
    if (readyTaskIds.length === 0) return { stop: '任务存在真实阻塞且没有其他可启动任务' };
  }
  return {
    stage: state.current_stage,
    readyTaskIds,
    blockedTaskIds,
    progress: { stageHistory: state.stage_history, tasks, handoff },
  };
}

export function createContinuationControl(ctx, projectRootFor, cancelCompaction) {
  const records = new Map();
  const queues = new Map();
  const armed = new Set();
  const sending = new Map();
  const lastObservedProgress = new Map();
  let closed = false;
  let enabled = false;
  const root = resolve(ctx.location?.directory || '.');
  const key = (sessionID) => `loom.continuation.v1:${sessionID}`;
  const log = (text) => console.log(`[loom] ${text}`);

  function serial(sessionID, operation) {
    const previous = queues.get(sessionID) || Promise.resolve();
    const next = previous.catch(() => {}).then(operation);
    queues.set(sessionID, next);
    void next
      .finally(() => {
        if (queues.get(sessionID) === next) queues.delete(sessionID);
      })
      .catch(() => {});
    return next;
  }

  async function read(sessionID) {
    if (records.has(sessionID)) return records.get(sessionID);
    const stored = await ctx.storage?.get?.(key(sessionID));
    if (!stored) return null;
    if (
      stored.version !== 1 ||
      stored.sessionID !== sessionID ||
      typeof stored.projectRoot !== 'string' ||
      resolve(stored.projectRoot) !== root ||
      typeof stored.specDir !== 'string' ||
      typeof stored.active !== 'boolean' ||
      typeof stored.boundAt !== 'number' ||
      !Number.isFinite(stored.boundAt) ||
      (stored.lastSeq !== undefined && !Number.isFinite(stored.lastSeq))
    )
      throw new Error('接续记录无效或不属于当前目录');
    resolvePipelineDir(root, stored.specDir);
    const record = { ...stored };
    // 解除旧版本仅因配额产生的暂停，唤起仍须经过本轮执行事件和完成检查。
    if (
      !record.active &&
      record.reason === '自动接续次数已达上限' &&
      Number.isInteger(record.limit) &&
      record.limit > 0 &&
      record.used === record.limit
    ) {
      record.active = true;
      record.reason = null;
    }
    delete record.used;
    delete record.limit;
    records.set(sessionID, record);
    return record;
  }

  async function save(record) {
    try {
      await ctx.storage.set(key(record.sessionID), record);
    } catch (error) {
      record.active = false;
      armed.delete(record.sessionID);
      throw error;
    }
    records.set(record.sessionID, record);
  }

  async function pause(sessionID, reason) {
    armed.delete(sessionID);
    lastObservedProgress.delete(sessionID);
    cancelCompaction(sessionID);
    const record = await read(sessionID);
    if (!record) return;
    record.active = false;
    record.reason = reason;
    await save(record);
    log(`接续已暂停：${reason}（${sessionID}）`);
  }

  async function ownsSession(sessionID, directory) {
    if (typeof ctx.session?.get !== 'function') return false;
    if (directory && resolve(directory) !== root) return false;
    const session = await ctx.session.get({ sessionID });
    return (
      typeof session?.location?.directory === 'string' &&
      resolve(session.location.directory) === root
    );
  }

  async function send(record) {
    if (closed || !record.active) return;
    const status = inspect(record);
    if (status.stop) return pause(record.sessionID, status.stop);
    const fingerprint = progressFingerprint(status);
    const noRecordedProgress = lastObservedProgress.get(record.sessionID) === fingerprint;
    lastObservedProgress.set(record.sessionID, fingerprint);
    const text = continuationText(record, status, noRecordedProgress);
    sending.set(record.sessionID, text);
    try {
      await ctx.session.prompt({ sessionID: record.sessionID, text, delivery: 'queue' });
    } catch (error) {
      await pause(record.sessionID, `接续提示发送失败：${error?.message || error}`);
    } finally {
      sending.delete(record.sessionID);
    }
  }

  async function manage(input, context) {
    if (closed || !enabled) throw new Error('插件已停止或接续能力不可用');
    const sessionID = context?.sessionID;
    if (!sessionID) throw new Error('宿主没有提供 sessionID');
    if (!(await ownsSession(sessionID, context.directory || context.location?.directory))) {
      throw new Error('会话目录与插件实例不一致，拒绝绑定');
    }
    return serial(sessionID, async () => {
      if (closed) throw new Error('插件已停止');
      let record = await read(sessionID);
      if (input.action === 'status') return record || { active: false, reason: '会话未绑定' };
      if (input.action === 'pause') {
        await pause(sessionID, input.reason || '执行者报告暂停或等待用户');
        return record || { active: false, reason: '会话未绑定' };
      }
      if (input.action !== 'bind' && input.action !== 'resume') throw new Error('未知接续操作');
      const projectRoot = resolve(await projectRootFor(ctx, context, sessionID));
      const specDir = resolvePipelineDir(projectRoot, input.spec_dir);
      if (projectRoot !== root) throw new Error('拒绝跨目录绑定');
      if (record && record.specDir !== specDir)
        throw new Error('当前会话已绑定其他任务，请使用新会话');
      if (!record) {
        if (input.action !== 'bind') throw new Error('请先绑定已获用户批准的任务');
        record = {
          version: 1,
          sessionID,
          projectRoot,
          specDir,
          active: true,
          boundAt: Date.now(),
        };
      } else if (!record.active && input.action === 'bind') {
        throw new Error('绑定已暂停；核对真实用户授权后显式 resume，不能以重复绑定恢复');
      }
      const status = inspect(record);
      if (status.stop) throw new Error(`不能开启接续：${status.stop}`);
      record.active = true;
      record.reason = null;
      record.boundAt = Date.now();
      await save(record);
      armed.add(sessionID);
      return record;
    });
  }

  async function register() {
    if (typeof ctx.tool?.transform !== 'function') return;
    // 缺失这些能力时不静默降级成不受控的内存重试。
    if (
      typeof ctx.storage?.get !== 'function' ||
      typeof ctx.storage?.set !== 'function' ||
      typeof ctx.session?.get !== 'function' ||
      typeof ctx.session?.prompt !== 'function' ||
      typeof ctx.session?.hook !== 'function' ||
      typeof ctx.event?.subscribe !== 'function'
    )
      return;
    await ctx.session.hook('prompt', async (event) => {
      if (
        closed ||
        (sending.has(event.sessionID) && sending.get(event.sessionID) === event.prompt?.text)
      )
        return;
      // 新输入可能取消或改变目标，先同步撤销本轮资格，再持久化暂停。
      armed.delete(event.sessionID);
      cancelCompaction(event.sessionID);
      const record = records.get(event.sessionID);
      if (record) record.active = false;
      await serial(event.sessionID, () =>
        pause(event.sessionID, '收到新的用户输入，需重新核对授权')
      );
    });
    await ctx.tool.transform((editor) =>
      editor.add({
        name: CONTINUATION_TOOL,
        description:
          '在用户批准当前计划后，将会话绑定到该任务并开启自动接续。遇到真实阻塞、等待用户或停止执行时调用 pause。新用户输入会暂停接续，核对授权后可 resume。人工审批仍由用户决定。',
        input: {
          type: 'object',
          properties: {
            action: { type: 'string', enum: ['bind', 'pause', 'resume', 'status'] },
            spec_dir: { type: 'string', description: '绑定或恢复必填，specs/<name> 或 qa/<name>' },
            reason: { type: 'string', description: '暂停原因，包括真实阻塞、等待用户或取消' },
          },
          required: ['action'],
          additionalProperties: false,
        },
        execute: async (input, context) => {
          try {
            return { content: JSON.stringify(await manage(input, context)) };
          } catch (error) {
            return { content: `接续控制失败：${error?.message || error}` };
          }
        },
      })
    );
    enabled = true;
  }

  async function onEvent(event, directory) {
    if (!enabled) return;
    const data = event?.data || event?.properties || {};
    const sessionID = data.sessionID;
    if (
      !sessionID ||
      ![
        'session.execution.started',
        'session.execution.succeeded',
        'session.execution.failed',
        'session.execution.interrupted',
      ].includes(event.type)
    )
      return;
    await serial(sessionID, async () => {
      if (closed || !(await ownsSession(sessionID, directory))) return;
      const record = await read(sessionID);
      if (!record) return;
      const time = eventTimeMs(event);
      if (time != null && time < record.boundAt) return;
      const seq = event.durable?.seq;
      if (typeof seq === 'number' && Number.isFinite(seq)) {
        if (typeof record.lastSeq === 'number' && seq <= record.lastSeq) return;
        record.lastSeq = seq;
      }
      if (
        event.type === 'session.execution.failed' ||
        event.type === 'session.execution.interrupted'
      ) {
        await pause(sessionID, `宿主执行结束：${event.type} ${data.reason || ''}`);
        return;
      }
      if (!record.active) return;
      if (event.type === 'session.execution.started') {
        armed.add(sessionID);
        await save(record);
        return;
      }
      const eligible = armed.delete(sessionID);
      // 投递前保存事件进度，避免重载后重放并重复接续。
      await save(record);
      if (!eligible) return;
      await send(record);
    });
  }

  async function checkCompactionTarget(sessionID, gate) {
    return serial(sessionID, async () => {
      if (closed) throw new Error('插件已停止');
      if (typeof ctx.session?.get === 'function' && !(await ownsSession(sessionID))) {
        throw new Error('会话已离开当前目录');
      }
      const record = await read(sessionID);
      if (!record) return;
      if (record.specDir !== gate.specDir || record.projectRoot !== gate.projectRoot) {
        throw new Error('压缩目标不是当前会话绑定的任务');
      }
      if (!record.active) {
        throw new Error('自动接续已暂停，请先核对用户授权并恢复');
      }
    });
  }

  return {
    register,
    onEvent,
    checkCompactionTarget,
    close() {
      closed = true;
      enabled = false;
      armed.clear();
      lastObservedProgress.clear();
    },
  };
}

function progressFingerprint({ stage, readyTaskIds, blockedTaskIds, progress }) {
  const { stageHistory, tasks, handoff } = progress;
  const lastStage = stageHistory?.at(-1);
  const checkpoint = [
    stage,
    [lastStage?.stage, lastStage?.status, lastStage?.reason],
    tasks.map(({ task_id, status, blocker, last_reviewer_result }) => [
      task_id,
      status,
      blocker,
      last_reviewer_result?.verdict ?? last_reviewer_result,
    ]),
    [handoff?.status, handoff?.summary, handoff?.artifact_fingerprints],
    readyTaskIds,
    blockedTaskIds,
  ];
  return createHash('sha256').update(JSON.stringify(checkpoint)).digest('hex');
}

function continuationText(record, { stage, readyTaskIds, blockedTaskIds }, noRecordedProgress) {
  const lines = [
    `Loom 完成检查：已绑定任务 ${record.specDir} 的流水线仍停在 ${stage}，尚未完成。请继续执行已批准范围内的剩余任务、回归和收尾。`,
    '读取 pipeline.state.json、progress.md 和当前阶段技能，以落盘状态核对进度。',
  ];
  if (readyTaskIds.length) {
    lines.push(
      `可启动的独立任务：${readyTaskIds.join('、')}。按任务依赖和归属校验逐项启动。受阻任务：${blockedTaskIds.join('、')}；依赖这些任务的工作保持等待。`
    );
  }
  if (noRecordedProgress) {
    lines.push(
      '阶段、任务状态与交接证据尚未显示新的进展。先核对本轮代码变化和最近一次实际验证。有新证据就按它继续；若同一失败再次出现，先缩小复现并定位根因，再修复或重拆任务。'
    );
  }
  lines.push(
    `遇到阶段级阻塞、当前阶段已无可执行任务、等待授权或取消时，先调用 ${CONTINUATION_TOOL} 的 pause 并说明原因。`
  );
  return lines.join('\n');
}
