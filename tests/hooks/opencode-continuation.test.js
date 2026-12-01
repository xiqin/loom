import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import plugin from '../../plugin.mjs';
import { PipelineEngine } from '../../src/core/pipeline-engine.js';
import { SpecLock } from '../../src/core/lock.js';

const roots = [];
const cleanups = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function project() {
  const root = mkdtempSync(join(tmpdir(), 'loom-continuation-'));
  roots.push(root);
  mkdirSync(join(root, '.loom', 'memory'), { recursive: true });
  writeFileSync(join(root, '.loom', 'memory', 'constitution.md'), '# 测试约束');
  writeFileSync(join(root, 'package.json'), '{}');
  writeFileSync(
    join(root, '.loom', 'workflow.yaml'),
    `
defaults:
  pipeline_type: feature
pipelines:
  feature:
    steps:
      - id: planning
        next: executing
        outputs: [plan.md, handoffs/planning.json]
      - id: executing
        next: approval
        outputs: []
      - id: approval
        gate: human-approval
        next: finishing
        outputs: []
      - id: finishing
        outputs: []
`
  );
  const specDir = join(root, 'specs', 'demo');
  mkdirSync(specDir, { recursive: true });
  const engine = new PipelineEngine(root, specDir);
  engine.initialize('feature');
  writeFileSync(join(specDir, 'plan.md'), '# 已批准计划');
  engine.store.writeStageHandoff('planning', { status: 'done', summary: '计划已准备' });
  return { root, engine, specDir };
}

function declareTasks(specDir, declarations) {
  mkdirSync(join(specDir, 'tasks'), { recursive: true });
  for (const [id, owns, dependencies] of declarations) {
    writeFileSync(
      join(specDir, 'tasks', `${id}.md`),
      `---\nowns: ${JSON.stringify(owns)}\ndepends_on: ${JSON.stringify(dependencies)}\n---\n# ${id}\n`
    );
  }
}

// 仅替换宿主 API（真实宿主提示会调用付费模型）；流水线和插件存储均实际落盘。
async function host(root, overrides = {}) {
  const tools = [];
  const hooks = new Map();
  const queue = [];
  let wake;
  let sequence = 0;
  const storagePath = join(root, 'plugin-storage.json');
  const storage = {
    async get(key) {
      return existsSync(storagePath)
        ? JSON.parse(readFileSync(storagePath, 'utf8'))[key]
        : undefined;
    },
    async set(key, value) {
      const values = existsSync(storagePath) ? JSON.parse(readFileSync(storagePath, 'utf8')) : {};
      values[key] = value;
      writeFileSync(storagePath, JSON.stringify(values));
    },
  };
  const ctx = {
    location: { directory: root, project: { directory: root } },
    options: { packageDir: join(root, 'absent-package') },
    storage,
    tool: {
      transform(register) {
        register({
          add(tool) {
            tools.push(tool);
          },
        });
      },
    },
    session: {
      get: vi.fn(async () => ({ location: { directory: root } })),
      compact: vi.fn(async () => ({ id: 'msg_compact' })),
      prompt: vi.fn(async (input) => {
        await hooks.get('prompt')?.({ sessionID: input.sessionID, prompt: { text: input.text } });
      }),
      async hook(name, callback) {
        hooks.set(name, callback);
      },
      ...overrides,
    },
    event: {
      subscribe({ signal }) {
        return (async function* () {
          const stop = () => wake?.();
          signal.addEventListener('abort', stop, { once: true });
          try {
            while (!signal.aborted) {
              if (!queue.length)
                await new Promise((resolve) => {
                  wake = resolve;
                });
              while (queue.length && !signal.aborted) {
                const item = queue.shift();
                if (item.error) {
                  item.done();
                  throw item.error;
                }
                yield item.event;
                item.done();
              }
            }
          } finally {
            signal.removeEventListener('abort', stop);
          }
        })();
      },
    },
  };
  const cleanup = await plugin.setup(ctx);
  cleanups.push(cleanup);
  const manage = tools.find((tool) => tool.name === 'loom_manage_continuation');
  const compact = tools.find((tool) => tool.name === 'loom_compact_closed_stage');
  function event(type, extra = {}) {
    const seq = ++sequence;
    return {
      id: `event_${seq}`,
      created: Date.now(),
      type,
      durable: { seq },
      location: { directory: root },
      data: { sessionID: 'ses_test' },
      ...extra,
    };
  }
  function emit(value) {
    return new Promise((done) => {
      queue.push({ event: value, done });
      wake?.();
    });
  }
  async function control(action, extra = {}) {
    expect(manage, '接续控制工具应已注册').toBeDefined();
    const result = await manage.execute(
      { action, spec_dir: 'specs/demo', ...extra },
      { sessionID: 'ses_test', directory: root }
    );
    return result.content.startsWith('{') ? JSON.parse(result.content) : result.content;
  }
  return {
    ctx,
    control,
    advanceAndCompact(specDir = 'specs/demo') {
      return compact.execute({ spec_dir: specDir }, { sessionID: 'ses_test', directory: root });
    },
    cleanup,
    storagePath,
    event,
    emit,
    tools,
    disconnect() {
      return new Promise((done) => {
        queue.push({ error: new Error('事件流断开'), done });
        wake?.();
      });
    },
    prompt: ctx.session.prompt,
    async user(text) {
      await hooks.get('prompt')({ sessionID: 'ses_test', prompt: { text } });
    },
    async run() {
      await emit(event('session.execution.started'));
      await emit(event('session.execution.succeeded'));
    },
  };
}

