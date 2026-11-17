import { afterEach, describe, expect, it } from 'vitest';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync,
  symlinkSync, writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import yaml from 'js-yaml';
import {
  applyWorkflowMigration, migrationDigest, planWorkflowMigration, writeMigrationPlan
} from '../../src/core/workflow-migration.js';
import { PipelineEngine } from '../../src/core/pipeline-engine.js';
import { SpecLock } from '../../src/core/lock.js';

const roots = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function temp() {
  const root = mkdtempSync(join(tmpdir(), 'loom-migration-'));
  roots.push(root);
  return root;
}

function put(root, path, content) {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), typeof content === 'string' ? content : JSON.stringify(content, null, 2));
}

function fixture({ ledgerObject = false, steps = [{ id: 'planning', next: 'verification' }, { id: 'verification' }] } = {}) {
  const root = temp();
  const sourceDir = 'specs/legacy';
  const targetDir = 'qa/migrated';
  const source = join(root, sourceDir);
  const target = join(root, targetDir);
  put(root, '.loom/workflow.yaml', yaml.dump({ defaults: { pipeline_type: 'feature' }, pipelines: { feature: steps } }));
  put(source, 'pipeline.state.json', {
    pipeline_type: 'feature', current_stage: 'verification',
    stage_history: [{ stage: 'approved', approval: 'user_confirmed' }],
    metadata: { completed: true, completed_stage: 'verification', old: 'legacy' }
  });
  put(source, 'spec.md', '# Feature\n\nREQ-001: Read the declared input.\n');
  put(source, 'plan.md', '# Plan\n\nUse the public input reader.\n');
  const entry = { status: 'passing', acceptance: ['Read input'], required_categories: ['happy-path'], behaviors: [{
    id: 'REQ-001-B01', category: 'happy-path', status: 'passing',
    description: 'Read the declared input.', acceptance: ['The input is returned.']
  }] };
  put(source, 'requirements.json', { requirements: ledgerObject ? { 'REQ-001': entry } : [{ id: 'REQ-001', ...entry }] });
  put(source, 'tasks/T1.md', '---\nid: T1\nrequirements: [REQ-001]\nbehavior_ids: [REQ-001-B01]\nowns: [src/]\n---\n# Read input\n\nUse the reader.\n');
  put(source, 'task-states/T1.state.json', { task_id: 'T1', status: 'done', retry_count: 3 });
  put(source, 'traceability.json', { requirements: { 'REQ-001': { tests: ['old.test.js'], evidence: ['evidence/old.log'] } } });
  put(source, 'test-report.md', 'verdict: PASS\n');
  put(source, 'verify-report.md', 'verdict: PASS\n');
  put(source, 'receipts/tests/old.json', { verdict: 'pass' });
  put(source, 'handoffs/verification.json', { status: 'done' });
  put(source, 'findings/old.json', { findings: [] });
  put(source, 'evidence/old.log', 'Legacy success\n');
  const options = { projectRoot: root, sourceDir, targetDir };
  return { root, source, target, options };
}

function apply(options, plan, extra = {}) {
  return applyWorkflowMigration({ projectRoot: options.projectRoot, plan, approvalSha256: plan.approval_sha256, ...extra });
}

function simulateInterrupted(target, plan, files = []) {
  put(target, '.migration-in-progress.json', `${JSON.stringify({ approval_sha256: plan.approval_sha256 }, null, 2)}\n`);
  for (const path of files) {
    const file = plan.files.find(file => file.path === path);
    put(target, path, file.content);
  }
}

