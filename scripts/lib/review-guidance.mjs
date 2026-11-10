// @ts-check
import { readFileSync } from 'node:fs';
import { Ajv } from 'ajv';

/**
 * @typedef {{id: string, name: string, order: number, defaultSeverity: string,
 * description: string, checks: string[], source?: string | null, fallback?: string,
 * conditionalChecks?: {when: string, checks: string[]}[]}} ReviewDimension
 * @typedef {{version: number, dimensions: ReviewDimension[],
 * severity: Record<string, {label: string, blocksPipeline: boolean}>,
 * qualityReview: {dimensions: string[]}}} ReviewFramework
 */

const ajv = new Ajv({ allErrors: true, strict: true });
const validate = ajv.compile(
  JSON.parse(
    readFileSync(new URL('../../config/review-contract.schema.json', import.meta.url), 'utf8')
  )
);

/** @param {unknown} value @returns {ReviewFramework} */
export function validateReviewFramework(value) {
  if (!validate(value))
    throw new Error(`Invalid review framework: ${ajv.errorsText(validate.errors)}`);
  const framework = /** @type {ReviewFramework} */ (value);
  const ids = framework.dimensions.map((dimension) => dimension.id);
  if (new Set(ids).size !== ids.length) throw new Error('Review dimension IDs must be unique');
  if (framework.dimensions.some((dimension, index) => dimension.order !== index + 1))
    throw new Error('Review dimensions must have contiguous canonical order');
  if (JSON.stringify(ids) !== JSON.stringify(framework.qualityReview.dimensions))
    throw new Error('Quality review dimension references must match canonical order');
  for (const dimension of framework.dimensions) {
    if (!Object.hasOwn(framework.severity, dimension.defaultSeverity))
      throw new Error(`Unknown review severity: ${dimension.defaultSeverity}`);
  }
  return framework;
}

/** @param {string} path */
export function readReviewFramework(path) {
  return validateReviewFramework(JSON.parse(readFileSync(path, 'utf8')));
}

/** @param {string} value */
function tableText(value) {
  return value.replaceAll('|', '\\|').replace(/[\r\n]+/g, ' ');
}

/** @param {ReviewFramework} framework */
export function renderReviewSummary(framework) {
  const rows = framework.dimensions.map(
    (dimension) =>
      `| ${tableText(dimension.name)} | ${tableText(dimension.checks.slice(0, 2).join('、'))} |`
  );
  return [
    `### ${framework.dimensions.length} 维审查`,
    '',
    '| 维度 | 关键检查项 |',
    '|------|----------|',
    ...rows,
  ].join('\n');
}

/** @param {ReviewFramework} framework */
export function renderReviewDimensions(framework) {
  const sections = framework.dimensions.map((dimension) => {
    const lines = [
      `### 维度 ${dimension.order}：${dimension.name}（${framework.severity[dimension.defaultSeverity].label}）`,
      '',
      `<!-- review-dimension:${dimension.id} -->`,
      dimension.description,
      '',
      ...dimension.checks.map((check) => `- ${check}`),
    ];
    if (dimension.source) lines.push('', `规则来源：${dimension.source}`);
    for (const condition of dimension.conditionalChecks || []) {
      lines.push(
        '',
        `适用时（${condition.when}）：`,
        ...condition.checks.map((check) => `- ${check}`)
      );
    }
    if (dimension.fallback) lines.push('', `降级与限制：${dimension.fallback}`);
    return lines.join('\n');
  });
  return [
    `## Part 2：${framework.dimensions.length} 维质量审查`,
    '',
    '逐项说明适用性，不适用时写明原因；发现必须引用当前代码、调用方或实际证据。',
    '',
    ...sections,
  ].join('\n\n');
}
