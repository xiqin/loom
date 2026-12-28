/**
 * live-verification-runner.js — 本地运行态端到端自检执行器（loom verify live）
 *
 * 完整生命周期：
 *   1. 校验 Git 快照与安全路径
 *   2. 按需启动受管应用进程（shell: false）并轮询健康检查（HTTP 或命令）
 *   3. 依次运行正常/异常/降级/资源探针（支持 HTTP 与 CLI/浏览器脚本），捕获输出与产物目录
 *   4. finally 中确定性销毁进程树，确保无孤儿进程残留
 *   5. 校验运行前后源码快照一致，生成带 SHA-256 与可选 Ed25519 签名的 v2 收据及三段式验证报告
 */

import spawn from 'cross-spawn';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { captureCodeSnapshot, resolveVerificationDirectory } from './code-snapshot.js';
import { readDispatchTasks, renderDispatchReport } from './dispatch-report.js';
import { buildReceipt, loadReceiptSigningKey, signReceipt, writeReceipt } from './receipts.js';
import { loadHarnessConfig, validateHarnessConfig } from './harness-diagnostics.js';

const MAX_OUTPUT_BYTES = 10 * 1024 * 1024;
const sha256 = (value) => createHash('sha256').update(value).digest('hex');

function inside(root, path) {
  const rel = relative(root, path);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function stopProcessTree(child) {
  if (!child?.pid) return;
  try {
    if (process.platform === 'win32') {
      execFileSync('taskkill', ['/pid', String(child.pid), '/t', '/f'], {
        windowsHide: true,
        stdio: 'ignore',
      });
    } else {
      process.kill(-child.pid, 'SIGKILL');
    }
  } catch {
    try {
      child.kill('SIGKILL');
    } catch {
      /* Already exited. */
    }
  }
}

function sleep(ms) {
  return new Promise((resolveTimer) => setTimeout(resolveTimer, ms));
}

function runSubprocess({ command, args = [], cwd, env, timeoutMs, logPath }) {
  return new Promise((resolveResult) => {
    let timedOut = false;
    let outputLimited = false;
    let bytes = 0;
    let error = null;
    const fd = openSync(logPath, 'wx', 0o600);
    const child = spawn(command, args, {
      cwd,
      env: { ...process.env, ...(env || {}) },
      shell: false,
      detached: process.platform !== 'win32',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const timer = setTimeout(() => {
      timedOut = true;
      stopProcessTree(child);
      child.stdout?.destroy();
      child.stderr?.destroy();
    }, timeoutMs);
    const capture = (chunk) => {
      if (outputLimited || error) return;
      const available = MAX_OUTPUT_BYTES - bytes;
      try {
        appendFileSync(fd, chunk.subarray(0, available));
      } catch (failure) {
        error = failure.message;
        stopProcessTree(child);
        return;
      }
      bytes += Math.min(available, chunk.length);
      if (chunk.length > available) {
        outputLimited = true;
        stopProcessTree(child);
      }
    };
    child.stdout?.on('data', capture);
    child.stderr?.on('data', capture);
    child.on('error', (failure) => {
      error = failure.message;
    });
    child.on('close', (exitCode, signal) => {
      clearTimeout(timer);
      try {
        closeSync(fd);
      } catch {
        /* Ignore close error. */
      }
      resolveResult({ exitCode, signal, timedOut, outputLimited, error });
    });
  });
}

function startManagedService({ start, root, logPath }) {
  const cwd = start.cwd ? resolve(root, start.cwd) : root;
  if (!inside(root, realpathSync(cwd))) {
    throw new Error('start.cwd escapes project root');
  }
  const fd = openSync(logPath, 'wx', 0o600);
  let bytes = 0;
  let closed = false;
  let exited = false;
  let exitInfo = null;
  const child = spawn(start.command, start.args || [], {
    cwd,
    env: { ...process.env, ...(start.env || {}) },
    shell: false,
    detached: process.platform !== 'win32',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const writeChunk = (chunk) => {
    if (closed || bytes >= MAX_OUTPUT_BYTES) return;
    const slice = chunk.subarray(0, MAX_OUTPUT_BYTES - bytes);
    bytes += slice.length;
    try {
      appendFileSync(fd, slice);
    } catch {
      /* Best-effort service log capture. */
    }
  };
  child.stdout?.on('data', writeChunk);
  child.stderr?.on('data', writeChunk);
  const exitPromise = new Promise((resolveExit) => {
    child.on('error', (err) => {
      exited = true;
      exitInfo = { exitCode: null, signal: null, error: err.message };
      resolveExit(exitInfo);
    });
    child.on('close', (exitCode, signal) => {
      exited = true;
      exitInfo = { exitCode, signal, error: exitInfo?.error || null };
      resolveExit(exitInfo);
    });
  });
  return {
    child,
    isExited: () => exited,
    getExitInfo: () => exitInfo,
    async stop(teardownTimeoutMs = 5000) {
      if (!exited) {
        stopProcessTree(child);
        await Promise.race([exitPromise, sleep(teardownTimeoutMs)]);
      }
      if (!closed) {
        closed = true;
        try {
          closeSync(fd);
        } catch {
          /* Already closed. */
        }
      }
      return { stopped: exited, exit_info: exitInfo };
    },
  };
}

async function waitForHealthcheck(healthcheck, service, root, runDir) {
  if (!healthcheck) return { ok: true, mode: 'none', attempts: 0, elapsed_ms: 0 };
  const timeoutMs = healthcheck.timeout_ms ?? 15000;
  const intervalMs = healthcheck.interval_ms ?? 250;
  const deadline = Date.now() + timeoutMs;
  const startedAt = Date.now();
  let attempts = 0;
  let lastError = null;

  while (Date.now() <= deadline) {
    if (service?.isExited()) {
      return {
        ok: false,
        mode: healthcheck.url ? 'http' : 'command',
        attempts,
        elapsed_ms: Date.now() - startedAt,
        error: `Service exited before healthcheck passed: ${JSON.stringify(service.getExitInfo())}`,
      };
    }
    attempts += 1;
    if (healthcheck.url) {
      try {
        const remaining = Math.max(100, deadline - Date.now());
        const res = await fetch(healthcheck.url, {
          method: 'GET',
          signal: AbortSignal.timeout(Math.min(remaining, 3000)),
        });
        const okStatus = healthcheck.expected_status
          ? healthcheck.expected_status.includes(res.status)
          : res.status >= 200 && res.status < 300;
        if (okStatus) {
          return {
            ok: true,
            mode: 'http',
            status: res.status,
            attempts,
            elapsed_ms: Date.now() - startedAt,
          };
        }
        lastError = `HTTP ${res.status}`;
      } catch (err) {
        lastError = err.message;
      }
    } else if (healthcheck.command) {
      const probeLog = join(runDir, `health-${attempts}.log`);
      const res = await runSubprocess({
        command: healthcheck.command,
        args: healthcheck.args || [],
        cwd: root,
        timeoutMs: Math.min(5000, Math.max(100, deadline - Date.now())),
        logPath: probeLog,
      });
      if (res.exitCode === 0 && !res.error && !res.timedOut) {
        return { ok: true, mode: 'command', attempts, elapsed_ms: Date.now() - startedAt };
      }
      lastError = res.error || `exit ${res.exitCode}`;
    }
    await sleep(intervalMs);
  }
  return {
    ok: false,
    mode: healthcheck.url ? 'http' : 'command',
    attempts,
    elapsed_ms: Date.now() - startedAt,
    error: `Healthcheck timed out after ${timeoutMs}ms (last: ${lastError || 'unknown'})`,
  };
}

async function executeProbe(probe, { root, liveUrl, artifactDir, runDir, defaultTimeoutMs }) {
  const startedAt = Date.now();
  const timeoutMs = probe.timeout_ms ?? defaultTimeoutMs;
  const logPath = join(runDir, `probe-${probe.id}.log`);

  if (probe.url) {
    try {
      const method = probe.method || 'GET';
      const res = await fetch(probe.url, {
        method,
        signal: AbortSignal.timeout(timeoutMs),
      });
      const body = await res.text();
      const statusOk = probe.expected_status
        ? probe.expected_status.includes(res.status)
        : res.status >= 200 && res.status < 300;
      const bodyOk = probe.expect_body_includes ? body.includes(probe.expect_body_includes) : true;
      const ok = statusOk && bodyOk;
      writeFileSync(
        logPath,
        `HTTP ${method} ${probe.url}\nstatus: ${res.status}\nbody_length: ${body.length}\n---\n${body.slice(0, 65536)}\n`,
        'utf8'
      );
      return {
        id: probe.id,
        kind: probe.kind,
        mode: 'http',
        ok,
        status: res.status,
        duration_ms: Date.now() - startedAt,
        log_file: logPath,
        error: ok
          ? null
          : !statusOk
            ? `Unexpected HTTP status ${res.status}`
            : `Body missing expected substring "${probe.expect_body_includes}"`,
      };
    } catch (err) {
      writeFileSync(logPath, `HTTP probe error: ${err.message}\n`, 'utf8');
      return {
        id: probe.id,
        kind: probe.kind,
        mode: 'http',
        ok: false,
        status: null,
        duration_ms: Date.now() - startedAt,
        log_file: logPath,
        error: err.message,
      };
    }
  }

  const res = await runSubprocess({
    command: probe.command,
    args: probe.args || [],
    cwd: root,
    env: {
      ...(liveUrl ? { LOOM_LIVE_URL: liveUrl } : {}),
      LOOM_LIVE_ARTIFACT_DIR: artifactDir,
      LOOM_LIVE_PROBE_ID: probe.id,
      ...(probe.env || {}),
    },
    timeoutMs,
    logPath,
  });
  const ok = res.exitCode === 0 && !res.signal && !res.error && !res.timedOut && !res.outputLimited;
  return {
    id: probe.id,
    kind: probe.kind,
    mode: 'command',
    ok,
    exit_code: res.exitCode,
    timed_out: res.timedOut,
    duration_ms: Date.now() - startedAt,
    log_file: logPath,
    error: ok
      ? null
      : res.error ||
        (res.timedOut ? `Timed out after ${timeoutMs}ms` : `Exited with code ${res.exitCode}`),
  };
}

function collectArtifacts(artifactDir, specDir) {
  if (!existsSync(artifactDir)) return [];
  const items = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const abs = join(dir, entry.name);
      if (entry.isDirectory()) walk(abs);
      else if (entry.isFile()) {
        const bytes = readFileSync(abs);
        items.push({
          path: relative(specDir, abs).split(sep).join('/'),
          bytes: statSync(abs).size,
          sha256: sha256(bytes),
        });
      }
    }
  };
  walk(artifactDir);
  return items.sort((a, b) => a.path.localeCompare(b.path));
}

function loadBaseHarnessConfig(root, options) {
  const shouldLoadFile =
    Boolean(options.configFile) ||
    (!options.startCommand &&
      !options.probes?.length &&
      !options.probeUrl &&
      !options.probeCommand);
  if (!shouldLoadFile) return { schema_version: 1, probes: [] };
  const loaded = loadHarnessConfig(root, options.configFile || null);
  if (options.configFile && !loaded.exists)
    throw new Error(`Harness config not found: ${options.configFile}`);
  if (loaded.exists && !loaded.ok)
    throw new Error(`Invalid harness config: ${loaded.errors.join('; ')}`);
  return loaded.config ? structuredClone(loaded.config) : { schema_version: 1, probes: [] };
}

function applyCliOverrides(config, options) {
  const readyTimeout = options.healthTimeoutMs || 15000;
  if (options.startCommand) {
    config.start = {
      command: options.startCommand,
      args: options.startArgs || [],
      ready_timeout_ms: readyTimeout,
      teardown_timeout_ms: 5000,
    };
  }
  if (options.healthUrl) {
    config.healthcheck = { url: options.healthUrl, timeout_ms: readyTimeout, interval_ms: 200 };
  } else if (options.healthCommand) {
    config.healthcheck = {
      command: options.healthCommand,
      args: options.healthArgs || [],
      timeout_ms: readyTimeout,
      interval_ms: 200,
    };
  }
  config.probes = [...(config.probes || []), ...(options.probes || [])];
  if (options.probeUrl)
    config.probes.push({ id: 'cli-http-probe', kind: 'happy-path', url: options.probeUrl });
  if (options.probeCommand) {
    config.probes.push({
      id: 'cli-cmd-probe',
      kind: 'happy-path',
      command: options.probeCommand,
      args: options.probeArgs || [],
    });
  }
  return config;
}

function buildEffectiveConfig(root, options) {
  const config = applyCliOverrides(loadBaseHarnessConfig(root, options), options);
  const checked = validateHarnessConfig(config);
  if (!checked.ok)
    throw new Error(`Invalid live verification configuration: ${checked.errors.join('; ')}`);
  if (!config.probes.length && !config.healthcheck) {
    throw new Error('Live verification requires at least one probe or healthcheck');
  }
  return config;
}

function prepareLiveWorkspace(root, specDir, stage, runId) {
  let spec = resolveVerificationDirectory(root, specDir);
  const snapshotBefore = captureCodeSnapshot(root, { specDir: spec });
  const runRelative = `evidence/live-${runId}`;
  const runDir = join(spec, runRelative);
  const artifactDir = join(runDir, 'artifacts');
  mkdirSync(artifactDir, { recursive: true });
  mkdirSync(join(spec, 'receipts', 'tests'), { recursive: true });
  spec = resolveVerificationDirectory(root, realpathSync(spec));
  if (!inside(spec, realpathSync(runDir))) {
    throw new Error('Live verification output directory escapes spec directory');
  }
  const reportPath = join(spec, stage === 'executing' ? 'test-report.md' : 'verify-report.md');
  try {
    if (realpathSync(reportPath) !== reportPath)
      throw new Error('Verification report must not be a symlink');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  return { spec, snapshotBefore, runRelative, runDir, artifactDir, reportPath };
}

async function runLiveSession({ config, root, runDir, artifactDir, timeoutMs }) {
  const serviceLogPath = join(runDir, 'service.log');
  let service = null;
  let healthResult = { ok: true, mode: 'none', attempts: 0, elapsed_ms: 0 };
  const probeResults = [];
  let teardown = { stopped: true, exit_info: null };
  let runtimeError = null;

  try {
    if (config.start)
      service = startManagedService({ start: config.start, root, logPath: serviceLogPath });
    healthResult = await waitForHealthcheck(config.healthcheck, service, root, runDir);
    if (healthResult.ok) {
      const liveUrl = config.healthcheck?.url || null;
      for (const probe of config.probes || []) {
        probeResults.push(
          await executeProbe(probe, {
            root,
            liveUrl,
            artifactDir,
            runDir,
            defaultTimeoutMs: Math.min(timeoutMs, 60000),
          })
        );
      }
    }
  } catch (err) {
    runtimeError = err.message;
  } finally {
    if (service) teardown = await service.stop(config.start?.teardown_timeout_ms ?? 5000);
  }
  return { healthResult, probeResults, teardown, runtimeError };
}

function writeLiveEvidenceAndReport(ctx) {
  const {
    spec,
    root,
    runId,
    runRelative,
    runDir,
    reportPath,
    stage,
    config,
    startedAt,
    snapshotBefore,
    snapshotAfter,
    snapshotStable,
    session,
    artifacts,
    allAssumptions,
    allUnverified,
    passed,
    signingKey,
    requirements,
    behaviors,
    resolvedFindings,
    snapshotError,
  } = ctx;
  const summaryLogRelative = `${runRelative}/live-summary.log`;
  const summaryLogPath = join(spec, summaryLogRelative);
  const summaryLines = [
    `Loom live verification ${runId}`,
    `started_at: ${startedAt}`,
    `service_started: ${Boolean(config.start)}`,
    `healthcheck: ${JSON.stringify(session.healthResult)}`,
    `teardown: ${JSON.stringify(session.teardown)}`,
    `snapshot_stable: ${snapshotStable}`,
    ...session.probeResults.map(
      (p) =>
        `probe ${p.id} [${p.kind}] ok=${p.ok} duration_ms=${p.duration_ms} error=${p.error || 'none'}`
    ),
    `artifacts: ${artifacts.length}`,
  ];
  writeFileSync(summaryLogPath, `${summaryLines.join('\n')}\n`, 'utf8');
  const logHash = sha256(readFileSync(summaryLogPath));

  const liveJsonPath = join(runDir, 'live-verify-report.json');
  const probesRel = session.probeResults.map((p) => ({
    ...p,
    log_file: relative(spec, p.log_file).split(sep).join('/'),
  }));
  const livePayload = {
    schema: 'loom.live-verification.v1',
    run_id: runId,
    verdict: passed ? 'PASS' : 'FAIL',
    started_at: startedAt,
    finished_at: new Date().toISOString(),
    snapshot_before: snapshotBefore.sha256,
    snapshot_after: snapshotAfter?.sha256 || null,
    snapshot_stable: snapshotStable,
    service: config.start
      ? {
          command: config.start.command,
          args: config.start.args || [],
          log_file: `${runRelative}/service.log`,
          teardown: session.teardown,
        }
      : null,
    healthcheck: session.healthResult,
    probes: probesRel,
    artifacts,
    assumptions: allAssumptions,
    unverified: allUnverified,
    error: session.runtimeError || snapshotError || null,
  };
  writeFileSync(liveJsonPath, `${JSON.stringify(livePayload, null, 2)}\n`, 'utf8');

  const commandLabel = config.start
    ? config.start.command
    : config.probes[0]?.command || 'loom-verify-live';
  const commandArgs = config.start ? config.start.args || [] : config.probes[0]?.args || [];
  const serializedCommand = JSON.stringify([commandLabel, ...commandArgs]);
  const execution = {
    runner: 'loom-live-verification-runner-v1',
    run_id: runId,
    command: commandLabel,
    args: commandArgs,
    cwd: root,
    started_at: startedAt,
    finished_at: livePayload.finished_at,
    exit_code: passed ? 0 : 1,
    signal: null,
    timed_out: session.probeResults.some((p) => p.timed_out),
    output_limited: false,
    error:
      session.runtimeError ||
      snapshotError ||
      (!session.healthResult.ok ? session.healthResult.error : null),
    snapshot_before: snapshotBefore.sha256,
    snapshot_after: snapshotAfter?.sha256 || null,
  };

  const built = buildReceipt({
    kind: 'test',
    stage,
    verdict: passed ? 'pass' : 'fail',
    specDir: spec,
    requirements,
    behaviors,
    resolvedFindings,
    execution,
    snapshot: snapshotBefore,
    gitBinding: false,
    evidence: [
      {
        command: serializedCommand,
        exit_code: passed ? 0 : 1,
        log_file: summaryLogRelative,
        log_sha256: logHash,
      },
    ],
  });
  if (!built.ok) throw new Error(`Cannot record live verification: ${built.errors.join('; ')}`);
  const receipt = signingKey ? signReceipt(built.receipt, signingKey) : built.receipt;
  const written = writeReceipt({ specDir: spec, subdir: 'tests', receipt });
  const receiptRelative = relative(spec, written.path).split(sep).join('/');

  const pendingReport = join(runDir, `${runId}.report.tmp`);
  writeFileSync(
    pendingReport,
    renderLiveMarkdownReport({
      passed,
      serializedCommand,
      summaryLogRelative,
      logHash,
      receiptRelative,
      snapshotBefore,
      allAssumptions,
      runRelative,
      session,
      snapshotStable,
      probesRel,
      artifacts,
      requirements,
      behaviors,
      allUnverified,
      signingKey,
    }) + renderDispatchReport(readDispatchTasks(spec)),
    { encoding: 'utf8', flag: 'wx', mode: 0o600 }
  );
  renameSync(pendingReport, reportPath);
  return { receipt, written, liveJsonPath, summaryLogPath, probesRel };
}

const PROBE_KIND_LABELS = Object.freeze({
  'happy-path': '正常主路径',
  failure: '故障恢复路径',
  degradation: '降级保护路径',
  resource: '资源释放观察',
  ui: '界面交互实测',
});

function renderLiveMarkdownReport(data) {
  const {
    passed,
    serializedCommand,
    summaryLogRelative,
    logHash,
    receiptRelative,
    snapshotBefore,
    allAssumptions,
    runRelative,
    session,
    snapshotStable,
    probesRel,
    artifacts,
    requirements,
    behaviors,
    allUnverified,
    signingKey,
  } = data;
  const healthRow =
    session.healthResult.mode === 'none'
      ? null
      : `| 服务启动与健康检查（${session.healthResult.mode}） | 环境就绪 | ${session.healthResult.ok ? '✅ 通过' : `❌ 未通过（${session.healthResult.error}）`} | \`${runRelative}/service.log\` |`;
  const probeRows = probesRel.map(
    (p) =>
      `| \`${p.id}\` | ${PROBE_KIND_LABELS[p.kind] || p.kind} | ${p.ok ? '✅ 通过' : `❌ 未通过（${p.error}）`} | \`${p.log_file}\` |`
  );

  return [
    '# 自动验真报告（运行态实测）',
    '',
    `> **结论：${passed ? '通过' : '不通过'}**`,
    passed
      ? `> 本次在工作区内完成服务健康探针与 ${probesRel.length} 项实时检查，留存 ${artifacts.length} 份现场产物，测试结束后服务进程已干净销毁（${session.teardown.stopped}），期间源码零篡改（${snapshotStable}）。`
      : '> 本次运行态健康检查、实时探针或进程清理未全部达标，请按下方现场日志逐项排查。',
    '',
    '## 1. 本次测试的默认前提',
    ...(allAssumptions.length
      ? allAssumptions.map((item) => `- ${item}`)
      : ['- （无额外声明前提）']),
    '',
    '## 2. 实测项目与结果',
    '',
    '| 检查项 | 类型 | 结果 | 现场日志位置 |',
    '| :--- | :--- | :--- | :--- |',
    ...(healthRow ? [healthRow] : []),
    ...probeRows,
    ...(artifacts.length
      ? [
          '',
          '### 现场留存产物（截图 / 响应快照）',
          ...artifacts.map((a) => `- \`${a.path}\`（${a.bytes} 字节）`),
        ]
      : []),
    '',
    '## 3. 覆盖范围与未测盲区',
    `- **已验证需求**：${requirements.join(', ') || '（未声明特定 REQ）'}`,
    `- **已验证行为**：${behaviors.join(', ') || '（未声明特定行为）'}`,
    ...(allUnverified.length
      ? allUnverified.map((item) => `- 未测盲区：${item}`)
      : ['- 未测盲区：（无）']),
    '',
    '<details>',
    '<summary>展开查看机器验真凭据（供流水线自动校验防伪，人工免读）</summary>',
    '',
    `verdict: ${passed ? 'PASS' : 'FAIL'}`,
    `evidence-command: ${serializedCommand}`,
    `evidence-exit-code: ${passed ? 0 : 1}`,
    `evidence-file: ${summaryLogRelative}`,
    `evidence-sha256: ${logHash}`,
    `evidence-receipt: ${receiptRelative}`,
    `evidence-snapshot-sha256: ${snapshotBefore.sha256}`,
    `evidence-source: ${signingKey ? 'signed-runner' : 'local-runner'}`,
    `live-report-json: ${runRelative}/live-verify-report.json`,
    'semantic-verification: not_performed',
    '',
    '</details>',
    '',
  ].join('\n');
}

const LIVE_OPTION_DEFAULTS = Object.freeze({
  configFile: null,
  startCommand: null,
  startArgs: [],
  healthUrl: null,
  healthCommand: null,
  healthArgs: [],
  healthTimeoutMs: 15000,
  probeUrl: null,
  probeCommand: null,
  probeArgs: [],
  probes: [],
  stage: 'verification',
  timeoutMs: 120000,
  signingKeyFile: null,
  requirements: [],
  behaviors: [],
  resolvedFindings: [],
  assumptions: [],
  unverified: [],
});

function normalizeLiveOptions(raw = {}) {
  const cleaned = Object.fromEntries(
    Object.entries(raw).filter(([, value]) => value !== undefined)
  );
  const opts = {
    ...LIVE_OPTION_DEFAULTS,
    ...cleaned,
    projectRoot: raw.projectRoot || process.cwd(),
  };
  if (!['executing', 'verification'].includes(opts.stage))
    throw new Error('stage must be executing or verification');
  if (!Number.isSafeInteger(opts.timeoutMs) || opts.timeoutMs < 100 || opts.timeoutMs > 3600000) {
    throw new Error('timeoutMs must be an integer between 100 and 3600000');
  }
  return opts;
}

function captureAfterSnapshot(root, spec) {
  try {
    return { snapshotAfter: captureCodeSnapshot(root, { specDir: spec }), snapshotError: null };
  } catch (err) {
    return { snapshotAfter: null, snapshotError: err.message };
  }
}

/**
 * Run managed local live verification and emit a version-bound receipt + three-part report.
 */
export async function runLiveVerification(rawOptions = {}) {
  const opts = normalizeLiveOptions(rawOptions);
  const root = realpathSync(resolve(opts.projectRoot));
  const config = buildEffectiveConfig(root, opts);
  const runId = randomUUID();
  const ws = prepareLiveWorkspace(root, opts.specDir, opts.stage, runId);
  const signingKey = opts.signingKeyFile
    ? loadReceiptSigningKey({
        projectRoot: root,
        specDir: ws.spec,
        signingKeyFile: opts.signingKeyFile,
      })
    : null;
  const startedAt = new Date().toISOString();
  const session = await runLiveSession({
    config,
    root,
    runDir: ws.runDir,
    artifactDir: ws.artifactDir,
    timeoutMs: opts.timeoutMs,
  });
  const { snapshotAfter, snapshotError } = captureAfterSnapshot(root, ws.spec);

  const artifacts = collectArtifacts(ws.artifactDir, ws.spec);
  const allAssumptions = [...new Set([...(config.assumptions || []), ...opts.assumptions])];
  const allUnverified = [...new Set([...(config.unverified || []), ...opts.unverified])];
  if (!session.probeResults.some((p) => ['failure', 'degradation', 'resource'].includes(p.kind))) {
    allUnverified.push('本次运行未配置故障/降级/资源类实时探针，仅验证了正常主路径');
  }
  const snapshotStable = ws.snapshotBefore.sha256 === snapshotAfter?.sha256;
  const passed =
    !session.runtimeError &&
    !snapshotError &&
    session.healthResult.ok &&
    session.probeResults.every((p) => p.ok) &&
    session.teardown.stopped &&
    snapshotStable;

  const emitted = writeLiveEvidenceAndReport({
    ...ws,
    root,
    runId,
    stage: opts.stage,
    config,
    startedAt,
    snapshotAfter,
    snapshotStable,
    session,
    artifacts,
    allAssumptions,
    allUnverified,
    passed,
    signingKey,
    requirements: opts.requirements,
    behaviors: opts.behaviors,
    resolvedFindings: opts.resolvedFindings,
    snapshotError,
  });

  return {
    ok: passed,
    verdict: emitted.receipt.verdict,
    run_id: runId,
    healthcheck: session.healthResult,
    probes: emitted.probesRel,
    artifacts,
    teardown: session.teardown,
    snapshot_stable: snapshotStable,
    assumptions: allAssumptions,
    unverified: allUnverified,
    receipt_path: emitted.written.path,
    report_path: ws.reportPath,
    live_report_path: emitted.liveJsonPath,
    log_path: emitted.summaryLogPath,
    signed: Boolean(signingKey),
  };
}
