import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmdirSync,
  statSync,
  symlinkSync,
  truncateSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  supportsDevelopmentNode,
  verifyDevelopmentReport,
} from '../../scripts/check-development.mjs';
import { captureCodeSnapshot } from '../../src/core/code-snapshot.js';
import {
  cleanupWorkspaces,
  cloneRepository,
  put,
  readJSON,
  until,
  useDevelopmentFixtureLint,
  workspace,
} from '../helpers/development-cleanup-project.js';

afterAll(cleanupWorkspaces);
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const unsupportedDevelopmentNode = !supportsDevelopmentNode(process.version);
const describeSupported = describe.skipIf(unsupportedDevelopmentNode);
function cli(project, args) {
  return spawnSync(process.execPath, [join(project, 'scripts/check-development.mjs'), ...args], {
    cwd: project,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 180000,
    maxBuffer: 2 * 1024 * 1024,
  });
}
async function projectAPI() {
  const project = cloneRepository();
  const api = await import(pathToFileURL(join(project, 'scripts/check-development.mjs')).href);
  return { project, api };
}
function inventory(directory) {
  return Object.fromEntries(
    readdirSync(directory, { recursive: true })
      .filter((file) => statSync(join(directory, file)).isFile())
      .map((file) => {
        const full = join(directory, file);
        return [file, [hash(readFileSync(full)), statSync(full).mtimeMs]];
      })
  );
}
function mutationTest(project) {
  put(
    project,
    'tests/unit/binding-mutation.test.js',
    [
      "import { it, expect } from 'vitest';",
      "import { appendFileSync } from 'node:fs';",
      "it('changes tracked source after the quality commands', () => {",
      "  appendFileSync('README.md', '\\nBinding mutation.\\n');",
      '  expect(true).toBe(true);',
      '});',
      '',
    ].join('\n')
  );
}

