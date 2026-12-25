// @ts-check
import { readFileSync } from 'node:fs';

/**
 * @typedef {{ id: string, full: string, concise: string }} HardRedline
 * @typedef {{
 *   version: number,
 *   maxConciseLines: number,
 *   hardRedlines: HardRedline[],
 *   conciseWorkflow: string[],
 *   conciseExample: { good: string, bad: string }
 * }} ImplementerPromptContract
 */

/**
 * @param {string} filePath
 * @returns {ImplementerPromptContract}
 */
export function readImplementerPromptContract(filePath) {
  const data = /** @type {ImplementerPromptContract} */ (
    JSON.parse(readFileSync(filePath, 'utf8'))
  );
  if (
    !data ||
    typeof data !== 'object' ||
    !Number.isInteger(data.maxConciseLines) ||
    data.maxConciseLines < 10 ||
    !Array.isArray(data.hardRedlines) ||
    data.hardRedlines.length === 0 ||
    !Array.isArray(data.conciseWorkflow) ||
    data.conciseWorkflow.length === 0 ||
    !data.conciseExample ||
    typeof data.conciseExample.good !== 'string' ||
    typeof data.conciseExample.bad !== 'string'
  ) {
    throw new Error(`Invalid implementer prompt contract: ${filePath}`);
  }
  const seen = new Set();
  for (const item of data.hardRedlines) {
    if (
      !item ||
      typeof item.id !== 'string' ||
      !/^[a-z][a-z0-9-]*$/.test(item.id) ||
      seen.has(item.id) ||
      typeof item.full !== 'string' ||
      !item.full.trim() ||
      typeof item.concise !== 'string' ||
      !item.concise.trim()
    ) {
      throw new Error(`Malformed hardRedline entry in ${filePath}`);
    }
    seen.add(item.id);
  }
  return data;
}

/**
 * @param {ImplementerPromptContract} contract
 * @returns {string}
 */
export function renderImplementerRedlines(contract) {
  return [
    '## 硬性红线（与精简指令同源）',
    '',
    ...contract.hardRedlines.map((item) => `- \`[${item.id}]\` ${item.full}`),
  ].join('\n');
}

/**
 * @param {ImplementerPromptContract} contract
 * @returns {string}
 */
export function renderConciseImplementerPrompt(contract) {
  const lines = [
    '<!-- Generated from config/implementer-prompt.schema.json; do not edit manually. -->',
    '# 编码实现者（精简指令）',
    '',
    '## 执行清单',
    ...contract.conciseWorkflow.map((step, index) => `${index + 1}. ${step}`),
    '',
    '## 硬性红线',
    ...contract.hardRedlines.map((item) => `- \`[${item.id}]\` ${item.concise}`),
    '',
    '## 测试正反例',
    '```js',
    `// GOOD: ${contract.conciseExample.good}`,
    `// BAD:  ${contract.conciseExample.bad}`,
    '```',
    '',
    '## 任务与上下文',
    '- 任务：`<tasks/TN.md 或修复指令>`',
    '- 约束：`<subagent-context.md 与项目事实>`',
  ];
  const rendered = lines.join('\n') + '\n';
  const count = rendered.trimEnd().split('\n').length;
  if (count > contract.maxConciseLines) {
    throw new Error(
      `Concise implementer prompt exceeds maxConciseLines (${count} > ${contract.maxConciseLines})`
    );
  }
  return rendered;
}
