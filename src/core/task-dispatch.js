import { realpathSync } from 'node:fs';
import { relative, resolve, sep } from 'node:path';
import { loadWorkflow } from './workflow-contract.js';
import { resolvePipelineDir } from './spec-dir.js';
import { normalizeTaskId } from './task-scheduler.js';
import { assertTaskStartReady, readTaskDeclarations } from './task-start.js';
import { readTaskExecutedBy } from './review-gates.js';
import {
  checkDispatchEligibility,
  evaluateReviewIndependence,
  REASONING_EFFORT_LEVELS,
  resolveEffectiveDispatchTarget,
} from './model-policy.js';

export const DISPATCH_MARKER = 'LOOM_TASK ';

/** Resolve a request only. The host supplies actual execution identities after spawning. */
export function resolveTaskDispatch(projectRoot, { spec_dir, task_id, role, host_capabilities }) {
  if (!role) throw new Error('Dispatch requires role implementer or reviewer');
  const root = resolve(projectRoot);
  const dir = resolvePipelineDir(root, spec_dir);
  resolvePipelineDir(realpathSync(root), realpathSync(dir));
  const id = normalizeTaskId(task_id);
  const task = assertTaskStartReady(dir, id);
  if (!task) throw new Error(`Undeclared task: ${id}`);
  const complexity = task.complexity ?? 'medium';
  const policy = loadWorkflow(root, { requirePipelines: false })?.model_policy;
  return planDispatch(root, dir, id, role, complexity, policy, host_capabilities);
}

// Only an explicit capability list is authoritative. Missing discovery means try once.
function unavailableReason(target, capabilities) {
  if (!target.configured_model) return 'no_target';
  if (capabilities?.can_spawn === false) return 'tool_unavailable';
  if (!Array.isArray(capabilities?.models)) return null;
  const model = capabilities.models.find(m => m.model === target.configured_model);
  if (!model) return 'unsupported_model';
  if (target.reasoning_effort && Array.isArray(model.reasoning_efforts) &&
      !model.reasoning_efforts.includes(target.reasoning_effort)) return 'unsupported_effort';
  return null;
}

function planDispatch(root, dir, id, role, complexity, policy, capabilities) {
  const target = resolveEffectiveDispatchTarget(policy, { role, complexity });
  const identity = target.configured_model
    ? { model: target.configured_model, source: 'declared' }
    : { model: null, source: 'unknown' };
  const eligibility = checkDispatchEligibility(policy, { complexity, modelIdentity: identity });
  if (!eligibility.allowed) throw new Error(eligibility.reason);

  const warnings = eligibility.warning ? [eligibility.warning] : [];
  if (role === 'reviewer') {
    const independence = evaluateReviewIndependence(policy, {
      complexity, executedBy: readTaskExecutedBy(dir, id), reviewedBy: identity,
    });
    if (!independence.ok) throw new Error(independence.errors.join('; '));
    warnings.push(...independence.warnings);
  }

  const marker = { spec_dir: relative(root, dir).split(sep).join('/'), task_id: id, role };
  const reason = unavailableReason(target, capabilities);
  const spawn_agent = { fork_turns: 'none' };
  if (!reason) {
    spawn_agent.model = target.configured_model;
    if (target.reasoning_effort) spawn_agent.reasoning_effort = target.reasoning_effort;
  }
  return {
    action: reason ? 'use_host' : 'spawn_agent',
    spawn_agent,
    ...marker, complexity,
    target_model: target.configured_model, target_effort: target.reasoning_effort,
    fallback_current_model: Boolean(reason), fallback_reason: reason,
    // A marked fallback spawn would make the hook reapply the unavailable target.
    message_prefix: reason && target.configured_model ? null : DISPATCH_MARKER + JSON.stringify(marker),
    tier: target.tier, prompt_variant: target.prompt_variant, warnings,
  };
}

const ROLE_BY_STATUS = { executing: 'implementer', reviewing: 'reviewer' };
const IDENTITY_FIELD = { implementer: 'executed_by', reviewer: 'reviewed_by' };

