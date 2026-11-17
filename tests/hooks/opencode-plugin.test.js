import { describe, it, expect, vi } from 'vitest';
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import plugin from '../../plugin.mjs';
import { PipelineEngine } from '../../src/core/pipeline-engine.js';

function makeTempDir() {
  return mkdtempSync(join(tmpdir(), 'loom-ocplugin-test-'));
}

function uninitializedProject() {
  const dir = makeTempDir();
  writeFileSync(join(dir, 'package.json'), '{}');
  return dir;
}

function harness(project, events, { toast = true } = {}) {
  const showToast = vi.fn().mockResolvedValue(undefined);
  let markDone;
  const done = new Promise((resolve) => {
    markDone = resolve;
  });
  const ctx = {
    location: {
      directory: project,
      project: { directory: project },
    },
    options: { packageDir: makeTempDir() },
    event: {
      subscribe() {
        return (async function* () {
          for (const event of events) yield event;
          markDone();
        })();
      },
    },
  };
  if (toast) ctx.tui = { showToast };
  return { ctx, showToast, done };
}

describe('OpenCode V2 plugin', () => {
  it('exports a default definition with id and setup', () => {
    expect(plugin.id).toBe('loom-engineering');
    expect(typeof plugin.setup).toBe('function');
  });

  it('runs health check once per session on session events', async () => {
    const project = uninitializedProject();
    const event = { type: 'session.updated', properties: { info: { id: 's1' } } };
    const { ctx, showToast, done } = harness(project, [event, event]);

    const cleanup = await plugin.setup(ctx);
    await done;

    expect(showToast).toHaveBeenCalledTimes(1);
    expect(showToast.mock.calls[0][0].message).toContain('项目未初始化');
    cleanup();
  });

  it('reads V2 session event data', async () => {
    const project = uninitializedProject();
    const event = { type: 'session.created', data: { sessionID: 's2' } };
    const { ctx, showToast, done } = harness(project, [event, event]);

    const cleanup = await plugin.setup(ctx);
    await done;

    expect(showToast).toHaveBeenCalledTimes(1);
    cleanup();
  });

  it('ignores non-session events', async () => {
    const { ctx, showToast, done } = harness(uninitializedProject(), [
      { type: 'message.updated', properties: {} },
    ]);

    const cleanup = await plugin.setup(ctx);
    await done;

    expect(showToast).not.toHaveBeenCalled();
    cleanup();
  });

  it('stays silent for a healthy project', async () => {
    const project = uninitializedProject();
    mkdirSync(join(project, '.loom', 'memory'), { recursive: true });
    writeFileSync(join(project, '.loom', 'memory', 'constitution.md'), '# c');
    writeFileSync(join(project, '.loom', 'workflow.yaml'), 'version: 1');

    const { ctx, showToast, done } = harness(project, [
      { type: 'session.updated', properties: { info: { id: 's1' } } },
    ]);

    const cleanup = await plugin.setup(ctx);
    await done;

    expect(showToast).not.toHaveBeenCalled();
    cleanup();
  });

  it('falls back to console when toast unavailable', async () => {
    const project = uninitializedProject();
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { ctx, done } = harness(project, [
      { type: 'session.idle', data: { sessionID: 's9' } },
    ], { toast: false });

    const cleanup = await plugin.setup(ctx);
    await done;

    expect(spy.mock.calls.some((call) => String(call[0]).includes('项目未初始化'))).toBe(true);
    spy.mockRestore();
    cleanup();
  });

  it('keeps loading when the compaction tool cannot be registered', async () => {
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { ctx, done } = harness(uninitializedProject(), []);
    ctx.tool = {
      transform() {
        throw new Error('no tools');
      },
    };

    const cleanup = await plugin.setup(ctx);
    await done;

    expect(spy.mock.calls.some((call) => String(call[0]).includes('stage compaction tool skipped'))).toBe(true);
    spy.mockRestore();
    cleanup();
  });
});

const COMPACT_FLOW = `
defaults:
  pipeline_type: feature
pipelines:
  feature:
    steps:
      - id: planning
        next: executing
        outputs: [plan.md, handoffs/planning.json]
      - id: executing
        outputs: []
`;

function readyCompactionProject() {
  const project = uninitializedProject();
  mkdirSync(join(project, '.loom', 'memory'), { recursive: true });
  writeFileSync(join(project, '.loom', 'memory', 'constitution.md'), '# c');
  writeFileSync(join(project, '.loom', 'workflow.yaml'), COMPACT_FLOW, 'utf-8');
  const specDir = join(project, 'specs', 'demo');
  mkdirSync(specDir, { recursive: true });
  const engine = new PipelineEngine(project, specDir);
  engine.initialize('feature');
  writeFileSync(join(specDir, 'plan.md'), '# plan', 'utf-8');
  engine.store.writeStageHandoff('planning', { status: 'done', summary: 'plan ready' });
  return { project, engine };
}

