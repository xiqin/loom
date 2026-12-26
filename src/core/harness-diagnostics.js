/**
 * harness-diagnostics.js — 目标项目可观测/可操作测试脚手架诊断（App Harness Readiness）
 *
 * 检查目标项目是否具备让 AI 端到端启动、观测、注入异常并采集证据的运行态脚手架。
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import yaml from 'js-yaml';

export const PROBE_KINDS = Object.freeze([
  'happy-path',
  'failure',
  'degradation',
  'resource',
  'ui',
]);
export const HTTP_METHODS = Object.freeze(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD']);

const DEFAULT_HARNESS_FILES = ['.loom/harness.json', '.loom/harness.yaml', '.loom/harness.yml'];

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasUnsafeText(value) {
  return typeof value !== 'string' || !value.trim() || /[\r\n\0]/.test(value);
}

function validateStringArray(values, label, errors) {
  if (values === undefined) return;
  if (
    !Array.isArray(values) ||
    values.some((item) => typeof item !== 'string' || /[\r\n\0]/.test(item))
  ) {
    errors.push(`${label} must be an array of single-line strings without NUL bytes`);
  }
}

function validateEnvMap(env, label, errors) {
  if (env === undefined) return;
  if (!isPlainObject(env)) {
    errors.push(`${label} must be an object of string values`);
    return;
  }
  for (const [key, value] of Object.entries(env)) {
    if (!key.trim() || typeof value !== 'string' || /[\r\n\0]/.test(value)) {
      errors.push(`${label}.${key} must be a string without NUL or newline characters`);
    }
  }
}

function validateHttpUrl(value, label, errors) {
  if (typeof value !== 'string' || !/^https?:\/\//i.test(value)) {
    errors.push(`${label} must be an http:// or https:// URL`);
    return;
  }
  try {
    const parsed = new URL(value);
    if (!['http:', 'https:'].includes(parsed.protocol)) {
      errors.push(`${label} must use http or https protocol`);
    }
  } catch {
    errors.push(`${label} is not a valid URL`);
  }
}

function validateStatuses(values, label, errors) {
  if (values === undefined) return;
  if (
    !Array.isArray(values) ||
    values.length === 0 ||
    values.some((code) => !Number.isInteger(code) || code < 100 || code > 599)
  ) {
    errors.push(`${label} must be a nonempty array of HTTP status integers (100-599)`);
  }
}

function validateProbe(probe, index, seenIds, errors) {
  const prefix = `probes[${index}]`;
  if (!isPlainObject(probe)) {
    errors.push(`${prefix} must be an object`);
    return;
  }
  if (typeof probe.id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(probe.id)) {
    errors.push(`${prefix}.id must match ^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`);
  } else if (seenIds.has(probe.id)) {
    errors.push(`${prefix}.id duplicates "${probe.id}"`);
  } else {
    seenIds.add(probe.id);
  }
  if (!PROBE_KINDS.includes(probe.kind)) {
    errors.push(`${prefix}.kind must be one of: ${PROBE_KINDS.join(', ')}`);
  }
  const hasCommand = probe.command !== undefined;
  const hasUrl = probe.url !== undefined;
  if (hasCommand === hasUrl) {
    errors.push(`${prefix} must specify exactly one of "command" or "url"`);
  }
  if (hasCommand) {
    if (hasUnsafeText(probe.command))
      errors.push(`${prefix}.command must be a nonempty single-line string`);
    validateStringArray(probe.args, `${prefix}.args`, errors);
  }
  if (hasUrl) {
    validateHttpUrl(probe.url, `${prefix}.url`, errors);
    if (probe.method !== undefined && !HTTP_METHODS.includes(probe.method)) {
      errors.push(`${prefix}.method must be one of: ${HTTP_METHODS.join(', ')}`);
    }
    validateStatuses(probe.expected_status, `${prefix}.expected_status`, errors);
  }
  if (
    probe.timeout_ms !== undefined &&
    (!Number.isInteger(probe.timeout_ms) || probe.timeout_ms < 100 || probe.timeout_ms > 300000)
  ) {
    errors.push(`${prefix}.timeout_ms must be an integer between 100 and 300000`);
  }
  validateEnvMap(probe.env, `${prefix}.env`, errors);
}

function validateBoundedInt(value, min, max, label, errors) {
  if (value === undefined) return;
  if (!Number.isInteger(value) || value < min || value > max) {
    errors.push(`${label} must be an integer between ${min} and ${max}`);
  }
}

function validateStartConfig(start, errors) {
  if (start === undefined) return;
  if (!isPlainObject(start)) {
    errors.push('start must be an object');
    return;
  }
  if (hasUnsafeText(start.command))
    errors.push('start.command must be a nonempty single-line string');
  validateStringArray(start.args, 'start.args', errors);
  validateEnvMap(start.env, 'start.env', errors);
  validateBoundedInt(start.ready_timeout_ms, 100, 120000, 'start.ready_timeout_ms', errors);
  validateBoundedInt(start.teardown_timeout_ms, 100, 30000, 'start.teardown_timeout_ms', errors);
}

function validateHealthcheckConfig(healthcheck, errors) {
  if (healthcheck === undefined) return;
  if (!isPlainObject(healthcheck)) {
    errors.push('healthcheck must be an object');
    return;
  }
  const hasUrl = healthcheck.url !== undefined;
  const hasCommand = healthcheck.command !== undefined;
  if (hasUrl === hasCommand) {
    errors.push('healthcheck must specify exactly one of "url" or "command"');
  }
  if (hasUrl) {
    validateHttpUrl(healthcheck.url, 'healthcheck.url', errors);
    validateStatuses(healthcheck.expected_status, 'healthcheck.expected_status', errors);
  }
  if (hasCommand) {
    if (hasUnsafeText(healthcheck.command))
      errors.push('healthcheck.command must be a nonempty single-line string');
    validateStringArray(healthcheck.args, 'healthcheck.args', errors);
  }
  validateBoundedInt(healthcheck.interval_ms, 50, 5000, 'healthcheck.interval_ms', errors);
  validateBoundedInt(healthcheck.timeout_ms, 100, 120000, 'healthcheck.timeout_ms', errors);
}

export function validateHarnessConfig(config) {
  const errors = [];
  if (!isPlainObject(config)) {
    return { ok: false, errors: ['harness config must be an object'] };
  }
  if (config.schema_version !== 1) errors.push('harness config schema_version must be 1');
  validateStartConfig(config.start, errors);
  validateHealthcheckConfig(config.healthcheck, errors);
  if (config.probes !== undefined) {
    if (!Array.isArray(config.probes)) errors.push('probes must be an array');
    else {
      const seenIds = new Set();
      config.probes.forEach((probe, index) => validateProbe(probe, index, seenIds, errors));
    }
  }
  if (config.assumptions !== undefined)
    validateStringArray(config.assumptions, 'assumptions', errors);
  if (config.unverified !== undefined) validateStringArray(config.unverified, 'unverified', errors);
  return { ok: errors.length === 0, errors };
}

export function loadHarnessConfig(projectRoot, explicitPath = null) {
  const root = resolve(projectRoot);
  const candidates = explicitPath
    ? [isAbsolute(explicitPath) ? explicitPath : resolve(root, explicitPath)]
    : DEFAULT_HARNESS_FILES.map((rel) => join(root, rel));

  const found = candidates.find((candidate) => existsSync(candidate));
  if (!found) {
    return { exists: false, ok: false, path: null, config: null, errors: [] };
  }
  try {
    const raw = readFileSync(found, 'utf8');
    const parsed = found.endsWith('.json') ? JSON.parse(raw) : yaml.load(raw);
    const checked = validateHarnessConfig(parsed);
    return {
      exists: true,
      ok: checked.ok,
      path: found,
      config: checked.ok ? parsed : null,
      errors: checked.errors,
    };
  } catch (error) {
    return {
      exists: true,
      ok: false,
      path: found,
      config: null,
      errors: [`Failed to parse harness config: ${error.message}`],
    };
  }
}

function readPackageJson(root) {
  const pkgPath = join(root, 'package.json');
  if (!existsSync(pkgPath)) return null;
  try {
    return JSON.parse(readFileSync(pkgPath, 'utf8'));
  } catch {
    return null;
  }
}

function detectStartSignals(root, pkg, config) {
  const detected = [];
  if (config?.start?.command) {
    detected.push(`harness:${config.start.command}`);
  }
  const scripts = pkg?.scripts || {};
  for (const name of ['dev', 'start', 'serve', 'preview']) {
    if (scripts[name]) detected.push(`package.json#scripts.${name}`);
  }
  for (const file of ['server.js', 'server.ts', 'docker-compose.yml', 'compose.yaml', 'Makefile']) {
    if (existsSync(join(root, file))) detected.push(file);
  }
  return detected;
}

function detectSeedSignals(root, pkg, config) {
  const detected = [];
  if (config?.seed?.command) detected.push(`harness:${config.seed.command}`);
  for (const file of config?.seed?.files || []) {
    if (existsSync(resolve(root, file))) detected.push(`harness-file:${file}`);
  }
  const scripts = pkg?.scripts || {};
  for (const name of Object.keys(scripts)) {
    if (/seed|fixture|reset-db/i.test(name)) detected.push(`package.json#scripts.${name}`);
  }
  for (const rel of [
    'seeds',
    'fixtures',
    'tests/fixtures',
    'prisma/seed.ts',
    'prisma/seed.js',
    '.env.test',
    '.env.example',
  ]) {
    if (existsSync(join(root, rel))) detected.push(rel);
  }
  return detected;
}

function detectBrowserOrE2ESignals(root, pkg, config) {
  const detected = [];
  const deps = { ...pkg?.dependencies, ...pkg?.devDependencies };
  for (const dep of ['@playwright/test', 'playwright', 'cypress', 'puppeteer', 'supertest']) {
    if (deps[dep]) detected.push(`dep:${dep}`);
  }
  for (const rel of [
    'playwright.config.ts',
    'playwright.config.js',
    'cypress.config.ts',
    'cypress.config.js',
    'tests/e2e',
    'tests/acceptance',
  ]) {
    if (existsSync(join(root, rel))) detected.push(rel);
  }
  for (const probe of config?.probes || []) {
    detected.push(`probe:${probe.id}(${probe.kind})`);
  }
  return detected;
}

function detectFailureSignalSpecs(root) {
  const specsDir = join(root, 'specs');
  if (!existsSync(specsDir)) return [];
  const found = [];
  try {
    for (const entry of readdirSync(specsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const manifest = join(specsDir, entry.name, 'sources', 'failure-signals.json');
      if (existsSync(manifest)) found.push(`specs/${entry.name}/sources/failure-signals.json`);
    }
  } catch {
    return found;
  }
  return found;
}

function buildHealthcheckStatus(healthcheck) {
  if (!healthcheck) return { status: 'missing', mode: null, target: null };
  const mode = healthcheck.url ? 'http' : healthcheck.command ? 'command' : null;
  return { status: 'ready', mode, target: healthcheck.url || healthcheck.command || null };
}

function buildFailureDegradationStatus(probes, faultInjection, failureSpecs) {
  const failureProbes = probes
    .filter((p) => ['failure', 'degradation', 'resource'].includes(p.kind))
    .map((p) => p.id);
  const hasFaultInjection = Boolean(
    faultInjection &&
    (faultInjection.enabled ||
      faultInjection.entrypoints?.length ||
      faultInjection.env_flags?.length)
  );
  const ready = failureProbes.length > 0 || hasFaultInjection || failureSpecs.length > 0;
  return {
    status: ready ? 'ready' : 'missing',
    fault_injection: hasFaultInjection,
    failure_probes: failureProbes,
    failure_signal_manifests: failureSpecs,
  };
}

function buildHarnessChecks(loaded, config, signals) {
  const probes = config?.probes || [];
  const configStatus = !loaded.exists ? 'missing' : loaded.ok ? 'ready' : 'invalid';
  const startStatus = config?.start?.command
    ? 'ready'
    : signals.start.length > 0
      ? 'partial'
      : 'missing';
  const probeStatus =
    probes.length > 0 ? 'ready' : signals.probe.length > 0 ? 'partial' : 'missing';

  return {
    harness_config: { status: configStatus, path: loaded.path, errors: loaded.errors },
    app_start: { status: startStatus, detected: signals.start },
    healthcheck: buildHealthcheckStatus(config?.healthcheck || null),
    seed_data: { status: signals.seed.length > 0 ? 'ready' : 'missing', detected: signals.seed },
    live_probes: { status: probeStatus, configured_count: probes.length, detected: signals.probe },
    failure_degradation: buildFailureDegradationStatus(
      probes,
      config?.fault_injection || null,
      signals.failureSpecs
    ),
  };
}

function buildHarnessRecommendations(checks, loaded) {
  const recommendations = [];
  if (checks.harness_config.status === 'missing') {
    recommendations.push(
      'Create .loom/harness.json declaring start, healthcheck, and probes so AI can run `loom verify live` end-to-end.'
    );
  } else if (checks.harness_config.status === 'invalid') {
    recommendations.push(
      `Fix invalid harness config (${loaded.path}): ${loaded.errors.join('; ')}`
    );
  }
  if (checks.app_start.status !== 'ready') {
    recommendations.push(
      'Declare a deterministic local start command in .loom/harness.json (`start.command`, `start.args`).'
    );
  }
  if (checks.healthcheck.status !== 'ready') {
    recommendations.push(
      'Declare a readiness healthcheck (`healthcheck.url` or `healthcheck.command`) to avoid blind sleep waits.'
    );
  }
  if (checks.seed_data.status !== 'ready') {
    recommendations.push(
      'Add deterministic seed data or test fixtures (e.g., tests/fixtures/ or .env.test) so live runs are reproducible.'
    );
  }
  if (checks.live_probes.status !== 'ready') {
    recommendations.push(
      'Configure at least one live happy-path probe (HTTP or Playwright/CLI command) in .loom/harness.json.'
    );
  }
  if (checks.failure_degradation.status !== 'ready') {
    recommendations.push(
      'Add at least one failure/degradation/resource probe or fault_injection entrypoint so AI verifies non-happy paths.'
    );
  }
  return recommendations;
}

function computeHarnessReadiness(checks) {
  const statuses = Object.values(checks).map((c) => c.status);
  const readyCount = statuses.filter((s) => s === 'ready').length;
  const startReady = checks.app_start.status !== 'ready' || checks.healthcheck.status === 'ready';
  const isReady =
    !statuses.includes('invalid') &&
    checks.harness_config.status === 'ready' &&
    checks.live_probes.status === 'ready' &&
    startReady;
  const readiness = isReady
    ? 'ready'
    : readyCount > 0 || statuses.includes('partial')
      ? 'partial'
      : 'not_ready';
  return { readiness, score: `${readyCount}/${statuses.length}` };
}

/**
 * Diagnose local runtime observability & operability readiness for a project.
 */
export function diagnoseAppHarness(projectRoot = process.cwd(), options = {}) {
  const root = resolve(projectRoot);
  const pkg = readPackageJson(root);
  const loaded = loadHarnessConfig(root, options.configPath || null);
  const config = loaded.ok ? loaded.config : null;
  const signals = {
    start: detectStartSignals(root, pkg, config),
    seed: detectSeedSignals(root, pkg, config),
    probe: detectBrowserOrE2ESignals(root, pkg, config),
    failureSpecs: detectFailureSignalSpecs(root),
  };
  const checks = buildHarnessChecks(loaded, config, signals);
  const recommendations = buildHarnessRecommendations(checks, loaded);
  const { readiness, score } = computeHarnessReadiness(checks);

  return {
    schema: 'loom.harness-diagnostics.v1',
    root,
    readiness,
    score,
    checks,
    recommendations,
  };
}
