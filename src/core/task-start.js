import { lstatSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { policyArtifactPath, readPolicyArtifact } from './policy-artifacts.js';
import {
  analyzeTaskDependencies,
  detectConflicts,
  normalizeTaskId,
  parseTaskFrontmatter,
} from './task-scheduler.js';

const RELEASED_TASK_STATUSES = new Set(['pending', 'done', 'failed', 'blocked']);

function readDeclarations(specDir) {
  try {
    lstatSync(join(specDir, 'tasks'));
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  const directory = policyArtifactPath(specDir, 'tasks');
  return readdirSync(directory)
    .filter((name) => /^T\d+\.md$/i.test(name))
    .sort()
    .map((name) => {
      const file = `tasks/${name}`;
      try {
        const { bytes } = readPolicyArtifact(specDir, file);
        return {
          owns: [],
          reads: [],
          ...parseTaskFrontmatter(bytes.toString('utf8')),
          id: normalizeTaskId(name),
          file,
        };
      } catch (error) {
        throw new Error(`Invalid task declaration ${file}: ${error.message}`, { cause: error });
      }
    });
}

function readDeclaredTaskStatus(specDir, taskId, role) {
  const file = `task-states/${taskId}.state.json`;
  let bytes;
  try {
    ({ bytes } = readPolicyArtifact(specDir, file));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw new Error(`Unreadable ${role} ${taskId}: ${error.message}`, { cause: error });
  }
  let state;
  try {
    state = JSON.parse(bytes.toString('utf8'));
  } catch (error) {
    throw new Error(`Corrupt ${role} ${taskId} (${file}): ${error.message}`, { cause: error });
  }
  if (
    !state ||
    typeof state !== 'object' ||
    Array.isArray(state) ||
    state.task_id !== taskId ||
    typeof state.status !== 'string' ||
    !state.status.trim()
  ) {
    throw new Error(
      `Invalid ${role} state ${taskId} (${file}): expected matching task_id and status`
    );
  }
  return state.status;
}

function assertNoActiveFileConflicts(specDir, target, tasks) {
  const blockers = [];
  for (const peer of tasks) {
    if (peer.id === target.id) continue;
    const [conflict] = detectConflicts([target, peer]);
    if (!conflict) continue;
    const status = readDeclaredTaskStatus(specDir, peer.id, 'conflicting task');
    // Unknown states must not silently release a potentially active writer.
    if (status === null || RELEASED_TASK_STATUSES.has(status)) continue;
    blockers.push(`${peer.id} (${status}): ${conflict.overlaps.join('; ')}`);
  }
  if (blockers.length > 0) {
    throw new Error(`Cannot start ${target.id}; file conflicts: ${blockers.join('; ')}`);
  }
}

/** Read-only admission check; callers serialize this check and the subsequent write. */
export function assertTaskStartReady(specDir, taskId) {
  const tasks = readDeclarations(specDir);
  if (tasks.length === 0) return;
  const canonicalId = normalizeTaskId(taskId);
  if (taskId !== canonicalId) {
    throw new Error(`Task start requires canonical state ID ${canonicalId}, not ${taskId}`);
  }
  const { taskById, dependencies, errors, cycle } = analyzeTaskDependencies(tasks);
  if (errors.length > 0) throw new Error(`Invalid task dependency graph: ${errors.join('; ')}`);
  if (cycle) throw new Error(`Task dependency cycle: ${cycle.join(' -> ')}`);
  if (!taskById.has(taskId)) throw new Error(`Undeclared task: ${taskId}`);

  const visited = new Set();
  const pending = [...dependencies.get(taskId)];
  const blockers = [];
  // Walk ancestors even when an intermediate task is marked done.
  while (pending.length > 0) {
    const prerequisite = pending.pop();
    if (visited.has(prerequisite)) continue;
    visited.add(prerequisite);
    const status = readDeclaredTaskStatus(specDir, prerequisite, 'prerequisite') ?? 'missing';
    if (status !== 'done') blockers.push(`${prerequisite} (${status})`);
    for (const ancestor of dependencies.get(prerequisite)) pending.push(ancestor);
  }
  if (blockers.length > 0) {
    throw new Error(`Cannot start ${taskId}; unfinished prerequisites: ${blockers.join(', ')}`);
  }
  assertNoActiveFileConflicts(specDir, taskById.get(taskId), tasks);
}
