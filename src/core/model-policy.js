/** User-configured model policy validation, tier resolution, escalation, and review independence checks. */
import { MODEL_TIERS } from './model-identity.js';
import { TASK_COMPLEXITY_LEVELS } from './task-scheduler.js';

export const PROMPT_VARIANTS = Object.freeze(['concise', 'full']);
export const REASONING_EFFORT_LEVELS = Object.freeze([
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
]);

const NORMALIZED_POLICIES = new WeakSet();

export const DEFAULT_MODEL_PROFILES = Object.freeze({
  light: Object.freeze({
    prompt_variant: 'concise',
    allowed_complexity: Object.freeze(['low']),
    escalate_after_failures: 1,
    reasoning_effort: null,
    elastic_owns: false,
    macro_packet: false,
  }),
  standard: Object.freeze({
    prompt_variant: 'full',
    allowed_complexity: Object.freeze(['low', 'medium']),
    escalate_after_failures: 2,
    reasoning_effort: null,
    elastic_owns: false,
    macro_packet: false,
  }),
  strong: Object.freeze({
    prompt_variant: 'full',
    allowed_complexity: Object.freeze(['low', 'medium', 'high']),
    escalate_after_failures: 3,
    reasoning_effort: null,
    elastic_owns: true,
    macro_packet: true,
  }),
});

export const MACRO_PACKET_COMPLEXITY_THRESHOLDS = Object.freeze({
  maxLowOwns: 6,
  minMediumDependsOn: 4,
  maxLowBehaviors: 8,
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
      reasoning_effort: base.reasoning_effort,
      elastic_owns: base.elastic_owns,
      macro_packet: base.macro_packet,
    };
  }
  if (!isPlainObject(override)) {
    errors.push(`model_policy.profiles.${tier} must be an object`);
    return { ...base, allowed_complexity: [...base.allowed_complexity] };
  }
  for (const key of Object.keys(override)) {
    if (
      ![
        'prompt_variant',
        'allowed_complexity',
        'escalate_after_failures',
        'reasoning_effort',
        'elastic_owns',
        'macro_packet',
      ].includes(key)
    ) {
      errors.push(`model_policy.profiles.${tier} has unsupported field "${key}"`);
    }
  }

  let promptVariant = base.prompt_variant;
  if (override.prompt_variant !== undefined) {
    if (!PROMPT_VARIANTS.includes(override.prompt_variant)) {
      errors.push(
        `model_policy.profiles.${tier}.prompt_variant must be one of: ${PROMPT_VARIANTS.join(', ')}`
      );
    } else {
      promptVariant = override.prompt_variant;
    }
  }

  let allowed = [...base.allowed_complexity];
  if (override.allowed_complexity !== undefined) {
    if (
      !Array.isArray(override.allowed_complexity) ||
      override.allowed_complexity.length === 0 ||
      override.allowed_complexity.some((c) => !TASK_COMPLEXITY_LEVELS.includes(c)) ||
      new Set(override.allowed_complexity).size !== override.allowed_complexity.length
    ) {
      errors.push(
        `model_policy.profiles.${tier}.allowed_complexity must be a nonempty unique subset of ${TASK_COMPLEXITY_LEVELS.join(', ')}`
      );
    } else {
      allowed = [...override.allowed_complexity];
    }
  }

  let escalateAfter = base.escalate_after_failures;
  if (override.escalate_after_failures !== undefined) {
    if (
      !Number.isInteger(override.escalate_after_failures) ||
      override.escalate_after_failures < 1
    ) {
      errors.push(`model_policy.profiles.${tier}.escalate_after_failures must be an integer >= 1`);
    } else {
      escalateAfter = override.escalate_after_failures;
    }
  }

  let reasoningEffort = base.reasoning_effort;
  if (override.reasoning_effort !== undefined) {
    if (!REASONING_EFFORT_LEVELS.includes(override.reasoning_effort)) {
      errors.push(
        `model_policy.profiles.${tier}.reasoning_effort must be one of: ${REASONING_EFFORT_LEVELS.join(', ')}`
      );
    } else {
      reasoningEffort = override.reasoning_effort;
    }
  }

  let elasticOwns = base.elastic_owns;
  if (override.elastic_owns !== undefined) {
    if (typeof override.elastic_owns !== 'boolean') {
      errors.push(`model_policy.profiles.${tier}.elastic_owns must be a boolean`);
    } else {
      elasticOwns = override.elastic_owns;
    }
  }

  let macroPacket = base.macro_packet;
  if (override.macro_packet !== undefined) {
    if (typeof override.macro_packet !== 'boolean') {
      errors.push(`model_policy.profiles.${tier}.macro_packet must be a boolean`);
    } else {
      macroPacket = override.macro_packet;
    }
  }

  return {
    prompt_variant: promptVariant,
    allowed_complexity: allowed,
    escalate_after_failures: escalateAfter,
    reasoning_effort: reasoningEffort,
    elastic_owns: elasticOwns,
    macro_packet: macroPacket,
  };
}

