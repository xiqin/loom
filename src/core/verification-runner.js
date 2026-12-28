import spawn from 'cross-spawn';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, closeSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { captureCodeSnapshot, resolveVerificationDirectory } from './code-snapshot.js';
import { readDispatchTasks, renderDispatchReport } from './dispatch-report.js';
import { buildReceipt, loadReceiptSigningKey, signReceipt, writeReceipt } from './receipts.js';

const MAX_OUTPUT_BYTES = 10 * 1024 * 1024;
const sha256 = value => createHash('sha256').update(value).digest('hex');

function inside(root, path) {
  const rel = relative(root, path);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function stopProcess(child) {
  if (!child.pid) return;
  try {
    if (process.platform === 'win32') {
      execFileSync('taskkill', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore' });
    } else process.kill(-child.pid, 'SIGKILL');
  } catch {
    // The process may already have exited between the timeout and termination.
    try { child.kill('SIGKILL'); } catch { /* Already exited. */ }
  }
}

function execute(command, args, root, timeoutMs, fd) {
  return new Promise(resolveResult => {
    let timedOut = false;
    let outputLimited = false;
    let bytes = 0;
    let error = null;
    const child = spawn(command, args, {
      cwd: root,
      shell: false,
      detached: process.platform !== 'win32',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    const timer = setTimeout(() => {
      timedOut = true;
      stopProcess(child);
      child.stdout?.destroy();
      child.stderr?.destroy();
    }, timeoutMs);
    const capture = chunk => {
      if (outputLimited || error) return;
      const available = MAX_OUTPUT_BYTES - bytes;
      try { appendFileSync(fd, chunk.subarray(0, available)); }
      catch (failure) {
        error = failure.message;
        stopProcess(child);
        return;
      }
      bytes += Math.min(available, chunk.length);
      if (chunk.length > available) {
        outputLimited = true;
        stopProcess(child);
      }
    };
    child.stdout?.on('data', capture);
    child.stderr?.on('data', capture);
    child.on('error', failure => { error = failure.message; });
    child.on('close', (exitCode, signal) => {
      clearTimeout(timer);
      resolveResult({ exitCode, signal, timedOut, outputLimited, error });
    });
  });
}

function isValidSingleLineList(list) {
  return Array.isArray(list) && !list.some(item => typeof item !== 'string' || !item.trim() || /[\r\n\0]/.test(item));
}

function validateVerificationInputs({
  command, args, timeoutMs, stage, requirements, behaviors, resolvedFindings, assumptions, unverified
}) {
  if (typeof command !== 'string' || !command.trim() || /[\r\n\0]/.test(command) ||
    !Array.isArray(args) || args.some(arg => typeof arg !== 'string' || /[\r\n\0]/.test(arg))) {
    throw new Error('command and args must be strings without NUL or newline characters');
  }
  if (!isValidSingleLineList(assumptions)) {
    throw new Error('assumptions must be an array of nonempty single-line strings');
  }
  if (!isValidSingleLineList(unverified)) {
    throw new Error('unverified must be an array of nonempty single-line strings');
  }
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 3600000) {
    throw new Error('timeoutMs must be an integer between 1 and 3600000');
  }
  if (!['executing', 'verification'].includes(stage)) throw new Error('stage must be executing or verification');
  for (const [name, values, pattern] of [
    ['requirements', requirements, /^REQ-\d{3,}$/],
    ['behaviors', behaviors, /^REQ-\d{3,}-B\d{2,}$/],
    ['resolvedFindings', resolvedFindings, /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/]
  ]) {
    if (!Array.isArray(values) || values.some(value => typeof value !== 'string' || !pattern.test(value))) {
      throw new Error(`Invalid ${name} identifiers`);
    }
  }
  if (new Set(resolvedFindings).size !== resolvedFindings.length) throw new Error('resolvedFindings must contain unique IDs');
}

function prepareVerificationDirs(root, specDir, stage) {
  let spec = resolveVerificationDirectory(root, specDir);
  captureCodeSnapshot(root, { specDir: spec });
  mkdirSync(join(spec, 'evidence'), { recursive: true });
  mkdirSync(join(spec, 'receipts', 'tests'), { recursive: true });
  spec = resolveVerificationDirectory(root, realpathSync(spec));
  for (const dir of ['evidence', 'receipts', 'receipts/tests']) {
    if (!inside(spec, realpathSync(join(spec, dir)))) throw new Error('Verification output directory escapes spec directory');
  }
  const reportPath = join(spec, stage === 'executing' ? 'test-report.md' : 'verify-report.md');
  try {
    if (realpathSync(reportPath) !== reportPath) throw new Error('Verification report must not be a symlink');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  return { spec, reportPath };
}

function renderVerificationMarkdown({
  passed, command, args, exitCode, logRelative, logHash, receiptRelative,
  snapshotSha, snapshotStable, signingKey, assumptions, requirements, behaviors, unverified
}) {
  const cmdDisplay = [command, ...args].join(' ').replaceAll('|', '\\|');
  const statusText = passed
    ? `✅ 通过（退出码 ${exitCode ?? 0}）`
    : `❌ 未通过（退出码 ${exitCode ?? -1}${snapshotStable ? '' : '，源码快照发生变化'}）`;
  return [
    '# 自动验真报告',
    '',
    `> **结论：${passed ? '通过' : '不通过'}**`,
    passed
      ? '> 本次在工作区内执行真实命令校验并生成防伪绑定收据，运行期间源码零篡改。'
      : '> 本次命令校验未通过或运行期间工作区源码发生变化，请查看下方现场日志排查。',
    '',
    '## 1. 本次测试的默认前提',
    ...(assumptions.length ? assumptions.map(item => `- ${item}`) : ['- （无额外声明前提）']),
    '',
    '## 2. 实测项目与结果',
    '',
    '| 执行命令 | 结果 | 现场日志位置 |',
    '| :--- | :--- | :--- |',
    `| \`${cmdDisplay}\` | ${statusText} | \`${logRelative}\` |`,
    '',
    '## 3. 覆盖范围与未测盲区',
    `- **已验证需求**：${requirements.join(', ') || '（未声明特定 REQ）'}`,
    `- **已验证行为**：${behaviors.join(', ') || '（未声明特定行为）'}`,
    ...(unverified.length ? unverified.map(item => `- 未测盲区：${item}`) : ['- 未测盲区：（无）']),
    '',
    '<details>',
    '<summary>展开查看机器验真凭据（供流水线自动校验防伪，人工免读）</summary>',
    '',
    `verdict: ${passed ? 'PASS' : 'FAIL'}`,
    `evidence-command: ${JSON.stringify([command, ...args])}`,
    `evidence-exit-code: ${exitCode ?? -1}`,
    `evidence-file: ${logRelative}`,
    `evidence-sha256: ${logHash}`,
    `evidence-receipt: ${receiptRelative}`,
    `evidence-snapshot-sha256: ${snapshotSha}`,
    `evidence-source: ${signingKey ? 'signed-runner' : 'local-runner'}`,
    'semantic-verification: not_performed',
    '',
    '</details>',
    ''
  ].join('\n');
}

/**
 * @param {{projectRoot?: string, specDir: string, command: string, args?: string[],
 * stage?: 'executing' | 'verification', timeoutMs?: number, signingKeyFile?: string,
 * requirements?: string[], behaviors?: string[], resolvedFindings?: string[],
 * assumptions?: string[], unverified?: string[]}} options
 */
export async function runVerification({
  projectRoot = process.cwd(), specDir, command, args = [], stage = 'verification',
  timeoutMs = 300000, signingKeyFile, requirements = [], behaviors = [], resolvedFindings = [],
  assumptions = [], unverified = []
}) {
  validateVerificationInputs({
    command, args, timeoutMs, stage, requirements, behaviors, resolvedFindings, assumptions, unverified
  });
  const root = realpathSync(resolve(projectRoot));
  const initialSpec = resolveVerificationDirectory(root, specDir);
  const signingKey = signingKeyFile ? loadReceiptSigningKey({ projectRoot: root, specDir: initialSpec, signingKeyFile }) : null;
  args = [...args];
  requirements = [...requirements];
  behaviors = [...behaviors];
  resolvedFindings = [...resolvedFindings];
  assumptions = [...assumptions];
  unverified = [...unverified];
  const { spec, reportPath } = prepareVerificationDirs(root, initialSpec, stage);
  const snapshot = captureCodeSnapshot(root, { specDir: spec });
  const runId = randomUUID();
  const logRelative = `evidence/${runId}.log`;
  const logPath = join(spec, logRelative);
  const fd = openSync(logPath, 'wx', 0o600);
  const startedAt = new Date().toISOString();
  let result;
  let after = null;
  let snapshotError = null;
  try {
    appendFileSync(fd, `Loom execution ${runId}\nargv: ${JSON.stringify([command, ...args])}\n`);
    result = await execute(command, args, root, timeoutMs, fd);
    try { after = captureCodeSnapshot(root, { specDir: spec }); }
    catch (error) { snapshotError = error.message; }
    appendFileSync(fd, `\nExecution result: ${JSON.stringify({ ...result, snapshotError })}\n`);
  } finally {
    closeSync(fd);
  }
  const snapshotStable = snapshot.sha256 === after?.sha256;
  const execution = {
    runner: 'loom-verification-runner-v1',
    run_id: runId,
    command,
    args,
    cwd: root,
    started_at: startedAt,
    finished_at: new Date().toISOString(),
    exit_code: result.exitCode,
    signal: result.signal,
    timed_out: result.timedOut,
    output_limited: result.outputLimited,
    error: result.error,
    snapshot_before: snapshot.sha256,
    snapshot_after: after?.sha256 || null
  };
  const passed = result.exitCode === 0 && !result.signal && !result.error &&
    !result.timedOut && !result.outputLimited && snapshotStable;
  const logHash = sha256(readFileSync(logPath));
  const built = buildReceipt({
    kind: 'test', stage, verdict: passed ? 'pass' : 'fail', specDir: spec,
    requirements, behaviors, resolvedFindings, execution, snapshot, gitBinding: false,
    evidence: [{ command: JSON.stringify([command, ...args]), exit_code: result.exitCode ?? -1, log_file: logRelative, log_sha256: logHash }]
  });
  if (!built.ok) throw new Error(`Cannot record verification: ${built.errors.join('; ')}`);
  const receipt = signingKey ? signReceipt(built.receipt, signingKey) : built.receipt;
  const written = writeReceipt({ specDir: spec, subdir: 'tests', receipt });
  const receiptRelative = relative(spec, written.path).split(sep).join('/');
  const pendingReport = join(spec, 'evidence', `${runId}.report.tmp`);
  writeFileSync(pendingReport, renderVerificationMarkdown({
    passed, command, args, exitCode: result.exitCode, logRelative, logHash, receiptRelative,
    snapshotSha: snapshot.sha256, snapshotStable, signingKey, assumptions, requirements, behaviors, unverified
  }) + renderDispatchReport(readDispatchTasks(spec)), { encoding: 'utf8', flag: 'wx', mode: 0o600 });
  renameSync(pendingReport, reportPath);
  return {
    ok: passed, verdict: receipt.verdict, exit_code: result.exitCode,
    receipt_path: written.path, report_path: reportPath, log_path: logPath,
    signed: Boolean(signingKey), semantic_verification: 'not_performed'
  };
}
