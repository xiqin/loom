import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, readFileSync, rmSync, symlinkSync, mkdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import yaml from 'js-yaml';
import { PipelineEngine } from '../../src/core/pipeline-engine.js';
import { PipelineStateStore } from '../../src/core/state-store.js';
import { captureCodeSnapshot } from '../../src/core/code-snapshot.js';
import { canonicalJSON, validateRequirementIntent } from '../../src/core/requirement-intent.js';
import { buildImplementationPacket, generateImplementationPacket, validateImplementationPacket } from '../../src/core/implementation-packets.js';
import { applyWorkflowMigration, planWorkflowMigration } from '../../src/core/workflow-migration.js';
import { intentFixture, put } from '../helpers/intent-fixture.js';

const roots = [];
function fixture(options) { const result = intentFixture(options); roots.push(result.root); return result; }
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function engine(data, steps) {
  put(data.root, '.loom/workflow.yaml', yaml.dump({ workflow_version: 2, defaults: { pipeline_type: 'feature' }, pipelines: { feature: steps } }));
  return new PipelineEngine(data.root, data.specDir);
}

function unresolved(data) {
  data.ledger.requirements[0].intent.questions.push({ id: 'Q-001', description: 'Which roles may read?', critical: true, status: 'open' });
  data.save();
}

describe('readiness at the public engine boundary', () => {
  it('refuses to initialize directly in executing with unresolved critical intent', () => {
    const data = fixture();
    unresolved(data);
    const pipeline = engine(data, [{ id: 'executing' }]);
    expect(pipeline.initialize()).toMatchObject({ ok: false, error: expect.stringContaining('critical question') });
    expect(existsSync(join(data.specDir, 'pipeline.state.json'))).toBe(false);
  });

  it('refuses normal advance into executing without changing current state', () => {
    const data = fixture();
    unresolved(data);
    const pipeline = engine(data, [{ id: 'start' }, { id: 'executing' }]);
    expect(pipeline.initialize().ok).toBe(true);
    const before = readFileSync(join(data.specDir, 'pipeline.state.json'), 'utf8');
    expect(pipeline.advance()).toMatchObject({ ok: false, error: expect.stringContaining('not ready') });
    expect(readFileSync(join(data.specDir, 'pipeline.state.json'), 'utf8')).toBe(before);
  });

  it('does not let human approval bypass unconfirmed business intent', () => {
    const data = fixture();
    unresolved(data);
    const pipeline = engine(data, [{ id: 'approved', gate: 'human-approval' }, { id: 'executing' }]);
    pipeline.initialize();
    expect(pipeline.approve().ok).toBe(false);
    expect(pipeline.currentStage()).toBe('approved');
  });

  it('enters execution once the actual declared business decision is resolved', () => {
    const data = fixture();
    unresolved(data);
    const pipeline = engine(data, [{ id: 'approved', gate: 'human-approval' }, { id: 'executing' }]);
    pipeline.initialize();
    Object.assign(data.ledger.requirements[0].intent.questions[0], { status: 'resolved', actor: 'requester', answer: 'Only the item owner.' });
    data.save();
    expect(pipeline.approve()).toMatchObject({ ok: true, to: 'executing' });
  });

  it('does not recover into executing with newly unresolved intent', () => {
    const data = fixture();
    const pipeline = engine(data, [{ id: 'start' }, { id: 'executing' }]);
    pipeline.initialize();
    pipeline.markFailed('Needs correction');
    unresolved(data);
    expect(pipeline.recover('executing').ok).toBe(false);
    expect(pipeline.currentStage()).toBe('failed');
  });

  it('does not leave executing after a source was tampered with', () => {
    const data = fixture();
    const pipeline = engine(data, [{ id: 'executing' }, { id: 'finish' }]);
    pipeline.initialize();
    pipeline.store.updateTask('T1', { status: 'done' });
    put(data.specDir, data.source.artifact, `${data.original}Added constraint.\n`);
    expect(pipeline.advance()).toMatchObject({ ok: false, error: expect.stringContaining('SHA-256 mismatch') });
    expect(pipeline.currentStage()).toBe('executing');
  });

  it('can require v2 provenance explicitly at an arbitrary earlier stage', () => {
    const data = fixture();
    const pipeline = engine(data, [{ id: 'start', validators: ['requirements-intent-ready'] }, { id: 'finish' }]);
    pipeline.initialize();
    unresolved(data);
    expect(pipeline.advance()).toMatchObject({ ok: false, validator: 'requirements-intent-ready' });
  });

  it('does not represent an old ledger as passing an explicit intent validator', () => {
    const data = fixture();
    delete data.ledger.schema_version;
    delete data.ledger.sources;
    delete data.ledger.requirements[0].intent;
    data.save();
    const pipeline = engine(data, [{ id: 'start', validators: ['requirements-intent-ready'] }, { id: 'finish' }]);
    pipeline.initialize();
    expect(pipeline.advance()).toMatchObject({ ok: false, error: expect.stringContaining('schema_version: 2') });
  });
});