describe('explicit migration preview and fresh pending output', () => {
  it('previews output bytes without creating a target or altering old artifacts', () => {
    const { source, target, options } = fixture();
    const before = readFileSync(join(source, 'pipeline.state.json'), 'utf8');
    const plan = planWorkflowMigration(options);
    expect(plan.approval_sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(migrationDigest(plan)).toBe(plan.approval_sha256);
    expect(plan.files.find(file => file.path === 'pipeline.state.json').content).toContain('"workflow_contract"');
    expect(existsSync(target)).toBe(false);
    expect(readFileSync(join(source, 'pipeline.state.json'), 'utf8')).toBe(before);
  });

  it.each([false, true])('resets array/object requirement ledgers without importing old completion (object=%s)', ledgerObject => {
    const { source, target, options, root } = fixture({ ledgerObject });
    const before = readFileSync(join(source, 'pipeline.state.json'), 'utf8');
    const plan = planWorkflowMigration(options);
    expect(apply(options, plan).ok).toBe(true);
    const state = JSON.parse(readFileSync(join(target, 'pipeline.state.json')));
    expect(state).toMatchObject({ current_stage: 'planning', stage_history: [], metadata: {}, workflow_contract: { version: 2 } });
    const ledger = JSON.parse(readFileSync(join(target, 'requirements.json'))).requirements;
    const req = Array.isArray(ledger) ? ledger[0] : ledger['REQ-001'];
    expect(req.status).toBe('failing');
    expect(req.behaviors[0].status).toBe('failing');
    expect(JSON.parse(readFileSync(join(target, 'task-states/T1.state.json')))).toMatchObject({ status: 'pending', retry_count: 0, last_reviewer_result: null });
    const trace = JSON.parse(readFileSync(join(target, 'traceability.json'))).requirements['REQ-001'];
    expect(trace).toMatchObject({ tasks: ['T1'], tests: [], evidence: [], behaviors: { 'REQ-001-B01': { tasks: ['T1'], tests: [], evidence: [] } } });
    for (const path of ['test-report.md', 'verify-report.md', 'receipts', 'handoffs', 'findings', 'evidence', '.migration-in-progress.json']) {
      expect(existsSync(join(target, path))).toBe(false);
    }
    expect(new PipelineEngine(root, target).currentStage()).toBe('planning');
    expect(readFileSync(join(source, 'pipeline.state.json'), 'utf8')).toBe(before);
  });

  it('does not invent a behavior-to-task mapping absent from task metadata', () => {
    const { source, target, options } = fixture();
    put(source, 'tasks/T1.md', '---\nrequirements:\n  - REQ-001\nowns: [src/]\n---\n# Task\n');
    const plan = planWorkflowMigration(options);
    apply(options, plan);
    const trace = JSON.parse(readFileSync(join(target, 'traceability.json'))).requirements['REQ-001'];
    expect(trace.tasks).toEqual(['T1']);
    expect(trace.behaviors['REQ-001-B01'].tasks).toEqual([]);
  });

  it('supports a minimally planned legacy run without optional ledgers and tasks', () => {
    const { source, target, options } = fixture();
    for (const path of ['requirements.json', 'plan.md', 'tasks']) rmSync(join(source, path), { recursive: true });
    const plan = planWorkflowMigration(options);
    apply(options, plan);
    expect(existsSync(join(target, 'spec.md'))).toBe(true);
    expect(existsSync(join(target, 'requirements.json'))).toBe(false);
  });

  it('saves a plan exclusively outside both source and target', () => {
    const { root, options } = fixture();
    const plan = planWorkflowMigration(options);
    const path = writeMigrationPlan(plan, 'migration/preview.json');
    expect(path).toBe(join(root, 'migration/preview.json'));
    expect(JSON.parse(readFileSync(path)).approval_sha256).toBe(plan.approval_sha256);
    expect(() => writeMigrationPlan(plan, 'migration/preview.json')).toThrow();
    expect(() => writeMigrationPlan(plan, 'specs/legacy/preview.json')).toThrow(/outside both/);
    expect(() => writeMigrationPlan(plan, 'qa/migrated/preview.json')).toThrow(/outside both/);
  });
});

describe('approval, freshness and overwrite protection', () => {
  it.each(['missing', 'wrong', 'mutated'])('requires the exact approved plan (%s)', mode => {
    const { options, target } = fixture();
    const plan = planWorkflowMigration(options);
    if (mode === 'mutated') plan.files[0].content += 'Unexpected\n';
    expect(() => apply(options, plan, mode === 'missing' ? { approvalSha256: undefined } : mode === 'wrong' ? { approvalSha256: '0'.repeat(64) } : {})).toThrow(/exact approved plan/);
    expect(existsSync(target)).toBe(false);
  });

  it.each(['spec', 'new input', 'old proof', 'workflow'])('rejects a stale plan when %s changes', change => {
    const { root, source, options, target } = fixture();
    const plan = planWorkflowMigration(options);
    if (change === 'spec') put(source, 'spec.md', '# Changed\nREQ-001: Different.\n');
    if (change === 'new input') put(source, 'new-note.md', 'Different inventory\n');
    if (change === 'old proof') put(source, 'evidence/old.log', 'Changed proof\n');
    if (change === 'workflow') put(root, '.loom/workflow.yaml', yaml.dump({ pipelines: { feature: [{ id: 'different' }] } }));
    expect(() => apply(options, plan)).toThrow(/stale/);
    expect(existsSync(target)).toBe(false);
    expect(existsSync(join(source, '.loom-run.lock'))).toBe(false);
  });

  it('refuses applying in a different project', () => {
    const { options } = fixture();
    const plan = planWorkflowMigration(options);
    expect(() => apply(options, plan, { projectRoot: temp() })).toThrow(/different project/);
  });

  it('refuses a malformed creation timestamp even if its plan digest was explicitly recomputed', () => {
    const { options, target } = fixture();
    const plan = planWorkflowMigration(options);
    plan.created_at = { invalid: 'timestamp' };
    plan.approval_sha256 = migrationDigest(plan);
    expect(() => apply(options, plan)).toThrow(/valid creation timestamp/);
    expect(existsSync(target)).toBe(false);
  });

  it('refuses an existing empty destination instead of replacing it', () => {
    const { target, options } = fixture();
    const plan = planWorkflowMigration(options);
    mkdirSync(target, { recursive: true });
    expect(() => apply(options, plan)).toThrow(/destination already exists/);
    expect(readdirSync(target)).toEqual([]);
  });

  it('refuses overwriting an unrelated destination file', () => {
    const { target, options } = fixture();
    const plan = planWorkflowMigration(options);
    put(target, 'important.txt', 'Keep this\n');
    expect(() => apply(options, plan)).toThrow(/destination already exists/);
    expect(readFileSync(join(target, 'important.txt'), 'utf8')).toBe('Keep this\n');
  });

  it('refuses applying the same migration again after completion', () => {
    const { target, options } = fixture();
    const plan = planWorkflowMigration(options);
    apply(options, plan);
    const before = readFileSync(join(target, 'pipeline.state.json'), 'utf8');
    expect(() => apply(options, plan)).toThrow(/destination already exists/);
    expect(readFileSync(join(target, 'pipeline.state.json'), 'utf8')).toBe(before);
  });

  it('respects the legacy source process lock', () => {
    const { source, options, target } = fixture();
    const plan = planWorkflowMigration(options);
    const lock = new SpecLock(source);
    lock.acquire();
    try {
      expect(() => apply(options, plan)).toThrow(/source is locked/);
      expect(existsSync(target)).toBe(false);
    } finally { lock.release(); }
  });

  it('respects the destination lock during resumption', () => {
    const { target, options } = fixture();
    const plan = planWorkflowMigration(options);
    simulateInterrupted(target, plan);
    const lock = new SpecLock(target);
    lock.acquire();
    try { expect(() => apply(options, plan)).toThrow(/destination is locked/); }
    finally { lock.release(); }
  });
});

describe('interrupted migration recovery', () => {
  it('keeps a partial destination blocked, then resumes only matching planned files', () => {
    const { root, target, options } = fixture();
    const plan = planWorkflowMigration(options);
    simulateInterrupted(target, plan, ['spec.md']);
    expect(() => new PipelineEngine(root, target).currentStage()).toThrow(/Incomplete workflow migration/);
    expect(apply(options, plan).ok).toBe(true);
    expect(existsSync(join(target, '.migration-in-progress.json'))).toBe(false);
    expect(new PipelineEngine(root, target).currentStage()).toBe('planning');
  });

  it('can finish a crash after state publication but before clearing the marker', () => {
    const { target, options } = fixture();
    const plan = planWorkflowMigration(options);
    simulateInterrupted(target, plan, plan.files.map(file => file.path));
    expect(apply(options, plan).ok).toBe(true);
    expect(existsSync(join(target, '.migration-in-progress.json'))).toBe(false);
  });

  it.each(['spec.md', 'unplanned.txt', 'pipeline.state.json', 'unexpected/'])('refuses altered or unplanned target data: %s', path => {
    const { target, options } = fixture();
    const plan = planWorkflowMigration(options);
    simulateInterrupted(target, plan);
    if (path.endsWith('/')) mkdirSync(join(target, path));
    else put(target, path, 'User data must remain unchanged\n');
    expect(() => apply(options, plan)).toThrow(/unplanned or changed/);
    expect(existsSync(join(target, '.migration-in-progress.json'))).toBe(true);
    if (!path.endsWith('/')) expect(readFileSync(join(target, path), 'utf8')).toBe('User data must remain unchanged\n');
  });

  it('does not take over another migration marker', () => {
    const { target, options } = fixture();
    const plan = planWorkflowMigration(options);
    put(target, '.migration-in-progress.json', '{"approval_sha256":"other"}\n');
    expect(() => apply(options, plan)).toThrow(/not this incomplete migration/);
  });
});

describe('unsupported input and path boundaries', () => {
  it.each(['../outside', 'src/new', 'specs/nested/child', 'specs/legacy', 'specs/../qa/new', 'qa/CON.txt', 'qa/name.'])('refuses unsafe or non-new destination %s', targetDir => {
    const { options } = fixture();
    expect(() => planWorkflowMigration({ ...options, targetDir })).toThrow();
  });

  it.each([
    ['pipeline.state.json', 'null', /Malformed pipeline state/],
    ['pipeline.state.json', 'not-json', /Corrupt state file/],
    ['pipeline.state.json', { pipeline_type: 'feature' }, /legacy pipeline/],
    ['pipeline.state.json', { workflow_contract: { version: 99 } }, /Unsupported/],
    ['requirements.json', { requirements: [{ id: 'REQ-001', status: 'done', behaviors: [] }] }, /Unsupported requirements/],
    ['requirements.json', { requirements: [] }, /missing spec requirement/],
    ['spec.md', '', /empty input/],
    ['spec.md', 'Non-text\0content', /non-text/],
    ['tasks/notes.md', '# Unexpected task input\n', /Unsupported task input/],
    ['tasks/T1.md', '# No metadata\n', /Unsupported task frontmatter/],
    ['tasks/T1.md', '---\nrequirements: [REQ-999]\n---\n# Task\n', /unknown requirement/],
    ['tasks/T1.md', '---\nrequirements: [REQ-001]\nbehavior_ids: [REQ-001-B99]\n---\n# Task\n', /unknown behavior/]
  ])('refuses unsupported %s input without creating output', (path, content, error) => {
    const { source, options, target } = fixture();
    put(source, path, content);
    expect(() => planWorkflowMigration(options)).toThrow(error);
    expect(existsSync(target)).toBe(false);
  });

  it('refuses legacy next contradictions rather than inventing new execution order', () => {
    const { options } = fixture({ steps: [{ id: 'start', next: 'missing' }, { id: 'finish' }] });
    expect(() => planWorkflowMigration(options)).toThrow(/ordered successor/);
  });

  it('requires a configured workflow rather than initializing .loom implicitly', () => {
    const { root, options } = fixture();
    rmSync(join(root, '.loom'), { recursive: true });
    expect(() => planWorkflowMigration(options)).toThrow(/explicitly configured consumer workflow/);
    expect(existsSync(join(root, '.loom'))).toBe(false);
  });

  it('refuses a non-string destination argument at its public API', () => {
    const { options } = fixture();
    expect(() => planWorkflowMigration({ ...options, targetDir: null })).toThrow(/path string/);
  });

  it('refuses linked source data without reading or replacing the external directory', () => {
    const { source, options, target } = fixture();
    const outside = temp();
    put(outside, 'private.txt', 'Private\n');
    symlinkSync(outside, join(source, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
    expect(() => planWorkflowMigration(options)).toThrow(/symlink/);
    expect(existsSync(target)).toBe(false);
    expect(readFileSync(join(outside, 'private.txt'), 'utf8')).toBe('Private\n');
    rmSync(join(source, 'linked'));
  });

  it('refuses linked output parents', () => {
    const { root, options } = fixture();
    const outside = temp();
    symlinkSync(outside, join(root, 'qa'), process.platform === 'win32' ? 'junction' : 'dir');
    expect(() => planWorkflowMigration(options)).toThrow(/symlink/);
    expect(readdirSync(outside)).toEqual([]);
    rmSync(join(root, 'qa'));
  });
});

describe('explicit historical ownership baseline', () => {
  function gitFixture() {
    const data = fixture({ steps: [{ id: 'start', validators: ['diff-within-ownership'] }] });
    execFileSync('git', ['init'], { cwd: data.root, stdio: 'pipe' });
    execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '--allow-empty', '-m', 'baseline'], { cwd: data.root, stdio: 'pipe' });
    const baseline = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: data.root, encoding: 'utf8' }).trim();
    return { ...data, baseline };
  }

  it('does not invent a current baseline for a legacy ownership run', () => {
    const { options } = gitFixture();
    expect(() => planWorkflowMigration(options)).toThrow(/explicit full baseline/);
  });

  it('binds an approved explicit commit into the fresh run', () => {
    const { options, baseline, target } = gitFixture();
    const plan = planWorkflowMigration({ ...options, baseline });
    apply(options, plan);
    expect(JSON.parse(readFileSync(join(target, 'pipeline.state.json'))).metadata.ownership_base_commit).toBe(baseline);
  });

  it('retains an existing historical baseline when available', () => {
    const { options, baseline, source, target } = gitFixture();
    const state = JSON.parse(readFileSync(join(source, 'pipeline.state.json')));
    state.metadata.ownership_base_commit = baseline;
    put(source, 'pipeline.state.json', state);
    const plan = planWorkflowMigration(options);
    apply(options, plan);
    expect(JSON.parse(readFileSync(join(target, 'pipeline.state.json'))).metadata.ownership_base_commit).toBe(baseline);
  });

  it('refuses a nonexistent commit', () => {
    const { options } = gitFixture();
    expect(() => planWorkflowMigration({ ...options, baseline: 'f'.repeat(40) })).toThrow(/not an available Git commit/);
  });

  it('refuses unnecessary baseline metadata on a workflow without ownership policies', () => {
    const { options } = fixture();
    expect(() => planWorkflowMigration({ ...options, baseline: 'f'.repeat(40) })).toThrow(/only accepted/);
  });
});
