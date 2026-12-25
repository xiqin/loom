/** User-configured model policy validation, tier resolution, escalation, and review independence checks. */
import { MODEL_TIERS } from './model-identity.js';
import { TASK_COMPLEXITY_LEVELS } from './task-scheduler.js';

export const PROMPT_VARIANTS = Object.freeze(['concise', 'full']);

export const DEFAULT_MODEL_PROFILES = Object.freeze({
  light: Object.freeze({
    prompt_variant: 'concise',
    allowed_complexity: Object.freeze(['low']),
    escalate_after_failures: 1,
  }),
  standard: Object.freeze({
    prompt_variant: 'full',
    allowed_complexity: Object.freeze(['low', 'medium']),
    escalate_after_failures: 2,
  }),
  strong: Object.freeze({
    prompt_variant: 'full',
    allowed_complexity: Object.freeze(['low', 'medium', 'high']),
    escalate_after_failures: 3,
  }),
});

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Match wildcard pattern containing `*` without dynamic RegExp backtracking risk. */
export function matchModelPattern(pattern, modelId) {
  if (typeof pattern !== 'string' || typeof modelId !== 'string') return false;
  const parts = pattern.split('*');
  if (parts.length === 1) return pattern === modelId;
  if (!modelId.startsWith(parts[0]) || !modelId.endsWith(parts.at(-1))) return false;
  let cursor = parts[0].length;
  const endLimit = modelId.length - parts.at(-1).length;
  if (cursor > endLimit) return false;
  for (let i = 1; i < parts.length - 1; i++) {
    const idx = modelId.indexOf(parts[i], cursor);
    if (idx < 0 || idx + parts[i].length > endLimit) return false;
    cursor = idx + parts[i].length;
  }
  return true;
}

function validateModelsList(models, errors) {
  if (models === undefined) return [];
  if (!Array.isArray(models)) {
    errors.push('model_policy.models must be an array');
    return [];
  }
  const normalized = [];
  for (let i = 0; i < models.length; i++) {
    const entry = models[i];
    if (!isPlainObject(entry)) {
      errors.push(`model_policy.models[${i}] must be an object`);
      continue;
    }
    for (const key of Object.keys(entry)) {
      if (key !== 'match' && key !== 'tier') {
        errors.push(`model_policy.models[${i}] has unsupported field "${key}"`);
      }
    }
    if (typeof entry.match !== 'string' || !entry.match.trim()) {
      errors.push(`model_policy.models[${i}].match must be a nonempty string`);
    }
    if (!MODEL_TIERS.includes(entry.tier)) {
      errors.push(`model_policy.models[${i}].tier must be one of: ${MODEL_TIERS.join(', ')}`);
    }
    if (typeof entry.match === 'string' && entry.match.trim() && MODEL_TIERS.includes(entry.tier)) {
      normalized.push({ match: entry.match.trim(), tier: entry.tier });
    }
  }
  return normalized;
}

function validateProfileOverride(tier, override, errors) {
  const base = DEFAULT_MODEL_PROFILES[tier];
  if (override === undefined) {
    return {
      prompt_variant: base.prompt_variant,
      allowed_complexity: [...base.allowed_complexity],
      escalate_after_failures: base.escalate_after_failures,
    };
  }
  if (!isPlainObject(override)) {
    errors.push(`model_policy.profiles.${tier} must be an object`);
    return { ...base, allowed_complexity: [...base.allowed_complexity] };
  }
  for (const key of Object.keys(override)) {
    if (!['prompt_variant', 'allowed_complexity', 'escalate_after_failures'].includes(key)) {
      errors.push(`model_policy.profiles.${tier} has unsupported field "${key}"`);
    }
  }

  let promptVariant = base.prompt_variant;
  if (override.prompt_variant !== undefined) {
    if (!PROMPT_VARIANTS.includes(override.prompt_variant)) {
      errors.push(`model_policy.profiles.${tier}.prompt_variant must be one of: ${PROMPT_VARIANTS.join(', ')}`);
    } else {
      promptVariant = override.prompt_variant;
    }
  }

  let allowed = [...base.allowed_complexity];
  if (override.allowed_complexity !== undefined) {
    if (
      !Array.isArray(override.allowed_complexity) ||
      override.allowed_complexity.length === 0 ||
      override.allowed_complexity.some(c => !TASK_COMPLEXITY_LEVELS.includes(c)) ||
      new Set(override.allowed_complexity).size !== override.allowed_complexity.length
    ) {
      errors.push(`model_policy.profiles.${tier}.allowed_complexity must be a nonempty unique subset of ${TASK_COMPLEXITY_LEVELS.join(', ')}`);
    } else {
      allowed = [...override.allowed_complexity];
    }
  }

  let escalateAfter = base.escalate_after_failures;
  if (override.escalate_after_failures !== undefined) {
    if (!Number.isInteger(override.escalate_after_failures) || override.escalate_after_failures < 1) {
      errors.push(`model_policy.profiles.${tier}.escalate_after_failures must be an integer >= 1`);
    } else {
      escalateAfter = override.escalate_after_failures;
    }
  }

  return { prompt_variant: promptVariant, allowed_complexity: allowed, escalate_after_failures: escalateAfter };
}

