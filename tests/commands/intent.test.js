import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, readFileSync, rmSync, mkdirSync, symlinkSync, unlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { intentFixture, put } from '../helpers/intent-fixture.js';
import { generateImplementationPacket, validateImplementationPacket } from '../../src/core/implementation-packets.js';

const roots = [];
const cli = resolve('bin/loom.js');
function fixture() { const data = intentFixture(); roots.push(data.root); return data; }
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function run(root, ...args) { return spawnSync(process.execPath, [cli, 'intent', ...args], { cwd: root, encoding: 'utf8', timeout: 30000 }); }

describe('real intent CLI', () => {
  it('captures exact raw input and reports that inference and approval were not performed', () => {
    const data = fixture();
    const result = run(data.root, 'capture', '--spec-dir', 'specs/change', '--source-file', 'request.txt', '--id', 'SRC-002', '--source-version', '1');
    expect(result.status).toBe(0);
    const output = JSON.parse(result.stdout);
    expect(output).toMatchObject({ source: { id: 'SRC-002', version: 1 }, requirement_inference: 'not_performed', ledger_registration: 'not_performed', authenticated: false });
    expect(readFileSync(join(data.specDir, output.source.artifact), 'utf8')).toBe(data.original);
    expect(existsSync(join(data.root, '.loom'))).toBe(false);
  });

  it('creates a non-ready draft and distinguishes draft integrity from execution readiness', () => {
    const data = fixture();
    rmSync(join(data.specDir, 'requirements.json'));
    expect(run(data.root, 'draft', '--spec-dir', 'specs/change').status).toBe(0);
    const draft = run(data.root, 'check', '--spec-dir', 'specs/change', '--draft');
    expect(draft.status).toBe(0);
    expect(JSON.parse(draft.stdout)).toMatchObject({ ok: true, readiness: 'blocked' });
    const ready = run(data.root, 'check', '--spec-dir', 'specs/change');
    expect(ready.status).toBe(1);
    expect(JSON.parse(ready.stdout)).toMatchObject({ ok: false, readiness: 'blocked' });
  });

  it('does not overwrite an existing ledger with a generated draft', () => {
    const data = fixture();
    const before = readFileSync(join(data.specDir, 'requirements.json'), 'utf8');
    expect(run(data.root, 'draft', '--spec-dir', 'specs/change').status).toBe(1);
    expect(readFileSync(join(data.specDir, 'requirements.json'), 'utf8')).toBe(before);
  });

  it('reports a valid ready ledger without representing actor names as authenticated approval', () => {
    const data = fixture();
    const result = run(data.root, 'check', '--spec-dir', 'specs/change');
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      ok: true, schema_version: 2, readiness: 'ready', authenticated: false,
      semantic_verification: 'not_performed', approval_basis: 'declared-decision-metadata-only'
    });
  });

  it('reports source-dependent intent change impact through the CLI', () => {
    const data = fixture();
    put(data.root, 'specs/before/requirements.json', data.ledger);
    data.ledger.requirements[0].intent.non_goals.push('No storage migration');
    data.save();
    const result = run(data.root, 'impact', '--before', 'specs/before', '--spec-dir', 'specs/change');
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ changed: ['REQ-001'], requires_reapproval: ['REQ-001'], semantic_assessment: 'not_performed' });
  });

  it('previews approved acceptance and normal regression expectations without writing a packet', () => {
    const data = fixture();
    const plan = data.ledger.requirements[0].behaviors[0].test_plan;
    plan.inputs = ['Unknown item ID'];
    plan.expected = ['Reading an unknown ID is rejected without a storage write.'];
    plan.regression_expected = ['Reading an existing ID returns its stored value without a write.'];
    data.save();

    const preview = run(data.root, 'packet', '--spec-dir', 'specs/change', '--task', 'T1');

    expect(preview.status, preview.stderr).toBe(0);
    expect(JSON.parse(preview.stdout)).toMatchObject({ ok: true, packet: {
      task_id: 'T1',
      intent: { 'REQ-001': { examples: data.ledger.requirements[0].intent.examples } },
      behaviors: [{ id: 'REQ-001-B01', test_plan: plan }],
      semantic_verification: 'not_performed'
    } });
    expect(existsSync(join(data.specDir, 'implementation-packets'))).toBe(false);
  });

  it('detects changed regression expectations in a frozen task packet', () => {
    const data = fixture();
    const packetArgs = ['packet', '--spec-dir', 'specs/change', '--task', 'T1'];
    const plan = data.ledger.requirements[0].behaviors[0].test_plan;
    plan.regression_expected = ['Existing values still read successfully.'];
    data.save();
    expect(run(data.root, ...packetArgs, '--freeze').status).toBe(0);
    const packetPath = join(data.specDir, 'implementation-packets/T1.json');
    const before = readFileSync(packetPath, 'utf8');
    expect(run(data.root, ...packetArgs, '--check').status).toBe(0);

    plan.regression_expected = ['Existing values may be rewritten during a read.'];
    data.save();

    const check = run(data.root, ...packetArgs, '--check');
    expect(check.status).toBe(1);
    expect(JSON.parse(check.stdout)).toMatchObject({ ok: false, errors: [expect.stringContaining('stale')] });
    expect(run(data.root, ...packetArgs, '--freeze').status).toBe(1);
    expect(readFileSync(packetPath, 'utf8')).toBe(before);
    expect(run(data.root, ...packetArgs, '--freeze', '--force').status).toBe(0);
    expect(run(data.root, ...packetArgs, '--check').status).toBe(0);
  }, 20000);

  it.each(['0', '-1', '1.5', 'Infinity', '9007199254740992'])('rejects invalid source-version %s with a useful diagnostic', version => {
    const data = fixture();
    const result = run(data.root, 'capture', '--spec-dir', 'specs/change', '--source-file', 'request.txt', '--id', 'SRC-002', '--source-version', version);
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/positive integer/);
    expect(existsSync(join(data.specDir, 'sources/SRC-002'))).toBe(false);
  });

  it('does not treat a legacy ledger as provenance-assured', () => {
    const data = fixture();
    delete data.ledger.schema_version;
    delete data.ledger.sources;
    delete data.ledger.requirements[0].intent;
    data.save();
    const result = run(data.root, 'check', '--spec-dir', 'specs/change');
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('legacy requirements have no source assurance');
  });

  it('checks an API-generated absolute-path packet through the real relative-path script', () => {
    const data = fixture();
    expect(generateImplementationPacket(data.specDir, 'T1').ok).toBe(true);
    const result = spawnSync(process.execPath, [
      resolve('scripts/implementation-packets.mjs'), 'check', '--spec-dir', 'specs/change', '--task', 'T1'
    ], { cwd: data.root, encoding: 'utf8', timeout: 30000 });
    expect(result.status, result.stderr).toBe(0);
  });

  it('checks a script-generated relative-path packet through the absolute-path public API', () => {
    const data = fixture();
    const result = spawnSync(process.execPath, [
      resolve('scripts/implementation-packets.mjs'), 'generate', '--spec-dir', 'specs/change', '--task', 'T1'
    ], { cwd: data.root, encoding: 'utf8', timeout: 30000 });
    expect(result.status, result.stderr).toBe(0);
    expect(validateImplementationPacket(data.specDir, 'T1')).toMatchObject({ ok: true, errors: [] });
  });

  it('does not follow a spec-directory junction to write a draft outside its selected project location', () => {
    const data = fixture();
    const outside = join(data.root, 'separate');
    put(outside, 'spec.md', '# Input\nREQ-001: Keep original scope.\n');
    mkdirSync(join(data.root, 'qa'));
    symlinkSync(outside, join(data.root, 'qa/linked'), process.platform === 'win32' ? 'junction' : 'dir');
    try {
      const result = run(data.root, 'draft', '--spec-dir', 'qa/linked');
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('symlink');
      expect(existsSync(join(outside, 'requirements.json'))).toBe(false);
    } finally { unlinkSync(join(data.root, 'qa/linked')); }
  });
});