describeSupported('bound development reports through real Git, processes and files', () => {
  let project;
  let api;
  let successful;
  let reportPath;
  beforeAll(async () => {
    ({ project, api } = await projectAPI());
    useDevelopmentFixtureLint(project);
    put(project, 'binding-untracked.txt', 'original untracked content\n');
    successful = await api.runDevelopmentChecks({
      node: process.execPath,
      output: join(workspace(), 'external-report'),
    });
    reportPath = successful.report_path;
    expect(successful.report.verdict, JSON.stringify(successful.report)).toBe('pass');
  }, 180000);
  function copyReport(change) {
    const target = join(workspace(), 'report-copy');
    cpSync(dirname(reportPath), target, { recursive: true });
    const report = readJSON(join(target, 'report.json'));
    change(report, target);
    writeFileSync(join(target, 'report.json'), JSON.stringify(report));
    return join(target, 'report.json');
  }
  it('binds a successful six-check report to unchanged tracked and untracked bytes', () => {
    expect(successful.exit_code).toBe(0);
    expect(successful.report.schema_version).toBe(2);
    expect(successful.report.summary).toEqual({ passed: 6, failed: 0, not_run: 4 });
    expect(successful.report.source_binding).toMatchObject({
      scope: 'worktree-no-spec-inputs',
      status: 'stable',
      error: null,
      before: captureCodeSnapshot(project),
      after: captureCodeSnapshot(project),
    });
  });
  it('revalidates twice without changing the report, logs, source or timestamps', async () => {
    const before = inventory(dirname(reportPath));
    const source = captureCodeSnapshot(project);
    expect(await api.verifyDevelopmentReport(reportPath)).toMatchObject({
      status: 'pass',
      exit_code: 0,
      errors: [],
      report_sha256: hash(readFileSync(reportPath)),
      selected_tests: [],
    });
    expect(await api.verifyDevelopmentReport(reportPath)).toMatchObject({
      status: 'pass',
      exit_code: 0,
    });
    expect(inventory(dirname(reportPath))).toEqual(before);
    expect(captureCodeSnapshot(project)).toEqual(source);
    expect(existsSync(join(project, '.loom'))).toBe(false);
  });
  it.each([
    'modified-tracked',
    'deleted-tracked',
    'new-untracked',
    'modified-untracked',
    'deleted-untracked',
  ])('detects %s source after a successful check without rewriting its verdict', async (kind) => {
    const file = join(
      project,
      kind.includes('tracked') && !kind.includes('untracked')
        ? 'README.md'
        : kind === 'new-untracked'
          ? 'new-binding-source.txt'
          : 'binding-untracked.txt'
    );
    const original = existsSync(file) ? readFileSync(file) : null;
    const beforeReport = readFileSync(reportPath);
    try {
      if (kind.startsWith('deleted')) unlinkSync(file);
      else writeFileSync(file, 'changed source\n');
      expect(await api.verifyDevelopmentReport(reportPath)).toMatchObject({
        status: 'stale',
        exit_code: 2,
      });
      expect(readFileSync(reportPath)).toEqual(beforeReport);
    } finally {
      if (original === null) unlinkSync(file);
      else writeFileSync(file, original);
    }
  });
  it('does not confuse ignored runtime outputs with a source change', async () => {
    put(project, 'outputs/unrelated-runtime.json', '{}\n');
    expect(await api.verifyDevelopmentReport(reportPath)).toMatchObject({
      status: 'pass',
      exit_code: 0,
    });
  });
  it.each(['changed', 'missing', 'directory', 'oversized'])(
    'rejects a %s log without rerunning commands',
    async (kind) => {
      const copied = copyReport((_report, directory) => {
        const file = join(directory, 'lint.stdout.log');
        if (kind === 'changed') appendFileSync(file, 'tampered');
        if (kind === 'missing') unlinkSync(file);
        if (kind === 'directory') {
          unlinkSync(file);
          mkdirSync(file);
        }
        if (kind === 'oversized') truncateSync(file, 10 * 1024 * 1024 + 1);
      });
      const before = inventory(dirname(reportPath));
      expect(await api.verifyDevelopmentReport(copied)).toMatchObject({
        status: 'invalid',
        exit_code: 2,
      });
      expect(inventory(dirname(reportPath))).toEqual(before);
    }
  );
  it('rejects a log path that escapes the report directory', async () => {
    const copied = copyReport((report) => {
      report.checks[0].process.stdout_file = '../outside.log';
    });
    expect(await api.verifyDevelopmentReport(copied)).toMatchObject({
      status: 'invalid',
      exit_code: 2,
    });
  });
  it('rejects a junction used in place of a log', async () => {
    const copied = copyReport((_report, directory) => {
      const file = join(directory, 'lint.stdout.log');
      unlinkSync(file);
      symlinkSync(project, file, process.platform === 'win32' ? 'junction' : 'dir');
    });
    expect(await api.verifyDevelopmentReport(copied)).toMatchObject({
      status: 'invalid',
      exit_code: 2,
    });
  });
  const changes = {
    'summary-only pass': (r) => {
      r.summary.passed = 100;
    },
    'missing check': (r) => {
      r.checks.shift();
    },
    'duplicate check': (r) => {
      r.checks[1].id = r.checks[0].id;
    },
    'missing process': (r) => {
      r.checks[0].process = null;
    },
    'different command': (r) => {
      r.checks[0].process.command = 'unrelated-node';
    },
    'different arguments': (r) => {
      r.checks[0].process.args = ['-e', ''];
    },
    'timeout disguised as pass': (r) => {
      r.checks[0].process.timed_out = true;
    },
    'signal disguised as pass': (r) => {
      r.checks[0].process.signal = 'SIGTERM';
    },
    'nonzero disguised as pass': (r) => {
      r.checks[0].process.exit_code = 1;
    },
    'missing selected tests': (r) => {
      r.selected_tests = ['tests/unit/not-run.test.js'];
    },
    'unrequested full acceptance': (r) => {
      r.checks[7].status = 'pass';
    },
    'unbound snapshot': (r) => {
      r.source_binding.before = null;
    },
    'changed snapshot disguised as stable': (r) => {
      r.source_binding.before.sha256 = '0'.repeat(64);
    },
    'invalid runtime': (r) => {
      r.preflight.runtime.version = 'v22.11.0';
    },
    'cancellation disguised as pass': (r) => {
      r.cancellation = { requested: true, reason: 'cancelled' };
    },
    'human attestation': (r) => {
      r.human_review = 'approved';
    },
    'invalid time ordering': (r) => {
      r.checks[0].process.finished_at = '1970-01-01T00:00:00Z';
    },
    'foreign repository': (r) => {
      r.root = workspace();
    },
  };
  it.each(Object.keys(changes))('rejects %s', async (name) => {
    const copied = copyReport(changes[name]);
    expect(await api.verifyDevelopmentReport(copied)).toMatchObject({
      status: 'invalid',
      exit_code: 2,
    });
  });
  it('keeps a legacy successful report unbound and byte-for-byte unchanged', async () => {
    const copied = copyReport((report) => {
      report.schema_version = 1;
      delete report.source_binding;
    });
    const before = inventory(dirname(copied));
    expect(await api.verifyDevelopmentReport(copied)).toMatchObject({
      status: 'unbound',
      exit_code: 2,
      errors: [],
    });
    expect(inventory(dirname(copied))).toEqual(before);
  });
  it('exposes the same read-only result through the real CLI', () => {
    const before = inventory(dirname(reportPath));
    const result = cli(project, ['--verify-report', reportPath]);
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ status: 'pass', exit_code: 0 });
    expect(inventory(dirname(reportPath))).toEqual(before);
  });
});

