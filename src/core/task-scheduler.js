/** Shared task metadata, dependency and ownership semantics for planning and scheduling. */
import yaml from 'js-yaml';
import { posix } from 'node:path';

// ─── Task 声明解析 ──────────────────────────────────────────────────────────
// 从 tasks/TN.md 的 YAML frontmatter 读取 owns / reads / depends_on
// 格式示例（task 文件顶部）：
//
// ---
// owns: [src/auth/, src/middleware/auth.ts]
// reads: [src/types/user.ts]
// depends_on: []
// complexity: high
// ---

export const TASK_COMPLEXITY_LEVELS = Object.freeze(['low', 'medium', 'high']);

export const DEFAULT_COMPLEXITY_FLOOR = Object.freeze({
  maxLowOwns: 2,
  minMediumDependsOn: 2,
  maxLowBehaviors: 3,
});

export function complexityRank(level) {
  return TASK_COMPLEXITY_LEVELS.indexOf(level);
}

export function evaluateComplexityFloor(metadata, body = '', thresholds = {}) {
  const maxLowOwns = thresholds.maxLowOwns ?? DEFAULT_COMPLEXITY_FLOOR.maxLowOwns;
  const minMediumDependsOn =
    thresholds.minMediumDependsOn ?? DEFAULT_COMPLEXITY_FLOOR.minMediumDependsOn;
  const maxLowBehaviors = thresholds.maxLowBehaviors ?? DEFAULT_COMPLEXITY_FLOOR.maxLowBehaviors;

  const reasons = [];
  let minComplexity = 'low';
  const raise = (target, reason) => {
    reasons.push(reason);
    if (complexityRank(target) > complexityRank(minComplexity)) minComplexity = target;
  };

  if (metadata?.touches_public_api === true) raise('high', 'touches_public_api is true');
  if (metadata?.security_sensitive === true) raise('high', 'security_sensitive is true');

  const ownsCount = Array.isArray(metadata?.owns) ? metadata.owns.length : 0;
  const dependsCount = Array.isArray(metadata?.depends_on) ? metadata.depends_on.length : 0;
  const behaviorCount = Array.isArray(metadata?.behavior_ids) ? metadata.behavior_ids.length : 0;

  if (ownsCount > maxLowOwns) raise('medium', `owns declares ${ownsCount} paths (> ${maxLowOwns})`);
  if (dependsCount >= minMediumDependsOn) {
    raise('medium', `depends_on declares ${dependsCount} prerequisites (>= ${minMediumDependsOn})`);
  }
  if (behaviorCount > maxLowBehaviors) {
    raise('medium', `behavior_ids declares ${behaviorCount} behaviors (> ${maxLowBehaviors})`);
  }
  if (typeof body === 'string' && /\bUNKNOWN\b/.test(body)) {
    raise('medium', 'task body contains UNKNOWN');
  }

  return { minComplexity, reasons };
}

export function parseTaskMetadata(content) {
  const opening = content.match(/^\uFEFF?---[ \t]*\r?\n/);
  if (!opening) return null;
  const remainder = content.slice(opening[0].length);
  const closing = remainder.match(/^---[ \t]*(?:\r?\n|$)/m);
  if (!closing) throw new Error('Unclosed YAML frontmatter');
  const header = remainder.slice(0, closing.index);
  if (header.split(/\r?\n/).every((line) => !line.trim() || line.trimStart().startsWith('#'))) {
    return {};
  }

  let data;
  try {
    data = yaml.load(header, { schema: yaml.JSON_SCHEMA });
  } catch (error) {
    throw new Error(`Invalid YAML frontmatter: ${error.reason}`, { cause: error });
  }
  if (data === undefined) return {};
  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error('Task frontmatter must be a YAML mapping');
  }

  for (const field of ['owns', 'reads', 'depends_on']) {
    taskStringList(data, field);
  }
  if (Object.hasOwn(data, 'complexity')) {
    if (typeof data.complexity !== 'string' || !data.complexity.trim()) {
      throw new Error('Task field "complexity" must be a nonempty string');
    }
    data.complexity = data.complexity.trim();
  }
  for (const flag of ['touches_public_api', 'security_sensitive']) {
    if (Object.hasOwn(data, flag) && typeof data[flag] !== 'boolean') {
      throw new Error(`Task field "${flag}" must be a boolean`);
    }
  }
  return data;
}

export function taskStringList(metadata, field) {
  if (!Object.hasOwn(metadata, field)) return undefined;
  const values = metadata[field];
  if (
    !Array.isArray(values) ||
    values.some((value) => typeof value !== 'string' || !value.trim())
  ) {
    throw new Error(`Task field "${field}" must be an array of nonempty strings`);
  }
  return values;
}

export function parseTaskFrontmatter(content) {
  const metadata = parseTaskMetadata(content);
  const result = {};
  for (const field of [
    'owns',
    'reads',
    'depends_on',
    'complexity',
    'touches_public_api',
    'security_sensitive',
  ]) {
    if (metadata && Object.hasOwn(metadata, field)) result[field] = metadata[field];
  }
  return result;
}

// ─── 冲突检测 ───────────────────────────────────────────────────────────────

function normalizeConflictPath(value) {
  const path = value
    .replace(/\\/g, '/')
    .replace(/\/\*\*$/, '')
    .replace(/\/$/, '');
  // Keep other namespaces and unsupported glob forms opaque.
  if (!path || /^(?:\/|[A-Za-z]:)/.test(path) || /[*?]/.test(path)) return path;
  const normalized = posix.normalize(path).replace(/\/$/, '');
  // A relative declaration must not turn into a drive namespace.
  return /^[A-Za-z]:/.test(normalized) ? path : normalized;
}

