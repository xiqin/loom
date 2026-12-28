import { realpathSync } from 'node:fs';
import { relative, resolve, sep } from 'node:path';
import { loadWorkflow } from './workflow-contract.js';
import { resolvePipelineDir } from './spec-dir.js';
import { normalizeTaskId } from './task-scheduler.js';
import { assertTaskStartReady } from './task-start.js';
import { readTaskExecutedBy } from './review-gates.js';
import {
  checkDispatchEligibility,
  evaluateReviewIndependence,
  resolveEffectiveDispatchTarget,
} from './model-policy.js';

export const DISPATCH_MARKER = 'LOOM_TASK ';

/** Resolve a request only. The host supplies actual execution identities after spawning. */
export function resolveTaskDispatch(projectRoot, { spec_dir, task_id, role }) {
  if (!role) throw new Error('Dispatch requires role implementer or reviewer');
  const root = resolve(projectRoot);
  const dir = resolvePipelineDir(root, spec_dir);
  resolvePipelineDir(realpathSync(root), realpathSync(dir));
  const id = normalizeTaskId(task_id);
  const task = assertTaskStartReady(dir, id);
  if (!task) throw new Error(`Undeclared task: ${id}`);
  const complexity = task.complexity ?? 'medium';
  const policy = loadWorkflow(root, { requirePipelines: false })?.model_policy;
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
  const spawn_agent = { fork_turns: 'none' };
  if (target.configured_model) {
    spawn_agent.model = target.configured_model;
    if (target.reasoning_effort) spawn_agent.reasoning_effort = target.reasoning_effort;
  }
  return {
    ...marker, complexity, tier: target.tier, prompt_variant: target.prompt_variant,
    fallback_current_model: target.fallback_current_model, warnings,
    message_prefix: DISPATCH_MARKER + JSON.stringify(marker),
    spawn_agent,
  };
}
