/**
 * cognitive-review.js — 反“认知投降”交付驾驶舱（变更结构图 + 隐含假设账单 + 理解度自检卡 + 主观品味 A/B 原型）
 *
 * 帮助人类审查者在 3-5 分钟内建立真实理解，避免因面对十几份 PASS 账本而盲目批准。
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, extname, join, relative, resolve, sep } from 'node:path';

const JS_IMPORT_RE = /(?:import\s+(?:[\s\S]*?\s+from\s+)?|require\s*\(\s*)['"](\.[^'"]+)['"]/g;
const PY_IMPORT_RE = /^(?:\s*from\s+([A-Za-z0-9_.]+)\s+import\b|\s*import\s+([A-Za-z0-9_.]+))/gm;
const GO_IMPORT_RE = /"([^"\r\n]+)"/g;
const RUST_MOD_RE = /\b(?:use\s+crate::([A-Za-z0-9_]+)|mod\s+([A-Za-z0-9_]+)\s*;)/g;
const JAVA_IMPORT_RE = /^\s*import\s+([A-Za-z0-9_.]+)\s*;/gm;

const JS_EXTS = new Set(['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx']);
const CODE_EXTS = new Set([...JS_EXTS, '.py', '.go', '.rs', '.java']);
const IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  '.worktree',
  '.loom',
  'vendor',
  'target',
  '__pycache__',
]);

function safeGit(root, args) {
  try {
    return execFileSync('git', args, {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      maxBuffer: 32 * 1024 * 1024,
    }).trim();
  } catch {
    return '';
  }
}

function listChangedFiles(root, baseRef, headRef) {
  const args =
    headRef === 'WORKTREE'
      ? ['diff', '--name-only', baseRef]
      : ['diff', '--name-only', `${baseRef}..${headRef}`];
  const raw = safeGit(root, args);
  return raw
    ? [
        ...new Set(
          raw
            .split(/\r?\n/)
            .map((s) => s.trim().replaceAll('\\', '/'))
            .filter(Boolean)
        ),
      ].sort()
    : [];
}

function collectAssumptions(specAbs) {
  const assumptions = [];
  const reqPath = join(specAbs, 'requirements.json');
  if (existsSync(reqPath)) {
    try {
      const ledger = JSON.parse(readFileSync(reqPath, 'utf8'));
      const reqs = Array.isArray(ledger.requirements)
        ? ledger.requirements
        : Object.values(ledger.requirements || {});
      for (const req of reqs) {
        for (const asm of req?.intent?.assumptions || []) {
          assumptions.push({
            source: `需求账本 (${req.id || 'REQ'})`,
            id: asm.id || null,
            critical: Boolean(asm.critical),
            status: asm.status || 'proposed',
            type_label: asm.critical ? '核心外部假设' : '默认业务假设',
            text: asm.description,
          });
        }
      }
    } catch {
      /* Ignore malformed optional file. */
    }
  }
  const handoffsDir = join(specAbs, 'handoffs');
  if (existsSync(handoffsDir)) {
    for (const file of readdirSync(handoffsDir)
      .filter((f) => f.endsWith('.json'))
      .sort()) {
      try {
        const h = JSON.parse(readFileSync(join(handoffsDir, file), 'utf8'));
        for (const item of h.assumptions || []) {
          assumptions.push({
            source: `阶段交接 (${file})`,
            id: null,
            critical: false,
            status: 'recorded',
            type_label: '实现默认取舍',
            text: String(item),
          });
        }
        for (const p of h.elastic_expanded || []) {
          assumptions.push({
            source: `阶段交接 (${file})`,
            id: null,
            critical: true,
            status: 'elastic_owns',
            type_label: '计划外顺手微调',
            text: `在原计划文件外顺手微调了 ${p}（未触碰安全红线，已纳入审计）`,
          });
        }
      } catch {
        /* Ignore malformed handoff. */
      }
    }
  }
  return assumptions;
}