function isWithinRelativeRoot(path) {
  return path !== '' && !/^(?:\/|[A-Za-z]:|\.\.(?:\/|$))/.test(path);
}

export function pathOverlaps(a, b) {
  const na = normalizeConflictPath(a);
  const nb = normalizeConflictPath(b);
  return (
    na === nb ||
    (na === '.' && isWithinRelativeRoot(nb)) ||
    (nb === '.' && isWithinRelativeRoot(na)) ||
    na.startsWith(nb + '/') ||
    nb.startsWith(na + '/')
  );
}

export function detectConflicts(tasks) {
  const conflicts = [];
  for (let i = 0; i < tasks.length; i++) {
    for (let j = i + 1; j < tasks.length; j++) {
      const ta = tasks[i];
      const tb = tasks[j];
      const overlaps = [];
      for (const oa of ta.owns) {
        for (const ob of tb.owns) {
          if (pathOverlaps(oa, ob)) overlaps.push(`"${oa}" ↔ "${ob}"`);
        }
        for (const rb of tb.reads) {
          if (pathOverlaps(oa, rb)) overlaps.push(`write "${oa}" ↔ read "${rb}"`);
        }
      }
      for (const ob of tb.owns) {
        for (const ra of ta.reads) {
          if (pathOverlaps(ob, ra)) overlaps.push(`write "${ob}" ↔ read "${ra}"`);
        }
      }
      if (overlaps.length > 0) {
        conflicts.push({ taskA: ta.id, taskB: tb.id, overlaps });
      }
    }
  }
  return conflicts;
}

// ─── 批次调度（拓扑排序）───────────────────────────────────────────────────

export function normalizeTaskId(value, label = 'task ID') {
  const match = typeof value === 'string' && value.trim().match(/^T(\d+)(?:\.md)?$/i);
  if (!match) throw new Error(`Invalid ${label}: ${String(value)}`);
  return `T${match[1].replace(/^0+(?=\d)/, '')}`;
}

export function analyzeTaskDependencies(tasks) {
  const taskById = new Map();
  const dependencies = new Map();
  const errors = [];
  for (const task of tasks) {
    let id;
    try {
      id = normalizeTaskId(task.id);
    } catch (error) {
      errors.push(error.message);
      continue;
    }
    if (taskById.has(id)) {
      const previous = taskById.get(id);
      errors.push(
        `Duplicate task ID ${id}: ${previous.file || previous.id} and ${task.file || task.id}`
      );
      continue;
    }
    taskById.set(id, task);
  }
  for (const [id, task] of taskById) {
    const label = task.file || task.id;
    const references = task.depends_on || [];
    const targets = [];
    dependencies.set(id, targets);
    if (!Array.isArray(references)) {
      errors.push(`Invalid dependencies in ${label}: expected an array`);
      continue;
    }
    for (const reference of references) {
      let target;
      try {
        target = normalizeTaskId(reference, `dependency in ${label}`);
      } catch (error) {
        errors.push(error.message);
        continue;
      }
      if (!taskById.has(target)) {
        errors.push(`Missing dependency ${target} referenced by ${label}`);
      } else if (target === id) {
        errors.push(`Self dependency in ${label}: ${id} -> ${id}`);
      } else {
        targets.push(target);
      }
    }
  }
  return { taskById, dependencies, errors, cycle: findDependencyCycle(taskById, dependencies) };
}

function findDependencyCycle(taskById, dependencies) {
  const visited = new Set();
  const active = new Map();
  const path = [];
  for (const id of taskById.keys()) {
    if (visited.has(id)) continue;
    const stack = [{ id, index: 0 }];
    active.set(id, 0);
    path.push(id);
    // An explicit stack keeps long dependency chains off the JavaScript call stack.
    while (stack.length > 0) {
      const frame = stack.at(-1);
      const targets = dependencies.get(frame.id);
      if (frame.index === targets.length) {
        visited.add(frame.id);
        active.delete(frame.id);
        path.pop();
        stack.pop();
        continue;
      }
      const target = targets[frame.index++];
      if (active.has(target)) {
        return [...path.slice(active.get(target)), target].map((key) => taskById.get(key).id);
      }
      if (visited.has(target)) continue;
      active.set(target, path.length);
      path.push(target);
      stack.push({ id: target, index: 0 });
    }
  }
  return null;
}

export function buildBatches(tasks) {
  const { taskById, dependencies, errors, cycle } = analyzeTaskDependencies(tasks);
  if (errors.length > 0) throw new Error(errors[0]);
  const remaining = new Set(taskById.keys());
  const done = new Set();
  const batches = [];

  while (remaining.size > 0) {
    const batch = [];
    for (const id of remaining) {
      const allDepsDone = dependencies.get(id).every((d) => done.has(d));
      if (allDepsDone) batch.push(id);
    }

    if (batch.length === 0) {
      return { batches, cycle };
    }

    // 在同一批次内做冲突检测，有冲突的必须串行
    const batchTasks = batch.map((id) => taskById.get(id));
    const batchConflicts = detectConflicts(batchTasks);
    const conflictedIds = new Set(batchConflicts.flatMap((c) => [c.taskA, c.taskB]));

    const parallel = batchTasks
      .filter((task) => !conflictedIds.has(task.id))
      .map((task) => task.id);
    const serial = batchTasks.filter((task) => conflictedIds.has(task.id)).map((task) => task.id);

    if (parallel.length > 0) batches.push({ type: 'parallel', tasks: parallel });
    if (serial.length > 0) batches.push({ type: 'serial', tasks: serial, reason: 'file conflict' });

    for (const id of batch) {
      remaining.delete(id);
      done.add(id);
    }
  }

  return { batches, cycle: null };
}
