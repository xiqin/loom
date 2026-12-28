import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import yaml from 'js-yaml';
import { getAdapterContract, TOOL_IDS } from '../generated/tooling.js';
import { validateModelPolicy } from './model-policy.js';

export const VALIDATOR_IDS = [
  'review-receipts-pass', 'diff-within-ownership', 'diff-quality-pass', 'frozen-expectations-pass',
  'no-blocking-findings',
  'requirements-intent-ready',
  'quality-profile-pass',
  'failure-signals-pass',
  'planning-artifacts', 'task-state-closure', 'requirement-task-closure',
  'verification-artifacts', 'detail-expansion-pass', 'artifact-analysis-pass',
  'convergence-pass'
];

const VALIDATOR_STAGES = {
  'planning-artifacts': 'planning',
  'task-state-closure': 'executing',
  'requirement-task-closure': 'executing',
  'verification-artifacts': 'verification',
  'detail-expansion-pass': 'detail-expansion',
  'artifact-analysis-pass': 'analyze-artifacts',
  'convergence-pass': 'converge'
};

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function mergeObjects(base, override) {
  const merged = isObject(base) ? { ...base } : {};
  if (!isObject(override)) return merged;
  for (const [key, value] of Object.entries(override)) {
    if (isObject(value) && isObject(merged[key])) {
      merged[key] = mergeObjects(merged[key], value);
    } else {
      merged[key] = value;
    }
  }
  return merged;
}

function loadLocalModelPolicy(projectRoot, modelPolicyPath) {
  if (!modelPolicyPath) return undefined;
  const path = isAbsolute(modelPolicyPath)
    ? modelPolicyPath
    : resolve(projectRoot, modelPolicyPath);
  if (!existsSync(path)) return undefined;
  let parsed;
  try {
    parsed = yaml.load(readFileSync(path, 'utf8'));
  } catch (error) {
    const detail = error.mark ? ` (line ${error.mark.line + 1})` : '';
    throw new Error(`YAML syntax error in ${path}${detail}: ${error.reason || error.message}`, { cause: error });
  }
  if (!isObject(parsed) || !isObject(parsed.model_policy)) {
    throw new Error(`Local model policy must contain a model_policy object: ${path}`);
  }
  for (const key of Object.keys(parsed)) {
    if (key !== 'model_policy') {
      throw new Error(`Local model policy has unsupported top-level field "${key}": ${path}`);
    }
  }
  return parsed.model_policy;
}

function stringArray(value, label, { nonempty = false } = {}) {
  if (!Array.isArray(value) || (nonempty && value.length === 0) ||
      value.some(item => typeof item !== 'string' || !item.trim()) ||
      new Set(value).size !== value.length) {
    throw new Error(`${label} must be a ${nonempty ? 'nonempty ' : ''}unique string array`);
  }
}

function validateFailureSignalPolicy(step) {
  const enabled = step.validators?.includes('failure-signals-pass');
  if (step.required_failure_signals === undefined && !enabled) return;
  stringArray(step.required_failure_signals, `${step.id} required_failure_signals`, { nonempty: true });
  if (step.required_failure_signals.some(id => !/^REQ-\d{3,}-B\d{2,}$/.test(id))) {
    throw new Error(`${step.id} required_failure_signals must contain behavior IDs`);
  }
  if (!enabled) throw new Error('required_failure_signals needs failure-signals-pass');
}

