import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, resolve, sep } from 'node:path';

export default async function issueCommand(action, options = {}) {
  if (action !== 'import') throw new Error(`Unknown issue action: ${action}`);
  return importIssue(options);
}

function loadIssueInput(options, cwd) {
  if (options.fromJson) {
    const jsonPath = isAbsolute(options.fromJson) ? options.fromJson : resolve(cwd, options.fromJson);
    const raw = readFileSync(jsonPath, 'utf-8');
    const parsed = JSON.parse(raw);
    return {
      title: String(options.title || parsed.title || '').trim(),
      body: String(options.body || parsed.body || '').trim(),
      number: options.number ?? parsed.number ?? null,
      url: options.url || parsed.url || parsed.html_url || null,
      rawSource: raw,
    };
  }
  const title = String(options.title || '').trim();
  const body = readBody(options, cwd);
  return {
    title,
    body,
    number: options.number ?? null,
    url: options.url || null,
    rawSource: `# ${title}\n\n${body}\n`,
  };
}

function importIssue(options) {
  const cwd = resolve(options.cwd || process.cwd());
  const input = loadIssueInput(options, cwd);
  if (!input.title) throw new Error('Missing required option: --title (or --from-json with title)');

  const date = normalizeDate(options.date || new Date().toISOString().slice(0, 10));
  const slug = options.slug ? normalizeSlug(options.slug) : slugify(input.title);
  const specDir = resolveInside(cwd, 'specs', `${date}+${slug}`);
  const specPath = join(specDir, 'spec.md');

  if (existsSync(specPath) && !options.force) {
    throw new Error(`spec.md already exists: ${specPath}`);
  }

  mkdirSync(specDir, { recursive: true });
  writeFileSync(specPath, renderSpec(input), 'utf-8');

  let sourceDescriptor = null;
  if (options.captureSource || options.fromJson) {
    const srcDir = join(specDir, 'sources', 'SRC-001');
    mkdirSync(srcDir, { recursive: true });
    const srcPath = join(srcDir, 'v1.txt');
    writeFileSync(srcPath, input.rawSource, 'utf-8');
    sourceDescriptor = {
      id: 'SRC-001',
      version: 1,
      kind: 'issue',
      artifact: 'sources/SRC-001/v1.txt',
      sha256: createHash('sha256').update(Buffer.from(input.rawSource, 'utf-8')).digest('hex'),
      ...(input.url ? { locator: input.url } : {}),
    };
  }

  console.log('\n  loom issue import');
  console.log(`  spec: ${specPath}`);
  if (sourceDescriptor) console.log(`  source: ${sourceDescriptor.artifact} (${sourceDescriptor.sha256.slice(0, 12)}...)`);
  console.log('  next: review spec.md, then run loom select/run for planning.\n');

  return { specDir, specPath, sourceDescriptor };
}

function readBody(options, cwd) {
  if (options.bodyFile) {
    const path = isAbsolute(options.bodyFile) ? options.bodyFile : resolve(cwd, options.bodyFile);
    return readFileSync(path, 'utf-8').trim();
  }
  return String(options.body || '').trim();
}

function normalizeDate(value) {
  const date = String(value || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    throw new Error(`Invalid issue date: ${value}. Expected YYYY-MM-DD.`);
  }
  return date;
}

function normalizeSlug(value) {
  const slug = slugify(value);
  if (!slug) throw new Error(`Invalid issue slug: ${value}`);
  return slug;
}

function resolveInside(root, ...parts) {
  const abs = resolve(root, ...parts);
  if (abs !== root && !abs.startsWith(root + sep)) {
    throw new Error(`issue spec path escapes project root: ${parts.join('/')}`);
  }
  return abs;
}

function slugify(value) {
  const slug = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
    .replace(/-+$/g, '');
  return slug || 'github-issue';
}

function renderSpec({ title, body, number, url }) {
  const source = number ? `GitHub Issue #${number}` : 'GitHub Issue';
  const sourceUrl = url ? `\n- URL: ${url}` : '';
  const issueBody = body || '(No issue body provided.)';

  return `# ${title}

## Source

- ${source}${sourceUrl}

## Problem

${issueBody}

## Requirements

- Preserve the intent of the original GitHub issue.
- Clarify open questions before implementation when requirements are ambiguous.

## Acceptance Criteria

- [ ] The requested behavior is implemented and verified.
- [ ] Relevant tests or validation evidence are recorded.
- [ ] User-facing documentation is updated when behavior changes.
`;
}
