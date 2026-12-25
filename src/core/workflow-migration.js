import {
  existsSync, linkSync, lstatSync, mkdirSync, readFileSync, readdirSync,
  realpathSync, unlinkSync, writeFileSync
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import Ajv from 'ajv';
import yaml from 'js-yaml';
import { SpecLock } from './lock.js';
import { PipelineStateStore } from './state-store.js';
import { resolvePipelineDir } from './spec-dir.js';
import { buildTraceabilityFromSpec } from './traceability.js';
import { validateRequirementsFile } from './requirements.js';
import { listRequirementSourceFiles } from './requirement-intent.js';
import { assertArtifactPath, loadWorkflow, pinWorkflowContract, validateActiveContract } from './workflow-contract.js';

const MARKER = '.migration-in-progress.json';
const ajv = new Ajv({ allErrors: true, strict: true });
ajv.addKeyword('version');
const validateRequirements = ajv.compile(JSON.parse(
  readFileSync(new URL('../../config/requirements.schema.json', import.meta.url), 'utf8')
));

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const json = value => `${JSON.stringify(value, null, 2)}\n`;

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
  return value;
}

export function migrationDigest(plan) {
  const body = { ...plan };
  delete body.approval_sha256;
  return sha256(JSON.stringify(canonical(body)));
}

