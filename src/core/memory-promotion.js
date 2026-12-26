/**
 * memory-promotion.js — 人工纠错即时捕获与二次重复错误晋升硬检查飞轮
 *
 * 解决“同一个错反复教”问题：
 *   1. 在失败/驳回/熔断/压缩前即时记录纠错原因（Why + 缺失上下文 + 归因键）
 *   2. 聚类检测出现 >= 2 次的同类根因，生成晋升候选清单
 *   3. 半自动将重复错误晋升为持久化硬检查（promoted Hook 规则 / 原则文档条款 / 校验器声明）
 */

import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { randomBytes } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { MemoryStore } from './memory-store.js';

export const PROMOTION_TARGETS = Object.freeze(['hook', 'principle', 'validator']);
export const PRINCIPLE_DOCS = Object.freeze({
  product: 'product.md',
  design: 'design.md',
  security: 'security.md',
  constitution: 'constitution.md',
});

function writeFileAtomic(path, content) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    writeFileSync(tmp, content, 'utf8');
    renameSync(tmp, path);
  } catch (err) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      /* Ignore cleanup error. */
    }
    throw err;
  }
}

export function normalizeRootCauseKey(value) {
  const cleaned = String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  return cleaned || 'general-correction';
}

function extractRootCauseKey(entry) {
  const tags = Array.isArray(entry.tags) ? entry.tags : [];
  const tagged = tags.find((t) => typeof t === 'string' && t.startsWith('root_cause:'));
  if (tagged) return tagged.slice('root_cause:'.length);
  return normalizeRootCauseKey(entry.content || '');
}

/**
 * 即时记录一条纠错记忆（支持失败、驳回、熔断、压缩前触发）。
 */
export function captureCorrectionMemory({
  projectRoot = process.cwd(),
  reason,
  why = null,
  missingContext = null,
  stage = null,
  specDir = null,
  files = [],
  tags = [],
  rootCauseKey = null,
  author = null,
  createIfMissing = false,
} = {}) {
  const root = resolve(projectRoot);
  const loomDir = join(root, '.loom');
  if (!createIfMissing && !existsSync(loomDir)) {
    return { captured: false, reason: '.loom directory not initialized' };
  }
  const text = String(reason || '').trim();
  if (!text) throw new Error('Correction reason must be a nonempty string');

  const key = normalizeRootCauseKey(rootCauseKey || text);
  const contextParts = [];
  if (why) contextParts.push(`Why: ${String(why).trim()}`);
  if (missingContext) contextParts.push(`Missing context: ${String(missingContext).trim()}`);
  const mergedTags = [...new Set(['correction', `root_cause:${key}`, ...(tags || [])])];

  const store = new MemoryStore(loomDir);
  const entry = store.add('踩坑', text, {
    author: author || undefined,
    context: contextParts.join(' | ') || null,
    tags: mergedTags,
    source: 'correction',
    scope: 'project',
    stage,
    files,
    specDir,
  });
  return { captured: true, root_cause_key: key, entry };
}

function readComplianceViolations(loomDir) {
  const historyPath = join(loomDir, 'compliance', 'history.json');
  if (!existsSync(historyPath)) return [];
  try {
    const parsed = JSON.parse(readFileSync(historyPath, 'utf8'));
    if (!Array.isArray(parsed)) return [];
    const items = [];
    for (const rec of parsed) {
      if (rec?.passed === false && Array.isArray(rec.violations)) {
        for (const v of rec.violations) {
          if (typeof v === 'string' && v.trim()) {
            items.push({
              key: normalizeRootCauseKey(v),
              content: v.trim(),
              source: 'compliance',
              stage: rec.stage || null,
            });
          }
        }
      }
    }
    return items;
  } catch {
    return [];
  }
}

function extractFindingItem(finding) {
  if (!finding || finding.status === 'resolved' || finding.severity === 'info') return null;
  const textRaw = finding.message || finding.title || finding.summary || finding.description;
  if (typeof textRaw !== 'string' || !textRaw.trim()) return null;
  const keyRaw =
    finding.rule || finding.category || (finding.kind ? `${finding.kind}-${textRaw}` : textRaw);
  return {
    key: normalizeRootCauseKey(keyRaw),
    content: textRaw.trim(),
    source: 'findings',
  };
}

function parseFindingsJsonFile(filePath, items) {
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    for (const finding of parsed?.findings || []) {
      const item = extractFindingItem(finding);
      if (item) items.push(item);
    }
  } catch {
    /* Ignore malformed optional findings file. */
  }
}

function collectSpecDirFindings(findingsDir, items) {
  if (!existsSync(findingsDir)) return;
  let files;
  try {
    files = readdirSync(findingsDir).filter((f) => f.endsWith('.json'));
  } catch {
    return;
  }
  for (const file of files) {
    parseFindingsJsonFile(join(findingsDir, file), items);
  }
}

