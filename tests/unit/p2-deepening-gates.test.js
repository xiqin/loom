import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { detectDiSmells } from '../../src/core/di-smell.js';
import { loadQualityProfile } from '../../src/core/quality-profile.js';
import { bindQualityProfile, runQualityProfile, validateQualityReport } from '../../src/core/quality-runner.js';
import { collectModelMetrics } from '../../src/core/model-metrics.js';
import { selectBestLowTaskCandidate } from '../../src/core/best-of-n.js';
import { captureOwnershipBase } from '../../src/core/ownership.js';
import { PipelineStateStore } from '../../src/core/state-store.js';
import { git } from '../helpers/verification-project.js';
import { put, qualityProject } from '../helpers/quality-project.js';
import { cleanupPolicyProject, issueReview, policyProject, writeFindings, writeTask } from '../helpers/policy-project.js';

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const tempDirs = [];
const policyProjects = [];

function makeTempDir(prefix = 'loom-p2-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
  for (const pp of policyProjects.splice(0)) cleanupPolicyProject(pp);
});

describe('P2: AST-based DI smell detector (advisory)', () => {
  it('detects single-implementation abstraction, test-only export, and test-only optional parameter', () => {
    const root = makeTempDir('loom-di-smell-');
    mkdirSync(join(root, 'src'), { recursive: true });
    mkdirSync(join(root, 'tests'), { recursive: true });

    writeFileSync(
      join(root, 'src', 'storage.ts'),
      [
        'export interface SingleStore { read(): string }',
        'export class LocalStore implements SingleStore { read() { return "ok"; } }',
        'export interface MultiAdapter { run(): void }',
        'export class AdapterA implements MultiAdapter { run() {} }',
        'export class AdapterB implements MultiAdapter { run() {} }',
        'export function saveItem(dir: string, data: string, fakeFs = null) { return dir + data + String(fakeFs); }',
        'export function testOnlyHelper() { return 1; }',
      ].join('\n') + '\n',
      'utf8'
    );
    writeFileSync(
      join(root, 'src', 'app.ts'),
      [
        "import { saveItem, LocalStore, AdapterA, AdapterB } from './storage.ts';",
        'export function main() { return [saveItem("a", "b"), new LocalStore(), new AdapterA(), new AdapterB()]; }',
      ].join('\n') + '\n',
      'utf8'
    );
    writeFileSync(
      join(root, 'tests', 'storage.test.ts'),
      [
        "import { saveItem, testOnlyHelper } from '../src/storage.ts';",
        'saveItem("a", "b", { fake: true });',
        'testOnlyHelper();',
      ].join('\n') + '\n',
      'utf8'
    );

    const result = detectDiSmells({ projectRoot: root, files: ['src/storage.ts'] });
    expect(result).toMatchObject({
      ok: true,
      advisory: true,
      status: 'assessed',
      semantic_verification: 'not_performed',
    });

    const rules = result.findings.map(f => `${f.rule}:${f.symbol}`);
    expect(rules).toContain('single-implementation-abstraction:SingleStore');
    expect(rules).not.toContain('single-implementation-abstraction:MultiAdapter');
    expect(rules).toContain('test-only-export:testOnlyHelper');
    expect(rules).not.toContain('test-only-export:saveItem');
    expect(rules).toContain('test-only-optional-param:saveItem(fakeFs)');
  });
});

describe('P2: optional mutation category in quality profiles', () => {
  it('accepts optional mutation checks and executes them through the real quality runner while rejecting conflicting not_applicable', async () => {
    const qp = qualityProject();
    tempDirs.push(qp.root);
    put(qp.root, 'tools/mutation.mjs', 'console.log("mutation score 100%");\n');

    // Existing 6-category profile without mutation remains valid.
    expect(loadQualityProfile(qp.root, qp.profileFile).profile.id).toBe(qp.profile.id);

    // Adding an explicit mutation check succeeds and runs end-to-end.
    qp.profile.checks.push({
      id: 'mutation',
      category: 'mutation',
      command: process.execPath,
      args: ['tools/mutation.mjs'],
    });
    qp.save();
    git(qp.root, 'add', '.');
    git(qp.root, 'commit', '--quiet', '-m', 'add mutation check');

    const loaded = loadQualityProfile(qp.root, qp.profileFile);
    expect(loaded.profile.checks.some(c => c.category === 'mutation')).toBe(true);

    const bound = bindQualityProfile({
      projectRoot: qp.root,
      specDir: 'specs/feature',
      profileFile: qp.profileFile,
      replace: true,
    });
    expect(bound.ok).toBe(true);
    const ran = await runQualityProfile({ projectRoot: qp.root, specDir: 'specs/feature' });
    expect(ran.ok).toBe(true);
    expect(validateQualityReport({ projectRoot: qp.root, specDir: 'specs/feature' }).ok).toBe(true);

    // Conflicting mutation check + not_applicable is rejected.
    qp.profile.not_applicable.push({ category: 'mutation', reason: 'conflict' });
    qp.save();
    expect(() => loadQualityProfile(qp.root, qp.profileFile)).toThrow(/Optional quality category mutation/);
  });
});

