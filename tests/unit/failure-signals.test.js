import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, readFileSync, readdirSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import {
  inspectFailureSignals,
  runFailureSignals,
  validateFailureSignalReport,
} from '../../src/core/failure-signals.js';
import { captureCodeSnapshot } from '../../src/core/code-snapshot.js';
import { runVerification } from '../../src/core/verification-runner.js';
import { SpecLock } from '../../src/core/lock.js';
import { failureSignalProject, digest } from '../helpers/failure-signal-project.js';
import { put } from '../helpers/quality-project.js';

const projects = [];
// These suites launch real commands and repeatedly snapshot their Git worktrees.
const executionOptions = process.platform === 'win32' ? { timeout: 120000 } : {};
function fixture(options) {
  const p = failureSignalProject(options);
  projects.push(p);
  return p;
}
function report(p) {
  return JSON.parse(readFileSync(join(p.specDir, 'failure-signal-report.json'), 'utf8'));
}
function receipt(p, ref) {
  return JSON.parse(readFileSync(join(p.specDir, ref.receipt_file), 'utf8'));
}
afterEach(() => {
  for (const p of projects.splice(0)) p.cleanup();
});

describe('source-bound failure signal inspection', () => {
  it('inspects real ready intent/probe/regression declarations without execution or initialization', () => {
    const p = fixture();
    const before = captureCodeSnapshot(p.root, { specDir: p.specDir });
    expect(inspectFailureSignals(p)).toMatchObject({
      ok: true,
      executed: false,
      authenticated: false,
    });
    expect(captureCodeSnapshot(p.root, { specDir: p.specDir })).toEqual(before);
    expect(existsSync(join(p.specDir, 'receipts'))).toBe(false);
    expect(existsSync(join(p.root, '.loom'))).toBe(false);
  });

  it.each([
    [
      'unknown property',
      (p) => {
        p.manifest.auto_approve = true;
      },
    ],
    [
      'missing baseline',
      (p) => {
        p.signal.mode = 'bugfix';
      },
    ],
    [
      'invented invariant baseline',
      (p) => {
        p.signal.baseline = { project_root: p.root, snapshot_sha256: '0'.repeat(64) };
      },
    ],
    [
      'duplicate ID',
      (p) => {
        p.manifest.signals.push({ ...p.signal, probe_file: 'sources/other.mjs' });
      },
    ],
    [
      'duplicate probe',
      (p) => {
        p.manifest.signals.push({ ...p.signal, id: 'SIG-002' });
      },
    ],
    [
      'unknown behavior',
      (p) => {
        p.signal.behavior_id = 'REQ-999-B01';
      },
    ],
    [
      'unknown source',
      (p) => {
        p.signal.source_refs[0].id = 'SRC-999';
      },
    ],
    [
      'source traversal',
      (p) => {
        p.signal.probe_file = 'sources/../outside.mjs';
      },
    ],
    [
      'regression traversal',
      (p) => {
        p.manifest.regression.files[0].path = '../outside';
      },
    ],
    [
      'stale regression hash',
      (p) => {
        p.manifest.regression.files[0].sha256 = '0'.repeat(64);
      },
    ],
    [
      'duplicate regression path',
      (p) => {
        p.manifest.regression.files.push({ ...p.manifest.regression.files[0] });
      },
    ],
    [
      'newline argv',
      (p) => {
        p.signal.args.push('bad\nargument');
      },
    ],
    [
      'command injection text',
      (p) => {
        p.manifest.regression.command = 'node\nother';
      },
    ],
    [
      'unknown mode',
      (p) => {
        p.signal.mode = 'mutation_claimed_as_baseline';
      },
    ],
  ])('rejects %s before launching any process', (_name, change) => {
    const p = fixture();
    change(p);
    p.save();
    expect(() => inspectFailureSignals(p)).toThrow();
    expect(existsSync(join(p.specDir, 'receipts'))).toBe(false);
  });

  it('rejects unapproved intent instead of deriving an oracle from current output', () => {
    const p = fixture();
    p.ledger.requirements[0].intent.decision.status = 'proposed';
    put(p.specDir, 'requirements.json', p.ledger);
    expect(() => inspectFailureSignals(p)).toThrow(/ready v2 intent/);
  });

  it('resolves the supported object-form v2 ledger without weakening source validation', () => {
    const p = fixture();
    const [{ id, ...requirement }] = p.ledger.requirements;
    p.ledger.requirements = { [id]: requirement };
    put(p.specDir, 'requirements.json', p.ledger);
    expect(inspectFailureSignals(p).ok).toBe(true);
  });

  it('rejects linked source inputs even if the target is another local file', () => {
    const p = fixture();
    const link = join(p.specDir, 'sources/probe.mjs');
    rmSync(link);
    symlinkSync(join(p.root, 'ignored'), link, process.platform === 'win32' ? 'junction' : 'dir');
    try {
      expect(() => inspectFailureSignals(p)).toThrow();
    } finally {
      rmSync(link);
    }
  });

  it('rejects a baseline whose frozen code bytes changed', () => {
    const p = fixture({ bugfix: true });
    put(p.baseline.root, 'source.js', 'export const value = 7;\n');
    expect(() => inspectFailureSignals(p)).toThrow(/baseline snapshot is stale/);
  });

  it('does not accept the current worktree as its own bug baseline', () => {
    const p = fixture({ bugfix: true });
    p.signal.baseline.project_root = p.root;
    p.save();
    expect(() => inspectFailureSignals(p)).toThrow(/separate Git root/);
  });

  it('rejects a relative baseline path instead of resolving it against a changing cwd', () => {
    const p = fixture({ bugfix: true });
    p.signal.baseline.project_root = 'relative-baseline';
    p.save();
    expect(() => inspectFailureSignals(p)).toThrow(/must be absolute/);
  });
});

