import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import yaml from 'js-yaml';
import { loadWorkflow, PipelineEngine } from '../../src/core/pipeline-engine.js';
import { PipelineSelector } from '../../src/core/pipeline-selector.js';
import { PipelineStateStore } from '../../src/core/state-store.js';

const roots = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function project(workflow = {}) {
  const root = mkdtempSync(join(tmpdir(), 'loom-contract-'));
  roots.push(root);
  mkdirSync(join(root, '.loom'));
  writeWorkflow(root, {
    workflow_version: 2, defaults: { pipeline_type: 'feature' },
    pipelines: { feature: [{ id: 'start', next: 'finish' }, { id: 'finish', next: null }] },
    ...workflow
  });
  return { root, spec: join(root, 'specs', 'new') };
}

function writeWorkflow(root, value) {
  writeFileSync(join(root, '.loom', 'workflow.yaml'), yaml.dump(value));
}

function stateBytes(spec) { return readFileSync(join(spec, 'pipeline.state.json'), 'utf8'); }

describe('workflow v2 contract at the parser boundary', () => {
  it('normalizes pipeline objects while validating catalog entries independently', () => {
    const { root } = project({
      step_catalog: { finish: { next: null }, start: { next: 'finish' } },
      pipelines: { feature: { steps: [{ id: 'start', next: 'finish' }, { id: 'finish', next: null }] } }
    });
    expect(loadWorkflow(root).pipelines.feature.map(step => step.id)).toEqual(['start', 'finish']);
  });

  it.each([
    ['missing id', [{ outputs: [] }], /missing "id"/],
    ['duplicate id', [{ id: 'start' }, { id: 'start' }], /duplicate/],
    ['reserved id', [{ id: 'failed' }], /Invalid v2 step/],
    ['unsafe id', [{ id: '../start' }], /Invalid v2 step/],
    ['dangling edge', [{ id: 'start', next: 'missing' }, { id: 'finish' }], /ordered successor/],
    ['skipped edge', [{ id: 'start', next: 'finish' }, { id: 'middle' }, { id: 'finish' }], /ordered successor/],
    ['backward edge', [{ id: 'start' }, { id: 'finish', next: 'start' }], /ordered successor/],
    ['premature terminal', [{ id: 'start', next: null }, { id: 'finish' }], /ordered successor/],
    ['terminal edge', [{ id: 'finish', next: 'missing' }], /ordered successor/],
    ['terminal gate', [{ id: 'approved', gate: 'human-approval' }], /needs a successor/],
    ['unknown validator', [{ id: 'start', validators: ['not-a-validator'] }], /Unknown validator/],
    ['duplicate validator', [{ id: 'start', validators: ['planning-artifacts', 'planning-artifacts'] }], /unique/],
    ['non-array outputs', [{ id: 'start', outputs: 'spec.md' }], /unique string array/],
    ['non-array requires', [{ id: 'start', requires: {} }], /unique string array/],
    ['duplicate output', [{ id: 'start', outputs: ['spec.md', 'spec.md'] }], /unique/],
    ['boolean evidence', [{ id: 'start', evidence_required: 'true' }], /must be boolean/],
    ['boolean runner', [{ id: 'start', runner_required: 1 }], /must be boolean/],
    ['runner without report', [{ id: 'start', runner_required: true }], /needs gate_verdict/],
    ['evidence without report', [{ id: 'start', evidence_required: true }], /needs gate_verdict/],
    ['review roles', [{ id: 'start', required_reviewers: ['../role'] }], /role array/],
    ['empty review roles', [{ id: 'start', required_reviewers: [] }], /nonempty/],
    ['gate type', [{ id: 'start', gate: 'auto-approve' }], /unsupported gate/],
    ['skill type', [{ id: 'start', skill: true }], /skill must/],
    ['next type', [{ id: 'start', next: [] }], /next must/],
    ['misplaced stage validator', [{ id: 'start', validators: ['verification-artifacts'] }], /only applies to stage "verification"/],
    ['converge without retry target', [{ id: 'converge', validators: ['convergence-pass'] }], /earlier executing/],
    ['converge with a later retry target', [{ id: 'converge', validators: ['convergence-pass'] }, { id: 'executing' }], /earlier executing/]
  ])('rejects %s before constructing an engine state', (_, steps, message) => {
    const { root, spec } = project({ pipelines: { feature: steps } });
    expect(() => new PipelineEngine(root, spec)).toThrow(message);
    expect(existsSync(spec)).toBe(false);
  });

  it.each(['/absolute', '../outside', 'a/../../b', 'a//b', './report.md', 'C:/report', 'a\\report.md',
    'a\0b', 'a\nb', 'a/CON.txt', 'a/report.', 'a/name ', 'a/*.md'])('rejects unsafe declared path %j', path => {
    const { root } = project({ pipelines: { feature: [{ id: 'start', outputs: [path] }] } });
    expect(() => loadWorkflow(root)).toThrow(/safe relative/);
  });

  it('accepts directory outputs but rejects directory report declarations', () => {
    const { root } = project({ pipelines: { feature: [{ id: 'start', outputs: ['tasks/', 'reports/result.md'] }] } });
    expect(loadWorkflow(root).pipelines.feature[0].outputs).toContain('tasks/');
    writeWorkflow(root, { workflow_version: 2, pipelines: { feature: [{ id: 'start', gate_verdict: 'reports/' }] } });
    expect(() => loadWorkflow(root)).toThrow(/safe relative/);
  });

  it.each([0, 3, '2', null, false])('refuses unsupported workflow version %j', workflow_version => {
    const { root } = project({ workflow_version });
    expect(() => loadWorkflow(root)).toThrow(/Unsupported workflow_version/);
  });

  it('leaves historical next semantics compatible in a legacy workflow', () => {
    const { root } = project({ workflow_version: 1, pipelines: { feature: [{ id: 'start', next: 'missing' }] } });
    expect(loadWorkflow(root).pipelines.feature[0].next).toBe('missing');
  });

  it('rejects inconsistent catalog ids', () => {
    const { root } = project({ step_catalog: { start: { id: 'different' } } });
    expect(() => loadWorkflow(root)).toThrow(/Invalid step_catalog/);
  });

  it('accepts a converge stage with an earlier executing retry target', () => {
    const { root } = project({ pipelines: { feature: [{ id: 'executing' }, { id: 'converge', validators: ['convergence-pass'] }] } });
    expect(loadWorkflow(root).pipelines.feature).toHaveLength(2);
  });

  it('loads an ignored personal model policy without changing the shared workflow', () => {
    const { root } = project();
    expect(loadWorkflow(root).model_policy).toBeUndefined();
    writeFileSync(join(root, '.loom', 'model-policy.local.yaml'), yaml.dump({
      model_policy: {
        unmapped: 'standard',
        models: [{ match: 'gpt-6.2-sol*', tier: 'standard' }],
        dispatch: { medium: { model: 'gpt-6.2-sol', reasoning_effort: 'high' } },
        review: { require_different_model: [] },
      },
    }));
    const loaded = loadWorkflow(root);
    expect(loaded.model_policy.models).toEqual([{ match: 'gpt-6.2-sol*', tier: 'standard' }]);
    expect(loaded.model_policy.dispatch.medium.model).toBe('gpt-6.2-sol');
    expect(loaded.pipelines.feature).toHaveLength(2);
  });

  it('rejects local files that attempt to override workflow fields', () => {
    const { root } = project();
    writeFileSync(join(root, '.loom', 'model-policy.local.yaml'), yaml.dump({ pipelines: {} }));
    expect(() => loadWorkflow(root)).toThrow(/Local model policy must contain a model_policy object/);
  });
});

