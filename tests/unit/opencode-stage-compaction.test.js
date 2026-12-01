import { describe, it, expect } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { PipelineEngine } from '../../src/core/pipeline-engine.js';
import {
  advanceClosedStage,
  inspectClosedStageCompression,
} from '../../src/core/opencode-stage-compaction.js';

const FLOW = `
defaults:
  pipeline_type: feature
pipelines:
  feature:
    steps:
      - id: brainstorming
        next: planning
        outputs: [spec.md]
      - id: planning
        next: executing
        outputs: [plan.md, handoffs/planning.json]
      - id: executing
        outputs: []
`;

function setupProject(yaml) {
  const root = mkdtempSync(join(tmpdir(), 'loom-compact-'));
  mkdirSync(join(root, '.loom'), { recursive: true });
  writeFileSync(join(root, '.loom', 'workflow.yaml'), yaml, 'utf-8');
  writeFileSync(join(root, 'package.json'), JSON.stringify({ version: '9.9.9' }), 'utf-8');
  return root;
}

function stateText(specDir) {
  return readFileSync(join(specDir, 'pipeline.state.json'), 'utf-8');
}

function readyPlanning() {
  const root = setupProject(FLOW);
  const specDir = join(root, 'specs', 'demo');
  mkdirSync(specDir, { recursive: true });
  const engine = new PipelineEngine(root, specDir);
  engine.initialize('feature');
  writeFileSync(join(specDir, 'spec.md'), '# spec', 'utf-8');
  expect(engine.advance()).toMatchObject({ ok: true, to: 'planning' });
  writeFileSync(join(specDir, 'plan.md'), '# plan', 'utf-8');
  engine.store.writeStageHandoff('planning', { status: 'done', summary: 'plan ready' });
  return { root, specDir, engine };
}

describe('inspectClosedStageCompression', () => {
  it('probes a closed stage without advancing it', () => {
    const { root, specDir, engine } = readyPlanning();
    const before = stateText(specDir);

    const gate = inspectClosedStageCompression(root, 'specs/demo');

    expect(gate).toMatchObject({
      ok: true,
      stage: 'planning',
      projectRoot: resolve(root),
      specDir: resolve(specDir),
    });
    expect(stateText(specDir)).toBe(before);
    expect(engine.currentStage()).toBe('planning');
    expect(JSON.parse(before).metadata?.completed).not.toBe(true);
  });

  it('does not request compaction when outputs are still missing', () => {
    const root = setupProject(FLOW);
    const specDir = join(root, 'specs', 'demo');
    mkdirSync(specDir, { recursive: true });
    const engine = new PipelineEngine(root, specDir);
    engine.initialize('feature');
    writeFileSync(join(specDir, 'spec.md'), '# spec', 'utf-8');
    engine.advance();
    writeFileSync(join(specDir, 'plan.md'), '# plan', 'utf-8');

    const gate = inspectClosedStageCompression(root, 'specs/demo');

    expect(gate.ok).toBe(false);
    expect(gate.message).toContain('当前阶段不能推进');
    expect(engine.currentStage()).toBe('planning');
  });

  it('leaves stages without handoffs to the ordinary advance entry point', () => {
    const root = setupProject(FLOW);
    const specDir = join(root, 'specs', 'demo');
    mkdirSync(specDir, { recursive: true });
    const engine = new PipelineEngine(root, specDir);
    engine.initialize('feature');
    writeFileSync(join(specDir, 'spec.md'), '# spec', 'utf-8');

    const gate = inspectClosedStageCompression(root, 'specs/demo');

    expect(gate.ok).toBe(false);
    expect(gate.message).toContain('普通流水线推进入口');
    expect(engine.currentStage()).toBe('brainstorming');
  });

  it('does not complete a terminal stage while refusing compaction', () => {
    const root = setupProject(`
defaults:
  pipeline_type: feature
pipelines:
  feature:
    steps:
      - id: verification
        outputs: [verify-report.md, handoffs/verification.json]
`);
    const specDir = join(root, 'specs', 'demo');
    mkdirSync(specDir, { recursive: true });
    const engine = new PipelineEngine(root, specDir);
    engine.initialize('feature');
    writeFileSync(join(specDir, 'verify-report.md'), 'verdict: PASS', 'utf-8');
    engine.store.writeStageHandoff('verification', { status: 'done', summary: 'verified' });
    const before = stateText(specDir);

    const gate = inspectClosedStageCompression(root, 'specs/demo');
    const preview = engine.advance({ probe: true });

    expect(gate.ok).toBe(false);
    expect(gate.message).toContain('没有下一步');
    expect(preview).toMatchObject({ ok: true, probe: true, complete: true, stage: 'verification' });
    expect(stateText(specDir)).toBe(before);
    expect(JSON.parse(before).metadata?.completed).not.toBe(true);
    expect(engine.currentStage()).toBe('verification');
  });

  it('rejects an uninitialized pipeline and an escaping spec dir', () => {
    const root = setupProject(FLOW);
    expect(inspectClosedStageCompression(root, 'specs/missing').ok).toBe(false);
    expect(inspectClosedStageCompression(root, 'specs/missing').message).toContain('未初始化');
    expect(() => inspectClosedStageCompression(root, '../outside')).toThrow(/spec_dir/);
  });
});

describe('advanceClosedStage', () => {
  it('advances planning to executing without a compaction event', async () => {
    const { root, engine } = readyPlanning();
    const gate = inspectClosedStageCompression(root, 'specs/demo');
    const advanced = await advanceClosedStage(gate, { cancelled: false });

    expect(advanced).toMatchObject({ ok: true, from: 'planning', to: 'executing' });
    expect(engine.currentStage()).toBe('executing');
  });

  it('does not advance twice when the stage changes after the preflight', async () => {
    const { root, engine } = readyPlanning();
    const gate = inspectClosedStageCompression(root, 'specs/demo');
    expect(engine.advance()).toMatchObject({ ok: true, to: 'executing' });

    const refused = await advanceClosedStage(gate, { cancelled: false });

    expect(refused.ok).toBe(false);
    expect(refused.error).toContain('executing');
    expect(engine.currentStage()).toBe('executing');
  });
});