function validateProfiles(profiles, errors) {
  if (profiles !== undefined && !isPlainObject(profiles)) {
    errors.push('model_policy.profiles must be an object');
    return validateProfiles(undefined, []);
  }
  if (profiles) {
    for (const key of Object.keys(profiles)) {
      if (!MODEL_TIERS.includes(key)) errors.push(`model_policy.profiles has unknown tier "${key}"`);
    }
  }
  return Object.fromEntries(
    MODEL_TIERS.map(tier => [tier, validateProfileOverride(tier, profiles?.[tier], errors)])
  );
}

function validateDispatch(dispatch, models, profiles, errors, warnings) {
  if (dispatch === undefined) return {};
  if (!isPlainObject(dispatch)) {
    errors.push('model_policy.dispatch must be an object');
    return {};
  }
  const normalized = {};
  for (const [level, modelId] of Object.entries(dispatch)) {
    if (!TASK_COMPLEXITY_LEVELS.includes(level)) {
      errors.push(`model_policy.dispatch has unsupported complexity "${level}"`);
      continue;
    }
    if (typeof modelId !== 'string' || !modelId.trim()) {
      errors.push(`model_policy.dispatch.${level} must be a nonempty string`);
      continue;
    }
    const trimmed = modelId.trim();
    const matched = models.find(entry => matchModelPattern(entry.match, trimmed));
    if (!matched) {
      errors.push(`model_policy.dispatch.${level} model "${trimmed}" is not registered in model_policy.models`);
      continue;
    }
    if (!profiles[matched.tier].allowed_complexity.includes(level)) {
      warnings.push(
        `model_policy.dispatch.${level} maps to "${trimmed}" (tier "${matched.tier}"), whose allowed_complexity does not include "${level}"`
      );
    }
    normalized[level] = trimmed;
  }
  return normalized;
}

function validateReviewPolicy(review, errors) {
  if (review === undefined) return { require_different_model: [] };
  if (!isPlainObject(review)) {
    errors.push('model_policy.review must be an object');
    return { require_different_model: [] };
  }
  for (const key of Object.keys(review)) {
    if (key !== 'require_different_model') {
      errors.push(`model_policy.review has unsupported field "${key}"`);
    }
  }
  const req = review.require_different_model;
  if (req === undefined) return { require_different_model: [] };
  if (
    !Array.isArray(req) ||
    req.some(level => !TASK_COMPLEXITY_LEVELS.includes(level)) ||
    new Set(req).size !== req.length
  ) {
    errors.push(`model_policy.review.require_different_model must be a unique subset of ${TASK_COMPLEXITY_LEVELS.join(', ')}`);
    return { require_different_model: [] };
  }
  return { require_different_model: [...req] };
}

export function validateModelPolicy(policy) {
  if (policy === undefined) {
    return { ok: true, enabled: false, errors: [], warnings: [], normalized: null };
  }
  const errors = [];
  const warnings = [];
  if (!isPlainObject(policy)) {
    return { ok: false, enabled: true, errors: ['model_policy must be an object'], warnings, normalized: null };
  }
  const allowedTopKeys = new Set(['unmapped', 'models', 'dispatch', 'profiles', 'review']);
  for (const key of Object.keys(policy)) {
    if (!allowedTopKeys.has(key)) errors.push(`model_policy has unsupported field "${key}"`);
  }
  if (!MODEL_TIERS.includes(policy.unmapped)) {
    errors.push(`model_policy.unmapped is required and must be one of: ${MODEL_TIERS.join(', ')}`);
  }

  const models = validateModelsList(policy.models, errors);
  const profiles = validateProfiles(policy.profiles, errors);
  const dispatch = validateDispatch(policy.dispatch, models, profiles, errors, warnings);
  const review = validateReviewPolicy(policy.review, errors);

  return {
    ok: errors.length === 0,
    enabled: true,
    errors,
    warnings,
    normalized: errors.length === 0 ? { unmapped: policy.unmapped, models, dispatch, profiles, review } : null,
  };
}

export function resolveModelTier(policy, modelIdentity) {
  if (!policy) {
    return {
      configured: false,
      tier: modelIdentity?.tier || null,
      profile: null,
      prompt_variant: 'full',
      model: modelIdentity?.model || null,
      source: modelIdentity?.source || 'unknown',
      used_unmapped: false,
    };
  }
  const checked = policy.profiles ? { ok: true, normalized: policy } : validateModelPolicy(policy);
  if (!checked.ok || !checked.normalized) {
    throw new Error(`Invalid model_policy: ${checked.errors.join('; ')}`);
  }
  const norm = checked.normalized;
  const source = modelIdentity?.source || 'unknown';
  const model = source === 'unknown' ? null : (modelIdentity?.model || null);

  if (!model) {
    const tier = norm.unmapped;
    return {
      configured: true,
      tier,
      profile: norm.profiles[tier],
      prompt_variant: norm.profiles[tier].prompt_variant,
      model: null,
      source: 'unknown',
      used_unmapped: true,
    };
  }

  const matched = norm.models.find(entry => matchModelPattern(entry.match, model));
  const tier = matched ? matched.tier : norm.unmapped;
  return {
    configured: true,
    tier,
    profile: norm.profiles[tier],
    prompt_variant: norm.profiles[tier].prompt_variant,
    model,
    source,
    used_unmapped: !matched,
  };
}