describe('adapter capability contracts', () => {
  it('uses explicit supported declarations at root and step levels', () => {
    const { root } = project({
      host_tool: 'codex', requires_capabilities: ['mcpConfig'],
      pipelines: { feature: [{ id: 'start', requires_capabilities: ['skills'] }] }
    });
    expect(loadWorkflow(root).host_tool).toBe('codex');
  });

  it.each([
    [{ host_tool: 'codex', requires_capabilities: ['hooks'] }, /does not declare capability "hooks"/],
    [{ host_tool: 'codex', requires_capabilities: ['subagents'] }, /does not declare capability "subagents"/],
    [{ requires_capabilities: ['skills'] }, /explicit host_tool/],
    [{ host_tool: 'constructor' }, /Unknown host_tool/],
    [{ host_tool: '__proto__' }, /Unknown host_tool/],
    [{ host_tool: 'not-installed' }, /Unknown host_tool/],
    [{ host_tool: null }, /Unknown host_tool/],
    [{ host_tool: 'codex', requires_capabilities: 'skills' }, /unique string array/],
    [{ host_tool: 'codex', requires_capabilities: null }, /unique string array/],
    [{ host_tool: 'codex', requires_capabilities: ['skills', 'skills'] }, /unique string array/]
  ])('fails closed for unsupported or malformed host requirements %j', (fields, message) => {
    const { root } = project(fields);
    expect(() => loadWorkflow(root)).toThrow(message);
  });

  it('does not infer commands support from supportLevel full', () => {
    const { root } = project({ host_tool: 'codex', pipelines: { feature: [{ id: 'start', requires_capabilities: ['commands'] }] } });
    expect(() => loadWorkflow(root)).toThrow(/does not declare capability "commands"/);
  });

  it('refuses malformed defaults rather than applying implicit fallback values', () => {
    const { root } = project({ defaults: [] });
    expect(() => loadWorkflow(root)).toThrow(/defaults must be an object/);
  });

  it('refuses a v2 default that does not name a declared pipeline', () => {
    const { root } = project({ defaults: { pipeline_type: 'missing' } });
    expect(() => loadWorkflow(root)).toThrow(/must name a declared pipeline/);
  });
});

