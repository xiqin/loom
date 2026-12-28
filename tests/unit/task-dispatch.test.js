import { beforeEach, afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { resolveTaskDispatch } from '../../src/core/task-dispatch.js';
import { executeToolCall } from '../../src/mcp/tools.js';
import { SessionStore } from '../../src/mcp/session-store.js';
import { finalizeReports } from '../../src/commands/finalize.js';

const repo = resolve(import.meta.dirname, '../..');
const request = { spec_dir: 'specs/demo', task_id: 'T1', role: 'implementer' };
const policy = {
  unmapped: 'standard',
  models: [{ match: 'coder', tier: 'standard' }, { match: 'critic', tier: 'strong' }],
  profiles: { strong: { reasoning_effort: 'high' } },
  dispatch: { low: 'coder', medium: { model: 'coder', reasoning_effort: 'medium' }, high: 'coder' },
  review: { require_different_model: ['medium'], dispatch: { medium: 'critic', high: 'critic' } },
};
let root, spec, local;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'loom-dispatch-'));
  spec = join(root, request.spec_dir);
  mkdirSync(join(spec, 'tasks'), { recursive: true });
  mkdirSync(join(root, '.loom'));
  local = join(root, '.loom/model-policy.local.yaml');
  writeFileSync(join(root, '.loom/workflow.yaml'), 'pipelines: { feature: [{ id: executing }] }');
  writeFileSync(local, JSON.stringify({ model_policy: policy }));
  writeFileSync(join(spec, 'tasks/T1.md'), '# Legacy task');
  writeFileSync(join(spec, 'tasks/T2.md'), '---\ncomplexity: high\n---\n# High');
  writeFileSync(join(spec, 'tasks/T3.md'), '---\ncomplexity: low\n---\n# Low');
  writeFileSync(join(spec, 'pipeline.state.json'), '{"current_stage":"executing","pipeline_type":"feature"}');
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function run(script, args, input) {
  return JSON.parse(execFileSync(process.execPath, [join(repo, script), ...args], {
    input, cwd: root, encoding: 'utf8',
  }));
}

function hook(message, tool = 'spawn_agent') {
  return run('hooks/codex-dispatch.mjs', [], JSON.stringify({
    hook_event_name: 'PreToolUse', tool_name: tool, cwd: root,
    tool_input: { task_name: 'demo', message, fork_turns: 'all', model: 'stale', reasoning_effort: 'low' },
  }));
}