/** D6: unknown model identity falls back to agent's current model under `unmapped` tier without blocking. */
export function checkDispatchEligibility(policy, { complexity, modelIdentity } = {}) {
  if (!TASK_COMPLEXITY_LEVELS.includes(complexity)) {
    throw new Error(`Invalid task complexity: ${String(complexity)}`);
  }
  if (!policy) {
    return {
      allowed: true,
      configured: false,
      fallback_current_model: false,
      tier: modelIdentity?.tier || null,
      prompt_variant: 'full',
      reason: null,
      warning: null,
    };
  }
  const resolved = resolveModelTier(policy, modelIdentity);
  if (resolved.source === 'unknown') {
    return {
      allowed: true,
      configured: true,
      fallback_current_model: true,
      tier: resolved.tier,
      prompt_variant: resolved.prompt_variant,
      reason: null,
      warning: `Model identity is unknown; proceeding with current agent model under unmapped tier "${resolved.tier}"`,
    };
  }
  const allowed = resolved.profile.allowed_complexity.includes(complexity);
  if (allowed) {
    return {
      allowed: true,
      configured: true,
      fallback_current_model: false,
      tier: resolved.tier,
      prompt_variant: resolved.prompt_variant,
      reason: null,
      warning: null,
    };
  }
  return {
    allowed: false,
    configured: true,
    fallback_current_model: false,
    tier: resolved.tier,
    prompt_variant: resolved.prompt_variant,
    allowed_complexity: [...resolved.profile.allowed_complexity],
    reason: `Model "${resolved.model}" (tier "${resolved.tier}") is not allowed for "${complexity}" complexity tasks (allowed: ${resolved.profile.allowed_complexity.join(', ')})`,
    suggestion: 'Escalate to a higher-tier model, or split along disjoint module owns if possible (never create overlapping owns).',
  };
}

export function evaluateEscalation(policy, { tier, failureCount, maxRetries = 3 } = {}) {
  const effectiveTier = MODEL_TIERS.includes(tier) ? tier : (policy?.unmapped || 'standard');
  const norm = policy ? (policy.profiles ? policy : validateModelPolicy(policy).normalized) : null;
  const threshold = norm?.profiles?.[effectiveTier]?.escalate_after_failures ?? maxRetries;
  const idx = MODEL_TIERS.indexOf(effectiveTier);
  const nextTier = idx >= 0 && idx < MODEL_TIERS.length - 1 ? MODEL_TIERS[idx + 1] : null;

  if (failureCount < threshold) {
    return { action: 'retry', current_tier: effectiveTier, next_tier: null, threshold };
  }
  if (nextTier) {
    return {
      action: 'escalate',
      current_tier: effectiveTier,
      next_tier: nextTier,
      threshold,
      dispatch_model: norm?.dispatch?.[nextTier === 'strong' ? 'high' : 'medium'] || null,
    };
  }
  return { action: 'circuit_break', current_tier: effectiveTier, next_tier: null, threshold };
}

export function evaluateReviewIndependence(policy, { complexity, executedBy, reviewedBy } = {}) {
  const norm = policy ? (policy.profiles ? policy : validateModelPolicy(policy).normalized) : null;
  const required = Boolean(norm?.review?.require_different_model?.includes(complexity));
  const execKnown = Boolean(executedBy && executedBy.source !== 'unknown' && executedBy.model);
  const revKnown = Boolean(reviewedBy && reviewedBy.source !== 'unknown' && reviewedBy.model);

  if (execKnown && revKnown) {
    const same = executedBy.model === reviewedBy.model;
    if (same && required) {
      return {
        ok: false,
        required: true,
        model_independence: 'same_model',
        errors: [
          `Heterogeneous review required for "${complexity}" task: reviewer model "${reviewedBy.model}" matches implementer model`,
        ],
        warnings: [],
      };
    }
    return {
      ok: true,
      required,
      model_independence: same ? 'same_model' : 'verified',
      errors: [],
      warnings: [],
    };
  }

  // D6: When identity is unknown, do not block execution; mark model_independence as unverified.
  const warnings = required
    ? [
        `Heterogeneous review configured for "${complexity}" task, but model identity is unknown; allowing with model_independence="unverified"`,
      ]
    : [];
  return {
    ok: true,
    required,
    model_independence: 'unverified',
    errors: [],
    warnings,
  };
}