describe('pinned v2 engine behavior', () => {
  it('persists v2 steps and root requirements as part of initialization', () => {
    const { root, spec } = project({ host_tool: 'codex', requires_capabilities: ['skills'] });
    const result = new PipelineEngine(root, spec).initialize();
    expect(result).toMatchObject({ ok: true, state: {
      workflow_contract: { version: 2, host_tool: 'codex', requires_capabilities: ['skills'] },
      dynamic_steps: [{ id: 'start' }, { id: 'finish' }]
    } });
  });

  it('uses pinned steps after the consumer workflow is removed', () => {
    const { root, spec } = project();
    expect(new PipelineEngine(root, spec).initialize().ok).toBe(true);
    unlinkSync(join(root, '.loom', 'workflow.yaml'));
    expect(new PipelineEngine(root, spec).advance()).toMatchObject({ ok: true, to: 'finish' });
  });

  it('does not replace pinned requirements when the workflow is edited', () => {
    const { root, spec } = project({ host_tool: 'codex', requires_capabilities: ['skills'] });
    new PipelineEngine(root, spec).initialize();
    writeWorkflow(root, { pipelines: { feature: [{ id: 'different' }] } });
    const engine = new PipelineEngine(root, spec);
    expect(engine.getSteps().map(step => step.id)).toEqual(['start', 'finish']);
    expect(engine.initialize().state.workflow_contract.requires_capabilities).toEqual(['skills']);
  });

  it('refuses invalid dynamic paths without creating state', () => {
    const { root, spec } = project();
    expect(new PipelineEngine(root, spec).initialize(null, { dynamicSteps: [{ id: 'start', requires: ['../bad'] }] })).toMatchObject({ ok: false });
    expect(existsSync(spec)).toBe(false);
  });

  it('rejects a contradictory adjustment without mutating state bytes', () => {
    const { root, spec } = project();
    const engine = new PipelineEngine(root, spec);
    engine.initialize();
    const before = stateBytes(spec);
    expect(engine.adjust([{ id: 'different' }])).toMatchObject({ ok: false });
    expect(stateBytes(spec)).toBe(before);
  });

  it('validates the merged v2 adjustment and can keep its declared successor', () => {
    const { root, spec } = project();
    const engine = new PipelineEngine(root, spec);
    engine.initialize();
    expect(engine.adjust([{ id: 'finish', next: 'done' }, { id: 'done', next: null }])).toMatchObject({ ok: true });
    expect(engine.advance()).toMatchObject({ ok: true, to: 'finish' });
  });

  it.each(['advance', 'approve', 'initialize', 'adjust', 'recover'])('rechecks stored capabilities on %s', method => {
    const { root, spec } = project();
    const engine = new PipelineEngine(root, spec);
    engine.initialize();
    const state = JSON.parse(stateBytes(spec));
    state.workflow_contract = { version: 2, host_tool: 'codex', requires_capabilities: ['hooks'] };
    if (method === 'recover') state.current_stage = 'failed';
    writeFileSync(join(spec, 'pipeline.state.json'), JSON.stringify(state));
    const before = stateBytes(spec);
    const result = method === 'adjust' ? engine.adjust([{ id: 'finish' }]) :
      method === 'recover' ? engine.recover('start') : engine[method]();
    expect(result).toMatchObject({ ok: false });
    expect(result.error).toContain('does not declare capability');
    expect(stateBytes(spec)).toBe(before);
  });

  it('does not silently upgrade an existing legacy run', () => {
    const { root, spec } = project({ workflow_version: 1 });
    new PipelineEngine(root, spec).initialize();
    writeWorkflow(root, { workflow_version: 2, pipelines: { feature: [{ id: 'start' }, { id: 'finish' }] } });
    const existing = new PipelineEngine(root, spec).initialize();
    expect(existing.ok).toBe(true);
    expect(existing.state.workflow_contract).toBeUndefined();
  });

  it.each([null, [], 'not-state', { workflow_contract: { version: 99 } }, { workflow_contract: null },
    { workflow_contract: { version: 2 } }])('refuses malformed or future state without overwriting it: %j', state => {
    const { root, spec } = project();
    mkdirSync(spec, { recursive: true });
    writeFileSync(join(spec, 'pipeline.state.json'), JSON.stringify(state));
    const before = stateBytes(spec);
    expect(new PipelineEngine(root, spec).initialize().ok).toBe(false);
    expect(stateBytes(spec)).toBe(before);
  });

  it('blocks execution of an incomplete migration', () => {
    const { root, spec } = project();
    mkdirSync(spec, { recursive: true });
    writeFileSync(join(spec, '.migration-in-progress.json'), '{}');
    expect(new PipelineEngine(root, spec).initialize()).toMatchObject({ ok: false, error: expect.stringContaining('Incomplete workflow migration') });
    expect(existsSync(join(spec, 'pipeline.state.json'))).toBe(false);
  });

  it('requires v2 gate outputs before recording approval', () => {
    const { root, spec } = project({ pipelines: { feature: [{ id: 'approved', gate: 'human-approval', outputs: ['review.md'] }, { id: 'finish' }] } });
    const engine = new PipelineEngine(root, spec);
    engine.initialize();
    expect(engine.approve()).toMatchObject({ ok: false, error: expect.stringContaining('outputs incomplete') });
    expect(engine.currentStage()).toBe('approved');
  });

  it('requires a passing declared report on a v2 human approval', () => {
    const { root, spec } = project({ pipelines: { feature: [{ id: 'approved', gate: 'human-approval', gate_verdict: 'review.md' }, { id: 'finish' }] } });
    const engine = new PipelineEngine(root, spec);
    engine.initialize();
    writeFileSync(join(spec, 'review.md'), 'verdict: FAIL\n');
    expect(engine.approve().ok).toBe(false);
    writeFileSync(join(spec, 'review.md'), 'verdict: PASS\n');
    expect(engine.approve()).toMatchObject({ ok: true, to: 'finish' });
  });

  it('requires v2 approval successor inputs before advancing', () => {
    const { root, spec } = project({ pipelines: { feature: [{ id: 'approved', gate: 'human-approval' }, { id: 'finish', requires: ['plan.md'] }] } });
    const engine = new PipelineEngine(root, spec);
    engine.initialize();
    expect(engine.approve()).toMatchObject({ ok: false, error: expect.stringContaining('preconditions missing') });
    writeFileSync(join(spec, 'plan.md'), '# Approved plan\n');
    expect(engine.approve().ok).toBe(true);
  });

  it('does not let the state store read an incomplete migration as an ordinary run', () => {
    const { spec } = project();
    mkdirSync(spec, { recursive: true });
    writeFileSync(join(spec, '.migration-in-progress.json'), '{}');
    expect(() => new PipelineStateStore(spec).snapshot()).toThrow(/Incomplete workflow migration/);
  });
});

describe('selector policy preservation through its public plan boundary', () => {
  it('preserves runner, review and host policy even for lightweight selection', async () => {
    const policy = {
      runner_required: true, gate_verdict: 'test-report.md', evidence_required: true,
      validators: ['review-receipts-pass', 'diff-within-ownership', 'no-blocking-findings'],
      required_reviewers: ['standards', 'spec'], requires_capabilities: ['skills'],
      requires: ['plan.md'], outputs: ['test-report.md']
    };
    const { root, spec } = project({
      workflow_version: 1, host_tool: 'codex',
      step_catalog: { executing: policy, verification: {} },
      selection_rules: { short_circuit: [{ name: 'docs', keywords: ['docs'], steps: ['executing', 'verification'], skip_closure: true, skip_gate: true, skip_mandatory: true }] }
    });
    const selector = new PipelineSelector(root, spec);
    const selected = await selector.select('docs');
    expect(selected.steps.find(step => step.id === 'executing')).toMatchObject(policy);
    selector.writePipelinePlan(selected);
    expect(selector.readPipelinePlan().find(step => step.id === 'executing')).toMatchObject(policy);
  });
});