describe('P2: passive model/tier metrics view in loom evidence --by-model', () => {
  it('aggregates model and tier stats with advisory suggestions and works via CLI', () => {
    const p = policyProject();
    policyProjects.push(p);
    writeFileSync(
      join(p.specDir, 'tasks', 'T1.md'),
      '---\nowns: [source.js]\nreads: []\ndepends_on: []\nrequirements: [REQ-001]\nbehavior_ids: [REQ-001-B01]\ncomplexity: medium\n---\n# T1\n',
      'utf8'
    );
    writeFileSync(
      join(p.specDir, 'tasks', 'T2.md'),
      '---\nowns: [other.js]\nreads: []\ndepends_on: []\nrequirements: [REQ-001]\nbehavior_ids: [REQ-001-B02]\ncomplexity: high\n---\n# T2\n',
      'utf8'
    );

    const store = new PipelineStateStore(p.specDir, { projectRoot: p.root });
    store.updateTask('T1', {
      status: 'done',
      retry_count: 2,
      escalated: true,
      executed_by: { host: 'opencode', model: 'model-weak', tier: 'light', source: 'host' },
    });
    store.updateTask('T2', {
      status: 'done',
      retry_count: 1,
      executed_by: { host: 'opencode', model: 'model-weak', tier: 'light', source: 'host' },
    });

    writeFindings(p, [
      { id: 'F-1', kind: 'missing', severity: 'blocker', message: 'missing failure path', task_id: 'T1' },
      { id: 'F-2', kind: 'missing', severity: 'blocker', message: 'missing failure path 2', task_id: 'T2' },
    ]);
    issueReview(p, {
      taskId: 'T1',
      role: 'standards',
      reviewedBy: { host: 'opencode', model: 'model-strong', tier: 'strong', source: 'host' },
    });
    issueReview(p, {
      taskId: 'T2',
      role: 'standards',
      reviewedBy: { host: 'opencode', model: 'model-weak', tier: 'light', source: 'host' },
    });

    const metrics = collectModelMetrics(p.root);
    expect(metrics).toMatchObject({
      schema_version: 'loom.model-metrics.v1',
      advisory_only: true,
      auto_policy_mutation: false,
      tasks_total: 2,
    });
    expect(metrics.by_model['model-weak']).toMatchObject({
      tasks: 2,
      first_pass_tasks: 0,
      first_pass_rate: 0,
      total_retries: 3,
      escalated_tasks: 1,
      blocking_findings: 2,
      blocking_by_kind: { missing: 2 },
      independence: { verified: 1, same_model: 1, unverified: 0 },
    });
    expect(metrics.by_tier.light.tasks).toBe(2);
    expect(metrics.suggestions.some(s => s.kind === 'low_first_pass_rate' && s.auto_applied === false)).toBe(true);
    expect(metrics.suggestions.some(s => s.kind === 'recurring_blocker' && s.finding_kind === 'missing')).toBe(true);
    expect(metrics.suggestions.some(s => s.kind === 'same_model_reviews')).toBe(true);

    // Real CLI entry: loom evidence --by-model
    const cli = join(REPO_ROOT, 'bin', 'loom.js');
    const stdout = execFileSync(process.execPath, [cli, 'evidence', '--by-model', '--cwd', p.root], { encoding: 'utf8' });
    expect(JSON.parse(stdout).by_model['model-weak'].tasks).toBe(2);
  });
});

