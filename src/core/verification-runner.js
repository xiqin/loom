import spawn from 'cross-spawn';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, closeSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { captureCodeSnapshot, resolveVerificationDirectory } from './code-snapshot.js';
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

/**
 * @param {{projectRoot?: string, specDir: string, command: string, args?: string[],
 * stage?: 'executing' | 'verification', timeoutMs?: number, signingKeyFile?: string,
 * requirements?: string[], behaviors?: string[], resolvedFindings?: string[]}} options
 */
export async function runVerification({
  projectRoot = process.cwd(), specDir, command, args = [], stage = 'verification',
  timeoutMs = 300000, signingKeyFile, requirements = [], behaviors = [], resolvedFindings = []
}) {
  if (typeof command !== 'string' || !command.trim() || /[\r\n\0]/.test(command) ||
    !Array.isArray(args) || args.some(arg => typeof arg !== 'string' || /[\r\n\0]/.test(arg))) {
    throw new Error('command and args must be strings without NUL or newline characters');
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
  const root = realpathSync(resolve(projectRoot));
  let spec = resolveVerificationDirectory(root, specDir);
  const signingKey = signingKeyFile ? loadReceiptSigningKey({ projectRoot: root, specDir: spec, signingKeyFile }) : null;
  args = [...args];
  requirements = [...requirements];
  behaviors = [...behaviors];
  resolvedFindings = [...resolvedFindings];
  // Validate the Git root before creating artifacts or starting a command.
  captureCodeSnapshot(root, { specDir: spec });
  mkdirSync(join(spec, 'evidence'), { recursive: true });
  mkdirSync(join(spec, 'receipts', 'tests'), { recursive: true });
  spec = resolveVerificationDirectory(root, realpathSync(spec));
  for (const dir of ['evidence', 'receipts', 'receipts/tests']) {
    if (!inside(spec, realpathSync(join(spec, dir)))) throw new Error('Verification output directory escapes spec directory');
  }
  const reportName = stage === 'executing' ? 'test-report.md' : 'verify-report.md';
  const reportPath = join(spec, reportName);
  // Never follow a pre-existing report symlink when publishing the view.
  try {
    if (realpathSync(reportPath) !== reportPath) throw new Error('Verification report must not be a symlink');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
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
    !result.timedOut && !result.outputLimited && snapshot.sha256 === after?.sha256;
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
  writeFileSync(pendingReport, [
    '# Verification Execution',
    '',
    `verdict: ${passed ? 'PASS' : 'FAIL'}`,
    `evidence-command: ${JSON.stringify([command, ...args])}`,
    `evidence-exit-code: ${result.exitCode ?? -1}`,
    `evidence-file: ${logRelative}`,
    `evidence-sha256: ${logHash}`,
    `evidence-receipt: ${receiptRelative}`,
    `evidence-snapshot-sha256: ${snapshot.sha256}`,
    `evidence-source: ${signingKey ? 'signed-runner' : 'local-runner'}`,
    '',
    `Declared requirements: ${requirements.join(', ') || '(none)'}`,
    `Declared behaviors: ${behaviors.join(', ') || '(none)'}`,
    'semantic-verification: not_performed',
    ''
  ].join('\n'), { encoding: 'utf8', flag: 'wx', mode: 0o600 });
  renameSync(pendingReport, reportPath);
  return {
    ok: passed, verdict: receipt.verdict, exit_code: result.exitCode,
    receipt_path: written.path, report_path: reportPath, log_path: logPath,
    signed: Boolean(signingKey), semantic_verification: 'not_performed'
  };
}
