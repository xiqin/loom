import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import yaml from 'js-yaml';
import { ingestExternalFeedback } from '../../src/core/feedback-ingest.js';
import { inspectFailureSignals } from '../../src/core/failure-signals.js';
import {
  compareRequirementIntents,
  validateRequirementIntent,
} from '../../src/core/requirement-intent.js';
import { EvidenceStore } from '../../src/core/evidence-store.js';
import { runVerification } from '../../src/core/verification-runner.js';
import { verifyArtifacts } from '../../skills/loom-verification-before-completion/scripts/verify-artifacts.mjs';
import { buildCognitiveReviewBrief } from '../../src/core/cognitive-review.js';
import { PipelineEngine } from '../../src/core/pipeline-engine.js';
import { recordReview } from '../../src/core/review-gates.js';
import {
  captureCorrectionMemory,
  findPromotionCandidates,
} from '../../src/core/memory-promotion.js';
import { validatePlan } from '../../skills/loom-writing-plans/scripts/validate-plan.mjs';
import intentCommand from '../../src/commands/intent.js';
import runCommand from '../../src/commands/run.js';
import doctorCommand from '../../src/commands/doctor.js';
import { intentFixture } from '../helpers/intent-fixture.js';
import { verificationProject } from '../helpers/verification-project.js';

const require = createRequire(import.meta.url);
const preToolUseAudit = require('../../hooks/handlers/pre-tool-use-audit.cjs');

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const tempDirs = [];

