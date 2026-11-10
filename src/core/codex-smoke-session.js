// @ts-check
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { StringDecoder } from 'node:string_decoder';
import spawn from 'cross-spawn';
import { benchmarkPath, readBenchmarkArtifact } from './benchmark-workspace.js';

const MAX_BYTES = 2 * 1024 * 1024;
const METHODS = new Set([
  'initialize',
  'mcpServerStatus/list',
  'thread/start',
  'thread/name/set',
  'thread/resume',
  'mcpServer/tool/call',
  'command/exec',
]);

/** Bounded non-inference App Server connection. No model-turn method is allowed. */
export class CodexSmokeSession {
  /** @param {import('./host-smoke-contracts.js').CodexSmokeLaunch} launch */
  constructor(launch) {
    if (!launch.command.trim() || launch.args.some((arg) => typeof arg !== 'string'))
      throw new Error('Host launch requires a command and string arguments');
    const timeout = launch.timeoutMs ?? 15000;
    if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 60000)
      throw new Error('Host request timeout must be between 1 and 60000 ms');
    this.launch = launch;
    this.timeout = timeout;
    this.startedAt = new Date().toISOString();
    this.transcriptPath = benchmarkPath(launch.directory, 'protocol.jsonl');
    this.stdoutPath = benchmarkPath(launch.directory, 'stdout.log');
    this.stderrPath = benchmarkPath(launch.directory, 'stderr.log');
    writeFileSync(this.transcriptPath, '', { flag: 'wx', mode: 0o600 });
    writeFileSync(this.stdoutPath, '', { flag: 'wx', mode: 0o600 });
    writeFileSync(this.stderrPath, '', { flag: 'wx', mode: 0o600 });
    this.bytes = 0;
    this.buffer = '';
    this.decoder = new StringDecoder('utf8');
    this.nextId = 1;
    this.serverRequestsDeclined = 0;
    this.closed = false;
    this.stopping = false;
    /** @type {Error | null} */
    this.failure = null;
    /** @type {number | null} */
    this.exitCode = null;
    /** @type {string | null} */
    this.signal = null;
    /** @type {Map<number, {resolve:(value:unknown)=>void,reject:(error:Error)=>void,timer:NodeJS.Timeout}>} */
    this.pending = new Map();
    this.child = /** @type {import('node:child_process').ChildProcessWithoutNullStreams} */ (
      spawn(launch.command, launch.args, {
        cwd: launch.cwd,
        env: launch.env,
        shell: false,
        detached: process.platform !== 'win32',
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      })
    );
    /** @type {Promise<void>} */
    this.terminal = new Promise((done) => {
      this.child.once('close', (code, signal) => {
        this.closed = true;
        this.exitCode = code;
        this.signal = signal;
        this.rejectPending(new Error('Host process closed before answering'));
        clearTimeout(this.deadline);
        done();
      });
    });
    this.child.once('error', (error) => this.fail(error));
    this.child.stdin.on('error', (error) => {
      if (!this.stopping) this.fail(error);
    });
    this.child.stdout.on('data', (chunk) => this.receive(chunk));
    this.child.stderr.on('data', (chunk) => this.capture(this.stderrPath, chunk));
    this.deadline = setTimeout(
      () => this.fail(new Error('Host session time limit exceeded')),
      120000
    );
  }

  /** @param {Error} error */
  rejectPending(error) {
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    this.pending.clear();
  }

  /** @param {Error} error */
  fail(error) {
    if (!this.failure) this.failure = error;
    this.rejectPending(error);
    this.stopTree();
  }

  stopTree() {
    if (this.stopping || this.closed) return;
    this.stopping = true;
    if (!this.child.pid) return;
    try {
      if (process.platform === 'win32')
        execFileSync('taskkill', ['/pid', String(this.child.pid), '/T', '/F'], {
          windowsHide: true,
          stdio: 'ignore',
        });
      else process.kill(-this.child.pid, 'SIGKILL');
    } catch (error) {
      if (!this.failure)
        this.failure = new Error(
          `Host tree termination failed: ${error instanceof Error ? error.message : String(error)}`
        );
      this.child.kill('SIGKILL');
    }
  }

  /** @param {string} path @param {Buffer} chunk */
  capture(path, chunk) {
    if (this.failure || this.closed) return;
    if (this.bytes + chunk.length > MAX_BYTES) {
      this.fail(new Error('Host protocol/output limit exceeded'));
      return;
    }
    this.bytes += chunk.length;
    try {
      writeFileSync(path, chunk, { flag: 'a' });
    } catch (error) {
      this.fail(error instanceof Error ? error : new Error(String(error)));
    }
  }

  /** @param {unknown} value @param {'send'|'receive'} direction */
  record(value, direction) {
    this.capture(
      this.transcriptPath,
      Buffer.from(`${JSON.stringify({ direction, message: value })}\n`)
    );
  }

  /** @param {unknown} value */
  send(value) {
    if (this.failure) throw this.failure;
    if (this.closed || this.stopping) throw new Error('Host session is closed');
    this.record(value, 'send');
    if (this.failure) throw this.failure;
    this.child.stdin.write(`${JSON.stringify(value)}\n`);
  }

  /** @param {Buffer} chunk */
  receive(chunk) {
    if (this.failure) return;
    this.capture(this.stdoutPath, chunk);
    if (this.failure) return;
    this.buffer += this.decoder.write(chunk);
    let newline;
    while ((newline = this.buffer.indexOf('\n')) !== -1) {
      const line = this.buffer.slice(0, newline);
      this.buffer = this.buffer.slice(newline + 1);
      if (!line.trim()) continue;
      try {
        const message = /** @type {Record<string,unknown>} */ (JSON.parse(line));
        if (!message || typeof message !== 'object' || Array.isArray(message))
          throw new Error('Host protocol message must be an object');
        this.record(message, 'receive');
        if (this.failure) return;
        if (typeof message.method === 'string') {
          if (Object.hasOwn(message, 'id')) {
            this.serverRequestsDeclined += 1;
            if (message.method === 'item/commandExecution/requestApproval')
              this.send({ id: message.id, result: { decision: 'decline' } });
            else if (message.method === 'mcpServer/elicitation/request')
              this.send({ id: message.id, result: { action: 'decline', content: null } });
            else
              this.send({
                id: message.id,
                error: { code: -32601, message: 'Smoke client does not authorize host requests' },
              });
          }
          continue;
        }
        if (typeof message.id !== 'number' || !this.pending.has(message.id))
          throw new Error('Unexpected or duplicate host response identity');
        const entry = this.pending.get(message.id);
        if (!entry) throw new Error('Missing host response request');
        this.pending.delete(message.id);
        clearTimeout(entry.timer);
        if (Object.hasOwn(message, 'error'))
          entry.reject(new Error(`Host RPC error: ${JSON.stringify(message.error)}`));
        else if (!Object.hasOwn(message, 'result')) {
          entry.reject(new Error('Host response lacks a result'));
          throw new Error('Host response lacks a result');
        } else entry.resolve(message.result);
      } catch (error) {
        this.fail(error instanceof Error ? error : new Error(String(error)));
        return;
      }
    }
  }

  /** @param {string} method @param {unknown} params */
  request(method, params) {
    if (!METHODS.has(method))
      return Promise.reject(new Error('Method is outside non-inference smoke scope'));
    /** @type {Promise<unknown>} */
    const response = new Promise((resolveResult, reject) => {
      const id = this.nextId++;
      const timer = setTimeout(
        () => this.fail(new Error(`Host request timed out: ${method}`)),
        this.timeout
      );
      this.pending.set(id, { resolve: resolveResult, reject, timer });
      try {
        this.send({ id, method, params });
      } catch (error) {
        this.fail(error instanceof Error ? error : new Error(String(error)));
      }
    });
    return response;
  }

  async initialize() {
    const result = await this.request('initialize', {
      clientInfo: { name: 'loom_non_inference_smoke', version: '1.0.0' },
      capabilities: { experimentalApi: true },
    });
    this.send({ method: 'initialized', params: {} });
    return result;
  }

  /** Abrupt owned-tree termination also makes restart durability observable.
   * @returns {Promise<import('./host-smoke-contracts.js').SmokeSessionEvidence>}
   */
  async close() {
    this.stopTree();
    let timer;
    await Promise.race([
      this.terminal,
      new Promise((done) => {
        timer = setTimeout(done, 5000);
      }),
    ]);
    clearTimeout(timer);
    clearTimeout(this.deadline);
    this.rejectPending(new Error('Host smoke session stopped'));
    if (!this.closed) {
      this.failure ||= new Error('Owned host process did not close after termination');
      this.child.stdin.destroy();
      this.child.stdout.destroy();
      this.child.stderr.destroy();
    }
    return {
      command: this.launch.command,
      args: [...this.launch.args],
      cwd: this.launch.cwd,
      started_at: this.startedAt,
      finished_at: new Date().toISOString(),
      transcript_file: 'protocol.jsonl',
      transcript_sha256: readBenchmarkArtifact(this.launch.directory, 'protocol.jsonl').sha256,
      stdout_file: 'stdout.log',
      stdout_sha256: readBenchmarkArtifact(this.launch.directory, 'stdout.log').sha256,
      stderr_file: 'stderr.log',
      stderr_sha256: readBenchmarkArtifact(this.launch.directory, 'stderr.log').sha256,
      exit_code: this.exitCode,
      signal: this.signal,
      error: this.failure?.message || null,
      cleanup_closed: this.closed,
      server_requests_declined: this.serverRequestsDeclined,
    };
  }
}