describeSupported('binding failures cannot become successful development checks', () => {
  it('keeps all seven successful command results but marks a source-changing run incomplete', async () => {
    const { project, api } = await projectAPI();
    useDevelopmentFixtureLint(project);
    mutationTest(project);
    const result = await api.runDevelopmentChecks({
      node: process.execPath,
      tests: ['tests/unit/binding-mutation.test.js'],
      output: join(project, 'outputs/mutating-report'),
    });
    expect(result.report.summary).toEqual({ passed: 7, failed: 0, not_run: 3 });
    expect(result.report.source_binding.status).toBe('changed');
    expect(result.report.verdict).toBe('incomplete');
    expect(result.exit_code).toBe(1);
    expect(readJSON(result.report_path)).toEqual(result.report);
    expect(await api.verifyDevelopmentReport(result.report_path)).toMatchObject({
      status: 'incomplete',
      exit_code: 2,
    });
  }, 180000);
  it('does not execute quality checks when HEAD cannot be captured', async () => {
    const { project, api } = await projectAPI();
    execFileSync('git', ['symbolic-ref', 'HEAD', 'refs/heads/no-initial-commit'], { cwd: project });
    const result = await api.runDevelopmentChecks({
      node: process.execPath,
      output: join(project, 'outputs/unbound'),
    });
    expect(result.exit_code).toBe(2);
    expect(result.report.verdict).toBe('incomplete');
    expect(result.report.source_binding).toMatchObject({
      status: 'unavailable',
      before: null,
      after: null,
    });
    expect(result.report.summary).toEqual({ passed: 0, failed: 0, not_run: 10 });
    expect(result.report.checks.every((row) => row.process === null)).toBe(true);
    expect(await api.verifyDevelopmentReport(result.report_path)).toMatchObject({
      status: 'incomplete',
      exit_code: 2,
    });
  }, 30000);
  it('keeps a completed failure distinct from a later cancellation during read-only verification', async () => {
    const { project, api } = await projectAPI();
    const output = join(project, 'outputs/cancel-after-failure');
    const controller = new AbortController();
    const checking = api.runDevelopmentChecks({
      node: process.execPath,
      output,
      timeoutMs: 100,
      signal: controller.signal,
    });
    try {
      await until(
        () =>
          existsSync(join(output, 'report.json')) &&
          readJSON(join(output, 'report.json')).checks[0].status === 'fail',
        60000
      );
      controller.abort('cancel after the first timeout');
      const result = await checking;
      expect(result.report.checks[0]).toMatchObject({ status: 'fail', reason: 'timeout' });
      expect(result.report.verdict).toBe('incomplete');
      expect(await api.verifyDevelopmentReport(result.report_path)).toMatchObject({
        status: 'incomplete',
        exit_code: 2,
        errors: [],
      });
    } finally {
      controller.abort();
      await checking;
    }
  }, 120000);
  it('does not claim success if the after-check snapshot becomes unavailable', async () => {
    const { project, api } = await projectAPI();
    useDevelopmentFixtureLint(project);
    put(
      project,
      'tests/unit/binding-head.test.js',
      [
        "import { it, expect } from 'vitest';",
        "import { execFileSync } from 'node:child_process';",
        "it('moves to an unborn branch after the checks', () => {",
        "  execFileSync('git', ['symbolic-ref', 'HEAD', 'refs/heads/empty-after-checks']);",
        '  expect(true).toBe(true);',
        '});',
        '',
      ].join('\n')
    );
    const result = await api.runDevelopmentChecks({
      node: process.execPath,
      tests: ['tests/unit/binding-head.test.js'],
      output: join(project, 'outputs/after-unavailable'),
    });
    expect(result.report.summary).toEqual({ passed: 7, failed: 0, not_run: 3 });
    expect(result.report.source_binding).toMatchObject({ status: 'unavailable', after: null });
    expect(result.report.source_binding.before).not.toBeNull();
    expect(result.report.verdict).toBe('incomplete');
    expect(result.exit_code).toBe(2);
    expect(await api.verifyDevelopmentReport(result.report_path)).toMatchObject({
      status: 'incomplete',
      exit_code: 2,
      errors: [],
    });
  }, 180000);
  it('rejects an unignored in-repository output before it is created', async () => {
    const { project, api } = await projectAPI();
    const output = join(project, 'source-report');
    await expect(api.runDevelopmentChecks({ node: process.execPath, output })).rejects.toThrow(
      'Git 忽略'
    );
    expect(existsSync(output)).toBe(false);
  });
  it('resolves an ignored output ancestor junction before allowing publication', async () => {
    const { project, api } = await projectAPI();
    const alias = join(project, 'outputs/source-link');
    symlinkSync(join(project, 'scripts'), alias, process.platform === 'win32' ? 'junction' : 'dir');
    const output = join(alias, 'new-report');
    await expect(api.runDevelopmentChecks({ node: process.execPath, output })).rejects.toThrow(
      'Git 忽略'
    );
    expect(existsSync(join(project, 'scripts/new-report'))).toBe(false);
  });
  it('rejects a new ignored directory containing deleted tracked source paths', async () => {
    const { project, api } = await projectAPI();
    put(project, 'outputs/tracked-report/report.json', 'tracked source bytes\n');
    execFileSync('git', ['add', '-f', 'outputs/tracked-report/report.json'], { cwd: project });
    execFileSync(
      'git',
      [
        '-c',
        'user.name=Development fixture',
        '-c',
        'user.email=fixture@example.invalid',
        'commit',
        '--quiet',
        '-m',
        'Tracked output fixture',
      ],
      { cwd: project }
    );
    unlinkSync(join(project, 'outputs/tracked-report/report.json'));
    rmdirSync(join(project, 'outputs/tracked-report'));
    const output = join(project, 'outputs/tracked-report');
    await expect(api.runDevelopmentChecks({ node: process.execPath, output })).rejects.toThrow(
      '已跟踪'
    );
    expect(existsSync(output)).toBe(false);
  });
  it('refuses a default temporary output redirected into a source directory', () => {
    const project = cloneRepository();
    const before = readdirSync(join(project, 'scripts')).sort();
    const result = spawnSync(process.execPath, [join(project, 'scripts/check-development.mjs')], {
      cwd: project,
      encoding: 'utf8',
      windowsHide: true,
      timeout: 30000,
      env: {
        ...process.env,
        TEMP: join(project, 'scripts'),
        TMP: join(project, 'scripts'),
        TMPDIR: join(project, 'scripts'),
      },
    });
    expect(result.status).toBe(2);
    expect(JSON.parse(result.stderr).error).toContain('Git 忽略');
    expect(readdirSync(join(project, 'scripts')).sort()).toEqual(before);
  });
  it('preserves a real failed run as failed when source and logs still match', async () => {
    const { project, api } = await projectAPI();
    const result = await api.runDevelopmentChecks({
      node: process.execPath,
      timeoutMs: 1,
      output: join(project, 'outputs/failed'),
    });
    expect(result.report.verdict).toBe('fail');
    expect(result.report.source_binding.status).toBe('stable');
    expect(await api.verifyDevelopmentReport(result.report_path)).toMatchObject({
      status: 'fail',
      exit_code: 1,
    });
  }, 60000);
});

