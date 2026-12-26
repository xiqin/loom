import {
  existsSync, linkSync, lstatSync, mkdirSync, readFileSync, readdirSync,
  realpathSync, unlinkSync, writeFileSync
} from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { isUtf8 } from 'node:buffer';
import Ajv from 'ajv';
import { resolvePipelineDir } from './spec-dir.js';
import { assertArtifactPath } from './workflow-contract.js';

const ajv = new Ajv({ allErrors: true, strict: true });
ajv.addKeyword('version');
const validateSchema = ajv.compile(JSON.parse(
  readFileSync(new URL('../../config/requirements.schema.json', import.meta.url), 'utf8')
));
const validateOutcomeSchema = ajv.getSchema(
  'https://github.com/xiqin/loom/config/requirements.schema.json#/definitions/outcome'
);
export const SOURCE_KINDS = Object.freeze([
  'user-request',
  'document',
  'issue',
  'repository',
  'github-issue',
  'pr-review',
  'sentry-error',
  'ci-log',
  'ticket',
]);
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

export function canonicalJSON(value) {
  const ordered = item => Array.isArray(item) ? item.map(ordered) :
    item && typeof item === 'object' ? Object.fromEntries(Object.keys(item).sort().map(key => [key, ordered(item[key])])) : item;
  return JSON.stringify(ordered(value));
}

function sourceKey(source) { return `${source.id}@${source.version}`; }
function sourceArtifact(id, version) { return `sources/${id}/v${version}.txt`; }

