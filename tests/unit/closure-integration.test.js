import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import yaml from 'js-yaml';
import policyCommand from '../../src/commands/policy.js';
import dashboardCommand from '../../src/commands/dashboard.js';
import { captureCorrectionMemory, promoteMemoryEntry } from '../../src/core/memory-promotion.js';
import { buildCognitiveReviewBrief } from '../../src/core/cognitive-review.js';
import { executeToolCall, TOOL_DEFINITIONS } from '../../src/mcp/tools.js';
import { SessionStore } from '../../src/mcp/session-store.js';
import { PipelineEngine } from '../../src/core/pipeline-engine.js';

const tempDirs = [];

function makeTempDir(prefix = 'loom-closure-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function initGitRepo(root) {
  execFileSync('git', ['init', '-q'], { cwd: root, windowsHide: true });
  execFileSync('git', ['-c', 'user.email=test@example.com', '-c', 'user.name=test', 'add', '.'], {
    cwd: root,
    windowsHide: true,
  });
  execFileSync(
    'git',
    ['-c', 'user.email=test@example.com', '-c', 'user.name=test', 'commit', '-qm', 'init'],
    {
      cwd: root,
      windowsHide: true,
    }
  );
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

describe('Closure integration: promoted validator -> policy check, MCP tools, Dashboard panels, multi-language reverse callers', () => {
  it('enforces promoted validator specs inside loom policy check', async () => {
    const root = makeTempDir('loom-promoted-val-');
    mkdirSync(join(root, '.loom', 'memory'), { recursive: true });
    mkdirSync(join(root, 'src'), { recursive: true });
    writeFileSync(
      join(root, '.loom', 'memory', 'store.json'),
      JSON.stringify({ entries: [], sessions: [] })
    );

    captureCorrectionMemory({
      projectRoot: root,
      reason: 'Forbid eval() calls in source code',
      rootCauseKey: 'no-eval',
    });
    const promoted = promoteMemoryEntry({
      projectRoot: root,
      rootCauseKey: 'no-eval',
      target: 'validator',
      pattern: '\\beval\\s*\\(',
    });
    expect(promoted.ok).toBe(true);
    expect(existsSync(promoted.artifact)).toBe(true);

    writeFileSync(join(root, 'src', 'bad.js'), 'export const x = eval("1+1");\n');
    writeFileSync(join(root, 'src', 'good.js'), 'export const x = 2;\n');

    const failRes = await policyCommand('check', { cwd: root, file: 'src/bad.js' });
    expect(failRes.verdict).toBe('FAIL');
    expect(
      failRes.violations.some((v) => v.rule === 'promoted-validator' && v.id === 'promoted-no-eval')
    ).toBe(true);

    const passRes = await policyCommand('check', { cwd: root, file: 'src/good.js' });
    expect(passRes.verdict).toBe('PASS');
  });

  it('exposes and executes all 6 new MCP tools cleanly', async () => {
    const names = TOOL_DEFINITIONS.map((t) => t.name);
    for (const expected of [
      'loom_diagnose_harness',
      'loom_memory_promote',
      'loom_feedback_ingest',
      'loom_review_brief',
      'loom_continue_plan',
      'loom_routine_list',
    ]) {
      expect(names).toContain(expected);
    }

    const root = makeTempDir('loom-mcp-new-');
    mkdirSync(join(root, '.loom', 'memory'), { recursive: true });
    writeFileSync(
      join(root, '.loom', 'memory', 'store.json'),
      JSON.stringify({ entries: [], sessions: [] })
    );
    writeFileSync(
      join(root, '.loom', 'workflow.yaml'),
      yaml.dump({
        defaults: { pipeline_type: 'mini' },
        pipelines: { mini: { steps: [{ id: 'executing', outputs: [] }] } },
      })
    );
    const specDir = join(root, 'specs', '2026-12-26+mcp-demo');
    mkdirSync(specDir, { recursive: true });
    writeFileSync(join(specDir, 'spec.md'), '# Spec\n');
    initGitRepo(root);

    const engine = new PipelineEngine(root, specDir);
    engine.initialize('mini');

    const sessionStore = new SessionStore();
    const sid = 'mcp-closure';
    await executeToolCall(
      'loom_attach_spec',
      { spec_dir: specDir, project_root: root },
      sessionStore,
      sid
    );

    const harness = await executeToolCall('loom_diagnose_harness', {}, sessionStore, sid);
    expect(harness.schema).toBe('loom.harness-diagnostics.v1');

    const captured = await executeToolCall(
      'loom_memory_promote',
      { action: 'capture', reason: 'Keep timeout bounded', root_cause_key: 'bounded-timeout' },
      sessionStore,
      sid
    );
    expect(captured.captured).toBe(true);

    const ingested = await executeToolCall(
      'loom_feedback_ingest',
      { source_type: 'ticket', text: 'Timeout error on checkout', behavior_id: 'REQ-001-B01' },
      sessionStore,
      sid
    );
    expect(ingested.ok).toBe(true);

    const brief = await executeToolCall(
      'loom_review_brief',
      { base_ref: 'HEAD', head_ref: 'WORKTREE' },
      sessionStore,
      sid
    );
    expect(brief.ok).toBe(true);
    expect(brief.brief.schema).toBe('loom.cognitive-brief.v1');

    await executeToolCall(
      'loom_continue_plan',
      { action: 'bind', host: 'claude-code' },
      sessionStore,
      sid
    );
    const next = await executeToolCall('loom_continue_plan', { action: 'next' }, sessionStore, sid);
    expect(next.action).toBe('continue');
    expect(next.invocation.executable).toBe('claude');

    const routines = await executeToolCall('loom_routine_list', {}, sessionStore, sid);
    expect(Array.isArray(routines.routines)).toBe(true);
  });

  it('renders Cognitive Review Summary & Memory Promotion panels in dashboard HTML/JSON and maps multi-language reverse callers', async () => {
    const root = makeTempDir('loom-dash-ml-');
    mkdirSync(join(root, '.loom', 'memory'), { recursive: true });
    mkdirSync(join(root, '.codegraph'), { recursive: true });
    mkdirSync(join(root, 'src'), { recursive: true });
    mkdirSync(join(root, 'pypkg'), { recursive: true });
    const specDir = join(root, 'specs', '2026-12-26+dash-demo');
    mkdirSync(join(specDir, 'handoffs'), { recursive: true });

    writeFileSync(
      join(root, '.loom', 'memory', 'store.json'),
      JSON.stringify({ entries: [], sessions: [] })
    );
    writeFileSync(join(root, 'src', 'core.js'), 'export const v = 1;\n');
    writeFileSync(
      join(root, 'src', 'caller.js'),
      'import { v } from "./core.js";\nexport const out = v;\n'
    );
    writeFileSync(join(root, 'pypkg', 'util.py'), 'VALUE = 1\n');
    writeFileSync(join(root, 'pypkg', 'app.py'), 'from pypkg.util import VALUE\n');
    initGitRepo(root);

    // Modify core.js and pypkg/util.py -> reverse callers src/caller.js and pypkg/app.py should appear!
    writeFileSync(join(root, 'src', 'core.js'), 'export const v = 2;\n');
    writeFileSync(join(root, 'pypkg', 'util.py'), 'VALUE = 2\n');
    writeFileSync(
      join(specDir, 'handoffs', 'executing.json'),
      JSON.stringify({ status: 'done', assumptions: ['Loopback only'] })
    );
    writeFileSync(
      join(specDir, 'verify-report.md'),
      'verdict: PASS\n- Unverified: Production load test\n'
    );

    captureCorrectionMemory({
      projectRoot: root,
      reason: 'Forgot null guard',
      rootCauseKey: 'null-guard',
    });
    captureCorrectionMemory({
      projectRoot: root,
      reason: 'Forgot null guard again',
      rootCauseKey: 'null-guard',
    });

    const brief = buildCognitiveReviewBrief({
      projectRoot: root,
      specDir,
      baseRef: 'HEAD',
      headRef: 'WORKTREE',
    });
    expect(brief.graph_backend).toBe('codegraph+static-scan');
    expect(brief.mermaid_impact_graph).toContain('caller.js (上游调用) | src/caller.js');
    expect(brief.mermaid_impact_graph).toContain('app.py (上游调用) | pypkg/app.py');

    const dash = await dashboardCommand({
      cwd: root,
      specDir,
      web: true,
      silent: true,
    });
    const html = readFileSync(dash.path, 'utf8');
    expect(html).toContain('交付验收摘要（反认知投降）');
    expect(html).toContain('Loopback only');
    expect(html).toContain('Production load test');
    expect(html).toContain('点击核对代码真实逻辑');
    expect(html).toContain('重复踩坑晋升提醒');
    expect(html).toContain('null-guard');

    const jsonPayload = JSON.parse(readFileSync(dash.dataPath, 'utf8'));
    expect(jsonPayload.promotionCandidates).toHaveLength(1);
    expect(jsonPayload.cognitiveBrief.graph_backend).toBe('codegraph+static-scan');
  });
});
