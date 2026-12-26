/**
 * loom memory — 结构化记忆 CLI
 */

import { readFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { MemoryStore } from '../core/memory-store.js';
import {
  captureCorrectionMemory,
  findPromotionCandidates,
  promoteMemoryEntry,
} from '../core/memory-promotion.js';

function handleAdd(store, options) {
  if (!options.type || !options.content) {
    console.error('\n  Usage: loom memory add --type <type> --content "<text>"\n');
    console.error('  Types: 决策, 踩坑, 偏好, 状态, adr\n');
    process.exitCode = 1;
    return;
  }
  const entry = store.add(options.type, options.content, {
    author: options.author,
    context: options.context,
    tags: csv(options.tags),
    source: options.source,
    confidence: options.confidence,
    scope: options.scope,
    expiresAt: options.expiresAt,
    stage: options.stage,
    files: csv(options.files),
    specDir: options.specDir,
    pr: options.pr,
    commit: options.commit,
    task: options.task,
    handoff: options.handoff,
  });
  console.log(`\n  ✓ Memory added [${entry.id}]: ${entry.type} — ${entry.content}\n`);
}

function handleList(store, options) {
  const entries = store.list({
    type: options.type,
    author: options.author,
    limit: parseInt(options.limit, 10) || 20,
    tag: options.tag,
    scope: options.scope,
    stage: options.stage,
    file: options.file,
    specDir: options.specDir,
    pr: options.pr,
    commit: options.commit,
    task: options.task,
    handoff: options.handoff,
    includeExpired: options.includeExpired,
  });
  if (options.json) {
    console.log(JSON.stringify(entries, null, 2));
    return;
  }
  console.log(`\n  loom memory — ${entries.length} entries\n`);
  if (entries.length === 0) {
    console.log('  (empty)\n');
    return;
  }
  for (const e of entries) {
    const date = e.created_at?.slice(0, 10) || '?';
    const author = e.author !== 'unknown' ? ` [${e.author}]` : '';
    console.log(`  ${e.id}  ${date}  ${e.type.padEnd(4)}  ${e.content}${author}${formatMetadata(e)}`);
  }
  console.log('');
}

function handleMerge(store, cwd, options) {
  if (!options.from) {
    console.error('\n  Usage: loom memory merge --from <path-to-store.json>\n');
    process.exitCode = 1;
    return;
  }
  const result = store.merge(resolve(cwd, options.from));
  if (result.error) {
    console.error(`\n  ✗ ${result.error}\n`);
    process.exitCode = 1;
  } else {
    console.log(`\n  ✓ Merged ${result.merged} entries\n`);
  }
}

function handleRemove(store, options) {
  if (!options.id) {
    console.error('\n  Usage: loom memory remove --id <entry-id>\n');
    process.exitCode = 1;
    return;
  }
  const removed = store.remove(options.id);
  console.log(removed ? `\n  ✓ Removed ${options.id}\n` : `\n  ✗ Entry ${options.id} not found\n`);
}

function handleArchive(store, cwd, options) {
  if (!options.slug) {
    console.error('\n  Usage: loom memory archive --slug <feature-slug> --file <session.md>\n');
    process.exitCode = 1;
    return;
  }
  const content = options.file
    ? readFileSync(resolve(cwd, options.file), 'utf-8')
    : `# Session: ${options.slug}\n\n(archived at ${new Date().toISOString()})\n`;
  const filename = store.archiveSession(options.slug, content);
  console.log(`\n  ✓ Session archived: ${filename}\n`);
}

function handlePromote(cwd, options) {
  if (options.scan || (!options.id && !options.rootCause)) {
    const candidates = findPromotionCandidates(cwd, { minOccurrences: Number(options.minOccurrences || 2) });
    console.log(JSON.stringify({ ok: true, candidates }, null, 2));
    return;
  }
  const res = promoteMemoryEntry({
    projectRoot: cwd,
    entryId: options.id || null,
    rootCauseKey: options.rootCause || null,
    target: options.target || 'principle',
    ruleName: options.ruleName || null,
    pattern: options.pattern || null,
    principleDoc: options.principleDoc || 'security',
  });
  console.log(JSON.stringify(res, null, 2));
}

export default async function memory(subcommand, options) {
  const cwd = options.cwd || process.cwd();
  const loomDir = join(cwd, '.loom');
  const store = new MemoryStore(loomDir);

  if (subcommand === 'add') return handleAdd(store, options);
  if (subcommand === 'list') return handleList(store, options);
  if (subcommand === 'export') {
    store.exportMarkdown();
    console.log(`\n  ✓ MEMORY.md exported to ${join(loomDir, 'memory', 'MEMORY.md')}\n`);
    return;
  }
  if (subcommand === 'merge') return handleMerge(store, cwd, options);
  if (subcommand === 'remove') return handleRemove(store, options);
  if (subcommand === 'archive') return handleArchive(store, cwd, options);
  if (subcommand === 'capture-correction') {
    const res = captureCorrectionMemory({
      projectRoot: cwd,
      reason: options.reason,
      why: options.why || null,
      missingContext: options.missingContext || null,
      stage: options.stage || null,
      specDir: options.specDir || null,
      files: csv(options.files),
      tags: csv(options.tags),
      rootCauseKey: options.rootCause || null,
      author: options.author || null,
      createIfMissing: true,
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }
  if (subcommand === 'promote') return handlePromote(cwd, options);

  console.log(`
  loom memory <command>

  Commands:
    add                 Add a memory entry
    list                List entries (with filters)
    export              Generate MEMORY.md from store
    merge               Merge another store.json
    remove              Delete by ID
    archive             Archive a session
    capture-correction  Capture a human correction or failure root cause immediately
    promote             Scan repeated mistakes (>=2) or promote into hook/principle/validator
`);
}

function csv(value) {
  if (!value) return [];
  if (Array.isArray(value)) return value.map(item => String(item).trim()).filter(Boolean);
  return String(value).split(',').map(item => item.trim()).filter(Boolean);
}

function formatMetadata(entry) {
  const parts = [];
  if (entry.scope) parts.push(`scope:${entry.scope}`);
  if (entry.stage) parts.push(`stage:${entry.stage}`);
  if (entry.links?.spec) parts.push(`spec:${entry.links.spec}`);
  if (entry.links?.task) parts.push(`task:${entry.links.task}`);
  if (entry.files?.length) parts.push(`files:${entry.files.join(',')}`);
  if (entry.expires_at) parts.push(`expires:${entry.expires_at.slice(0, 10)}`);
  return parts.length ? ` (${parts.join(' ')})` : '';
}
