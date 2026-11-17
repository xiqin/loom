#!/usr/bin/env node
// @ts-check
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { readBoundedRegularFile, verifyDevelopmentReport } from './check-development.mjs';

/**
 * @typedef {{schema_version:1,summary:string,
 * requirements:{id:string,description:string,status:'addressed'|'not_addressed',tests:string[]}[],
 * changes:{path:string,summary:string}[],required_tests:string[],unverified:string[]}} DeliveryManifest
 * @typedef {Awaited<ReturnType<typeof verifyDevelopmentReport>>} ReportVerification
 */
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const notAssessed = [
  '人工审查未完成',
  '本报告不代表完整套件、安全审计或模型评测已完成',
  '需求覆盖和改动范围为执行者声明，测试选择核对不等于需求语义验收',
];

/** @param {string} value */
function repositoryPath(value) {
  const parts = value.split('/');
  if (
    isAbsolute(value) ||
    /[\\:\0\r\n]/.test(value) ||
    parts.some((part) => part === '' || part === '.' || part === '..')
  )
    throw new Error(`必须是规范的仓库相对路径：${value}`);
  return value;
}

/** @param {string} value */
function testPath(value) {
  repositoryPath(value);
  if (!/^tests\/.+\.(?:test|spec)\.[cm]?[jt]sx?$/.test(value) || /[*?{}[\]!]/.test(value))
    throw new Error(`必须是明确的 tests/ 测试文件：${value}`);
}

/** @param {DeliveryManifest} manifest */
function validateReferences(manifest) {
  const ids = manifest.requirements.map((item) => item.id);
  const paths = manifest.changes.map((item) => repositoryPath(item.path));
  if (new Set(ids).size !== ids.length) throw new Error('需求 ID 不能重复');
  if (new Set(paths).size !== paths.length) throw new Error('改动路径不能重复');
  for (const file of manifest.required_tests) testPath(file);
  for (const requirement of manifest.requirements) {
    for (const file of requirement.tests) {
      testPath(file);
      if (!manifest.required_tests.includes(file))
        throw new Error(`需求 ${requirement.id} 引用了未列为必需测试的文件：${file}`);
    }
  }
}

/** @param {string} file */
async function readManifest(file) {
  const bytes = readBoundedRegularFile(file, 1024 * 1024);
  const value = /** @type {unknown} */ (JSON.parse(bytes.toString('utf8')));
  const { Ajv } = await import('ajv');
  const ajv = new Ajv({ allErrors: true, strict: true });
  const validate = ajv.compile(
    JSON.parse(
      readFileSync(new URL('../config/development-delivery.schema.json', import.meta.url), 'utf8')
    )
  );
  if (!validate(value)) throw new Error(`交付清单无效：${ajv.errorsText(validate.errors)}`);
  const manifest = /** @type {DeliveryManifest} */ (value);
  validateReferences(manifest);
  return { manifest, sha256: createHash('sha256').update(bytes).digest('hex') };
}

/** @param {DeliveryManifest} manifest */
function validateChangeScope(manifest) {
  const files = new Set(
    execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], {
      cwd: root,
      encoding: 'utf8',
      windowsHide: true,
      timeout: 10000,
      maxBuffer: 64 * 1024 * 1024,
    })
      .split('\0')
      .filter(Boolean)
  );
  for (const change of manifest.changes) {
    if (!files.has(change.path)) throw new Error(`改动路径不在工作区快照清单内：${change.path}`);
  }
}

function emptyDelivery() {
  return {
    schema_version: 1,
    scope: 'repository-development-delivery-not-complete-acceptance',
    status: 'blocked',
    exit_code: 2,
    generated_at: new Date().toISOString(),
    summary: /** @type {string|null} */ (null),
    manifest: {
      path: /** @type {string|null} */ (null),
      sha256: /** @type {string|null} */ (null),
    },
    requirements_coverage: {
      authority: 'self-reported-with-test-selection-cross-check-not-semantic-acceptance',
      items: /** @type {DeliveryManifest['requirements']} */ ([]),
      unaddressed: /** @type {string[]} */ ([]),
    },
    changes: /** @type {DeliveryManifest['changes']} */ ([]),
    evidence: {
      report_verification: /** @type {ReportVerification|null} */ (null),
      required_tests: /** @type {string[]} */ ([]),
      missing_tests: /** @type {string[]} */ ([]),
    },
    human_review: 'not_assessed',
    unverified: [...notAssessed],
    errors: /** @type {string[]} */ ([]),
  };
}