function readSpecFindings(root) {
  const items = [];
  for (const baseName of ['specs', 'qa']) {
    const baseDir = join(root, baseName);
    if (!existsSync(baseDir)) continue;
    let specs;
    try {
      specs = readdirSync(baseDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const spec of specs) {
      if (spec.isDirectory()) {
        collectSpecDirFindings(join(baseDir, spec.name, 'findings'), items);
      }
    }
  }
  return items;
}

/**
 * 按文件路径或需求标签检索首次已捕获的纠错/架构记忆，按需注入后续同模块实现包。
 */
export function queryRelevantMemoriesForFiles(
  projectRoot = process.cwd(),
  { files = [], tags = [], limit = 5 } = {}
) {
  const root = resolve(projectRoot);
  const storePath = join(root, '.loom', 'memory', 'store.json');
  if (!existsSync(storePath)) return [];
  try {
    const data = JSON.parse(readFileSync(storePath, 'utf8'));
    const normFiles = new Set(
      (files || [])
        .map((f) =>
          String(f || '')
            .replaceAll('\\', '/')
            .replace(/\/\*\*$/, '')
        )
        .filter(Boolean)
    );
    const normTags = new Set((tags || []).map((t) => String(t || '').trim()).filter(Boolean));
    if (!normFiles.size && !normTags.size) return [];

    const matched = [];
    for (const entry of [...(data.entries || [])].reverse()) {
      if (entry.type !== '踩坑' && entry.type !== 'adr') continue;
      const entryFiles = (entry.files || []).map((f) => String(f || '').replaceAll('\\', '/'));
      const entryTags = entry.tags || [];
      const fileHit = entryFiles.some((ef) =>
        [...normFiles].some((tf) => ef === tf || ef.startsWith(`${tf}/`) || tf.startsWith(`${ef}/`))
      );
      const tagHit = entryTags.some((et) => normTags.has(et));
      if (!fileHit && !tagHit) continue;
      matched.push({
        id: entry.id,
        type: entry.type,
        content: entry.content,
        context: entry.context || null,
        tags: entryTags,
        files: entryFiles,
      });
      if (matched.length >= limit) break;
    }
    return matched;
  } catch {
    return [];
  }
}

/**
 * 扫描结构化记忆、合规历史与审查 findings，找出出现 >= minOccurrences 次且尚未晋升的重复错误。
 */
export function findPromotionCandidates(projectRoot = process.cwd(), { minOccurrences = 2 } = {}) {
  const root = resolve(projectRoot);
  const loomDir = join(root, '.loom');
  const storePath = join(loomDir, 'memory', 'store.json');
  const groups = new Map();

  const addItem = (key, item) => {
    if (!groups.has(key)) {
      groups.set(key, {
        root_cause_key: key,
        count: 0,
        entries: [],
        compliance_hits: 0,
        findings_hits: 0,
        promoted: false,
        sample: item.content,
      });
    }
    const g = groups.get(key);
    g.count += 1;
    if (item.source === 'memory') {
      g.entries.push(item.entry);
      if (item.entry.promoted) g.promoted = true;
    } else if (item.source === 'findings') {
      g.findings_hits += 1;
    } else {
      g.compliance_hits += 1;
    }
  };

  if (existsSync(storePath)) {
    const data = JSON.parse(readFileSync(storePath, 'utf8'));
    for (const entry of data.entries || []) {
      const isCorrection = entry.type === '踩坑' || (entry.tags || []).includes('correction');
      if (!isCorrection) continue;
      addItem(extractRootCauseKey(entry), { source: 'memory', content: entry.content, entry });
    }
  }

  for (const violation of readComplianceViolations(loomDir)) {
    addItem(violation.key, violation);
  }

  for (const finding of readSpecFindings(root)) {
    addItem(finding.key, finding);
  }

  return [...groups.values()]
    .filter((g) => g.count >= minOccurrences && !g.promoted)
    .map((g) => ({
      root_cause_key: g.root_cause_key,
      count: g.count,
      memory_entry_ids: g.entries.map((e) => e.id),
      compliance_hits: g.compliance_hits,
      findings_hits: g.findings_hits,
      sample: g.sample,
      suggested_targets: ['hook', 'principle', 'validator'],
    }))
    .sort((a, b) => b.count - a.count || a.root_cause_key.localeCompare(b.root_cause_key));
}

function resolveTargetEntries(storeData, { entryId, rootCauseKey }) {
  const entries = storeData.entries || [];
  if (entryId) {
    const found = entries.find((e) => e.id === entryId);
    if (!found) throw new Error(`Memory entry not found: ${entryId}`);
    const key = extractRootCauseKey(found);
    return {
      key,
      matched: entries.filter((e) => e.id === entryId || extractRootCauseKey(e) === key),
    };
  }
  if (rootCauseKey) {
    const key = normalizeRootCauseKey(rootCauseKey);
    const matched = entries.filter((e) => extractRootCauseKey(e) === key);
    if (!matched.length) throw new Error(`No memory entries matched root_cause_key: ${key}`);
    return { key, matched };
  }
  throw new Error('Provide either entryId or rootCauseKey to promote');
}

function promoteToHook(loomDir, { key, ruleName, pattern, reason, entryIds }) {
  if (!pattern || typeof pattern !== 'string' || !pattern.trim()) {
    throw new Error('Promoting to "hook" requires a nonempty regex --pattern');
  }
  // Validate regex compiles cleanly before saving.
  new RegExp(pattern, 'i');
  const rulesPath = join(loomDir, 'hooks', 'promoted-rules.json');
  const current = existsSync(rulesPath)
    ? JSON.parse(readFileSync(rulesPath, 'utf8'))
    : { schema_version: 1, rules: [] };
  const id = normalizeRootCauseKey(ruleName || `promoted-${key}`);
  const rule = {
    id,
    pattern: pattern.trim(),
    reason,
    reversibility: 'L3',
    source_entries: entryIds,
    created_at: new Date().toISOString(),
  };
  current.rules = [...(current.rules || []).filter((r) => r.id !== id), rule];
  writeFileAtomic(rulesPath, `${JSON.stringify(current, null, 2)}\n`);
  return { artifact: rulesPath, rule };
}

function promoteToPrinciple(loomDir, { key, principleDoc, reason, context }) {
  const filename = PRINCIPLE_DOCS[principleDoc];
  if (!filename) {
    throw new Error(
      `Unsupported principleDoc "${principleDoc}". Supported: ${Object.keys(PRINCIPLE_DOCS).join(', ')}`
    );
  }
  const targetPath = join(loomDir, 'rules', filename);
  const existing = existsSync(targetPath)
    ? readFileSync(targetPath, 'utf8')
    : `# ${principleDoc.toUpperCase()}\n`;
  const marker = `<!-- promoted:${key} -->`;
  const bullet = `- ${marker} **${key}**：${reason}${context ? `（${context}）` : ''}`;
  let next;
  if (existing.includes(marker)) {
    next = existing;
  } else if (existing.includes('## Promoted Guardrails')) {
    next = `${existing.trimEnd()}\n${bullet}\n`;
  } else {
    next = `${existing.trimEnd()}\n\n## Promoted Guardrails\n\n${bullet}\n`;
  }
  writeFileAtomic(targetPath, next);
  return { artifact: targetPath, bullet };
}

function promoteToValidator(loomDir, { key, ruleName, pattern, reason, entryIds }) {
  const id = normalizeRootCauseKey(ruleName || key);
  const targetPath = join(loomDir, 'validators', `promoted-${id}.json`);
  const spec = {
    schema_version: 1,
    id: `promoted-${id}`,
    reason,
    pattern: pattern || null,
    severity: 'high',
    source_entries: entryIds,
    created_at: new Date().toISOString(),
  };
  writeFileAtomic(targetPath, `${JSON.stringify(spec, null, 2)}\n`);
  return { artifact: targetPath, spec };
}

/**
 * 将重复纠错记忆晋升为持久化硬规则（Hook / Principle / Validator）并标记来源条目已晋升。
 */
export function promoteMemoryEntry({
  projectRoot = process.cwd(),
  entryId = null,
  rootCauseKey = null,
  target = 'principle',
  ruleName = null,
  pattern = null,
  principleDoc = 'security',
} = {}) {
  if (!PROMOTION_TARGETS.includes(target)) {
    throw new Error(
      `Unsupported promotion target "${target}". Supported: ${PROMOTION_TARGETS.join(', ')}`
    );
  }
  const root = resolve(projectRoot);
  const loomDir = join(root, '.loom');
  const storePath = join(loomDir, 'memory', 'store.json');
  if (!existsSync(storePath)) {
    throw new Error(`Memory store not found: ${storePath}`);
  }
  const data = JSON.parse(readFileSync(storePath, 'utf8'));
  const { key, matched } = resolveTargetEntries(data, { entryId, rootCauseKey });
  const primary = matched[0];
  const entryIds = matched.map((e) => e.id);
  const reason = primary.content;

  let promotedResult;
  if (target === 'hook') {
    promotedResult = promoteToHook(loomDir, { key, ruleName, pattern, reason, entryIds });
  } else if (target === 'principle') {
    promotedResult = promoteToPrinciple(loomDir, {
      key,
      principleDoc,
      reason,
      context: primary.context,
    });
  } else {
    promotedResult = promoteToValidator(loomDir, { key, ruleName, pattern, reason, entryIds });
  }

  const promotedAt = new Date().toISOString();
  for (const item of matched) {
    item.promoted = { target, artifact: promotedResult.artifact, promoted_at: promotedAt };
  }
  writeFileAtomic(storePath, `${JSON.stringify(data, null, 2)}\n`);

  return {
    ok: true,
    target,
    root_cause_key: key,
    promoted_entry_ids: entryIds,
    artifact: promotedResult.artifact,
  };
}
