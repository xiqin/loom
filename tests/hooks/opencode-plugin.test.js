import { afterEach, describe, it, expect, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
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

function compactionProject(workflow) {
  const project = uninitializedProject();
  mkdirSync(join(project, '.loom', 'memory'), { recursive: true });
  writeFileSync(join(project, '.loom', 'memory', 'constitution.md'), '# c');
  writeFileSync(join(project, '.loom', 'workflow.yaml'), workflow, 'utf-8');
  const specDir = join(project, 'specs', 'demo');
  mkdirSync(specDir, { recursive: true });
  const engine = new PipelineEngine(project, specDir);
  engine.initialize('feature');
  return { project, specDir, engine };
}

function readyCompactionProject() {
  const { project, specDir, engine } = compactionProject(COMPACT_FLOW);
  writeFileSync(join(specDir, 'plan.md'), '# plan', 'utf-8');
  engine.store.writeStageHandoff('planning', { status: 'done', summary: 'plan ready' });
  return { project, engine };
}

function compactionHarness(project, session = {}) {
  const tools = [];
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
  };
  return { ctx, tools, prompt, compact };
}

async function loadCompactionTool(project, session) {
  const harness = compactionHarness(project, session);
  const cleanup = await plugin.setup(harness.ctx);
  const tool = harness.tools.find((item) => item.name === 'loom_compact_closed_stage');
  return { ...harness, cleanup, tool };
}

