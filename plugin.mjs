import { existsSync, readdirSync, mkdirSync, cpSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { STAGE_COMPACTION_TOOL } from './src/core/compression-guidance.js';
import { createContinuationControl } from './src/core/opencode-continuation.js';
import {
  advanceClosedStage,
  inspectClosedStageCompression,
} from './src/core/opencode-stage-compaction.js';

const _require = createRequire(import.meta.url);
const { checkProject, formatReport } = _require('./hooks/handlers/health-check.cjs');

const PACKAGE_DIR = dirname(fileURLToPath(import.meta.url));
const USER_DIR = join(homedir(), '.config', 'opencode');
const SKILLS_DIR = join(USER_DIR, 'skills');
const COMMANDS_DIR = join(USER_DIR, 'commands');
const MANAGED_SKILL_PREFIX = 'loom-';
const MANAGED_COMMAND_PREFIX = 'loom-';

function copySkills(packageDir, log) {
  const src = join(packageDir, 'skills');
  if (!existsSync(src)) return;

  mkdirSync(SKILLS_DIR, { recursive: true });

  const srcNames = new Set();
  let count = 0;
  for (const entry of readdirSync(src, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const skillDir = join(src, entry.name);
    const skillMd = join(skillDir, 'SKILL.md');
    if (!existsSync(skillMd)) continue;
    srcNames.add(entry.name);
    cpSync(skillDir, join(SKILLS_DIR, entry.name), { recursive: true, force: true });
    count++;
  }

  if (existsSync(SKILLS_DIR)) {
    for (const entry of readdirSync(SKILLS_DIR, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (srcNames.has(entry.name)) continue;
      if (!entry.name.startsWith(MANAGED_SKILL_PREFIX)) continue;
      rmSync(join(SKILLS_DIR, entry.name), { recursive: true, force: true });
      log.push(`  skills: removed stale ${entry.name}`);
    }
  }

  log.push(`  skills: ${count} copied → ${SKILLS_DIR}`);
}

function copyCommands(packageDir, log) {
  const src = join(packageDir, 'commands');
  if (!existsSync(src)) return;

  mkdirSync(COMMANDS_DIR, { recursive: true });

  const srcNames = new Set();
  let count = 0;
  for (const entry of readdirSync(src, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    srcNames.add(entry.name);
    cpSync(join(src, entry.name), join(COMMANDS_DIR, entry.name), { force: true });
    count++;
  }

  if (existsSync(COMMANDS_DIR)) {
    for (const entry of readdirSync(COMMANDS_DIR, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      if (srcNames.has(entry.name)) continue;
      if (!entry.name.startsWith(MANAGED_COMMAND_PREFIX)) continue;
      rmSync(join(COMMANDS_DIR, entry.name), { force: true });
      log.push(`  commands: removed stale ${entry.name}`);
    }
  }

  log.push(`  commands: ${count} copied → ${COMMANDS_DIR}`);
}

function copyTemplates(packageDir, log) {
  const src = join(packageDir, 'templates');
  if (!existsSync(src)) return;

  const initProjectDir = join(SKILLS_DIR, 'loom-init-project');
  if (!existsSync(initProjectDir)) {
    log.push('  templates: loom-init-project skill not found, skipped');
    return;
  }

  const dest = join(initProjectDir, 'templates');
  cpSync(src, dest, { recursive: true, force: true });
  log.push('  templates: copied to loom-init-project skill dir');
}

// 同步失败不能让整个插件加载失败（例如误把用户主目录当包目录时的 EPERM）。
function syncPackage(packageDir, log) {
  try {
    copySkills(packageDir, log);
    copyCommands(packageDir, log);
    copyTemplates(packageDir, log);
  } catch (err) {
    log.push(`  sync skipped: ${err?.message || err}`);
  }
}

function packageDirFrom(ctx) {
  const override = ctx?.options?.packageDir;
  if (typeof override === 'string' && override) return override;
  return PACKAGE_DIR;
}

function projectRootFrom(ctx, eventDirectory) {
  if (typeof eventDirectory === 'string' && eventDirectory) return eventDirectory;
  const project = ctx?.location?.project;
  return project?.directory || project?.canonical || ctx?.location?.directory || process.cwd();
}

// 兼容 V1 properties 与 V2 data / 外层 payload。
function unwrapEvent(raw) {
  if (raw?.payload && typeof raw.payload.type === 'string') {
    return { event: raw.payload, directory: raw.directory };
  }
  const directory = raw?.location?.directory || raw?.directory;
  return { event: raw, directory };
}

function extractSessionId(event) {
  const payload = event?.properties ?? event?.data ?? {};
  return payload.info?.id ?? payload.sessionID ?? payload.session?.id ?? payload.id ?? event?.sessionID ?? null;
}

// V2 插件上下文没有 tui；测试或未来宿主若注入 showToast 则优先使用。
async function surfaceReport(ctx, lines) {
  if (lines.length === 0) return;
  const message = lines.join('\n');
  try {
    if (typeof ctx?.tui?.showToast === 'function') {
      await ctx.tui.showToast({ message, variant: 'warning', body: { message, variant: 'warning' } });
      return;
    }
  } catch {
    // 回落到日志
  }
  for (const line of lines) console.log(`[loom] ${line}`);
}

function compactionContent(text) {
  return { content: text };
}

async function projectRootFor(ctx, context, sessionID) {
  const direct = context?.directory || context?.location?.directory;
  if (typeof direct === 'string' && direct.trim()) return direct;
  if (typeof ctx.session?.get !== 'function') return null;
  const session = await ctx.session.get({ sessionID });
  return session?.location?.directory || null;
}

async function prepareStageAdvance(ctx, input, context, sessionID, continuation) {
  const projectRoot = await projectRootFor(ctx, context, sessionID);
  if (!projectRoot) throw new Error('无法解析会话目录。');
  if (ctx.location?.directory && resolve(projectRoot) !== resolve(ctx.location.directory)) {
    throw new Error('会话目录与插件实例不一致。');
  }
  const gate = inspectClosedStageCompression(projectRoot, input?.spec_dir);
  if (!gate.ok) throw new Error(gate.message);
  await continuation.checkCompactionTarget(sessionID, gate);
  return gate;
}

function requestOptionalCompaction(ctx, sessionID) {
  if (typeof ctx.session?.compact !== 'function') return '当前宿主跳过可选压缩。';
  void Promise.resolve()
    .then(() => ctx.session.compact({ sessionID }))
    .catch((error) => console.log(`[loom] 可选压缩请求失败：${error?.message || error}`));
  return '将尝试请求宿主原生压缩，可直接处理当前阶段。';
}

function registerStageCompactionTool(ctx, advances, continuation) {
  if (typeof ctx?.tool?.transform !== 'function') return Promise.resolve();
  return Promise.resolve()
    .then(() => ctx.tool.transform((editor) => {
    editor.add({
      name: STAGE_COMPACTION_TOOL,
      description: 'OpenCode 可选组合入口。通过现有阶段门禁并推进一次后，尽力请求原生压缩。压缩独立于阶段推进和后续接续。对同一阶段选择此工具或 loom_advance_pipeline，按返回的当前阶段继续。',
      input: {
        type: 'object',
        properties: {
          spec_dir: { type: 'string', description: 'specs/<name> 或 qa/<name>，相对项目根目录' },
        },
        required: ['spec_dir'],
        additionalProperties: false,
      },
      execute: async (input, context) => {
        const sessionID = context?.sessionID;
        if (!sessionID) return compactionContent('宿主没有提供 sessionID，请使用普通流水线推进入口。');
        if (advances.has(sessionID)) return compactionContent('本会话正在推进阶段，请读取推进结果后继续。');
        const operation = { cancelled: false };
        advances.set(sessionID, operation);
        try {
          const gate = await prepareStageAdvance(ctx, input, context, sessionID, continuation);
          const advance = await advanceClosedStage(gate, operation);
          if (!advance.ok) return compactionContent(`阶段未推进：${advance.error}`);
          const result = advance.retry
            ? `流水线已从 ${advance.from} 回流到 ${advance.to}。回流原因：${advance.reason}`
            : `流水线已从 ${advance.from} 推进到 ${advance.to}。`;
          const compaction = operation.cancelled ? '' : requestOptionalCompaction(ctx, sessionID);
          return compactionContent(`${result}${compaction}`);
        } catch (err) {
          return compactionContent(`阶段推进遇到错误：${err?.message || err}`);
        } finally {
          advances.delete(sessionID);
        }
      },
    });
    }))
    .catch((err) => {
      console.log(`[loom] stage compaction tool skipped: ${err?.message || err}`);
    });
}

async function onSessionEvent(ctx, raw, checkedSessions) {
  const { event, directory } = unwrapEvent(raw);
  if (!event || typeof event.type !== 'string') return;
  if (!event.type.startsWith('session.')) return;

  const sessionId = extractSessionId(event) ?? '__global__';
  if (checkedSessions.has(sessionId)) return;
  checkedSessions.add(sessionId);

  try {
    const result = checkProject(projectRootFrom(ctx, directory));
    await surfaceReport(ctx, formatReport(result));
  } catch {
    // 健康检查永不阻塞会话
  }
}

const plugin = {
  id: 'loom-engineering',
  async setup(ctx) {
    const log = [];
    log.push('Loom plugin initializing...');
    syncPackage(packageDirFrom(ctx), log);

    const checkedSessions = new Set();
    const stageAdvances = new Map();
    const controller = new AbortController();
    const cancelStageAdvance = (sessionID) => {
      const operation = stageAdvances.get(sessionID);
      if (operation) operation.cancelled = true;
    };
    const continuation = createContinuationControl(ctx, projectRootFor, cancelStageAdvance);
    await registerStageCompactionTool(ctx, stageAdvances, continuation);
    try {
      await continuation.register();
    } catch (err) {
      console.log(`[loom] 接续工具注册失败：${err?.message || err}`);
    }

    if (typeof ctx?.event?.subscribe === 'function') {
      void (async () => {
        try {
          for await (const raw of ctx.event.subscribe({ signal: controller.signal })) {
            await onSessionEvent(ctx, raw, checkedSessions);
            const { event, directory } = unwrapEvent(raw);
            if (directory && ctx.location?.directory && resolve(directory) !== resolve(ctx.location.directory)) continue;
            try {
              if (event?.type === 'session.execution.interrupted' || event?.type === 'session.execution.failed') {
                cancelStageAdvance(extractSessionId(event));
              }
              await continuation.onEvent(event, directory);
            } catch (err) {
              console.log(`[loom] 会话接续检查失败：${err?.message || err}`);
            }
          }
        } catch (err) {
          if (controller.signal.aborted || err?.name === 'AbortError') return;
          console.log(`[loom] 事件订阅中断，自动接续已停止：${err?.message || err}`);
        } finally {
          continuation.close();
          for (const sessionID of stageAdvances.keys()) cancelStageAdvance(sessionID);
        }
      })();
    }

    return () => {
      continuation.close();
      for (const sessionID of stageAdvances.keys()) cancelStageAdvance(sessionID);
      controller.abort();
    };
  },
};

export default plugin;