function collectUnverified(specAbs) {
  const items = [];
  const evidenceDir = join(specAbs, 'evidence');
  if (existsSync(evidenceDir)) {
    for (const entry of readdirSync(evidenceDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || !entry.name.startsWith('live-')) continue;
      const reportPath = join(evidenceDir, entry.name, 'live-verify-report.json');
      if (!existsSync(reportPath)) continue;
      try {
        const data = JSON.parse(readFileSync(reportPath, 'utf8'));
        for (const u of data.unverified || []) items.push(String(u));
      } catch {
        /* Ignore malformed report. */
      }
    }
  }
  const verifyMd = join(specAbs, 'verify-report.md');
  if (existsSync(verifyMd)) {
    const text = readFileSync(verifyMd, 'utf8');
    for (const match of text.matchAll(/^-\s*(?:未测盲区|尚未测试|Unverified)\s*[:：]\s*(.+)$/gim)) {
      const val = match[1].trim();
      if (val && !['(none declared)', '（无）', '(无)', '无'].includes(val)) items.push(val);
    }
  }
  return [...new Set(items)];
}

function resolveCandidate(root, basePath, suffixes) {
  for (const suffix of suffixes) {
    const candidate = `${basePath}${suffix}`;
    if (existsSync(candidate)) {
      const rel = relative(root, candidate).split(sep).join('/');
      if (!rel.startsWith('..')) return rel;
    }
  }
  return null;
}

function scanJsImports(root, abs, content) {
  const edges = [];
  const fileDir = dirname(abs);
  for (const match of content.matchAll(JS_IMPORT_RE)) {
    const base = resolve(fileDir, match[1]);
    const hit = resolveCandidate(root, base, [
      '',
      '.js',
      '.mjs',
      '.cjs',
      '.ts',
      '.tsx',
      '/index.js',
      '/index.ts',
    ]);
    if (hit) edges.push(hit);
  }
  return edges;
}

function scanPythonImports(root, abs, content) {
  const edges = [];
  const fileDir = dirname(abs);
  for (const match of content.matchAll(PY_IMPORT_RE)) {
    const mod = match[1] || match[2];
    if (!mod) continue;
    const isRel = mod.startsWith('.');
    const clean = mod.replace(/^\.+/, '').replaceAll('.', '/');
    const base = isRel ? resolve(fileDir, clean) : resolve(root, clean);
    const hit = resolveCandidate(root, base, ['.py', '/__init__.py']);
    if (hit) edges.push(hit);
  }
  return edges;
}

function scanGoImports(root, content) {
  const edges = [];
  for (const match of content.matchAll(GO_IMPORT_RE)) {
    const segs = match[1].split('/').filter(Boolean);
    for (let i = 0; i < segs.length; i++) {
      const relDir = segs.slice(i).join('/');
      if (existsSync(join(root, relDir))) {
        edges.push(relDir);
        break;
      }
    }
  }
  return edges;
}

function scanRustImports(root, abs, content) {
  const edges = [];
  const fileDir = dirname(abs);
  for (const match of content.matchAll(RUST_MOD_RE)) {
    const name = match[1] || match[2];
    if (!name) continue;
    const hit =
      resolveCandidate(root, resolve(fileDir, name), ['.rs', '/mod.rs']) ||
      resolveCandidate(root, resolve(root, 'src', name), ['.rs', '/mod.rs']);
    if (hit) edges.push(hit);
  }
  return edges;
}

function scanJavaImports(root, content) {
  const edges = [];
  for (const match of content.matchAll(JAVA_IMPORT_RE)) {
    const relPath = `${match[1].replaceAll('.', '/')}.java`;
    for (const prefix of ['', 'src/main/java/', 'src/']) {
      if (existsSync(join(root, prefix, relPath))) {
        edges.push(`${prefix}${relPath}`);
        break;
      }
    }
  }
  return edges;
}

function scanLocalImports(root, relFile) {
  const abs = join(root, relFile);
  const ext = extname(abs).toLowerCase();
  if (!existsSync(abs) || !CODE_EXTS.has(ext)) return [];
  const content = readFileSync(abs, 'utf8');
  let raw = [];
  if (JS_EXTS.has(ext)) raw = scanJsImports(root, abs, content);
  else if (ext === '.py') raw = scanPythonImports(root, abs, content);
  else if (ext === '.go') raw = scanGoImports(root, content);
  else if (ext === '.rs') raw = scanRustImports(root, abs, content);
  else if (ext === '.java') raw = scanJavaImports(root, content);
  return [...new Set(raw.filter((p) => p !== relFile))];
}

