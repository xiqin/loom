import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Ajv } from 'ajv';
import yaml from 'js-yaml';
import {
  checkDispatchEligibility,
  evaluateEscalation,
  evaluateReviewIndependence,
  matchModelPattern,
  REASONING_EFFORT_LEVELS,
  resolveDispatchTarget,
  resolveEffectiveDispatchTarget,
  resolveReviewDispatchTarget,
  resolveModelTier,
  validateModelPolicy,
} from '../../src/core/model-policy.js';
import { validateWorkflow } from '../../src/core/workflow-contract.js';
import {
  generateImplementationPacket,
  validateFrozenPacketsForComplexTasks,
} from '../../src/core/implementation-packets.js';
import { validateReviewReceipts } from '../../src/core/review-gates.js';
import { PipelineStateStore } from '../../src/core/state-store.js';
import { checkGuidance } from '../../scripts/check-guidance.mjs';
import { readImplementerPromptContract } from '../../scripts/lib/implementer-prompt-guidance.mjs';
import {
  cleanupPolicyProject,
  issueReview,
  policyEngine,
  policyProject,
  rewriteReview,
  withPolicyKeys,
} from '../helpers/policy-project.js';

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const tempDirs = [];
const policyProjects = [];

function makeTempDir(prefix = 'loom-p1-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
  for (const project of policyProjects.splice(0)) {
    cleanupPolicyProject(project);
  }
});

const SAMPLE_POLICY = {
  unmapped: 'standard',
  models: [
    { match: 'fast-*', tier: 'light' },
    { match: 'std-*', tier: 'standard' },
    { match: 'pro-*', tier: 'strong' },
  ],
  dispatch: {
    low: 'fast-mini',
    medium: 'std-main',
    high: 'pro-max',
  },
  profiles: {
    light: { prompt_variant: 'concise', allowed_complexity: ['low'], escalate_after_failures: 1 },
    standard: {
      prompt_variant: 'full',
      allowed_complexity: ['low', 'medium'],
      escalate_after_failures: 2,
    },
    strong: {
      prompt_variant: 'full',
      allowed_complexity: ['low', 'medium', 'high'],
      escalate_after_failures: 3,
    },
  },
  review: {
    require_different_model: ['medium', 'high'],
  },
};

