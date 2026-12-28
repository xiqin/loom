import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Ajv } from 'ajv';
import { diagnoseAppHarness, validateHarnessConfig } from '../../src/core/harness-diagnostics.js';
import { runLiveVerification } from '../../src/core/live-verification-runner.js';
import { validateReceiptFile } from '../../src/core/receipts.js';

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const tempDirs = [];

function makeTempDir(prefix = 'loom-live-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function getFreePort() {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolvePort(port));
    });
    server.on('error', reject);
  });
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

describe('App Harness diagnostics (loom doctor --harness)', () => {
  it('validates harness.schema.json and scores not_ready, partial, and ready repositories accurately', () => {
    const schema = JSON.parse(readFileSync(join(REPO_ROOT, 'config/harness.schema.json'), 'utf8'));
    const ajv = new Ajv({ allErrors: true, strict: true });
    ajv.addKeyword('version');
    const validateSchema = ajv.compile(schema);

    const bare = makeTempDir('loom-harness-bare-');
    const bareDiag = diagnoseAppHarness(bare);
    expect(bareDiag.schema).toBe('loom.harness-diagnostics.v1');
    expect(bareDiag.readiness).toBe('not_ready');
    expect(bareDiag.recommendations.length).toBeGreaterThan(0);

    const readyDir = makeTempDir('loom-harness-ready-');
    mkdirSync(join(readyDir, '.loom'), { recursive: true });
    mkdirSync(join(readyDir, 'tests', 'fixtures'), { recursive: true });
    const harnessCfg = {
      schema_version: 1,
      start: { command: process.execPath, args: ['server.js'], ready_timeout_ms: 5000 },
      healthcheck: { url: 'http://127.0.0.1:4100/health', timeout_ms: 5000 },
      seed: { files: ['tests/fixtures'] },
      fault_injection: { enabled: true, env_flags: ['SIMULATE_STORAGE_FAIL'] },
      probes: [
        { id: 'home', kind: 'happy-path', url: 'http://127.0.0.1:4100/ok' },
        {
          id: 'bad-req',
          kind: 'failure',
          url: 'http://127.0.0.1:4100/fail',
          expected_status: [400],
        },
      ],
    };
    expect(validateSchema(harnessCfg)).toBe(true);
    expect(validateHarnessConfig(harnessCfg).ok).toBe(true);
    writeFileSync(join(readyDir, '.loom', 'harness.json'), JSON.stringify(harnessCfg, null, 2));

    const readyDiag = diagnoseAppHarness(readyDir);
    expect(readyDiag.readiness).toBe('ready');
    expect(readyDiag.score).toBe('6/6');
    expect(readyDiag.recommendations).toEqual([]);

    // CLI integration: loom doctor --harness --json
    const cli = spawnSync(
      process.execPath,
      [join(REPO_ROOT, 'bin/loom.js'), 'doctor', '--cwd', readyDir, '--harness', '--json'],
      { encoding: 'utf8', windowsHide: true }
    );
    expect(cli.status, cli.stderr).toBe(0);
    const parsed = JSON.parse(cli.stdout);
    expect(parsed.harness.readiness).toBe('ready');
  });
});