function makeTempDir(prefix = 'loom-audit2-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  process.exitCode = 0;
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

describe('Round-2 Audit Closure 1: feedback-ingest <-> failure-signals & external source connectors', () => {
  it('produces SRC-nnn sources & failure-signals.json that immediately pass inspectFailureSignals on v2 ledgers', () => {
    const data = intentFixture({ git: true });
    tempDirs.push(data.root);

    const ingested = ingestExternalFeedback({
      projectRoot: data.root,
      specDir: data.specDir,
      sourceType: 'sentry-error',
      payloadText: JSON.stringify({
        message: 'Unhandled rejection in reader cache',
        permalink: 'https://sentry.io/issues/9001',
      }),
      behaviorId: 'REQ-001-B01',
    });

    expect(ingested.ok).toBe(true);
    expect(ingested.source.id).toBe('SRC-002');
    expect(ingested.ledger_synced).toBe(true);

    const inspected = inspectFailureSignals({
      projectRoot: data.root,
      specDir: data.specDir,
    });
    expect(inspected.ok).toBe(true);
    expect(inspected.signals).toHaveLength(1);
    expect(inspected.signals[0]).toMatchObject({
      id: 'SIG-001',
      behavior_id: 'REQ-001-B01',
      source_refs: [{ id: 'SRC-002', version: 1 }],
    });
  });

  it('supports loom intent capture --from-json connector payloads and diagnoses tampered external sources in loom doctor', async () => {
    const data = intentFixture();
    tempDirs.push(data.root);
    mkdirSync(join(data.root, '.loom', 'rules'), { recursive: true });
    writeFileSync(join(data.root, '.loom', 'rules', 'constitution.md'), '# Constitution\n');

    const prReviewJson = join(data.root, 'pr-review.json');
    writeFileSync(
      prReviewJson,
      JSON.stringify({
        title: 'Guard null session token on retry',
        html_url: 'https://github.com/org/repo/pull/12#discussion_r1',
      })
    );

    const captured = intentCommand('capture', {
      cwd: data.root,
      specDir: data.specDir,
      fromJson: 'pr-review.json',
      id: 'SRC-002',
      sourceVersion: '1',
      kind: 'pr-review',
    });
    expect(captured.source).toMatchObject({
      id: 'SRC-002',
      version: 1,
      kind: 'pr-review',
      locator: 'https://github.com/org/repo/pull/12#discussion_r1',
    });

    // Doctor checks external sources health -> ok when intact, warning when tampered
    const healthyReport = await doctorCommand({ cwd: data.root, json: true });
    expect(healthyReport.project.health.externalSources).toMatchObject({
      status: 'ok',
      totalSources: 1,
    });

    writeFileSync(join(data.specDir, data.source.artifact), 'tampered source content\n');
    const tamperedReport = await doctorCommand({
      cwd: data.root,
      json: true,
      fixPlan: true,
      fixPlanOut: '.loom/doctor/ext-plan.json',
    });
    expect(tamperedReport.project.health.externalSources.status).toBe('warning');
    expect(tamperedReport.fixPlan.actions.some((a) => a.id === 'review-external-sources')).toBe(
      true
    );
  });
});

describe('Round-2 Audit Closure 2: outcome validation in v1 & reapproval impact in v2 + PR traceability anchors', () => {
  it('rejects malformed outcome on v1 requirements.json and flags outcome changes for reapproval in v2', () => {
    const data = intentFixture();
    tempDirs.push(data.root);

    const v1Invalid = {
      schema_version: 1,
      outcome: { redlines: ['Missing required business_goal'] },
      requirements: [],
    };
    const v1Check = validateRequirementIntent(data.specDir, v1Invalid);
    expect(v1Check.ok).toBe(false);
    expect(v1Check.readiness).toBe('invalid');
    expect(v1Check.errors.join(' ')).toContain('business_goal');

    const before = structuredClone(data.ledger);
    before.outcome = {
      business_goal: 'Keep p99 latency under 100ms',
      redlines: ['No synchronous disk reads on hot path'],
    };
    const after = structuredClone(before);
    after.outcome.redlines = ['Allow fallback disk read'];

    const impact = compareRequirementIntents(before, after);
    expect(impact.outcome_changed).toBe(true);
    expect(impact.requires_reapproval).toContain('REQ-001');
  });

  it('embeds unified spec_id and REQ-id feedback anchors into PR evidence exports', () => {
    const root = makeTempDir('loom-pr-anchors-');
    const specDir = join(root, 'specs', '2026-12-26+payment-retry');
    mkdirSync(specDir, { recursive: true });
    mkdirSync(join(root, '.loom', 'compliance'), { recursive: true });
    writeFileSync(join(specDir, 'spec.md'), '# Payment Retry\n- REQ-001\n- REQ-002\n');
    writeFileSync(
      join(root, '.loom', 'compliance', 'history.json'),
      JSON.stringify([
        {
          spec_dir: 'specs/2026-12-26+payment-retry',
          timestamp: '2026-12-26T10:00:00.000Z',
          stage: 'verification',
          skill: 'loom-verification-before-completion',
          passed: true,
          risk: 'low',
        },
      ])
    );

    const store = new EvidenceStore(root);
    const md = store.render({ format: 'markdown', humanFriendly: true });
    expect(md).toContain('# Loom PR 交付凭证');
    expect(md).toContain('<details>');
    expect(md).toContain('Traceability & Feedback Anchors');
    expect(md).toContain('spec_id="2026-12-26+payment-retry"');
    expect(md).toContain('REQ-001, REQ-002');
    expect(md).toContain('loom feedback ingest --spec-dir specs/2026-12-26+payment-retry');

    const html = store.render({ format: 'html' });
    expect(html).toContain('Traceability &amp; Feedback Anchors');
  });
});

describe('Round-2 Audit Closure 3: 3-part verification report, bugfix frozen expectations & full memory flywheel', () => {
  it('emits 3-part report in runVerification, passes verifyArtifacts with failure nouns, and feeds buildCognitiveReviewBrief', async () => {
    const p = verificationProject();
    tempDirs.push(p.root);
    writeFileSync(
      join(p.specDir, 'requirements.json'),
      JSON.stringify({
        requirements: [
          {
            id: 'REQ-001',
            status: 'passing',
            acceptance: ['External-failure path handled'],
            behaviors: [],
          },
        ],
      })
    );
    writeFileSync(
      join(p.specDir, 'traceability.json'),
      JSON.stringify({
        requirements: {
          'REQ-001': { tasks: ['T1'], tests: ['source.js'], evidence: ['test-report.md'] },
        },
      })
    );

    await runVerification({
      projectRoot: p.root,
      specDir: p.specDir,
      stage: 'executing',
      command: process.execPath,
      args: ['-e', 'console.log("unit-ok")'],
      requirements: ['REQ-001'],
      unverified: ['External failure injection deferred to verification stage'],
    });

    const res = await runVerification({
      projectRoot: p.root,
      specDir: p.specDir,
      stage: 'verification',
      command: process.execPath,
      args: ['-e', 'console.log("ok")'],
      requirements: ['REQ-001'],
      assumptions: ['模拟支付失败后自动走幂等重试（本地时钟偏差 < 1s）'],
      unverified: ['跨地域机房网络分区下的网关限流退避耗时'],
    });
    expect(res.ok).toBe(true);
    const reportText = readFileSync(res.report_path, 'utf8');
    expect(reportText).toContain('# 自动验真报告');
    expect(reportText).toContain('> **结论：通过**');
    expect(reportText).toContain('## 1. 本次测试的默认前提');
    expect(reportText).toContain('- 模拟支付失败后自动走幂等重试（本地时钟偏差 < 1s）');
    expect(reportText).toContain('## 2. 实测项目与结果');
    expect(reportText).toContain('## 3. 覆盖范围与未测盲区');
    expect(reportText).toContain('- 未测盲区：跨地域机房网络分区下的网关限流退避耗时');
    expect(reportText).toContain('<details>');

    // verifyArtifacts must NOT false-positive on normal Chinese prose like "支付失败" when verdict is 通过!
    const checked = verifyArtifacts({ specDir: p.specDir, projectRoot: p.root });
    expect(checked.ok, checked.errors.join('; ')).toBe(true);

    // Cognitive review brief extracts Chinese 未测盲区 item from standard verify-report.md
    const brief = buildCognitiveReviewBrief({
      projectRoot: p.root,
      specDir: p.specDir,
      baseRef: 'HEAD',
      headRef: 'HEAD',
    });
    expect(brief.unverified).toContain('跨地域机房网络分区下的网关限流退避耗时');
  });

  it('enables frozen-expectations-pass in bugfix executing pipeline as well as feature and refactor', () => {
    const wf = yaml.load(readFileSync(join(REPO_ROOT, 'templates/workflow.yaml'), 'utf8'));
    for (const type of ['feature', 'bugfix', 'refactor']) {
      const execStep = wf.pipelines[type].steps.find((s) => s.id === 'executing');
      expect(execStep.validators, type).toContain('frozen-expectations-pass');
    }
  });

  it('captures corrections on gate rejection, non-pass review receipts & task block, clusters findings/*.json, and injects packet advisory memories', async () => {
    const data = intentFixture({ git: true });
    tempDirs.push(data.root);
    mkdirSync(join(data.root, '.loom', 'memory'), { recursive: true });
    writeFileSync(
      join(data.root, '.loom', 'memory', 'store.json'),
      JSON.stringify({ entries: [], sessions: [] }, null, 2)
    );
    writeFileSync(
      join(data.root, '.loom', 'workflow.yaml'),
      yaml.dump({
        defaults: { pipeline_type: 'rev' },
        pipelines: {
          rev: {
            steps: [
              {
                id: 'review-gate',
                gate: 'human-approval',
                approval_requires: ['review-feedback.md'],
                next: 'done',
              },
              { id: 'done', outputs: [] },
            ],
          },
        },
      })
    );

    // 1. Human review-gate feedback with FAIL/BLOCKER captures correction memory while routing to code-review-response
    const engine = new PipelineEngine(data.root, data.specDir);
    engine.initialize('rev');
    writeFileSync(
      join(data.specDir, 'review-feedback.md'),
      'verdict: FAIL\nBLOCKER: missing rate limit\n'
    );
    expect(engine.approve().ok).toBe(true);
    const afterGateStore = JSON.parse(
      readFileSync(join(data.root, '.loom', 'memory', 'store.json'), 'utf8')
    );
    expect(afterGateStore.entries.some((e) => e.tags?.includes('gate-rejection'))).toBe(true);

    // 2. Non-passing review receipt captures memory (using canonical config/finding.schema.json structure)
    mkdirSync(join(data.specDir, 'findings'), { recursive: true });
    writeFileSync(join(data.specDir, 'review-T1.md'), '# Review\nChanges requested.\n');
    const findingPayload = {
      findings: [
        {
          id: 'F-001',
          kind: 'missing',
          severity: 'error',
          status: 'open',
          message: 'Unbounded retry loop in reader',
        },
      ],
    };
    writeFileSync(
      join(data.specDir, 'findings', 'spec-review.json'),
      JSON.stringify(findingPayload)
    );
    const revRec = recordReview({
      projectRoot: data.root,
      specDir: data.specDir,
      taskId: 'T1',
      role: 'spec',
      actor: 'reviewer-1',
      verdict: 'changes_requested',
      reportFile: 'review-T1.md',
      findingsFile: 'findings/spec-review.json',
    });
    expect(revRec.ok).toBe(true);

    // 3. Task blocked via `loom run --task T1 --task-status blocked` captures memory
    await runCommand({
      cwd: data.root,
      specDir: data.specDir,
      task: 'T1',
      taskStatus: 'blocked',
      blocker: 'Circuit breaker after 3 retries on reader',
    });

    // 4. Add a file-scoped correction memory and verify `loom intent packet` attaches advisory_memories without breaking freeze/check!
    captureCorrectionMemory({
      projectRoot: data.root,
      reason: 'src/reader.js must never mutate storage state on cache miss',
      files: ['src/reader.js'],
      tags: ['REQ-001'],
      rootCauseKey: 'reader-cache-miss-purity',
    });

    const preview = intentCommand('packet', {
      cwd: data.root,
      specDir: data.specDir,
      task: 'T1',
    });
    expect(preview.ok).toBe(true);
    expect(preview.advisory_memories?.length).toBeGreaterThanOrEqual(1);
    expect(preview.advisory_memories[0].content).toContain('src/reader.js');

    const frozen = intentCommand('packet', {
      cwd: data.root,
      specDir: data.specDir,
      task: 'T1',
      freeze: true,
    });
    expect(frozen.ok).toBe(true);
    const checked = intentCommand('packet', {
      cwd: data.root,
      specDir: data.specDir,
      task: 'T1',
      check: true,
    });
    expect(checked.ok).toBe(true);

    // 5. Repeated findings across specs cluster into promotion candidates & stage context promotion_reminders!
    const spec2 = join(data.root, 'specs', '2026-12-26+second');
    mkdirSync(join(spec2, 'findings'), { recursive: true });
    writeFileSync(join(spec2, 'findings', 'repeat.json'), JSON.stringify(findingPayload));

    const candidates = findPromotionCandidates(data.root, { minOccurrences: 2 });
    expect(candidates.some((c) => c.findings_hits >= 2)).toBe(true);
    const ctx = engine.getStageContext();
    expect(ctx.promotion_reminders.length).toBeGreaterThanOrEqual(1);
  });
});

describe('Round-2 Audit Closure 4: .loom/policy.json reversibility rules & auto Macro-Packet resolution in validatePlan', () => {
  it('loads custom L3, L2, and L1Allow reversibility rules from .loom/policy.json', () => {
    const root = makeTempDir('loom-policy-rev-');
    mkdirSync(join(root, '.loom'), { recursive: true });
    writeFileSync(
      join(root, '.loom', 'policy.json'),
      JSON.stringify({
        reversibility: {
          l3: [
            {
              id: 'stripe-live-charge',
              pattern: 'stripe\\s+charges\\s+create.*--live',
              reason: 'Live billing charge is irreversible',
            },
          ],
          l2: [
            {
              id: 'schema-codegen',
              pattern: 'prisma\\s+generate',
              reason: 'Regenerates shared client types',
            },
          ],
          l1Allow: ['npm\\s+install\\s+--dry-run'],
        },
      })
    );

    const customL3 = preToolUseAudit.run({
      event: 'PreToolUse',
      payload: {
        projectRoot: root,
        tool: 'bash',
        command: 'stripe charges create --amount 100 --live',
      },
    });
    expect(customL3).toMatchObject({
      status: 'blocked',
      reversibility: 'L3',
      rule: 'stripe-live-charge',
    });

    const customL2 = preToolUseAudit.run({
      event: 'PreToolUse',
      payload: { projectRoot: root, tool: 'bash', command: 'npx prisma generate' },
    });
    expect(customL2).toMatchObject({
      status: 'warned',
      reversibility: 'L2',
      rule: 'schema-codegen',
    });

    const dryRunInstall = preToolUseAudit.run({
      event: 'PreToolUse',
      payload: { projectRoot: root, tool: 'bash', command: 'npm install --dry-run' },
    });
    expect(dryRunInstall).toMatchObject({ status: 'ok', reversibility: 'L1' });

    // Built-in L3 rules can NEVER be bypassed by l1Allow!
    writeFileSync(
      join(root, '.loom', 'policy.json'),
      JSON.stringify({ reversibility: { l1Allow: ['git\\s+push'] } })
    );
    const stillBlocked = preToolUseAudit.run({
      event: 'PreToolUse',
      payload: { projectRoot: root, tool: 'bash', command: 'git push origin main' },
    });
    expect(stillBlocked.status).toBe('blocked');
    expect(stillBlocked.reversibility).toBe('L3');
  });

  it('automatically applies strong-tier Macro-Packet thresholds from workflow.yaml model_policy without explicit modelTier option', () => {
    const root = makeTempDir('loom-auto-macro-');
    mkdirSync(join(root, '.loom'), { recursive: true });
    writeFileSync(
      join(root, '.loom', 'workflow.yaml'),
      yaml.dump({
        defaults: { pipeline_type: 'feature' },
        model_policy: {
          unmapped: 'strong',
          models: [{ match: 'frontier-*', tier: 'strong' }],
        },
        pipelines: { feature: { steps: [{ id: 'executing', outputs: [] }] } },
      })
    );
    const specDir = join(root, 'specs', '2026-12-26+auto-macro');
    mkdirSync(join(specDir, 'tasks'), { recursive: true });
    writeFileSync(join(specDir, 'spec.md'), '# Spec\nREQ-001: macro domain task\n');
    writeFileSync(
      join(specDir, 'requirements.json'),
      JSON.stringify({
        requirements: [
          {
            id: 'REQ-001',
            status: 'failing',
            types: ['functional'],
            required_categories: ['happy-path'],
            acceptance: ['Works'],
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
      '# Plan\n\n## Task 执行顺序与依赖关系\n\n- [T1 Macro](tasks/T1.md)\n'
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
- [ ] 实现宏任务逻辑
- 测试：运行单元与集成测试
- 验收映射：REQ-001-B01..B04
`
    );

    // No modelTier passed -> automatically resolved from model_policy.unmapped: strong!
    const autoCheck = validatePlan({ specDir, projectRoot: root });
    expect(autoCheck.ok, autoCheck.errors.join('; ')).toBe(true);

    // CLI script invocation also passes without --model-tier
    const cli = spawnSync(
      process.execPath,
      [
        join(REPO_ROOT, 'skills/loom-writing-plans/scripts/validate-plan.mjs'),
        '--spec-dir',
        specDir,
      ],
      { encoding: 'utf8', windowsHide: true }
    );
    expect(cli.status, cli.stderr).toBe(0);
  });

  it('runs App Harness readiness check automatically during loom init-project CLI', () => {
    const dir = makeTempDir('loom-init-harness-');
    writeFileSync(
      join(dir, 'package.json'),
      JSON.stringify({ name: 'demo-app', scripts: { start: 'node app.js', test: 'node --test' } })
    );
    const cli = spawnSync(
      process.execPath,
      [join(REPO_ROOT, 'bin/loom.js'), 'init-project', '--cwd', dir, '--tools', 'codex'],
      { encoding: 'utf8', windowsHide: true }
    );
    expect(cli.status, cli.stderr).toBe(0);
    expect(cli.stdout).toContain('harness:');
    expect(cli.stdout).toContain('loom doctor --harness');
  });
});