function validateProfiles(profiles, errors) {
  if (profiles !== undefined && !isPlainObject(profiles)) {
    errors.push('model_policy.profiles must be an object');
    return validateProfiles(undefined, []);
  }
  if (profiles) {
    for (const key of Object.keys(profiles)) {
      if (!MODEL_TIERS.includes(key))
        errors.push(`model_policy.profiles has unknown tier "${key}"`);
    }
  }
  return Object.fromEntries(
    MODEL_TIERS.map((tier) => [tier, validateProfileOverride(tier, profiles?.[tier], errors)])
  );
}

function validateDispatch(dispatch, models, profiles, errors, warnings, label = 'model_policy.dispatch') {
  if (dispatch === undefined) return { dispatch: {}, dispatchTargets: {} };
  if (!isPlainObject(dispatch)) {
    errors.push(`${label} must be an object`);
    return { dispatch: {}, dispatchTargets: {} };
  }
  const normalized = {};
  const dispatchTargets = {};
  for (const [level, rawTarget] of Object.entries(dispatch)) {
    if (!TASK_COMPLEXITY_LEVELS.includes(level)) {
      errors.push(`${label} has unsupported complexity "${level}"`);
      continue;
    }

    let modelId;
    let explicitEffort = null;
    if (typeof rawTarget === 'string') {
      if (!rawTarget.trim()) {
        errors.push(
          `${label}.${level} must be a nonempty string or { model, reasoning_effort? } object`
        );
        continue;
      }
      modelId = rawTarget.trim();
    } else if (isPlainObject(rawTarget)) {
      for (const key of Object.keys(rawTarget)) {
        if (key !== 'model' && key !== 'reasoning_effort') {
          errors.push(`${label}.${level} has unsupported field "${key}"`);
        }
      }
      if (typeof rawTarget.model !== 'string' || !rawTarget.model.trim()) {
        errors.push(`${label}.${level}.model must be a nonempty string`);
        continue;
      }
      modelId = rawTarget.model.trim();
      if (rawTarget.reasoning_effort !== undefined) {
        if (!REASONING_EFFORT_LEVELS.includes(rawTarget.reasoning_effort)) {
          errors.push(
            `${label}.${level}.reasoning_effort must be one of: ${REASONING_EFFORT_LEVELS.join(', ')}`
          );
          continue;
        }
        explicitEffort = rawTarget.reasoning_effort;
      }
    } else {
      errors.push(
        `${label}.${level} must be a nonempty string or { model, reasoning_effort? } object`
      );
      continue;
    }

    const matched = models.find((entry) => matchModelPattern(entry.match, modelId));
    if (!matched) {
      errors.push(
        `${label}.${level} model "${modelId}" is not registered in model_policy.models`
      );
      continue;
    }
    if (!profiles[matched.tier].allowed_complexity.includes(level)) {
      warnings.push(
        `${label}.${level} maps to "${modelId}" (tier "${matched.tier}"), whose allowed_complexity does not include "${level}"`
      );
    }
    normalized[level] = modelId;
    dispatchTargets[level] = {
      model: modelId,
      tier: matched.tier,
      reasoning_effort: explicitEffort,
    };
  }
  return { dispatch: normalized, dispatchTargets };
}