describe('Local live verification runner (loom verify live)', () => {
  it('starts a real HTTP app, runs happy + failure + artifact probes, tears down cleanly, and emits a signed verifiable receipt', async () => {
    const port = await getFreePort();
    const root = makeTempDir('loom-live-ok-');
    const keyDir = makeTempDir('loom-live-keys-');
    const specDir = join(root, 'specs', '2026-12-26+live-demo');
    mkdirSync(specDir, { recursive: true });
    mkdirSync(join(root, '.loom'), { recursive: true });

    writeFileSync(
      join(root, 'demo-server.mjs'),
      `import { createServer } from 'node:http';
const server = createServer((req, res) => {
  if (req.url === '/health') { res.writeHead(200); res.end('ok'); return; }
  if (req.url === '/api/items') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ items: ['alpha'] })); return; }
  if (req.url === '/api/invalid') { res.writeHead(400); res.end('bad input'); return; }
  res.writeHead(404); res.end('not found');
});
server.listen(${port}, '127.0.0.1');
`
    );
    writeFileSync(
      join(root, 'capture-probe.mjs'),
      `import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
const res = await fetch(process.env.LOOM_LIVE_URL.replace('/health', '/api/items'));
if (res.status !== 200) process.exit(2);
const body = await res.text();
writeFileSync(join(process.env.LOOM_LIVE_ARTIFACT_DIR, 'api-snapshot.json'), body, 'utf8');
console.log('captured artifact ok');
`
    );
    writeFileSync(
      join(root, '.loom', 'harness.json'),
      JSON.stringify(
        {
          schema_version: 1,
          start: { command: process.execPath, args: ['demo-server.mjs'], ready_timeout_ms: 8000 },
          healthcheck: {
            url: `http://127.0.0.1:${port}/health`,
            timeout_ms: 8000,
            interval_ms: 100,
          },
          probes: [
            {
              id: 'items-ok',
              kind: 'happy-path',
              url: `http://127.0.0.1:${port}/api/items`,
              expect_body_includes: 'alpha',
            },
            {
              id: 'invalid-400',
              kind: 'failure',
              url: `http://127.0.0.1:${port}/api/invalid`,
              expected_status: [400],
              expect_body_includes: 'bad input',
            },
            {
              id: 'artifact-capture',
              kind: 'ui',
              command: process.execPath,
              args: ['capture-probe.mjs'],
            },
          ],
          assumptions: ['Local loopback HTTP server uses ephemeral port'],
          unverified: ['TLS termination and real browser layout rendering'],
        },
        null,
        2
      )
    );
    mkdirSync(join(specDir, 'task-states'));
    writeFileSync(
      join(specDir, 'task-states/T1.state.json'),
      JSON.stringify({
        task_id: 'T1',
        status: 'done',
        dispatch_history: [
          {
            role: 'reviewer',
            outcome: 'host_fallback',
            target_model: 'critic',
            actual_model: 'parent',
            reason: 'spawn_failed',
          },
        ],
      })
    );
    initGitRepo(root);

    const { privateKey, publicKey } = generateKeyPairSync('ed25519', {
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    });
    const privPath = join(keyDir, 'private.pem');
    const pubPath = join(keyDir, 'public.pem');
    writeFileSync(privPath, privateKey);
    writeFileSync(pubPath, publicKey);

    const result = await runLiveVerification({
      projectRoot: root,
      specDir,
      signingKeyFile: privPath,
      requirements: ['REQ-001'],
      behaviors: ['REQ-001-B01'],
    });

    expect(result.ok).toBe(true);
    expect(result.verdict).toBe('pass');
    expect(result.healthcheck.ok).toBe(true);
    expect(result.teardown.stopped).toBe(true);
    expect(result.snapshot_stable).toBe(true);
    expect(result.probes.every((p) => p.ok)).toBe(true);
    expect(result.artifacts).toHaveLength(1);
    expect(result.artifacts[0].path).toMatch(/artifacts\/api-snapshot\.json$/);
    expect(existsSync(result.live_report_path)).toBe(true);

    // Three-part Chinese human-friendly report sections + collapsed machine receipt exist
    const reportMd = readFileSync(result.report_path, 'utf8');
    expect(reportMd).toContain(
      'T1 | reviewer | critic | 未知 | parent | 未知 | 宿主兜底 | spawn_failed'
    );
    expect(reportMd).toContain('# 自动验真报告（运行态实测）');
    expect(reportMd).toContain('> **结论：通过**');
    expect(reportMd).toContain('## 1. 本次测试的默认前提');
    expect(reportMd).toContain('## 2. 实测项目与结果');
    expect(reportMd).toContain('## 3. 覆盖范围与未测盲区');
    expect(reportMd).toContain('<details>');
    expect(reportMd).toContain('TLS termination');

    // Signed receipt validates against current Git snapshot and trusted public key!
    const verified = validateReceiptFile(result.receipt_path, [], {
      specDir,
      projectRoot: root,
      requireVersionBinding: true,
      requireRunner: true,
      requireSignature: true,
      trustedPublicKey: publicKey,
    });
    expect(verified.ok, verified.errors.join('; ')).toBe(true);
    expect(verified.authenticated).toBe(true);
    expect(verified.versionBound).toBe(true);

    // Confirm managed server was actually torn down (fetch fails)
    await expect(fetch(`http://127.0.0.1:${port}/health`)).rejects.toThrow();
  });

  it('fails closed when a probe fails or mutates tracked source during live verification', async () => {
    const root = makeTempDir('loom-live-fail-');
    const specDir = join(root, 'specs', '2026-12-26+live-fail');
    mkdirSync(specDir, { recursive: true });
    writeFileSync(join(root, 'tracked.txt'), 'clean\n');
    writeFileSync(
      join(root, 'mutating-probe.mjs'),
      `import { writeFileSync } from 'node:fs'; writeFileSync('tracked.txt', 'mutated\\n');`
    );
    initGitRepo(root);

    const res = await runLiveVerification({
      projectRoot: root,
      specDir,
      probeCommand: process.execPath,
      probeArgs: ['mutating-probe.mjs'],
    });
    expect(res.ok).toBe(false);
    expect(res.snapshot_stable).toBe(false);
    expect(res.verdict).toBe('fail');
  });
});
