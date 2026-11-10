// @ts-check
import { spawn, execFileSync } from 'node:child_process';
import { closeSync, openSync, readFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { benchmarkHash } from './benchmark-corpus.js';

const MAX_BYTES = 10 * 1024 * 1024;

/** @param {import('node:child_process').ChildProcess} child */
function stop(child) {
  if (!child.pid) return null;
  try {
    if (process.platform === 'win32')
      execFileSync('taskkill', ['/pid', String(child.pid), '/t', '/f'], {
        windowsHide: true,
        stdio: 'ignore',
        timeout: 5000,
      });
    else process.kill(-child.pid, 'SIGKILL');
  } catch (failure) {
    try {
      child.kill('SIGKILL');
    } catch {
      /* It may already have exited. */
    }
    return `Process tree termination failed: ${failure instanceof Error ? failure.message : String(failure)}`;
  }
  return null;
}

/**
 * Record actual streams separately; prompts and grader inputs are not shell text.
 * @param {{directory:string,prefix:string,command:string,args:string[],cwd:string,input?:string,timeoutMs?:number,signal?:AbortSignal}} options
 * @returns {Promise<import('./benchmark-contracts.js').BenchmarkProcessResult>}
 */
export function recordBenchmarkProcess({
  directory,
  prefix,
  command,
  args,
  cwd,
  input = '',
  timeoutMs = 300000,
  signal,
}) {
  if (
    !/^[a-z][a-z0-9-]*$/.test(prefix) ||
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > 3600000
  )
    throw new Error('Invalid recorded process prefix or timeout');
  const stdoutFile = `${prefix}.stdout.log`,
    stderrFile = `${prefix}.stderr.log`;
  const stdout = openSync(join(directory, stdoutFile), 'wx', 0o600);
  let stderr;
  try {
    stderr = openSync(join(directory, stderrFile), 'wx', 0o600);
  } catch (error) {
    closeSync(stdout);
    throw error;
  }
  const startedAt = new Date().toISOString(),
    start = performance.now();
  return new Promise((resolveResult, reject) => {
    let timedOut = false,
      outputLimited = false,
      bytes = 0,
      closed = false,
      stopping = false;
    /** @type {string | null} */
    let error = null;
    /** @type {import('node:child_process').ChildProcessWithoutNullStreams | undefined} */
    let child;
    /** @type {NodeJS.Timeout | undefined} */
    let timer;
    /** @type {NodeJS.Timeout | undefined} */
    let cleanupTimer;

    /** @param {number|null} exitCode @param {string|null} terminationSignal */
    const finish = (exitCode, terminationSignal) => {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      clearTimeout(cleanupTimer);
      signal?.removeEventListener('abort', cancel);
      try {
        try {
          closeSync(stdout);
        } finally {
          closeSync(stderr);
        }
        resolveResult({
          command,
          args: [...args],
          cwd,
          started_at: startedAt,
          finished_at: new Date().toISOString(),
          stdin_sha256: benchmarkHash(input),
          exit_code: exitCode,
          signal: terminationSignal,
          timed_out: timedOut,
          output_limited: outputLimited,
          error,
          duration_ms: Math.round(performance.now() - start),
          stdout_file: stdoutFile,
          stdout_sha256: benchmarkHash(readFileSync(join(directory, stdoutFile))),
          stderr_file: stderrFile,
          stderr_sha256: benchmarkHash(readFileSync(join(directory, stderrFile))),
        });
      } catch (failure) {
        reject(failure);
      }
    };
    const terminate = () => {
      if (closed || stopping || !child) return;
      stopping = true;
      // Stream close must not keep a cancelled caller waiting indefinitely.
      cleanupTimer = setTimeout(() => {
        error = `${error ? `${error}; ` : ''}Process did not close within cleanup deadline`;
        child?.stdin.destroy();
        child?.stdout.destroy();
        child?.stderr.destroy();
        child?.unref();
        finish(child?.exitCode ?? null, child?.signalCode ?? null);
      }, 5000);
      const failure = stop(child);
      if (failure) error = `${error ? `${error}; ` : ''}${failure}`;
    };
    const cancel = () => {
      if (closed) return;
      error ||= 'Process cancelled by caller';
      terminate();
    };
    /** @param {number} fd @param {Buffer} chunk */
    const capture = (fd, chunk) => {
      if (closed || outputLimited || error) return;
      const remaining = MAX_BYTES - bytes;
      try {
        const selected = chunk.subarray(0, remaining);
        let written = 0;
        while (written < selected.length) {
          const count = writeSync(fd, selected.subarray(written));
          if (count <= 0) throw new Error('Log write made no progress');
          written += count;
        }
      } catch (failure) {
        error = failure instanceof Error ? failure.message : String(failure);
        terminate();
        return;
      }
      bytes += Math.min(remaining, chunk.length);
      if (chunk.length > remaining) {
        outputLimited = true;
        terminate();
      }
    };
    if (signal?.aborted) {
      error = 'Process cancelled before launch';
      finish(null, null);
      return;
    }
    signal?.addEventListener('abort', cancel, { once: true });
    try {
      child = spawn(command, args, {
        cwd,
        shell: false,
        windowsHide: true,
        detached: process.platform !== 'win32',
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (failure) {
      error = failure instanceof Error ? failure.message : String(failure);
      finish(null, null);
      return;
    }
    timer = setTimeout(() => {
      timedOut = true;
      terminate();
    }, timeoutMs);
    child.stdout.on('data', (chunk) => capture(stdout, chunk));
    child.stderr.on('data', (chunk) => capture(stderr, chunk));
    // A command that exits before consuming input is recorded by its exit/error.
    child.stdin.on('error', () => {});
    child.stdin.end(input);
    child.on('error', (failure) => {
      error ||= failure.message;
    });
    child.on('close', finish);
  });
}

/** @param {import('./benchmark-contracts.js').BenchmarkProcessResult} result */
export function benchmarkProcessPassed(result) {
  return (
    result.exit_code === 0 &&
    result.signal === null &&
    !result.timed_out &&
    !result.output_limited &&
    result.error === null
  );
}
