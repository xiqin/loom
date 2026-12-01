import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  symlinkSync,
  truncateSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { supportsDevelopmentNode } from '../../scripts/check-development.mjs';
import { prepareDevelopmentDelivery } from '../../scripts/deliver-development.mjs';
import { captureCodeSnapshot } from '../../src/core/code-snapshot.js';
import {
  cleanupWorkspaces,
  cloneRepository,
  put,
  readJSON,
  useDevelopmentFixtureLint,
  workspace,
} from '../helpers/development-cleanup-project.js';

afterAll(cleanupWorkspaces);
const hasDevelopmentNode = supportsDevelopmentNode(process.version);
const itWithDevelopmentNode = it.skipIf(!hasDevelopmentNode);
const selectedTest = 'tests/unit/delivery-selected.test.js';
const otherTest = 'tests/unit/delivery-not-selected.test.js';
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
function manifestValue() {
  return {
    schema_version: 1,
    summary: '交付前重新核对开发检查证据',
    requirements: [
      {
        id: 'REQ-001',
        description: '交付状态来自实际检查',
        status: 'addressed',
        tests: [selectedTest],
      },
    ],
    changes: [{ path: 'scripts/deliver-development.mjs', summary: '新增只读交付入口' }],
    required_tests: [selectedTest],
    unverified: ['未做外部服务集成验收'],
  };
}
function writeManifest(change = () => {}) {
  const value = manifestValue();
  change(value);
  const file = join(workspace(), '交付清单 with spaces.json');
  writeFileSync(file, JSON.stringify(value, null, 2) + '\n');
  return file;
}
function fingerprint(directory) {
  return Object.fromEntries(
    readdirSync(directory, { recursive: true })
      .filter((file) => statSync(join(directory, file)).isFile())
      .map((file) => {
        const path = join(directory, file);
        return [file, { sha256: sha256(readFileSync(path)), modified: statSync(path).mtimeMs }];
      })
  );
}

