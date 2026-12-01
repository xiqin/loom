import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import {
  parseVerdict, isReportPassing, validateReportEvidence,
  checkStageOutputs, inferStageFromArtifacts
} from '../../src/core/artifact-checker.js';
import { git, verificationProject } from '../helpers/verification-project.js';

const roots = [];
function tmp() {
  const dir = mkdtempSync(join(tmpdir(), 'loom-artifact-'));
  roots.push(dir);
  return dir;
}
const write = (dir, file, content) => writeFileSync(join(dir, file), content, 'utf-8');
const hashOf = content => createHash('sha256').update(content).digest('hex');
function legacyReport(dir) {
  const log = 'tests passed\n';
  write(dir, 'test.log', log);
  return `verdict: PASS\nevidence-command: npm test\nevidence-exit-code: 0\nevidence-file: test.log\nevidence-sha256: ${hashOf(log)}`;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe('parseVerdict', () => {
  it('reads explicit verdict line', () => {
    expect(parseVerdict('verdict: PASS')).toBe('PASS');
    expect(parseVerdict('**Verdict:** FAIL')).toBe('FAIL');
    expect(parseVerdict('> 结论：通过')).toBe('PASS');
    expect(parseVerdict('结论: 失败')).toBe('FAIL');
  });
  it('returns null when no verdict field', () => {
    expect(parseVerdict('some report body without a verdict field')).toBe(null);
  });
  it('ignores the word FAIL inside prose (structured field only)', () => {
    expect(parseVerdict('We must ensure tests never FAIL.\nverdict: PASS')).toBe('PASS');
  });
});

describe('evidence receipts', () => {
  it('requires the on-disk log hash to match', () => {
    const dir = tmp();
    mkdirSync(join(dir, 'evidence'), { recursive: true });
    const log = 'tests passed\n';
    write(dir, 'evidence/test.log', log);
    const hash = createHash('sha256').update(log).digest('hex');
    const report = `verdict: PASS\nevidence-command: npm test\nevidence-exit-code: 0\nevidence-file: evidence/test.log\nevidence-sha256: ${hash}`;
    write(dir, 'test-report.md', report);

    expect(validateReportEvidence(dir, report).ok).toBe(true);
    expect(isReportPassing(dir, 'test-report.md', { requireEvidence: true })).toBe(true);
    write(dir, 'evidence/test.log', 'changed');
    expect(isReportPassing(dir, 'test-report.md', { requireEvidence: true })).toBe(false);
  });

  it('保留旧格式缺失字段的错误顺序和返回结构', () => {
    expect(validateReportEvidence(tmp(), '', { requireRunner: true })).toEqual({
      ok: false,
      errors: [
        'Trusted runner evidence requires evidence-receipt',
        'missing evidence-command',
        'evidence-exit-code must be 0',
        'missing evidence-file',
        'invalid evidence-sha256'
      ],
      command: undefined, exitCode: undefined, evidenceFile: undefined, actualHash: null
    });
  });

  it('外部公钥也必须使用收据，不能降级为旧格式', () => {
    const dir = tmp();
    expect(validateReportEvidence(dir, legacyReport(dir), { trustedPublicKey: 'key' }).errors)
      .toEqual(['Trusted runner evidence requires evidence-receipt']);
  });

  it('兼容项目符号、反引号和大写日志哈希', () => {
    const dir = tmp();
    const report = legacyReport(dir).split('\n').map(line => {
      const [name, value] = line.split(': ');
      return `- ${name}: \`${name === 'evidence-sha256' ? value.toUpperCase() : value}\``;
    }).join('\n');
    expect(validateReportEvidence(dir, report)).toEqual({
      ok: true, errors: [], command: 'npm test', exitCode: '0', evidenceFile: 'test.log', actualHash: hashOf('tests passed\n')
    });
  });

  it.each(['../outside.log', 'absolute'])('拒绝日志越界：%s', path => {
    const dir = tmp();
    const report = legacyReport(dir).replace('evidence-file: test.log', `evidence-file: ${path === 'absolute' ? join(dir, 'test.log') : path}`);
    expect(validateReportEvidence(dir, report)).toMatchObject({
      ok: false, errors: ['evidence-file escapes spec directory'], actualHash: null
    });
  });

  it('缺失日志返回错误，不抛出异常', () => {
    const dir = tmp();
    const report = legacyReport(dir);
    rmSync(join(dir, 'test.log'));
    expect(validateReportEvidence(dir, report)).toMatchObject({
      ok: false, errors: ['evidence-file missing or unreadable'], actualHash: null
    });
  });

  it('哈希格式无效时仍检查真实日志，并保留诊断顺序', () => {
    const dir = tmp();
    const report = legacyReport(dir).replace(/evidence-sha256:.+/, 'evidence-sha256: invalid');
    expect(validateReportEvidence(dir, report)).toMatchObject({
      ok: false, errors: ['invalid evidence-sha256', 'evidence-sha256 mismatch'], actualHash: hashOf('tests passed\n')
    });
  });

  it.each(['../outside.json', 'absolute', 'missing.json'])('收据读取失败不降级为旧格式：%s', path => {
    const dir = tmp();
    const receiptPath = path === 'absolute' ? join(dir, 'receipt.json') : path;
    const result = validateReportEvidence(dir, `${legacyReport(dir)}\nevidence-receipt: ${receiptPath}`);
    expect(result).toMatchObject({ ok: false, authenticated: false, versionBound: false });
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain('Cannot validate evidence-receipt:');
    if (path !== 'missing.json') expect(result.errors[0]).toContain('escapes spec directory');
    expect(result).not.toHaveProperty('actualHash');
  });

  it('非 Git 项目保持旧格式兼容', () => {
    const dir = tmp();
    expect(validateReportEvidence(dir, legacyReport(dir), { requireVersionBinding: true, projectRoot: dir }).ok).toBe(true);
  });

  it.each(['projectRoot', 'worktreeRoot'])('真实 Git 绑定接受正确版本并拒绝源码变化：%s', rootOption => {
    const p = verificationProject();
    roots.push(p.root);
    const report = `${legacyReport(p.specDir)}\nevidence-git-tree: ${git(p.root, 'log', '-1', '--format=%T')}\nevidence-diff-sha256: ${hashOf('')}`;
    const options = { requireVersionBinding: true, [rootOption]: p.root };
    expect(validateReportEvidence(p.specDir, report, options).ok).toBe(true);
    write(p.specDir, 'spec.md', '产物变化不属于源码差异');
    expect(validateReportEvidence(p.specDir, report, options).ok).toBe(true);
    write(p.root, 'source.js', 'export const value = 2;\n');
    expect(validateReportEvidence(p.specDir, report, options).errors).toEqual(['evidence-diff-sha256 mismatch']);
  });

  it('Git 绑定缺失字段和日志错误保持稳定顺序', () => {
    const p = verificationProject();
    roots.push(p.root);
    const report = legacyReport(p.specDir);
    write(p.specDir, 'test.log', 'changed');
    expect(validateReportEvidence(p.specDir, report, { requireVersionBinding: true, projectRoot: p.root }).errors)
      .toEqual([
        'missing evidence-git-tree', 'invalid evidence-diff-sha256',
        'evidence-git-tree mismatch', 'evidence-diff-sha256 mismatch', 'evidence-sha256 mismatch'
      ]);
  });
});

describe('isReportPassing (test-report)', () => {
  it('structured PASS wins over scary prose', () => {
    const dir = tmp();
    write(dir, 'test-report.md', '确保不会 FAIL 的情况下\n\nverdict: PASS\n');
    expect(isReportPassing(dir, 'test-report.md')).toBe(true);
  });
  it('structured FAIL blocks', () => {
    const dir = tmp();
    write(dir, 'test-report.md', 'verdict: FAIL\n');
    expect(isReportPassing(dir, 'test-report.md')).toBe(false);
  });
  it('falls back to heuristic without a verdict field', () => {
    const dir = tmp();
    write(dir, 'test-report.md', 'All tests PASS, 12 passed.');
    expect(isReportPassing(dir, 'test-report.md')).toBe(true);
  });
  it('false when report missing', () => {
    expect(isReportPassing(tmp(), 'test-report.md')).toBe(false);
  });
});

describe('isReportPassing (verify-report)', () => {
  it('respects structured verdict', () => {
    const dir = tmp();
    write(dir, 'verify-report.md', 'verdict: PASS\nall checks passed');
    expect(isReportPassing(dir, 'verify-report.md')).toBe(true);
  });
});

describe('checkStageOutputs placeholders', () => {
  it('flags uppercase TODO/TBD and {{VAR}}', () => {
    const dir = tmp();
    write(dir, 'spec.md', '# Spec\nTODO finish this');
    expect(checkStageOutputs(dir, ['spec.md']).withPlaceholders).toContain('spec.md');

    const dir2 = tmp();
    write(dir2, 'spec.md', 'see {{FEATURE_NAME}}');
    expect(checkStageOutputs(dir2, ['spec.md']).withPlaceholders).toContain('spec.md');
  });

  it('does NOT flag lowercase "todo" prose or time format HH:mm (regression)', () => {
    const dir = tmp();
    write(dir, 'spec.md', '# Spec\nUser sees a todo list at HH:mm format. Complete spec.');
    const r = checkStageOutputs(dir, ['spec.md']);
    expect(r.withPlaceholders).toHaveLength(0);
    expect(r.ok).toBe(true);
  });

  it('accepts directory outputs without reading them as files', () => {
    const dir = tmp();
    mkdirSync(join(dir, 'tasks'), { recursive: true });
    write(dir, 'tasks/T1.md', 'TODO inside task file is not checked through directory output');

    const r = checkStageOutputs(dir, ['tasks/']);
    expect(r.ok).toBe(true);
    expect(r.missing).toHaveLength(0);
    expect(r.withPlaceholders).toHaveLength(0);
  });
});

describe('inferStageFromArtifacts', () => {
  it('任务状态路径不可读为目录时，继续按已有产物推断', () => {
    const dir = tmp();
    write(dir, 'task-states', '不是目录');
    write(dir, 'plan.md', '已有计划');
    expect(inferStageFromArtifacts(dir)).toBe('analyze-artifacts');
  });

  it('returns executing when task-states dir is non-empty', () => {
    const dir = tmp();
    write(dir, 'spec.md', 'x'); write(dir, 'plan.md', 'x');
    mkdirSync(join(dir, 'task-states'), { recursive: true });
    write(dir, 'task-states/T1.state.json', '{"task_id":"T1"}');
    expect(inferStageFromArtifacts(dir)).toBe('executing');
  });

  it('does NOT return executing just because progress.md mentions the word (regression)', () => {
    const dir = tmp();
    write(dir, 'spec.md', 'x'); write(dir, 'plan.md', 'x');
    write(dir, 'progress.md', '| T1 | executing | ...');
    expect(inferStageFromArtifacts(dir)).toBe('analyze-artifacts');
  });

  it('maps artifacts to early stages', () => {
    const d1 = tmp(); write(d1, 'spec.md', 'x');
    expect(inferStageFromArtifacts(d1)).toBe('detail-expansion');
    expect(inferStageFromArtifacts(tmp())).toBe('brainstorming');
  });

  it('does not infer downstream stages from failed reports', () => {
    const blocked = tmp();
    write(blocked, 'spec.md', 'x');
    write(blocked, 'plan.md', 'x');
    write(blocked, 'artifact-analysis.json', '{"status":"blocked","blocker_count":1}');
    expect(inferStageFromArtifacts(blocked)).toBe('analyze-artifacts');

    const needsRound = tmp();
    write(needsRound, 'spec.md', 'x');
    write(needsRound, 'plan.md', 'x');
    write(needsRound, 'test-report.md', 'verdict: PASS');
    write(needsRound, 'convergence-report.json', '{"status":"needs_another_round","blocker_count":1}');
    expect(inferStageFromArtifacts(needsRound)).toBe('converge');

    const failedVerify = tmp();
    write(failedVerify, 'verify-report.md', 'verdict: FAIL');
    expect(inferStageFromArtifacts(failedVerify)).toBe('brainstorming');
  });
});