function collectRepoSourceFiles(root, maxFiles = 400) {
  const found = [];
  const walk = (dir) => {
    if (found.length >= maxFiles) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (found.length >= maxFiles) return;
      if (entry.isDirectory()) {
        if (!IGNORED_DIRS.has(entry.name)) walk(join(dir, entry.name));
      } else if (entry.isFile() && CODE_EXTS.has(extname(entry.name).toLowerCase())) {
        found.push(relative(root, join(dir, entry.name)).split(sep).join('/'));
      }
    }
  };
  walk(root);
  return found;
}

function findReverseCallers(root, changedSet) {
  const callersByTarget = new Map();
  const repoFiles = collectRepoSourceFiles(root);
  for (const file of repoFiles) {
    if (changedSet.has(file)) continue;
    const deps = scanLocalImports(root, file);
    for (const dep of deps) {
      const hitTarget = changedSet.has(dep)
        ? dep
        : [...changedSet].find((ch) => dirname(ch) === dep);
      if (!hitTarget) continue;
      if (!callersByTarget.has(hitTarget)) callersByTarget.set(hitTarget, []);
      callersByTarget.get(hitTarget).push(file);
    }
  }
  return callersByTarget;
}

function nodeId(path, index) {
  return `M${index}_${path.replace(/[^A-Za-z0-9]/g, '_').slice(-20)}`;
}

function shortFileLabel(file) {
  const parts = file.split('/');
  return parts.at(-1) || file;
}

export function buildMermaidImpactDiagram(root, changedFiles) {
  const codeFiles = changedFiles
    .filter((f) => CODE_EXTS.has(extname(f).toLowerCase()))
    .slice(0, 20);
  if (!codeFiles.length) {
    return 'flowchart LR\n  N0["本次未检测到受支持的源码文件改动"]';
  }
  const changedSet = new Set(codeFiles);
  const reverseCallers = findReverseCallers(root, changedSet);
  const nodes = new Map();
  const ensureNode = (file) => {
    if (!nodes.has(file)) nodes.set(file, nodeId(file, nodes.size));
    return nodes.get(file);
  };
  const lines = ['flowchart LR'];
  for (const file of codeFiles) {
    const fromId = ensureNode(file);
    lines.push(`  ${fromId}["${shortFileLabel(file)} 【本次修改】 | ${file}"]`);
    for (const caller of (reverseCallers.get(file) || []).slice(0, 5)) {
      const callerId = ensureNode(caller);
      lines.push(`  ${callerId}["${shortFileLabel(caller)} (上游调用) | ${caller}"]`);
      lines.push(`  ${callerId} --> ${fromId}`);
    }
    for (const dep of scanLocalImports(root, file).slice(0, 6)) {
      const toId = ensureNode(dep);
      const depTag = changedSet.has(dep) ? ' 【本次修改】' : '';
      lines.push(`  ${toId}["${shortFileLabel(dep)}${depTag} | ${dep}"]`);
      lines.push(`  ${fromId} --> ${toId}`);
    }
  }
  return [...new Set(lines)].join('\n');
}

function buildComprehensionQuestions(changedFiles, assumptions, unverified) {
  const questions = [];
  const primary =
    changedFiles.find((f) => CODE_EXTS.has(extname(f).toLowerCase())) || changedFiles[0];
  if (primary) {
    questions.push({
      id: '自检 1',
      focus: '异常与恢复路径',
      question: `如果 \`${primary}\` 依赖的外部输入或下游调用发生异常/超时，系统当前会停留在什么状态？是否会破坏已有数据？`,
      answer_hint: `请重点核对 \`${primary}\` 的异常分支与失败返回值，确认错误未被静默吞掉且重试/回滚边界符合预期。`,
    });
  }
  if (unverified.length > 0) {
    questions.push({
      id: `自检 ${questions.length + 1}`,
      focus: '未测盲区兜底',
      question: `本次明确尚未覆盖「${unverified[0]}」，合并上线前你打算通过人工冒烟、灰度放量还是后续补测来兜底？`,
      answer_hint: `该项未由本次本地自动化探针覆盖（来源：verify-report.md 未测盲区声明），建议在预发或真机环境做一次 1 分钟定向确认后再全量发布。`,
    });
  } else if (assumptions.length > 0) {
    questions.push({
      id: `自检 ${questions.length + 1}`,
      focus: '核心假设核对',
      question: `本次实现依赖了前提「${assumptions[0].text}」，若生产环境与该前提不一致，哪条业务规则会首先受影响？`,
      answer_hint: `该前提记录自 ${assumptions[0].source}（等级：${assumptions[0].type_label || assumptions[0].status}）；若生产环境不满足此前提，应先驳回补充保护逻辑再合并。`,
    });
  }
  if (!questions.length) {
    questions.push({
      id: '自检 1',
      focus: '改动必要性',
      question:
        '脱离 AI 的文字总结，你能否用两句话讲清本次改动为什么是最小正确解、以及可能影响哪个上游调用方？',
      answer_hint:
        '对照上方模块影响图中的“(上游调用)”节点核对入参/返回值兼容性；若讲不清楚，说明存在理解盲区，建议先点开改动文件复核。',
    });
  }
  return questions.slice(0, 2);
}

