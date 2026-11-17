import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PipelineEngine } from '../../src/core/pipeline-engine.js';
import { runVerification } from '../../src/core/verification-runner.js';
import { verificationProject } from '../helpers/verification-project.js';

const cliPath = fileURLToPath(new URL('../../bin/loom.js', import.meta.url));
const roots = [];
function project() {
  const p = verificationProject();
  roots.push(p.root);
  return p;
}
function cli(p, ...args) {
  return spawnSync(process.execPath, [cliPath, 'verify', ...args], {
    cwd: p.root, encoding: 'utf8', timeout: 30000
  });
}
function keys() {
  const dir = mkdtempSync(join(tmpdir(), 'loom-cli-keys-'));
  roots.push(dir);
  const pair = generateKeyPairSync('ed25519', {
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' }
  });
  const signingKeyFile = join(dir, 'private.pem');
  const publicKeyFile = join(dir, 'public.pem');
  writeFileSync(signingKeyFile, pair.privateKey);
  writeFileSync(publicKeyFile, pair.publicKey);
  return { ...pair, signingKeyFile, publicKeyFile };
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe('loom verify CLI', () => {
  it('runs a real executable and checks the resulting receipt without initialization', () => {
    const p = project();
    const execution = cli(p, 'run', '--spec-dir', 'specs/feature',
      '--requirement', 'REQ-001', '--behavior', 'REQ-001-B01',
      '--', process.execPath, '-e', 'console.log("cli verified")');
    expect(execution.stderr).toBe('');
    expect(execution.status).toBe(0);
    const result = JSON.parse(execution.stdout);
    const checked = cli(p, 'check', '--receipt', relative(p.root, result.receipt_path));
    expect(checked.status).toBe(0);
    expect(JSON.parse(checked.stdout)).toMatchObject({ ok: true, authenticated: false, version_bound: true });
    expect(JSON.parse(readFileSync(result.receipt_path, 'utf8')).requirements).toEqual(['REQ-001']);
    expect(existsSync(join(p.root, '.loom'))).toBe(false);
  });

  it('forwards command flags and metacharacters without consuming them as CLI options', () => {
    const p = project();
    const result = cli(p, 'run', '--spec-dir', 'specs/feature', '--',
      process.execPath, '-e', 'console.log(JSON.stringify(process.argv.slice(1)))', '--', '--spec-dir', 'a&b');
    expect(result.status).toBe(0);
    const output = JSON.parse(result.stdout);
    expect(readFileSync(output.log_path, 'utf8')).toContain('["--spec-dir","a&b"]');
  });

  it('returns exit 1 for command failures and refuses to check them as passing', () => {
    const p = project();
    const result = cli(p, 'run', '--spec-dir', 'specs/feature', '--', process.execPath, '-e', 'process.exit(9)');
    expect(result.status).toBe(1);
    const execution = JSON.parse(result.stdout);
    expect(execution.exit_code).toBe(9);
    expect(cli(p, 'check', '--receipt', execution.receipt_path).status).toBe(1);
  });

  it('uses an explicit cwd for execution and key paths', () => {
    const p = project();
    const key = keys();
    const run = spawnSync(process.execPath, [cliPath, 'verify', 'run',
      '--cwd', p.root, '--spec-dir', 'specs/feature', '--signing-key', relative(p.root, key.signingKeyFile),
      '--', process.execPath, '-e', 'console.log(process.cwd())'], {
      cwd: dirname(p.root), encoding: 'utf8', timeout: 30000
    });
    expect(run.status).toBe(0);
    const result = JSON.parse(run.stdout);
    const checked = cli(p, 'check', '--cwd', p.root, '--receipt', result.receipt_path,
      '--public-key', relative(p.root, key.publicKeyFile), '--require-trusted');
    expect(checked.status).toBe(0);
    expect(JSON.parse(checked.stdout).authenticated).toBe(true);
  });

  it('fails closed when trusted verification has no public key', () => {
    const p = project();
    const run = cli(p, 'run', '--spec-dir', 'specs/feature', '--', process.execPath, '-e', 'console.log("ok")');
    const result = JSON.parse(run.stdout);
    expect(cli(p, 'check', '--receipt', result.receipt_path, '--require-trusted').status).toBe(1);
  });

  it('returns structured diagnostics for invalid options', () => {
    const p = project();
    const result = cli(p, 'run', '--spec-dir', 'specs/feature', '--timeout', 'invalid',
      '--', process.execPath, '-e', 'console.log("not run")');
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stderr).errors.join(' ')).toContain('timeoutMs');
  });
});

function engineProject({ gate = true } = {}) {
  const p = project();
  // This is an isolated consumer fixture, not this repository's .loom config.
  mkdirSync(join(p.root, '.loom'));
  writeFileSync(join(p.root, '.loom', 'workflow.yaml'), `defaults:
  pipeline_type: chore
pipelines:
  chore:
    steps:
      - id: verification
        outputs: [verify-report.md]
        runner_required: true
        ${gate ? 'gate_verdict: verify-report.md' : ''}
`);
  const engine = new PipelineEngine(p.root, p.specDir);
  engine.initialize('chore');
  return { ...p, engine };
}
async function execute(p, key) {
  return runVerification({ projectRoot: p.root, specDir: p.specDir,
    command: process.execPath, args: ['-e', 'console.log("pipeline verified")'],
    signingKeyFile: key?.signingKeyFile });
}
function advanceWithKey(engine, publicKey) {
  const previous = process.env.LOOM_RECEIPT_PUBLIC_KEY;
  if (publicKey) process.env.LOOM_RECEIPT_PUBLIC_KEY = publicKey;
  else delete process.env.LOOM_RECEIPT_PUBLIC_KEY;
  try { return engine.advance(); }
  finally {
    if (previous === undefined) delete process.env.LOOM_RECEIPT_PUBLIC_KEY;
    else process.env.LOOM_RECEIPT_PUBLIC_KEY = previous;
  }
}

describe('strict pipeline runner gate', () => {
  it('accepts a fresh signed execution with an externally configured trusted key', async () => {
    const p = engineProject();
    const key = keys();
    await execute(p, key);
    expect(p.engine.getStageContext().current_step.runner_required).toBe(true);
    expect(advanceWithKey(p.engine, key.publicKey)).toMatchObject({ ok: true, complete: true });
  });

  it('rejects a bare PASS even when evidence_required was not separately configured', () => {
    const p = engineProject();
    writeFileSync(join(p.specDir, 'verify-report.md'), 'verdict: PASS\n');
    expect(advanceWithKey(p.engine, keys().publicKey).ok).toBe(false);
  });

  it('rejects local unsigned execution in strict mode', async () => {
    const p = engineProject();
    await execute(p);
    expect(advanceWithKey(p.engine, keys().publicKey).ok).toBe(false);
  });

  it('rejects signed evidence when trust configuration is missing', async () => {
    const p = engineProject();
    await execute(p, keys());
    expect(advanceWithKey(p.engine).ok).toBe(false);
  });

  it('rejects stale signed evidence after an untracked source change', async () => {
    const p = engineProject();
    const key = keys();
    await execute(p, key);
    writeFileSync(join(p.root, 'untracked.js'), 'new source\n');
    expect(advanceWithKey(p.engine, key.publicKey).ok).toBe(false);
  });

  it('rejects a runner stage without a report gate before initialization', () => {
    expect(() => engineProject({ gate: false })).toThrow('runner_required needs gate_verdict');
  });
});
