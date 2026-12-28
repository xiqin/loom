import {
  closeSync, existsSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync,
  readFileSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import { getUserAdapter, USER_TOOL_IDS } from '../core/installer.js';
import { validateModelPolicy } from '../core/model-policy.js';
import { loadWorkflow } from '../core/workflow-contract.js';
import { diagnoseAppHarness } from '../core/harness-diagnostics.js';
import { findPromotionCandidates } from '../core/memory-promotion.js';
import { getAdapterContract } from '../generated/tooling.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = join(__dirname, '..', '..');
const pkg = JSON.parse(readFileSync(join(PROJECT_ROOT, 'package.json'), 'utf-8'));

/**
 * subagent-context.md 是 init-project 时冻结渲染的，constitution 之后变更不会自动同步。
 * 优先核对嵌入散列，旧版回退到 mtime；缺少可读参照时不能确认上下文新鲜。
 */
export function checkSubagentContextStale(loomDir) {
  const ctxPath = join(loomDir, 'contexts', 'subagent-context.md');
  const context = readDoctorTextFile(ctxPath);
  if (context.status === 'missing') return { exists: false };
  if (context.status !== 'ok') return { ...context, stale: null };
  const constPath = join(loomDir, 'rules', 'constitution.md');
  const constitution = readDoctorTextFile(constPath);
  if (constitution.status !== 'ok') {
    return {
      exists: true, stale: null, status: 'unavailable', path: ctxPath,
      reason: `constitution_${constitution.status}`,
    };
  }
  try {
    const recorded = context.content.match(/constitution-sha256:\s*([a-f0-9]{64})/i)?.[1]?.toLowerCase();
    if (recorded) {
      const actual = createHash('sha256').update(constitution.content).digest('hex');
      return { exists: true, stale: recorded !== actual };
    }
    const stale = statSync(constPath).mtimeMs > statSync(ctxPath).mtimeMs;
    return { exists: true, stale };
  } catch {
    return { exists: null, stale: null, status: 'error', path: ctxPath };
  }
}

export default async function doctor(options = {}) {
  const report = await buildDoctorReport(options);
  if (options.fixPlan) {
    report.fixPlan = writeDoctorFixPlan(report, options);
    if (report.fixPlan.status === 'error') process.exitCode = 1;
  }

  if (options.json) {
    console.log(JSON.stringify(report, null, 2));
    return report;
  }

  printDoctorReport(report);
  return report;
}

function writeDoctorFixPlan(report, options = {}) {
  const plan = buildDoctorFixPlan(report);
  let outPath = options.fixPlanOut ?? '.loom/doctor/fix-plan.json';
  let descriptor;
  let ownedTemporary;
  let failure;
  let cleanupFailure;
  let published = false;
  try {
    if (typeof outPath !== 'string' || !outPath.trim() || outPath.includes('\0')) {
      throw Object.assign(new Error('Invalid output path'), { code: 'EINVAL' });
    }
    outPath = resolveOutputPath(report.project.root, outPath);
    const content = `${JSON.stringify(plan, null, 2)}\n`;
    if (lstatSync(outPath, { throwIfNoEntry: false })) {
      throw Object.assign(new Error('Output already exists'), { code: 'EEXIST' });
    }
    try {
      mkdirSync(dirname(outPath), { recursive: true });
    } catch (error) {
      throw Object.assign(error, {
        doctorPlanMessage: '无法创建输出目录，请检查父路径是否为目录及访问权限。',
      });
    }
    const temporary = join(dirname(outPath), `.loom-doctor-${randomUUID()}.tmp`);
    descriptor = openSync(temporary, 'wx', 0o600);
    ownedTemporary = temporary;
    writeFileSync(descriptor, content);
    closeSync(descriptor);
    descriptor = undefined;
    // Publish complete bytes without replacing a competing destination.
    linkSync(temporary, outPath);
    published = true;
  } catch (error) {
    failure = error;
  } finally {
    cleanupFailure = cleanupDoctorPlanWrite(descriptor, ownedTemporary);
  }
  if (failure || cleanupFailure) {
    const result = {
      path: outPath,
      status: 'error',
      published,
      error: doctorPlanWriteError(failure || cleanupFailure, published),
    };
    if (cleanupFailure) {
      result.cleanup = { path: ownedTemporary, error: doctorPlanWriteError(cleanupFailure, false) };
    }
    return result;
  }
  return { path: outPath, status: 'written', ...plan };
}

function cleanupDoctorPlanWrite(descriptor, temporary) {
  let failure;
  try {
    if (descriptor !== undefined) closeSync(descriptor);
  } catch (error) {
    failure = error;
  }
  try {
    if (temporary) unlinkSync(temporary);
  } catch (error) {
    failure ??= error;
  }
  return failure;
}

function doctorPlanWriteError(error, published) {
  const code = typeof error?.code === 'string' ? error.code : 'UNKNOWN';
  const messages = {
    EEXIST: '目标已存在，请选择新的输出文件；未覆盖原文件。',
    EISDIR: '输出路径是目录，请选择新的输出文件。',
    ENOTDIR: '输出路径的父级不是目录，请检查路径。',
    EACCES: '没有权限写入输出位置。',
    EPERM: '输出位置不允许此操作，请检查权限和文件系统支持。',
    ENOSPC: '输出位置空间不足。',
    EINVAL: '输出路径无效，请使用非空且不包含空字符的文件路径。',
    ENOTSUP: '输出文件系统不支持安全发布修复计划。',
    EXDEV: '输出文件系统不支持同目录安全发布。',
  };
  return {
    code,
    message: published
      ? '修复计划已完整保存，但临时资源清理失败，请人工检查。'
      : error?.doctorPlanMessage || messages[code] || '无法保存修复计划，请检查输出路径、权限和文件系统支持。',
  };
}

function buildDoctorFixPlan(report) {
  const actions = [
    ...buildToolFixActions(report.tools),
    ...buildProjectFixActions(report.project),
    ...buildHarnessFixActions(report.harness),
  ];

  return {
    schema: 'loom.doctor-fix-plan.v1',
    generatedAt: report.generatedAt,
    source: {
      schema: report.schema,
      generatedAt: report.generatedAt,
    },
    project: {
      root: report.project.root,
      exists: report.project.exists,
    },
    safety: {
      autoApply: false,
      mutatesFiles: false,
      requiresReview: true,
      note: 'This plan is advisory only. Loom does not apply fixes from doctor automatically.',
    },
    summary: {
      total: actions.length,
      byRisk: countBy(actions, 'risk'),
      byStatus: countBy(actions, 'status'),
      byCategory: countBy(actions, 'category'),
    },
    actions,
  };
}

function buildToolFixActions(tools) {
  const actions = [];
  for (const tool of tools) {
    if (!tool.supported) continue;
    if (!tool.installed) {
      actions.push({
        id: `install-${tool.id}`,
        title: `Install loom integration for ${tool.id}`,
        category: 'tool-installation',
        status: 'suggested',
        risk: 'medium',
        command: `loom install --tool ${tool.id}`,
        reason: 'No loom-managed skills or commands were detected for this tool.',
      });
    }
    if (tool.contract && !tool.contract.capabilitiesMatch) {
      actions.push({
        id: `review-${tool.id}-contract`,
        title: `Review adapter contract drift for ${tool.id}`,
        category: 'adapter-contract',
        status: 'manual-review',
        risk: 'medium',
        command: `loom doctor --tool ${tool.id} --json`,
        reason: tool.contract.mismatches.join('; '),
      });
    }
  }
  return actions;
}

function buildProjectFixActions(project) {
  if (!project.exists) return [];
  const actions = [];
  const health = project.health || {};
  if (health.constitution?.status === 'missing') {
    actions.push({
      id: 'create-constitution',
      title: 'Create project constitution',
      category: 'project-health',
      status: 'suggested',
      risk: 'medium',
      command: 'loom init-project',
      target: health.constitution.path,
      reason: 'Project constitution is missing.',
    });
  } else if (health.constitution?.status === 'warning') {
    actions.push({
      id: 'render-constitution',
      title: 'Resolve unrendered constitution placeholders',
      category: 'project-health',
      status: 'manual-review',
      risk: 'low',
      target: health.constitution.path,
      reason: `Unrendered placeholders: ${health.constitution.placeholders.join(', ')}`,
    });
  }
  if (health.workflow?.status === 'missing') {
    actions.push({
      id: 'create-workflow',
      title: 'Create loom workflow file',
      category: 'project-health',
      status: 'suggested',
      risk: 'medium',
      command: 'loom init-project',
      target: health.workflow.path,
      reason: 'Project workflow.yaml is missing.',
    });
  }
  if (health.memory?.status === 'missing') {
    actions.push({
      id: 'create-memory',
      title: 'Create loom memory file',
      category: 'project-health',
      status: 'suggested',
      risk: 'medium',
      command: 'loom init-project',
      target: health.memory.path,
      reason: 'Project MEMORY.md is missing.',
    });
  }
  actions.push(...buildProjectFileReviewActions(health));
  if (health.subagentContext?.status === 'warning') {
    actions.push({
      id: 'refresh-subagent-context',
      title: 'Refresh stale subagent context',
      category: 'project-health',
      status: 'suggested',
      risk: 'low',
      command: 'loom init-project --force',
      reason: 'subagent-context.md is stale relative to constitution.md.',
    });
  }
  if (health.modelPolicy?.status === 'error') {
    actions.push({
      id: 'fix-model-policy',
      title: 'Fix invalid model_policy in workflow.yaml',
      category: 'project-health',
      status: 'manual-review',
      risk: 'low',
      target: health.modelPolicy.path,
      reason: health.modelPolicy.errors.join('; '),
    });
  }
  if (health.index?.status === 'skipped') {
    actions.push({
      id: 'configure-codegraph',
      title: 'Configure codegraph index when needed',
      category: 'index',
      status: 'optional',
      risk: 'low',
      command: 'codegraph init',
      reason: 'No .codegraph/ directory was found; indexing is optional and user-controlled.',
    });
  }
  for (const name of ['product', 'design', 'security']) {
    if (health.principles?.[name]?.status === 'missing') {
      actions.push({
        id: `create-rule-${name}`,
        title: `Create .loom/rules/${name}.md principle document`,
        category: 'project-health',
        status: 'suggested',
        risk: 'low',
        command: 'loom init-project',
        target: health.principles[name].path,
        reason: `Project principle document .loom/rules/${name}.md is missing.`,
      });
    }
  }
  if (health.externalSources?.status === 'warning') {
    actions.push({
      id: 'review-external-sources',
      title: 'Repair missing or tampered external context sources in specs/',
      category: 'external-sources',
      status: 'manual-review',
      risk: 'medium',
      reason: health.externalSources.broken.join('; '),
    });
  }
  return actions;
}

function buildHarnessFixActions(harness) {
  if (!harness || harness.readiness === 'ready') return [];
  return (harness.recommendations || []).map((rec, idx) => ({
    id: `harness-rec-${idx + 1}`,
    title: 'Improve local runtime App Harness readiness',
    category: 'app-harness',
    status: 'suggested',
    risk: 'low',
    command: 'loom doctor --harness',
    reason: rec,
  }));
}

function buildProjectFileReviewActions(health) {
  const actions = [];
  for (const [id, file] of [
    ['constitution', health.constitution], ['subagent-context', health.subagentContext],
    ['workflow', health.workflow], ['memory', health.memory],
  ]) {
    if (['invalid', 'error', 'unavailable'].includes(file?.status)) {
      actions.push({
        id: `review-${id}-file`,
        title: `检查 ${id} 文件路径`,
        category: 'project-health',
        status: 'manual-review',
        risk: 'low',
        target: file.path,
        reason: file.status === 'unavailable'
          ? '缺少可用宪章，无法判断上下文是否过期；请人工检查，不自动重新生成。'
          : file.status === 'invalid'
            ? '路径不是普通文件；请人工检查，不自动覆盖。'
            : '无法读取或检查文件；请检查路径和访问权限。',
      });
    }
  }
  return actions;
}

function resolveOutputPath(cwd, path) {
  return isAbsolute(path) ? path : resolve(cwd, path);
}

function countBy(items, key) {
  return items.reduce((acc, item) => {
    const value = item[key] || 'unknown';
    acc[value] = (acc[value] || 0) + 1;
    return acc;
  }, {});
}

async function buildDoctorReport(options) {
  const tools = options.tool ? [options.tool] : USER_TOOL_IDS;
  const cwd = options.cwd ? resolve(options.cwd) : process.cwd();
  const diagnosedTools = [];

  for (const tool of tools) {
    if (!USER_TOOL_IDS.includes(tool)) {
      diagnosedTools.push({
        id: tool,
        supported: false,
        installed: false,
        message: `Unknown tool: "${tool}". Supported: ${USER_TOOL_IDS.join(', ')}`,
      });
      continue;
    }

    const adapter = await getUserAdapter(tool);
    diagnosedTools.push(diagnoseToolInstallation(tool, adapter));
  }

  return {
    schema: 'loom.doctor.v1',
    generatedAt: new Date().toISOString(),
    version: pkg.version,
    tools: diagnosedTools,
    project: diagnoseProject(cwd),
    ...(options.harness ? { harness: diagnoseAppHarness(cwd, { configPath: options.harnessConfig || null }) } : {}),
  };
}

function printDoctorReport(report) {
  console.log(`\n  loom doctor — Diagnosis Report\n`);
  printToolDiagnosticsList(report.tools);

  const project = report.project;
  if (!project.exists) {
    console.log('  Project: .loom/ not found in current directory (not a loom project).\n');
    printHarnessDiagnostics(report.harness);
    printFixPlanSummary(report.fixPlan);
    return;
  }

  printProjectHealth(project);
  printCompliance(project.compliance);
  printHarnessDiagnostics(report.harness);
  printFixPlanSummary(report.fixPlan);
  console.log('');
}

function printToolDiagnosticsList(tools) {
  let foundAny = false;
  for (const tool of tools) {
    if (!tool.supported) {
      console.log(`  ${tool.message}`);
      continue;
    }
    if (!tool.installed) continue;
    foundAny = true;
    printSingleToolDiagnostics(tool);
  }
  if (!foundAny) {
    console.log('  No loom installation detected. Run "loom install --tool <target>" to install.');
  }
}

function printSingleToolDiagnostics(tool) {
  console.log(`  [${tool.id}]`);
  console.log(`    user dir:  ${tool.userDir}`);
  if (tool.id === 'cursor') {
    if (tool.rules?.exists) {
      console.log(`    rules:     ${tool.rules.path}`);
      console.log(`    skills:    ${tool.skills.count} skill(s) as .mdc`);
      if (tool.commands.count > 0) console.log(`    commands:  ${tool.commands.count} command(s) as .mdc`);
      console.log(`    session-init: ${tool.rules.hasSessionInit ? '✓ installed' : '✗ missing (run loom update --tool cursor)'}`);
    }
  } else {
    if (tool.skills.path && tool.skills.exists) {
      console.log(`    skills:    ${tool.skills.path} (${tool.skills.count} skill(s))`);
    }
    if (tool.commands.path) {
      console.log(tool.commands.exists ? `    commands:  ${tool.commands.path} (${tool.commands.count} command(s))` : `    commands:  (none)`);
    }
  }
  if (tool.plugin.registered) console.log(`    plugin:    registered`);
  const capStr = Object.entries(tool.capabilities || {}).filter(([, v]) => v).map(([k]) => k).join(', ');
  if (capStr) console.log(`    capabilities: ${capStr}`);
  printContractDiagnostics(tool.contract);
  console.log('');
}

function printProjectHealth(project) {
  console.log('  [project health]');
  console.log(`    root:  ${project.root}`);
  const constitution = project.health.constitution;
  console.log(
    constitution.status === 'warning'
      ? `    constitution: ⚠  ${constitution.placeholders.length} unrendered placeholder(s): ${constitution.placeholders.join(', ')}`
      : `    constitution: ${formatFileStatus(constitution)}`
  );
  console.log(`    workflow.yaml: ${formatFileStatus(project.health.workflow)}`);
  console.log(`    MEMORY.md:     ${formatFileStatus(project.health.memory)}`);
  console.log(
    project.health.index.status === 'ok'
      ? `    index:         ✓ codegraph backend (.codegraph/) — sync: loom index`
      : `    index:         – codegraph not configured; index update skipped`
  );
  console.log(`    subagent-context: ${formatSubagentContextStatus(project.health.subagentContext)}`);
  printModelPolicyHealth(project.health.modelPolicy);
  if (project.health.principles) {
    const p = project.health.principles;
    const summary = ['product', 'design', 'security']
      .map(name => `${name}.md:${p[name]?.status === 'ok' ? '✓' : '–'}`)
      .join('  ');
    console.log(`    principles:    ${summary}`);
  }
  if (project.health.externalSources?.status === 'ok') {
    console.log(`    ext_sources:   ✓ ${project.health.externalSources.totalSources} source(s) visible across ${project.health.externalSources.checkedSpecs} spec(s)`);
  } else if (project.health.externalSources?.status === 'warning') {
    console.log(`    ext_sources:   ⚠ ${project.health.externalSources.broken.length} missing/corrupt external source(s)`);
  }
}

function printModelPolicyHealth(modelPolicy) {
  if (modelPolicy?.status === 'ok') {
    const warnSuffix = modelPolicy.warnings.length ? ` (⚠ ${modelPolicy.warnings.length} warning(s))` : '';
    console.log(`    model_policy:  ✓ configured (unmapped=${modelPolicy.unmapped}, ${modelPolicy.mappedModels} rule(s))${warnSuffix}`);
  } else if (modelPolicy?.status === 'error') {
    console.log(`    model_policy:  ✗ invalid (${modelPolicy.errors.join('; ')})`);
  } else {
    console.log(`    model_policy:  – not configured (optional)`);
  }
}

function printHarnessDiagnostics(harness) {
  if (!harness) return;
  console.log('  [app harness readiness]');
  console.log(`    readiness: ${harness.readiness} (${harness.score})`);
  for (const [key, detail] of Object.entries(harness.checks || {})) {
    const icon = detail.status === 'ready' ? '✓' : detail.status === 'partial' ? '⚠' : detail.status === 'invalid' ? '✗' : '–';
    console.log(`    ${key.padEnd(20)} ${icon} ${detail.status}`);
  }
  if (harness.recommendations?.length) {
    console.log('    recommendations:');
    for (const rec of harness.recommendations) {
      console.log(`      · ${rec}`);
    }
  }
  console.log('');
}

function printFixPlanSummary(fixPlan) {
  if (!fixPlan) return;
  if (fixPlan.status === 'error') {
    console.error(`  修复计划保存失败：${fixPlan.error.message} (${fixPlan.error.code}, ${JSON.stringify(fixPlan.path)})`);
    if (fixPlan.cleanup) console.error(`  请检查临时资源：${JSON.stringify(fixPlan.cleanup.path)}`);
    return;
  }
  console.log(`  fix plan: ${fixPlan.path} (${fixPlan.summary.total} action(s), not applied)`);
}

function diagnoseToolInstallation(tool, adapter) {
  const userDir = adapter.getUserDir();
  const result = {
    id: tool,
    supported: true,
    userDir,
    installed: false,
    skills: { path: null, exists: false, count: 0 },
    commands: { path: null, exists: false, count: 0 },
    rules: null,
    plugin: { registered: adapter.supportsPlugin?.() || false },
    capabilities: adapter.capabilities || {},
    contract: getAdapterContractDiagnostics(tool, adapter),
  };

  if (tool === 'cursor') {
    const rulesDir = adapter.getRulesDir();
    const mdcFiles = rulesDir && existsSync(rulesDir)
      ? readdirSync(rulesDir).filter(f => f.startsWith('loom-') && f.endsWith('.mdc'))
      : [];
    result.rules = {
      path: rulesDir,
      exists: Boolean(rulesDir && existsSync(rulesDir)),
      hasSessionInit: mdcFiles.includes('loom-session-init.mdc'),
    };
    result.skills = { path: rulesDir, exists: result.rules.exists, count: mdcFiles.filter(f => !f.startsWith('loom-cmd-')).length };
    result.commands = { path: rulesDir, exists: result.rules.exists, count: mdcFiles.filter(f => f.startsWith('loom-cmd-')).length };
    result.installed = result.skills.count > 0 || result.commands.count > 0;
    return result;
  }

  const skillsDir = adapter.getSkillsDir();
  const cmdDir = adapter.getCommandsDir();
  result.skills = {
    path: skillsDir,
    exists: Boolean(skillsDir && existsSync(skillsDir)),
    count: skillsDir && existsSync(skillsDir) ? countSkillDirs(skillsDir) : 0,
  };
  result.commands = {
    path: cmdDir,
    exists: Boolean(cmdDir && existsSync(cmdDir)),
    count: cmdDir && existsSync(cmdDir) ? readdirSync(cmdDir).filter(f => f.endsWith('.md')).length : 0,
  };
  result.installed = result.skills.count > 0 || result.commands.count > 0;
  return result;
}

function diagnoseProject(cwd) {
  const loomDir = join(cwd, '.loom');
  if (!existsSync(loomDir)) {
    return { root: cwd, loomDir, exists: false, health: {}, compliance: [] };
  }

  return {
    root: cwd,
    loomDir,
    exists: true,
    health: {
      constitution: diagnoseConstitution(loomDir),
      workflow: diagnoseFile(join(loomDir, 'workflow.yaml')),
      memory: diagnoseFile(join(loomDir, 'memory', 'MEMORY.md')),
      index: existsSync(join(cwd, '.codegraph'))
        ? { status: 'ok', backend: 'codegraph' }
        : { status: 'skipped', backend: null },
      subagentContext: diagnoseSubagentContext(loomDir),
      modelPolicy: diagnoseModelPolicy(loomDir),
      principles: {
        product: diagnoseFile(join(loomDir, 'rules', 'product.md')),
        design: diagnoseFile(join(loomDir, 'rules', 'design.md')),
        security: diagnoseFile(join(loomDir, 'rules', 'security.md')),
      },
      externalSources: diagnoseExternalSources(cwd),
      memoryPromotion: diagnoseMemoryPromotion(cwd),
    },
    compliance: new ComplianceTracker(cwd).aggregate(),
  };
}

function inspectSpecExternalSources(specPath, label, broken) {
  let count = 0;
  const reqPath = join(specPath, 'requirements.json');
  if (existsSync(reqPath)) {
    try {
      const ledger = JSON.parse(readFileSync(reqPath, 'utf-8'));
      for (const src of ledger.sources || []) {
        count += 1;
        const abs = join(specPath, src.artifact || '');
        if (!src.artifact || !existsSync(abs)) {
          broken.push(`${label}: missing source artifact ${src.artifact || src.id}`);
          continue;
        }
        const digest = createHash('sha256').update(readFileSync(abs)).digest('hex');
        if (src.sha256 && digest !== src.sha256) {
          broken.push(`${label}: SHA-256 mismatch for ${src.artifact}`);
        }
      }
    } catch (err) {
      broken.push(`${label}: unreadable requirements.json (${err.message})`);
    }
  }
  const fsPath = join(specPath, 'sources', 'failure-signals.json');
  if (existsSync(fsPath)) {
    try {
      const manifest = JSON.parse(readFileSync(fsPath, 'utf-8'));
      for (const sig of manifest.signals || []) {
        if (!sig.probe_file || !existsSync(join(specPath, sig.probe_file))) {
          broken.push(`${label}: missing failure-signal probe ${sig.probe_file || sig.id}`);
        }
      }
    } catch (err) {
      broken.push(`${label}: unreadable failure-signals.json (${err.message})`);
    }
  }
  return count;
}

function diagnoseExternalSources(cwd) {
  const broken = [];
  let checkedSpecs = 0;
  let totalSources = 0;
  for (const dirName of ['specs', 'qa']) {
    const base = join(cwd, dirName);
    if (!existsSync(base)) continue;
    let entries;
    try {
      entries = readdirSync(base, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      checkedSpecs += 1;
      totalSources += inspectSpecExternalSources(join(base, entry.name), `${dirName}/${entry.name}`, broken);
    }
  }
  return {
    status: broken.length > 0 ? 'warning' : totalSources > 0 ? 'ok' : 'not_configured',
    checkedSpecs,
    totalSources,
    broken,
  };
}

function diagnoseMemoryPromotion(cwd) {
  try {
    const candidates = findPromotionCandidates(cwd, { minOccurrences: 2 });
    return {
      status: candidates.length > 0 ? 'warning' : 'ok',
      candidateCount: candidates.length,
      candidates,
    };
  } catch {
    return { status: 'ok', candidateCount: 0, candidates: [] };
  }
}

export function diagnoseModelPolicy(loomDir) {
  const path = join(loomDir, 'workflow.yaml');
  const file = readDoctorTextFile(path);
  if (file.status !== 'ok') {
    return { status: 'not_configured', path, errors: [], warnings: [], mappedModels: 0, unmapped: null };
  }
  try {
    // Use the same loader as the runtime so the doctor sees the ignored,
    // user-specific .loom/model-policy.local.yaml overlay as well.
    const workflow = loadWorkflow(dirname(loomDir), { requirePipelines: false });
    if (!workflow?.model_policy) {
      return { status: 'not_configured', path, errors: [], warnings: [], mappedModels: 0, unmapped: null };
    }
    const checked = validateModelPolicy(workflow.model_policy);
    if (!checked.ok) {
      return {
        status: 'error',
        path,
        errors: checked.errors,
        warnings: checked.warnings,
        mappedModels: 0,
        unmapped: null,
      };
    }
    return {
      status: 'ok',
      path,
      errors: [],
      warnings: checked.warnings,
      mappedModels: checked.normalized.models.length,
      unmapped: checked.normalized.unmapped,
    };
  } catch (error) {
    return {
      status: 'error',
      path,
      errors: [error.message],
      warnings: [],
      mappedModels: 0,
      unmapped: null,
    };
  }
}

function diagnoseConstitution(loomDir) {
  const path = join(loomDir, 'rules', 'constitution.md');
  const { content, ...file } = readDoctorTextFile(path);
  if (file.status !== 'ok') return { ...file, placeholders: [] };
  const placeholders = [...new Set(content.match(/\{\{[A-Z_]+\}\}/g) || [])];
  return {
    ...file,
    status: placeholders.length > 0 ? 'warning' : 'ok',
    placeholders,
  };
}

function readDoctorTextFile(path) {
  const file = diagnoseFile(path);
  if (file.status !== 'ok') return file;
  try {
    return { ...file, content: readFileSync(path, 'utf-8') };
  } catch {
    return { status: 'error', path, exists: null };
  }
}

function diagnoseFile(path) {
  try {
    const file = statSync(path);
    return { status: file.isFile() ? 'ok' : 'invalid', path, exists: true };
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
      return { status: 'missing', path, exists: false };
    }
    return { status: 'error', path, exists: null };
  }
}

function formatFileStatus(file) {
  if (file.status === 'ok') return '✓';
  if (file.status === 'invalid') return '✗ 路径不是普通文件';
  if (file.status === 'error') return '✗ 无法读取或检查文件';
  return '✗ missing';
}

function formatSubagentContextStatus(state) {
  if (state.status === 'missing') return '– not generated';
  if (state.status === 'warning') return '⚠  stale (constitution.md changed); regenerate via /loom-init-project';
  if (state.status === 'unavailable') return '⚠ 无法判断是否过期：宪章缺失或不可用';
  return formatFileStatus(state);
}

function diagnoseSubagentContext(loomDir) {
  const state = checkSubagentContextStale(loomDir);
  return {
    ...state,
    status: state.status ?? (!state.exists ? 'missing' : state.stale ? 'warning' : 'ok'),
  };
}

function countSkillDirs(dir) {
  let count = 0;
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory() && existsSync(join(dir, entry.name, 'SKILL.md'))) count++;
    }
  } catch {
    return count;
  }
  return count;
}

