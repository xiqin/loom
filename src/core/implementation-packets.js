import { writeFileSync, existsSync, mkdirSync, lstatSync, linkSync, renameSync, unlinkSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import yaml from 'js-yaml';
import { validateRequirementsFile } from './requirements.js';
import { validateTraceabilityFile } from './traceability.js';
import { canonicalJSON, listRequirementSourceFiles } from './requirement-intent.js';
import { readPolicyArtifact } from './policy-artifacts.js';
import { assertArtifactPath } from './workflow-contract.js';

const sha256 = value => createHash('sha256').update(value).digest('hex');

function taskIdentifier(taskId) {
  if (typeof taskId !== 'string' || !/^T\d+$/.test(taskId)) throw new Error('Implementation packet needs a Tn task id');
}

function taskFrontmatter(content) {
  const match = content.match(/^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  const data = match ? yaml.load(match[1], { schema: yaml.JSON_SCHEMA }) : null;
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Task needs YAML frontmatter');
  for (const field of ['owns', 'reads', 'depends_on', 'requirements', 'behavior_ids']) {
    const list = data[field] === undefined ? [] : data[field];
    if (!Array.isArray(list) || list.some(value => typeof value !== 'string' || !value.trim()) ||
        new Set(list).size !== list.length) throw new Error(`Task ${field} must be a unique string array`);
    data[field] = list;
  }
  for (const field of ['owns', 'reads']) {
    for (const path of data[field]) {
      const value = path.replace(/\/\*\*$/, '');
      assertArtifactPath(value, `Task ${field}`);
      if (field === 'owns' && /^\.git(?:\/|$)/.test(value)) throw new Error('Task cannot own Git internals');
    }
  }
  if (!data.owns.length || !data.requirements.length || !data.behavior_ids.length) {
    throw new Error('Task needs nonempty owns, requirements and behavior_ids');
  }
  if (data.depends_on.some(id => !/^T\d+(?:\.md)?$/.test(id))) throw new Error('Task depends_on must name Tn tasks');
  const commands = data.verification_commands === undefined ? [] : data.verification_commands;
  if (!Array.isArray(commands) || commands.some(command => !command || typeof command.command !== 'string' ||
      !command.command.trim() || !Array.isArray(command.args) || command.args.some(arg => typeof arg !== 'string') ||
      Object.keys(command).some(key => !['command', 'args'].includes(key)))) {
    throw new Error('Task verification_commands must contain {command, args} argv objects');
  }
  data.verification_commands = commands;
  return data;
}

function inputFingerprints(specDir, taskId, dependencies) {
  const paths = [`tasks/${taskId}.md`, 'requirements.json', 'traceability.json', 'spec.md', 'plan.md',
    ...dependencies.map(id => `tasks/${id.replace(/\.md$/, '')}.md`),
    ...listRequirementSourceFiles(specDir)];
  return Object.fromEntries(paths.map(path => [
    path, existsSync(join(specDir, path)) ? readPolicyArtifact(specDir, path).sha256 : null
  ]));
}

function packetBody(specDir, taskId) {
  const fm = taskFrontmatter(readPolicyArtifact(specDir, `tasks/${taskId}.md`).bytes.toString('utf8'));
  if (fm.id !== undefined && fm.id !== taskId) throw new Error('Task frontmatter id does not match its filename');
  const errors = [];
  const requirements = validateRequirementsFile(specDir, errors, { required: true });
  validateTraceabilityFile(specDir, errors, {
    required: true, requireEvidence: false,
    taskMapping: { taskId, requirementIds: fm.requirements, behaviorIds: fm.behavior_ids }
  });
  if (errors.length) throw new Error(`Invalid packet inputs: ${errors.join('; ')}`);
  const ledger = JSON.parse(readPolicyArtifact(specDir, 'requirements.json').bytes.toString('utf8'));
  const entries = Array.isArray(ledger.requirements) ? ledger.requirements :
    Object.entries(ledger.requirements).map(([id, entry]) => ({ ...entry, id }));
  const byId = new Map(entries.map(entry => [entry.id, entry]));
  for (const id of fm.requirements) if (!byId.has(id)) throw new Error(`Task references unknown requirement ${id}`);
  if (fm.requirements.some(id => byId.get(id).status === 'superseded')) throw new Error('Task cannot implement a superseded requirement');
  const behaviorDefs = [];
  for (const id of fm.behavior_ids) {
    const reqId = id.split('-B')[0];
    const behavior = fm.requirements.includes(reqId) && byId.get(reqId)?.behaviors?.find(entry => entry.id === id);
    if (!behavior) throw new Error(`Task references unknown or unmapped behavior ${id}`);
    behaviorDefs.push({ ...behavior, requirement_id: reqId });
  }
  if (requirements.intent.schema_version === 2 && !fm.verification_commands.length) {
    throw new Error('V2 intent packets need explicit task verification_commands; no npm command is inferred');
  }
  const intents = Object.fromEntries(fm.requirements.filter(id => byId.get(id).intent).map(id => [id, byId.get(id).intent]));
  for (const dep of fm.depends_on) readPolicyArtifact(specDir, `tasks/${dep.replace(/\.md$/, '')}.md`);
  const fingerprints = inputFingerprints(specDir, taskId, fm.depends_on);
  return {
    schema_version: 2, task_id: taskId, spec_dir: specDir,
    obligation_ids: fm.behavior_ids, requirement_ids: fm.requirements,
    acceptance_scenarios: behaviorDefs.map(behavior => ({ behavior_id: behavior.id, acceptance: behavior.acceptance })),
    must_preserve: [...new Set([
      ...fm.depends_on.map(dep => `tasks/${dep.replace(/\.md$/, '')}.md must remain unchanged`),
      ...Object.values(intents).flatMap(intent => intent.invariants)
    ])],
    code_context: [
      ...fm.owns.map(file => ({ file, reason: 'declared ownership' })),
      ...fm.reads.map(file => ({ file, reason: 'read-only context' }))
    ],
    allowed_files: fm.owns, read_only_files: fm.reads.filter(path => !fm.owns.includes(path)),
    required_commands: fm.verification_commands,
    verification_readiness: fm.verification_commands.length ? 'declared-not-executed' : 'requires-project-commands',
    behaviors: behaviorDefs, intent: intents,
    input_fingerprints: fingerprints, inputs_sha256: sha256(canonicalJSON(fingerprints)),
    assurance: 'declared-input-and-payload-integrity-not-semantic-verification',
    authenticated: false, semantic_verification: 'not_performed'
  };
}

export function buildImplementationPacket(specDir, taskId) {
  try {
    taskIdentifier(taskId);
    specDir = realpathSync(resolve(specDir));
    const body = packetBody(specDir, taskId);
    const packet = { ...body, created_at: new Date().toISOString() };
    packet.packet_sha256 = sha256(canonicalJSON(packet));
    return { ok: true, packet };
  } catch (error) { return { ok: false, error: error.message }; }
}

export function generateImplementationPacket(specDir, taskId, { force = false } = {}) {
  const result = buildImplementationPacket(specDir, taskId);
  if (!result.ok) return result;
  try {
    specDir = result.packet.spec_dir;
    const dir = join(specDir, 'implementation-packets');
    if (existsSync(dir) && (lstatSync(dir).isSymbolicLink() || !lstatSync(dir).isDirectory())) throw new Error('Packet output directory must be a real directory');
    mkdirSync(dir, { recursive: true });
    const path = join(dir, `${taskId}.json`);
    if (existsSync(path) && lstatSync(path).isSymbolicLink()) throw new Error('Packet output must not be a symlink');
    const tmp = join(dir, `.packet-${randomUUID()}.tmp`);
    try {
      writeFileSync(tmp, `${JSON.stringify(result.packet, null, 2)}\n`, { flag: 'wx' });
      if (force) renameSync(tmp, path);
      else linkSync(tmp, path);
    } finally { if (existsSync(tmp)) unlinkSync(tmp); }
    return { ok: true, path, task_id: taskId };
  } catch (error) { return { ok: false, error: error.message }; }
}

export function validateImplementationPacket(specDir, taskId, errors = []) {
  try {
    taskIdentifier(taskId);
    specDir = realpathSync(resolve(specDir));
    const path = `implementation-packets/${taskId}.json`;
    if (!existsSync(join(specDir, path))) throw new Error(`Missing implementation packet: ${path}`);
    const packet = JSON.parse(readPolicyArtifact(specDir, path).bytes.toString('utf8'));
    if (packet?.schema_version !== 2) throw new Error('Unsupported legacy packet; explicitly regenerate to obtain payload integrity checks');
    const { packet_sha256, created_at, ...body } = packet;
    if (typeof created_at !== 'string' || !Number.isFinite(Date.parse(created_at))) throw new Error('Invalid packet creation timestamp');
    if (packet_sha256 !== sha256(canonicalJSON({ ...body, created_at }))) throw new Error('Implementation packet payload hash mismatch');
    const current = packetBody(specDir, taskId);
    if (canonicalJSON(body) !== canonicalJSON(current)) throw new Error('Implementation packet is stale or differs from its declared inputs');
  } catch (error) { errors.push(error.message); }
  return { ok: errors.length === 0, errors };
}