describe('P2: deterministic best-of-N candidate selector (low-complexity only)', () => {
  it('rejects medium/high tasks and deterministically selects the cleanest passing low-task candidate', () => {
    const p = policyProject();
    policyProjects.push(p);

    // Medium task must be rejected.
    writeFileSync(
      join(p.specDir, 'tasks', 'T1.md'),
      '---\nowns: [source.js, tests/]\nreads: []\ndepends_on: []\nrequirements: [REQ-001]\nbehavior_ids: [REQ-001-B01]\ncomplexity: medium\n---\n# T1\n',
      'utf8'
    );
    expect(
      selectBestLowTaskCandidate({
        specDir: p.specDir,
        taskId: 'T1',
        baseCommit: captureOwnershipBase(p.root),
        candidates: [{ id: 'c1', worktreeRoot: p.root }],
        testCommand: { command: process.execPath, args: ['-e', 'process.exit(0)'] },
      }).errors.join(' ')
    ).toContain('restricted to low-complexity');

    // Switch to low task and create isolated candidate worktrees (specs/ is gitignored in policyProject).
    writeTask(p, ['source.js', 'tests/'], 'T1');
    writeFileSync(
      join(p.specDir, 'tasks', 'T1.md'),
      '---\nowns: [source.js, tests/]\nreads: []\ndepends_on: []\nrequirements: [REQ-001]\nbehavior_ids: [REQ-001-B01]\ncomplexity: low\n---\n# T1\n',
      'utf8'
    );
    const baseCommit = captureOwnershipBase(p.root);

    const wtBadOwns = makeTempDir('loom-bon-a-');
    const wtWeakTest = makeTempDir('loom-bon-b-');
    const wtGoodClean = makeTempDir('loom-bon-c-');
    const wtGoodVerbose = makeTempDir('loom-bon-d-');

    const worktrees = [wtBadOwns, wtWeakTest, wtGoodClean, wtGoodVerbose];
    for (const wt of worktrees) {
      git(p.root, 'worktree', 'add', '--detach', '--quiet', wt, baseCommit);
      mkdirSync(join(wt, 'tests'), { recursive: true });
    }

    try {
      // Candidate A: edits outside owns.
      writeFileSync(join(wtBadOwns, 'source.js'), 'export const value = 2;\n', 'utf8');
      writeFileSync(join(wtBadOwns, 'unowned.js'), 'export const bad = 1;\n', 'utf8');
      writeFileSync(
        join(wtBadOwns, 'tests', 'check.mjs'),
        "import assert from 'node:assert/strict';\nimport { value } from '../source.js';\nassert.equal(value, 2);\n",
        'utf8'
      );

      // Candidate B: weak test (still passes when source.js is reverted).
      writeFileSync(join(wtWeakTest, 'source.js'), 'export const value = 2;\n', 'utf8');
      writeFileSync(
        join(wtWeakTest, 'tests', 'check.mjs'),
        "import assert from 'node:assert/strict';\nassert.equal(1, 1);\n",
        'utf8'
      );

      // Candidate C: strong test + minimal clean diff.
      writeFileSync(join(wtGoodClean, 'source.js'), 'export const value = 2;\n', 'utf8');
      writeFileSync(
        join(wtGoodClean, 'tests', 'check.mjs'),
        "import assert from 'node:assert/strict';\nimport { value } from '../source.js';\nassert.equal(value, 2);\n",
        'utf8'
      );

      // Candidate D: strong test + larger churn.
      writeFileSync(
        join(wtGoodVerbose, 'source.js'),
        'const a = 1;\nconst b = 1;\nexport const value = a + b;\n',
        'utf8'
      );
      writeFileSync(
        join(wtGoodVerbose, 'tests', 'check.mjs'),
        "import assert from 'node:assert/strict';\nimport { value } from '../source.js';\nassert.equal(value, 2);\n",
        'utf8'
      );

      const selection = selectBestLowTaskCandidate({
        specDir: p.specDir,
        taskId: 'T1',
        baseCommit,
        candidates: [
          { id: 'cand-a-bad-owns', worktreeRoot: wtBadOwns },
          { id: 'cand-b-weak-test', worktreeRoot: wtWeakTest },
          { id: 'cand-d-verbose', worktreeRoot: wtGoodVerbose },
          { id: 'cand-c-clean', worktreeRoot: wtGoodClean },
        ],
        testCommand: { command: process.execPath, args: ['tests/check.mjs'] },
      });

      expect(selection.ok).toBe(true);
      expect(selection.selected.id).toBe('cand-c-clean');
      const byId = Object.fromEntries(selection.candidates.map(c => [c.id, c]));
      expect(byId['cand-a-bad-owns'].eligible).toBe(false);
      expect(byId['cand-b-weak-test'].eligible).toBe(false);
      expect(byId['cand-b-weak-test'].metrics.test_strength_status).toBe('weak_test');
      expect(byId['cand-d-verbose'].eligible).toBe(true);
      expect(byId['cand-c-clean'].eligible).toBe(true);
    } finally {
      for (const wt of worktrees) {
        try { git(p.root, 'worktree', 'remove', '--force', wt); } catch {
          // Cleanup handled by afterEach fallback.
        }
      }
    }
  });
});
