#!/usr/bin/env node

import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { exitIfOutOfSync, writeIfChanged } from './lib/generate-check.mjs';
import { readReviewFramework, renderReviewSummary, renderReviewDimensions } from './lib/review-guidance.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');
const SCHEMA_PATH = join(ROOT, 'config', 'review.schema.json');

const MARKER_OPEN = '<!-- loom:generate:review-summary -->';
const MARKER_CLOSE = '<!-- /loom:generate:review-summary -->';

function prepareSection(filePath, content, open = MARKER_OPEN, close = MARKER_CLOSE) {
  const fileContent = readFileSync(filePath, 'utf-8');
  const startIdx = fileContent.indexOf(open);
  const endIdx = fileContent.indexOf(close);
  if (fileContent.split(open).length !== 2 || fileContent.split(close).length !== 2 ||
      endIdx < startIdx + open.length)
    throw new Error(`${filePath}: missing, duplicate or reversed generation markers`);
  const newContent = fileContent.slice(0, startIdx + open.length) + '\n' + content + '\n' + fileContent.slice(endIdx);
  return { filePath, content: newContent };
}

const schema = readReviewFramework(SCHEMA_PATH);
const md = renderReviewSummary(schema);

console.log('Review summary generation:\n');

const outputs = [
  prepareSection(join(ROOT, 'README.md'), md),
  prepareSection(join(ROOT, 'skills', 'loom-using-loom', 'SKILL.md'), md),
  prepareSection(
    join(ROOT, 'skills', 'loom-subagent-driven-development', 'combined-reviewer-prompt.md'),
    renderReviewDimensions(schema),
    '<!-- loom:generate:review-dimensions -->',
    '<!-- /loom:generate:review-dimensions -->'
  )
];
for (const output of outputs) writeIfChanged(output.filePath, output.content);

console.log('\n✔ Review summary generation complete');
exitIfOutOfSync();
