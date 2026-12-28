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

export function readTaskDeclarations(specDir) {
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

function readDeclaredTaskState(specDir, taskId, role) {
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
  return state;
}

function assertNoActiveFileConflicts(specDir, target, tasks) {
  const blockers = [];
  for (const peer of tasks) {
    if (peer.id === target.id) continue;
    const [conflict] = detectConflicts([target, peer]);
    if (!conflict) continue;
    const status = readDeclaredTaskState(specDir, peer.id, 'conflicting task')?.status ?? null;
    // Unknown states must not silently release a potentially active writer.
    if (status === null || RELEASED_TASK_STATUSES.has(status)) continue;
    blockers.push(`${peer.id} (${status}): ${conflict.overlaps.join('; ')}`);
  }
  if (blockers.length > 0) {
    throw new Error(`Cannot start ${target.id}; file conflicts: ${blockers.join('; ')}`);
  }
}

function validateTaskGraph(tasks) {
  const { taskById, dependencies, errors, cycle } = analyzeTaskDependencies(tasks);
  if (errors.length > 0) throw new Error(`Invalid task dependency graph: ${errors.join('; ')}`);
  if (cycle) throw new Error(`Task dependency cycle: ${cycle.join(' -> ')}`);
  return { taskById, dependencies };
}

function assertDeclaredTaskReady(specDir, task, tasks, dependencies) {
  const visited = new Set();
  const pending = [...dependencies.get(task.id)];
  const blockers = [];
  // Walk ancestors even when an intermediate task is marked done.
  while (pending.length > 0) {
    const prerequisite = pending.pop();
    if (visited.has(prerequisite)) continue;
    visited.add(prerequisite);
    const status =
      readDeclaredTaskState(specDir, prerequisite, 'prerequisite')?.status ?? 'missing';
    if (status !== 'done') blockers.push(`${prerequisite} (${status})`);
    for (const ancestor of dependencies.get(prerequisite)) pending.push(ancestor);
  }
  if (blockers.length > 0) {
    throw new Error(`Cannot start ${task.id}; unfinished prerequisites: ${blockers.join(', ')}`);
  }
  assertNoActiveFileConflicts(specDir, task, tasks);
}

/** Read-only admission check; callers serialize this check and the subsequent write. */
export function assertTaskStartReady(specDir, taskId) {
  const tasks = readTaskDeclarations(specDir);
  if (tasks.length === 0) return;
  const canonicalId = normalizeTaskId(taskId);
  if (taskId !== canonicalId) {
    throw new Error(`Task start requires canonical state ID ${canonicalId}, not ${taskId}`);
  }
  const { taskById, dependencies } = validateTaskGraph(tasks);
  const task = taskById.get(taskId);
  if (!task) throw new Error(`Undeclared task: ${taskId}`);
  assertDeclaredTaskReady(specDir, task, tasks, dependencies);
  return task;
}

/** List pending work alongside known, locally blocked tasks without taking ownership. */
export function findReadyTaskIds(specDir, blockedTaskIds) {
  const tasks = readTaskDeclarations(specDir);
  const { taskById, dependencies } = validateTaskGraph(tasks);
  // Legacy and mixed states cannot establish that the blocker is local to the graph.
  for (const id of blockedTaskIds) {
    if (!taskById.has(id)) return [];
    const state = readDeclaredTaskState(specDir, id, 'blocker');
    if (!state || state.status === 'done' || (state.status !== 'blocked' && !state.blocker)) {
      return [];
    }
  }
  const blocked = new Set(blockedTaskIds);
  const ready = [];
  for (const task of tasks) {
    if (task.owns.length === 0 || blocked.has(task.id)) continue;
    try {
      const state = readDeclaredTaskState(specDir, task.id, 'candidate');
      if (state && (state.status !== 'pending' || state.blocker)) continue;
      assertDeclaredTaskReady(specDir, task, tasks, dependencies);
      ready.push(task.id);
    } catch {
      // Unreadable or inadmissible candidates are not offered for continuation.
    }
  }
  return ready;
}
