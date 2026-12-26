import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import yaml from 'js-yaml';
import {
  bindContinuation,
  pauseContinuation,
  planNextContinuationStep,
  resumeContinuation,
} from '../../src/core/continuation-controller.js';
import { PipelineEngine } from '../../src/core/pipeline-engine.js';
import { resolveMacroPacketThresholds, validateModelPolicy } from '../../src/core/model-policy.js';
import { validatePlan } from '../../skills/loom-writing-plans/scripts/validate-plan.mjs';

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const tempDirs = [];

function makeTempDir(prefix = 'loom-batch3-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

describe('Batch 3A: host-agnostic autonomous continuation controller', () => {
  it('plans host-specific continuation commands, stops at human-approval gates, and honors pause/resume', () => {
    const root = makeTempDir('loom-cont-');
    mkdirSync(join(root, '.loom'), { recursive: true });
    writeFileSync(
      join(root, '.loom', 'workflow.yaml'),
      yaml.dump({
        defaults: { pipeline_type: 'flow' },
        pipelines: {
          flow: {
            steps: [
              { id: 'planning', outputs: ['plan.md'], next: 'approved' },
              { id: 'approved', gate: 'human-approval', next: 'executing' },
              { id: 'executing', outputs: [], next: 'done' },
              { id: 'done', outputs: [] },
            ],
          },
        },
      })
    );
    const specDir = join(root, 'specs', '2026-12-26+cont-demo');
    mkdirSync(specDir, { recursive: true });

    const engine = new PipelineEngine(root, specDir);
    engine.initialize('flow');

    // Bind for claude-code
    expect(bindContinuation({ projectRoot: root, specDir, host: 'claude-code' }).ok).toBe(true);
    const step1 = planNextContinuationStep({ projectRoot: root, specDir });
    expect(step1.action).toBe('continue');
    expect(step1.stage).toBe('planning');
    expect(step1.invocation.executable).toBe('claude');
    expect(step1.invocation.args).toContain('--permission-mode');

    // Pause -> stops continuation
    pauseContinuation({ projectRoot: root, specDir, reason: 'manual review' });
    const paused = planNextContinuationStep({ projectRoot: root, specDir });
    expect(paused.action).toBe('stop');
    expect(paused.reason).toContain('manual review');

    // Resume & advance to human-approval gate -> MUST stop at gate!
    resumeContinuation({ projectRoot: root, specDir });
    writeFileSync(join(specDir, 'plan.md'), '# Plan\n');
    expect(engine.advance().to).toBe('approved');
    const atGate = planNextContinuationStep({ projectRoot: root, specDir });
    expect(atGate.action).toBe('stop');
    expect(atGate.is_gate).toBe(true);

    // CLI next works for codex host after approval
    expect(engine.approve().to).toBe('executing');
    bindContinuation({ projectRoot: root, specDir, host: 'codex' });
    const cli = spawnSync(
      process.execPath,
      [join(REPO_ROOT, 'bin/loom.js'), 'continue', 'next', '--cwd', root, '--spec-dir', specDir],
      { encoding: 'utf8', windowsHide: true }
    );
    expect(cli.status, cli.stderr).toBe(0);
    const parsed = JSON.parse(cli.stdout);
    expect(parsed.action).toBe('continue');
    expect(parsed.invocation.executable).toBe('codex');
  });
});

describe('Batch 3B: strong-tier Macro-Packet relaxed task granularity', () => {
  it('relaxes low-complexity owns/behavior floor for strong tier while keeping strict limits for standard tier and public API', () => {
    const policy = validateModelPolicy({
      unmapped: 'standard',
      models: [
        { match: 'std-*', tier: 'standard' },
        { match: 'pro-*', tier: 'strong' },
      ],
    }).normalized;

    expect(resolveMacroPacketThresholds(policy, { tier: 'strong' })).toMatchObject({
      enabled: true,
      thresholds: { maxLowOwns: 6, minMediumDependsOn: 4, maxLowBehaviors: 8 },
    });
    expect(resolveMacroPacketThresholds(policy, { tier: 'standard' })).toMatchObject({
      enabled: false,
      thresholds: {},
    });

    const root = makeTempDir('loom-macro-');
    mkdirSync(join(root, '.loom'), { recursive: true });
    writeFileSync(
      join(root, '.loom', 'workflow.yaml'),
      yaml.dump({
        defaults: { pipeline_type: 'feature' },
        model_policy: {
          unmapped: 'standard',
          models: [{ match: 'pro-*', tier: 'strong' }],
        },
        pipelines: { feature: { steps: [{ id: 'executing', outputs: [] }] } },
      })
    );
    const specDir = join(root, 'specs', '2026-12-26+macro-demo');
    mkdirSync(join(specDir, 'tasks'), { recursive: true });
    writeFileSync(join(specDir, 'spec.md'), '# Spec\nREQ-001: domain feature\n');
    writeFileSync(
      join(specDir, 'requirements.json'),
      JSON.stringify({
        requirements: [
          {
            id: 'REQ-001',
            status: 'failing',
            types: ['functional'],
            required_categories: ['happy-path'],
            acceptance: ['Works end-to-end'],
            behaviors: [1, 2, 3, 4].map((n) => ({
              id: `REQ-001-B0${n}`,
              category: 'happy-path',
              status: 'failing',
              description: `Behavior ${n}`,
              acceptance: [`Behavior ${n} passes`],
            })),
          },
        ],
      })
    );
    writeFileSync(
      join(specDir, 'plan.md'),
      '# Plan\n\n## Task 执行顺序与依赖关系\n\n- [T1 Macro Task](tasks/T1.md)\n'
    );
    writeFileSync(
      join(specDir, 'traceability.json'),
      JSON.stringify({
        requirements: {
          'REQ-001': {
            tasks: ['T1'],
            tests: [],
            evidence: [],
            behaviors: Object.fromEntries(
              [1, 2, 3, 4].map((n) => [
                `REQ-001-B0${n}`,
                { tasks: ['T1'], tests: [], evidence: [] },
              ])
            ),
          },
        },
      })
    );
    // 4 owns & 4 behaviors declared low -> fails standard floor (max 2 owns / 3 behaviors), passes strong Macro-Packet!
    writeFileSync(
      join(specDir, 'tasks', 'T1.md'),
      `---
owns: [src/a.js, src/b.js, src/c.js, src/d.js]
reads: []
depends_on: []
requirements: [REQ-001]
behavior_ids: [REQ-001-B01, REQ-001-B02, REQ-001-B03, REQ-001-B04]
complexity: low
---
# Task 1

- 复杂度：low
- 依赖：无
- 涉及文件：src/a.js, src/b.js, src/c.js, src/d.js
- [ ] 实现核心域逻辑
- 测试：运行行为测试
- 验收映射：REQ-001-B01..B04
`
    );

    const stdCheck = validatePlan({ specDir, projectRoot: root, modelTier: 'standard' });
    expect(stdCheck.ok).toBe(false);
    expect(stdCheck.errors.join(' ')).toContain('below required minimum "medium"');

    const strongCheck = validatePlan({ specDir, projectRoot: root, modelTier: 'strong' });
    expect(strongCheck.ok, strongCheck.errors.join('; ')).toBe(true);

    // Public API flag STILL enforces high even for strong Macro-Packet!
    const t1Path = join(specDir, 'tasks', 'T1.md');
    writeFileSync(
      t1Path,
      readFileSync(t1Path, 'utf8').replace(
        'complexity: low',
        'touches_public_api: true\ncomplexity: low'
      )
    );
    const pubApiCheck = validatePlan({ specDir, projectRoot: root, modelTier: 'strong' });
    expect(pubApiCheck.ok).toBe(false);
    expect(pubApiCheck.errors.join(' ')).toContain('below required minimum "high"');
  });
});