export function getAdapterContractDiagnostics(tool, adapter, options = {}) {
  const contract = getAdapterContract(tool);
  if (!contract) return null;

  const runtime = adapter.capabilities || {};
  const mismatches = [];
  for (const [capability, expected] of Object.entries(contract.capabilities || {})) {
    if (runtime[capability] !== expected) {
      mismatches.push(`${capability}: expected ${expected}, got ${runtime[capability]}`);
    }
  }

  return {
    contract,
    capabilitiesMatch: mismatches.length === 0,
    mismatches,
    version: diagnoseVersionProbe(contract.versionProbe, options.runVersionProbe),
  };
}

export function diagnoseVersionProbe(probe, runVersionProbe = executeVersionProbe) {
  if (!probe?.command) return null;

  try {
    const output = runVersionProbe(probe);
    const version = extractVersion(output, probe.versionPattern);
    const minimum = probe.minimumVersion || probe.minVersion;
    const meetsMinimum = minimum && version ? compareVersions(version, minimum) >= 0 : null;
    return {
      command: probe.command,
      args: probe.args || [],
      available: true,
      status: meetsMinimum === false ? 'outdated' : 'ok',
      version,
      minimumVersion: minimum || null,
      message: meetsMinimum === false
        ? `version ${version} is below recommended ${minimum}`
        : `version ${version || 'detected'}`,
    };
  } catch (err) {
    return {
      command: probe.command,
      args: probe.args || [],
      available: false,
      status: 'unavailable',
      version: null,
      minimumVersion: probe.minimumVersion || probe.minVersion || null,
      message: probe.installHint || err.message,
    };
  }
}