/** @param {ReturnType<typeof emptyDelivery>} delivery @param {DeliveryManifest} manifest
 * @param {ReportVerification} verification */
function assessDelivery(delivery, manifest, verification) {
  delivery.evidence.report_verification = verification;
  delivery.evidence.missing_tests = manifest.required_tests.filter(
    (file) => !verification.selected_tests.includes(file)
  );
  if (verification.status !== 'pass') {
    delivery.errors.push(`开发检查报告复核未通过：${verification.status}`, ...verification.errors);
    delivery.exit_code = verification.status === 'fail' ? 1 : 2;
  } else if (
    delivery.requirements_coverage.unaddressed.length ||
    delivery.evidence.missing_tests.length
  ) {
    delivery.errors.push('仍有未满足的需求或未执行的必需测试');
    delivery.exit_code = 1;
  } else {
    delivery.status = 'verified';
    delivery.exit_code = 0;
  }
  if (verification.status === 'pass' && !verification.selected_tests.length)
    delivery.unverified.push('此检查报告未执行明确选择的行为测试');
}

/** @param {ReturnType<typeof emptyDelivery>} delivery @param {DeliveryManifest} manifest */
function describeDelivery(delivery, manifest) {
  delivery.summary = manifest.summary;
  delivery.requirements_coverage.items = manifest.requirements;
  delivery.requirements_coverage.unaddressed = manifest.requirements
    .filter((item) => item.status !== 'addressed')
    .map((item) => item.id);
  delivery.changes = manifest.changes;
  delivery.evidence.required_tests = manifest.required_tests;
  delivery.unverified = [...new Set([...notAssessed, ...manifest.unverified])];
}

/** Generate a local delivery only after revalidation; never execute report commands or write state.
 * @param {{manifest?:string,report?:string}} options */
export async function prepareDevelopmentDelivery({
  manifest: manifestFile,
  report: reportFile,
} = {}) {
  const delivery = emptyDelivery();
  try {
    if (typeof manifestFile !== 'string' || !manifestFile.trim())
      throw new Error('必须提供交付清单 --manifest');
    delivery.manifest.path = resolve(root, manifestFile);
    const { manifest, sha256 } = await readManifest(delivery.manifest.path);
    delivery.manifest.sha256 = sha256;
    describeDelivery(delivery, manifest);
    validateChangeScope(manifest);
    if (typeof reportFile !== 'string' || !reportFile.trim())
      throw new Error('缺少开发检查报告 --report');
    const verification = await verifyDevelopmentReport(resolve(root, reportFile));
    assessDelivery(delivery, manifest, verification);
  } catch (error) {
    delivery.errors.push(error instanceof Error ? error.message : String(error));
  }
  delivery.generated_at = new Date().toISOString();
  return delivery;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { values } = parseArgs({
      options: {
        manifest: { type: 'string' },
        report: { type: 'string' },
        help: { type: 'boolean', default: false },
      },
    });
    if (values.help) {
      console.log(
        '用法：node scripts/deliver-development.mjs --manifest <交付清单.json> --report <report.json>\n只读复核后向 stdout 输出交付摘要，不运行检查或写入状态。0 所选范围 verified；1 检查失败、需求或测试不足；2 清单、报告或新鲜度错误。'
      );
    } else {
      const result = await prepareDevelopmentDelivery(values);
      console.log(JSON.stringify(result, null, 2));
      process.exitCode = result.exit_code;
    }
  } catch (error) {
    console.error(
      JSON.stringify({
        status: 'blocked',
        exit_code: 2,
        errors: [error instanceof Error ? error.message : String(error)],
      })
    );
    process.exitCode = 2;
  }
}
