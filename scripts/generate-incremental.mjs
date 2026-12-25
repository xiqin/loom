#!/usr/bin/env node
/**
 * generate-incremental.mjs — Incremental wrapper for all generate scripts
 *
 * Skips a script if none of its declared input files have changed since last run.
 * Cache stored at: scripts/.generate-cache.json
 *
 * Usage:
 *   node scripts/generate-incremental.mjs          # incremental (default)
 *   node scripts/generate-incremental.mjs --force  # force regenerate all
 *   node scripts/generate-incremental.mjs --check  # exit 1 if any output is stale
 */

import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, existsSync, statSync, readdirSync } from 'node:fs';
import { execSync, execFileSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');
const CACHE_PATH = join(__dirname, '.generate-cache.json');

const args = process.argv.slice(2);
const FORCE = args.includes('--force');
const CHECK = args.includes('--check');

// ── 脚本配置：每个脚本声明它的输入文件 ──────────────────────────────────
// inputs 变化时重新运行该脚本；未声明的文件变化不触发重新运行
const SCRIPTS = [
  {
    name: 'generate-tooling',
    cmd: 'node scripts/generate-tooling.mjs',
    inputs: [
      'config/tools.schema.json',
      'scripts/generate-tooling.mjs',
      'scripts/lib/generate-check.mjs',
    ],
  },
  {
    name: 'generate-plugin-meta',
    cmd: 'node scripts/generate-plugin-meta.mjs',
    inputs: [
      'config/tools.schema.json',
      'scripts/generate-plugin-meta.mjs',
      'scripts/lib/generate-check.mjs',
    ],
  },
  {
    name: 'generate-skills-catalog',
    cmd: 'node scripts/generate-skills-catalog.mjs',
    inputs: [
      'skills/',
      'scripts/generate-skills-catalog.mjs',
      'scripts/lib/generate-check.mjs',
    ],
  },
  {
    name: 'generate-progress-rules',
    cmd: 'node scripts/generate-progress-rules.mjs',
    inputs: [
      'config/pipeline.schema.json',
      'skills/',
      'scripts/generate-progress-rules.mjs',
      'scripts/lib/generate-check.mjs',
    ],
  },
  {
    name: 'generate-model-selection',
    cmd: 'node scripts/generate-model-selection.mjs',
    inputs: [
      'config/model-selection.schema.json',
      'scripts/generate-model-selection.mjs',
      'scripts/lib/generate-check.mjs',
    ],
  },
  {
    name: 'generate-shared-rules',
    cmd: 'node scripts/generate-shared-rules.mjs',
    inputs: [
      'config/shared-rules.json',
      'skills/',
      'scripts/generate-shared-rules.mjs',
      'scripts/lib/generate-check.mjs',
    ],
  },
  {
    name: 'generate-review-summary',
    cmd: 'node scripts/generate-review-summary.mjs',
    inputs: [
      'config/review.schema.json',
      'config/review-contract.schema.json',
      'scripts/generate-review-summary.mjs',
      'scripts/lib/review-guidance.mjs',
      'skills/loom-subagent-driven-development/combined-reviewer-prompt.md',
      'scripts/lib/generate-check.mjs',
    ],
  },
  {
    name: 'generate-implementer-prompt',
    cmd: 'node scripts/generate-implementer-prompt.mjs',
    inputs: [
      'config/implementer-prompt.schema.json',
      'scripts/generate-implementer-prompt.mjs',
      'scripts/lib/implementer-prompt-guidance.mjs',
      'skills/loom-subagent-driven-development/implementer-prompt.md',
      'scripts/lib/generate-check.mjs',
    ],
  },
];

// ── 工具函数 ─────────────────────────────────────────────────────────────

/** 计算单个文件或目录（递归）的 SHA-256 哈希 */
function hashPath(relPath) {
  const abs = join(ROOT, relPath);
  if (!existsSync(abs)) return 'missing';
  if (statSync(abs).isFile()) return createHash('sha256').update(readFileSync(abs)).digest('hex');

  let files;
  try {
    files = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z', '--', relPath],
      { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).split('\0').filter(Boolean);
  } catch {
    files = [];
    const visit = path => {
      for (const entry of readdirSync(join(ROOT, path), { withFileTypes: true })) {
        const child = join(path, entry.name);
        if (entry.isDirectory()) visit(child);
        else files.push(child);
      }
    };
    visit(relPath);
  }
  const h = createHash('sha256');
  for (const file of files.sort()) {
    h.update(file.replaceAll('\\', '/'));
    h.update(existsSync(join(ROOT, file)) ? readFileSync(join(ROOT, file)) : 'missing');
  }
  return h.digest('hex');
}

/** 计算一个脚本所有 inputs 的联合哈希 */
function computeHash(inputs) {
  const h = createHash('sha256');
  for (const p of inputs) {
    h.update(p);
    h.update(hashPath(p));
  }
  return h.digest('hex');
}

// ── 读取缓存 ─────────────────────────────────────────────────────────────
let cache = {};
if (existsSync(CACHE_PATH)) {
  try {
    cache = JSON.parse(readFileSync(CACHE_PATH, 'utf-8'));
  } catch {
    cache = {};
  }
}

// ── 主循环 ───────────────────────────────────────────────────────────────
let staleCount = 0;
let skippedCount = 0;
let ranCount = 0;
const staleNames = [];

for (const script of SCRIPTS) {
  const currentHash = computeHash(script.inputs);
  const cachedHash = cache[script.name];
  const isStale = FORCE || currentHash !== cachedHash;

  if (CHECK) {
    console.log(`  ▶ ${script.name} — checking outputs...`);
    try {
      execSync(`${script.cmd} --check`, {
        cwd: ROOT,
        stdio: 'inherit',
        env: { ...process.env, LOOM_GENERATE_CHECK: '1' },
      });
      skippedCount++;
    } catch {
      staleCount++;
      staleNames.push(script.name);
    }
    continue;
  }

  if (!isStale) {
    console.log(`  · ${script.name} — inputs unchanged, skipped`);
    skippedCount++;
    continue;
  }

  staleCount++;
  staleNames.push(script.name);

  console.log(`  ▶ ${script.name} — running...`);
  try {
    execSync(script.cmd, { cwd: ROOT, stdio: 'inherit' });
    cache[script.name] = currentHash;
    ranCount++;
  } catch {
    console.error(`  ✘ ${script.name} — FAILED`);
    // 不更新缓存，下次强制重跑
    process.exit(1);
  }
}

// ── 保存缓存 ─────────────────────────────────────────────────────────────
if (!CHECK) {
  writeFileSync(CACHE_PATH, JSON.stringify(cache, null, 2) + '\n', 'utf-8');
}

// ── 汇总输出 ─────────────────────────────────────────────────────────────
console.log('');
if (CHECK) {
  if (staleCount > 0) {
    console.error(`✘ ${staleCount} script(s) have stale outputs: ${staleNames.join(', ')}`);
    console.error('  Run: node scripts/generate-incremental.mjs');
    process.exit(1);
  } else {
    console.log(`✔ All generate outputs are up to date (${skippedCount} scripts checked)`);
  }
} else {
  if (ranCount > 0) {
    console.log(`✔ Ran ${ranCount} script(s), skipped ${skippedCount} (inputs unchanged)`);
  } else {
    console.log(`✔ All outputs up to date — nothing to regenerate`);
  }
}
