import { afterAll, describe, expect, it } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { runDevelopmentChecks, supportsDevelopmentNode } from '../../scripts/check-development.mjs';
import {
  cleanupWorkspaces,
  cloneRepository,
  readJSON,
  repositoryRoot,
  treeReady,
  treeStopped,
  waitingLintConfiguration,
  workspace,
} from '../helpers/development-cleanup-project.js';

afterAll(cleanupWorkspaces);
const hasDevelopmentNode = supportsDevelopmentNode(process.version);
const itWithDevelopmentNode = it.skipIf(!hasDevelopmentNode);
const treeStartupTimeoutMs = process.platform === 'win32' ? 45000 : 15000;
const processTestTimeoutMs = 90000;
async function projectAPI() {
  const project = cloneRepository();
  const api = await import(pathToFileURL(join(project, 'scripts/check-development.mjs')).href);
  const treeDirectory = waitingLintConfiguration(project);
  const output = join(project, 'outputs/report');
  return { project, api, treeDirectory, output };
}
function cli(args, project = repositoryRoot) {
  return spawnSync(process.execPath, [join(project, 'scripts/check-development.mjs'), ...args], {
    cwd: project,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 60000,
    maxBuffer: 2 * 1024 * 1024,
  });
}
describe('development cancellation and durable failure reports', () => {
  it('cancels before preflight without launching a Node probe or any checks', async () => {
    const controller = new AbortController();
    controller.abort('already cancelled');
    const result = await runDevelopmentChecks({
      node: join(workspace(), 'missing-node'),
      output: join(workspace(), 'report'),
      signal: controller.signal,
    });
    expect(result.exit_code).toBe(130);
    expect(result.report_saved).toBe(true);
    expect(result.report).toMatchObject({
      verdict: 'incomplete',
      preflight: { status: 'not_run', probe: null },
      cancellation: { requested: true, reason: 'already cancelled' },
      summary: { passed: 0, failed: 0, not_run: 10 },
    });
    expect(readJSON(result.report_path)).toEqual(result.report);
    expect(result.report.checks.every((row) => row.process === null)).toBe(true);
  });

  itWithDevelopmentNode(
    'cancels an active real ESLint process tree and does not start later checks',
    async () => {
      const { api, treeDirectory, output } = await projectAPI();
      const controller = new AbortController();
      const checking = api.runDevelopmentChecks({
        output,
        node: process.execPath,
        signal: controller.signal,
      });
      try {
        const tree = await treeReady(treeDirectory, treeStartupTimeoutMs);
        expect(readJSON(join(output, 'report.json'))).toMatchObject({
          verdict: 'incomplete',
          finished_at: null,
        });
        controller.abort('cancel active check');
        const result = await checking;
        expect(result.exit_code).toBe(130);
        expect(result.report_saved).toBe(true);
        expect(result.report.verdict).toBe('incomplete');
        expect(result.report.checks.find((row) => row.id === 'lint')).toMatchObject({
          status: 'fail',
          reason: 'cancelled',
        });
        expect(result.report.checks.find((row) => row.id === 'format')).toMatchObject({
          status: 'not_run',
          reason: 'cancelled',
          process: null,
        });
        expect(existsSync(join(output, 'format.stdout.log'))).toBe(false);
        expect(readJSON(result.report_path)).toEqual(result.report);
        await treeStopped(tree, true);
      } finally {
        controller.abort();
        await checking;
      }
    },
    processTestTimeoutMs
  );

  itWithDevelopmentNode(
    'preserves a completed check and saves an incomplete recovery snapshot when publication is blocked',
    async () => {
      const { api, treeDirectory, output } = await projectAPI();
      const controller = new AbortController();
      const checking = api.runDevelopmentChecks({
        output,
        node: process.execPath,
        signal: controller.signal,
      });
      try {
        const tree = await treeReady(treeDirectory, treeStartupTimeoutMs);
        const before = join(output, 'report.before.json');
        renameSync(join(output, 'report.json'), before);
        mkdirSync(join(output, 'report.json'));
        writeFileSync(join(treeDirectory, 'release'), 'finish normally');
        const result = await checking;
        expect(result.exit_code).toBe(2);
        expect(result.report_saved).toBe(false);
        expect(result.report.verdict).toBe('incomplete');
        expect(result.report.checks.find((row) => row.id === 'lint').status).toBe('pass');
        expect(result.report.checks.find((row) => row.id === 'format')).toMatchObject({
          status: 'not_run',
          reason: 'report_error',
        });
        expect(result.recovery_path).toBeTruthy();
        expect(readJSON(result.recovery_path)).toEqual(result.report);
        expect(readJSON(before).verdict).toBe('incomplete');
        expect(readFileSync(join(output, 'lint.stdout.log'), 'utf8')).toContain('"ok": true');
        expect(existsSync(join(output, 'format.stdout.log'))).toBe(false);
        await treeStopped(tree, true);
      } finally {
        writeFileSync(join(treeDirectory, 'release'), 'cleanup');
        controller.abort();
        await checking;
      }
    },
    processTestTimeoutMs
  );

  itWithDevelopmentNode(
    'returns the in-memory incomplete summary when both publication and recovery storage are unavailable',
    async () => {
      const { api, project, treeDirectory } = await projectAPI();
      const physical = join(project, 'outputs/physical-storage');
      const alias = join(project, 'outputs/storage-link');
      const moved = join(project, 'outputs/moved-storage-link');
      mkdirSync(physical);
      symlinkSync(physical, alias, process.platform === 'win32' ? 'junction' : 'dir');
      const output = join(alias, 'report');
      const controller = new AbortController();
      const checking = api.runDevelopmentChecks({
        output,
        node: process.execPath,
        signal: controller.signal,
      });
      try {
        const tree = await treeReady(treeDirectory, treeStartupTimeoutMs);
        // Both move targets are owned junction entries, not their open-file target directory.
        expect(join(project, 'outputs/storage-link')).toBe(alias);
        expect(join(project, 'outputs/moved-storage-link')).toBe(moved);
        renameSync(alias, moved);
        writeFileSync(alias, 'output parent no longer available');
        writeFileSync(join(treeDirectory, 'release'), 'finish normally');
        const result = await checking;
        expect(result).toMatchObject({ exit_code: 2, report_saved: false, recovery_path: null });
        expect(result.report.verdict).toBe('incomplete');
        expect(result.report.errors.some((error) => error.includes('Recovery write failed'))).toBe(
          true
        );
        expect(result.report.checks.find((row) => row.id === 'lint').status).toBe('fail');
        expect(existsSync(join(physical, 'report/lint.stdout.log'))).toBe(true);
        expect(readJSON(join(physical, 'report/report.json')).verdict).toBe('incomplete');
        await treeStopped(tree, true);
      } finally {
        writeFileSync(join(treeDirectory, 'release'), 'cleanup');
        controller.abort();
        await checking;
      }
    },
    processTestTimeoutMs
  );

  itWithDevelopmentNode(
    'enforces a shorter explicit CLI time budget without claiming any timed-out check passed',
    () => {
      const project = cloneRepository();
      const result = cli(
        ['--timeout-ms', '1', '--output', join(project, 'outputs/timeout')],
        project
      );
      expect(result.status, result.stderr).toBe(1);
      const returned = JSON.parse(result.stdout);
      expect(returned.report_saved).toBe(true);
      expect(returned.report.timeout_ms).toBe(1);
      expect(returned.report.verdict).toBe('fail');
      expect(returned.report.summary).toEqual({ passed: 0, failed: 6, not_run: 4 });
      expect(
        returned.report.checks
          .filter((row) => row.process)
          .every(
            (row) => row.status === 'fail' && row.reason === 'timeout' && row.process.timed_out
          )
      ).toBe(true);
      expect(readJSON(returned.report_path)).toEqual(returned.report);
    },
    60000
  );

  it.each(['0', '-1', '300001', '1.5', 'invalid'])(
    'rejects an invalid CLI time budget %s before writing output',
    (budget) => {
      const output = join(workspace(), 'unused');
      const result = cli([`--timeout-ms=${budget}`, '--output', output]);
      expect(result.status).toBe(2);
      expect(JSON.parse(result.stderr).error).toContain('between 1 and 300000');
      expect(existsSync(output)).toBe(false);
    }
  );

  it.skipIf(process.platform === 'win32' || !hasDevelopmentNode)(
    'handles a real POSIX SIGINT through the CLI cancellation path',
    async () => {
      const project = cloneRepository();
      const treeDirectory = waitingLintConfiguration(project);
      const output = join(project, 'outputs/signal');
      const child = spawn(
        process.execPath,
        [join(project, 'scripts/check-development.mjs'), '--output', output],
        {
          cwd: project,
          stdio: ['ignore', 'pipe', 'pipe'],
        }
      );
      let stdout = '';
      child.stdout.on('data', (chunk) => {
        stdout += chunk;
      });
      const closed = new Promise((done) => child.on('close', (code) => done(code)));
      try {
        const tree = await treeReady(treeDirectory, treeStartupTimeoutMs);
        child.kill('SIGINT');
        expect(await closed).toBe(130);
        expect(JSON.parse(stdout).report.verdict).toBe('incomplete');
        await treeStopped(tree, true);
      } finally {
        if (child.exitCode === null) child.kill('SIGINT');
        await closed;
      }
    },
    processTestTimeoutMs
  );
});