function noLinks(root, path) {
  let current = root;
  const rel = relative(root, path);
  if (rel === '..' || rel.startsWith(`..${sep}`) || resolve(root, rel) !== path) throw new Error('Source path escapes its root');
  for (const part of rel.split(sep).filter(Boolean)) {
    current = join(current, part);
    try {
      if (lstatSync(current).isSymbolicLink()) throw new Error(`Source path must not contain a symlink: ${current}`);
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
}

export function resolveIntentDirectory(projectRoot, specDir) {
  if (typeof specDir !== 'string' || specDir.replaceAll('\\', '/').split('/').includes('..')) throw new Error('Intent directory must not contain traversal');
  const root = realpathSync(resolve(projectRoot));
  const spec = resolvePipelineDir(root, specDir);
  assertArtifactPath(relative(root, spec).split(sep).join('/'), 'Intent directory', { directory: false });
  if (relative(root, spec).split(sep).length !== 2) throw new Error('Intent artifacts must be in immediate specs/<name> or qa/<name> directories');
  noLinks(root, spec);
  return spec;
}

export function listRequirementSourceFiles(specDir) {
  const root = resolve(specDir);
  const directory = join(root, 'sources');
  noLinks(root, directory);
  if (!existsSync(directory)) return [];
  const paths = [];
  const visit = path => {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) throw new Error('Requirement sources must not contain symlinks');
    if (stat.isDirectory()) {
      for (const name of readdirSync(path).sort()) visit(join(path, name));
    } else if (stat.isFile()) paths.push(relative(root, path).split(sep).join('/'));
    else throw new Error('Requirement sources must contain only regular files and directories');
  };
  if (!lstatSync(directory).isDirectory()) throw new Error('Requirement sources/ must be a directory');
  visit(directory);
  return paths;
}

function sourceText(bytes) {
  if (!isUtf8(bytes) || bytes.includes(0) || !bytes.toString('utf8').trim()) throw new Error('Source must contain nonempty UTF-8 text without NUL bytes');
  if (bytes.length > 10 * 1024 * 1024) throw new Error('Source exceeds the 10 MiB capture limit');
  return bytes.toString('utf8');
}

export function captureRequirementSource({
  projectRoot = process.cwd(), specDir, sourceFile, sourceContent, id, version, kind = 'user-request', locator
}) {
  if (!/^SRC-\d{3,}$/.test(id || '') || !Number.isSafeInteger(version) || version < 1) throw new Error('Source needs a SRC-nnn id and positive integer version');
  if (!SOURCE_KINDS.includes(kind)) throw new Error('Unsupported requirement source kind');
  if (locator !== undefined && (typeof locator !== 'string' || !locator.trim())) throw new Error('Source locator must be a nonempty string');
  const root = realpathSync(resolve(projectRoot));
  const spec = resolveIntentDirectory(root, specDir);
  const bytes = sourceFile === undefined && typeof sourceContent === 'string'
    ? Buffer.from(sourceContent, 'utf8')
    : readFileSync(resolve(root, sourceFile));
  sourceText(bytes);
  const artifact = sourceArtifact(id, version);
  const path = join(spec, artifact);
  noLinks(root, path);
  mkdirSync(dirname(path), { recursive: true });
  const tmp = join(dirname(path), `.capture-${randomUUID()}.tmp`);
  try {
    writeFileSync(tmp, bytes, { flag: 'wx' });
    linkSync(tmp, path);
  } finally {
    if (existsSync(tmp)) unlinkSync(tmp);
  }
  return { id, version, kind, artifact, sha256: sha256(bytes), ...(locator === undefined ? {} : { locator }) };
}

function requirementEntries(ledger) {
  return Array.isArray(ledger.requirements) ? ledger.requirements :
    Object.entries(ledger.requirements).map(([id, entry]) => ({ ...entry, id }));
}

function uniqueIds(items, label, errors) {
  const ids = new Set();
  for (const item of items) {
    if (ids.has(item.id)) errors.push(`${label} duplicate id ${item.id}`);
    ids.add(item.id);
  }
}

function validateSources(specDir, sources, errors) {
  const records = new Map();
  const latest = new Map();
  try { listRequirementSourceFiles(specDir); }
  catch (error) { errors.push(error.message); return { records, latest }; }
  for (const source of sources) {
    const key = sourceKey(source);
    if (records.has(key)) { errors.push(`Duplicate requirement source ${key}`); continue; }
    records.set(key, { source, text: null });
    latest.set(source.id, Math.max(latest.get(source.id) || 0, source.version));
    try {
      if (source.artifact !== sourceArtifact(source.id, source.version)) throw new Error(`Source ${key} must use its canonical sources/<id>/v<version>.txt path`);
      const path = resolve(specDir, source.artifact);
      noLinks(resolve(specDir), path);
      const bytes = readFileSync(path);
      const text = sourceText(bytes);
      if (sha256(bytes) !== source.sha256) throw new Error(`Source ${key} SHA-256 mismatch`);
      records.get(key).text = text;
    } catch (error) { errors.push(`Source ${key}: ${error.message}`); }
  }
  return { records, latest };
}

function checkIntentAssumptionsAndQuestions(id, intent, block, errors, warnings) {
  uniqueIds(intent.assumptions, `${id} assumptions`, errors);
  uniqueIds(intent.questions, `${id} questions`, errors);
  for (const assumption of intent.assumptions) {
    if (assumption.status !== 'proposed' && (!assumption.actor?.trim() || !assumption.reason?.trim())) {
      errors.push(`${id}: decided assumption ${assumption.id} needs actor and reason`);
    }
    if (assumption.status === 'rejected' || (assumption.critical && assumption.status !== 'accepted')) {
      block(`assumption ${assumption.id} is not accepted`);
    } else if (assumption.status === 'proposed') {
      warnings.push(`${id}: noncritical assumption ${assumption.id} remains explicitly proposed`);
    }
  }
  for (const question of intent.questions) {
    if (question.status === 'resolved' && (!question.actor?.trim() || !question.answer?.trim())) {
      errors.push(`${id}: resolved question ${question.id} needs actor and answer`);
    }
    if (question.status === 'open') {
      if (question.critical) block(`critical question ${question.id} is unresolved`);
      else warnings.push(`${id}: noncritical question ${question.id} is still open`);
    }
  }
}

function checkIntent(requirement, sources, errors, blockers, warnings) {
  const { id, intent } = requirement;
  const active = requirement.status !== 'superseded';
  const block = message => { if (active) blockers.push(`${id}: ${message}`); };
  uniqueIds(requirement.behaviors, `${id} behaviors`, errors);
  if (intent.origin === 'inferred' && !intent.rationale?.trim()) errors.push(`${id}: inferred intent needs a rationale`);
  if (intent.decision.status !== 'proposed' && (!intent.decision.actor?.trim() || !intent.decision.reason?.trim())) {
    errors.push(`${id}: a declared decision needs actor and reason`);
  }
  if (intent.decision.status !== 'approved') block('intent decision is not approved');
  if (!intent.source_refs.length) block('intent has no source references');
  if (!intent.examples.length) block('intent has no observable examples');
  if (!requirement.behaviors.length) block('intent has no behavior obligations');
  for (const behavior of requirement.behaviors) {
    if (!behavior.test_plan) block(`behavior ${behavior.id} has no structured test plan`);
  }
  for (const ref of intent.source_refs) {
    const source = sources.records.get(sourceKey(ref));
    if (!source) { errors.push(`${id}: unknown source ${sourceKey(ref)}`); continue; }
    if (source.text !== null && !source.text.includes(ref.quote)) errors.push(`${id}: source quote does not occur verbatim in ${sourceKey(ref)}`);
    if (sources.latest.get(ref.id) !== ref.version) block(`source ${sourceKey(ref)} is superseded; review the latest registered version`);
  }
  checkIntentAssumptionsAndQuestions(id, intent, block, errors, warnings);
}

function validateLegacyLedger(version, ledger, entries, errors) {
  if (version !== 1) errors.push(`Unsupported requirements schema_version: ${version}`);
  const reqList = Array.isArray(entries) ? entries : Object.values(entries || {});
  if (ledger?.sources !== undefined || reqList.some(entry => entry?.intent !== undefined)) {
    errors.push('Source/intent fields require explicit requirements schema_version: 2');
  }
  if (ledger?.outcome !== undefined && validateOutcomeSchema && !validateOutcomeSchema(ledger.outcome)) {
    errors.push(
      ...validateOutcomeSchema.errors.map(
        error => `requirements.json outcome ${error.instancePath || '/'} ${error.message}`
      )
    );
  }
}

export function validateRequirementIntent(specDir, ledger, { ready = true } = {}) {
  const assurance = {
    authenticated: false, semantic_verification: 'not_performed',
    approval_basis: 'declared-decision-metadata-only'
  };
  const errors = [];
  const blockers = [];
  const warnings = [];
  const version = ledger?.schema_version === undefined ? 1 : ledger.schema_version;
  if (version !== 2) {
    validateLegacyLedger(version, ledger, ledger?.requirements, errors);
    return {
      ...assurance,
      ok: !errors.length,
      schema_version: version,
      errors,
      blockers,
      warnings,
      readiness: errors.length ? 'invalid' : 'legacy-unassessed',
      intents: {}
    };
  }
  if (!validateSchema(ledger)) {
    errors.push(...validateSchema.errors.map(error => `requirements.json schema ${error.instancePath || '/'} ${error.message}`));
    return { ...assurance, ok: false, schema_version: 2, errors, blockers, warnings, readiness: 'invalid', intents: {} };
  }
  const requirements = requirementEntries(ledger);
  uniqueIds(requirements, 'requirements', errors);
  if (!requirements.length) blockers.push('Intent ledger has no requirements');
  const sources = validateSources(specDir, ledger.sources, errors);
  for (const requirement of requirements) checkIntent(requirement, sources, errors, blockers, warnings);
  const intents = Object.fromEntries(requirements.map(requirement => [requirement.id, requirement.intent]));
  return {
    ...assurance,
    ok: errors.length === 0 && (!ready || blockers.length === 0),
    schema_version: 2, errors: ready ? [...errors, ...blockers] : errors, blockers, warnings,
    readiness: errors.length ? 'invalid' : blockers.length ? 'blocked' : 'ready',
    intents
  };
}

function materialRequirement(requirement) {
  const { status, behaviors, ...rest } = requirement;
  return { ...rest, superseded: status === 'superseded', behaviors: behaviors.map(({ status: _, ...behavior }) => behavior) };
}

export function compareRequirementIntents(before, after) {
  for (const ledger of [before, after]) {
    if (ledger?.schema_version !== 2 || !validateSchema(ledger)) throw new Error('Intent impact comparison requires two schema-valid v2 ledgers');
    const errors = [];
    uniqueIds(requirementEntries(ledger), 'requirements', errors);
    uniqueIds(ledger.sources.map(source => ({ id: sourceKey(source) })), 'sources', errors);
    if (errors.length) throw new Error(errors.join('; '));
  }
  const oldEntries = new Map(requirementEntries(before).map(req => [req.id, req]));
  const newEntries = new Map(requirementEntries(after).map(req => [req.id, req]));
  const sourceIds = new Set([...before.sources, ...after.sources].map(source => source.id));
  const changedSources = [...sourceIds].filter(id =>
    canonicalJSON(before.sources.filter(source => source.id === id).sort((a, b) => a.version - b.version)) !==
    canonicalJSON(after.sources.filter(source => source.id === id).sort((a, b) => a.version - b.version))).sort();
  const added = [...newEntries.keys()].filter(id => !oldEntries.has(id)).sort();
  const removed = [...oldEntries.keys()].filter(id => !newEntries.has(id)).sort();
  const changed = [...newEntries.keys()].filter(id => oldEntries.has(id) &&
    canonicalJSON(materialRequirement(oldEntries.get(id))) !== canonicalJSON(materialRequirement(newEntries.get(id)))).sort();
  const sourceImpacted = [...new Set([...oldEntries.values(), ...newEntries.values()]
    .filter(req => req.intent.source_refs.some(ref => changedSources.includes(ref.id))).map(req => req.id))].sort();
  const outcomeChanged = canonicalJSON(before.outcome ?? null) !== canonicalJSON(after.outcome ?? null);
  const outcomeImpacted = outcomeChanged
    ? [...new Set([...oldEntries.values(), ...newEntries.values()]
        .filter(req => req.status !== 'superseded')
        .map(req => req.id))].sort()
    : [];
  return {
    added, removed, changed, outcome_changed: outcomeChanged,
    changed_sources: changedSources, source_impacted: sourceImpacted,
    requires_reapproval: [...new Set([...added, ...removed, ...changed, ...sourceImpacted, ...outcomeImpacted])].sort(),
    semantic_assessment: 'not_performed', approval_authority: 'not_authenticated'
  };
}