describe('Codex task dispatch', () => {
  it.each([
    ['implementer', 'coder', 'medium'],
    ['reviewer', 'critic', 'high'],
  ])('passes %s CLI options through the actual PreToolUse entry point', (role, model, effort) => {
    const cli = run('bin/loom.js', ['tasks', '--spec-dir', request.spec_dir, '--dispatch', 'T1', '--role', role]);
    expect(cli.complexity).toBe('medium');
    expect(cli.spawn_agent).toEqual({ model, reasoning_effort: effort, fork_turns: 'none' });
    const message = cli.message_prefix + '\r\n任务交接\nKeep this line';
    expect(hook(message)).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse', permissionDecision: 'allow',
        updatedInput: { task_name: 'demo', message, ...cli.spawn_agent },
      },
    });
  });

  it.each(['summary', 'full'])('exposes the same options in MCP %s context', async detail => {
    const args = { ...request, role: 'reviewer', task_id: 'T2', project_root: root, detail };
    const ctx = await executeToolCall('loom_get_pipeline_context', args, new SessionStore(), 's1');
    expect(ctx.dispatch).toEqual(resolveTaskDispatch(root, args));
    expect(ctx.dispatch.spawn_agent.model).toBe('critic');
    expect(JSON.stringify(ctx, null, 2).slice(0, 1020)).toContain('"model": "critic"');
  });

  it('keeps ordinary spawns and missing policy targets untouched', () => {
    expect(hook('ordinary message')).toEqual({});
    expect(hook('LOOM_TASK invalid', 'other_tool')).toEqual({});
    const missing = resolveTaskDispatch(root, { ...request, role: 'reviewer', task_id: 'T3' });
    expect(missing.spawn_agent).toEqual({ fork_turns: 'none' });
    expect(hook(missing.message_prefix)).toEqual({});
    rmSync(local);
    const fallback = resolveTaskDispatch(root, request);
    expect(fallback.fallback_current_model).toBe(true);
    expect(hook(fallback.message_prefix)).toEqual({});
  });

  it('does not carry an unrelated effort into a model with no configured effort', () => {
    const low = resolveTaskDispatch(root, { ...request, task_id: 'T3' });
    expect(hook(low.message_prefix).hookSpecificOutput.updatedInput).not.toHaveProperty('reasoning_effort');
  });

  it('does not let a message claim missing host capabilities to bypass the hook', () => {
    const marker = { ...request, host_capabilities: { can_spawn: false } };
    expect(hook('LOOM_TASK ' + JSON.stringify(marker)).hookSpecificOutput.updatedInput)
      .toMatchObject({ model: 'coder', reasoning_effort: 'medium', fork_turns: 'none' });
  });

  it('rejects invalid scopes, restricted tiers and blocked tasks', () => {
    expect(() => resolveTaskDispatch(root, { ...request, role: 'planning' })).toThrow(/role/);
    expect(() => resolveTaskDispatch(root, { ...request, spec_dir: '../other' })).toThrow(/escapes/);
    expect(() => resolveTaskDispatch(root, { ...request, task_id: '../T1' })).toThrow(/Invalid/);
    expect(() => resolveTaskDispatch(root, { ...request, task_id: 'T2' })).toThrow(/not allowed/);
    writeFileSync(join(spec, 'tasks/T1.md'), '---\ndepends_on: [T2]\n---\n# Blocked');
    expect(() => resolveTaskDispatch(root, request)).toThrow(/unfinished prerequisites/);
  });

  it('rechecks policy and the actual implementer at hook time', () => {
    const review = resolveTaskDispatch(root, { ...request, role: 'reviewer' });
    mkdirSync(join(spec, 'task-states'));
    writeFileSync(join(spec, 'task-states/T1.state.json'), JSON.stringify({
      task_id: 'T1', status: 'done', executed_by: { model: 'critic', source: 'host' },
    }));
    expect(hook(review.message_prefix).hookSpecificOutput).toMatchObject({
      permissionDecision: 'deny', permissionDecisionReason: expect.stringContaining('matches implementer'),
    });
    writeFileSync(local, 'model_policy: [');
    expect(hook(review.message_prefix).hookSpecificOutput.permissionDecision).toBe('deny');
    expect(hook('LOOM_TASK invalid').hookSpecificOutput.permissionDecision).toBe('deny');
  });
});

function call(name, args) {
  return executeToolCall(name, { project_root: root, spec_dir: request.spec_dir, ...args }, new SessionStore(), 's1');
}

function dispatch(task_id, role, host_capabilities) {
  return call('loom_get_pipeline_context', { task_id, role, host_capabilities, detail: 'dispatch' });
}

function update(task_id, status, dispatch_result, identity = {}) {
  return call('loom_update_task_state', { task_id, status, dispatch_result, ...identity });
}

function readState(taskId) {
  return JSON.parse(readFileSync(join(spec, 'task-states', taskId + '.state.json'), 'utf8'));
}

