#!/usr/bin/env node
// @ts-check
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { qualityPath } from '../src/core/quality-profile.js';
import {
  readReviewFramework,
  renderReviewSummary,
  renderReviewDimensions,
} from './lib/review-guidance.mjs';
import {
  readImplementerPromptContract,
  renderConciseImplementerPrompt,
  renderImplementerRedlines,
} from './lib/implementer-prompt-guidance.mjs';

/** @typedef {{id: string, sourceFile: string, outputPath: string}} TemplateRecord */
/** @typedef {{id: string, heading: string, content: string, injectTo: string[]}} SharedRule */

const reviewOpen = '<!-- loom:generate:review-summary -->';
const reviewClose = '<!-- /loom:generate:review-summary -->';
const dimensionOpen = '<!-- loom:generate:review-dimensions -->';
const dimensionClose = '<!-- /loom:generate:review-dimensions -->';
const redlinesOpen = '<!-- loom:generate:implementer-redlines -->';
const redlinesClose = '<!-- /loom:generate:implementer-redlines -->';

/** @param {string} text @param {string} open @param {string} close */
function generatedSection(text, open, close) {
  if (text.split(open).length !== 2 || text.split(close).length !== 2)
    throw new Error(`Missing or duplicate generated section markers: ${open}`);
  const start = text.indexOf(open) + open.length;
  const end = text.indexOf(close);
  if (end < start) throw new Error(`Reversed generated section markers: ${open}`);
  return text.slice(start, end).trim();
}