export function buildCognitiveReviewBrief({
  projectRoot = process.cwd(),
  specDir,
  baseRef = 'HEAD~1',
  headRef = 'HEAD',
} = {}) {
  const root = resolve(projectRoot);
  const specAbs = resolve(root, specDir);
  if (!existsSync(specAbs)) throw new Error(`Spec directory not found: ${specAbs}`);
  const changedFiles = listChangedFiles(root, baseRef, headRef);
  const assumptions = collectAssumptions(specAbs);
  const unverified = collectUnverified(specAbs);
  const mermaidGraph = buildMermaidImpactDiagram(root, changedFiles);
  const comprehensionChecks = buildComprehensionQuestions(changedFiles, assumptions, unverified);

  const graphBackend = existsSync(join(root, '.codegraph'))
    ? 'codegraph+static-scan'
    : 'static-scan';
  return {
    schema: 'loom.cognitive-brief.v1',
    generated_at: new Date().toISOString(),
    spec_dir: relative(root, specAbs).split(sep).join('/'),
    base_ref: baseRef,
    head_ref: headRef,
    graph_backend: graphBackend,
    changed_files: changedFiles,
    assumptions,
    unverified,
    mermaid_impact_graph: mermaidGraph,
    comprehension_checks: comprehensionChecks,
  };
}

function escapeTableCell(value) {
  return String(value ?? '')
    .replaceAll('|', '\\|')
    .replace(/\r?\n/g, ' ');
}

export function renderCognitiveReviewMarkdown(brief) {
  const assumptionRows = brief.assumptions.length
    ? [
        '| 类型 | 具体内容 | 记录来源 |',
        '| :--- | :--- | :--- |',
        ...brief.assumptions.map(
          (a) =>
            `| **${escapeTableCell(a.type_label || a.status)}** | ${escapeTableCell(a.text)} | ${escapeTableCell(a.source)} |`
        ),
      ]
    : ['- 本次未记录额外默认假设或计划外文件微调（建议顺手确认是否存在未写明的环境前提）。'];

  const checkBlocks = brief.comprehension_checks.flatMap((q, index) => [
    `${index + 1}. **问（${q.focus}）**：${q.question}`,
    '   <details>',
    '   <summary>点击核对本次代码真实逻辑与建议动作</summary>',
    `   ${q.answer_hint || '请结合上方改动模块与实测证据核对该边界行为。'}`,
    '   </details>',
    '',
  ]);

  return [
    '# 交付验收简报',
    '',
    `> **改动规模**：共涉及 **${brief.changed_files.length}** 个文件（对比范围 \`${brief.base_ref}..${brief.head_ref}\`，规格目录 \`${brief.spec_dir}\`）。`,
    `> **拍板重点**：请先扫读下方 **${brief.assumptions.length} 条关键假设/微调** 与 **${brief.unverified.length} 项未测盲区**，并用末尾自检题做 30 秒核对。`,
    '',
    '---',
    '',
    '## 1. AI 替你做的关键假设与计划外微调',
    '',
    ...assumptionRows,
    '',
    '## 2. 尚未测试的盲区（需你知晓并决定兜底方式）',
    '',
    ...(brief.unverified.length
      ? brief.unverified.map((u) => `- **未测盲区**：${u}`)
      : ['- 本次未声明额外未测盲区（请确认非全绿假象，外部真实环境仍需按常规核对）。']),
    '',
    '## 3. 模块改动与上下游影响图',
    '',
    '```mermaid',
    brief.mermaid_impact_graph,
    '```',
    '',
    '## 4. 拍板前 30 秒理解度自检（防“看着顺眼直接点通过”）',
    '',
    ...checkBlocks,
  ].join('\n');
}

