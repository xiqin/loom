/**
 * loom tasks — 任务冲突检测与批次调度器
 * 读取 tasks/TN.md，验证依赖与文件归属，输出可并行或必须串行的批次。
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, basename } from 'node:path';
import { resolvePipelineDir } from '../core/spec-dir.js';
import { resolveTaskDispatch } from '../core/task-dispatch.js';
import {
  parseTaskFrontmatter, normalizeTaskId, detectConflicts, buildBatches
} from '../core/task-scheduler.js';

export { parseTaskFrontmatter, detectConflicts, buildBatches } from '../core/task-scheduler.js';

function loadTasks(tasksDir) {
  if (!existsSync(tasksDir)) return [];
  const tasks = [];
  const entries = readdirSync(tasksDir, { withFileTypes: true })
    .filter(e => e.isFile() && /^T\d+\.md$/i.test(e.name))
    .sort((a, b) => {
      const na = parseInt(a.name.match(/\d+/)[0]);
      const nb = parseInt(b.name.match(/\d+/)[0]);
      return na - nb;
    });

  for (const entry of entries) {
    const path = join(tasksDir, entry.name);
    const content = readFileSync(path, 'utf-8');
    let meta;
    try {
      meta = parseTaskFrontmatter(content);
    } catch (error) {
      throw new Error(`Invalid task metadata in ${entry.name}: ${error.message}`, { cause: error });
    }
    const descMatch = content.match(/^#[^#][^\n]*\n+([^\n#]+)/m);
    const description = descMatch ? descMatch[1].trim() : entry.name;
    tasks.push({
      id: normalizeTaskId(entry.name),
      file: path,
      description,
      owns: meta.owns || [],
      reads: meta.reads || [],
      depends_on: meta.depends_on || [],
      complexity: meta.complexity || 'medium',
    });
  }
  return tasks;
}

export default async function tasksCommand(options) {
  const cwd = options.cwd || process.cwd();
  let specDir = options.specDir;
  const validateOnly = options.validate || false;

  if (!specDir) {
    console.error('\n  loom tasks: --spec-dir is required\n');
    process.exitCode = 1;
    return;
  }
  try {
    if (options.dispatch || options.role) {
      if (validateOnly) throw new Error('--validate cannot be combined with --dispatch');
      const dispatch = resolveTaskDispatch(cwd, {
        spec_dir: specDir, task_id: options.dispatch, role: options.role,
      });
      console.log(JSON.stringify(dispatch, null, 2));
      return;
    }
    specDir = resolvePipelineDir(cwd, specDir);
  } catch (err) {
    console.error(`\n  ✗ ${err.message}\n`);
    process.exitCode = 1;
    return;
  }
  if (!existsSync(specDir)) {
    console.error(`\n  loom tasks: spec dir not found: ${specDir}\n`);
    process.exitCode = 1;
    return;
  }
  const tasksDir = join(specDir, 'tasks');
  let tasks;
  let schedule;
  try {
    tasks = loadTasks(tasksDir);
    schedule = buildBatches(tasks);
  } catch (error) {
    console.error(`\n  loom tasks: ${error.message}\n`);
    process.exitCode = 1;
    return;
  }
  if (tasks.length === 0) {
    console.log(`\n  No task files found in ${tasksDir}\n`);
    return;
  }
  const { batches, cycle } = schedule;
  if (cycle) {
    console.error(`\n  loom tasks: Circular dependency detected: ${cycle.join(' -> ')}\n`);
    process.exitCode = 1;
    return;
  }

  const allConflicts = detectConflicts(tasks);
  if (validateOnly) {
    const noOwns = tasks.filter(t => t.owns.length === 0);
    if (allConflicts.length > 0 || noOwns.length > 0) {
      if (noOwns.length > 0) {
        console.error(`\n  ✗ ${noOwns.length} task(s) have no owns declaration: ${noOwns.map(t => t.id).join(', ')}`);
      }
      console.error(`\n  ✗ ${allConflicts.length} file ownership conflict(s) detected:\n`);
      for (const c of allConflicts) {
        console.error(`    ${c.taskA} ↔ ${c.taskB}: ${c.overlaps.join(', ')}`);
      }
      console.error('\n  Fix: split conflicting tasks or adjust owns/reads declarations.\n');
      process.exitCode = 1;
    } else {
      console.log(`\n  ✓ No file conflicts detected across ${tasks.length} tasks\n`);
      console.log('  ✓ Dependency graph valid\n');
    }
    return;
  }

  printSchedule(specDir, tasks, batches, allConflicts);
}

function printSchedule(specDir, tasks, batches, allConflicts) {
  console.log(`\n  loom tasks — Task Schedule for ${basename(specDir)}\n`);
  console.log(`  Tasks found: ${tasks.length}`);
  if (allConflicts.length > 0) {
    console.log(`\n  ⚠  File ownership conflicts (cannot run these in parallel):`);
    for (const c of allConflicts) {
      console.log(`     ${c.taskA} ↔ ${c.taskB}`);
      for (const o of c.overlaps) console.log(`       overlap: ${o}`);
    }
  }
  console.log('\n  Execution schedule:\n');
  for (let i = 0; i < batches.length; i++) {
    const b = batches[i];
    const icon = b.type === 'parallel' ? '⟹ ' : '→ ';
    const label = b.type === 'parallel' ? 'Parallel' : `Serial (${b.reason})`;
    console.log(`  Batch ${i + 1} [${label}]`);
    for (const id of b.tasks) {
      const t = tasks.find(t => t.id === id);
      const ownsStr = t.owns.length > 0 ? `  owns: ${t.owns.join(', ')}` : '';
      console.log(`    ${icon}${id}: ${t.description}${ownsStr ? '\n       ' + ownsStr : ''}`);
    }
    if (i < batches.length - 1) {
      console.log(`    ↓ wait for all above to complete`);
    }
    console.log('');
  }
  const noOwns = tasks.filter(t => t.owns.length === 0);
  if (noOwns.length > 0) {
    console.log(`  ℹ  ${noOwns.length} task(s) have no "owns" declaration (conflict detection skipped):`);
    console.log(`     ${noOwns.map(t => t.id).join(', ')}`);
    console.log(`     Add YAML frontmatter to task files to enable conflict detection.\n`);
  }
}