function validateResult(result, role) {
  if (!role || result?.role !== role) throw new Error('dispatch_result.role must match executing or reviewing');
  if (result.outcome === 'spawned') {
    if (typeof result.agent_id !== 'string' || !result.agent_id.trim()) {
      throw new Error('A spawned task requires a host-returned agent_id');
    }
  } else if (result.outcome === 'host_fallback') {
    if (typeof result.reason !== 'string' || !result.reason.trim()) {
      throw new Error('A host fallback requires a reason');
    }
  } else throw new Error('Expected spawned or host_fallback dispatch outcome');
  if (result.reasoning_effort != null && !REASONING_EFFORT_LEVELS.includes(result.reasoning_effort)) {
    throw new Error('Invalid actual reasoning_effort');
  }
}

function dispatchEntry(role, target, identity, result) {
  return {
    role, target_model: target.configured_model, target_effort: target.reasoning_effort,
    outcome: result?.outcome || 'unverified',
    agent_id: result?.outcome === 'spawned' ? result.agent_id.trim() : null,
    actual_model: identity?.source === 'host' ? identity.model : null,
    actual_effort: result?.reasoning_effort ?? null,
    reason: !result ? 'missing_dispatch_result' : result.outcome === 'host_fallback' ? result.reason.trim() : null,
  };
}

function recordRole(history, role, target, state, patch, result) {
  const field = IDENTITY_FIELD[role];
  const last = history.findLastIndex(entry => entry.role === role);
  // A new implementation requires fresh review evidence, including after a repair.
  const staleReview = role === 'reviewer' && last < history.findLastIndex(entry => entry.role === 'implementer');
  const previous = staleReview ? null : history[last];
  const continuing = patch.status === 'done' || state?.status === patch.status;
  if (previous && continuing && !result) {
    if (patch[field]?.source === 'host') previous.actual_model = patch[field].model;
    return previous.outcome;
  }

  const identity = patch[field] || (continuing && !staleReview && !result && state?.[field]);
  if (!identity || (result && identity.source !== 'host')) patch[field] = { source: 'unknown', model: null };
  const entry = dispatchEntry(role, target, identity, result);
  if (previous?.outcome === 'unverified' && continuing) history[last] = entry;
  else history.push(entry);
  return entry.outcome;
}

// Called under the task writer's lock. A state change is never proof of a spawn.
export function recordTaskDispatch({ root, dir, id, task, state, patch }) {
  const role = ROLE_BY_STATUS[patch.status];
  const result = patch.dispatch_result;
  delete patch.dispatch_result;
  if (result) validateResult(result, role);
  if ((!role && patch.status !== 'done') || !/^T\d+$/.test(id)) return {};
  const policy = loadWorkflow(root, { requirePipelines: false })?.model_policy;
  if (!policy && !result) return {};
  const declaration = task || readTaskDeclarations(dir).find(item => item.id === id);
  if (!declaration) {
    if (result) throw new Error(`Undeclared task: ${id}`);
    return {};
  }

  const complexity = declaration.complexity ?? 'medium';
  const history = [...(state?.dispatch_history || [])];
  const guidance = {};
  for (const current of role ? [role] : ['implementer', 'reviewer']) {
    const target = resolveEffectiveDispatchTarget(policy, { role: current, complexity });
    if (!target.configured_model && !result) continue;
    const outcome = recordRole(history, current, target, state, patch, result);
    if (outcome !== 'unverified') continue;
    if (role) {
      guidance.dispatch = planDispatch(root, dir, id, role, complexity, policy);
      guidance.next_required_action = 'Before work, spawn with dispatch.spawn_agent or use the host on failure. Record dispatch_result for this role.';
    } else {
      guidance.warning = 'Missing dispatch evidence. Report unverified roles and unknown identities.';
    }
  }
  if (history.length) patch.dispatch_history = history;
  return guidance;
}
