import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PipelineEngine } from '../../src/core/pipeline-engine.js';
import { cleanupPolicyProject, issueReview, policyEngine, policyProject, withPolicyKeys, writeFindings } from '../helpers/policy-project.js';
import { git } from '../helpers/verification-project.js';

const projects = [];
function project() {
  const p = policyProject();
  projects.push(p);
  return p;
}
function reviews(p) {
  expect(issueReview(p, { role: 'standards' }).ok).toBe(true);
  expect(issueReview(p, { role: 'spec' }).ok).toBe(true);
}
afterEach(() => projects.splice(0).forEach(cleanupPolicyProject));

describe('pipeline policy enforcement', () => {
  it('records an immutable baseline at initialization and passes valid policy evidence', () => {
    const p = project();
    const engine = policyEngine(p);
    const initialized = engine.initialize('chore');
    expect(initialized.state.metadata.ownership_base_commit).toBe(git(p.root, 'rev-parse', 'HEAD'));
    writeFileSync(join(p.root, 'source.js'), 'owned implementation\n');
    reviews(p);
    expect(withPolicyKeys(p, () => engine.advance())).toMatchObject({ ok: true, complete: true });
  });

  it('rejects unowned source even when all reviews say PASS', () => {
    const p = project();
    const engine = policyEngine(p);
    engine.initialize('chore');
    writeFileSync(join(p.root, 'unowned.js'), 'outside scope\n');
    reviews(p);
    const before = engine.store.read();
    expect(withPolicyKeys(p, () => engine.advance())).toMatchObject({ ok: false, validator: 'diff-within-ownership' });
    expect(engine.store.read()).toEqual(before);
  });

  it('rejects missing task reviews despite a Markdown PASS', () => {
    const p = project();
    const engine = policyEngine(p);
    engine.initialize('chore');
    writeFileSync(join(p.specDir, 'verify-report.md'), 'verdict: PASS\n');
    expect(withPolicyKeys(p, () => engine.advance())).toMatchObject({ ok: false, validator: 'review-receipts-pass' });
  });

  it('blocks a standalone findings gate for unresolved errors', () => {
    const p = project();
    const engine = policyEngine(p, [{ id: 'verification', validators: ['no-blocking-findings'] }]);
    engine.initialize('chore');
    writeFindings(p, [{ id: 'F-1', severity: 'error', kind: 'missing', message: 'Missing regression' }]);
    expect(withPolicyKeys(p, () => engine.advance())).toMatchObject({ ok: false, validator: 'no-blocking-findings' });
  });

  it('enforces policy validators on human approval instead of allowing --approve to bypass them', () => {
    const p = project();
    const engine = policyEngine(p, [
      { id: 'approved', gate: 'human-approval', validators: ['diff-within-ownership', 'review-receipts-pass'] },
      { id: 'synced' }
    ]);
    engine.initialize('chore');
    const rejected = withPolicyKeys(p, () => engine.approve());
    expect(rejected).toMatchObject({ ok: false, validator: 'review-receipts-pass' });
    expect(engine.currentStage()).toBe('approved');
    reviews(p);
    expect(withPolicyKeys(p, () => engine.approve())).toMatchObject({ ok: true, from: 'approved', to: 'synced' });
  });

  it('does not reset the ownership baseline when initialize is called again', () => {
    const p = project();
    const engine = policyEngine(p);
    const first = engine.initialize('chore').state.metadata.ownership_base_commit;
    writeFileSync(join(p.root, 'unowned.js'), 'later commit\n');
    git(p.root, 'add', 'unowned.js');
    git(p.root, 'commit', '--quiet', '-m', 'post-initialization');
    expect(engine.initialize('chore').state.metadata.ownership_base_commit).toBe(first);
    expect(engine.advance()).toMatchObject({ ok: false, validator: 'diff-within-ownership' });
  });

  it('does not silently migrate old state that lacks an ownership baseline', () => {
    const p = project();
    const engine = policyEngine(p);
    engine.initialize('chore');
    engine.store.updateMetadata({ ownership_base_commit: undefined });
    expect(engine.advance().error).toContain('initialization');
  });

  it('exposes policy declarations in stage context', () => {
    const p = project();
    const engine = policyEngine(p, [{ id: 'verification', validators: ['review-receipts-pass'], required_reviewers: ['spec'] }]);
    engine.initialize('chore');
    expect(engine.getStageContext().current_step).toMatchObject({
      validators: ['review-receipts-pass'], required_reviewers: ['spec']
    });
  });

  it('checks the selected worktree rather than the control checkout', () => {
    const p = project();
    policyEngine(p, [{ id: 'verification', validators: ['diff-within-ownership'] }]);
    const linked = join(p.keyDir, 'linked');
    git(p.root, 'worktree', 'add', '--quiet', '--detach', linked);
    const engine = new PipelineEngine(p.root, p.specDir, { worktreeRoot: linked });
    expect(engine.initialize('chore').ok).toBe(true);
    writeFileSync(join(linked, 'unowned.js'), 'outside worktree scope\n');
    expect(engine.advance()).toMatchObject({ ok: false, validator: 'diff-within-ownership' });
  });
});