describe('P1: user-configured model_policy schema, resolution, dispatch, and escalation', () => {
  it('matches the Ajv JSON schema and disables cleanly when omitted', () => {
    const schema = JSON.parse(
      readFileSync(join(REPO_ROOT, 'config/model-policy.schema.json'), 'utf8')
    );
    const ajv = new Ajv({ allErrors: true, strict: true });
    ajv.addKeyword('version');
    const validate = ajv.compile(schema);

    expect(validate(SAMPLE_POLICY)).toBe(true);
    expect(validateModelPolicy(undefined)).toMatchObject({
      ok: true,
      enabled: false,
      normalized: null,
    });
    expect(validateModelPolicy(SAMPLE_POLICY)).toMatchObject({
      ok: true,
      enabled: true,
      errors: [],
      warnings: [],
    });
  });

  it('rejects missing unmapped or unregistered dispatch models in both policy and workflow validation', () => {
    expect(validateModelPolicy({ models: [] }).ok).toBe(false);
    const badDispatch = validateModelPolicy({
      unmapped: 'standard',
      models: [{ match: 'fast-*', tier: 'light' }],
      dispatch: { high: 'unlisted-model' },
    });
    expect(badDispatch.ok).toBe(false);
    expect(badDispatch.errors.join(' ')).toContain('not registered');

    expect(() =>
      validateWorkflow({
        model_policy: { models: [] },
        pipelines: { chore: { steps: [{ id: 'executing' }] } },
      })
    ).toThrow(/Invalid model_policy/);
  });

  it('resolves wildcard model patterns and enforces dispatch eligibility with D6 unknown-model fallback', () => {
    expect(matchModelPattern('fast-*', 'fast-v2')).toBe(true);
    expect(matchModelPattern('fast-*', 'std-v2')).toBe(false);

    const policy = validateModelPolicy(SAMPLE_POLICY).normalized;
    expect(resolveModelTier(policy, { model: 'fast-1', source: 'host' })).toMatchObject({
      tier: 'light',
      prompt_variant: 'concise',
      used_unmapped: false,
    });

    // Known light model allowed on low, blocked on medium.
    expect(
      checkDispatchEligibility(policy, {
        complexity: 'low',
        modelIdentity: { model: 'fast-1', source: 'declared' },
      })
    ).toMatchObject({ allowed: true, prompt_variant: 'concise', tier: 'light' });

    const blocked = checkDispatchEligibility(policy, {
      complexity: 'medium',
      modelIdentity: { model: 'fast-1', source: 'declared' },
    });
    expect(blocked).toMatchObject({ allowed: false, tier: 'light' });
    expect(blocked.reason).toContain('not allowed');

    // D6: unknown identity allows execution with current model under unmapped tier.
    const unknownFallback = checkDispatchEligibility(policy, {
      complexity: 'high',
      modelIdentity: { model: null, source: 'unknown' },
    });
    expect(unknownFallback).toMatchObject({
      allowed: true,
      fallback_current_model: true,
      tier: 'standard',
      prompt_variant: 'full',
    });
    expect(unknownFallback.warning).toContain('unknown');
  });

  it('computes escalation gradient from light -> standard -> strong -> circuit_break', () => {
    const policy = validateModelPolicy(SAMPLE_POLICY).normalized;
    expect(evaluateEscalation(policy, { tier: 'light', failureCount: 1 })).toMatchObject({
      action: 'escalate',
      next_tier: 'standard',
      dispatch_model: 'std-main',
    });
    expect(evaluateEscalation(policy, { tier: 'standard', failureCount: 1 })).toMatchObject({
      action: 'retry',
    });
    expect(evaluateEscalation(policy, { tier: 'standard', failureCount: 2 })).toMatchObject({
      action: 'escalate',
      next_tier: 'strong',
      dispatch_model: 'pro-max',
    });
    expect(evaluateEscalation(policy, { tier: 'strong', failureCount: 3 })).toMatchObject({
      action: 'circuit_break',
    });
  });

  it('supports profiles reasoning_effort defaults with per-complexity dispatch overrides and schema validation', () => {
    const schema = JSON.parse(
      readFileSync(join(REPO_ROOT, 'config/model-policy.schema.json'), 'utf8')
    );
    const ajv = new Ajv({ allErrors: true, strict: true });
    ajv.addKeyword('version');
    const validate = ajv.compile(schema);

    const effortPolicy = {
      unmapped: 'standard',
      models: [
        { match: 'gpt-6.2-sol*', tier: 'standard' },
        { match: 'gpt-6.3-astra*', tier: 'strong' },
      ],
      dispatch: {
        low: { model: 'gpt-6.2-sol', reasoning_effort: 'medium' },
        medium: 'gpt-6.2-sol',
        high: { model: 'gpt-6.3-astra', reasoning_effort: 'xhigh' },
      },
      profiles: {
        light: {
          prompt_variant: 'concise',
          allowed_complexity: ['low'],
          escalate_after_failures: 1,
          reasoning_effort: 'low',
        },
        standard: {
          prompt_variant: 'full',
          allowed_complexity: ['low', 'medium'],
          escalate_after_failures: 2,
          reasoning_effort: 'high',
        },
        strong: {
          prompt_variant: 'full',
          allowed_complexity: ['low', 'medium', 'high'],
          escalate_after_failures: 3,
          reasoning_effort: 'high',
        },
      },
      review: {
        require_different_model: ['medium', 'high'],
      },
    };

    expect(REASONING_EFFORT_LEVELS).toContain('high');
    expect(validate(effortPolicy)).toBe(true);

    const checked = validateModelPolicy(effortPolicy);
    expect(checked).toMatchObject({ ok: true, enabled: true, errors: [], warnings: [] });
    expect(checked.normalized.dispatch).toEqual({
      low: 'gpt-6.2-sol',
      medium: 'gpt-6.2-sol',
      high: 'gpt-6.3-astra',
    });

    // Same model downshifted on low via dispatch override, inheriting profile default on medium.
    expect(resolveDispatchTarget(effortPolicy, 'low')).toMatchObject({
      model: 'gpt-6.2-sol',
      tier: 'standard',
      reasoning_effort: 'medium',
      reasoning_effort_source: 'dispatch',
    });
    expect(resolveDispatchTarget(effortPolicy, 'medium')).toMatchObject({
      model: 'gpt-6.2-sol',
      tier: 'standard',
      reasoning_effort: 'high',
      reasoning_effort_source: 'profile',
    });
    expect(resolveDispatchTarget(effortPolicy, 'high')).toMatchObject({
      model: 'gpt-6.3-astra',
      tier: 'strong',
      reasoning_effort: 'xhigh',
      reasoning_effort_source: 'dispatch',
    });

    // checkDispatchEligibility reflects per-complexity dispatch override when model matches.
    expect(
      checkDispatchEligibility(effortPolicy, {
        complexity: 'low',
        modelIdentity: { model: 'gpt-6.2-sol', source: 'host' },
      })
    ).toMatchObject({ allowed: true, tier: 'standard', reasoning_effort: 'medium' });
    expect(
      checkDispatchEligibility(effortPolicy, {
        complexity: 'medium',
        modelIdentity: { model: 'gpt-6.2-sol', source: 'host' },
      })
    ).toMatchObject({ allowed: true, tier: 'standard', reasoning_effort: 'high' });

    // Escalation surfaces both dispatch_model and effective dispatch_reasoning_effort.
    expect(evaluateEscalation(effortPolicy, { tier: 'standard', failureCount: 1 })).toMatchObject({
      action: 'retry',
      reasoning_effort: 'high',
    });
    expect(evaluateEscalation(effortPolicy, { tier: 'standard', failureCount: 2 })).toMatchObject({
      action: 'escalate',
      next_tier: 'strong',
      dispatch_model: 'gpt-6.3-astra',
      dispatch_reasoning_effort: 'xhigh',
    });

    // Invalid reasoning_effort and extra fields fail both Ajv schema and validateModelPolicy.
    const invalidProfileEffort = {
      ...effortPolicy,
      profiles: { ...effortPolicy.profiles, standard: { reasoning_effort: 'turbo' } },
    };
    expect(validate(invalidProfileEffort)).toBe(false);
    expect(validateModelPolicy(invalidProfileEffort).ok).toBe(false);

    const invalidDispatchObj = {
      ...effortPolicy,
      dispatch: { low: { model: 'gpt-6.2-sol', reasoning_effort: 'ultra', extra: true } },
    };
    expect(validate(invalidDispatchObj)).toBe(false);
    const badDispatchRes = validateModelPolicy(invalidDispatchObj);
    expect(badDispatchRes.ok).toBe(false);
    expect(badDispatchRes.errors.join(' ')).toContain('reasoning_effort');
  });

  it('supports an explicit reviewer dispatch and allows same-model review by default', () => {
    const policy = {
      ...SAMPLE_POLICY,
      review: {
        require_different_model: [],
        dispatch: {
          medium: { model: 'std-main', reasoning_effort: 'high' },
          high: { model: 'pro-max', reasoning_effort: 'xhigh' },
        },
      },
    };
    const schema = JSON.parse(
      readFileSync(join(REPO_ROOT, 'config/model-policy.schema.json'), 'utf8')
    );
    const ajv = new Ajv({ allErrors: true, strict: true });
    ajv.addKeyword('version');
    expect(ajv.compile(schema)(policy)).toBe(true);

    const normalized = validateModelPolicy(policy).normalized;
    expect(resolveReviewDispatchTarget(normalized, 'medium')).toMatchObject({
      configured: true,
      model: 'std-main',
      reasoning_effort: 'high',
    });
    expect(resolveReviewDispatchTarget(normalized, 'low')).toMatchObject({
      configured: false,
      model: null,
      fallback_current_model: true,
    });
    expect(evaluateReviewIndependence(normalized, {
      complexity: 'medium',
      executedBy: { model: 'std-main', source: 'host' },
      reviewedBy: { model: 'std-main', source: 'host' },
    })).toMatchObject({ ok: true, model_independence: 'same_model' });
  });

  it('falls back to the host model when no role target is configured', () => {
    const policy = validateModelPolicy({
      unmapped: 'standard',
      models: [
        { match: 'gpt-6.2-sol*', tier: 'standard' },
        { match: 'gpt-6.3-astra*', tier: 'strong' },
      ],
      profiles: {
        standard: { reasoning_effort: 'high' },
        strong: { reasoning_effort: 'xhigh' },
      },
      review: { require_different_model: [] },
    }).normalized;

    expect(resolveEffectiveDispatchTarget(policy, {
      complexity: 'high',
      hostModelIdentity: { model: 'gpt-6.3-astra', source: 'host' },
    })).toMatchObject({
      configured: false,
      model: 'gpt-6.3-astra',
      model_source: 'host',
      tier: 'strong',
      reasoning_effort: 'xhigh',
      fallback_current_model: true,
    });
    expect(resolveEffectiveDispatchTarget(undefined, {
      role: 'reviewer',
      complexity: 'medium',
      hostModelIdentity: { model: 'gpt-6.2-sol', source: 'host' },
    })).toMatchObject({
      model: 'gpt-6.2-sol',
      model_source: 'host',
      fallback_current_model: true,
    });
  });

});

