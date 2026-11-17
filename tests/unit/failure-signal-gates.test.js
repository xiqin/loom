import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import yaml from 'js-yaml';
import { PipelineEngine } from '../../src/core/pipeline-engine.js';
import { runFailureSignals } from '../../src/core/failure-signals.js';
import { failureSignalProject } from '../helpers/failure-signal-project.js';
import { put } from '../helpers/quality-project.js';

const projects = [];
function fixture() {
  const p = failureSignalProject();
  projects.push(p);
  return p;
}
const step = {
  id: 'verification',
  validators: ['failure-signals-pass'],
  required_failure_signals: ['REQ-001-B01'],
};
function engine(p, steps = [step]) {
  put(p.root, '.loom/workflow.yaml', yaml.dump({ pipelines: { chore: { steps } } }));
  return new PipelineEngine(p.root, p.specDir);
}
function trusted(p, callback) {
  const previous = process.env.LOOM_RECEIPT_PUBLIC_KEY;
  process.env.LOOM_RECEIPT_PUBLIC_KEY = p.publicKey;
  try {
    return callback();
  } finally {
    if (previous === undefined) delete process.env.LOOM_RECEIPT_PUBLIC_KEY;
    else process.env.LOOM_RECEIPT_PUBLIC_KEY = previous;
  }
}
afterEach(() => {
  for (const p of projects.splice(0)) p.cleanup();
});

describe('strict independent failure-signal workflow gate', () => {
  it.each([
    { required_failure_signals: undefined },
    { required_failure_signals: [] },
    { required_failure_signals: 'REQ-001-B01' },
    { required_failure_signals: ['REQ-001'] },
    { required_failure_signals: ['REQ-001-B01', 'REQ-001-B01'] },
    { validators: [], required_failure_signals: ['REQ-001-B01'] },
  ])('rejects invalid policy %j before creating state', (patch) => {
    const p = fixture();
    expect(() => engine(p, [{ ...step, ...patch }])).toThrow();
    expect(existsSync(join(p.specDir, 'pipeline.state.json'))).toBe(false);
  });

  it('blocks missing evidence without advancing state', () => {
    const p = fixture();
    const pipeline = engine(p);
    pipeline.initialize('chore');
    const before = pipeline.store.read();
    expect(trusted(p, () => pipeline.advance())).toMatchObject({
      ok: false,
      validator: 'failure-signals-pass',
    });
    expect(pipeline.store.read()).toEqual(before);
  });

  it('blocks unsigned candidates even when all command observations matched', async () => {
    const p = fixture();
    const pipeline = engine(p);
    pipeline.initialize('chore');
    expect((await runFailureSignals(p)).ok).toBe(true);
    expect(trusted(p, () => pipeline.advance())).toMatchObject({
      ok: false,
      validator: 'failure-signals-pass',
    });
  });

  it('passes only current signed observations and actual regression', async () => {
    const p = fixture();
    const pipeline = engine(p);
    expect(pipeline.initialize('chore').ok).toBe(true);
    expect((await runFailureSignals({ ...p, signingKeyFile: p.privateKeyFile })).ok).toBe(true);
    expect(trusted(p, () => pipeline.advance())).toMatchObject({ ok: true, complete: true });
  });

  it('does not silently omit an explicitly required behavior from an authentic bundle', async () => {
    const p = fixture();
    const pipeline = engine(p, [
      { ...step, required_failure_signals: ['REQ-001-B01', 'REQ-002-B01'] },
    ]);
    pipeline.initialize('chore');
    await runFailureSignals({ ...p, signingKeyFile: p.privateKeyFile });
    expect(trusted(p, () => pipeline.advance())).toMatchObject({
      ok: false,
      validator: 'failure-signals-pass',
    });
  });

  it('does not allow human approval to bypass missing probe evidence', () => {
    const p = fixture();
    const pipeline = engine(p, [
      { ...step, id: 'approved', gate: 'human-approval' },
      { id: 'verification' },
    ]);
    pipeline.initialize('chore');
    expect(trusted(p, () => pipeline.approve())).toMatchObject({
      ok: false,
      validator: 'failure-signals-pass',
    });
    expect(pipeline.currentStage()).toBe('approved');
  });

  it('invalidates the gate after source changes despite an intact report PASS', async () => {
    const p = fixture();
    const pipeline = engine(p);
    pipeline.initialize('chore');
    await runFailureSignals({ ...p, signingKeyFile: p.privateKeyFile });
    put(p.root, 'source.js', 'export const value = 2;\n');
    expect(
      JSON.parse(readFileSync(join(p.specDir, 'failure-signal-report.json'), 'utf8')).verdict
    ).toBe('pass');
    expect(trusted(p, () => pipeline.advance())).toMatchObject({
      ok: false,
      validator: 'failure-signals-pass',
    });
  });

  it('checks invalid persisted policies at advancement, not just initial workflow load', () => {
    const p = fixture();
    const pipeline = engine(p);
    pipeline.initialize('chore');
    pipeline.store.setDynamicSteps([{ ...step, required_failure_signals: [] }]);
    expect(pipeline.advance().ok).toBe(false);
  });
});