function escapeHtml(text) {
  return String(text || '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

/**
 * 生成可交互 A/B 主观品味对比原型（用于 UI 手感、交互布局等无法靠文本规格写死的决策）。
 */
export function generateTasteAbDemo({
  projectRoot = process.cwd(),
  specDir,
  title = '界面交互手感二选一对比预览',
  variantALabel = '方案 A（紧凑高密度风格）',
  variantBLabel = '方案 B（留白引导式风格）',
  variantAHtml = '<div style="padding:24px;font-family:sans-serif"><h3>方案 A</h3><p>信息紧凑，适合高频老用户快速操作。</p><button onclick="alert(\'触发方案 A 交互\')">体验操作 A</button></div>',
  variantBHtml = '<div style="padding:24px;font-family:sans-serif"><h3>方案 B</h3><p>层级留白清晰，状态引导明确。</p><button onclick="alert(\'触发方案 B 交互\')">体验操作 B</button></div>',
} = {}) {
  const root = resolve(projectRoot);
  const specAbs = resolve(root, specDir);
  if (!existsSync(specAbs)) throw new Error(`Spec directory not found: ${specAbs}`);
  const outDir = join(specAbs, 'ab-demo');
  mkdirSync(outDir, { recursive: true });
  const outPath = join(outDir, 'index.html');
  const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(title)}</title>
<style>
  body { margin: 0; font-family: system-ui, -apple-system, sans-serif; background: #0f172a; color: #e2e8f0; }
  header { padding: 14px 20px; background: #1e293b; display: flex; flex-wrap: wrap; gap: 12px; align-items: center; justify-content: space-between; border-bottom: 1px solid #334155; }
  .controls { display: flex; gap: 8px; }
  button { padding: 6px 12px; border-radius: 6px; border: 1px solid #475569; background: #334155; color: #f8fafc; cursor: pointer; }
  button.active { background: #2563eb; border-color: #3b82f6; }
  main { display: grid; grid-template-columns: 1fr 1fr; gap: 16px; padding: 16px; }
  main.mobile iframe { width: 390px; margin: 0 auto; display: block; }
  section { background: #1e293b; border: 1px solid #334155; border-radius: 10px; overflow: hidden; display: flex; flex-direction: column; }
  .pane-head { padding: 10px 14px; font-weight: 600; background: #0f172a; border-bottom: 1px solid #334155; display: flex; justify-content: space-between; }
  iframe { width: 100%; height: 520px; border: 0; background: #ffffff; }
  footer { padding: 12px 20px; background: #1e293b; border-top: 1px solid #334155; font-size: 13px; color: #94a3b8; }
</style>
</head>
<body>
<header>
  <strong>${escapeHtml(title)}</strong>
  <div class="controls">
    <button id="btn-desktop" class="active" onclick="setViewport('desktop')">桌面端视口 (100%)</button>
    <button id="btn-mobile" onclick="setViewport('mobile')">手机端视口 (390px)</button>
  </div>
</header>
<main id="grid">
  <section>
    <div class="pane-head"><span>${escapeHtml(variantALabel)}</span><button onclick="pick('A')">选定方案 A</button></div>
    <iframe sandbox="allow-scripts" srcdoc="${escapeHtml(variantAHtml)}"></iframe>
  </section>
  <section>
    <div class="pane-head"><span>${escapeHtml(variantBLabel)}</span><button onclick="pick('B')">选定方案 B</button></div>
    <iframe sandbox="allow-scripts" srcdoc="${escapeHtml(variantBHtml)}"></iframe>
  </section>
</main>
<footer id="decision">实际点击体验后选择“选定方案 A / B”，将结论告知 AI 回填至确认单与 .loom/rules/design.md。</footer>
<script>
  function setViewport(mode) {
    document.getElementById('grid').className = mode === 'mobile' ? 'mobile' : '';
    document.getElementById('btn-desktop').className = mode === 'desktop' ? 'active' : '';
    document.getElementById('btn-mobile').className = mode === 'mobile' ? 'active' : '';
  }
  function pick(choice) {
    document.getElementById('decision').textContent = '已选定方案 ' + choice + '（' + new Date().toLocaleString() + '）——请复制此结论回复确认。';
  }
</script>
</body>
</html>
`;
  writeFileSync(outPath, html, 'utf8');
  return { ok: true, path: outPath, variant_a: variantALabel, variant_b: variantBLabel };
}
