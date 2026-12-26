import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import yaml from 'js-yaml';
import {
  captureCorrectionMemory,
  findPromotionCandidates,
  promoteMemoryEntry,
} from '../../src/core/memory-promotion.js';
import { checkCiTamper } from '../../src/core/ci-tamper-check.js';
import { PipelineEngine } from '../../src/core/pipeline-engine.js';

const require = createRequire(import.meta.url);
const preToolUseAudit = require('../../hooks/handlers/pre-tool-use-audit.cjs');
const compactionAudit = require('../../hooks/handlers/compaction-audit.cjs');

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const tempDirs = [];

function makeTempDir(prefix = 'loom-batch1-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function initGitRepo(root) {
  execFileSync('git', ['init', '-q'], { cwd: root, windowsHide: true });
  execFileSync('git', ['-c', 'user.email=test@example.com', '-c', 'user.name=test', 'add', '.'], {
    cwd: root,
    windowsHide: true,
  });
  execFileSync(
    'git',
    ['-c', 'user.email=test@example.com', '-c', 'user.name=test', 'commit', '-qm', 'init'],
    { cwd: root, windowsHide: true }
  );
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

describe('Batch 1A: correction capture & promotion flywheel', () => {
  it('captures corrections on failure & pre-compact, detects >=2 repeats, and promotes to active hook & principle doc', () => {
    const root = makeTempDir('loom-promote-');
    mkdirSync(join(root, '.loom', 'memory'), { recursive: true });
    mkdirSync(join(root, '.loom', 'rules'), { recursive: true });
    writeFileSync(
      join(root, '.loom', 'memory', 'store.json'),
      JSON.stringify({ entries: [], sessions: [] }, null, 2)
    );
    writeFileSync(join(root, '.loom', 'rules', 'security.md'), '# SECURITY\n');

    // First correction via API
    const c1 = captureCorrectionMemory({
      projectRoot: root,
      reason: 'Do not run raw sqlite3 drop commands',
      why: 'Drops local verification fixtures',
      missingContext: 'Use migration script instead',
      rootCauseKey: 'raw-sqlite-drop',
    });
    expect(c1.captured).toBe(true);
    expect(findPromotionCandidates(root)).toHaveLength(0);

    // Second correction via PreCompact hook with matching root cause
    const compactRes = compactionAudit.run({
      event: 'PreCompact',
      payload: {
        projectRoot: root,
        corrections: [{ reason: 'raw-sqlite-drop', why: 'Repeated before compact' }],
      },
    });
    expect(compactRes.capturedCorrections).toBe(1);

    const candidates = findPromotionCandidates(root, { minOccurrences: 2 });
    expect(candidates).toHaveLength(1);
    expect(candidates[0]).toMatchObject({ root_cause_key: 'raw-sqlite-drop', count: 2 });

    // Doctor surfaces promotion candidates
    const docCli = spawnSync(
      process.execPath,
      [join(REPO_ROOT, 'bin/loom.js'), 'doctor', '--cwd', root, '--json'],
      { encoding: 'utf8', windowsHide: true }
    );
    expect(docCli.status).toBe(0);
    expect(JSON.parse(docCli.stdout).project.health.memoryPromotion.candidateCount).toBe(1);

    // Promote to hook rule -> immediately enforced by pre-tool-use-audit!
    const promoted = promoteMemoryEntry({
      projectRoot: root,
      rootCauseKey: 'raw-sqlite-drop',
      target: 'hook',
      pattern: 'sqlite3\\s+.*drop\\s+table',
    });
    expect(promoted.ok).toBe(true);
    expect(existsSync(promoted.artifact)).toBe(true);
    expect(findPromotionCandidates(root)).toHaveLength(0);

    const hookDecision = preToolUseAudit.run({
      event: 'PreToolUse',
      payload: { projectRoot: root, tool: 'bash', command: 'sqlite3 app.db "drop table users"' },
    });
    expect(hookDecision.status).toBe('blocked');
    expect(hookDecision.reversibility).toBe('L3');

    // Promote another entry to principle doc
    captureCorrectionMemory({
      projectRoot: root,
      reason: 'Always escape HTML in exports',
      rootCauseKey: 'escape-html',
    });
    const princ = promoteMemoryEntry({
      projectRoot: root,
      rootCauseKey: 'escape-html',
      target: 'principle',
      principleDoc: 'security',
    });
    expect(princ.ok).toBe(true);
    expect(readFileSync(join(root, '.loom', 'rules', 'security.md'), 'utf8')).toContain(
      'Always escape HTML in exports'
    );
  });

  it('automatically captures correction memory on PipelineEngine.markFailed when .loom exists', () => {
    const root = makeTempDir('loom-fail-mem-');
    mkdirSync(join(root, '.loom', 'memory'), { recursive: true });
    writeFileSync(
      join(root, '.loom', 'memory', 'store.json'),
      JSON.stringify({ entries: [], sessions: [] }, null, 2)
    );
    writeFileSync(
      join(root, '.loom', 'workflow.yaml'),
      yaml.dump({
        defaults: { pipeline_type: 'mini' },
        pipelines: { mini: { steps: [{ id: 'executing', outputs: [] }] } },
      })
    );
    const specDir = join(root, 'specs', '2026-12-26+fail-capture');
    mkdirSync(specDir, { recursive: true });

    const engine = new PipelineEngine(root, specDir);
    engine.initialize('mini');
    engine.markFailed('Missing auth token check');

    const stored = JSON.parse(readFileSync(join(root, '.loom', 'memory', 'store.json'), 'utf8'));
    expect(stored.entries.some((e) => e.content.includes('Missing auth token check'))).toBe(true);
  });
});

describe('Batch 1B: 3-tier reversibility in pre-tool-use-audit', () => {
  it('auto-approves L1 reversible commands, warns on L2 contract/cost commands, and blocks L3 irreversible actions unless approved', () => {
    const l1 = preToolUseAudit.run({
      event: 'PreToolUse',
      payload: { tool: 'bash', command: 'npm test' },
    });
    expect(l1).toMatchObject({ status: 'ok', reversibility: 'L1', risk: 'low' });

    const l2 = preToolUseAudit.run({
      event: 'PreToolUse',
      payload: { tool: 'bash', command: 'npm install lodash' },
    });
    expect(l2).toMatchObject({ status: 'warned', reversibility: 'L2', risk: 'medium' });

    for (const cmd of [
      'git push origin main',
      'npm publish --access public',
      'curl -X POST https://hooks.slack.com/services/T0/B0/XX -d "{}"',
      'psql -c "DROP TABLE orders;"',
      'chmod -R 777 /var/app',
    ]) {
      const blocked = preToolUseAudit.run({
        event: 'PreToolUse',
        payload: { tool: 'bash', command: cmd },
      });
      expect(blocked.status, cmd).toBe('blocked');
      expect(blocked.reversibility, cmd).toBe('L3');

      const approved = preToolUseAudit.run({
        event: 'PreToolUse',
        payload: { tool: 'bash', command: cmd, approved: true },
      });
      expect(approved.status, cmd).toBe('warned');
      expect(approved.reversibility, cmd).toBe('L3');
    }

    // Localhost curl POST stays L1 reversible
    const localCurl = preToolUseAudit.run({
      event: 'PreToolUse',
      payload: { tool: 'bash', command: 'curl -X POST http://127.0.0.1:3000/api/test -d "{}"' },
    });
    expect(localCurl.status).toBe('ok');
    expect(localCurl.reversibility).toBe('L1');
  });
});

describe('Batch 1C: default frozen-expectations-pass & CI tamper guard', () => {
  it('enables frozen-expectations-pass by default in feature and refactor executing steps', () => {
    const wf = yaml.load(readFileSync(join(REPO_ROOT, 'templates/workflow.yaml'), 'utf8'));
    for (const type of ['feature', 'refactor']) {
      const execStep = wf.pipelines[type].steps.find((s) => s.id === 'executing');
      expect(execStep.validators, type).toContain('frozen-expectations-pass');
    }
    expect(wf.step_catalog.executing.validators).toContain('frozen-expectations-pass');
  });

  it('detects deleted tests, .skip injections, and frozen spec tampering in CI tamper check', () => {
    const root = makeTempDir('loom-tamper-');
    mkdirSync(join(root, 'tests'), { recursive: true });
    mkdirSync(join(root, 'specs', '2026-12-26+demo'), { recursive: true });
    writeFileSync(join(root, 'tests', 'keep.test.js'), 'it("works", () => {});\n');
    writeFileSync(join(root, 'tests', 'drop.test.js'), 'it("exists", () => {});\n');
    writeFileSync(
      join(root, 'specs', '2026-12-26+demo', 'requirements.json'),
      '{"requirements":[]}\n'
    );
    initGitRepo(root);

    // Clean diff -> PASS
    expect(
      checkCiTamper({ projectRoot: root, baseRef: 'HEAD', headRef: 'WORKTREE' })
    ).toMatchObject({ ok: true, verdict: 'PASS' });

    // Tamper: delete drop.test.js, inject it.skip in keep.test.js, modify requirements.json
    unlinkSync(join(root, 'tests', 'drop.test.js'));
    writeFileSync(join(root, 'tests', 'keep.test.js'), 'it.skip("works", () => {});\n');
    writeFileSync(
      join(root, 'specs', '2026-12-26+demo', 'requirements.json'),
      '{"requirements":[{"id":"REQ-999"}]}\n'
    );

    const fail = checkCiTamper({ projectRoot: root, baseRef: 'HEAD', headRef: 'WORKTREE' });
    expect(fail.ok).toBe(false);
    expect(fail.verdict).toBe('FAIL');
    const rules = fail.violations.map((v) => v.rule);
    expect(rules).toEqual(
      expect.arrayContaining(['existing-test-deleted', 'test-skip-injection', 'frozen-spec-tamper'])
    );

    // Explicit opt-in flags allow authorized changes
    const allowed = checkCiTamper({
      projectRoot: root,
      baseRef: 'HEAD',
      headRef: 'WORKTREE',
      allowTestEdits: true,
      allowSpecEdits: true,
    });
    expect(allowed.ok).toBe(true);
  });
});