describe('early policy contract validation', () => {
  it.each([
    { validators: ['does-not-exist'] },
    { validators: '__proto__' },
    { validators: ['toString'] },
    { validators: ['no-blocking-findings', 'no-blocking-findings'] },
    { runner_required: 'true', gate_verdict: 'verify-report.md' },
    { runner_required: true },
    { evidence_required: 'false' },
    { required_reviewers: [] },
    { required_reviewers: ['spec', 'spec'] }
  ])('rejects invalid static policy configuration before state is created: %j', patch => {
    const p = project();
    expect(() => policyEngine(p, [{ id: 'verification', ...patch }])).toThrow();
    expect(existsSync(join(p.specDir, 'pipeline.state.json'))).toBe(false);
  });

  it('rejects unknown validators in the step catalog', () => {
    const p = project();
    const engine = policyEngine(p, [{ id: 'verification' }]);
    const path = join(p.root, '.loom', 'workflow.yaml');
    writeFileSync(path, `${readFileSync(path, 'utf8')}\nstep_catalog:\n  audit:\n    validators: [unknown]\n`);
    expect(() => new PipelineEngine(p.root, p.specDir)).toThrow(/Unknown validator/);
    expect(engine.store.read()).toBeNull();
  });

  it('rejects duplicate step IDs', () => {
    const p = project();
    expect(() => policyEngine(p, [{ id: 'verification' }, { id: 'verification' }])).toThrow(/duplicate/);
  });

  it('rejects invalid dynamic steps without creating state', () => {
    const p = project();
    const engine = policyEngine(p, [{ id: 'verification' }]);
    expect(engine.initialize('chore', { dynamicSteps: [{ id: 'verification', validators: ['unknown'] }] }).ok).toBe(false);
    expect(engine.store.read()).toBeNull();
  });

  it('rejects malformed persisted steps before advancing', () => {
    const p = project();
    const engine = policyEngine(p, [{ id: 'verification' }]);
    engine.initialize('chore');
    engine.store.setDynamicSteps([{ id: 'verification', validators: 'not-an-array' }]);
    expect(engine.advance().ok).toBe(false);
    expect(engine.store.read().metadata.completed).not.toBe(true);
  });

  it('does not let an undeclared current stage complete silently', () => {
    const p = project();
    const engine = policyEngine(p, [{ id: 'verification' }]);
    engine.initialize('chore');
    engine.store.transition('unlisted');
    expect(engine.advance().error).toContain('not declared');
  });

  it('leaves state unchanged after an invalid adjustment', () => {
    const p = project();
    const engine = policyEngine(p, [{ id: 'verification' }]);
    engine.initialize('chore');
    const before = engine.store.read();
    expect(engine.adjust([{ id: 'synced', validators: ['unknown'] }]).ok).toBe(false);
    expect(engine.store.read()).toEqual(before);
  });

  it('requires a historical baseline when adding ownership to older state', () => {
    const p = project();
    const engine = policyEngine(p, [{ id: 'verification' }]);
    engine.initialize('chore');
    engine.store.updateMetadata({ ownership_base_commit: undefined });
    expect(engine.adjust([{ id: 'synced', validators: ['diff-within-ownership'] }]).ok).toBe(false);
  });

  it('retains the existing ability to remove all unentered remaining steps', () => {
    const p = project();
    const engine = policyEngine(p, [{ id: 'verification' }, { id: 'synced' }]);
    engine.initialize('chore');
    expect(engine.adjust([])).toMatchObject({ ok: true, dynamic_steps: [{ id: 'verification' }] });
  });
});