function validateReviewPolicy(review, models, profiles, errors, warnings) {
  if (review === undefined) return { require_different_model: [], dispatch: {}, dispatchTargets: {} };
  if (!isPlainObject(review)) {
    errors.push('model_policy.review must be an object');
    return { require_different_model: [], dispatch: {}, dispatchTargets: {} };
  }
  for (const key of Object.keys(review)) {
    if (key !== 'require_different_model' && key !== 'dispatch') {
      errors.push(`model_policy.review has unsupported field "${key}"`);
    }
  }
  const req = review.require_different_model;
  const reviewDispatch = validateDispatch(
    review.dispatch,
    models,
    profiles,
    errors,
    warnings,
    'model_policy.review.dispatch'
  );
  if (req === undefined) {
    return {
      require_different_model: [],
      dispatch: reviewDispatch.dispatch,
      dispatchTargets: reviewDispatch.dispatchTargets,
    };
  }
  if (
    !Array.isArray(req) ||
    req.some((level) => !TASK_COMPLEXITY_LEVELS.includes(level)) ||
    new Set(req).size !== req.length
  ) {
    errors.push(
      `model_policy.review.require_different_model must be a unique subset of ${TASK_COMPLEXITY_LEVELS.join(', ')}`
    );
    return {
      require_different_model: [],
      dispatch: reviewDispatch.dispatch,
      dispatchTargets: reviewDispatch.dispatchTargets,
    };
  }
  return {
    require_different_model: [...req],
    dispatch: reviewDispatch.dispatch,
    dispatchTargets: reviewDispatch.dispatchTargets,
  };
}