describe('source version binding', () => {
  it('detects changes to Git-ignored original sources in the shared code snapshot', () => {
    const data = fixture({ git: true });
    const before = captureCodeSnapshot(data.root, { specDir: data.specDir });
    put(data.specDir, data.source.artifact, `${data.original}Additional input.\n`);
    const after = captureCodeSnapshot(data.root, { specDir: data.specDir });
    expect(after.sha256).not.toBe(before.sha256);
    expect(after.file_count).toBe(before.file_count);
  });

  it('invalidates a stage handoff after original source bytes change', () => {
    const data = fixture();
    const store = new PipelineStateStore(data.specDir, { projectRoot: data.root });
    store.writeHandoff('brainstorming', { status: 'done', summary: 'Confirmed intent.', artifacts: ['spec.md'] });
    put(data.specDir, data.source.artifact, `${data.original}Different input.\n`);
    expect(store.findStaleHandoffs()).toEqual([expect.objectContaining({
      id: 'brainstorming', changes: expect.arrayContaining([expect.objectContaining({ path: 'sources/', reason: 'changed' })])
    })]);
  });

  it('invalidates prior approval even if someone updates the ledger to match altered source bytes', () => {
    const data = fixture();
    const pipeline = engine(data, [{ id: 'approved', gate: 'human-approval' }, { id: 'executing' }, { id: 'finish' }]);
    pipeline.initialize();
    expect(pipeline.approve().ok).toBe(true);
    const revised = `${data.original}New detail.\n`;
    put(data.specDir, data.source.artifact, revised);
    data.source.sha256 = createHash('sha256').update(revised).digest('hex');
    data.save();
    expect(pipeline.advance()).toMatchObject({ ok: false, error: expect.stringContaining('Stale approval') });
  });

  it('rejects a source-tree junction before recording a handoff', () => {
    const data = fixture();
    mkdirSync(join(data.root, 'external'));
    symlinkSync(join(data.root, 'external'), join(data.specDir, 'sources/linked'), process.platform === 'win32' ? 'junction' : 'dir');
    try {
      const store = new PipelineStateStore(data.specDir, { projectRoot: data.root });
      expect(() => store.writeHandoff('brainstorming', { status: 'done' })).toThrow(/invalid requirement intent/);
      expect(existsSync(join(data.specDir, 'handoffs/brainstorming.json'))).toBe(false);
    } finally { unlinkSync(join(data.specDir, 'sources/linked')); }
  });
});