describe('development delivery through real public API and CLI', () => {
  let project;
  let checks;
  let deliveryAPI;
  let report;
  let manifest;
  let marker;
  beforeAll(async () => {
    project = cloneRepository();
    deliveryAPI = await import(
      pathToFileURL(join(project, 'scripts/deliver-development.mjs')).href
    );
    put(
      project,
      selectedTest,
      [
        "import { it, expect } from 'vitest';",
        "import { appendFileSync } from 'node:fs';",
        "it('records one actual selected test execution', () => {",
        "  appendFileSync('outputs/delivery-executions.log', 'executed\\n');",
        '  expect(1).toBe(1);',
        '});',
        '',
      ].join('\n')
    );
    put(
      project,
      otherTest,
      "import { it, expect } from 'vitest';\nit('exists but was not selected', () => { expect(1).toBe(1); });\n"
    );
    put(project, 'outputs/ignored-change.js', '// Existing ignored fixture file.\n');
    manifest = writeManifest();
    marker = join(project, 'outputs/delivery-executions.log');
    if (!hasDevelopmentNode) return;

    useDevelopmentFixtureLint(project);
    checks = await import(pathToFileURL(join(project, 'scripts/check-development.mjs')).href);
    const result = await checks.runDevelopmentChecks({
      node: process.execPath,
      tests: [selectedTest],
      output: join(project, 'outputs/checked'),
    });
    expect(result.report.verdict, JSON.stringify(result.report)).toBe('pass');
    report = result.report_path;
    expect(readFileSync(marker, 'utf8')).toBe('executed\n');
  }, 180000);
  function cli(args) {
    return spawnSync(
      process.execPath,
      [join(project, 'scripts/deliver-development.mjs'), ...args],
      {
        cwd: project,
        encoding: 'utf8',
        windowsHide: true,
        timeout: 30000,
        maxBuffer: 1024 * 1024,
      }
    );
  }
  function copyReport(change) {
    const directory = join(workspace(), 'copied-report');
    cpSync(dirname(report), directory, { recursive: true });
    const value = readJSON(join(directory, 'report.json'));
    change(value, directory);
    writeFileSync(join(directory, 'report.json'), JSON.stringify(value));
    return join(directory, 'report.json');
  }
  function recordedExecutions() {
    return existsSync(marker) ? readFileSync(marker, 'utf8') : null;
  }
  itWithDevelopmentNode(
    'automatically verifies current evidence and returns a structured scoped delivery',
    async () => {
      const result = await deliveryAPI.prepareDevelopmentDelivery({ manifest, report });
      expect(result).toMatchObject({
        status: 'verified',
        exit_code: 0,
        errors: [],
        scope: 'repository-development-delivery-not-complete-acceptance',
        summary: '交付前重新核对开发检查证据',
        manifest: { path: manifest, sha256: sha256(readFileSync(manifest)) },
        requirements_coverage: { unaddressed: [], items: manifestValue().requirements },
        changes: manifestValue().changes,
        evidence: {
          required_tests: [selectedTest],
          missing_tests: [],
          report_verification: {
            status: 'pass',
            report_sha256: sha256(readFileSync(report)),
            selected_tests: [selectedTest],
          },
        },
        human_review: 'not_assessed',
      });
      expect(result.unverified).toContain('未做外部服务集成验收');
      expect(result.unverified).toContain('人工审查未完成');
      expect(result.requirements_coverage.authority).toContain('not-semantic-acceptance');
    }
  );
  itWithDevelopmentNode(
    'does not rerun selected tests, write state or change evidence across repeated deliveries',
    async () => {
      const before = fingerprint(dirname(report));
      const manifestBefore = readFileSync(manifest);
      const sourceBefore = captureCodeSnapshot(project);
      for (let attempt = 0; attempt < 2; attempt++)
        expect((await deliveryAPI.prepareDevelopmentDelivery({ manifest, report })).status).toBe(
          'verified'
        );
      expect(fingerprint(dirname(report))).toEqual(before);
      expect(readFileSync(manifest)).toEqual(manifestBefore);
      expect(captureCodeSnapshot(project)).toEqual(sourceBefore);
      expect(readFileSync(marker, 'utf8')).toBe('executed\n');
      expect(existsSync(join(project, '.loom'))).toBe(false);
    }
  );
  it('blocks delivery when no development report is supplied', async () => {
    const result = await deliveryAPI.prepareDevelopmentDelivery({ manifest });
    expect(result).toMatchObject({ status: 'blocked', exit_code: 2 });
    expect(result.errors.join('\n')).toContain('缺少开发检查报告');
  });
  it('blocks a missing report without producing a verified status', async () => {
    const result = await deliveryAPI.prepareDevelopmentDelivery({
      manifest,
      report: join(workspace(), 'missing.json'),
    });
    expect(result).toMatchObject({
      status: 'blocked',
      exit_code: 2,
      evidence: { report_verification: { status: 'invalid', selected_tests: [] } },
    });
  });
  itWithDevelopmentNode(
    'blocks a stale report after tracked source changes without rewriting it',
    async () => {
      const source = join(project, 'README.md');
      const before = readFileSync(source);
      const reportBefore = readFileSync(report);
      try {
        appendFileSync(source, '\nChanged after validation.\n');
        const result = await deliveryAPI.prepareDevelopmentDelivery({ manifest, report });
        expect(result).toMatchObject({
          status: 'blocked',
          exit_code: 2,
          evidence: { report_verification: { status: 'stale', selected_tests: [] } },
        });
        expect(readFileSync(report)).toEqual(reportBefore);
      } finally {
        writeFileSync(source, before);
      }
    }
  );
  itWithDevelopmentNode(
    'keeps deleted tracked paths in declared scope but blocks their now-stale evidence',
    async () => {
      const source = join(project, 'README.md');
      const before = readFileSync(source);
      const request = writeManifest((value) => {
        value.changes[0].path = 'README.md';
      });
      try {
        unlinkSync(source);
        const result = await deliveryAPI.prepareDevelopmentDelivery({ manifest: request, report });
        expect(result).toMatchObject({
          status: 'blocked',
          exit_code: 2,
          evidence: { report_verification: { status: 'stale' } },
        });
      } finally {
        writeFileSync(source, before);
      }
    }
  );
  itWithDevelopmentNode.each(['legacy', 'incomplete', 'invalid-log', 'invalid-summary'])(
    'blocks %s evidence without changing historical inputs',
    async (kind) => {
      const copied = copyReport((value, directory) => {
        if (kind === 'legacy') {
          value.schema_version = 1;
          delete value.source_binding;
        }
        if (kind === 'incomplete') {
          value.verdict = 'incomplete';
          value.finished_at = null;
          value.source_binding.status = 'captured';
          value.source_binding.after = null;
        }
        if (kind === 'invalid-log') appendFileSync(join(directory, 'lint.stdout.log'), 'tampered');
        if (kind === 'invalid-summary') value.summary.passed = 1000;
      });
      const before = fingerprint(dirname(copied));
      const result = await deliveryAPI.prepareDevelopmentDelivery({ manifest, report: copied });
      expect(result.status).toBe('blocked');
      expect(result.exit_code).toBe(2);
      expect(result.evidence.report_verification.status).toBe(
        kind === 'legacy' ? 'unbound' : kind === 'incomplete' ? 'incomplete' : 'invalid'
      );
      expect(fingerprint(dirname(copied))).toEqual(before);
    }
  );
  itWithDevelopmentNode(
    'blocks an unmet requirement even when all recorded checks pass',
    async () => {
      const request = writeManifest((value) => {
        value.requirements[0].status = 'not_addressed';
      });
      const result = await deliveryAPI.prepareDevelopmentDelivery({ manifest: request, report });
      expect(result).toMatchObject({
        status: 'blocked',
        exit_code: 1,
        requirements_coverage: { unaddressed: ['REQ-001'] },
        evidence: { report_verification: { status: 'pass' } },
      });
    }
  );
  itWithDevelopmentNode(
    'blocks a required test that exists but was not actually selected',
    async () => {
      const request = writeManifest((value) => {
        value.required_tests.push(otherTest);
        value.requirements[0].tests.push(otherTest);
      });
      const result = await deliveryAPI.prepareDevelopmentDelivery({ manifest: request, report });
      expect(result).toMatchObject({
        status: 'blocked',
        exit_code: 1,
        evidence: { missing_tests: [otherTest], report_verification: { status: 'pass' } },
      });
    }
  );
  itWithDevelopmentNode(
    'keeps quality-only scope visible and does not claim behavior tests ran',
    async () => {
      const result = await checks.runDevelopmentChecks({
        node: process.execPath,
        output: join(project, 'outputs/quality-only'),
      });
      expect(result.report.verdict).toBe('pass');
      const blocked = await deliveryAPI.prepareDevelopmentDelivery({
        manifest,
        report: result.report_path,
      });
      expect(blocked).toMatchObject({
        status: 'blocked',
        exit_code: 1,
        evidence: { missing_tests: [selectedTest] },
      });
      const request = writeManifest((value) => {
        value.required_tests = [];
        value.requirements[0].tests = [];
      });
      const delivery = await deliveryAPI.prepareDevelopmentDelivery({
        manifest: request,
        report: result.report_path,
      });
      expect(delivery).toMatchObject({
        status: 'verified',
        exit_code: 0,
        human_review: 'not_assessed',
      });
      expect(delivery.unverified).toContain('此检查报告未执行明确选择的行为测试');
    },
    180000
  );
  itWithDevelopmentNode(
    'returns a blocked failure for genuinely timed-out checks',
    async () => {
      const result = await checks.runDevelopmentChecks({
        node: process.execPath,
        timeoutMs: 1,
        output: join(project, 'outputs/timed-out'),
      });
      expect(result.report.verdict).toBe('fail');
      const delivery = await deliveryAPI.prepareDevelopmentDelivery({
        manifest,
        report: result.report_path,
      });
      expect(delivery).toMatchObject({
        status: 'blocked',
        exit_code: 1,
        evidence: { report_verification: { status: 'fail' } },
      });
    },
    60000
  );
  itWithDevelopmentNode(
    'uses the real CLI to generate delivery without re-executing selected commands',
    () => {
      const result = cli(['--manifest', manifest, '--report', report]);
      expect(result.error, result.stderr).toBeUndefined();
      expect(result.status, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout)).toMatchObject({ status: 'verified', exit_code: 0 });
      expect(readFileSync(marker, 'utf8')).toBe('executed\n');
    }
  );
  it('returns a nonzero structured CLI result when the report is missing', () => {
    const result = cli(['--manifest', manifest]);
    expect(result.status).toBe(2);
    expect(JSON.parse(result.stdout)).toMatchObject({ status: 'blocked', exit_code: 2 });
  });
  it('offers help without running tests or changing evidence', () => {
    const before = report ? fingerprint(dirname(report)) : null;
    const executions = recordedExecutions();
    const result = cli(['--help']);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('用法');
    if (report) expect(fingerprint(dirname(report))).toEqual(before);
    expect(recordedExecutions()).toBe(executions);
  });
  it('rejects execution flags instead of forwarding them to a command', () => {
    const executions = recordedExecutions();
    const args = ['--manifest', manifest, '--execute'];
    if (report) args.push('--report', report);
    const result = cli(args);
    expect(result.status).toBe(2);
    expect(JSON.parse(result.stderr)).toMatchObject({ status: 'blocked', exit_code: 2 });
    expect(recordedExecutions()).toBe(executions);
  });
  const invalid = {
    'caller supplied verified status': (v) => {
      v.status = 'verified';
    },
    'caller supplied human approval': (v) => {
      v.human_review = 'approved';
    },
    'unknown nested field': (v) => {
      v.requirements[0].approved = true;
    },
    'unsupported version': (v) => {
      v.schema_version = 2;
    },
    'blank summary': (v) => {
      v.summary = '   ';
    },
    'empty requirements': (v) => {
      v.requirements = [];
    },
    'duplicate requirement ID': (v) => {
      v.requirements.push({ ...v.requirements[0] });
    },
    'duplicate change': (v) => {
      v.changes.push({ ...v.changes[0] });
    },
    'absolute change': (v) => {
      v.changes[0].path = '/outside.js';
    },
    'Windows absolute change': (v) => {
      v.changes[0].path = 'C:/outside.js';
    },
    'escaping change': (v) => {
      v.changes[0].path = '../outside.js';
    },
    'noncanonical change': (v) => {
      v.changes[0].path = './package.json';
    },
    'backslash change': (v) => {
      v.changes[0].path = 'scripts\\deliver-development.mjs';
    },
    'ignored change': (v) => {
      v.changes[0].path = 'outputs/ignored-change.js';
    },
    'missing change': (v) => {
      v.changes[0].path = 'scripts/not-present.js';
    },
    'wildcard test': (v) => {
      v.required_tests = ['tests/unit/*.test.js'];
    },
    'directory as test': (v) => {
      v.required_tests = ['tests/unit'];
    },
    'duplicate test': (v) => {
      v.required_tests.push(selectedTest);
    },
    'requirement test not required': (v) => {
      v.requirements[0].tests = [otherTest];
    },
  };
  it.each(Object.keys(invalid))('blocks invalid declaration: %s', async (name) => {
    const request = writeManifest(invalid[name]);
    const before = readFileSync(request);
    const executions = recordedExecutions();
    const result = await deliveryAPI.prepareDevelopmentDelivery({ manifest: request, report });
    expect(result).toMatchObject({ status: 'blocked', exit_code: 2 });
    expect(result.errors.length).toBeGreaterThan(0);
    expect(result.errors.join('\n')).not.toContain('缺少开发检查报告');
    expect(readFileSync(request)).toEqual(before);
    expect(recordedExecutions()).toBe(executions);
  });
});