export function validateModelPolicy(policy) {
  if (policy === undefined) {
    return { ok: true, enabled: false, errors: [], warnings: [], normalized: null };
  }
  const errors = [];
  const warnings = [];
  if (!isPlainObject(policy)) {
    return {
      ok: false,
      enabled: true,
      errors: ['model_policy must be an object'],
      warnings,
      normalized: null,
    };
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
  const { dispatch, dispatchTargets } = validateDispatch(
    policy.dispatch,
    models,
    profiles,
    errors,
    warnings
  );
  const review = validateReviewPolicy(policy.review, models, profiles, errors, warnings);

  let normalized = null;
  if (errors.length === 0) {
    normalized = {
      unmapped: policy.unmapped,
      models,
      dispatch,
      dispatch_targets: dispatchTargets,
      profiles,
      review: {
        require_different_model: review.require_different_model,
        dispatch: review.dispatch,
        dispatch_targets: review.dispatchTargets,
      },
    };
    NORMALIZED_POLICIES.add(normalized);
  }

  return {
    ok: errors.length === 0,
    enabled: true,
    errors,
    warnings,
    normalized,
  };
}

function ensureNormalizedPolicy(policy) {
  if (NORMALIZED_POLICIES.has(policy)) return policy;
  const checked = validateModelPolicy(policy);
  if (!checked.ok || !checked.normalized) {
    throw new Error(`Invalid model_policy: ${checked.errors.join('; ')}`);
  }
  return checked.normalized;
}

export function resolveModelTier(policy, modelIdentity) {
  if (!policy) {
    return {
      configured: false,
      tier: modelIdentity?.tier || null,
      profile: null,
      prompt_variant: 'full',
      reasoning_effort: null,
      elastic_owns: false,
      model: modelIdentity?.model || null,
      source: modelIdentity?.source || 'unknown',
      used_unmapped: false,
    };
  }
  const norm = ensureNormalizedPolicy(policy);
  const source = modelIdentity?.source || 'unknown';
  const model = source === 'unknown' ? null : modelIdentity?.model || null;

  if (!model) {
    const tier = norm.unmapped;
    return {
      configured: true,
      tier,
      profile: norm.profiles[tier],
      prompt_variant: norm.profiles[tier].prompt_variant,
      reasoning_effort: norm.profiles[tier].reasoning_effort ?? null,
      elastic_owns: norm.profiles[tier].elastic_owns === true,
      model: null,
      source: 'unknown',
      used_unmapped: true,
    };
  }

  const matched = norm.models.find((entry) => matchModelPattern(entry.match, model));
  const tier = matched ? matched.tier : norm.unmapped;
  return {
    configured: true,
    tier,
    profile: norm.profiles[tier],
    prompt_variant: norm.profiles[tier].prompt_variant,
    reasoning_effort: norm.profiles[tier].reasoning_effort ?? null,
    elastic_owns: norm.profiles[tier].elastic_owns === true,
    model,
    source,
    used_unmapped: !matched,
  };
}

/** Resolve target model & effective reasoning_effort for a complexity level (`dispatch` override > `profiles` default > null). */
export function resolveDispatchTarget(policy, complexity) {
  if (!TASK_COMPLEXITY_LEVELS.includes(complexity)) {
    throw new Error(`Invalid task complexity: ${String(complexity)}`);
  }
  if (!policy) {
    return {
      configured: false,
      complexity,
      model: null,
      tier: null,
      prompt_variant: 'full',
      reasoning_effort: null,
      reasoning_effort_source: 'default',
    };
  }
  const norm = ensureNormalizedPolicy(policy);
  const target = norm.dispatch_targets?.[complexity];
  if (target) {
    const profile = norm.profiles[target.tier];
    const effort = target.reasoning_effort ?? profile.reasoning_effort ?? null;
    const effortSource = target.reasoning_effort
      ? 'dispatch'
      : profile.reasoning_effort
        ? 'profile'
        : 'default';
    return {
      configured: true,
      complexity,
      model: target.model,
      tier: target.tier,
      prompt_variant: profile.prompt_variant,
      reasoning_effort: effort,
      reasoning_effort_source: effortSource,
    };
  }
  const fallbackTier = norm.unmapped;
  const fallbackProfile = norm.profiles[fallbackTier];
  return {
    configured: true,
    complexity,
    model: null,
    tier: fallbackTier,
    prompt_variant: fallbackProfile.prompt_variant,
    reasoning_effort: fallbackProfile.reasoning_effort ?? null,
    reasoning_effort_source: fallbackProfile.reasoning_effort ? 'profile' : 'default',
  };
}

/** Resolve an explicitly configured reviewer target. Missing reviewer dispatch uses the host model. */
export function resolveReviewDispatchTarget(policy, complexity) {
  if (!TASK_COMPLEXITY_LEVELS.includes(complexity)) {
    throw new Error(`Invalid task complexity: ${String(complexity)}`);
  }
  if (!policy) {
    return {
      configured: false,
      complexity,
      model: null,
      tier: null,
      prompt_variant: 'full',
      reasoning_effort: null,
      reasoning_effort_source: 'default',
      fallback_current_model: true,
    };
  }
  const norm = ensureNormalizedPolicy(policy);
  const target = norm.review?.dispatch_targets?.[complexity];
  if (!target) {
    return {
      configured: false,
      complexity,
      model: null,
      tier: null,
      prompt_variant: 'full',
      reasoning_effort: null,
      reasoning_effort_source: 'default',
      fallback_current_model: true,
    };
  }
  const profile = norm.profiles[target.tier];
  const effort = target.reasoning_effort ?? profile.reasoning_effort ?? null;
  return {
    configured: true,
    complexity,
    model: target.model,
    tier: target.tier,
    prompt_variant: profile.prompt_variant,
    reasoning_effort: effort,
    reasoning_effort_source: target.reasoning_effort
      ? 'review.dispatch'
      : profile.reasoning_effort
        ? 'profile'
        : 'default',
    fallback_current_model: false,
  };
}

/** Resolve a role target and replace an absent configured model with the host model. */
export function resolveEffectiveDispatchTarget(
  policy,
  { role = 'implementer', complexity, hostModelIdentity } = {}
) {
  if (role !== 'implementer' && role !== 'reviewer') {
    throw new Error(`Invalid dispatch role: ${role}`);
  }
  const selected = role === 'reviewer'
    ? resolveReviewDispatchTarget(policy, complexity)
    : resolveDispatchTarget(policy, complexity);
  if (selected.model || !policy) {
    return {
      ...selected,
      configured_model: selected.model,
      model_source: selected.model ? 'policy' : (hostModelIdentity?.source || 'unknown'),
      model: selected.model || hostModelIdentity?.model || null,
      fallback_current_model: !selected.model,
    };
  }

  const norm = ensureNormalizedPolicy(policy);
  const host = resolveModelTier(norm, hostModelIdentity);
  const hostProfile = host.profile;
  const hostEffort = hostProfile?.reasoning_effort ?? null;
  return {
    ...selected,
    configured: false,
    model: host.model,
    configured_model: null,
    tier: host.tier,
    prompt_variant: host.prompt_variant,
    reasoning_effort: hostEffort ?? selected.reasoning_effort ?? null,
    reasoning_effort_source: hostEffort ? 'host-profile' : 'default',
    model_source: host.source,
    fallback_current_model: true,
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
      reasoning_effort: null,
      reason: null,
      warning: null,
    };
  }
  const norm = ensureNormalizedPolicy(policy);
  const resolved = resolveModelTier(norm, modelIdentity);
  const dispatchTarget = norm.dispatch_targets?.[complexity];
  const effectiveEffort =
    resolved.model && dispatchTarget?.model === resolved.model && dispatchTarget.reasoning_effort
      ? dispatchTarget.reasoning_effort
      : (resolved.reasoning_effort ?? null);

  if (resolved.source === 'unknown') {
    return {
      allowed: true,
      configured: true,
      fallback_current_model: true,
      tier: resolved.tier,
      prompt_variant: resolved.prompt_variant,
      reasoning_effort: resolved.reasoning_effort ?? null,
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
      reasoning_effort: effectiveEffort,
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
    reasoning_effort: effectiveEffort,
    allowed_complexity: [...resolved.profile.allowed_complexity],
    reason: `Model "${resolved.model}" (tier "${resolved.tier}") is not allowed for "${complexity}" complexity tasks (allowed: ${resolved.profile.allowed_complexity.join(', ')})`,
    suggestion:
      'Escalate to a higher-tier model, or split along disjoint module owns if possible (never create overlapping owns).',
  };
}

function resolveEscalationDispatch(norm, nextTier) {
  if (!norm) return { dispatch_model: null, dispatch_reasoning_effort: null };
  const nextComplexity = nextTier === 'strong' ? 'high' : 'medium';
  const nextTarget = norm.dispatch_targets?.[nextComplexity] || null;
  const profileEffort = norm.profiles?.[nextTier]?.reasoning_effort ?? null;
  return {
    dispatch_model: nextTarget?.model || null,
    dispatch_reasoning_effort: nextTarget?.reasoning_effort ?? profileEffort,
  };
}

export function evaluateEscalation(policy, { tier, failureCount, maxRetries = 3 } = {}) {
  const norm = policy ? ensureNormalizedPolicy(policy) : null;
  const effectiveTier = MODEL_TIERS.includes(tier) ? tier : norm?.unmapped || 'standard';
  const currentProfile = norm?.profiles?.[effectiveTier] || null;
  const threshold = currentProfile?.escalate_after_failures ?? maxRetries;
  const idx = MODEL_TIERS.indexOf(effectiveTier);
  const nextTier = idx >= 0 && idx < MODEL_TIERS.length - 1 ? MODEL_TIERS[idx + 1] : null;

  if (failureCount < threshold) {
    return {
      action: 'retry',
      current_tier: effectiveTier,
      next_tier: null,
      threshold,
      reasoning_effort: currentProfile?.reasoning_effort ?? null,
    };
  }
  if (nextTier) {
    return {
      action: 'escalate',
      current_tier: effectiveTier,
      next_tier: nextTier,
      threshold,
      ...resolveEscalationDispatch(norm, nextTier),
    };
  }
  return { action: 'circuit_break', current_tier: effectiveTier, next_tier: null, threshold };
}

export function evaluateReviewIndependence(policy, { complexity, executedBy, reviewedBy } = {}) {
  const norm = policy ? ensureNormalizedPolicy(policy) : null;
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

/** Determine whether elastic_owns is enabled for a model tier or model identity under model_policy. */
export function resolveElasticOwns(policy, { tier, modelIdentity } = {}) {
  if (!policy) {
    return { enabled: false, configured: false, tier: tier || modelIdentity?.tier || null };
  }
  const norm = ensureNormalizedPolicy(policy);
  if (tier && MODEL_TIERS.includes(tier)) {
    return {
      enabled: norm.profiles[tier]?.elastic_owns === true,
      configured: true,
      tier,
    };
  }
  const resolved = resolveModelTier(norm, modelIdentity);
  return {
    enabled: resolved.elastic_owns === true,
    configured: true,
    tier: resolved.tier,
  };
}

/** Resolve relaxed Macro-Packet complexity floor thresholds when a tier (e.g., strong) enables macro_packet. */
export function resolveMacroPacketThresholds(policy, { tier, modelIdentity } = {}) {
  if (!policy) {
    return { enabled: false, configured: false, tier: tier || modelIdentity?.tier || null, thresholds: {} };
  }
  const norm = ensureNormalizedPolicy(policy);
  const effectiveTier = tier && MODEL_TIERS.includes(tier)
    ? tier
    : resolveModelTier(norm, modelIdentity).tier;
  const enabled = norm.profiles[effectiveTier]?.macro_packet === true;
  return {
    enabled,
    configured: true,
    tier: effectiveTier,
    thresholds: enabled ? { ...MACRO_PACKET_COMPLEXITY_THRESHOLDS } : {},
  };
}
