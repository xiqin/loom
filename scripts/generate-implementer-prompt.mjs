#!/usr/bin/env node

import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { exitIfOutOfSync, writeIfChanged } from './lib/generate-check.mjs';
import {
  readImplementerPromptContract,
  renderConciseImplementerPrompt,
  renderImplementerRedlines,
} from './lib/implementer-prompt-guidance.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');
const SOURCE_PATH = join(ROOT, 'config', 'implementer-prompt.schema.json');
const FULL_PATH = join(ROOT, 'skills', 'loom-subagent-driven-development', 'implementer-prompt.md');
const CONCISE_PATH = join(ROOT, 'skills', 'loom-subagent-driven-development', 'implementer-prompt.concise.md');

const OPEN = '<!-- loom:generate:implementer-redlines -->';
const CLOSE = '<!-- /loom:generate:implementer-redlines -->';

function injectRedlines(filePath, content) {
  const existing = readFileSync(filePath, 'utf-8');
  const startIdx = existing.indexOf(OPEN);
  const endIdx = existing.indexOf(CLOSE);
  if (
    existing.split(OPEN).length !== 2 ||
    existing.split(CLOSE).length !== 2 ||
    endIdx < startIdx + OPEN.length
  ) {
    throw new Error(`${filePath}: missing, duplicate or reversed implementer-redlines markers`);
  }
  return existing.slice(0, startIdx + OPEN.length) + '\n' + content + '\n' + existing.slice(endIdx);
}

const contract = readImplementerPromptContract(SOURCE_PATH);

console.log('Implementer prompt generation:\n');
writeIfChanged(FULL_PATH, injectRedlines(FULL_PATH, renderImplementerRedlines(contract)));
writeIfChanged(CONCISE_PATH, renderConciseImplementerPrompt(contract));
console.log('\n✔ Implementer prompt generation complete');
exitIfOutOfSync();