/** @param {string} root */
export function checkGuidance(root) {
  /** @type {string[]} */
  const errors = [];
  const checked = new Set();
  let entryLines = 0;
  let dimensionCount = 0;
  /** @param {string} file */
  const read = (file) => {
    checked.add(file);
    return readFileSync(qualityPath(root, file), 'utf8').replace(/\r\n/g, '\n');
  };
  /** @param {string} file @param {string} open @param {string} close @param {string} expected */
  const section = (file, open, close, expected) => {
    if (generatedSection(read(file), open, close) !== expected.trim())
      errors.push(`Generated guidance is stale: ${file} (${open})`);
  };
  const checkReview = () => {
    const framework = readReviewFramework(qualityPath(root, 'config/review.schema.json'));
    checked.add('config/review.schema.json');
    dimensionCount = framework.dimensions.length;
    if (
      dimensionCount !== 7 ||
      !framework.dimensions.some((dimension) => dimension.id === 'complexity-necessity')
    )
      errors.push(
        'Default review framework must retain seven dimensions including complexity-necessity'
      );
    for (const file of ['README.md', 'skills/loom-using-loom/SKILL.md'])
      section(file, reviewOpen, reviewClose, renderReviewSummary(framework));
    section(
      'skills/loom-subagent-driven-development/combined-reviewer-prompt.md',
      dimensionOpen,
      dimensionClose,
      renderReviewDimensions(framework)
    );
  };
  const checkTemplates = () => {
    const templates = JSON.parse(read('config/templates.schema.json'));
    if (!Array.isArray(templates?.templates)) throw new Error('Invalid template catalog');
    const records = /** @type {TemplateRecord[]} */ (templates.templates);
    for (const [id, sourceFile, outputPath] of [
      ['agents', 'templates/agents.md', 'AGENTS.md'],
      ['agent-workflow', 'templates/agent-workflow.md', '.loom/contexts/agent-workflow.md'],
    ]) {
      const matches = records.filter((record) => record?.id === id);
      if (
        matches.length !== 1 ||
        matches[0].sourceFile !== sourceFile ||
        matches[0].outputPath !== outputPath
      )
        errors.push(`Missing or inconsistent entry template declaration: ${id}`);
    }
    const entry = read('templates/agents.md');
    entryLines = entry.trimEnd().split('\n').length;
    if (entryLines > 80) errors.push(`Persistent entry exceeds 80 lines: ${entryLines}`);
    for (const token of [
      '.loom/contexts/agent-workflow.md',
      '.loom/rules/constitution.md',
      'requirements.json',
      'traceability.json',
      '阶段压缩可选',
    ]) {
      if (!entry.includes(token))
        errors.push(`Persistent entry lost required index/constraint: ${token}`);
    }
    const guide = read('templates/agent-workflow.md');
    for (const token of [
      'supplied assessment',
      'AI assessment',
      'owns',
      'baseline',
      'mapped',
      'human-approval',
      '阶段压缩可选',
      'actor',
    ]) {
      if (!guide.includes(token)) errors.push(`Workflow guide lost required constraint: ${token}`);
    }
    const pkg = JSON.parse(read('package.json'));
    if (!Array.isArray(pkg.files) || !pkg.files.includes('templates/'))
      errors.push('Package must distribute actual initialization templates');
  };
  const checkSharedRules = () => {
    const ruleData = JSON.parse(read('config/shared-rules.json'));
    if (!Array.isArray(ruleData?.rules)) throw new Error('Invalid shared guidance rules');
    const rules = /** @type {SharedRule[]} */ (ruleData.rules);
    if (!rules.some((rule) => rule?.id === 'independent-failure-signal'))
      errors.push('Missing independent failure-signal guidance rule');
    for (const rule of rules) {
      if (
        !rule ||
        !/^[a-z][a-z0-9-]*$/.test(rule.id) ||
        typeof rule.heading !== 'string' ||
        typeof rule.content !== 'string' ||
        !Array.isArray(rule.injectTo)
      )
        throw new Error('Malformed shared guidance rule');
      for (const target of rule.injectTo) {
        if (typeof target !== 'string' || !/^loom-[a-z0-9-]+$/.test(target))
          throw new Error('Invalid shared guidance target');
        section(
          `skills/${target}/SKILL.md`,
          `<!-- loom:generate:rule:${rule.id} -->`,
          `<!-- /loom:generate:rule:${rule.id} -->`,
          `**${rule.heading}**\n\n${rule.content}`
        );
      }
    }
  };
  const checkKnownClaims = () => {
    for (const [file, pattern] of /** @type {[string, RegExp][]} */ ([
      ['templates/constitution.md', /每个function添加注释/],
      ['skills/loom-systematic-debugging/SKILL.md', /首次修复率约\s*95%/],
      [
        'skills/loom-subagent-driven-development/SKILL.md',
        /4-15x|涉及 3 个以上 task 文件|预计改动 5 个以上源文件/,
      ],
      ['skills/loom-pipeline-selector/SKILL.md', /AI 返回\s*`\{\s*steps/],
      [
        'skills/loom-subagent-driven-development/test-reporter-prompt.md',
        /预先存在的失败（无新增）.*标记 WARN，不阻断/,
      ],
    ])) {
      if (pattern.test(read(file))) errors.push(`Known contradictory guidance returned: ${file}`);
    }
  };
  const checkImplementerPrompts = () => {
    const contract = readImplementerPromptContract(
      qualityPath(root, 'config/implementer-prompt.schema.json')
    );
    checked.add('config/implementer-prompt.schema.json');
    section(
      'skills/loom-subagent-driven-development/implementer-prompt.md',
      redlinesOpen,
      redlinesClose,
      renderImplementerRedlines(contract)
    );
    const conciseFile = 'skills/loom-subagent-driven-development/implementer-prompt.concise.md';
    const expectedConcise = renderConciseImplementerPrompt(contract).replace(/\r\n/g, '\n');
    const actualConcise = read(conciseFile);
    if (actualConcise !== expectedConcise) {
      errors.push(`Generated guidance is stale: ${conciseFile}`);
    }
    const lineCount = actualConcise.trimEnd().split('\n').length;
    if (lineCount > contract.maxConciseLines) {
      errors.push(
        `Concise implementer prompt exceeds ${contract.maxConciseLines} lines: ${lineCount}`
      );
    }
    for (const item of contract.hardRedlines) {
      if (!actualConcise.includes(`[${item.id}]`)) {
        errors.push(`Concise implementer prompt missing hard redline: ${item.id}`);
      }
    }
  };
  try {
    checkReview();
    checkTemplates();
    checkSharedRules();
    checkImplementerPrompts();
    checkKnownClaims();
  } catch (error) {
    errors.push(error instanceof Error ? error.message : String(error));
  }
  return {
    ok: !errors.length,
    errors,
    checked_files: checked.size,
    entry_lines: entryLines,
    review_dimensions: dimensionCount,
    semantic_verification: 'not_performed',
    assurance: 'mechanical-guidance-contracts-not-agent-behavior',
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { values } = parseArgs({ options: { cwd: { type: 'string', default: process.cwd() } } });
    const result = checkGuidance(resolve(values.cwd));
    console.log(JSON.stringify(result, null, 2));
    process.exitCode = result.ok ? 0 : 1;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
