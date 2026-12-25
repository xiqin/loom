/** Shared model identity normalization for handoffs, task states, and review receipts. */

export const MODEL_IDENTITY_SOURCES = Object.freeze(['host', 'declared', 'unknown']);
export const MODEL_TIERS = Object.freeze(['light', 'standard', 'strong']);

export function normalizeModelIdentity(value, label = 'model identity') {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }

  const allowedKeys = new Set(['host', 'model', 'tier', 'source']);
  for (const key of Object.keys(value)) {
    if (!allowedKeys.has(key)) {
      throw new Error(`${label} contains unsupported field "${key}"`);
    }
  }

  const source = value.source;
  if (typeof source !== 'string' || !MODEL_IDENTITY_SOURCES.includes(source)) {
    throw new Error(`${label}.source must be one of: ${MODEL_IDENTITY_SOURCES.join(', ')}`);
  }

  let host = null;
  if (value.host !== undefined && value.host !== null) {
    if (typeof value.host !== 'string' || !value.host.trim()) {
      throw new Error(`${label}.host must be a nonempty string or null`);
    }
    host = value.host.trim();
  }

  let tier = null;
  if (value.tier !== undefined && value.tier !== null) {
    if (typeof value.tier !== 'string' || !MODEL_TIERS.includes(value.tier)) {
      throw new Error(`${label}.tier must be one of: ${MODEL_TIERS.join(', ')} or null`);
    }
    tier = value.tier;
  }

  let model;
  if (source === 'unknown') {
    if (value.model !== undefined && value.model !== null) {
      throw new Error(`${label}.model must be null when source is "unknown"`);
    }
    model = null;
  } else {
    if (typeof value.model !== 'string' || !value.model.trim()) {
      throw new Error(`${label}.model must be a nonempty string when source is "${source}"`);
    }
    model = value.model.trim();
  }

  return { host, model, tier, source };
}

export function buildCliModelIdentity({ host, model, tier, identitySource }, label = 'model identity') {
  const hasAny = host !== undefined || model !== undefined || tier !== undefined || identitySource !== undefined;
  if (!hasAny) return undefined;
  const source = identitySource || (model ? 'declared' : 'unknown');
  return normalizeModelIdentity(
    {
      host: host ?? null,
      model: source === 'unknown' ? null : (model ?? null),
      tier: tier ?? null,
      source,
    },
    label
  );
}