describe('P1: heterogeneous review independence and doctor model_policy diagnostics', () => {
  it('blocks known same-model review on medium/high, passes different models, and marks unknown as unverified', () => {
    const policy = validateModelPolicy(SAMPLE_POLICY).normalized;
    const exec = { host: 'opencode', model: 'std-main', tier: 'standard', source: 'host' };
    const sameRev = { host: 'opencode', model: 'std-main', tier: 'standard', source: 'host' };
    const diffRev = { host: 'opencode', model: 'pro-max', tier: 'strong', source: 'host' };
    const unknownRev = { host: 'opencode', model: null, tier: null, source: 'unknown' };

    expect(
      evaluateReviewIndependence(policy, {
        complexity: 'medium',
        executedBy: exec,
        reviewedBy: sameRev,
      })
    ).toMatchObject({ ok: false, model_independence: 'same_model' });

    expect(
      evaluateReviewIndependence(policy, {
        complexity: 'high',
        executedBy: exec,
        reviewedBy: diffRev,
      })
    ).toMatchObject({ ok: true, model_independence: 'verified' });

    expect(
      evaluateReviewIndependence(policy, {
        complexity: 'medium',
        executedBy: exec,
        reviewedBy: unknownRev,
      })
    ).toMatchObject({ ok: true, model_independence: 'unverified' });

    expect(
      evaluateReviewIndependence(policy, {
        complexity: 'low',
        executedBy: exec,
        reviewedBy: sameRev,
      })
    ).toMatchObject({ ok: true, required: false, model_independence: 'same_model' });
  });

  it('enforces heterogeneous review inside validateReviewReceipts when modelPolicy is configured', () => {
    const p = policyProject();
    policyProjects.push(p);
    writeFileSync(
      join(p.specDir, 'tasks', 'T1.md'),
      '---\nowns: [source.js]\nreads: []\ndepends_on: []\nrequirements: [REQ-001]\nbehavior_ids: [REQ-001-B01]\ncomplexity: medium\n---\n# T1\n',
      'utf8'
    );
    const store = new PipelineStateStore(p.specDir, { projectRoot: p.root });
    store.updateTask('T1', {
      status: 'done',
      executed_by: { host: 'opencode', model: 'std-main', tier: 'standard', source: 'host' },
    });

    // Sign with same model -> blocked when modelPolicy requires different model.
    issueReview(p, {
      role: 'standards',
      reviewedBy: { host: 'opencode', model: 'std-main', tier: 'standard', source: 'host' },
    });
    issueReview(p, {
      role: 'spec',
      reviewedBy: { host: 'opencode', model: 'pro-max', tier: 'strong', source: 'host' },
    });

    const policy = validateModelPolicy(SAMPLE_POLICY).normalized;
    const sameResult = withPolicyKeys(p, () =>
      validateReviewReceipts({
        specDir: p.specDir,
        projectRoot: p.root,
        trustedPublicKey: p.publicKey,
        executionPublicKey: p.publicKey,
        modelPolicy: policy,
      })
    );
    expect(sameResult.ok).toBe(false);
    expect(sameResult.model_independence['T1:standards']).toBe('same_model');
    expect(sameResult.model_independence['T1:spec']).toBe('verified');

    // Re-sign standards with a different model and strictly newer timestamp -> passes with verified independence.
    const fresh = issueReview(p, {
      role: 'standards',
      reviewedBy: { host: 'opencode', model: 'pro-max', tier: 'strong', source: 'host' },
    });
    const parsed = JSON.parse(readFileSync(fresh.path, 'utf8'));
    expect(parsed.reviewed_by.model).toBe('pro-max');
    rewriteReview(p, fresh, { created_at: new Date(Date.now() + 2000).toISOString() });
    const diffResult = withPolicyKeys(p, () =>
      validateReviewReceipts({
        specDir: p.specDir,
        projectRoot: p.root,
        trustedPublicKey: p.publicKey,
        executionPublicKey: p.publicKey,
        modelPolicy: policy,
      })
    );
    expect(diffResult.ok).toBe(true);
    expect(diffResult.model_independence).toEqual({
      'T1:standards': 'verified',
      'T1:spec': 'verified',
    });
  });

  it('reports valid and invalid model_policy in loom doctor project health and fix plan', () => {
    const root = makeTempDir('loom-doctor-mp-');
    const cli = join(REPO_ROOT, 'bin', 'loom.js');
    mkdirSync(join(root, '.loom', 'rules'), { recursive: true });
    writeFileSync(join(root, '.loom', 'rules', 'constitution.md'), '# Rules\n', 'utf8');
    writeFileSync(
      join(root, '.loom', 'workflow.yaml'),
      yaml.dump({
        defaults: { pipeline_type: 'chore' },
        model_policy: { models: [], dispatch: { high: 'missing-model' } },
        pipelines: { chore: { steps: [{ id: 'executing' }] } },
      }),
      'utf8'
    );

    const invalidReport = JSON.parse(
      execFileSync(process.execPath, [cli, 'doctor', '--json', '--fix-plan'], {
        cwd: root,
        encoding: 'utf8',
      })
    );
    expect(invalidReport.project.health.modelPolicy.status).toBe('error');
    const savedPlan = JSON.parse(readFileSync(invalidReport.fixPlan.path, 'utf8'));
    expect(savedPlan.actions.some((a) => a.id === 'fix-model-policy')).toBe(true);

    writeFileSync(
      join(root, '.loom', 'workflow.yaml'),
      yaml.dump({
        defaults: { pipeline_type: 'chore' },
        model_policy: SAMPLE_POLICY,
        pipelines: { chore: { steps: [{ id: 'executing' }] } },
      }),
      'utf8'
    );
    const validReport = JSON.parse(
      execFileSync(process.execPath, [cli, 'doctor', '--json'], { cwd: root, encoding: 'utf8' })
    );
    expect(validReport.project.health.modelPolicy).toMatchObject({
      status: 'ok',
      unmapped: 'standard',
      mappedModels: 3,
    });
  });
});