describe('delivery input file errors', () => {
  it('blocks a missing manifest option', async () => {
    expect(await prepareDevelopmentDelivery()).toMatchObject({ status: 'blocked', exit_code: 2 });
  });
  it.each(['not JSON', '[]', 'null', '{}'])('blocks malformed manifest %s', async (text) => {
    const file = join(workspace(), 'bad.json');
    writeFileSync(file, text);
    const result = await prepareDevelopmentDelivery({ manifest: file });
    expect(result).toMatchObject({ status: 'blocked', exit_code: 2 });
    expect(readFileSync(file, 'utf8')).toBe(text);
  });
  it('blocks a missing manifest file', async () => {
    expect(
      await prepareDevelopmentDelivery({ manifest: join(workspace(), 'missing.json') })
    ).toMatchObject({ status: 'blocked', exit_code: 2 });
  });
  it('blocks an oversized manifest with bounded reading', async () => {
    const file = join(workspace(), 'large.json');
    writeFileSync(file, '{}');
    truncateSync(file, 1024 * 1024 + 1);
    expect(await prepareDevelopmentDelivery({ manifest: file })).toMatchObject({
      status: 'blocked',
      exit_code: 2,
    });
  });
  it('blocks a directory or junction instead of reading it as a manifest', async () => {
    const root = workspace();
    const target = join(root, 'target');
    const link = join(root, 'request.json');
    mkdirSync(target);
    symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');
    expect(await prepareDevelopmentDelivery({ manifest: link })).toMatchObject({
      status: 'blocked',
      exit_code: 2,
    });
  });
});
