import { beforeEach, afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { resolveTaskDispatch } from '../../src/core/task-dispatch.js';
import { executeToolCall } from '../../src/mcp/tools.js';
import { SessionStore } from '../../src/mcp/session-store.js';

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
