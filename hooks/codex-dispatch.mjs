import { readFileSync } from 'node:fs';
import { DISPATCH_MARKER, resolveTaskDispatch } from '../src/core/task-dispatch.js';

function preToolUse({ hook_event_name, tool_name, tool_input, cwd }) {
  if (hook_event_name !== 'PreToolUse' || tool_name !== 'spawn_agent') return {};
  const message = tool_input?.message;
  if (typeof message !== 'string' || !message.startsWith(DISPATCH_MARKER)) return {};

  // The message identifies work. It cannot declare host capabilities to bypass policy.
  const { spec_dir, task_id, role } = JSON.parse(message.split(/\r?\n/, 1)[0].slice(DISPATCH_MARKER.length));
  const dispatch = resolveTaskDispatch(cwd || process.cwd(), { spec_dir, task_id, role });
  if (dispatch.fallback_current_model) return {};

  // Codex replaces the entire arguments object. Preserve the handoff and other tool options.
  const updatedInput = { ...tool_input, ...dispatch.spawn_agent };
  if (!dispatch.spawn_agent.reasoning_effort) delete updatedInput.reasoning_effort;
  return {
    hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', updatedInput },
  };
}

try {
  console.log(JSON.stringify(preToolUse(JSON.parse(readFileSync(0, 'utf8')))));
} catch (error) {
  console.log(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: `Loom dispatch failed: ${error.message}`,
    },
  }));
}
