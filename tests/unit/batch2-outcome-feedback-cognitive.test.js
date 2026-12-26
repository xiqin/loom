import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Ajv } from 'ajv';
import { ingestExternalFeedback } from '../../src/core/feedback-ingest.js';
import {
  buildCognitiveReviewBrief,
  generateTasteAbDemo,
  renderCognitiveReviewMarkdown,
} from '../../src/core/cognitive-review.js';

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const tempDirs = [];

function makeTempDir(prefix = 'loom-batch2-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function initGitRepo(root) {
  execFileSync('git', ['init', '-q'], { cwd: root, windowsHide: true });
  execFileSync('git', ['-c', 'user.email=test@example.com', '-c', 'user.name=test', 'add', '.'], {
    cwd: root,
    windowsHide: true,
  });
  execFileSync(
    'git',
    ['-c', 'user.email=test@example.com', '-c', 'user.name=test', 'commit', '-qm', 'init'],
    { cwd: root, windowsHide: true }
  );
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

describe('Batch 2A: requirements.schema.json top-level outcome field', () => {
  it('accepts structured outcome contract and rejects invalid outcome shapes', () => {
    const schema = JSON.parse(
      readFileSync(join(REPO_ROOT, 'config/requirements.schema.json'), 'utf8')
    );
    const ajv = new Ajv({ allErrors: true, strict: true });
    ajv.addKeyword('version');
    const validate = ajv.compile(schema);

    const validLedger = {
      schema_version: 1,
      outcome: {
        business_goal: 'Cut checkout failure drop-off by 30%',
        success_metrics: ['Checkout error rate < 0.5%'],
        feedback_signals: ['Sentry checkout-api errors', 'Support billing tickets'],
        experience_expectation:
          'Failed payment shows clear retry guidance without losing cart state',
        redlines: ['Never double-charge on duplicate submit'],
      },
      requirements: [],
    };
    expect(validate(validLedger)).toBe(true);

    const invalidLedger = { ...validLedger, outcome: { unknown_field: true } };
    expect(validate(invalidLedger)).toBe(false);
  });
});

describe('Batch 2B: external feedback ingest & issue --from-json source capture', () => {
  it('ingests Sentry error JSON into immutable sources/SRC-001, failure-signals.json, starter probe, and memory', () => {
    const root = makeTempDir('loom-feedback-');
    const specDir = join(root, 'specs', '2026-12-26+checkout');
    mkdirSync(specDir, { recursive: true });
    mkdirSync(join(root, '.loom', 'memory'), { recursive: true });
    writeFileSync(
      join(root, '.loom', 'memory', 'store.json'),
      JSON.stringify({ entries: [], sessions: [] }, null, 2)
    );

    const sentryFile = join(root, 'sentry-event.json');
    writeFileSync(
      sentryFile,
      JSON.stringify({
        message: 'TypeError: cannot read cart.total',
        permalink: 'https://sentry.io/issues/42',
      })
    );

    const res = ingestExternalFeedback({
      projectRoot: root,
      specDir,
      sourceType: 'sentry-error',
      inputFile: sentryFile,
      behaviorId: 'REQ-001-B02',
    });

    expect(res.ok).toBe(true);
    expect(res.source.id).toBe('SRC-001');
    expect(res.source.locator).toBe('https://sentry.io/issues/42');
    expect(existsSync(join(specDir, res.source.artifact))).toBe(true);
    expect(existsSync(res.manifest_path)).toBe(true);
    expect(existsSync(res.probe_path)).toBe(true);
    expect(res.memory_entry_id).toBeTruthy();

    const manifest = JSON.parse(readFileSync(res.manifest_path, 'utf8'));
    expect(manifest.signals[0]).toMatchObject({
      id: 'SIG-001',
      behavior_id: 'REQ-001-B02',
      source_refs: [{ id: 'SRC-001', version: 1 }],
    });
    expect(manifest.regression.files.length).toBe(1);
  });

  it('imports GitHub issue JSON via CLI and captures immutable SRC-001/v1.txt', () => {
    const root = makeTempDir('loom-issue-json-');
    const jsonPath = join(root, 'issue.json');
    writeFileSync(
      jsonPath,
      JSON.stringify({
        title: 'Fix token refresh race',
        body: 'Concurrent refreshes drop session',
        number: 88,
        url: 'https://github.com/org/repo/issues/88',
      })
    );

    const cli = spawnSync(
      process.execPath,
      [
        join(REPO_ROOT, 'bin/loom.js'),
        'issue',
        'import',
        '--cwd',
        root,
        '--from-json',
        jsonPath,
        '--date',
        '2026-12-26',
      ],
      { encoding: 'utf8', windowsHide: true }
    );
    expect(cli.status, cli.stderr).toBe(0);
    const specDir = join(root, 'specs', '2026-12-26+fix-token-refresh-race');
    expect(existsSync(join(specDir, 'spec.md'))).toBe(true);
    expect(existsSync(join(specDir, 'sources', 'SRC-001', 'v1.txt'))).toBe(true);
  });
});

describe('Batch 2C: anti-cognitive-surrender review brief & interactive A/B taste demo', () => {
  it('builds cognitive review brief with assumptions, unverified items, Mermaid impact graph, and comprehension cards', () => {
    const root = makeTempDir('loom-cog-');
    mkdirSync(join(root, 'src'), { recursive: true });
    const specDir = join(root, 'specs', '2026-12-26+brief-demo');
    mkdirSync(join(specDir, 'handoffs'), { recursive: true });
    writeFileSync(join(root, 'src', 'helper.js'), 'export const x = 1;\n');
    writeFileSync(
      join(root, 'src', 'service.js'),
      'import { x } from "./helper.js";\nexport const run = () => x;\n'
    );
    initGitRepo(root);

    // Modify service.js and populate spec assumptions/unverified
    writeFileSync(
      join(root, 'src', 'service.js'),
      'import { x } from "./helper.js";\nexport const run = () => x + 1;\n'
    );
    writeFileSync(
      join(specDir, 'handoffs', 'executing.json'),
      JSON.stringify({
        status: 'done',
        assumptions: ['Default timeout is 5s'],
        elastic_expanded: ['src/helper.js'],
      })
    );
    writeFileSync(
      join(specDir, 'verify-report.md'),
      'verdict: PASS\n- Unverified: Safari mobile layout\n'
    );

    const brief = buildCognitiveReviewBrief({
      projectRoot: root,
      specDir,
      baseRef: 'HEAD',
      headRef: 'WORKTREE',
    });
    expect(brief.schema).toBe('loom.cognitive-brief.v1');
    expect(brief.assumptions.length).toBe(2);
    expect(brief.unverified).toContain('Safari mobile layout');
    expect(brief.mermaid_impact_graph).toContain('service.js 【本次修改】 | src/service.js');
    expect(brief.mermaid_impact_graph).toContain('src/helper.js');
    expect(brief.comprehension_checks.length).toBeGreaterThanOrEqual(2);
    expect(brief.comprehension_checks[0].answer_hint).toBeTruthy();

    const md = renderCognitiveReviewMarkdown(brief);
    expect(md).toContain('# 交付验收简报');
    expect(md).toContain('```mermaid');
    expect(md).toContain('拍板前 30 秒理解度自检');
    expect(md).toContain('<details>');

    const demo = generateTasteAbDemo({
      projectRoot: root,
      specDir,
      title: '卡片留白手感对比',
    });
    expect(demo.ok).toBe(true);
    expect(existsSync(demo.path)).toBe(true);
    const html = readFileSync(demo.path, 'utf8');
    expect(html).toContain('手机端视口 (390px)');
    expect(html).toContain('选定方案 A');
  });
});