describe('binding verification and CLI validation', () => {
  it('rejects mixed verification/execution options before creating output', () => {
    const parent = workspace();
    const output = join(parent, 'not-created');
    const reportPath = join(parent, 'report.json');
    const result = cli(cloneRepository(), ['--verify-report', reportPath, '--output', output]);
    expect(result.status).toBe(2);
    expect(JSON.parse(result.stderr).error).toContain('不能和执行选项混用');
    expect(existsSync(output)).toBe(false);
  });
  it('does not require a legacy report to belong to the current worktree', async () => {
    const file = join(workspace(), 'legacy.json');
    const before = JSON.stringify({
      schema_version: 1,
      scope: 'repository-development-checks-not-complete-acceptance',
      root: 'historical-worktree-no-longer-present',
      verdict: 'pass',
    });
    writeFileSync(file, before);
    expect(await verifyDevelopmentReport(file)).toMatchObject({ status: 'unbound', exit_code: 2 });
    expect(readFileSync(file, 'utf8')).toBe(before);
  });
  it.each(['null', '[]', '{}', '{"schema_version":99}', 'not JSON'])(
    'returns a nonzero invalid result for malformed report %s',
    async (text) => {
      const file = join(workspace(), 'bad.json');
      writeFileSync(file, text);
      expect(await verifyDevelopmentReport(file)).toMatchObject({
        status: 'invalid',
        exit_code: 2,
      });
      expect(readFileSync(file, 'utf8')).toBe(text);
    }
  );
  it('returns a nonzero result for an unavailable report', async () => {
    expect(await verifyDevelopmentReport(join(workspace(), 'missing.json'))).toMatchObject({
      status: 'invalid',
      exit_code: 2,
    });
  });
  it('rejects a report larger than the read limit', async () => {
    const file = join(workspace(), 'large.json');
    writeFileSync(file, '{}');
    truncateSync(file, 1024 * 1024 + 1);
    expect(await verifyDevelopmentReport(file)).toMatchObject({ status: 'invalid', exit_code: 2 });
  });
});
