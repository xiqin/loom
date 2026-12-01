import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import {
  captureRequirementSource, compareRequirementIntents, listRequirementSourceFiles,
  validateRequirementIntent
} from '../../src/core/requirement-intent.js';
import { buildRequirementsFromSpec, validateRequirementsFile } from '../../src/core/requirements.js';
import { intentFixture, put } from '../helpers/intent-fixture.js';

const roots = [];
function fixture(options) { const data = intentFixture(options); roots.push(data.root); return data; }
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

describe('immutable original source capture', () => {
  it('preserves actual source bytes and line endings without initializing .loom or approving intent', () => {
    const { root, specDir, source, original } = fixture();
    expect(readFileSync(join(specDir, source.artifact), 'utf8')).toBe(original);
    expect(source.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(existsSync(join(root, '.loom'))).toBe(false);
  });

  it('refuses to overwrite a previously captured version', () => {
    const { root, specDir, source, original } = fixture();
    put(root, 'request.txt', 'Different user input\n');
    expect(() => captureRequirementSource({ projectRoot: root, specDir, sourceFile: 'request.txt', id: 'SRC-001', version: 1 })).toThrow();
    expect(readFileSync(join(specDir, source.artifact), 'utf8')).toBe(original);
    expect(listRequirementSourceFiles(specDir)).toEqual([source.artifact]);
  });

  it('preserves earlier versions when capturing a changed request', () => {
    const { root, specDir, source, original } = fixture();
    put(root, 'request.txt', 'Read only authorized items.\n');
    const second = captureRequirementSource({ projectRoot: root, specDir, sourceFile: 'request.txt', id: 'SRC-001', version: 2, kind: 'document', locator: 'PRD revision 2' });
    expect(second).toMatchObject({ version: 2, kind: 'document', locator: 'PRD revision 2' });
    expect(readFileSync(join(specDir, source.artifact), 'utf8')).toBe(original);
  });

  it.each([
    [{ id: '../SRC-001' }, /SRC-nnn/], [{ version: 0 }, /positive integer/],
    [{ version: 1.5 }, /positive integer/], [{ version: Number.MAX_SAFE_INTEGER + 1 }, /positive integer/],
    [{ kind: 'model-summary' }, /Unsupported/], [{ locator: ' ' }, /nonempty/]
  ])('rejects invalid source declaration %j', (fields, error) => {
    const { root, specDir } = fixture();
    expect(() => captureRequirementSource({ projectRoot: root, specDir, sourceFile: 'request.txt', id: 'SRC-002', version: 1, ...fields })).toThrow(error);
    expect(existsSync(join(specDir, 'sources/SRC-002/v1.txt'))).toBe(false);
  });

  it.each([Buffer.from([255]), Buffer.from('a\0b'), Buffer.from('  \r\n'), Buffer.alloc(10 * 1024 * 1024 + 1, 65)])('rejects unsupported source bytes without creating a version', bytes => {
    const { root, specDir } = fixture();
    put(root, 'binary.txt', bytes);
    expect(() => captureRequirementSource({ projectRoot: root, specDir, sourceFile: 'binary.txt', id: 'SRC-002', version: 1 })).toThrow(/UTF-8|10 MiB/);
    expect(existsSync(join(specDir, 'sources/SRC-002'))).toBe(false);
  });

  it('preserves a UTF-8 BOM rather than silently normalizing it', () => {
    const { root, specDir } = fixture();
    const bytes = Buffer.from('\uFEFFOriginal request\r\n');
    put(root, 'bom.txt', bytes);
    const source = captureRequirementSource({ projectRoot: root, specDir, sourceFile: 'bom.txt', id: 'SRC-002', version: 1 });
    expect(readFileSync(join(specDir, source.artifact)).equals(bytes)).toBe(true);
  });

  it.each(['specs/../qa/new', 'specs/nested/child', 'qa/CON.txt', 'qa/name.'])('refuses an unsafe or noncanonical consumer directory %s', specDir => {
    const { root } = fixture();
    expect(() => captureRequirementSource({ projectRoot: root, specDir, sourceFile: 'request.txt', id: 'SRC-002', version: 1 })).toThrow();
  });

  it('refuses a junction in a prospective output path', () => {
    const { root, specDir } = fixture();
    mkdirSync(join(root, 'outside'));
    symlinkSync(join(root, 'outside'), join(specDir, 'sources/SRC-002'), process.platform === 'win32' ? 'junction' : 'dir');
    try {
      expect(() => captureRequirementSource({ projectRoot: root, specDir, sourceFile: 'request.txt', id: 'SRC-002', version: 1 })).toThrow(/symlink/);
      expect(existsSync(join(root, 'outside/v1.txt'))).toBe(false);
    } finally { unlinkSync(join(specDir, 'sources/SRC-002')); }
  });
});

describe('v2 source and intent contract', () => {
  it.each([false, true])('validates array/object-form intent through the real requirements API (object=%s)', objectForm => {
    const { specDir } = fixture({ objectForm });
    const errors = [];
    const result = validateRequirementsFile(specDir, errors);
    expect(errors).toEqual([]);
    expect(result.intent.readiness).toBe('ready');
    expect(result.intent.intents['REQ-001'].invariants).toContain('No stored value changes.');
  });

  it('distinguishes an unreviewed generated draft from implementation readiness', () => {
    const { specDir } = fixture();
    const draft = buildRequirementsFromSpec('REQ-001', { intentVersion: 2 });
    expect(validateRequirementIntent(specDir, draft, { ready: false })).toMatchObject({ ok: true, readiness: 'blocked' });
    expect(validateRequirementIntent(specDir, draft)).toMatchObject({ ok: false, blockers: expect.arrayContaining([
      expect.stringContaining('not approved'), expect.stringContaining('no source references'), expect.stringContaining('no observable examples')
    ]) });
  });

  it('does not silently attach source assurance to a legacy ledger', () => {
    const { specDir } = fixture();
    const old = buildRequirementsFromSpec('REQ-001');
    expect(validateRequirementIntent(specDir, old)).toMatchObject({ ok: true, readiness: 'legacy-unassessed' });
    old.requirements[0].intent = {};
    expect(validateRequirementIntent(specDir, old).errors).toContain('Source/intent fields require explicit requirements schema_version: 2');
  });

  it.each([0, 3, '2', null])('rejects unsupported requirements version %j', schema_version => {
    const { specDir, ledger } = fixture();
    ledger.schema_version = schema_version;
    expect(validateRequirementIntent(specDir, ledger).ok).toBe(false);
  });

  it.each(['source_refs', 'decision', 'examples', 'non_goals', 'invariants', 'assumptions', 'questions'])('rejects a v2 intent missing %s', field => {
    const { specDir, ledger } = fixture();
    delete ledger.requirements[0].intent[field];
    expect(validateRequirementIntent(specDir, ledger, { ready: false })).toMatchObject({ ok: false, readiness: 'invalid' });
  });

  it('rejects duplicate requirement IDs instead of silently choosing one', () => {
    const { specDir, ledger } = fixture();
    ledger.requirements.push(structuredClone(ledger.requirements[0]));
    expect(validateRequirementIntent(specDir, ledger).errors.join('; ')).toContain('duplicate id');
  });

  it('rejects duplicate source versions', () => {
    const { specDir, ledger } = fixture();
    ledger.sources.push(structuredClone(ledger.sources[0]));
    expect(validateRequirementIntent(specDir, ledger).errors.join('; ')).toContain('Duplicate requirement source');
  });

  it('rejects duplicate behavior IDs in an otherwise valid intent ledger', () => {
    const { specDir, ledger } = fixture();
    ledger.requirements[0].behaviors.push(structuredClone(ledger.requirements[0].behaviors[0]));
    expect(validateRequirementIntent(specDir, ledger).errors.join('; ')).toContain('behaviors duplicate id');
  });

  it('does not call an intent ready without behavior obligations and a verification plan', () => {
    const { specDir, ledger } = fixture();
    delete ledger.requirements[0].behaviors[0].test_plan;
    expect(validateRequirementIntent(specDir, ledger).errors.join('; ')).toContain('no structured test plan');
    ledger.requirements[0].behaviors = [];
    expect(validateRequirementIntent(specDir, ledger).errors.join('; ')).toContain('no behavior obligations');
    expect(validateRequirementIntent(specDir, ledger, { ready: false }).ok).toBe(true);
  });

  it.each(['../request.txt', '/request.txt', 'sources/SRC-999/v1.txt', 'sources\\SRC-001\\v1.txt'])('rejects noncanonical source path %s', path => {
    const { specDir, ledger } = fixture();
    ledger.sources[0].artifact = path;
    expect(validateRequirementIntent(specDir, ledger).errors.join('; ')).toContain('canonical');
  });

  it('rejects changed original bytes even when the quote still occurs', () => {
    const { specDir, ledger, source, original } = fixture();
    put(specDir, source.artifact, `${original}New constraint\n`);
    expect(validateRequirementIntent(specDir, ledger).errors.join('; ')).toContain('SHA-256 mismatch');
  });

  it('rejects an absent source file', () => {
    const { specDir, ledger, source } = fixture();
    rmSync(join(specDir, source.artifact));
    expect(validateRequirementIntent(specDir, ledger).ok).toBe(false);
  });

  it('rejects a quote not present in the claimed original version even in draft mode', () => {
    const { specDir, ledger } = fixture();
    ledger.requirements[0].intent.source_refs[0].quote = 'Automatically create unknown items.';
    expect(validateRequirementIntent(specDir, ledger, { ready: false }).errors.join('; ')).toContain('does not occur verbatim');
  });

  it('rejects references to an unregistered source version', () => {
    const { specDir, ledger } = fixture();
    ledger.requirements[0].intent.source_refs[0].version = 2;
    expect(validateRequirementIntent(specDir, ledger).errors.join('; ')).toContain('unknown source');
  });

  it('requires a new decision when a referenced source has a newer registered version', () => {
    const { root, specDir, ledger } = fixture();
    ledger.sources.push(captureRequirementSource({ projectRoot: root, specDir, sourceFile: 'request.txt', id: 'SRC-001', version: 2 }));
    expect(validateRequirementIntent(specDir, ledger)).toMatchObject({ ok: false, readiness: 'blocked' });
    ledger.requirements[0].intent.source_refs[0].version = 2;
    expect(validateRequirementIntent(specDir, ledger).ok).toBe(true);
  });

  it('requires an explanation for inferred requirements', () => {
    const { specDir, ledger } = fixture();
    ledger.requirements[0].intent.origin = 'inferred';
    expect(validateRequirementIntent(specDir, ledger).errors.join('; ')).toContain('needs a rationale');
    ledger.requirements[0].intent.rationale = 'A read-only request must not create missing items.';
    expect(validateRequirementIntent(specDir, ledger).ok).toBe(true);
  });

  it.each(['actor', 'reason'])('does not accept an approved claim missing its declared %s', field => {
    const { specDir, ledger } = fixture();
    delete ledger.requirements[0].intent.decision[field];
    expect(validateRequirementIntent(specDir, ledger).errors.join('; ')).toContain('actor and reason');
  });

  it.each(['proposed', 'rejected'])('blocks active intent with a %s decision', status => {
    const { specDir, ledger } = fixture();
    ledger.requirements[0].intent.decision = { status, actor: 'requester', reason: 'Not accepted as current scope.' };
    expect(validateRequirementIntent(specDir, ledger).ok).toBe(false);
  });

  it('keeps superseded requirements as history without treating them as active work', () => {
    const { specDir, ledger } = fixture();
    ledger.requirements[0].status = 'superseded';
    ledger.requirements[0].intent.decision = { status: 'proposed' };
    expect(validateRequirementIntent(specDir, ledger).ok).toBe(true);
  });
});

describe('explicit assumptions and business unknowns', () => {
  it('blocks an unresolved critical assumption but reports a noncritical proposal as a warning', () => {
    const { specDir, ledger } = fixture();
    const assumption = { id: 'ASM-001', description: 'Only the owner can read an item.', critical: true, status: 'proposed' };
    ledger.requirements[0].intent.assumptions.push(assumption);
    expect(validateRequirementIntent(specDir, ledger).ok).toBe(false);
    assumption.critical = false;
    expect(validateRequirementIntent(specDir, ledger)).toMatchObject({ ok: true, warnings: [expect.stringContaining('explicitly proposed')] });
  });

  it('requires actual decision metadata before accepting a critical assumption', () => {
    const { specDir, ledger } = fixture();
    const assumption = { id: 'ASM-001', description: 'Only owners can read.', critical: true, status: 'accepted' };
    ledger.requirements[0].intent.assumptions.push(assumption);
    expect(validateRequirementIntent(specDir, ledger).ok).toBe(false);
    Object.assign(assumption, { actor: 'requester', reason: 'Confirmed owner-only access.' });
    expect(validateRequirementIntent(specDir, ledger).ok).toBe(true);
  });

  it('does not implement a rejected assumption even if it is noncritical', () => {
    const { specDir, ledger } = fixture();
    ledger.requirements[0].intent.assumptions.push({ id: 'ASM-001', description: 'Create on read.', critical: false, status: 'rejected', actor: 'requester', reason: 'No mutation permitted.' });
    expect(validateRequirementIntent(specDir, ledger).ok).toBe(false);
  });

  it('blocks critical questions, preserves noncritical questions and requires answers for resolved claims', () => {
    const { specDir, ledger } = fixture();
    const question = { id: 'Q-001', description: 'Who can read the item?', critical: true, status: 'open' };
    ledger.requirements[0].intent.questions.push(question);
    expect(validateRequirementIntent(specDir, ledger).ok).toBe(false);
    question.critical = false;
    expect(validateRequirementIntent(specDir, ledger)).toMatchObject({ ok: true, warnings: [expect.stringContaining('still open')] });
    question.status = 'resolved';
    expect(validateRequirementIntent(specDir, ledger).ok).toBe(false);
    Object.assign(question, { actor: 'requester', answer: 'The owner only.' });
    expect(validateRequirementIntent(specDir, ledger).ok).toBe(true);
  });

  it.each(['questions', 'assumptions'])('rejects duplicate stable %s IDs', field => {
    const { specDir, ledger } = fixture();
    const entry = field === 'questions' ?
      { id: 'Q-001', description: 'Unknown owner.', critical: false, status: 'open' } :
      { id: 'ASM-001', description: 'Read-only.', critical: false, status: 'proposed' };
    ledger.requirements[0].intent[field] = [entry, structuredClone(entry)];
    expect(validateRequirementIntent(specDir, ledger).errors.join('; ')).toContain('duplicate id');
  });
});

describe('material intent change impact', () => {
  it('does not request business reapproval for execution-status-only changes', () => {
    const { ledger } = fixture();
    const after = structuredClone(ledger);
    after.requirements[0].status = 'passing';
    after.requirements[0].behaviors[0].status = 'passing';
    expect(compareRequirementIntents(ledger, after).requires_reapproval).toEqual([]);
  });

  it.each(['acceptance', 'invariants', 'examples', 'decision', 'supersession'])('reports material %s changes', field => {
    const { ledger } = fixture();
    const after = structuredClone(ledger);
    if (field === 'acceptance') after.requirements[0].acceptance = ['Return only owner-visible values.'];
    if (field === 'invariants') after.requirements[0].intent.invariants = ['Reject non-owner requests.'];
    if (field === 'examples') after.requirements[0].intent.examples[0].then = 'Return only authorized values.';
    if (field === 'decision') after.requirements[0].intent.decision.reason = 'Scope changed.';
    if (field === 'supersession') after.requirements[0].status = 'superseded';
    expect(compareRequirementIntents(ledger, after)).toMatchObject({ changed: ['REQ-001'], requires_reapproval: ['REQ-001'], semantic_assessment: 'not_performed' });
  });

  it('reports added and removed requirements', () => {
    const { ledger } = fixture();
    const after = buildRequirementsFromSpec('REQ-002', { intentVersion: 2 });
    const result = compareRequirementIntents(ledger, after);
    expect(result).toMatchObject({ added: ['REQ-002'], removed: ['REQ-001'], requires_reapproval: ['REQ-001', 'REQ-002'] });
  });

  it('invalidates dependents when source metadata changes without editing the requirement', () => {
    const { ledger } = fixture();
    const after = structuredClone(ledger);
    after.sources[0].sha256 = '0'.repeat(64);
    expect(compareRequirementIntents(ledger, after)).toMatchObject({ changed_sources: ['SRC-001'], source_impacted: ['REQ-001'], requires_reapproval: ['REQ-001'] });
  });

  it('rejects comparisons that pretend a legacy ledger has intent', () => {
    const { ledger } = fixture();
    expect(() => compareRequirementIntents(buildRequirementsFromSpec('REQ-001'), ledger)).toThrow(/two schema-valid v2/);
  });
});
