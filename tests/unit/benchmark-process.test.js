import { afterAll, describe, expect, it } from 'vitest';
import { getEventListeners } from 'node:events';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import {
  recordBenchmarkProcess,
  benchmarkProcessPassed,
} from '../../src/core/benchmark-process.js';
import {
  cleanupWorkspaces,
  treeFixture,
  treeReady,
  treeStopped,
  until,
  workspace,
} from '../helpers/development-cleanup-project.js';

afterAll(cleanupWorkspaces);
const digest = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');
function logsMatch(directory, result) {
  for (const stream of ['stdout', 'stderr'])
    expect(digest(join(directory, result[`${stream}_file`]))).toBe(result[`${stream}_sha256`]);
}
describe('recorded process lifecycle', () => {
  it('records real streams and releases the abort listener after ordinary completion', async () => {
    const directory = workspace();
    const controller = new AbortController();
    const result = await recordBenchmarkProcess({
      directory,
      prefix: 'normal',
      command: process.execPath,
      cwd: directory,
      args: ['-e', "process.stdout.write('out');process.stderr.write('err')"],
      signal: controller.signal,
    });
    expect(benchmarkProcessPassed(result)).toBe(true);
    expect(readFileSync(join(directory, result.stdout_file), 'utf8')).toBe('out');
    expect(readFileSync(join(directory, result.stderr_file), 'utf8')).toBe('err');
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
    logsMatch(directory, result);
  });

  it('never launches a command when its signal was already cancelled', async () => {
    const directory = workspace();
    const controller = new AbortController();
    controller.abort();
    const result = await recordBenchmarkProcess({
      directory,
      prefix: 'pre-cancel',
      command: process.execPath,
      cwd: directory,
      args: ['-e', "require('node:fs').writeFileSync('unexpected','launched')"],
      signal: controller.signal,
    });
    expect(benchmarkProcessPassed(result)).toBe(false);
    expect(result).toMatchObject({ exit_code: null, error: 'Process cancelled before launch' });
    expect(existsSync(join(directory, 'unexpected'))).toBe(false);
    logsMatch(directory, result);
  });

  it('cancels a real process tree and keeps partial logs with valid digests', async () => {
    const directory = workspace();
    const controller = new AbortController();
    const recording = recordBenchmarkProcess({
      directory,
      prefix: 'cancel',
      command: process.execPath,
      cwd: directory,
      args: [treeFixture, 'tree', directory],
      signal: controller.signal,
    });
    try {
      const tree = await treeReady(directory);
      controller.abort('user cancelled');
      const result = await recording;
      expect(benchmarkProcessPassed(result)).toBe(false);
      expect(result.error).toContain('cancelled');
      expect(result.timed_out).toBe(false);
      expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
      logsMatch(directory, result);
      await treeStopped(tree);
    } finally {
      controller.abort();
      await recording;
    }
  });

  it('times out a real process tree and never accepts its result', async () => {
    const directory = workspace();
    const recording = recordBenchmarkProcess({
      directory,
      prefix: 'timeout',
      command: process.execPath,
      cwd: directory,
      args: [treeFixture, 'tree', directory],
      timeoutMs: 4000,
    });
    const tree = await treeReady(directory);
    const result = await recording;
    expect(result.timed_out).toBe(true);
    expect(benchmarkProcessPassed(result)).toBe(false);
    logsMatch(directory, result);
    await treeStopped(tree);
  }, 20000);

  it('caps combined log output at 10 MiB and rejects overflow', async () => {
    const directory = workspace();
    const result = await recordBenchmarkProcess({
      directory,
      prefix: 'overflow',
      command: process.execPath,
      cwd: directory,
      args: ['-e', 'process.stdout.write(Buffer.alloc(10*1024*1024+4096,120),()=>process.exit(0))'],
    });
    expect(result.output_limited).toBe(true);
    expect(benchmarkProcessPassed(result)).toBe(false);
    expect(
      statSync(join(directory, result.stdout_file)).size +
        statSync(join(directory, result.stderr_file)).size
    ).toBe(10 * 1024 * 1024);
    logsMatch(directory, result);
  });

  it('records a launch error without leaking the abort listener', async () => {
    const directory = workspace();
    const controller = new AbortController();
    const result = await recordBenchmarkProcess({
      directory,
      prefix: 'missing',
      command: join(directory, 'missing-node'),
      args: [],
      cwd: directory,
      signal: controller.signal,
    });
    expect(result.error).toBeTruthy();
    expect(benchmarkProcessPassed(result)).toBe(false);
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
    logsMatch(directory, result);
  });

  it('preserves an existing stderr log and refuses to launch when recording cannot start', () => {
    const directory = workspace();
    writeFileSync(join(directory, 'blocked.stderr.log'), 'previous evidence');
    expect(() =>
      recordBenchmarkProcess({
        directory,
        prefix: 'blocked',
        command: process.execPath,
        cwd: directory,
        args: ['-e', "require('node:fs').writeFileSync('unexpected','launched')"],
      })
    ).toThrow();
    expect(readFileSync(join(directory, 'blocked.stderr.log'), 'utf8')).toBe('previous evidence');
    expect(existsSync(join(directory, 'unexpected'))).toBe(false);
  });

  it('rejects a final log read error through the promise instead of an uncaught event error', async () => {
    const directory = workspace();
    const output = join(directory, 'logs');
    const physical = join(directory, 'physical-logs');
    const moved = join(directory, 'moved-link');
    mkdirSync(physical);
    symlinkSync(physical, output, process.platform === 'win32' ? 'junction' : 'dir');
    const recording = recordBenchmarkProcess({
      directory: output,
      prefix: 'read-error',
      command: process.execPath,
      cwd: directory,
      args: [
        '-e',
        "require('node:fs').writeFileSync('ready','1');setTimeout(()=>process.exit(0),500)",
      ],
    });
    const settled = recording.then(
      (value) => ({ value }),
      (error) => ({ error })
    );
    try {
      await until(() => existsSync(join(directory, 'ready')));
      // Move only this owned reparse point, not a directory containing open log handles.
      expect(join(directory, 'logs')).toBe(output);
      expect(join(directory, 'moved-link')).toBe(moved);
      renameSync(output, moved);
      expect((await settled).error).toBeTruthy();
      expect(existsSync(join(physical, 'read-error.stdout.log'))).toBe(true);
    } finally {
      await settled;
    }
  });
});
