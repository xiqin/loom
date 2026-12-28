import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import yaml from 'js-yaml';
import { diagnoseModelPolicy } from '../../src/commands/doctor.js';

const roots = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('doctor model policy diagnostics', () => {
  it('recognizes the ignored local model policy overlay', () => {
    const root = mkdtempSync(join(tmpdir(), 'loom-doctor-policy-'));
    roots.push(root);
    const loomDir = join(root, '.loom');
    mkdirSync(loomDir);
    writeFileSync(join(loomDir, 'workflow.yaml'), yaml.dump({
      workflow_version: 1,
      pipelines: { feature: [{ id: 'start' }] },
    }));
    writeFileSync(join(loomDir, 'model-policy.local.yaml'), yaml.dump({
      model_policy: {
        unmapped: 'standard',
        models: [{ match: 'gpt-6.2-sol*', tier: 'standard' }],
      },
    }));

    expect(diagnoseModelPolicy(loomDir)).toMatchObject({
      status: 'ok',
      mappedModels: 1,
      unmapped: 'standard',
    });
  });
});