describe('actual baseline/current observation and persistent regression', executionOptions, () => {
  it('records a real historical mismatch and unchanged current expectation', async () => {
    const p = fixture({ bugfix: true });
    expect(await runFailureSignals(p)).toMatchObject({
      ok: true,
      authenticated: false,
      observations: [
        { id: 'SIG-001', baseline: 'mismatch_observed', current: 'matches_declared_expectation' },
      ],
    });
    const bundle = report(p);
    const before = receipt(p, bundle.signals[0].baseline);
    const current = receipt(p, bundle.signals[0].current);
    expect(before.execution.cwd).toBe(p.baseline.root);
    expect(current.execution.cwd).toBe(p.root);
    expect(before.execution.args).toEqual(current.execution.args);
    expect(before.execution.exit_code).toBe(0);
    expect(receipt(p, bundle.regression).behaviors).toEqual(['REQ-001-B01']);
    expect(validateFailureSignalReport(p).ok).toBe(true);
  });

  it('records a new invariant without inventing any baseline', async () => {
    const p = fixture();
    expect(await runFailureSignals(p)).toMatchObject({
      ok: true,
      observations: [{ baseline: 'not_claimed' }],
    });
    expect(report(p).signals[0].baseline).toBeUndefined();
  });

  it('does not execute when the selected spec already has an acquired lock', async () => {
    const p = fixture();
    const lock = new SpecLock(p.specDir);
    expect(lock.acquire().acquired).toBe(true);
    try {
      await expect(runFailureSignals(p)).rejects.toThrow(/spec is locked/);
      expect(existsSync(join(p.specDir, 'receipts'))).toBe(false);
    } finally {
      lock.release();
    }
  });

  it('does not publish through a report junction or touch its target', async () => {
    const p = fixture();
    put(p.specDir, 'evidence/sentinel.txt', 'Unchanged\n');
    const link = join(p.specDir, 'failure-signal-report.json');
    symlinkSync(
      join(p.specDir, 'evidence'),
      link,
      process.platform === 'win32' ? 'junction' : 'dir'
    );
    try {
      await expect(runFailureSignals(p)).rejects.toThrow(/regular file/);
      expect(readFileSync(join(p.specDir, 'evidence/sentinel.txt'), 'utf8')).toBe('Unchanged\n');
      expect(existsSync(join(p.specDir, '.loom-run.lock'))).toBe(false);
    } finally {
      rmSync(link);
    }
  });

  it('compares structured JSON by value rather than object member order', async () => {
    const p = fixture();
    p.signal.expected = { published: 1, state: 'ready' };
    p.save();
    put(
      p.specDir,
      p.signal.probe_file,
      'console.log(\'LOOM_OBSERVATION {"protocol":"loom-observation-v1","status":"observed","value":{"state":"ready","published":1}}\');'
    );
    expect((await runFailureSignals(p)).ok).toBe(true);
  });

  it('does not mistake an actual baseline import failure for a reproduced mismatch', async () => {
    const p = fixture({ bugfix: true });
    put(p.baseline.root, 'source.js', "await import('./missing.mjs');\n");
    p.signal.baseline.snapshot_sha256 = captureCodeSnapshot(p.baseline.root).sha256;
    p.save();
    expect((await runFailureSignals(p)).ok).toBe(false);
    expect(receipt(p, report(p).signals[0].baseline).verdict).toBe('fail');
  });

  it('rejects a bugfix whose available baseline already satisfies the expectation', async () => {
    const p = fixture({ bugfix: true });
    put(p.baseline.root, 'source.js', 'export const value = 1;\n');
    p.signal.baseline.snapshot_sha256 = captureCodeSnapshot(p.baseline.root).sha256;
    p.save();
    expect(await runFailureSignals(p)).toMatchObject({
      ok: false,
      execution_errors: [expect.stringContaining('did not reproduce')],
    });
  });

  it('rejects a current observation that still violates the independent expectation', async () => {
    const p = fixture();
    put(p.root, 'source.js', 'export const value = 9;\n');
    const result = await runFailureSignals(p);
    expect(result.ok).toBe(false);
    expect(result.execution_errors.join()).toContain('contradicts');
  });

  it.each([
    [
      'nonzero exit',
      'console.log(\'LOOM_OBSERVATION {"protocol":"loom-observation-v1","status":"observed","value":1}\'); process.exit(2);',
    ],
    ['import failure', "await import('./missing-dependency.mjs');"],
    ['no observation', "console.log('ordinary success is not an observation');"],
    ['malformed observation', "console.log('LOOM_OBSERVATION not-json');"],
    [
      'unavailable observation',
      'console.log(\'LOOM_OBSERVATION {"protocol":"loom-observation-v1","status":"unavailable","reason":"network unavailable"}\');',
    ],
    [
      'duplicate observation',
      'for(let i=0;i<2;i++) console.log(\'LOOM_OBSERVATION {"protocol":"loom-observation-v1","status":"observed","value":1}\');',
    ],
    [
      'invalid protocol',
      'console.log(\'LOOM_OBSERVATION {"protocol":"made-up","status":"observed","value":1}\');',
    ],
  ])('does not count %s as reproduced or passing behavior', async (_label, script) => {
    const p = fixture();
    put(p.specDir, p.signal.probe_file, script);
    const result = await runFailureSignals(p);
    expect(result.ok).toBe(false);
    expect(report(p).verdict).toBe('fail');
    expect(report(p).signals[0].current).toBeDefined();
  });

  it('retains a real timeout as unavailable evidence', async () => {
    const p = fixture();
    p.signal.timeout_ms = 100;
    p.save();
    put(p.specDir, p.signal.probe_file, 'setInterval(() => {}, 1000);');
    expect((await runFailureSignals(p)).ok).toBe(false);
    expect(receipt(p, report(p).signals[0].current).execution.timed_out).toBe(true);
  });

  it('retains output truncation as unavailable evidence', async () => {
    const p = fixture();
    put(p.specDir, p.signal.probe_file, "process.stdout.write('x'.repeat(11 * 1024 * 1024));");
    expect((await runFailureSignals(p)).ok).toBe(false);
    expect(receipt(p, report(p).signals[0].current).execution.output_limited).toBe(true);
  });

  it('requires the actual persistent regression command to pass', async () => {
    const p = fixture();
    put(p.root, 'regression.test.mjs', 'throw new Error("real regression failure");\n');
    p.manifest.regression.files[0].sha256 = digest(
      readFileSync(join(p.root, 'regression.test.mjs'))
    );
    p.save();
    expect((await runFailureSignals(p)).ok).toBe(false);
    expect(receipt(p, report(p).regression).verdict).toBe('fail');
  });

  it('retains a real command-launch failure without a passing bundle', async () => {
    const p = fixture();
    p.manifest.regression.command = 'loom-nonexistent-regression-command';
    p.save();
    expect((await runFailureSignals(p)).ok).toBe(false);
    expect(receipt(p, report(p).regression).execution.error).toBeTruthy();
  });

  it('rejects an execution that changes current production source bytes', async () => {
    const p = fixture();
    put(
      p.specDir,
      p.signal.probe_file,
      [
        "import {writeFileSync} from 'node:fs';",
        "writeFileSync('source.js', 'export const value = 7;\\n');",
        'console.log(\'LOOM_OBSERVATION {"protocol":"loom-observation-v1","status":"observed","value":1}\');',
      ].join('\n')
    );
    expect((await runFailureSignals(p)).ok).toBe(false);
    const execution = receipt(p, report(p).signals[0].current).execution;
    expect(execution.snapshot_before).not.toBe(execution.snapshot_after);
  });

  it('rejects unavailable signing instead of falling back to an older successful run', async () => {
    const p = fixture();
    expect((await runFailureSignals(p)).ok).toBe(true);
    const result = await runFailureSignals({ ...p, signingKeyFile: 'missing-private.pem' });
    expect(result.ok).toBe(false);
    expect(report(p).verdict).toBe('fail');
  });
});