describe('P1: medium/high frozen packet gate and single-source concise/full prompts', () => {
  it('enforces frozen-expectations-pass for medium/high tasks while permitting traceability updates', () => {
    const p = policyProject();
    policyProjects.push(p);
    writeFileSync(join(p.specDir, 'spec.md'), '# Spec\nREQ-001: works\n', 'utf8');
    writeFileSync(join(p.specDir, 'plan.md'), '# Plan\n- [T1](tasks/T1.md)\n', 'utf8');
    writeFileSync(
      join(p.specDir, 'tasks', 'T1.md'),
      '---\nowns: [source.js]\nreads: []\ndepends_on: []\nrequirements: [REQ-001]\nbehavior_ids: [REQ-001-B01]\ncomplexity: medium\n---\n# T1\n',
      'utf8'
    );
    writeFileSync(
      join(p.specDir, 'requirements.json'),
      JSON.stringify(
        {
          requirements: [
            {
              id: 'REQ-001',
              status: 'failing',
              types: ['functional'],
              required_categories: ['happy-path'],
              acceptance: ['works'],
              behaviors: [
                {
                  id: 'REQ-001-B01',
                  category: 'happy-path',
                  description: 'works',
                  status: 'failing',
                  acceptance: ['works'],
                  test_plan: {
                    strategy: 'behavior',
                    inputs: ['x'],
                    expected: ['y'],
                    coverage_target: 'happy',
                  },
                },
              ],
            },
          ],
        },
        null,
        2
      ),
      'utf8'
    );
    writeFileSync(
      join(p.specDir, 'traceability.json'),
      JSON.stringify(
        {
          requirements: {
            'REQ-001': {
              tasks: ['T1'],
              tests: [],
              evidence: [],
              behaviors: { 'REQ-001-B01': { tasks: ['T1'], tests: [], evidence: [] } },
            },
          },
        },
        null,
        2
      ),
      'utf8'
    );

    const engine = policyEngine(p, [
      { id: 'verification', validators: ['frozen-expectations-pass'] },
    ]);
    expect(engine.initialize().ok).toBe(true);

    // Missing packet blocks medium task.
    expect(validateFrozenPacketsForComplexTasks(p.specDir).ok).toBe(false);
    expect(engine.advance()).toMatchObject({ ok: false, validator: 'frozen-expectations-pass' });

    // Freeze packet, then simulate executing updating traceability tests/evidence.
    expect(generateImplementationPacket(p.specDir, 'T1').ok).toBe(true);
    writeFileSync(
      join(p.specDir, 'traceability.json'),
      JSON.stringify(
        {
          requirements: {
            'REQ-001': {
              tasks: ['T1'],
              tests: ['tests/t1.test.js'],
              evidence: ['evidence/t1.log'],
              behaviors: {
                'REQ-001-B01': {
                  tasks: ['T1'],
                  tests: ['tests/t1.test.js'],
                  evidence: ['evidence/t1.log'],
                },
              },
            },
          },
        },
        null,
        2
      ),
      'utf8'
    );

    expect(validateFrozenPacketsForComplexTasks(p.specDir)).toMatchObject({
      ok: true,
      checked_tasks: ['T1'],
    });
    expect(engine.advance()).toMatchObject({ ok: true, complete: true });
  });

  it('keeps concise/full implementer prompts in sync with canonical contract and checks acceptance-tester prompt', () => {
    const contract = readImplementerPromptContract(
      join(REPO_ROOT, 'config/implementer-prompt.schema.json')
    );
    const concisePath = join(
      REPO_ROOT,
      'skills/loom-subagent-driven-development/implementer-prompt.concise.md'
    );
    const acceptancePath = join(
      REPO_ROOT,
      'skills/loom-subagent-driven-development/acceptance-tester-prompt.md'
    );
    expect(existsSync(concisePath)).toBe(true);
    expect(existsSync(acceptancePath)).toBe(true);

    const concise = readFileSync(concisePath, 'utf8');
    expect(concise.trimEnd().split(/\r?\n/).length).toBeLessThanOrEqual(contract.maxConciseLines);
    for (const item of contract.hardRedlines) {
      expect(concise).toContain(`[${item.id}]`);
    }

    const acceptance = readFileSync(acceptancePath, 'utf8');
    expect(acceptance).toContain('禁止修改生产代码');
    expect(acceptance).toContain('--check-expectations');

    // Drifting concise prompt in a copied fixture is caught by checkGuidance.
    const dir = makeTempDir('loom-guidance-p1-');
    for (const name of ['config', 'templates', 'skills', 'README.md', 'package.json']) {
      cpSync(join(REPO_ROOT, name), join(dir, name), { recursive: true });
    }
    expect(checkGuidance(dir).ok).toBe(true);
    writeFileSync(
      join(dir, 'skills/loom-subagent-driven-development/implementer-prompt.concise.md'),
      '# drifted concise prompt\n',
      'utf8'
    );
    const drifted = checkGuidance(dir);
    expect(drifted.ok).toBe(false);
    expect(drifted.errors.some((e) => e.includes('implementer-prompt.concise.md'))).toBe(true);
  });
});
