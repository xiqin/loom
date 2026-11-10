import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';
import { readQualityInputs } from './quality-profile.js';

function sha256(content) {
  return createHash('sha256').update(content).digest('hex');
}

function isInside(base, candidate) {
  const rel = relative(resolve(base), resolve(candidate));
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/** Hash a file or directory deterministically without loading it into model context. */
export function fingerprintPath(path) {
  if (!existsSync(path)) return null;
  const stats = statSync(path);
  if (stats.isFile()) return sha256(readFileSync(path));

  const rows = [];
  const walk = (dir, prefix = '') => {
    const entries = readdirSync(dir, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const child = resolve(dir, entry.name);
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(child, rel);
      else rows.push(`${rel}\0${sha256(readFileSync(child))}`);
    }
  };
  walk(path);
  return sha256(rows.join('\n'));
}

/** Resolve a declared artifact while preventing paths outside project/spec roots. */
export function resolveTrackedPath(specDir, projectRoot, declaredPath) {
  if (typeof declaredPath !== 'string' || declaredPath.trim() === '') return null;
  const value = declaredPath.replace(/\\/g, '/').replace(/\/$/, '');
  if (!value || isAbsolute(value)) return null;

  const specLocal = /^(?:spec\.md|plan\.md|requirements\.json|traceability\.json|quality-inputs\.json|quality-report\.json|artifact-analysis\.json|convergence-report\.json|review-request\.md|review-response\.md|progress\.md|pipeline\.state\.json|test-report\.md|verify-report\.md|qa-[^/]+\.md|manual-checklist\.md|sources|tasks|task-states|handoffs|evidence|receipts|findings|implementation-packets)(?:\/|$)/;
  const base = specLocal.test(value) ? specDir : projectRoot;
  const candidate = resolve(base, value);
  return isInside(base, candidate) ? candidate : null;
}

function fingerprintDeclaredPath(declared, options) {
  const path = resolveTrackedPath(options.specDir, options.projectRoot, declared);
  if (!path) return null;
  // A manifest hash alone cannot detect edits to the actual bound project files.
  if (declared === 'quality-inputs.json' && existsSync(path)) {
    readQualityInputs(options.projectRoot, options.specDir);
  }
  return fingerprintPath(path);
}

export function fingerprintDeclaredPaths(paths, options) {
  const result = {};
  for (const declared of [...new Set(paths || [])].sort()) {
    const digest = fingerprintDeclaredPath(declared, options);
    if (digest) result[declared] = digest;
  }
  return result;
}

export function compareFingerprints(expected, options) {
  const stale = [];
  for (const [declared, digest] of Object.entries(expected || {})) {
    try {
      const actual = fingerprintDeclaredPath(declared, options);
      if (!actual) stale.push({ path: declared, reason: 'missing' });
      else if (actual !== digest) stale.push({ path: declared, reason: 'changed' });
    } catch (error) {
      stale.push({ path: declared, reason: 'invalid', error: error.message });
    }
  }
  return stale;
}

export function sha256File(path) {
  if (!existsSync(path) || !statSync(path).isFile()) return null;
  return sha256(readFileSync(path));
}