const worktreeFixtureRoots = [];
afterEach(() => {
  for (const root of worktreeFixtureRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
}

function readyIsolatedVerification() {
  const { project, specDir, engine } = compactionProject(`
defaults:
  pipeline_type: feature
pipelines:
  feature:
    steps:
      - id: verification
        next: review-gate
        outputs: [verify-report.md, handoffs/verification.json]
        gate_verdict: verify-report.md
        evidence_required: true
        validators: [verification-artifacts]
      - id: review-gate
        gate: human-approval
        outputs: []
`);
  worktreeFixtureRoots.push(project);
  git(project, 'init');
  writeFileSync(join(project, 'candidate.js'), 'console.log("base");\n');
  git(project, 'add', 'candidate.js');
  git(
    project,
    '-c',
    'user.name=Loom',
    '-c',
    'user.email=loom@example.test',
    '-c',
    'commit.gpgSign=false',
    'commit',
    '-m',
    'fixture'
  );
  const declared = '.worktree/candidate';
  const worktree = join(project, declared);
  mkdirSync(join(project, '.worktree'));
  git(project, 'worktree', 'add', '--detach', worktree);
  writeFileSync(join(project, 'candidate.js'), 'console.log("main");\n');
  writeFileSync(join(worktree, 'candidate.js'), 'console.log("candidate");\n');
  const log = execFileSync(process.execPath, ['candidate.js'], { cwd: worktree });
  const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
  mkdirSync(join(specDir, 'evidence'));
  writeFileSync(join(specDir, 'evidence', 'node.log'), log);
  const report = [
    'verdict: PASS',
    'evidence-command: node candidate.js',
    'evidence-exit-code: 0',
    'evidence-file: evidence/node.log',
    `evidence-sha256: ${sha(log)}`,
    `evidence-git-tree: ${git(worktree, 'log', '-1', '--format=%T').toString().trim()}`,
    `evidence-diff-sha256: ${sha(git(worktree, 'diff', 'HEAD', '--', '.'))}`,
  ].join('\n');
  for (const name of ['verify-report.md', 'test-report.md']) {
    writeFileSync(join(specDir, name), report);
  }
  for (const name of ['spec.md', 'plan.md']) writeFileSync(join(specDir, name), '# 测试夹具\n');
  engine.store.writeStageHandoff('git-worktree', { status: 'done', worktree: declared });
  engine.store.writeStageHandoff('verification', { status: 'done', artifacts: ['verify-report.md'] });
  return { project, worktree, engine };
}

describe('OpenCode 隔离工作树的验证证据', () => {
  it('从唯一 spec 读取日志，核对隔离候选并在请求压缩前推进', async () => {
    const { project, worktree, engine } = readyIsolatedVerification();
    const stateAtRequest = vi.fn(() => engine.currentStage());
    const { tool, compact, prompt, cleanup } = await loadCompactionTool(project, { compact: stateAtRequest });
    try {
      const result = await tool.execute(
        { spec_dir: 'specs/demo' },
        { sessionID: 'ses_stage', directory: project }
      );
      expect(result.content).toContain('推进到 review-gate');
      expect(compact).toHaveBeenCalledExactlyOnceWith({ sessionID: 'ses_stage' });
      expect(stateAtRequest).toHaveReturnedWith('review-gate');
      expect(engine.currentStage()).toBe('review-gate');
      expect(prompt).not.toHaveBeenCalled();
      expect(existsSync(join(worktree, 'specs'))).toBe(false);
    } finally {
      cleanup();
    }
  });

  it.each([
    [
      '隔离代码在预检后变化',
      ({ worktree }) => writeFileSync(join(worktree, 'candidate.js'), 'console.log("drift");\n'),
      /lacks a valid PASS/,
    ],
    [
      '交接在预检后指向另一工作树',
      ({ engine, project }) => {
        engine.store.writeStageHandoff('git-worktree', { status: 'done', worktree: project });
      },
      /工作树交接已改变/,
    ],
  ])('锁内复核拦截推进：%s', async (_label, change, reason) => {
    const fixture = readyIsolatedVerification();
    const { project, engine } = fixture;
    const { ctx, tool, compact, cleanup } = await loadCompactionTool(project);
    try {
      ctx.session.get.mockImplementationOnce(async () => {
        change(fixture);
        return { location: { directory: project } };
      });
      const result = await tool.execute(
        { spec_dir: 'specs/demo' },
        { sessionID: 'ses_stage', directory: project }
      );

      expect(result.content).toMatch(reason);
      expect(engine.currentStage()).toBe('verification');
      expect(compact).not.toHaveBeenCalled();
    } finally {
      cleanup();
    }
  });

  it('不使用其他仓库的工作树，也不回退到主工作区', async () => {
    const { project, engine } = readyIsolatedVerification();
    const other = join(project, 'other-repo');
    mkdirSync(other);
    git(other, 'init');
    engine.store.writeStageHandoff('git-worktree', { status: 'done', worktree: other });
    const { tool, compact, cleanup } = await loadCompactionTool(project);
    try {
      const result = await tool.execute(
        { spec_dir: 'specs/demo' },
        { sessionID: 'ses_stage', directory: project }
      );

      expect(result.content).toContain('不是当前仓库的工作树根目录');
      expect(compact).not.toHaveBeenCalled();
      expect(engine.currentStage()).toBe('verification');
    } finally {
      cleanup();
    }
  });
});

describe('OpenCode stage compaction tool', () => {
  it('advances and returns while the optional host request is pending', async () => {
    const { project, engine } = readyCompactionProject();
    const { tool, compact, prompt, cleanup } = await loadCompactionTool(project, {
      compact: vi.fn(() => new Promise(() => {})),
    });
    try {
      const result = await tool.execute(
        { spec_dir: 'specs/demo' },
        { sessionID: 'ses_stage', directory: project }
      );

      expect(result.content).toContain('推进到 executing');
      expect(result.content).toContain('尝试请求宿主原生压缩');
      expect(compact).toHaveBeenCalledExactlyOnceWith({ sessionID: 'ses_stage' });
      expect(prompt).not.toHaveBeenCalled();
      expect(engine.currentStage()).toBe('executing');
    } finally {
      cleanup();
    }
  });

  it('advances when the host rejects or cannot compact', async () => {
    const rejected = readyCompactionProject();
    const failing = await loadCompactionTool(rejected.project, {
      compact: vi.fn(async () => {
        throw new Error('busy');
      }),
    });
    const log = vi.spyOn(console, 'log');
    try {
      const result = await failing.tool.execute(
        { spec_dir: 'specs/demo' },
        { sessionID: 'ses_stage', directory: rejected.project }
      );
      expect(result.content).toContain('推进到 executing');
      expect(rejected.engine.currentStage()).toBe('executing');
      await vi.waitFor(() => expect(log).toHaveBeenCalledWith('[loom] 可选压缩请求失败：busy'));
    } finally {
      log.mockRestore();
      failing.cleanup();
    }

    const unavailable = readyCompactionProject();
    const missing = await loadCompactionTool(unavailable.project, { compact: null });
    try {
      const result = await missing.tool.execute(
        { spec_dir: 'specs/demo' },
        { sessionID: 'ses_stage', directory: unavailable.project }
      );
      expect(result.content).toContain('跳过可选压缩');
      expect(unavailable.engine.currentStage()).toBe('executing');
    } finally {
      missing.cleanup();
    }
  });
});
