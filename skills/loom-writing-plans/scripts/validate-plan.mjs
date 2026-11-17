#!/usr/bin/env node

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { extractRequirementIds, validateRequirementsFile } from '../../../src/core/requirements.js';
import { validateTraceabilityFile } from '../../../src/core/traceability.js';
import {
  parseTaskMetadata, taskStringList, normalizeTaskId, analyzeTaskDependencies, pathOverlaps
} from '../../../src/core/task-scheduler.js';

const __filename = fileURLToPath(import.meta.url);

const PLACEHOLDER_RE = /\b(TBD|TODO|implement later|fill in details|Similar to Task N|add appropriate error handling)\b/i;

export function validatePlan(options = {}) {
  const specDir = options.specDir || process.cwd();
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
    const metadata = checkTaskFile(name, content, errors, specRequirementIds, mappedRequirementIds, behaviorIdsByRequirement, mappedBehaviorIds);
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

function checkTaskFile(name, content, errors, specRequirementIds, mappedRequirementIds, behaviorIdsByRequirement, mappedBehaviorIds) {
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
  return metadata;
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