function hasControlCharacter(value) {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export function assertArtifactPath(value, label = 'Artifact path', { directory = true } = {}) {
  if (typeof value !== 'string' || !value || /[\\:*?"<>|]/.test(value) || hasControlCharacter(value)) {
    throw new Error(`${label} must be a safe relative path`);
  }
  const parts = (directory ? value.replace(/\/$/, '') : value).split('/');
  if (parts.some(part => !part || part === '.' || part === '..' || /[ .]$/.test(part) ||
      /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))) {
    throw new Error(`${label} must be a safe relative path`);
  }
}

export function workflowVersion(workflow) {
  const version = workflow?.workflow_version === undefined ? 1 : workflow.workflow_version;
  if (version !== 1 && version !== 2) throw new Error(`Unsupported workflow_version: ${version}`);
  return version;
}

export function validateHostRequirements(contract, steps = []) {
  const host = contract?.host_tool;
  const requirements = contract?.requires_capabilities === undefined ? [] : contract.requires_capabilities;
  stringArray(requirements, 'requires_capabilities');
  if (host !== undefined && !TOOL_IDS.includes(host)) throw new Error(`Unknown host_tool: ${host}`);
  const required = [...requirements];
  for (const step of steps) {
    if (step.requires_capabilities !== undefined) {
      stringArray(step.requires_capabilities, `${step.id} requires_capabilities`);
      required.push(...step.requires_capabilities);
    }
  }
  if (required.length && !host) throw new Error('requires_capabilities needs an explicit host_tool');
  const capabilities = host ? getAdapterContract(host).capabilities : {};
  for (const name of new Set(required)) {
    if (!Object.hasOwn(capabilities, name) || capabilities[name] !== true) {
      throw new Error(`Adapter "${host}" does not declare capability "${name}" as supported`);
    }
  }
}

function validateStepCommon(step, label, knownValidators) {
  if (step.validators !== undefined) {
    stringArray(step.validators, `${step.id} validators`);
    for (const id of step.validators) {
      if (!knownValidators.includes(id)) throw new Error(`Unknown validator "${id}" in ${label}`);
    }
  }
  for (const field of ['runner_required', 'evidence_required']) {
    if (step[field] !== undefined && typeof step[field] !== 'boolean') throw new Error(`${step.id} ${field} must be boolean`);
  }
  if (step.runner_required === true && (typeof step.gate_verdict !== 'string' || !step.gate_verdict.trim())) {
    throw new Error('runner_required needs gate_verdict');
  }
  if (step.required_reviewers !== undefined) {
    stringArray(step.required_reviewers, `${step.id} required_reviewers`, { nonempty: true });
    if (step.required_reviewers.some(role => !/^[a-z][a-z0-9-]{0,63}$/.test(role))) {
      throw new Error(`${step.id} required_reviewers must be a nonempty unique role array`);
    }
  }
  validateFailureSignalPolicy(step);
}

function validateStepV2(step) {
  for (const id of step.validators || []) {
    if (VALIDATOR_STAGES[id] && VALIDATOR_STAGES[id] !== step.id) {
      throw new Error(`Validator "${id}" only applies to stage "${VALIDATOR_STAGES[id]}"`);
    }
  }
  if (!/^[a-z][a-z0-9-]{0,63}$/.test(step.id) || step.id === 'failed') throw new Error(`Invalid v2 step id: ${step.id}`);
  for (const field of ['requires', 'outputs', 'approval_requires']) {
    if (step[field] === undefined) continue;
    stringArray(step[field], `${step.id} ${field}`);
    for (const path of step[field]) assertArtifactPath(path, `${step.id} ${field}`);
  }
  if (step.gate_verdict !== undefined) assertArtifactPath(step.gate_verdict, `${step.id} gate_verdict`, { directory: false });
  if (step.evidence_required === true && !step.gate_verdict) throw new Error(`${step.id} evidence_required needs gate_verdict`);
  if (step.gate !== undefined && step.gate !== 'human-approval') throw new Error(`${step.id} has an unsupported gate`);
  if (step.skill !== undefined && step.skill !== null && (typeof step.skill !== 'string' || !step.skill.trim())) {
    throw new Error(`${step.id} skill must be a nonempty string or null`);
  }
  if (step.next !== undefined && step.next !== null && typeof step.next !== 'string') throw new Error(`${step.id} next must be a step id or null`);
}

function validateV2Sequence(steps) {
  for (const [index, step] of steps.entries()) {
    const next = steps[index + 1]?.id ?? null;
    if (step.next !== undefined && step.next !== next) throw new Error(`${step.id} next must match ordered successor ${next ?? 'null'}`);
    if (next === null && step.gate === 'human-approval') throw new Error(`${step.id} human-approval gate needs a successor`);
    if (step.validators?.includes('convergence-pass') &&
        (step.id !== 'converge' || !steps.slice(0, index).some(item => item.id === 'executing'))) {
      throw new Error('convergence-pass needs a converge step with an earlier executing retry target');
    }
  }
}

export function validateStepDefinitions(steps, label, {
  allowEmpty = false, version = 1, sequence = true, contract = {},
  knownValidators = VALIDATOR_IDS
} = {}) {
  if (!Array.isArray(steps) || (!allowEmpty && steps.length === 0)) throw new Error(`${label} must be a nonempty list of steps`);
  const ids = new Set();
  for (const step of steps) {
    if (!isObject(step) || typeof step.id !== 'string' || !step.id.trim()) throw new Error(`${label} has a step missing "id"`);
    if (ids.has(step.id)) throw new Error(`${label} has duplicate step "${step.id}"`);
    ids.add(step.id);
    validateStepCommon(step, label, knownValidators);
    if (version === 2) validateStepV2(step);
  }
  validateHostRequirements(contract, steps);
  if (version === 2 && sequence) validateV2Sequence(steps);
}

function validateStepCatalog(stepCatalog, label, version, parsed) {
  if (stepCatalog === undefined) return;
  if (!isObject(stepCatalog)) throw new Error(`step_catalog must be an object in ${label}`);
  for (const [id, step] of Object.entries(stepCatalog)) {
    if (!isObject(step) || (step.id !== undefined && step.id !== id)) {
      throw new Error(`Invalid step_catalog entry "${id}"`);
    }
    validateStepDefinitions([{ ...step, id }], `step_catalog in ${label}`, { version, sequence: false, contract: parsed });
  }
}

export function validateWorkflow(parsed, { requirePipelines = true, label = 'workflow' } = {}) {
  if (!isObject(parsed)) throw new Error(`Failed to parse workflow from ${label}`);
  const version = workflowVersion(parsed);
  if (parsed.defaults !== undefined && !isObject(parsed.defaults)) throw new Error('defaults must be an object');
  if (parsed.model_policy !== undefined) {
    const checkedPolicy = validateModelPolicy(parsed.model_policy);
    if (!checkedPolicy.ok) throw new Error(`Invalid model_policy: ${checkedPolicy.errors.join('; ')}`);
  }
  const normalized = { ...parsed, defaults: parsed.defaults || {}, pipelines: {} };
  validateHostRequirements(parsed);
  validateStepCatalog(parsed.step_catalog, label, version, parsed);
  if (parsed.pipelines === undefined && !requirePipelines) return normalized;
  if (!isObject(parsed.pipelines) || !Object.keys(parsed.pipelines).length) throw new Error(`Failed to parse any pipelines from ${label}`);
  for (const [name, value] of Object.entries(parsed.pipelines)) {
    const steps = Array.isArray(value) ? value : value?.steps;
    validateStepDefinitions(steps, `Pipeline "${name}" in ${label}`, { version, contract: parsed });
    Object.defineProperty(normalized.pipelines, name, { value: steps, enumerable: true });
  }
  if (version === 2 && normalized.defaults.pipeline_type !== undefined &&
      !Object.hasOwn(normalized.pipelines, normalized.defaults.pipeline_type)) {
    throw new Error('defaults.pipeline_type must name a declared pipeline');
  }
  return normalized;
}

export function loadWorkflow(projectRoot, options = {}) {
  const path = join(projectRoot, '.loom', 'workflow.yaml');
  if (!existsSync(path)) return null;
  let parsed;
  try { parsed = yaml.load(readFileSync(path, 'utf8')); }
  catch (error) {
    const detail = error.mark ? ` (line ${error.mark.line + 1})` : '';
    throw new Error(`YAML syntax error in ${path}${detail}: ${error.reason || error.message}`, { cause: error });
  }
  const localPolicyPath = options.modelPolicyPath === undefined
    ? join(projectRoot, '.loom', 'model-policy.local.yaml')
    : options.modelPolicyPath;
  const localPolicy = loadLocalModelPolicy(projectRoot, localPolicyPath);
  if (localPolicy) {
    parsed = {
      ...parsed,
      model_policy: mergeObjects(parsed.model_policy, localPolicy),
    };
  }
  return validateWorkflow(parsed, { ...options, label: path });
}

export function pinWorkflowContract(workflow) {
  return {
    version: 2,
    ...(workflow?.host_tool !== undefined ? { host_tool: workflow.host_tool } : {}),
    requires_capabilities: [...(workflow?.requires_capabilities || [])]
  };
}

export function validateActiveContract(state, steps) {
  const contract = state?.workflow_contract;
  if (contract !== undefined && (!isObject(contract) || contract.version !== 2)) throw new Error('Unsupported or malformed state workflow_contract');
  validateStepDefinitions(steps, 'Active pipeline', { version: contract?.version || 1, contract: contract || {} });
}