describe('actual evidence freshness, history and trust', executionOptions, () => {
  it('checks real signed receipts against an externally supplied public key', async () => {
    const p = fixture({ bugfix: true });
    expect((await runFailureSignals(p)).authenticated).toBe(false);
    expect(
      validateFailureSignalReport({ ...p, requireTrusted: true, trustedPublicKey: p.publicKey }).ok
    ).toBe(false);
    expect((await runFailureSignals({ ...p, signingKeyFile: p.privateKeyFile })).ok).toBe(true);
    expect(
      validateFailureSignalReport({ ...p, requireTrusted: true, trustedPublicKey: p.publicKey })
    ).toMatchObject({ ok: true, authenticated: true });
  });

  it.each(['code', 'probe', 'oracle', 'log', 'receipt', 'regression hash'])(
    'rejects changed %s after a passing run',
    async (mode) => {
      const p = fixture();
      expect((await runFailureSignals(p)).ok).toBe(true);
      const bundle = report(p);
      if (mode === 'code') put(p.root, 'source.js', 'export const value = 2;\n');
      if (mode === 'probe') put(p.specDir, p.signal.probe_file, "console.log('changed');");
      if (mode === 'oracle') {
        p.signal.expected = 99;
        p.save();
      }
      if (mode === 'log')
        put(p.specDir, receipt(p, bundle.signals[0].current).evidence[0].log_file, 'altered log\n');
      if (mode === 'receipt')
        put(p.specDir, bundle.signals[0].current.receipt_file, { verdict: 'pass' });
      if (mode === 'regression hash') put(p.root, 'regression.test.mjs', 'process.exit(0);\n');
      expect(validateFailureSignalReport(p).ok).toBe(false);
    }
  );

  it('does not permit bundle PASS alone to replace actual receipt evidence', () => {
    const p = fixture();
    put(p.specDir, 'failure-signal-report.json', { schema_version: 1, verdict: 'pass' });
    expect(validateFailureSignalReport(p).ok).toBe(false);
  });

  it('rejects a replacement command even when an unsigned candidate envelope is rehashed', async () => {
    const p = fixture();
    await runFailureSignals(p);
    const bundle = report(p);
    const reference = bundle.signals[0].current;
    const execution = receipt(p, reference);
    execution.execution.command = 'another-command';
    execution.evidence[0].command = JSON.stringify([
      'another-command',
      ...execution.execution.args,
    ]);
    put(p.specDir, reference.receipt_file, execution);
    reference.receipt_sha256 = digest(readFileSync(join(p.specDir, reference.receipt_file)));
    put(p.specDir, 'failure-signal-report.json', bundle);
    expect(validateFailureSignalReport(p).errors.join()).toContain('command/cwd/behavior');
  });

  it('does not ignore malformed records in the active execution history', async () => {
    const p = fixture();
    await runFailureSignals(p);
    put(p.specDir, 'receipts/tests/malformed.json', null);
    expect(validateFailureSignalReport(p).errors.join()).toContain('Malformed execution history');
  });

  it('rejects authentic execution signed by a different issuer than the supplied trust', async () => {
    const p = fixture();
    const other = fixture();
    await runFailureSignals({ ...p, signingKeyFile: p.privateKeyFile });
    expect(
      validateFailureSignalReport({ ...p, requireTrusted: true, trustedPublicKey: other.publicKey })
        .ok
    ).toBe(false);
  });

  it('rejects changed baseline bytes even if current code and the bundle remain intact', async () => {
    const p = fixture({ bugfix: true });
    expect((await runFailureSignals(p)).ok).toBe(true);
    put(p.baseline.root, 'source.js', 'export const value = 8;\n');
    expect(validateFailureSignalReport(p).errors.join()).toContain('baseline snapshot is stale');
  });

  it('does not invent a baseline by adding a row to a passing invariant bundle', async () => {
    const p = fixture();
    await runFailureSignals(p);
    const bundle = report(p);
    bundle.signals[0].baseline = bundle.signals[0].current;
    put(p.specDir, 'failure-signal-report.json', bundle);
    expect(validateFailureSignalReport(p).errors.join()).toContain(
      'must not claim historical baseline'
    );
  });

  it('does not let an older successful command hide a newer matching failure', async () => {
    const p = fixture();
    expect((await runFailureSignals(p)).ok).toBe(true);
    const oldBundle = report(p);
    const nodeOptions = process.env.NODE_OPTIONS;
    process.env.NODE_OPTIONS = '--definitely-invalid-node-option';
    try {
      await runVerification({
        projectRoot: p.root,
        specDir: p.specDir,
        command: process.execPath,
        args: [join(p.specDir, p.signal.probe_file)],
        requirements: ['REQ-001'],
        behaviors: ['REQ-001-B01'],
      });
    } finally {
      if (nodeOptions === undefined) delete process.env.NODE_OPTIONS;
      else process.env.NODE_OPTIONS = nodeOptions;
    }
    put(p.specDir, 'failure-signal-report.json', oldBundle);
    expect(validateFailureSignalReport(p)).toMatchObject({
      ok: false,
      errors: [expect.stringContaining('newer')],
    });
  });

  it('rejects timestamp ties instead of choosing one of the available receipts', async () => {
    const p = fixture();
    expect((await runFailureSignals(p)).ok).toBe(true);
    const selected = report(p).signals[0].current;
    put(p.specDir, 'receipts/tests/tied.json', receipt(p, selected));
    expect(validateFailureSignalReport(p).errors.join()).toContain('ambiguous');
  });

  it('requires every explicitly requested behavior to have an observation', async () => {
    const p = fixture();
    await runFailureSignals(p);
    expect(validateFailureSignalReport({ ...p, requiredBehaviors: ['REQ-002-B01'] }).ok).toBe(
      false
    );
  });

  it('leaves no report temporary file or acquired lock after command failures', async () => {
    const p = fixture();
    p.manifest.regression.command = 'loom-absent-command';
    p.save();
    await runFailureSignals(p);
    expect(readdirSync(p.specDir).filter((name) => name.startsWith('.failure-signal-'))).toEqual(
      []
    );
    expect(existsSync(join(p.specDir, '.loom-run.lock'))).toBe(false);
  });
});