function compactionHarness(project, session = {}) {
  const tools = [];
  const queue = [];
  let waiting = null;
  const prompt = vi.fn().mockResolvedValue(undefined);
  const compact = session.compact === undefined
    ? vi.fn(async () => ({ id: 'msg_compact' }))
    : session.compact;
  const ctx = {
    location: { directory: project, project: { directory: project } },
    options: { packageDir: makeTempDir() },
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
      compact,
      prompt,
      get: vi.fn(async () => ({ location: { directory: project } })),
    },
    event: {
      subscribe({ signal } = {}) {
        return (async function* () {
          while (!signal?.aborted) {
            while (queue.length > 0 && !signal?.aborted) yield queue.shift();
            if (signal?.aborted) return;
            await new Promise((resolve) => {
              if (queue.length > 0 || signal?.aborted) {
                resolve();
                return;
              }
              const finish = () => {
                signal?.removeEventListener('abort', finish);
                waiting = null;
                resolve();
              };
              waiting = finish;
              signal?.addEventListener('abort', finish, { once: true });
            });
          }
        })();
      },
    },
  };
  return {
    ctx,
    tools,
    prompt,
    compact,
    push(event) {
      queue.push(event);
      waiting?.();
    },
  };
}

async function loadCompactionTool(project, session) {
  const harness = compactionHarness(project, session);
  const cleanup = await plugin.setup(harness.ctx);
  const tool = harness.tools.find((item) => item.name === 'loom_compact_closed_stage');
  return { ...harness, cleanup, tool };
}

describe('OpenCode stage compaction tool', () => {
  it('admits compaction without advancing or confirming it', async () => {
    const { project, engine } = readyCompactionProject();
    const { tool, compact, prompt, cleanup } = await loadCompactionTool(project);

    const admitted = await tool.execute(
      { spec_dir: 'specs/demo' },
      { sessionID: 'ses_stage', directory: project }
    );
    const duplicate = await tool.execute(
      { spec_dir: 'specs/demo' },
      { sessionID: 'ses_stage', directory: project }
    );

    expect(admitted.content).toContain('立刻结束本回合');
    expect(admitted.content).toContain('不要把 compression_confirmed 设为真');
    expect(duplicate.content).toContain('压缩尚未完成');
    expect(compact).toHaveBeenCalledTimes(1);
    expect(compact).toHaveBeenCalledWith({ sessionID: 'ses_stage' });
    expect(prompt).not.toHaveBeenCalled();
    expect(engine.currentStage()).toBe('planning');
    cleanup();
  });

  it('does not advance when the host rejects or cannot compact', async () => {
    const rejected = readyCompactionProject();
    const failing = await loadCompactionTool(rejected.project, {
      compact: vi.fn(async () => {
        throw new Error('busy');
      }),
    });
    const failure = await failing.tool.execute(
      { spec_dir: 'specs/demo' },
      { sessionID: 'ses_stage', directory: rejected.project }
    );
    expect(failure.content).toContain('busy');
    expect(failure.content).toContain('不要伪造 compression_confirmed');
    expect(rejected.engine.currentStage()).toBe('planning');
    failing.cleanup();

    const unavailable = readyCompactionProject();
    const missing = await loadCompactionTool(unavailable.project, { compact: null });
    const blocked = await missing.tool.execute(
      { spec_dir: 'specs/demo' },
      { sessionID: 'ses_stage', directory: unavailable.project }
    );
    expect(blocked.content).toContain('没有 session.compact');
    expect(unavailable.engine.currentStage()).toBe('planning');
    missing.cleanup();
  });

  it('ignores a stale completion and advances only after the matching ended event', async () => {
    const { project, engine } = readyCompactionProject();
    const { tool, prompt, push, cleanup } = await loadCompactionTool(project);
    await tool.execute(
      { spec_dir: 'specs/demo' },
      { sessionID: 'ses_stage', directory: project }
    );

    push({
      type: 'session.compaction.ended',
      created: Date.now() - 60_000,
      data: { sessionID: 'ses_stage', inputID: 'msg_other' },
    });
    push({
      type: 'session.compaction.failed',
      data: { sessionID: 'ses_other', error: { message: 'other session' } },
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(prompt).not.toHaveBeenCalled();
    expect(engine.currentStage()).toBe('planning');

    push({
      type: 'session.compaction.ended',
      data: { sessionID: 'ses_stage', inputID: 'msg_compact' },
    });
    await vi.waitFor(() => expect(prompt).toHaveBeenCalledTimes(1));

    expect(prompt.mock.calls[0][0]).toMatchObject({
      sessionID: 'ses_stage',
      delivery: 'queue',
    });
    expect(prompt.mock.calls[0][0].text).toContain('推进到 executing');
    expect(prompt.mock.calls[0][0].text).toContain('不要设置 compression_confirmed');
    expect(engine.currentStage()).toBe('executing');
    cleanup();
  });

  it('reports host compaction failure without advancing', async () => {
    const { project, engine } = readyCompactionProject();
    const { tool, prompt, push, cleanup } = await loadCompactionTool(project);
    await tool.execute(
      { spec_dir: 'specs/demo' },
      { sessionID: 'ses_stage', directory: project }
    );

    push({
      type: 'session.compaction.failed',
      properties: { sessionID: 'ses_stage', error: 'disk full' },
    });
    await vi.waitFor(() => expect(prompt).toHaveBeenCalledTimes(1));
    expect(prompt.mock.calls[0][0].text).toContain('disk full');
    expect(engine.currentStage()).toBe('planning');

    push({
      type: 'session.compaction.ended',
      data: { sessionID: 'ses_stage', inputID: 'msg_compact' },
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(prompt).toHaveBeenCalledTimes(1);
    expect(engine.currentStage()).toBe('planning');
    cleanup();
  });
});
