import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import {
  readReviewFramework,
  renderReviewDimensions,
  renderReviewSummary,
} from '../../scripts/lib/review-guidance.mjs';
import { put } from '../helpers/quality-project.js';

const root = fileURLToPath(new URL('../../', import.meta.url));
const temporary = [];
const dependencyLinks = [];
function directory() {
  const path = mkdtempSync(join(tmpdir(), 'loom-review-guidance-'));
  temporary.push(path);
  return path;
}
afterEach(() => {
  for (const link of dependencyLinks.splice(0)) if (existsSync(link)) rmSync(link);
  for (const path of temporary.splice(0))
    rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function frameworkFixture() {
  const dir = directory();
  const value = JSON.parse(readFileSync(join(root, 'config/review.schema.json'), 'utf8'));
  const path = join(dir, 'framework.json');
  const save = () => put(dir, 'framework.json', value);
  save();
  return { dir, value, path, save };
}

describe('validated review framework public rendering', () => {
  it('keeps all seven canonical dimensions in summaries and complete reviewer instructions', () => {
    const fixture = frameworkFixture();
    const value = readReviewFramework(fixture.path);
    expect(value.dimensions.map((dimension) => dimension.id)).toEqual([
      'architecture',
      'code-quality',
      'security',
      'performance',
      'conformance',
      'impact-scope',
      'complexity-necessity',
    ]);
    const summary = renderReviewSummary(value);
    const complete = renderReviewDimensions(value);
    expect(summary).toContain('### 7 维审查');
    expect(complete.match(/^### 维度 /gm)).toHaveLength(7);
    for (const dimension of value.dimensions) {
      expect(summary).toContain(dimension.name);
      expect(complete).toContain(`review-dimension:${dimension.id}`);
      for (const check of dimension.checks) expect(complete).toContain(check);
    }
    expect(complete).toContain('适用时（项目访问数据库）');
    expect(complete).toContain('真实生产场景');
    expect(complete).not.toContain('≥2 个真实实现');
  });

  it('derives rendering counts from actual framework facts instead of hard-coding the default count', () => {
    const fixture = frameworkFixture();
    fixture.value.dimensions = fixture.value.dimensions.slice(0, 2);
    fixture.value.qualityReview.dimensions = fixture.value.dimensions.map(
      (dimension) => dimension.id
    );
    fixture.save();
    const value = readReviewFramework(fixture.path);
    expect(renderReviewSummary(value)).toContain('### 2 维审查');
    expect(renderReviewDimensions(value).match(/^### 维度 /gm)).toHaveLength(2);
  });

  it('escapes table delimiters and line breaks without changing the full prose contract', () => {
    const fixture = frameworkFixture();
    fixture.value.dimensions[0].name = 'First | second';
    fixture.value.dimensions[0].checks[0] = 'First\nsecond | third';
    fixture.save();
    expect(renderReviewSummary(readReviewFramework(fixture.path))).toContain('First \\| second');
    expect(renderReviewSummary(readReviewFramework(fixture.path))).toContain(
      'First second \\| third'
    );
  });

  it.each([
    [
      'missing dimensions',
      (value) => {
        delete value.dimensions;
      },
    ],
    [
      'empty dimensions',
      (value) => {
        value.dimensions = [];
      },
    ],
    [
      'duplicate ID',
      (value) => {
        value.dimensions[1].id = value.dimensions[0].id;
      },
    ],
    [
      'out-of-order dimension',
      (value) => {
        value.dimensions[0].order = 2;
      },
    ],
    [
      'missing order',
      (value) => {
        delete value.dimensions[0].order;
      },
    ],
    [
      'unknown severity',
      (value) => {
        value.dimensions[0].defaultSeverity = 'UNKNOWN';
      },
    ],
    [
      'missing severity definition',
      (value) => {
        delete value.severity.BLOCKER;
      },
    ],
    [
      'inconsistent references',
      (value) => {
        value.qualityReview.dimensions.reverse();
      },
    ],
    [
      'non-string check',
      (value) => {
        value.dimensions[0].checks = [42];
      },
    ],
    [
      'blank check',
      (value) => {
        value.dimensions[0].checks = [' '];
      },
    ],
    [
      'empty conditional checks',
      (value) => {
        value.dimensions[2].conditionalChecks[0].checks = [];
      },
    ],
    [
      'unknown conditional property',
      (value) => {
        value.dimensions[2].conditionalChecks[0].auto_approve = true;
      },
    ],
  ])('rejects %s through the actual framework loading boundary', (_label, change) => {
    const fixture = frameworkFixture();
    change(fixture.value);
    fixture.save();
    expect(() => readReviewFramework(fixture.path)).toThrow();
  });
});

function generatorFixture() {
  const fixture = frameworkFixture();
  for (const file of [
    'scripts/generate-review-summary.mjs',
    'scripts/lib/generate-check.mjs',
    'scripts/lib/review-guidance.mjs',
    'config/review-contract.schema.json',
  ]) {
    put(fixture.dir, file, readFileSync(join(root, file)));
  }
  put(fixture.dir, 'config/review.schema.json', fixture.value);
  put(fixture.dir, 'package.json', { type: 'module' });
  const link = join(fixture.dir, 'node_modules');
  symlinkSync(join(root, 'node_modules'), link, process.platform === 'win32' ? 'junction' : 'dir');
  dependencyLinks.push(link);
  const summaryBlock =
    '<!-- loom:generate:review-summary -->\nOld summary\n<!-- /loom:generate:review-summary -->';
  const completeBlock =
    '<!-- loom:generate:review-dimensions -->\nOld dimensions\n<!-- /loom:generate:review-dimensions -->';
  put(
    fixture.dir,
    'README.md',
    `# Preserve this introduction\n${summaryBlock}\nPreserve this ending.\n`
  );
  put(fixture.dir, 'skills/loom-using-loom/SKILL.md', summaryBlock);
  put(
    fixture.dir,
    'skills/loom-subagent-driven-development/combined-reviewer-prompt.md',
    completeBlock
  );
  return fixture;
}
function runGenerator(fixture, ...args) {
  return spawnSync(
    process.execPath,
    [join(fixture.dir, 'scripts/generate-review-summary.mjs'), ...args],
    {
      cwd: fixture.dir,
      encoding: 'utf8',
      windowsHide: true,
    }
  );
}
function outputs(fixture) {
  return [
    'README.md',
    'skills/loom-using-loom/SKILL.md',
    'skills/loom-subagent-driven-development/combined-reviewer-prompt.md',
  ].map((file) => readFileSync(join(fixture.dir, file), 'utf8'));
}

describe('actual review generator CLI publication', () => {
  it('publishes all three outputs deterministically while preserving unrelated prose', () => {
    const fixture = generatorFixture();
    const run = runGenerator(fixture);
    expect(run.status, run.stderr).toBe(0);
    const first = outputs(fixture);
    expect(first[0]).toContain('# Preserve this introduction');
    expect(first[0]).toContain('Preserve this ending.');
    expect(first[0]).toContain('### 7 维审查');
    expect(first[2]).toContain('review-dimension:complexity-necessity');
    expect(runGenerator(fixture, '--check').status).toBe(0);
    expect(outputs(fixture)).toEqual(first);
  });

  it('detects stale output without rewriting any file in check mode', () => {
    const fixture = generatorFixture();
    const before = outputs(fixture);
    expect(runGenerator(fixture, '--check').status).toBe(1);
    expect(outputs(fixture)).toEqual(before);
  });

  it('rejects invalid framework data before publishing any output', () => {
    const fixture = generatorFixture();
    fixture.value.qualityReview.dimensions = [];
    put(fixture.dir, 'config/review.schema.json', fixture.value);
    const before = outputs(fixture);
    expect(runGenerator(fixture).status).not.toBe(0);
    expect(outputs(fixture)).toEqual(before);
  });

  it.each(['missing', 'duplicate', 'reversed'])(
    'preflights %s markers in a later target before touching earlier targets',
    (mode) => {
      const fixture = generatorFixture();
      const file = 'skills/loom-subagent-driven-development/combined-reviewer-prompt.md';
      const open = '<!-- loom:generate:review-dimensions -->';
      const close = '<!-- /loom:generate:review-dimensions -->';
      put(
        fixture.dir,
        file,
        mode === 'missing'
          ? 'No markers\n'
          : mode === 'duplicate'
            ? `${open}\n${open}\n${close}`
            : `${close}\n${open}`
      );
      const before = outputs(fixture);
      expect(runGenerator(fixture).status).not.toBe(0);
      expect(outputs(fixture)).toEqual(before);
    }
  );
});