function executeVersionProbe(probe) {
  const result = spawnSync(probe.command, probe.args || [], {
    encoding: 'utf-8',
    timeout: probe.timeoutMs || 3000,
    windowsHide: true,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error((result.stderr || result.stdout || `${probe.command} exited with ${result.status}`).trim());
  }
  return `${result.stdout || ''}\n${result.stderr || ''}`.trim();
}

function extractVersion(output, pattern) {
  const text = String(output || '').trim();
  if (!text) return null;
  if (pattern) {
    const match = text.match(new RegExp(pattern));
    if (match) return match[1] || match[0];
  }
  const fallback = text.match(/\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?/);
  return fallback ? fallback[0] : text.split(/\r?\n/)[0];
}

function compareVersions(a, b) {
  const left = String(a || '').match(/\d+/g)?.slice(0, 3).map(Number) || [];
  const right = String(b || '').match(/\d+/g)?.slice(0, 3).map(Number) || [];
  for (let i = 0; i < 3; i++) {
    const l = left[i] || 0;
    const r = right[i] || 0;
    if (l > r) return 1;
    if (l < r) return -1;
  }
  return 0;
}

function printContractDiagnostics(diagnostics) {
  if (!diagnostics) return;

  const { contract, capabilitiesMatch, mismatches } = diagnostics;
  console.log(`    contract: ${capabilitiesMatch ? '✓ capabilities match' : `⚠ ${mismatches.length} capability mismatch(es)`}`);
  if (mismatches.length > 0) {
    for (const mismatch of mismatches.slice(0, 3)) {
      console.log(`      · ${mismatch}`);
    }
  }

  printContractItems('config surfaces', contract.configSurfaces);
  printContractItems('managed artifacts', contract.managedArtifacts);
  printContractItems('mcp servers', contract.mcpServers?.map(formatMcpServer), '; ');
  printContractItems('directory layout', contract.directoryLayout?.map(formatDirectoryLayout), '; ');
  printContractItems('hook handlers', contract.hookHandlers?.map(formatHookHandler), '; ');
  const permissions = formatPermissions(contract.permissions);
  if (permissions) {
    console.log(`    permissions: ${permissions}`);
  }
  if (contract.sideEffects?.install?.length > 0) {
    console.log(`    install side effects: ${contract.sideEffects.install.join('; ')}`);
  }
  if (contract.sideEffects?.uninstall?.length > 0) {
    console.log(`    uninstall side effects: ${contract.sideEffects.uninstall.join('; ')}`);
  }
  if (diagnostics.version) {
    const { version } = diagnostics;
    const command = [version.command, ...(version.args || [])].join(' ');
    if (version.status === 'ok') {
      console.log(`    version probe: ✓ ${command} → ${version.version || 'detected'}`);
    } else if (version.status === 'outdated') {
      console.log(`    version probe: ⚠ ${command} → ${version.message}`);
    } else {
      console.log(`    version probe: ⚠ ${command} unavailable — ${version.message}`);
    }
  }
}

function printContractItems(label, items, separator = ', ') {
  if (items?.length > 0) console.log(`    ${label}: ${items.join(separator)}`);
}

function formatMcpServer(server) {
  const requirement = server.required ? 'required' : 'optional';
  return `${server.id} ${server.type} ${requirement} @ ${server.configPath}#${server.configKey}`;
}

function formatDirectoryLayout(entry) {
  return `${entry.kind} ${entry.scope} ${entry.path}/${entry.pattern} ${entry.lifecycle}`;
}

function formatHookHandler(handler) {
  const blocking = handler.blocking ? 'blocking' : 'optional';
  return `${handler.event}:${handler.id} ${handler.handlerType} ${blocking} ${handler.fallback}`;
}

function formatPermissions(permissions) {
  if (!permissions) return '';

  const fileSystem = (permissions.fileSystem || [])
    .map(entry => `fs ${entry.access} ${entry.scope} ${entry.path}`);
  const commands = (permissions.commands || [])
    .map(entry => `cmd ${entry.access} ${entry.phase} ${entry.command}`);
  return [...fileSystem, ...commands].join('; ');
}

// ── 方向5: Skill 遵守率报告 ────────────────────────────────────────────────
// 在 doctor 末尾追加 compliance 统计（如有数据）

import { ComplianceTracker } from '../core/compliance-tracker.js';

export async function doctorCompliance(cwd) {
  const tracker = new ComplianceTracker(cwd);
  const stats = tracker.aggregate();
  printCompliance(stats);
}

function printCompliance(stats) {
  if (stats.length === 0) return;

  console.log('  [skill compliance]');
  console.log('');
  console.log('    Skill                                    Total  Pass  Rate');
  console.log('    ─────────────────────────────────────    ─────  ────  ────');

  for (const s of stats) {
    const name = s.skill.padEnd(40);
    const total = String(s.total).padStart(5);
    const passed = String(s.passed).padStart(4);
    const rate = s.rate.padStart(4);
    const warn = parseFloat(s.rate) < 80 ? '  ⚠ high-risk' : '';
    console.log(`    ${name}  ${total}  ${passed}  ${rate}${warn}`);
  }

  const highrisk = stats.filter(s => parseFloat(s.rate) < 80);
  if (highrisk.length > 0) {
    console.log('');
    console.log('    Top violations on high-risk skills:');
    for (const s of highrisk) {
      if (s.topViolations.length === 0) continue;
      console.log(`      ${s.skill}:`);
      for (const v of s.topViolations.slice(0, 3)) {
        console.log(`        · ${v}`);
      }
    }
  }
  console.log('');
}