function inside(parent, path) {
  const rel = relative(parent, path);
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`));
}

function assertNoLinks(root, path) {
  if (!inside(root, path)) throw new Error(`Path escapes project: ${path}`);
  let current = root;
  for (const part of relative(root, path).split(sep).filter(Boolean)) {
    current = join(current, part);
    let stat;
    try { stat = lstatSync(current); }
    catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    if (stat.isSymbolicLink()) throw new Error(`Migration refuses symlink paths: ${current}`);
  }
}

function migrationPath(root, value) {
  if (typeof value !== 'string') throw new Error('Migration directory must be a path string');
  if (value.replaceAll('\\', '/').split('/').some(part => part === '..')) throw new Error('Migration refuses path traversal');
  const path = resolvePipelineDir(root, value);
  assertArtifactPath(relative(root, path).split(sep).join('/'), 'Migration directory', { directory: false });
  if (relative(root, path).split(sep).length !== 2) throw new Error('Migration paths must be immediate specs/<name> or qa/<name> directories');
  assertNoLinks(root, path);
  return path;
}

function inventory(root) {
  const result = [];
  const visit = (dir, prefix = '') => {
    for (const name of readdirSync(dir).sort()) {
      if (!prefix && name === '.loom-run.lock') continue;
      const path = join(dir, name);
      const key = prefix ? `${prefix}/${name}` : name;
      const stat = lstatSync(path);
      if (stat.isSymbolicLink()) throw new Error(`Migration refuses symlink input: ${key}`);
      if (stat.isDirectory()) {
        result.push({ path: `${key}/`, type: 'directory' });
        visit(path, key);
      } else if (stat.isFile()) {
        result.push({ path: key, sha256: sha256(readFileSync(path)) });
      } else throw new Error(`Unsupported migration input: ${key}`);
    }
  };
  visit(root);
  return result;
}

function inputText(source, path) {
  const bytes = readFileSync(join(source, path));
  const text = bytes.toString('utf8');
  if (!text.trim() || text.includes('\0') || !Buffer.from(text).equals(bytes)) throw new Error(`Unsupported non-text or empty input: ${path}`);
  return text;
}

function collectRequirementPayloads(source, payloads) {
  if (!existsSync(join(source, 'requirements.json'))) return;
  const ledger = JSON.parse(inputText(source, 'requirements.json'));
  if (!validateRequirements(ledger)) throw new Error(`Unsupported requirements.json schema: ${ajv.errorsText(validateRequirements.errors)}`);
  const errors = [];
  validateRequirementsFile(source, errors, { intentReady: false });
  if (errors.length) throw new Error(`Invalid requirements.json: ${errors.join('; ')}`);
  for (const req of Array.isArray(ledger.requirements) ? ledger.requirements : Object.values(ledger.requirements)) {
    req.status = 'failing';
    for (const behavior of req.behaviors) behavior.status = 'failing';
    if (ledger.schema_version === 2) req.intent.decision = { status: 'proposed' };
  }
  if (ledger.schema_version === 2) {
    for (const path of listRequirementSourceFiles(source)) payloads.push({ path, content: inputText(source, path) });
  }
  payloads.push({ path: 'requirements.json', content: json(ledger) });
}

function parseMigrationTaskMeta(task, id, name) {
  const match = task.match(/^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  const meta = match ? yaml.load(match[1], { schema: yaml.JSON_SCHEMA }) : null;
  const validReqs = Array.isArray(meta?.requirements) &&
    meta.requirements.every(req => typeof req === 'string' && /^REQ-\d{3,}$/.test(req));
  const validBehaviors = meta?.behavior_ids === undefined ||
    (Array.isArray(meta.behavior_ids) && meta.behavior_ids.every(bid => typeof bid === 'string'));
  if (!meta || typeof meta !== 'object' || Array.isArray(meta) || !validReqs || !validBehaviors ||
      (meta.id !== undefined && meta.id !== id)) {
    throw new Error(`Unsupported task frontmatter: ${name}`);
  }
  return meta;
}

function collectTaskPayloads(source, target, createdAt, traceability, payloads) {
  const tasksDir = join(source, 'tasks');
  if (!existsSync(tasksDir)) return;
  const taskIds = new Set();
  for (const name of readdirSync(tasksDir).sort()) {
    if (!/^T\d+\.md$/.test(name) || !lstatSync(join(tasksDir, name)).isFile()) throw new Error(`Unsupported task input: tasks/${name}`);
    const id = basename(name, '.md');
    const task = inputText(source, `tasks/${name}`);
    const meta = parseMigrationTaskMeta(task, id, name);
    if (taskIds.has(id.toLowerCase())) throw new Error(`Duplicate task input: ${name}`);
    taskIds.add(id.toLowerCase());
    for (const reqId of meta.requirements) {
      const entry = traceability.requirements[reqId];
      if (!entry) throw new Error(`Task ${id} references an unknown requirement: ${reqId}`);
      if (!entry.tasks.includes(id)) entry.tasks.push(id);
    }
    for (const behaviorId of meta.behavior_ids || []) {
      const reqId = behaviorId.split('-B')[0];
      const entry = traceability.requirements[reqId];
      if (!meta.requirements.includes(reqId) || !entry?.behaviors[behaviorId]) throw new Error(`Task ${id} references an unknown behavior: ${behaviorId}`);
      if (!entry.behaviors[behaviorId].tasks.includes(id)) entry.behaviors[behaviorId].tasks.push(id);
    }
    payloads.push({ path: `tasks/${name}`, content: task });
    payloads.push({ path: `task-states/${id}.state.json`, content: json({
      task_id: id, spec_dir: target, status: 'pending', retry_count: 0,
      agent_session_id: null, created_at: createdAt, updated_at: createdAt,
      last_reviewer_result: null, blocker: null
    }) });
  }
}

function inputPayloads(source, target, createdAt) {
  const payloads = [{ path: 'spec.md', content: inputText(source, 'spec.md') }];
  if (existsSync(join(source, 'plan.md'))) payloads.push({ path: 'plan.md', content: inputText(source, 'plan.md') });
  collectRequirementPayloads(source, payloads);
  const traceability = buildTraceabilityFromSpec(source);
  for (const entry of Object.values(traceability.requirements)) {
    entry.tasks = [];
    for (const behavior of Object.values(entry.behaviors)) behavior.tasks = [];
  }
  collectTaskPayloads(source, target, createdAt, traceability, payloads);
  // Rebuild intent links; old test/evidence claims never become new-run proof.
  payloads.push({ path: 'traceability.json', content: json(traceability) });
  return payloads;
}

function resolveBaseline(root, state, steps, baseline) {
  const needsOwnership = steps.some(step =>
    step.validators?.includes('diff-within-ownership') || step.validators?.includes('diff-quality-pass')
  );
  if (!needsOwnership) {
    if (baseline !== undefined) throw new Error('A baseline is only accepted for an enabled ownership gate');
    return null;
  }
  const candidate = baseline ?? state.metadata?.ownership_base_commit;
  if (typeof candidate !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(candidate)) {
    throw new Error('Ownership migration requires an explicit full baseline commit SHA');
  }
  try { execFileSync('git', ['cat-file', '-e', `${candidate}^{commit}`], { cwd: root, stdio: 'pipe' }); }
  catch { throw new Error('Ownership baseline is not an available Git commit'); }
  return candidate;
}

function buildPlan({ projectRoot, sourceDir, targetDir, pipelineType, baseline, createdAt }) {
  const root = realpathSync(resolve(projectRoot));
  const source = migrationPath(root, sourceDir);
  const target = migrationPath(root, targetDir);
  if (source === target) throw new Error('Migration must create a different, new destination');
  if (!lstatSync(source).isDirectory()) throw new Error('Migration source must be a directory');
  const sourceInventory = inventory(source);
  const state = new PipelineStateStore(source, { projectRoot: root }).read();
  if (!state || typeof state.pipeline_type !== 'string' || typeof state.current_stage !== 'string' ||
      !Array.isArray(state.stage_history) || state.workflow_contract !== undefined) {
    throw new Error('Migration supports only a legacy pipeline.state.json object');
  }
  const wfPath = join(root, '.loom', 'workflow.yaml');
  assertNoLinks(root, wfPath);
  const workflow = loadWorkflow(root);
  if (!workflow) throw new Error('Migration needs an explicitly configured consumer workflow.yaml');
  const type = pipelineType || state.pipeline_type;
  const steps = Object.hasOwn(workflow.pipelines, type) ? workflow.pipelines[type] : null;
  const contract = pinWorkflowContract(workflow);
  validateActiveContract({ workflow_contract: contract }, steps);
  const ownershipBase = resolveBaseline(root, state, steps, baseline);
  const payloads = inputPayloads(source, target, createdAt);
  const newState = {
    spec_dir: target, pipeline_type: type, current_stage: steps[0].id,
    loom_version: JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version,
    started_at: createdAt, updated_at: createdAt, stage_history: [],
    metadata: ownershipBase ? { ownership_base_commit: ownershipBase } : {},
    workflow_contract: contract, dynamic_steps: steps
  };
  payloads.push({ path: 'pipeline.state.json', content: json(newState) });
  const plan = {
    migration_version: 1, created_at: createdAt, project_root: root,
    source_dir: relative(root, source).split(sep).join('/'),
    target_dir: relative(root, target).split(sep).join('/'),
    pipeline_type: type, baseline: ownershipBase,
    workflow_sha256: sha256(readFileSync(wfPath)), source_inventory: sourceInventory,
    files: payloads.map(file => ({ ...file, sha256: sha256(file.content) })),
    reset: ['pipeline history and approvals', 'requirement and behavior statuses', 'versioned intent decisions when present', 'task states', 'trace test/evidence references'],
    not_imported: ['reports', 'receipts', 'findings', 'handoffs', 'completion metadata']
  };
  // Preview must describe one stable source, even if a non-cooperating writer runs.
  if (JSON.stringify(sourceInventory) !== JSON.stringify(inventory(source))) throw new Error('Source changed while planning migration');
  return { ...plan, approval_sha256: migrationDigest(plan) };
}

export function planWorkflowMigration({ projectRoot, sourceDir, targetDir, pipelineType, baseline }) {
  const plan = buildPlan({ projectRoot, sourceDir, targetDir, pipelineType, baseline, createdAt: new Date().toISOString() });
  if (existsSync(resolve(plan.project_root, plan.target_dir))) throw new Error('Migration destination already exists; preview requires a new directory');
  return plan;
}

export function writeMigrationPlan(plan, outputPath) {
  const path = resolve(plan.project_root, outputPath);
  if (inside(resolve(plan.project_root, plan.source_dir), path) || inside(resolve(plan.project_root, plan.target_dir), path)) {
    throw new Error('Migration plan must be outside both source and destination');
  }
  assertNoLinks(plan.project_root, path);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, json(plan), { flag: 'wx' });
  return path;
}

function publishExclusive(path, content) {
  const tmp = join(dirname(path), `.migration-${randomUUID()}.tmp`);
  try {
    writeFileSync(tmp, content, { flag: 'wx' });
    linkSync(tmp, path);
  } finally {
    if (existsSync(tmp)) unlinkSync(tmp);
  }
}

function checkExistingTarget(target, plan) {
  const expected = new Map(plan.files.map(file => [file.path, file.sha256]));
  const dirs = new Set(plan.files.flatMap(file => {
    const parts = file.path.split('/');
    return parts.slice(0, -1).map((_, index) => `${parts.slice(0, index + 1).join('/')}/`);
  }));
  for (const entry of inventory(target)) {
    if (entry.path === MARKER) continue;
    if (entry.type === 'directory' ? !dirs.has(entry.path) : expected.get(entry.path) !== entry.sha256) {
      throw new Error(`Destination contains unplanned or changed bytes: ${entry.path}`);
    }
  }
}

export function applyWorkflowMigration({ projectRoot, plan, approvalSha256 }) {
  if (!plan || plan.migration_version !== 1 || !/^[a-f0-9]{64}$/.test(approvalSha256 || '') ||
      approvalSha256 !== plan.approval_sha256 || approvalSha256 !== migrationDigest(plan)) {
    throw new Error('Migration requires the exact approved plan SHA-256');
  }
  if (typeof plan.created_at !== 'string' || !Number.isFinite(Date.parse(plan.created_at))) {
    throw new Error('Migration plan requires a valid creation timestamp');
  }
  const root = realpathSync(resolve(projectRoot));
  if (root !== plan.project_root) throw new Error('Migration plan belongs to a different project');
  const source = migrationPath(root, plan.source_dir);
  const target = migrationPath(root, plan.target_dir);
  const sourceLock = new SpecLock(source);
  if (!sourceLock.acquire().acquired) throw new Error('Migration source is locked');
  let targetLock;
  try {
    const current = buildPlan({
      projectRoot: root, sourceDir: plan.source_dir, targetDir: plan.target_dir,
      pipelineType: plan.pipeline_type, baseline: plan.baseline ?? undefined, createdAt: plan.created_at
    });
    if (current.approval_sha256 !== approvalSha256) throw new Error('Migration plan is stale: source, workflow or planned output changed');
    const marker = join(target, MARKER);
    const markerBody = json({ approval_sha256: approvalSha256 });
    if (existsSync(target)) {
      if (!existsSync(marker) || readFileSync(marker, 'utf8') !== markerBody) throw new Error('Migration destination already exists and is not this incomplete migration');
    } else {
      mkdirSync(dirname(target), { recursive: true });
      mkdirSync(target);
      publishExclusive(marker, markerBody);
    }
    targetLock = new SpecLock(target);
    if (!targetLock.acquire().acquired) throw new Error('Migration destination is locked');
    checkExistingTarget(target, current);
    for (const file of current.files) {
      const path = join(target, file.path);
      assertNoLinks(root, path);
      if (existsSync(path)) continue;
      mkdirSync(dirname(path), { recursive: true });
      publishExclusive(path, file.content);
    }
    if (buildPlan({
      projectRoot: root, sourceDir: plan.source_dir, targetDir: plan.target_dir,
      pipelineType: plan.pipeline_type, baseline: plan.baseline ?? undefined, createdAt: plan.created_at
    }).approval_sha256 !== approvalSha256) throw new Error('Migration source changed during publication; destination remains blocked');
    checkExistingTarget(target, current);
    unlinkSync(marker);
    return { ok: true, source_dir: source, target_dir: target, approval_sha256: approvalSha256, files: current.files.length };
  } finally {
    targetLock?.release();
    sourceLock.release();
  }
}
