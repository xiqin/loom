#!/usr/bin/env node

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import yaml from 'js-yaml';
import { extractRequirementIds, validateRequirementsFile } from '../../../src/core/requirements.js';
import { validateTraceabilityFile } from '../../../src/core/traceability.js';
import {
  parseTaskMetadata, taskStringList, normalizeTaskId, analyzeTaskDependencies, pathOverlaps,
  TASK_COMPLEXITY_LEVELS, complexityRank, evaluateComplexityFloor
} from '../../../src/core/task-scheduler.js';
import { resolveDispatchTarget, resolveMacroPacketThresholds } from '../../../src/core/model-policy.js';

const __filename = fileURLToPath(import.meta.url);

const PLACEHOLDER_RE = /\b(TBD|TODO|implement later|fill in details|Similar to Task N|add appropriate error handling)\b/i;

const CONTRACT_SECTIONS = [
  { key: 'interface', label: '接口契约 / Interface Contract', heading: /^#{2,3}\s*(?:接口契约|Interface\s+Contract)(?:\s|$)/i },
  { key: 'reference', label: '参考实现 / Reference Implementation', heading: /^#{2,3}\s*(?:参考实现|Reference\s+Implementation)(?:\s|$)/i },
  { key: 'decisions', label: '已定决策 / Fixed Decisions', heading: /^#{2,3}\s*(?:已定决策|实现决策|Fixed\s+Decisions|Implementation\s+Decisions)(?:\s|$)/i },
  { key: 'prohibitions', label: '禁止项 / Prohibitions', heading: /^#{2,3}\s*(?:禁止项|Prohibitions|Do\s+Not)(?:\s|$)/i },
  { key: 'failures', label: '失败路径 / Failure Paths', heading: /^#{2,3}\s*(?:失败路径|Failure\s+Paths)(?:\s|$)/i },
];

const NO_REFERENCE_EXEMPTION_RE = /(?:无现有同层参考|无参考实现|新建独立模块|no\s+existing\s+reference|greenfield)/i;
const ABSTRACTION_SIGNAL_RE = /(?:\binterface\s+[A-Z]|\babstract\s+class\b|\bconstructor\s*\(|新增构造参数|新增接口|新增抽象)/;
const PRODUCTION_RATIONALE_RE = /(?:生产调用方|业务理由|业务场景|真实调用方|production\s+caller|business\s+rationale|business\s+reason|不新增.*抽象|no\s+new\s+abstraction)/i;

function inferProjectRoot(specDir, explicitProjectRoot) {
  if (explicitProjectRoot) return resolve(explicitProjectRoot);
  const abs = resolve(specDir);
  const parentName = basename(dirname(abs)).toLowerCase();
  if (parentName === 'specs' || parentName === 'qa') return dirname(dirname(abs));
  return dirname(abs);
}

function loadWorkflowThresholds(projectRoot, { modelTier = null, modelIdentity = null } = {}) {
  try {
    const workflowPath = join(projectRoot, '.loom', 'workflow.yaml');
    if (!existsSync(workflowPath)) return {};
    const parsed = yaml.load(readFileSync(workflowPath, 'utf8'));
    let macro = {};
    if (parsed?.model_policy) {
      const effectiveTier = modelTier || (modelIdentity ? null : resolveDispatchTarget(parsed.model_policy, 'low').tier);
      macro = resolveMacroPacketThresholds(parsed.model_policy, {
        tier: effectiveTier,
        modelIdentity,
      }).thresholds;
    }
    const floor = parsed?.defaults?.complexity_floor;
    if (!floor || typeof floor !== 'object' || Array.isArray(floor)) return macro;
    return {
      ...macro,
      ...(Number.isInteger(floor.max_low_owns) ? { maxLowOwns: floor.max_low_owns } : {}),
      ...(Number.isInteger(floor.min_medium_depends_on) ? { minMediumDependsOn: floor.min_medium_depends_on } : {}),
      ...(Number.isInteger(floor.max_low_behaviors) ? { maxLowBehaviors: floor.max_low_behaviors } : {}),
    };
  } catch {
    return {};
  }
}

function stripFrontmatter(content) {
  const opening = content.match(/^\uFEFF?---[ \t]*\r?\n/);
  if (!opening) return content;
  const remainder = content.slice(opening[0].length);
  const closing = remainder.match(/^---[ \t]*(?:\r?\n|$)/m);
  return closing ? remainder.slice(closing.index + closing[0].length) : content;
}

function extractSectionBody(body, headingRe) {
  const lines = body.split(/\r?\n/);
  let start = -1;
  let level = 0;
  for (let i = 0; i < lines.length; i++) {
    if (headingRe.test(lines[i])) {
      start = i + 1;
      level = (lines[i].match(/^(#+)/)?.[1] || '##').length;
      break;
    }
  }
  if (start < 0) return null;
  const out = [];
  for (let i = start; i < lines.length; i++) {
    const heading = lines[i].match(/^(#{1,6})\s+/);
    if (heading && heading[1].length <= level) break;
    out.push(lines[i]);
  }
  return out.join('\n').replace(/<!--[\s\S]*?-->/g, '').trim();
}

function extractReferencePaths(sectionBody) {
  const paths = [];
  for (const match of sectionBody.matchAll(/`([^`\r\n]+)`/g)) {
    const raw = match[1].trim();
    if (!raw || /\s/.test(raw) || /^[a-z]+:\/\//i.test(raw)) continue;
    const filePath = raw.split('#')[0].replace(/:\d+(?::\d+)?$/, '').trim();
    if (!filePath || (!filePath.includes('/') && !filePath.includes('\\') && !/\.[A-Za-z0-9]+$/.test(filePath))) {
      continue;
    }
    paths.push(filePath);
  }
  return [...new Set(paths)];
}

export function validatePlan(options = {}) {
  const specDir = options.specDir || process.cwd();
  const projectRoot = inferProjectRoot(specDir, options.projectRoot);
  const complexityThresholds = {
    ...loadWorkflowThresholds(projectRoot, { modelTier: options.modelTier, modelIdentity: options.modelIdentity }),
    ...(options.complexityThresholds || {}),
  };
  const planPath = options.plan || join(specDir, 'plan.md');
  const tasksDir = options.tasksDir || join(specDir, 'tasks');
  const errors = [];
  const warnings = [];
  const taskFiles = [];
  const taskMetadata = [];
  const specPath = join(specDir, 'spec.md');
  const specRequirementIds = existsSync(specPath)
    ? new Set(extractRequirementIds(readFileSync(specPath, 'utf8')))
    : new Set();
  const mappedRequirementIds = new Set();
  const requirements = validateRequirementsFile(specDir, errors);
  const behaviorIdsByRequirement = requirements.behaviorIdsByRequirement || {};
  const mappedBehaviorIds = new Set();

  if (!existsSync(planPath)) {
    errors.push(`Missing plan file: ${formatPath(specDir, planPath)}`);
    return { ok: false, errors, warnings, planPath, tasksDir, taskFiles };
  }

  const plan = readFileSync(planPath, 'utf8');
  checkNoPlaceholders('plan.md', plan, errors);
  if (!/##\s*Task/i.test(plan)) {
    errors.push('plan.md must include a Task overview section');
  }
  if (!/依赖关系|Dependencies/i.test(plan)) {
    warnings.push('plan.md should describe task dependencies');
  }

  if (!existsSync(tasksDir)) {
    errors.push(`Missing tasks directory: ${formatPath(specDir, tasksDir)}`);
    return { ok: false, errors, warnings, planPath, tasksDir, taskFiles };
  }

  for (const entry of readdirSync(tasksDir, { withFileTypes: true })) {
    if (!entry.isFile() || !/^T\d+\.md$/i.test(entry.name)) continue;
    taskFiles.push(join(tasksDir, entry.name));
  }
  taskFiles.sort((a, b) => taskNumber(a) - taskNumber(b));

  if (taskFiles.length === 0) {
    errors.push('tasks/ must contain at least one Tn.md file');
  }

  for (let i = 0; i < taskFiles.length; i++) {
    const expected = `T${i + 1}.md`;
    if (basename(taskFiles[i]) !== expected) {
      errors.push(`Task files must be contiguous from T1.md; expected ${expected}, found ${basename(taskFiles[i])}`);
    }
  }

  const planTaskRefs = new Set([...plan.matchAll(/tasks\/(T\d+\.md)/gi)].map(match => match[1].toUpperCase()));
  for (const taskFile of taskFiles) {
    const name = basename(taskFile);
    const content = readFileSync(taskFile, 'utf8');
    checkNoPlaceholders(`tasks/${name}`, content, errors);
    const metadata = checkTaskFile(
      name, content, errors, warnings, specRequirementIds, mappedRequirementIds,
      behaviorIdsByRequirement, mappedBehaviorIds, { projectRoot, complexityThresholds }
    );
    taskMetadata.push(metadata);
    if (planTaskRefs.size > 0 && !planTaskRefs.has(name.toUpperCase())) {
      errors.push(`plan.md Task overview does not reference tasks/${name}`);
    }
  }

  checkTaskGraph(taskMetadata, errors);
  checkOwnedFileConflicts(taskMetadata, errors);
  checkBehaviorTaskClosure(behaviorIdsByRequirement, mappedBehaviorIds, errors);
  validateTraceabilityFile(specDir, errors, {
    required: requirements.exists,
    specRequirementIds: [...specRequirementIds],
    behaviorIdsByRequirement,
    requireEvidence: false
  });

  if (specRequirementIds.size > 0) {
    for (const id of specRequirementIds) {
      if (!mappedRequirementIds.has(id)) errors.push(`spec requirement ${id} is not mapped to any task`);
    }
  } else {
    warnings.push('spec.md has no stable Requirement IDs (expected REQ-001 style IDs)');
  }

  return { ok: errors.length === 0, errors, warnings, planPath, tasksDir, taskFiles };
}

function checkTaskFile(
  name, content, errors, warnings, specRequirementIds, mappedRequirementIds,
  behaviorIdsByRequirement, mappedBehaviorIds, { projectRoot, complexityThresholds } = {}
) {
  const taskId = normalizeTaskId(name);
  const metadata = { id: taskId, name, file: `tasks/${name}`, owns: [], reads: [], depends_on: [], behavior_ids: [] };
  const required = [
    [/Task\s+\d+|###\s*Task/i, 'task heading'],
    [/复杂度|Complexity/i, 'complexity'],
    [/依赖|Dependencies/i, 'dependencies'],
    [/涉及文件|Files/i, 'affected files'],
    [/- \[[ xX]\]/, 'checklist steps'],
    [/测试|test/i, 'test instructions'],
    [/验收映射|Acceptance Mapping/i, 'acceptance mapping'],
  ];

  for (const [pattern, label] of required) {
    if (!pattern.test(content)) {
      errors.push(`tasks/${name} missing ${label}`);
    }
  }


  let frontmatter;
  try { frontmatter = parseTaskMetadata(content); }
  catch (error) {
    errors.push(`tasks/${name}: ${error.message}`);
    return metadata;
  }
  if (frontmatter === null) {
    errors.push(`tasks/${name} missing YAML frontmatter`);
    return metadata;
  }
  for (const key of ['owns', 'reads', 'depends_on', 'requirements', 'complexity']) {
    if (!Object.hasOwn(frontmatter, key)) errors.push(`tasks/${name} missing frontmatter field ${key}`);
  }
  metadata.owns = frontmatter.owns || [];
  metadata.reads = frontmatter.reads || [];
  metadata.depends_on = frontmatter.depends_on || [];
  let requirementList;
  try {
    metadata.behavior_ids = taskStringList(frontmatter, 'behavior_ids') || [];
    requirementList = taskStringList(frontmatter, 'requirements') || [];
  } catch (error) {
    errors.push(`tasks/${name}: ${error.message}`);
    return metadata;
  }
  if (requirementList.length === 0) errors.push(`tasks/${name} requirements must not be empty`);
  for (const id of requirementList) {
    mappedRequirementIds.add(id);
    if (!/^REQ-\d{3,}$/.test(id)) errors.push(`tasks/${name} has invalid requirement id ${id}`);
    else if (specRequirementIds.size > 0 && !specRequirementIds.has(id)) errors.push(`tasks/${name} references unknown spec requirement ${id}`);
  }
  const knownBehaviorIds = new Set(Object.values(behaviorIdsByRequirement).flat());
  if (knownBehaviorIds.size > 0 && !Object.hasOwn(frontmatter, 'behavior_ids')) {
    errors.push(`tasks/${name} missing frontmatter field behavior_ids`);
  }
  if (knownBehaviorIds.size > 0 && metadata.behavior_ids.length === 0) {
    errors.push(`tasks/${name} behavior_ids must not be empty`);
  }
  for (const id of metadata.behavior_ids) {
    mappedBehaviorIds.add(id);
    if (!/^REQ-\d{3,}-B\d{2,}$/.test(id)) errors.push(`tasks/${name} has invalid behavior id ${id}`);
    else if (knownBehaviorIds.size > 0 && !knownBehaviorIds.has(id)) errors.push(`tasks/${name} references unknown behavior ${id}`);
  }

  const body = stripFrontmatter(content);
  const declaredComplexity = frontmatter.complexity;
  if (declaredComplexity) {
    if (!TASK_COMPLEXITY_LEVELS.includes(declaredComplexity)) {
      errors.push(
        `tasks/${name} complexity "${declaredComplexity}" must be one of: ${TASK_COMPLEXITY_LEVELS.join(', ')}`
      );
    } else {
      const floor = evaluateComplexityFloor(
        { ...frontmatter, owns: metadata.owns, depends_on: metadata.depends_on, behavior_ids: metadata.behavior_ids },
        body,
        complexityThresholds
      );
      if (complexityRank(declaredComplexity) < complexityRank(floor.minComplexity)) {
        errors.push(
          `tasks/${name} complexity "${declaredComplexity}" is below required minimum "${floor.minComplexity}" (${floor.reasons.join('; ')})`
        );
      }
      if (declaredComplexity === 'medium' || declaredComplexity === 'high') {
        checkContractSections(name, body, errors, warnings, projectRoot);
      }
    }
  }
  return metadata;
}

function checkContractSections(name, body, errors, warnings, projectRoot) {
  const sections = {};
  for (const section of CONTRACT_SECTIONS) {
    const sectionBody = extractSectionBody(body, section.heading);
    if (sectionBody === null) {
      errors.push(`tasks/${name} (${section.key}) requires section "${section.label}" for medium/high complexity`);
    } else if (!sectionBody) {
      errors.push(`tasks/${name} section "${section.label}" must not be empty`);
    } else {
      sections[section.key] = sectionBody;
    }
  }

  if (sections.reference) {
    const refPaths = extractReferencePaths(sections.reference);
    if (refPaths.length === 0 && !NO_REFERENCE_EXEMPTION_RE.test(sections.reference)) {
      errors.push(
        `tasks/${name} section "参考实现 / Reference Implementation" must cite an existing project file path in backticks or state why no reference exists`
      );
    }
    for (const refPath of refPaths) {
      const normalized = refPath.replace(/\\/g, '/');
      if (isAbsolute(refPath) || /^[A-Za-z]:/.test(refPath) || normalized.split('/').includes('..')) {
        errors.push(`tasks/${name} reference path must be a safe project-relative path: ${refPath}`);
        continue;
      }
      if (projectRoot && !existsSync(resolve(projectRoot, normalized))) {
        errors.push(`tasks/${name} reference implementation path does not exist: ${refPath}`);
      }
    }
  }

  if (sections.interface && sections.decisions && ABSTRACTION_SIGNAL_RE.test(sections.interface)) {
    if (!PRODUCTION_RATIONALE_RE.test(sections.decisions)) {
      warnings.push(
        `tasks/${name} interface contract introduces a new interface/abstraction/constructor parameter without stating its production caller and business rationale in Fixed Decisions`
      );
    }
  }
}

function checkBehaviorTaskClosure(behaviorIdsByRequirement, mappedBehaviorIds, errors) {
  for (const behaviorId of Object.values(behaviorIdsByRequirement).flat()) {
    if (!mappedBehaviorIds.has(behaviorId)) errors.push(`requirements behavior ${behaviorId} is not mapped to any task`);
  }
}

function checkTaskGraph(taskMetadata, errors) {
  const result = analyzeTaskDependencies(taskMetadata);
  errors.push(...result.errors);
  if (result.cycle) errors.push(`task dependency graph contains a cycle: ${result.cycle.join(' -> ')}`);
}

function checkOwnedFileConflicts(taskMetadata, errors) {
  const ownersByFile = new Map();
  for (const task of taskMetadata) {
    for (const ownedFile of task.owns) {
      if (!ownedFile) continue;
      if (!ownersByFile.has(ownedFile)) ownersByFile.set(ownedFile, []);
      ownersByFile.get(ownedFile).push(task.id);
    }
  }

  for (const [ownedFile, owners] of ownersByFile) {
    if (owners.length > 1) {
      errors.push(`owned file ${ownedFile} is declared by multiple tasks: ${owners.join(', ')}`);
    }
  }
  const declarations = [...ownersByFile];
  for (let i = 0; i < declarations.length; i++) {
    for (let j = i + 1; j < declarations.length; j++) {
      const [left, leftOwners] = declarations[i];
      const [right, rightOwners] = declarations[j];
      if (!pathOverlaps(left, right)) continue;
      const owners = [...new Set([...leftOwners, ...rightOwners])];
      if (owners.length > 1) errors.push(`owned paths ${left} and ${right} overlap across tasks: ${owners.join(', ')}`);
    }
  }
}

function checkNoPlaceholders(label, content, errors) {
  const match = content.match(PLACEHOLDER_RE);
  if (match) {
    errors.push(`${label} contains placeholder phrase: ${match[0]}`);
  }
}

function taskNumber(path) {
  return Number(basename(path).match(/T(\d+)\.md/i)?.[1] || 0);
}

function formatPath(base, path) {
  return relative(base, path) || '.';
}

function parseArgs(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--spec-dir') options.specDir = argv[++i];
    else if (arg === '--plan') options.plan = argv[++i];
    else if (arg === '--tasks-dir') options.tasksDir = argv[++i];
    else if (arg === '--model-tier') options.modelTier = argv[++i];
  }
  return options;
}

function printReport(result) {
  for (const warning of result.warnings) console.warn(`WARN ${warning}`);
  for (const error of result.errors) console.error(`ERROR ${error}`);
  console.log(`Checked ${result.taskFiles.length} task file(s)`);
}

if (process.argv[1] === __filename) {
  const result = validatePlan(parseArgs(process.argv.slice(2)));
  printReport(result);
  if (!result.ok) process.exitCode = 1;
}