describe('OpenCode 普通回合结束后的自动接续', () => {
  it('已绑定且未完成时接续，提示真实阶段，但不直接推进或写完成标志', async () => {
    const p = project();
    p.engine.store.transition('executing');
    const before = readFileSync(p.engine.store.statePath, 'utf8');
    const h = await host(p.root);
    expect(await h.control('bind')).toMatchObject({ active: true });
    await h.emit(h.event('session.execution.succeeded'));
    expect(h.prompt).toHaveBeenCalledTimes(1);
    expect(h.prompt.mock.calls[0][0]).toMatchObject({ sessionID: 'ses_test', delivery: 'queue' });
    expect(h.prompt.mock.calls[0][0].text).toContain('仍停在 executing');
    expect(h.prompt.mock.calls[0][0].text).toContain('请继续执行已批准范围内');
    expect(readFileSync(p.engine.store.statePath, 'utf8')).toBe(before);
    expect(await h.control('status')).toMatchObject({ active: true });
  });

  it('未绑定的会话不扫描历史任务，不接续', async () => {
    const p = project();
    const h = await host(p.root);
    await h.run();
    expect(h.prompt).not.toHaveBeenCalled();
    expect(existsSync(h.storagePath)).toBe(false);
  });

  it('真实终止阶段完成后不接续', async () => {
    const p = project();
    const h = await host(p.root);
    await h.control('bind');
    p.engine.store.transition('finishing');
    p.engine.store.completeCurrentStage();
    await h.run();
    expect(h.prompt).not.toHaveBeenCalled();
    expect(await h.control('status')).toMatchObject({ active: false, reason: '流水线已完成' });
  });

  it('旧阶段的完成标记不能隐藏当前阶段的剩余任务', async () => {
    const p = project();
    p.engine.store.updateMetadata({ completed: true, completed_stage: 'other-stage' });
    const h = await host(p.root);
    await h.control('bind');
    await h.run();
    expect(h.prompt).toHaveBeenCalledTimes(1);
  });

  it.each(['恢复后的失败记录', '已完成任务的阻塞记录', '两个历史记录同时存在'])(
    '%s 不阻止恢复接续',
    async (kind) => {
      const p = project();
      const h = await host(p.root);
      await h.control('bind');
      await h.run();
      await h.control('pause');
      if (kind !== '已完成任务的阻塞记录') {
        expect(p.engine.markFailed('历史失败').ok).toBe(true);
        expect(await h.control('resume')).toContain('流水线失败');
        expect(p.engine.recover('planning').ok).toBe(true);
        p.engine.store.transition('finishing');
      }
      if (kind !== '恢复后的失败记录') {
        p.engine.store.updateTask('T1', { status: 'blocked', blocker: '历史阻塞' });
        p.engine.store.updateTask('T1', { status: 'done' });
      }
      const pipeline = readFileSync(p.engine.store.statePath, 'utf8');
      const tasks = p.engine.store.readAllTasks();
      expect(await h.control('resume')).toMatchObject({ active: true });
      await h.run();
      expect(h.prompt).toHaveBeenCalledTimes(2);
      expect(await h.control('status')).toMatchObject({ active: true });
      expect(readFileSync(p.engine.store.statePath, 'utf8')).toBe(pipeline);
      expect(p.engine.store.readAllTasks()).toEqual(tasks);
    }
  );

  it('后来失败且没有对应恢复记录时，旧的恢复记录不能解除失败门禁', async () => {
    const p = project();
    const h = await host(p.root);
    await h.control('bind');
    expect(p.engine.markFailed('第一次失败').ok).toBe(true);
    expect(p.engine.recover('planning').ok).toBe(true);
    expect(p.engine.markFailed('再次失败').ok).toBe(true);
    // 模拟未通过 recover 离开 failed 的不一致状态。
    p.engine.store.transition('planning');
    await h.run();
    expect(h.prompt).not.toHaveBeenCalled();
    expect(await h.control('status')).toMatchObject({
      active: false,
      reason: '流水线失败',
    });
    expect(await h.control('resume')).toContain('流水线失败');
  });

  it.each(['approval', 'blocked-task', 'task-blocker', 'blocked-handoff', 'failed'])(
    '%s 时暂停且不接续',
    async (kind) => {
      const p = project();
      const h = await host(p.root);
      await h.control('bind');
      if (kind === 'approval') p.engine.store.transition('approval');
      if (kind === 'blocked-task') p.engine.store.updateTask('T1', { status: 'blocked' });
      if (kind === 'task-blocker')
        p.engine.store.updateTask('T1', { status: 'pending', blocker: '需要服务重启授权' });
      if (kind === 'blocked-handoff')
        p.engine.store.writeStageHandoff('planning', { status: 'blocked', summary: '缺外部权限' });
      if (kind === 'failed') p.engine.store.fail('真实失败');
      await h.run();
      expect(h.prompt).not.toHaveBeenCalled();
      expect(await h.control('status')).toMatchObject({ active: false });
    }
  );

  it('执行阶段局部受阻后继续独立任务，全部剩余任务受阻时暂停', async () => {
    const p = project();
    p.engine.store.transition('executing');
    declareTasks(p.specDir, [
      ['T1', ['src/a.js'], []],
      ['T2', ['src/b.js'], []],
      ['T3', ['src/c.js'], ['T1']],
    ]);
    const h = await host(p.root);
    await h.control('bind');
    p.engine.store.updateTask('T1', { status: 'blocked', blocker: '等待上游行为约定' });
    const before = p.engine.store.readAllTasks();

    await h.run();
    expect(h.prompt).toHaveBeenCalledTimes(1);
    const { text } = h.prompt.mock.calls[0][0];
    expect(text).toContain('可启动的独立任务：T2。');
    expect(text).toContain('受阻任务：T1；依赖这些任务的工作保持等待。');
    expect(text).not.toContain('T3');
    expect((await h.control('status')).active).toBe(true);
    expect(p.engine.store.readAllTasks()).toEqual(before);
    expect(() => p.engine.store.updateTask('T3', { status: 'executing' })).toThrow(/T1.*blocked/);
    expect(p.engine.store.updateTask('T2', { status: 'executing' }).status).toBe('executing');
    p.engine.store.updateTask('T2', { status: 'done' });

    await h.run();
    expect(h.prompt).toHaveBeenCalledTimes(1);
    expect(await h.control('status')).toMatchObject({
      active: false,
      reason: '任务存在真实阻塞且没有其他可启动任务',
    });
  });

  it('独立任务与正在审查的任务归属冲突时暂停接续', async () => {
    const p = project();
    p.engine.store.transition('executing');
    declareTasks(p.specDir, [
      ['T1', ['src/a.js'], []],
      ['T2', ['src/shared.js'], []],
      ['T3', ['src/shared.js'], []],
    ]);
    const h = await host(p.root);
    await h.control('bind');
    p.engine.store.updateTask('T1', { status: 'blocked' });
    p.engine.store.updateTask('T3', { status: 'reviewing' });

    await h.run();
    expect(h.prompt).not.toHaveBeenCalled();
    expect(await h.control('status')).toMatchObject({
      active: false,
      reason: '任务存在真实阻塞且没有其他可启动任务',
    });
  });

  it('执行阶段 handoff 阻塞时暂停，即使另有独立任务可启动', async () => {
    const p = project();
    p.engine.store.transition('executing');
    declareTasks(p.specDir, [
      ['T1', ['src/a.js'], []],
      ['T2', ['src/b.js'], []],
    ]);
    const h = await host(p.root);
    await h.control('bind');
    p.engine.store.updateTask('T1', { status: 'blocked' });
    p.engine.store.writeStageHandoff('executing', { status: 'blocked', summary: '等待统一授权' });

    await h.run();
    expect(h.prompt).not.toHaveBeenCalled();
    expect(await h.control('status')).toMatchObject({
      active: false,
      reason: '阶段存在真实阻塞',
    });
  });

  it.each(['session.execution.interrupted', 'session.execution.failed'])(
    '%s 后正常事件也不能恢复',
    async (type) => {
      const p = project();
      const h = await host(p.root);
      await h.control('bind');
      await h.emit(h.event(type, { data: { sessionID: 'ses_test', reason: 'user' } }));
      await h.run();
      expect(h.prompt).not.toHaveBeenCalled();
      expect(await h.control('status')).toMatchObject({ active: false });
    }
  );

  it('重复、陈旧和跨轮重放事件不重复发送接续', async () => {
    const p = project();
    const h = await host(p.root);
    await h.control('bind');
    const start = h.event('session.execution.started');
    const end = h.event('session.execution.succeeded');
    await h.emit(start);
    await h.emit(end);
    await h.emit(end);
    await h.emit(start);
    await h.emit(h.event('session.execution.succeeded', { created: Date.now() - 60000 }));
    expect(h.prompt).toHaveBeenCalledTimes(1);
    await h.run();
    expect(h.prompt).toHaveBeenCalledTimes(2);
  });

  it('持续接续超过旧上限，工具和落盘记录均没有次数配置', async () => {
    const p = project();
    const h = await host(p.root);
    const tool = h.tools.find((item) => item.name === 'loom_manage_continuation');
    expect(tool.input.properties).not.toHaveProperty('max_continuations');
    await h.control('bind');
    for (let index = 0; index < 25; index += 1) await h.run();
    expect(h.prompt).toHaveBeenCalledTimes(25);
    const status = await h.control('status');
    expect(status).toMatchObject({ active: true });
    expect(status).not.toHaveProperty('used');
    expect(status).not.toHaveProperty('limit');
    const records = JSON.parse(readFileSync(h.storagePath, 'utf8'));
    expect(records['loom.continuation.v1:ses_test']).toEqual(status);
  });

  it('同一进展记录建议诊断而不暂停，交接证据更新后恢复普通提示', async () => {
    const p = project();
    const h = await host(p.root);
    await h.control('bind');
    const noProgressHint = '阶段、任务状态与交接证据尚未显示新的进展';
    await h.run();
    expect(h.prompt.mock.lastCall[0].text).not.toContain(noProgressHint);

    p.engine.store.writeStageHandoff('planning', { status: 'done', summary: '计划已准备' });
    await h.run();
    expect(h.prompt.mock.lastCall[0].text).toContain(noProgressHint);
    expect(h.prompt.mock.lastCall[0].text).toContain('缩小复现并定位根因');
    expect(await h.control('status')).toMatchObject({ active: true });

    writeFileSync(join(p.specDir, 'test-report.md'), '已验证的新行为');
    p.engine.store.writeStageHandoff('planning', {
      status: 'done',
      summary: '计划已准备',
      artifacts: ['test-report.md'],
    });
    await h.run();
    expect(h.prompt).toHaveBeenCalledTimes(3);
    expect(h.prompt.mock.lastCall[0].text).not.toContain(noProgressHint);
  });

  it('插件重载不接续已处理事件，新的执行正常接续', async () => {
    const p = project();
    const first = await host(p.root);
    await first.control('bind');
    const start = first.event('session.execution.started');
    const end = first.event('session.execution.succeeded');
    await first.emit(start);
    await first.emit(end);
    first.cleanup();

    const next = await host(p.root);
    await next.emit(start);
    await next.emit(end);
    await next.emit(first.event('session.execution.succeeded'));
    expect(next.prompt).not.toHaveBeenCalled();
    await next.emit(first.event('session.execution.started'));
    await next.emit(first.event('session.execution.succeeded'));
    expect(next.prompt).toHaveBeenCalledTimes(1);
    expect(await next.control('status')).toMatchObject({ active: true });
  });

  it.each([
    ['旧额度用尽', '自动接续次数已达上限', true],
    ['用户暂停', '用户要求暂停', false],
  ])('%s的旧绑定在新回合按实际暂停状态接续', async (_kind, reason, active) => {
    const p = project();
    const first = await host(p.root);
    await first.control('bind');
    const oldStart = first.event('session.execution.started');
    const oldEnd = first.event('session.execution.succeeded');
    await first.emit(oldStart);
    await first.emit(oldEnd);
    first.cleanup();
    const records = JSON.parse(readFileSync(first.storagePath, 'utf8'));
    const oldRecord = records['loom.continuation.v1:ses_test'];
    Object.assign(oldRecord, {
      active: false,
      reason,
      used: 5,
      limit: 5,
    });
    writeFileSync(first.storagePath, JSON.stringify(records));

    const next = await host(p.root);
    await next.emit(oldStart);
    await next.emit(oldEnd);
    await next.emit(first.event('session.execution.succeeded'));
    expect(next.prompt).not.toHaveBeenCalled();

    await next.emit(first.event('session.execution.started'));
    await next.emit(first.event('session.execution.succeeded'));
    expect(next.prompt).toHaveBeenCalledTimes(active ? 1 : 0);
    const status = await next.control('status');
    expect(status).toMatchObject({ active, reason: active ? null : reason });
    expect(status).not.toHaveProperty('used');
    expect(status).not.toHaveProperty('limit');
    if (active) {
      const migrated = JSON.parse(readFileSync(first.storagePath, 'utf8'));
      expect(migrated['loom.continuation.v1:ses_test']).toEqual(status);
    }
  });

  it('新用户输入暂停旧授权，显式恢复后继续', async () => {
    const p = project();
    const h = await host(p.root);
    await h.control('bind');
    await h.run();
    await h.user('先停下，检查另外一个问题');
    await h.run();
    expect(h.prompt).toHaveBeenCalledTimes(1);
    expect(await h.control('bind')).toContain('绑定已暂停');
    expect(await h.control('resume')).toMatchObject({ active: true });
    await h.run();
    expect(h.prompt).toHaveBeenCalledTimes(2);
  });

  it('执行者显式暂停阻止后续接续', async () => {
    const p = project();
    const h = await host(p.root);
    await h.control('bind');
    await h.control('pause', { reason: '需要用户选择方案' });
    await h.run();
    expect(h.prompt).not.toHaveBeenCalled();
    expect(await h.control('status')).toMatchObject({ active: false, reason: '需要用户选择方案' });
  });

  it('发送失败会持久化暂停，不重复重试', async () => {
    const p = project();
    const h = await host(p.root, {
      prompt: vi.fn(async () => {
        throw new Error('宿主不可用');
      }),
    });
    await h.control('bind');
    await h.run();
    await h.run();
    expect(h.prompt).toHaveBeenCalledTimes(1);
    expect(await h.control('status')).toMatchObject({ active: false });
    expect((await h.control('status')).reason).toContain('宿主不可用');
  });

  it('事件状态存储失败不发送提示，并停止内存接续', async () => {
    const p = project();
    const h = await host(p.root);
    await h.control('bind');
    rmSync(h.storagePath);
    mkdirSync(h.storagePath);
    await h.run();
    await h.run();
    expect(h.prompt).not.toHaveBeenCalled();
    expect(await h.control('status')).toMatchObject({ active: false });
  });

  it('目录不符或其他会话的事件不接续', async () => {
    const p = project();
    const other = project();
    const h = await host(p.root);
    await h.control('bind');
    await h.emit(h.event('session.execution.succeeded', { location: { directory: other.root } }));
    await h.emit(h.event('session.execution.succeeded', { data: { sessionID: 'ses_other' } }));
    h.ctx.session.get.mockResolvedValue({ location: { directory: other.root } });
    await h.run();
    expect(h.prompt).not.toHaveBeenCalled();
  });

  it('拒绝越界路径，同一会话不能切换绑定任务', async () => {
    const p = project();
    const h = await host(p.root);
    expect(await h.control('bind', { spec_dir: '../outside' })).toContain('接续控制失败');
    await h.control('bind');
    expect(await h.control('bind', { spec_dir: 'specs/other' })).toContain('已绑定其他任务');
  });

  it('缺少提示钩子时不启用旧绑定的自动接续', async () => {
    const p = project();
    const first = await host(p.root);
    await first.control('bind');
    first.cleanup();
    const next = await host(p.root, { hook: null });
    expect(next.tools.some((tool) => tool.name === 'loom_manage_continuation')).toBe(false);
    await next.run();
    expect(next.prompt).not.toHaveBeenCalled();
  });

  it('卸载后旧工具不能重新开启自动接续', async () => {
    const p = project();
    const h = await host(p.root);
    await h.control('bind');
    h.cleanup();
    expect(await h.control('resume')).toContain('插件已停止');
    expect(h.prompt).not.toHaveBeenCalled();
  });

  it('事件订阅异常后关闭接续而非静默继续', async () => {
    const p = project();
    const h = await host(p.root);
    await h.control('bind');
    const log = vi.spyOn(console, 'log');
    try {
      await h.disconnect();
      expect(await h.control('resume')).toContain('插件已停止');
      expect(log.mock.calls.some((call) => String(call[0]).includes('事件订阅中断'))).toBe(true);
      expect(h.prompt).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
  });

  it('损坏的持久绑定不能启动接续，也不被静默覆盖', async () => {
    const p = project();
    const first = await host(p.root);
    await first.control('bind');
    first.cleanup();
    const values = JSON.parse(readFileSync(first.storagePath, 'utf8'));
    values['loom.continuation.v1:ses_test'].active = 'invalid';
    const corrupt = JSON.stringify(values);
    writeFileSync(first.storagePath, corrupt);
    const next = await host(p.root);
    await next.run();
    expect(next.prompt).not.toHaveBeenCalled();
    expect(await next.control('status')).toContain('接续记录无效');
    expect(readFileSync(first.storagePath, 'utf8')).toBe(corrupt);
  });

  it('拒绝从其他目录的工具上下文绑定当前会话', async () => {
    const p = project();
    const other = project();
    const h = await host(p.root);
    const tool = h.tools.find((item) => item.name === 'loom_manage_continuation');
    const result = await tool.execute(
      { action: 'bind', spec_dir: 'specs/demo' },
      { sessionID: 'ses_test', directory: other.root }
    );
    expect(result.content).toContain('会话目录与插件实例不一致');
    expect(existsSync(h.storagePath)).toBe(false);
  });

  it('未知阶段不能被绑定为可自动执行的任务', async () => {
    const p = project();
    p.engine.store.transition('unknown');
    const h = await host(p.root);
    expect(await h.control('bind')).toContain('未知阶段');
    await h.run();
    expect(h.prompt).not.toHaveBeenCalled();
  });
});

describe('OpenCode 可选阶段压缩与普通接续', () => {
  it.each(['请求不返回', '请求失败', '失败事件', '成功事件'])(
    '压缩%s时由普通执行结束事件接续一次',
    async (kind) => {
      const p = project();
      const h = await host(p.root);
      await h.control('bind');
      if (kind === '请求不返回') {
        h.ctx.session.compact.mockImplementation(() => new Promise(() => {}));
      }
      if (kind === '请求失败') {
        h.ctx.session.compact.mockRejectedValue(new Error('宿主拒绝压缩'));
      }
      const result = await h.advanceAndCompact();
      expect(result.content).toContain('推进到 executing');
      expect(p.engine.currentStage()).toBe('executing');
      expect(h.prompt).not.toHaveBeenCalled();

      if (kind === '失败事件') await h.emit(h.event('session.compaction.failed'));
      if (kind === '成功事件') await h.emit(h.event('session.compaction.ended'));
      expect(h.prompt).not.toHaveBeenCalled();
      await h.emit(h.event('session.execution.succeeded'));

      await h.emit(h.event('session.compaction.ended'));
      await h.emit(h.event('session.compaction.failed'));
      expect(h.prompt).toHaveBeenCalledTimes(1);
      expect(h.prompt.mock.calls[0][0].text).toContain('executing');
      expect(p.engine.currentStage()).toBe('executing');
      expect(await h.control('status')).toMatchObject({ active: true });
      expect(h.ctx.session.compact).toHaveBeenCalledTimes(1);
    }
  );

  it('两个并发组合工具调用只推进一次并请求一次压缩', async () => {
    const p = project();
    const h = await host(p.root);
    const results = await Promise.all([h.advanceAndCompact(), h.advanceAndCompact()]);
    expect(results.map(({ content }) => content)).toEqual([
      expect.stringContaining('推进到 executing'),
      expect.stringContaining('正在推进阶段'),
    ]);
    expect(p.engine.currentStage()).toBe('executing');
    expect(h.ctx.session.compact).toHaveBeenCalledTimes(1);
  });

  it('推进到人工审批阶段后正常执行结束也不自动唤起代理', async () => {
    const p = project();
    p.engine.store.setDynamicSteps([
      { id: 'planning', outputs: ['plan.md', 'handoffs/planning.json'] },
      { id: 'approval', gate: 'human-approval', outputs: [] },
    ]);
    const h = await host(p.root);
    await h.control('bind');
    expect((await h.advanceAndCompact()).content).toContain('推进到 approval');
    await h.emit(h.event('session.execution.succeeded'));
    expect(p.engine.currentStage()).toBe('approval');
    expect(h.prompt).not.toHaveBeenCalled();
    expect(await h.control('status')).toMatchObject({ active: false, reason: '等待人工审批' });
  });

  it('等待 spec 锁期间用户暂停，获得锁后也不推进或请求压缩', async () => {
    const p = project();
    const h = await host(p.root);
    await h.control('bind');
    const lock = new SpecLock(p.specDir);
    expect(lock.acquire().acquired).toBe(true);
    try {
      const advancing = h.advanceAndCompact();
      await vi.waitFor(() => expect(h.ctx.session.get).toHaveBeenCalledTimes(2));
      await h.user('暂停，不要继续');
      lock.release();
      expect((await advancing).content).toContain('本次阶段推进已取消');
      expect(p.engine.currentStage()).toBe('planning');
      expect(h.ctx.session.compact).not.toHaveBeenCalled();
    } finally {
      lock.release();
    }
  });

  it('会话移到其他目录后拒绝推进旧任务', async () => {
    const p = project();
    const other = project();
    const h = await host(p.root);
    h.ctx.session.get.mockResolvedValue({ location: { directory: other.root } });
    expect((await h.advanceAndCompact()).content).toContain('会话已离开当前目录');
    expect(p.engine.currentStage()).toBe('planning');
    expect(h.ctx.session.compact).not.toHaveBeenCalled();
  });

  it('不能用绑定会话的组合工具推进另一个任务', async () => {
    const p = project();
    const otherSpec = join(p.root, 'specs', 'other');
    mkdirSync(otherSpec, { recursive: true });
    const other = new PipelineEngine(p.root, otherSpec);
    other.initialize('feature');
    writeFileSync(join(otherSpec, 'plan.md'), '# 另一任务计划');
    other.store.writeStageHandoff('planning', { status: 'done', summary: '准备完成' });
    const h = await host(p.root);
    await h.control('bind');
    const result = await h.advanceAndCompact('specs/other');
    expect(result.content).toContain('压缩目标不是当前会话绑定的任务');
    expect(h.ctx.session.compact).not.toHaveBeenCalled();
    expect(other.currentStage()).toBe('planning');
  });
});
