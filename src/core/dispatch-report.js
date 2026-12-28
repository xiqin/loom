import { readdirSync } from 'node:fs';
import { policyArtifactPath, readPolicyArtifact } from './policy-artifacts.js';
import { escapeMarkdown } from './markdown.js';

// Read snapshots, never re-resolve historical targets using today's local policy.
export function readDispatchTasks(specDir) {
  let files;
  try {
    files = readdirSync(policyArtifactPath(specDir, 'task-states'));
  } catch (error) {
    if (error.code !== 'ENOENT') console.warn('[loom] Unable to read dispatch history:', error.message);
    return [];
  }
  const tasks = [];
  for (const file of files.filter(name => /^T\d+\.state\.json$/.test(name)).sort()) {
    try {
      const { bytes } = readPolicyArtifact(specDir, `task-states/${file}`);
      const task = JSON.parse(bytes.toString('utf8'));
      if (Array.isArray(task?.dispatch_history)) tasks.push(task);
    } catch (error) {
      console.warn(`[loom] Unable to read dispatch history for ${file}:`, error.message);
    }
  }
  return tasks;
}

function cell(value) {
  return escapeMarkdown(String(value ?? '未知').replace(/[\r\n]/g, ' '))
    .replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

function outcomeLabel(entry) {
  if (entry.outcome === 'host_fallback') return '宿主兜底';
  if (entry.outcome !== 'spawned' || !entry.agent_id) return '派发未核实';
  if ((entry.actual_model && entry.target_model && entry.actual_model !== entry.target_model) ||
      (entry.actual_effort && entry.target_effort && entry.actual_effort !== entry.target_effort)) {
    return '子代理与目标不符';
  }
  return '子代理已启动';
}

export function renderDispatchReport(tasks) {
  const rows = [];
  for (const task of tasks) {
    if (!Array.isArray(task.dispatch_history)) continue;
    for (const entry of task.dispatch_history) {
      if (!entry || typeof entry !== 'object') continue;
      const fields = [task.task_id, entry.role, entry.target_model, entry.target_effort,
        entry.actual_model, entry.actual_effort, outcomeLabel(entry), entry.reason || '—'];
      rows.push(`| ${fields.map(cell).join(' | ')} |`);
    }
  }
  if (!rows.length) return '';
  return [
    '', '### 模型派发记录', '',
    '| 任务 | 角色 | 目标模型 | 目标推理强度 | 实际模型 | 实际推理强度 | 执行方式 | 原因 |',
    '| --- | --- | --- | --- | --- | --- | --- | --- |',
    ...rows, '',
  ].join('\n');
}