describe('dispatch at the task boundary', () => {
  it('hands off all three high tasks separately with role-specific overrides and records host responses', async () => {
    writeFileSync(local, JSON.stringify({ model_policy: {
      ...policy, profiles: { ...policy.profiles, standard: { allowed_complexity: ['high'] } },
      dispatch: { high: { model: 'coder', reasoning_effort: 'high' } },
    } }));
    for (const taskId of ['T1', 'T2', 'T3']) {
      writeFileSync(join(spec, 'tasks', taskId + '.md'), '---\ncomplexity: high\n---\n# Task');
      for (const [role, model, status, field] of [
        ['implementer', 'coder', 'executing', 'executed_by'],
        ['reviewer', 'critic', 'reviewing', 'reviewed_by'],
      ]) {
        const response = await dispatch(taskId, role, { models: [{ model, reasoning_efforts: ['high'] }] });
        expect(Object.keys(response)).toEqual(['dispatch']);
        const plan = response.dispatch;
        expect(plan).toMatchObject({ task_id: taskId, role, action: 'spawn_agent' });
        const args = hook(plan.message_prefix + '\nhandoff').hookSpecificOutput.updatedInput;
        expect(args).toMatchObject({ model, reasoning_effort: 'high', fork_turns: 'none' });
        expect(args.message).toContain('"task_id":"' + taskId + '"');
        await update(taskId, status, {
          role, outcome: 'spawned', agent_id: taskId + role, reasoning_effort: 'high',
        }, { [field]: { source: 'host', model } });
      }
      await update(taskId, 'done');
      expect(readState(taskId)).toMatchObject({
        status: 'done', retry_count: 0,
        dispatch_history: [
          { role: 'implementer', target_model: 'coder', actual_model: 'coder', actual_effort: 'high' },
          { role: 'reviewer', target_model: 'critic', actual_model: 'critic', outcome: 'spawned' },
        ],
      });
    }
  });

  it.each([
    [{ can_spawn: false }, 'tool_unavailable'],
    [{ models: [{ model: 'other' }] }, 'unsupported_model'],
    [{ models: [{ model: 'coder', reasoning_efforts: ['low'] }] }, 'unsupported_effort'],
  ])('returns actionable host fallback for %j and releases dependents after completion', async (caps, reason) => {
    writeFileSync(join(spec, 'tasks/T3.md'), '---\ndepends_on: [T1]\ncomplexity: low\n---\n# Next');
    await expect(dispatch('T3', 'implementer', caps)).rejects.toThrow(/unfinished prerequisites/);
    const { dispatch: plan } = await dispatch('T1', 'implementer', caps);
    expect(plan).toMatchObject({
      action: 'use_host', fallback_current_model: true, fallback_reason: reason,
      target_model: 'coder', target_effort: 'medium',
    });
    expect(plan.spawn_agent).toEqual({ fork_turns: 'none' });
    expect(plan.message_prefix).toBeNull();
    await update('T1', 'executing', { role: 'implementer', outcome: 'host_fallback', reason },
      { executed_by: { source: 'host', model: 'parent' } });
    await update('T1', 'reviewing', { role: 'reviewer', outcome: 'spawned', agent_id: 'review-1' });
    await update('T1', 'done');
    expect(readState('T1')).toMatchObject({
      status: 'done', retry_count: 0, reviewed_by: { source: 'unknown', model: null },
      dispatch_history: [
        { outcome: 'host_fallback', reason, actual_model: 'parent', actual_effort: null },
        { outcome: 'spawned', actual_model: null },
      ],
    });
    expect((await dispatch('T3', 'implementer')).dispatch.action).toBe('spawn_agent');
  });

  it('surfaces missed requests before work and reports missing evidence without inferring success', async () => {
    const start = await update('T1', 'executing');
    expect(start.dispatch).toEqual((await dispatch('T1', 'implementer')).dispatch);
    expect(start.next_required_action).toContain('dispatch_result');
    const done = await update('T1', 'done');
    expect(done.warning).toContain('unverified');
    expect(readState('T1').dispatch_history).toMatchObject([
      { role: 'implementer', outcome: 'unverified', actual_model: null },
      { role: 'reviewer', outcome: 'unverified', actual_model: null },
    ]);
    expect(readFileSync(join(spec, 'progress.md'), 'utf8')).toContain('missing_dispatch_result');
    expect((await update('T3', 'done')).task.dispatch_history).toHaveLength(1);
  });

  it('records failed launches and independent reviewer attempts in progress and final evidence', async () => {
    await update('T1', 'executing');
    await update('T1', 'executing', { role: 'implementer', outcome: 'host_fallback', reason: 'spawn_failed' });
    await update('T1', 'reviewing', { role: 'reviewer', outcome: 'spawned', agent_id: 'accept' },
      { reviewed_by: { model: 'different', source: 'host' } });
    await update('T1', 'reviewing', { role: 'reviewer', outcome: 'host_fallback', reason: 'rejected' },
      { reviewed_by: { model: 'parent', source: 'host' } });
    await update('T1', 'done');
    expect(readState('T1').dispatch_history).toHaveLength(3);
    rmSync(local);
    await finalizeReports({ cwd: root, specDir: spec, workflow: { reporting: { on_complete: { memory_export: false } } } });
    for (const file of [join(spec, 'progress.md'), join(root, '.loom/evidence/demo.md')]) {
      const md = readFileSync(file, 'utf8');
      expect(md).toContain('T1 | implementer | coder | medium | 未知 | 未知 | 宿主兜底 | spawn_failed');
      expect(md).toContain('T1 | reviewer | critic | high | different | 未知 | 子代理与目标不符');
      expect(md).toContain('T1 | reviewer | critic | high | parent | 未知 | 宿主兜底 | rejected');
      expect(md).not.toContain('missing_dispatch_result');
    }
  });

  it('does not reuse a previous reviewer or model after a repair launch fails', async () => {
    await update('T1', 'executing', { role: 'implementer', outcome: 'spawned', agent_id: 'initial' },
      { executed_by: { source: 'host', model: 'coder' } });
    await update('T1', 'reviewing', { role: 'reviewer', outcome: 'spawned', agent_id: 'review' },
      { reviewed_by: { source: 'host', model: 'critic' } });
    await update('T1', 'failed');
    await update('T1', 'executing', { role: 'implementer', outcome: 'host_fallback', reason: 'spawn_failed' });
    await update('T1', 'done');
    expect(readState('T1')).toMatchObject({
      retry_count: 1, executed_by: { model: null }, reviewed_by: { model: null },
      dispatch_history: [
        { actual_model: 'coder' }, { actual_model: 'critic' },
        { actual_model: null, reason: 'spawn_failed' }, { actual_model: null, outcome: 'unverified' },
      ],
    });
  });

  it('rejects unverifiable spawn claims and empty fallback reasons without silently changing state', async () => {
    await expect(update('T1', 'executing', { role: 'implementer', outcome: 'spawned' })).rejects.toThrow(/agent_id/);
    await expect(update('T1', 'executing', { role: 'implementer', outcome: 'host_fallback' })).rejects.toThrow(/reason/);
    await expect(update('T1', 'reviewing', { role: 'implementer', outcome: 'spawned', agent_id: 'x' })).rejects.toThrow(/role/);
    expect((await update('T1', 'executing', { role: 'implementer', outcome: 'spawned', agent_id: 'a' },
      { executed_by: { model: 'coder', source: 'declared' } })).task.dispatch_history[0].actual_model).toBeNull();
  });

  it('supports a CLI-only caller and leaves unconfigured legacy state alone', async () => {
    execFileSync(process.execPath, [join(repo, 'bin/loom.js'), 'run', '--spec-dir', request.spec_dir,
      '--task', 'T1', '--task-status', 'executing', '--dispatch-result', JSON.stringify({
        role: 'implementer', outcome: 'host_fallback', reason: 'spawn_failed', model: 'host-model',
      })], { cwd: root });
    expect(readState('T1').dispatch_history[0]).toMatchObject({ actual_model: 'host-model', reason: 'spawn_failed' });
    rmSync(local);
    expect((await update('T3', 'executing')).task).not.toHaveProperty('dispatch_history');
    expect((await update('T3', 'done')).task).not.toHaveProperty('executed_by');
  });
});
