import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validatePlan } from '../../skills/loom-writing-plans/scripts/validate-plan.mjs';
import { evaluateComplexityFloor } from '../../src/core/task-scheduler.js';
import {
  generateImplementationPacket,
  validateImplementationExpectations,
  validateImplementationPacket,
} from '../../src/core/implementation-packets.js';
import { normalizeModelIdentity } from '../../src/core/model-identity.js';
import { PipelineStateStore } from '../../src/core/state-store.js';
import { buildReceipt } from '../../src/core/receipts.js';
import { recordReview } from '../../src/core/review-gates.js';
import { captureOwnershipBase, captureTaskBaseline, validateOwnership, validateTaskOwnership } from '../../src/core/ownership.js';
import { checkBaselineRevertTestStrength, checkDiffShortcuts } from '../../src/core/diff-quality.js';
import { git } from '../helpers/verification-project.js';
import { cleanupPolicyProject, policyEngine, policyProject, writeTask as writePolicyTask } from '../helpers/policy-project.js';

const tempDirs = [];
const policyProjects = [];

function makeTempDir(prefix = 'loom-p0-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
  for (const project of policyProjects.splice(0)) {
    cleanupPolicyProject(project);
  }
});

function createPlanFixture({ taskFrontmatter, taskBody, extraFiles = {} }) {
  const root = makeTempDir('loom-plan-');
  const specDir = join(root, 'specs', 'feat');
  mkdirSync(join(specDir, 'tasks'), { recursive: true });
  for (const [rel, content] of Object.entries(extraFiles)) {
    const abs = join(root, rel);
    mkdirSync(join(abs, '..'), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
  writeFileSync(join(specDir, 'spec.md'), '# Spec\n\n- REQ-001: behavior works\n', 'utf8');
  writeFileSync(
    join(specDir, 'plan.md'),
    '# Plan\n\n## Task Overview\n\n- [T1](tasks/T1.md)\n\n## Dependencies\n\nNone\n',
    'utf8'
  );
  writeFileSync(
    join(specDir, 'tasks', 'T1.md'),
    `---\n${taskFrontmatter}\n---\n${taskBody}`,
    'utf8'
  );
  return { root, specDir };
}

const VALID_MEDIUM_BODY = `# Task 1: Auth Handler

## 复杂度
medium，原因：多行为校验

## 接口契约
- \`src/auth.js\` -> \`export function verifyToken(token)\`
- 错误语义：令牌无效抛出 AuthError

## 参考实现
- 同层样例：\`src/existing.js#sample\`

## 已定决策
- 直接校验签名，不新增抽象层

## 禁止项
- 不修改 owns 之外的文件

## 失败路径
- 空令牌 -> 抛出 AuthError('EMPTY')

## 依赖
无

## 涉及文件
- \`src/auth.js\`

## 实现步骤
- [ ] 实现 verifyToken

## 验收映射
| Requirement ID | Behavior ID | 验收标准 |
|---|---|---|
| REQ-001 | REQ-001-B01 | 正常返回用户 |

## 测试步骤
- [ ] 编写行为测试
`;

describe('P0: complexity enum, floor, and medium/high contract validation', () => {
  it('rejects unsupported complexity values in plan validation', () => {
    const { root, specDir } = createPlanFixture({
      taskFrontmatter: [
        'owns: [src/a.js]',
        'reads: []',
        'depends_on: []',
        'requirements: [REQ-001]',
        'behavior_ids: [REQ-001-B01]',
        'complexity: urgent',
      ].join('\n'),
      taskBody: '# Task 1\n复杂度: urgent\n依赖: 无\n涉及文件: src/a.js\n验收映射: REQ-001\n测试: unit\n- [ ] step 1\n',
    });
    const result = validatePlan({ specDir, projectRoot: root });
    expect(result.ok).toBe(false);
    expect(result.errors.some(e => e.includes('must be one of: low, medium, high'))).toBe(true);
  });

  it('enforces default complexity floor rules', () => {
    expect(evaluateComplexityFloor({ owns: ['a.js', 'b.js', 'c.js'] }).minComplexity).toBe('medium');
    expect(evaluateComplexityFloor({ depends_on: ['T1', 'T2'] }).minComplexity).toBe('medium');
    expect(
      evaluateComplexityFloor({ behavior_ids: ['REQ-001-B01', 'REQ-001-B02', 'REQ-001-B03', 'REQ-001-B04'] })
        .minComplexity
    ).toBe('medium');
    expect(evaluateComplexityFloor({ owns: ['a.js'] }, 'Command: UNKNOWN').minComplexity).toBe('medium');
    expect(evaluateComplexityFloor({ owns: ['a.js'], touches_public_api: true }).minComplexity).toBe('high');
    expect(evaluateComplexityFloor({ owns: ['a.js'], security_sensitive: true }).minComplexity).toBe('high');
  });

  it('fails validatePlan when declared complexity is below required floor', () => {
    const { root, specDir } = createPlanFixture({
      taskFrontmatter: [
        'owns: [src/a.js, src/b.js, src/c.js]',
        'reads: []',
        'depends_on: []',
        'requirements: [REQ-001]',
        'behavior_ids: [REQ-001-B01]',
        'complexity: low',
      ].join('\n'),
      taskBody: '# Task 1\n复杂度: low\n依赖: 无\n涉及文件: src/a.js\n验收映射: REQ-001\n测试: unit\n- [ ] step 1\n',
    });

    const result = validatePlan({ specDir, projectRoot: root });
    expect(result.ok).toBe(false);
    expect(result.errors.some(e => e.includes('below required minimum "medium"'))).toBe(true);
  });

  it('passes medium task when all 5 contract sections and real reference path exist', () => {
    const { root, specDir } = createPlanFixture({
      taskFrontmatter: [
        'owns: [src/auth.js]',
        'reads: []',
        'depends_on: []',
        'requirements: [REQ-001]',
        'behavior_ids: [REQ-001-B01]',
        'complexity: medium',
      ].join('\n'),
      taskBody: VALID_MEDIUM_BODY,
      extraFiles: { 'src/existing.js': 'export function sample() { return 1; }\n' },
    });

    const result = validatePlan({ specDir, projectRoot: root });
    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);
  });

  it('rejects medium task missing contract sections or citing nonexistent reference path', () => {
    const { root, specDir } = createPlanFixture({
      taskFrontmatter: [
        'owns: [src/auth.js]',
        'reads: []',
        'depends_on: []',
        'requirements: [REQ-001]',
        'behavior_ids: [REQ-001-B01]',
        'complexity: medium',
      ].join('\n'),
      taskBody: VALID_MEDIUM_BODY.replace('## 失败路径\n- 空令牌 -> 抛出 AuthError(\'EMPTY\')\n', ''),
    });

    const result = validatePlan({ specDir, projectRoot: root });
    expect(result.ok).toBe(false);
    expect(result.errors.some(e => e.includes('失败路径'))).toBe(true);
    expect(result.errors.some(e => e.includes('reference implementation path does not exist: src/existing.js'))).toBe(true);
  });

  it('warns when interface contract introduces a new interface without production rationale', () => {
    const { root, specDir } = createPlanFixture({
      taskFrontmatter: [
        'owns: [src/auth.js]',
        'reads: []',
        'depends_on: []',
        'requirements: [REQ-001]',
        'behavior_ids: [REQ-001-B01]',
        'complexity: medium',
      ].join('\n'),
      taskBody: VALID_MEDIUM_BODY
        .replace('export function verifyToken(token)', 'interface TokenStore { get(): string }')
        .replace('直接校验签名，不新增抽象层', '直接校验签名'),
      extraFiles: { 'src/existing.js': 'export function sample() { return 1; }\n' },
    });

    const result = validatePlan({ specDir, projectRoot: root });
    expect(result.ok).toBe(true);
    expect(result.warnings.some(w => w.includes('production caller and business rationale'))).toBe(true);
  });
});

describe('P0: frozen implementation packet expectations check', () => {
  it('passes --check-expectations after executing updates traceability tests/evidence and behavior status, but fails if expectations drift', () => {
    const root = makeTempDir('loom-packet-');
    const specDir = join(root, 'specs', 'feat');
    mkdirSync(join(specDir, 'tasks'), { recursive: true });
    mkdirSync(join(root, 'tests'), { recursive: true });
    mkdirSync(join(specDir, 'evidence'), { recursive: true });

    writeFileSync(join(specDir, 'spec.md'), '# Spec\nREQ-001: check\n', 'utf8');
    writeFileSync(join(specDir, 'plan.md'), '# Plan\n- [T1](tasks/T1.md)\n', 'utf8');
    writeFileSync(
      join(specDir, 'tasks', 'T1.md'),
      '---\nowns: [src/a.js]\nreads: []\ndepends_on: []\nrequirements: [REQ-001]\nbehavior_ids: [REQ-001-B01]\ncomplexity: low\n---\n# T1\n',
      'utf8'
    );
    const requirements = {
      requirements: [
        {
          id: 'REQ-001',
          status: 'failing',
          types: ['functional'],
          required_categories: ['happy-path'],
          acceptance: ['returns 42'],
          behaviors: [
            {
              id: 'REQ-001-B01',
              category: 'happy-path',
              description: 'returns expected answer',
              status: 'failing',
              acceptance: ['returns 42'],
              test_plan: { strategy: 'behavior', inputs: ['input'], expected: ['42'], coverage_target: 'happy' },
            },
          ],
        },
      ],
    };
    writeFileSync(join(specDir, 'requirements.json'), JSON.stringify(requirements, null, 2), 'utf8');
    const traceability = {
      requirements: {
        'REQ-001': {
          tasks: ['T1'],
          tests: [],
          evidence: [],
          behaviors: { 'REQ-001-B01': { tasks: ['T1'], tests: [], evidence: [] } },
        },
      },
    };
    writeFileSync(join(specDir, 'traceability.json'), JSON.stringify(traceability, null, 2), 'utf8');

    expect(generateImplementationPacket(specDir, 'T1').ok).toBe(true);

    // Simulate executing stage updating traceability tests/evidence and flipping behavior status.
    writeFileSync(join(root, 'tests', 'a.test.js'), 'test\n', 'utf8');
    writeFileSync(join(specDir, 'evidence', 'run.log'), 'pass\n', 'utf8');
    traceability.requirements['REQ-001'].tests = ['tests/a.test.js'];
    traceability.requirements['REQ-001'].evidence = ['evidence/run.log'];
    traceability.requirements['REQ-001'].behaviors['REQ-001-B01'].tests = ['tests/a.test.js'];
    traceability.requirements['REQ-001'].behaviors['REQ-001-B01'].evidence = ['evidence/run.log'];
    writeFileSync(join(specDir, 'traceability.json'), JSON.stringify(traceability, null, 2), 'utf8');
    requirements.requirements[0].behaviors[0].status = 'passing';
    writeFileSync(join(specDir, 'requirements.json'), JSON.stringify(requirements, null, 2), 'utf8');

    // Full check detects stale inputs, while expectations check remains valid.
    expect(validateImplementationPacket(specDir, 'T1').ok).toBe(false);
    expect(validateImplementationExpectations(specDir, 'T1')).toMatchObject({
      ok: true,
      errors: [],
      mode: 'expectations',
    });

    // Mutating frozen expected outcome must fail expectations check.
    requirements.requirements[0].behaviors[0].test_plan.expected = ['99'];
    writeFileSync(join(specDir, 'requirements.json'), JSON.stringify(requirements, null, 2), 'utf8');
    const drifted = validateImplementationExpectations(specDir, 'T1');
    expect(drifted.ok).toBe(false);
    expect(drifted.errors.join(' ')).toContain('Frozen expectations changed');
  });
});

describe('P0: model identity validation across handoff, task state, and v3 review receipts', () => {
  it('normalizes valid identities and rejects fabricated unknown models', () => {
    expect(normalizeModelIdentity({ host: 'opencode', model: 'model-x', tier: 'standard', source: 'host' })).toEqual({
      host: 'opencode',
      model: 'model-x',
      tier: 'standard',
      source: 'host',
    });
    expect(normalizeModelIdentity({ source: 'unknown' })).toEqual({
      host: null,
      model: null,
      tier: null,
      source: 'unknown',
    });
    expect(() => normalizeModelIdentity({ source: 'unknown', model: 'guessed' })).toThrow(/must be null/);
    expect(() => normalizeModelIdentity({ source: 'declared', model: null })).toThrow(/nonempty string/);
  });

  it('persists executed_by / reviewed_by in task state, handoffs, and review receipts', () => {
    const p = policyProject();
    policyProjects.push(p);
    const store = new PipelineStateStore(p.specDir, { projectRoot: p.root });
    store.updateTask('T1', {
      status: 'done',
      executed_by: { host: 'claude-code', model: 'claude-test', tier: 'strong', source: 'declared' },
    });
    expect(store.readTask('T1').executed_by).toEqual({
      host: 'claude-code',
      model: 'claude-test',
      tier: 'strong',
      source: 'declared',
    });

    store.writeHandoff('T1', {
      status: 'done',
      summary: 'completed T1',
      executed_by: { source: 'unknown' },
    });
    expect(store.readHandoff('T1').executed_by).toEqual({
      host: null,
      model: null,
      tier: null,
      source: 'unknown',
    });

    writeFileSync(join(p.specDir, 'evidence', 'review.md'), 'verdict: PASS\n', 'utf8');
    writeFileSync(join(p.specDir, 'findings', 'current.json'), '{"findings":[]}\n', 'utf8');
    const reviewRes = recordReview({
      projectRoot: p.root,
      specDir: 'specs/feature',
      taskId: 'T1',
      role: 'standards',
      actor: 'reviewer-a',
      verdict: 'pass',
      reportFile: 'evidence/review.md',
      findingsFile: 'findings/current.json',
      reviewedBy: { host: 'opencode', model: 'model-rev', tier: 'strong', source: 'host' },
    });
    expect(reviewRes.ok).toBe(true);
    const saved = JSON.parse(readFileSync(reviewRes.path, 'utf8'));
    expect(saved.reviewed_by).toEqual({
      host: 'opencode',
      model: 'model-rev',
      tier: 'strong',
      source: 'host',
    });

    const invalidReceipt = buildReceipt({
      kind: 'implementation',
      stage: 'executing',
      specDir: p.specDir,
      gitBinding: false,
      executedBy: { source: 'unknown', model: 'fake' },
    });
    expect(invalidReceipt.ok).toBe(false);
  });
});

describe('P0: per-task ownership, diff shortcut gate, and baseline-revert test strength', () => {
  it('checks per-task ownership without blaming T2 for T1 prior uncommitted edits', () => {
    const p = policyProject();
    policyProjects.push(p);
    writePolicyTask(p, ['source.js'], 'T1');
    writePolicyTask(p, ['second.js'], 'T2');
    p.base = captureOwnershipBase(p.root);

    // T1 modifies source.js and leaves it uncommitted.
    writeFileSync(join(p.root, 'source.js'), 'export const value = 2;\n', 'utf8');
    expect(validateOwnership({ projectRoot: p.root, specDir: p.specDir, baseCommit: p.base, taskId: 'T1' }).ok).toBe(true);

    // T2 starts after T1; baseline records T1's uncommitted state.
    const t2Baseline = captureTaskBaseline(p.root, { specDir: p.specDir });
    writeFileSync(join(p.root, 'second.js'), 'export const second = 1;\n', 'utf8');
    expect(
      validateTaskOwnership({ projectRoot: p.root, specDir: p.specDir, taskId: 'T2', baseline: t2Baseline })
    ).toMatchObject({ ok: true, changed: ['second.js'], outside: [] });

    // If T2 modifies T1's file, per-task ownership blocks immediately.
    writeFileSync(join(p.root, 'source.js'), 'export const value = 999;\n', 'utf8');
    expect(
      validateTaskOwnership({ projectRoot: p.root, specDir: p.specDir, taskId: 'T2', baseline: t2Baseline })
    ).toMatchObject({ ok: false, outside: ['source.js'] });
  });

  it('flags diff shortcuts (TODO, empty catch, skipped test, debugger, commented code) and integrates as diff-quality-pass validator', () => {
    const p = policyProject();
    policyProjects.push(p);
    writePolicyTask(p, ['source.js', 'tests/'], 'T1');
    const engine = policyEngine(p, [{ id: 'verification', validators: ['diff-quality-pass'] }]);
    expect(engine.initialize().ok).toBe(true);
    const base = engine.store.read().metadata.ownership_base_commit;

    writeFileSync(
      join(p.root, 'source.js'),
      [
        'export function run() {',
        '  // TODO: finish later',
        '  debugger;',
        '  try { return 1; } catch {}',
        '  try {',
        '    return 2;',
        '  } catch (err) {',
        '  }',
        '  // const a = 1;',
        '  // const b = 2;',
        '  // const c = 3;',
        '  // const d = 4;',
        '  // return a + b + c + d;',
        '}',
      ].join('\n') + '\n',
      'utf8'
    );
    mkdirSync(join(p.root, 'tests'), { recursive: true });
    writeFileSync(join(p.root, 'tests', 'sample.test.js'), 'it.skip("ignored", () => {});\n', 'utf8');

    const check = checkDiffShortcuts({ projectRoot: p.root, specDir: p.specDir, baseCommit: base });
    expect(check.ok).toBe(false);
    const rules = new Set(check.findings.map(f => f.rule));
    expect(rules.has('placeholder-marker')).toBe(true);
    expect(rules.has('debugger-leftover')).toBe(true);
    expect(rules.has('empty-catch')).toBe(true);
    expect(rules.has('commented-out-code')).toBe(true);
    expect(rules.has('disabled-test')).toBe(true);

    // Engine validator blocks advance on shortcuts.
    expect(engine.advance()).toMatchObject({ ok: false, validator: 'diff-quality-pass' });

    // Clean code with explained catch passes.
    writeFileSync(
      join(p.root, 'source.js'),
      'export function run() {\n  try {\n    return 1;\n  } catch {\n    // Fallback when optional input is absent.\n    return 0;\n  }\n}\n',
      'utf8'
    );
    writeFileSync(join(p.root, 'tests', 'sample.test.js'), 'export const ok = true;\n', 'utf8');
    expect(checkDiffShortcuts({ projectRoot: p.root, specDir: p.specDir, baseCommit: base }).ok).toBe(true);
  });

  it('distinguishes strong tests, weak tests, and brand-new files in baseline-revert test-strength check', () => {
    const p = policyProject();
    policyProjects.push(p);
    writePolicyTask(p, ['source.js', 'tests/'], 'T1');
    p.base = captureOwnershipBase(p.root);

    // 1. Modify existing production file + add strong test -> must fail when reverted.
    writeFileSync(join(p.root, 'source.js'), 'export const value = 2;\n', 'utf8');
    mkdirSync(join(p.root, 'tests'), { recursive: true });
    writeFileSync(
      join(p.root, 'tests', 'behavior.test.mjs'),
      "import assert from 'node:assert/strict';\nimport { value } from '../source.js';\nassert.equal(value, 2);\n",
      'utf8'
    );

    const strong = checkBaselineRevertTestStrength({
      projectRoot: p.root,
      specDir: p.specDir,
      baseCommit: p.base,
      taskId: 'T1',
      testCommand: { command: process.execPath, args: ['tests/behavior.test.mjs'] },
    });
    expect(strong).toMatchObject({ ok: true, status: 'strong_test', reverted_files: ['source.js'] });
    // Real workspace must never be mutated by revert check.
    expect(readFileSync(join(p.root, 'source.js'), 'utf8')).toContain('value = 2');

    // 2. Weak tautological test -> still passes after reverting source.js -> blocked as weak_test.
    writeFileSync(
      join(p.root, 'tests', 'behavior.test.mjs'),
      "import assert from 'node:assert/strict';\nassert.equal(1 + 1, 2);\n",
      'utf8'
    );
    const weak = checkBaselineRevertTestStrength({
      projectRoot: p.root,
      specDir: p.specDir,
      baseCommit: p.base,
      taskId: 'T1',
      testCommand: { command: process.execPath, args: ['tests/behavior.test.mjs'] },
    });
    expect(weak).toMatchObject({ ok: false, status: 'weak_test' });

    // 3. Purely new production file -> not_applicable_new_file.
    git(p.root, 'checkout', '--', 'source.js');
    writePolicyTask(p, ['brand-new.js', 'tests/'], 'T1');
    writeFileSync(join(p.root, 'brand-new.js'), 'export const fresh = true;\n', 'utf8');
    const newOnly = checkBaselineRevertTestStrength({
      projectRoot: p.root,
      specDir: p.specDir,
      baseCommit: p.base,
      taskId: 'T1',
      testCommand: { command: process.execPath, args: ['tests/behavior.test.mjs'] },
    });
    expect(newOnly).toMatchObject({ ok: true, status: 'not_applicable_new_file', reverted_files: [] });
  });

  it('supports CLI loom intent packet --check-expectations', () => {
    const root = makeTempDir('loom-cli-intent-');
    const specDir = join(root, 'specs', 'feat');
    mkdirSync(join(specDir, 'tasks'), { recursive: true });
    writeFileSync(join(specDir, 'spec.md'), '# Spec\nREQ-001: works\n', 'utf8');
    writeFileSync(join(specDir, 'plan.md'), '# Plan\n- [T1](tasks/T1.md)\n', 'utf8');
    writeFileSync(
      join(specDir, 'tasks', 'T1.md'),
      '---\nowns: [src/a.js]\nreads: []\ndepends_on: []\nrequirements: [REQ-001]\nbehavior_ids: [REQ-001-B01]\ncomplexity: low\n---\n# T1\n',
      'utf8'
    );
    writeFileSync(
      join(specDir, 'requirements.json'),
      JSON.stringify({
        requirements: [
          {
            id: 'REQ-001',
            status: 'failing',
            types: ['functional'],
            required_categories: ['happy-path'],
            acceptance: ['works'],
            behaviors: [
              {
                id: 'REQ-001-B01',
                category: 'happy-path',
                description: 'works',
                status: 'failing',
                acceptance: ['works'],
                test_plan: { strategy: 'unit', inputs: ['a'], expected: ['b'], coverage_target: '100%' },
              },
            ],
          },
        ],
      }, null, 2),
      'utf8'
    );
    writeFileSync(
      join(specDir, 'traceability.json'),
      JSON.stringify({
        requirements: {
          'REQ-001': {
            tasks: ['T1'],
            tests: [],
            evidence: [],
            behaviors: { 'REQ-001-B01': { tasks: ['T1'], tests: [], evidence: [] } },
          },
        },
      }, null, 2),
      'utf8'
    );

    const cli = join(process.cwd(), 'bin', 'loom.js');
    execFileSync(process.execPath, [cli, 'intent', 'packet', '--cwd', root, '--spec-dir', 'specs/feat', '--task', 'T1', '--freeze'], {
      encoding: 'utf8',
    });
    const out = execFileSync(
      process.execPath,
      [cli, 'intent', 'packet', '--cwd', root, '--spec-dir', 'specs/feat', '--task', 'T1', '--check-expectations'],
      { encoding: 'utf8' }
    );
    expect(JSON.parse(out)).toMatchObject({ ok: true, mode: 'expectations' });
  });
});