describe('frozen packet public generation and validation', () => {
  it('preserves real acceptance and intent without granting writes to read-only context', () => {
    const data = fixture();
    const result = buildImplementationPacket(data.specDir, 'T1');
    expect(result).toMatchObject({ ok: true, packet: {
      schema_version: 2, allowed_files: ['src/reader.js'], read_only_files: ['src/storage.js'],
      must_preserve: ['No stored value changes.'],
      required_commands: [{ command: 'node', args: ['--test', 'tests/reader.test.js'] }],
      verification_readiness: 'declared-not-executed'
    } });
    expect(result.packet.acceptance_scenarios[0].acceptance).toEqual(data.ledger.requirements[0].behaviors[0].acceptance);
    expect(result.packet.intent['REQ-001']).toEqual(data.ledger.requirements[0].intent);
  });

  it('does not invent a universal npm command for old projects', () => {
    const data = fixture();
    delete data.ledger.schema_version;
    delete data.ledger.sources;
    delete data.ledger.requirements[0].intent;
    data.save();
    put(data.specDir, 'tasks/T1.md', '---\nrequirements: [REQ-001]\nbehavior_ids: [REQ-001-B01]\nowns: [src/reader.js]\n---\n# Task\n');
    expect(buildImplementationPacket(data.specDir, 'T1')).toMatchObject({ ok: true, packet: { required_commands: [], verification_readiness: 'requires-project-commands' } });
  });

  it('requires explicit project commands for a v2-intent task', () => {
    const data = fixture();
    put(data.specDir, 'tasks/T1.md', '---\nrequirements: [REQ-001]\nbehavior_ids: [REQ-001-B01]\nowns: [src/reader.js]\n---\n# Task\n');
    expect(generateImplementationPacket(data.specDir, 'T1')).toMatchObject({ ok: false, error: expect.stringContaining('explicit task verification_commands') });
    expect(existsSync(join(data.specDir, 'implementation-packets'))).toBe(false);
  });

  it('blocks packet generation for unresolved critical intent', () => {
    const data = fixture();
    unresolved(data);
    expect(generateImplementationPacket(data.specDir, 'T1').ok).toBe(false);
    expect(existsSync(join(data.specDir, 'implementation-packets'))).toBe(false);
  });

  it('rejects invalid traceability rather than ignoring validator errors', () => {
    const data = fixture();
    put(data.specDir, 'traceability.json', { requirements: {} });
    expect(buildImplementationPacket(data.specDir, 'T1')).toMatchObject({ ok: false, error: expect.stringContaining('Invalid packet inputs') });
  });

  it.each(['requirement', 'behavior'])('does not freeze a task with a %s trace mapping assigned only to another task', field => {
    const data = fixture();
    put(data.specDir, 'tasks/T2.md', '# Other task\n');
    const trace = JSON.parse(readFileSync(join(data.specDir, 'traceability.json')));
    const entry = trace.requirements['REQ-001'];
    if (field === 'requirement') entry.tasks = ['T2'];
    else entry.behaviors['REQ-001-B01'].tasks = ['T2'];
    put(data.specDir, 'traceability.json', trace);
    expect(buildImplementationPacket(data.specDir, 'T1')).toMatchObject({ ok: false, error: expect.stringContaining('not assigned to task T1') });
  });

  it('does not accept a different task id hidden in a task file', () => {
    const data = fixture();
    put(data.specDir, 'tasks/T1.md', readFileSync(join(data.specDir, 'tasks/T1.md'), 'utf8').replace('id: T1', 'id: T2'));
    expect(buildImplementationPacket(data.specDir, 'T1').error).toContain('does not match its filename');
  });

  it.each(['../T1', 'T1/../../spec', '', 'not-a-task'])('rejects unsafe task ID %j', id => {
    const data = fixture();
    expect(buildImplementationPacket(data.specDir, id).ok).toBe(false);
    expect(validateImplementationPacket(data.specDir, id).ok).toBe(false);
  });

  it('validates a newly generated frozen packet and refuses an implicit overwrite', () => {
    const data = fixture();
    const generated = generateImplementationPacket(data.specDir, 'T1');
    expect(generated.ok).toBe(true);
    expect(validateImplementationPacket(data.specDir, 'T1')).toMatchObject({ ok: true, errors: [] });
    const before = readFileSync(generated.path, 'utf8');
    expect(generateImplementationPacket(data.specDir, 'T1').ok).toBe(false);
    expect(readFileSync(generated.path, 'utf8')).toBe(before);
    expect(generateImplementationPacket(data.specDir, 'T1', { force: true }).ok).toBe(true);
  });

  it('rejects edited allowed paths even if an attacker recomputes the packet self-hash', () => {
    const data = fixture();
    const generated = generateImplementationPacket(data.specDir, 'T1');
    const packet = JSON.parse(readFileSync(generated.path));
    packet.allowed_files.push('src/unrelated.js');
    const body = { ...packet };
    delete body.packet_sha256;
    packet.packet_sha256 = createHash('sha256').update(canonicalJSON(body)).digest('hex');
    put(data.specDir, 'implementation-packets/T1.json', packet);
    expect(validateImplementationPacket(data.specDir, 'T1')).toMatchObject({ ok: false, errors: [expect.stringContaining('differs from its declared inputs')] });
  });

  it('rejects a changed payload without a matching self-hash', () => {
    const data = fixture();
    const generated = generateImplementationPacket(data.specDir, 'T1');
    const packet = JSON.parse(readFileSync(generated.path));
    packet.intent['REQ-001'].invariants = [];
    put(data.specDir, 'implementation-packets/T1.json', packet);
    expect(validateImplementationPacket(data.specDir, 'T1').errors.join('; ')).toContain('payload hash mismatch');
  });

  it('rejects stale packets when original source bytes change', () => {
    const data = fixture();
    generateImplementationPacket(data.specDir, 'T1');
    put(data.specDir, data.source.artifact, `${data.original}Different input.\n`);
    expect(validateImplementationPacket(data.specDir, 'T1').ok).toBe(false);
  });

  it('binds declared dependency task files', () => {
    const data = fixture();
    put(data.specDir, 'tasks/T2.md', '# Existing dependency definition\n');
    const current = readFileSync(join(data.specDir, 'tasks/T1.md'), 'utf8');
    put(data.specDir, 'tasks/T1.md', current.replace('id: T1', 'id: T1\ndepends_on: [T2]'));
    expect(generateImplementationPacket(data.specDir, 'T1').ok).toBe(true);
    put(data.specDir, 'tasks/T2.md', '# Changed dependency definition\n');
    expect(validateImplementationPacket(data.specDir, 'T1').errors.join('; ')).toContain('stale');
  });

  it.each(['owns: []', 'reads: null', 'behavior_ids: [REQ-001-B99]', 'requirements: [REQ-999]',
    'verification_commands: [{command: node, args: null}]', 'owns: [../outside.js]', 'owns: [.git/config]'])('rejects invalid task frontmatter: %s', replacement => {
    const data = fixture();
    const key = replacement.split(':')[0];
    const text = readFileSync(join(data.specDir, 'tasks/T1.md'), 'utf8');
    const next = key === 'verification_commands' ? text.replace(/verification_commands:[\s\S]*?\n---/, `${replacement}\n---`) :
      text.replace(new RegExp(`^${key}:.*$`, 'm'), replacement);
    put(data.specDir, 'tasks/T1.md', next);
    expect(buildImplementationPacket(data.specDir, 'T1').ok).toBe(false);
  });

  it('requires explicit regeneration of an unsupported legacy packet', () => {
    const data = fixture();
    put(data.specDir, 'implementation-packets/T1.json', { task_id: 'T1', packet_sha256: 'a'.repeat(64) });
    expect(validateImplementationPacket(data.specDir, 'T1').errors.join('; ')).toContain('explicitly regenerate');
  });

  it('does not generate implementation work for a superseded requirement', () => {
    const data = fixture();
    data.ledger.requirements[0].status = 'superseded';
    data.save();
    expect(buildImplementationPacket(data.specDir, 'T1').error).toContain('superseded');
  });
});

describe('legacy state migration with versioned intent', () => {
  it('copies original source versions and resets intent decisions rather than reusing old approval', () => {
    const data = fixture();
    put(data.root, '.loom/workflow.yaml', yaml.dump({ pipelines: { feature: [{ id: 'planning' }] } }));
    put(data.specDir, 'pipeline.state.json', { pipeline_type: 'feature', current_stage: 'planning', stage_history: [] });
    const plan = planWorkflowMigration({ projectRoot: data.root, sourceDir: 'specs/change', targetDir: 'specs/fresh' });
    expect(applyWorkflowMigration({ projectRoot: data.root, plan, approvalSha256: plan.approval_sha256 }).ok).toBe(true);
    const target = join(data.root, 'specs/fresh');
    const ledger = JSON.parse(readFileSync(join(target, 'requirements.json')));
    expect(ledger.requirements[0].intent.decision).toEqual({ status: 'proposed' });
    expect(readFileSync(join(target, data.source.artifact), 'utf8')).toBe(data.original);
    expect(validateRequirementIntent(target, ledger)).toMatchObject({ ok: false, readiness: 'blocked' });
    expect(validateRequirementIntent(target, ledger, { ready: false }).ok).toBe(true);
  });
});
