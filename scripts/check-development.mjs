#!/usr/bin/env node
// @ts-check
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  closeSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual, parseArgs } from 'node:util';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const developmentNodeRange = '^22.13.0 || >=24.0.0 (stable releases)';
const qualityChecks = [
  { id: 'lint', args: ['scripts/check-lint.mjs'] },
  { id: 'format', args: ['scripts/check-format.mjs'] },
  { id: 'typecheck', args: ['node_modules/typescript/bin/tsc', '-p', 'tsconfig.quality.json'] },
  { id: 'dependencies', args: ['scripts/check-dependencies.mjs'] },
  { id: 'guidance', args: ['scripts/check-guidance.mjs'] },
  { id: 'generated', args: ['scripts/generate-incremental.mjs', '--check'] },
];

/** Repository development policy, not a general semver engine evaluator.
 * @param {string} version
 */
export function supportsDevelopmentNode(version) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(version);
  if (!match) return false;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  return (major === 22 && minor >= 13) || major >= 24;
}

/** Resolve exact files, never Vitest substring filters or caller-supplied flags.
 * @param {string[]} files
 */
export function resolveDevelopmentTests(files) {
  if (!files.length) return [];
  if (!lstatSync(join(root, 'tests')).isDirectory()) throw new Error('仓库 tests/ 必须是普通目录');
  const testsRoot = realpathSync(join(root, 'tests'));
  return [
    ...new Set(
      files.map((file) => {
        if (!file || /[\0\r\n*?{}[\]!]/.test(file) || file.startsWith('-'))
          throw new Error(`测试必须是明确的文件路径：${file}`);
        const path = resolve(root, file);
        if (!lstatSync(path).isFile()) throw new Error(`不是普通测试文件：${file}`);
        const rel = relative(testsRoot, realpathSync(path));
        if (
          isAbsolute(rel) ||
          rel === '..' ||
          rel.startsWith(`..${sep}`) ||
          !/\.(?:test|spec)\.[cm]?[jt]sx?$/.test(rel)
        )
          throw new Error(`测试必须位于仓库 tests/ 内：${file}`);
        return relative(root, path).split(sep).join('/');
      })
    ),
  ];
}

/** Probe without loading development dependencies on an unsupported runtime.
 * @param {string} node @param {boolean} withTests @param {AbortSignal|undefined} signal
 */
function preflight(node, withTests, signal) {
  if (signal?.aborted)
    return {
      status: 'not_run',
      required_node: developmentNodeRange,
      runtime: null,
      probe: null,
      errors: /** @type {string[]} */ ([]),
    };
  const args = ['-p', 'JSON.stringify({version:process.version,executable:process.execPath})'];
  const probe = spawnSync(node, args, {
    cwd: root,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 10000,
    maxBuffer: 64 * 1024,
  });
  /** @type {string[]} */
  const errors = [];
  /** @type {{version:string,executable:string}|null} */
  let runtime = null;
  try {
    if (probe.error || probe.status !== 0 || probe.signal)
      throw new Error(
        probe.error?.message || `Node probe exit=${probe.status}, signal=${probe.signal}`
      );
    runtime = JSON.parse(probe.stdout);
    if (!runtime || !supportsDevelopmentNode(runtime.version))
      throw new Error(
        `开发 Node 不受支持：${runtime?.version ?? 'unknown'}；需要 ${developmentNodeRange}`
      );
    if (typeof runtime.executable !== 'string') throw new Error('Node probe 缺少执行路径');
    const require = createRequire(join(root, 'package.json'));
    for (const name of [
      'eslint',
      '@eslint/js',
      'globals',
      'prettier',
      'typescript',
      'ajv',
      'js-yaml',
      'commander',
      ...(withTests ? ['vitest/node'] : []),
    ])
      require.resolve(name);
    for (const file of [
      ...qualityChecks.map((check) => check.args[0]),
      'scripts/lib/development-runtime.mjs',
      ...(withTests ? ['scripts/lib/development-tests.mjs'] : []),
    ]) {
      if (!lstatSync(join(root, file)).isFile()) throw new Error(`缺少检查入口：${file}`);
    }
  } catch (error) {
    errors.push(error instanceof Error ? error.message : String(error));
  }
  return {
    status: errors.length ? 'fail' : 'pass',
    required_node: developmentNodeRange,
    runtime,
    probe: {
      command: node,
      args,
      exit_code: probe.status,
      signal: probe.signal,
      stdout: probe.stdout ?? '',
      stderr: probe.stderr ?? '',
      error: probe.error?.message ?? null,
    },
    errors,
  };
}

/** @typedef {import('../src/core/benchmark-contracts.js').BenchmarkProcessResult} ProcessResult */
/** @typedef {import('../src/core/code-snapshot.js').CodeSnapshot} CodeSnapshot */
/** @typedef {{id:string,status:'pass'|'fail'|'not_run',reason:string|null,process:ProcessResult|null}} CheckRow */

/** @param {string} directory */
function validateOutputDirectory(directory) {
  const physical = join(realpathSync(dirname(directory)), basename(directory));
  const within = relative(realpathSync(root), physical);
  if (within === '' || (!isAbsolute(within) && within !== '..' && !within.startsWith(`..${sep}`))) {
    const ignored = spawnSync(
      'git',
      ['check-ignore', '--quiet', '--no-index', '--', `${within.split(sep).join('/')}/`],
      {
        cwd: root,
        windowsHide: true,
        timeout: 10000,
      }
    );
    if (ignored.error || ignored.status !== 0)
      throw new Error('仓库内报告目录必须被 Git 忽略；请选择 outputs/ 下的新目录或仓库外目录');
    const tracked = spawnSync('git', ['ls-files', '-z', '--', `${within.split(sep).join('/')}/`], {
      cwd: root,
      windowsHide: true,
      timeout: 10000,
      maxBuffer: 1024 * 1024,
    });
    if (tracked.error || tracked.status !== 0 || tracked.stdout.length)
      throw new Error('报告目录不能包含已跟踪的源码路径，即使它们当前已删除或位于忽略目录');
  }
}

/** @param {{args:string[]}} check */
function checkArguments(check) {
  return [
    '--import',
    pathToFileURL(join(root, 'scripts/lib/development-runtime.mjs')).href,
    ...check.args,
  ];
}

/** @param {string} directory @param {unknown} report */
function publishReport(directory, report) {
  const target = join(directory, 'report.json');
  if (existsSync(target) && (!lstatSync(target).isFile() || lstatSync(target).isSymbolicLink()))
    throw new Error('Report target must be a regular file');
  const pending = join(directory, `report.${randomUUID()}.tmp`);
  try {
    writeFileSync(pending, `${JSON.stringify(report, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    renameSync(pending, target);
  } finally {
    try {
      unlinkSync(pending);
    } catch {
      /* A temporary file is never an authoritative report. */
    }
  }
}

/** @param {CheckRow[]} checks */
function summarize(checks) {
  return {
    passed: checks.filter((row) => row.status === 'pass').length,
    failed: checks.filter((row) => row.status === 'fail').length,
    not_run: checks.filter((row) => row.status === 'not_run').length,
  };
}

/** @param {ProcessResult} result */
function failureReason(result) {
  if (result.timed_out) return 'timeout';
  if (result.output_limited) return 'output_limit';
  if (result.error) return 'execution_error';
  if (result.signal) return 'signal';
  return result.exit_code === 0 ? null : 'check_failed';
}

/** @param {string} selectedNode @param {string[]} selectedTests
 * @param {number} timeoutMs @param {AbortSignal|undefined} signal
 */
function createDevelopmentReport(selectedNode, selectedTests, timeoutMs, signal) {
  /** @type {CheckRow[]} */
  const checks = [
    ...qualityChecks.map(({ id }) => ({
      id,
      status: /** @type {const} */ ('not_run'),
      reason: 'pending',
      process: null,
    })),
    {
      id: 'tests',
      status: 'not_run',
      reason: selectedTests.length ? 'pending' : 'not_requested',
      process: null,
    },
    ...['full-suite', 'security-audit', 'model-evaluation'].map((id) => ({
      id,
      status: /** @type {const} */ ('not_run'),
      reason: 'not_requested',
      process: null,
    })),
  ];
  return {
    schema_version: 2,
    scope: 'repository-development-checks-not-complete-acceptance',
    verdict: 'incomplete',
    started_at: new Date().toISOString(),
    finished_at: /** @type {string|null} */ (null),
    root,
    controller_node: { version: process.version, executable: process.execPath },
    selected_tests: selectedTests,
    preflight: preflight(selectedNode, selectedTests.length > 0, signal),
    timeout_ms: timeoutMs,
    cancellation: { requested: false, reason: /** @type {string|null} */ (null) },
    errors: /** @type {string[]} */ ([]),
    source_binding: {
      scope: 'worktree-no-spec-inputs',
      status: /** @type {'not_captured'|'captured'|'stable'|'changed'|'unavailable'} */ (
        'not_captured'
      ),
      before: /** @type {CodeSnapshot|null} */ (null),
      after: /** @type {CodeSnapshot|null} */ (null),
      error: /** @type {string|null} */ (null),
    },
    checks,
    human_review: 'not_assessed',
    summary: summarize(checks),
  };
}

/** @typedef {ReturnType<typeof createDevelopmentReport>} DevelopmentReport */

/** @param {DevelopmentReport} report @param {'before'|'after'} phase */
async function captureDevelopmentBinding(report, phase) {
  if (phase === 'before' && report.preflight.status !== 'pass') return;
  if (phase === 'after' && !report.source_binding.before) return;
  try {
    const { captureCodeSnapshot } = await import('../src/core/code-snapshot.js');
    report.source_binding[phase] = captureCodeSnapshot(root);
    report.source_binding.status =
      phase === 'before'
        ? 'captured'
        : isDeepStrictEqual(report.source_binding.before, report.source_binding.after)
          ? 'stable'
          : 'changed';
  } catch (error) {
    report.source_binding.status = 'unavailable';
    report.source_binding.error = error instanceof Error ? error.message : String(error);
  }
}

/** @param {DevelopmentReport} report @param {string} directory @param {string} selectedNode
 * @param {number} timeoutMs @param {AbortSignal|undefined} signal
 */
async function executeDevelopmentChecks(report, directory, selectedNode, timeoutMs, signal) {
  if (signal?.aborted) return;
  const { checks, selected_tests: selectedTests } = report;
  if (report.preflight.status === 'pass' && report.source_binding.status !== 'captured') {
    for (const row of checks) if (row.reason === 'pending') row.reason = 'source_binding_error';
    return;
  }
  let recorder = null;
  if (report.preflight.status === 'pass') {
    try {
      recorder = await import('../src/core/benchmark-process.js');
    } catch (error) {
      report.preflight.status = 'fail';
      report.preflight.errors.push(error instanceof Error ? error.message : String(error));
    }
  }
  if (!recorder) {
    for (const row of checks) if (row.reason === 'pending') row.reason = 'environment_error';
  } else {
    const commands = [
      ...qualityChecks,
      ...(selectedTests.length
        ? [{ id: 'tests', args: ['scripts/lib/development-tests.mjs', ...selectedTests] }]
        : []),
    ];
    for (const check of commands) {
      if (signal?.aborted) break;
      const row = checks.find((row) => row.id === check.id);
      if (!row) throw new Error(`Missing check row: ${check.id}`);
      try {
        const result = await recorder.recordBenchmarkProcess({
          directory,
          prefix: check.id,
          command: selectedNode,
          args: checkArguments(check),
          cwd: root,
          timeoutMs,
          signal,
        });
        row.process = result;
        row.status = recorder.benchmarkProcessPassed(result) ? 'pass' : 'fail';
        row.reason = signal?.aborted && row.status === 'fail' ? 'cancelled' : failureReason(result);
      } catch (error) {
        row.status = 'fail';
        row.reason = `execution_error: ${error instanceof Error ? error.message : String(error)}`;
      }
      report.summary = summarize(checks);
      publishReport(directory, report);
    }
  }
}

/** @param {DevelopmentReport} report @param {AbortSignal|undefined} signal */
function finishReport(report, signal) {
  const cancelled = signal?.aborted === true;
  const reason = signal?.reason;
  const cancellationReason =
    typeof reason === 'string' ? reason : reason instanceof Error ? reason.message : 'cancelled';
  report.cancellation = {
    requested: cancelled,
    reason: cancelled ? cancellationReason.slice(0, 512) : null,
  };
  if (cancelled) {
    report.verdict = 'incomplete';
    for (const row of report.checks) if (row.reason === 'pending') row.reason = 'cancelled';
  } else if (report.preflight.status !== 'pass') report.verdict = 'environment_error';
  else if (report.source_binding.status !== 'stable') report.verdict = 'incomplete';
  else report.verdict = report.checks.some((row) => row.status === 'fail') ? 'fail' : 'pass';
  report.finished_at = new Date().toISOString();
  report.summary = summarize(report.checks);
}

/** @param {string|undefined} output @param {DevelopmentReport} report @param {AbortSignal|undefined} signal */
function createOutputDirectory(output, report, signal) {
  const directory = output ? resolve(output) : join(tmpdir(), `loom-development-${randomUUID()}`);
  if (report.preflight.status === 'pass' && !signal?.aborted) validateOutputDirectory(directory);
  mkdirSync(directory);
  return directory;
}

/** @param {DevelopmentReport} report @param {AbortSignal|undefined} signal */
function developmentExitCode(report, signal) {
  if (report.cancellation.requested) return signal?.reason === 'SIGTERM' ? 143 : 130;
  if (report.verdict === 'pass') return 0;
  if (report.verdict === 'environment_error' || report.source_binding.status === 'unavailable')
    return 2;
  return 1;
}

/** Check-only repository entry; no shell, fix, lifecycle hook or model command.
 * @param {{node?:string,tests?:string[],output?:string,timeoutMs?:number,signal?:AbortSignal}} options
 */
export async function runDevelopmentChecks({
  node = process.execPath,
  tests = [],
  output,
  timeoutMs = 300000,
  signal,
} = {}) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 300000)
    throw new Error('timeoutMs must be an integer between 1 and 300000');
  const selectedTests = resolveDevelopmentTests(tests);
  const selectedNode = resolve(node);
  const report = createDevelopmentReport(selectedNode, selectedTests, timeoutMs, signal);
  // Never exclude arbitrary source paths just to make report publication hash-stable.
  const directory = createOutputDirectory(output, report, signal);
  const reportPath = join(directory, 'report.json');
  try {
    if (!signal?.aborted) await captureDevelopmentBinding(report, 'before');
    publishReport(directory, report);
    await executeDevelopmentChecks(report, directory, selectedNode, timeoutMs, signal);
    await captureDevelopmentBinding(report, 'after');
    finishReport(report, signal);
    publishReport(directory, report);
  } catch (error) {
    await captureDevelopmentBinding(report, 'after');
    finishReport(report, signal);
    report.verdict = 'incomplete';
    report.finished_at = new Date().toISOString();
    report.errors.push(error instanceof Error ? error.message : String(error));
    for (const row of report.checks) if (row.reason === 'pending') row.reason = 'report_error';
    report.summary = summarize(report.checks);
    /** @type {string|null} */
    let recoveryPath;
    try {
      recoveryPath = join(directory, `recovery-${randomUUID()}.json`);
      writeFileSync(recoveryPath, `${JSON.stringify(report, null, 2)}\n`, {
        flag: 'wx',
        mode: 0o600,
      });
    } catch (failure) {
      recoveryPath = null;
      report.errors.push(
        `Recovery write failed: ${failure instanceof Error ? failure.message : String(failure)}`
      );
    }
    return {
      report,
      report_path: reportPath,
      report_saved: false,
      recovery_path: recoveryPath,
      exit_code: 2,
    };
  }
  return {
    report,
    report_path: reportPath,
    report_saved: true,
    recovery_path: null,
    exit_code: developmentExitCode(report, signal),
  };
}

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function object(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** @param {unknown} value */
function digest(value) {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}

/** @param {unknown} value */
function snapshotShape(value) {
  return (
    object(value) &&
    value.algorithm === 'git-worktree-sha256-v1' &&
    digest(value.sha256) &&
    typeof value.git_commit === 'string' &&
    /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value.git_commit) &&
    typeof value.file_count === 'number' &&
    Number.isSafeInteger(value.file_count) &&
    value.file_count >= 0 &&
    value.input_count === 0
  );
}

/** @param {unknown} value */
function processShape(value) {
  return (
    object(value) &&
    ['command', 'cwd', 'started_at', 'finished_at', 'stdout_file', 'stderr_file'].every(
      (key) => typeof value[key] === 'string'
    ) &&
    ['stdin_sha256', 'stdout_sha256', 'stderr_sha256'].every((key) => digest(value[key])) &&
    Array.isArray(value.args) &&
    value.args.every((arg) => typeof arg === 'string') &&
    (value.exit_code === null ||
      (typeof value.exit_code === 'number' && Number.isSafeInteger(value.exit_code))) &&
    (value.signal === null || typeof value.signal === 'string') &&
    (value.error === null || typeof value.error === 'string') &&
    typeof value.timed_out === 'boolean' &&
    typeof value.output_limited === 'boolean' &&
    typeof value.duration_ms === 'number' &&
    Number.isFinite(value.duration_ms) &&
    value.duration_ms >= 0
  );
}

/** @param {Record<string, unknown>} value */
function reportHeaderShape(value) {
  return (
    value.schema_version === 2 &&
    value.scope === 'repository-development-checks-not-complete-acceptance' &&
    value.human_review === 'not_assessed' &&
    typeof value.root === 'string' &&
    isAbsolute(value.root) &&
    ['pass', 'fail', 'incomplete', 'environment_error'].includes(String(value.verdict)) &&
    typeof value.started_at === 'string' &&
    Number.isFinite(Date.parse(value.started_at)) &&
    (value.finished_at === null ||
      (typeof value.finished_at === 'string' &&
        Number.isFinite(Date.parse(value.finished_at)) &&
        Date.parse(value.finished_at) >= Date.parse(value.started_at))) &&
    typeof value.timeout_ms === 'number' &&
    Number.isSafeInteger(value.timeout_ms) &&
    value.timeout_ms >= 1 &&
    value.timeout_ms <= 300000
  );
}

/** @param {unknown} value */
function selectedTestsShape(value) {
  return (
    Array.isArray(value) &&
    value.every(
      (file) =>
        typeof file === 'string' &&
        /^tests\/.+\.(?:test|spec)\.[cm]?[jt]sx?$/.test(file) &&
        !/[\0\r\n\\*?{}[\]!]/.test(file) &&
        !file.split('/').some((part) => part === '..' || part === '.' || part === '')
    ) &&
    new Set(value).size === value.length
  );
}

/** @param {Record<string, unknown>} value */
function reportStateShape(value) {
  return (
    Array.isArray(value.errors) &&
    value.errors.every((item) => typeof item === 'string') &&
    object(value.cancellation) &&
    typeof value.cancellation.requested === 'boolean' &&
    (value.cancellation.requested
      ? typeof value.cancellation.reason === 'string'
      : value.cancellation.reason === null) &&
    object(value.preflight) &&
    ['pass', 'fail', 'not_run'].includes(String(value.preflight.status)) &&
    Array.isArray(value.preflight.errors) &&
    value.preflight.errors.every((error) => typeof error === 'string') &&
    object(value.summary)
  );
}

/** Validate consumed fields before treating parsed JSON as a development report.
 * @param {Record<string, unknown>} value @returns {value is DevelopmentReport}
 */
function reportShape(value) {
  if (
    !reportHeaderShape(value) ||
    !selectedTestsShape(value.selected_tests) ||
    !reportStateShape(value) ||
    !object(value.source_binding)
  )
    return false;
  const binding = value.source_binding;
  return (
    binding.scope === 'worktree-no-spec-inputs' &&
    ['not_captured', 'captured', 'stable', 'changed', 'unavailable'].includes(
      String(binding.status)
    ) &&
    (binding.before === null || snapshotShape(binding.before)) &&
    (binding.after === null || snapshotShape(binding.after)) &&
    (binding.error === null || typeof binding.error === 'string') &&
    Array.isArray(value.checks) &&
    value.checks.every(
      (row) =>
        object(row) &&
        typeof row.id === 'string' &&
        ['pass', 'fail', 'not_run'].includes(String(row.status)) &&
        (row.reason === null || typeof row.reason === 'string') &&
        (row.process === null || processShape(row.process))
    )
  );
}

/** @param {DevelopmentReport} report */
function verifyPreflight(report) {
  if (report.preflight.status !== 'pass') return;
  const { runtime, probe } = report.preflight;
  if (
    !runtime ||
    !probe ||
    !supportsDevelopmentNode(runtime.version) ||
    typeof runtime.executable !== 'string' ||
    !isAbsolute(probe.command) ||
    probe.exit_code !== 0 ||
    probe.signal !== null ||
    probe.error !== null ||
    report.preflight.errors.length ||
    !isDeepStrictEqual(JSON.parse(probe.stdout), runtime)
  )
    throw new Error('运行时预检不一致');
}

/** @param {DevelopmentReport} report @param {ProcessResult} recorded */
function processTimesMatch(report, recorded) {
  const started = Date.parse(recorded.started_at);
  const finished = Date.parse(recorded.finished_at);
  return (
    Number.isFinite(started) &&
    Number.isFinite(finished) &&
    started >= Date.parse(report.started_at) &&
    finished >= started &&
    (report.finished_at === null || finished <= Date.parse(report.finished_at))
  );
}

/** @param {DevelopmentReport} report @param {CheckRow} row
 * @param {{args:string[]}} command @param {(result:ProcessResult)=>boolean} passed */
function verifyRecordedCheck(report, row, command, passed) {
  const recorded = row.process;
  if (!recorded) throw new Error(`检查缺少进程记录：${row.id}`);
  const reasonMatches =
    row.reason === 'cancelled'
      ? report.cancellation.requested && row.status === 'fail'
      : row.reason === failureReason(recorded);
  if (
    report.preflight.status !== 'pass' ||
    recorded.command !== report.preflight.probe?.command ||
    recorded.cwd !== report.root ||
    !isDeepStrictEqual(recorded.args, checkArguments(command)) ||
    recorded.stdin_sha256 !== createHash('sha256').update('').digest('hex') ||
    row.status !== (passed(recorded) ? 'pass' : 'fail') ||
    !reasonMatches ||
    !processTimesMatch(report, recorded)
  )
    throw new Error(`进程记录与检查声明不一致：${row.id}`);
}

/** @param {CheckRow} row @param {string} directory */
function verifyCheckLogs(row, directory) {
  if (!row.process) return;
  let totalBytes = 0;
  for (const stream of /** @type {const} */ (['stdout', 'stderr'])) {
    const file = row.process[`${stream}_file`];
    if (file !== `${row.id}.${stream}.log`) throw new Error(`日志路径无效：${row.id}`);
    const bytes = readBoundedRegularFile(join(directory, file), 10 * 1024 * 1024);
    totalBytes += bytes.length;
    if (createHash('sha256').update(bytes).digest('hex') !== row.process[`${stream}_sha256`])
      throw new Error(`日志摘要不一致：${file}`);
  }
  if (totalBytes > 10 * 1024 * 1024) throw new Error(`日志合计超过上限：${row.id}`);
}

/** @param {DevelopmentReport} report @param {string} directory
 * @param {(result:ProcessResult)=>boolean} passed */
function verifyCheckDeclarations(report, directory, passed) {
  const ids = [
    ...qualityChecks.map((check) => check.id),
    'tests',
    'full-suite',
    'security-audit',
    'model-evaluation',
  ];
  if (
    !isDeepStrictEqual(
      report.checks.map((row) => row.id),
      ids
    ) ||
    !isDeepStrictEqual(report.summary, summarize(report.checks))
  )
    throw new Error('检查清单或汇总不一致');
  for (const row of report.checks) {
    const command =
      qualityChecks.find((check) => check.id === row.id) ??
      (row.id === 'tests' && report.selected_tests.length
        ? { args: ['scripts/lib/development-tests.mjs', ...report.selected_tests] }
        : null);
    if (!command) {
      if (row.status !== 'not_run' || row.reason !== 'not_requested' || row.process !== null)
        throw new Error(`未请求的检查存在执行声明：${row.id}`);
    } else if (row.process === null) {
      if (
        row.status === 'pass' ||
        (row.status === 'not_run' && row.reason === null) ||
        (row.status === 'fail' && !row.reason?.startsWith('execution_error:'))
      )
        throw new Error(`检查缺少进程记录：${row.id}`);
    } else {
      verifyRecordedCheck(report, row, command, passed);
      verifyCheckLogs(row, directory);
    }
  }
}

/** @param {DevelopmentReport} report */
function completedReportVerdict(report) {
  const requested = report.checks.filter(
    (row) =>
      qualityChecks.some((check) => check.id === row.id) ||
      (row.id === 'tests' && report.selected_tests.length)
  );
  if (
    !report.finished_at ||
    report.cancellation.requested ||
    report.errors.length ||
    report.preflight.status !== 'pass' ||
    requested.some((row) => row.status === 'not_run')
  ) {
    if (report.verdict === 'pass') throw new Error('未完成的检查声称通过');
    return 'incomplete';
  }
  const verdict = requested.some((row) => row.status === 'fail') ? 'fail' : 'pass';
  if (report.verdict !== verdict) throw new Error('报告判定与实际检查不一致');
  return verdict;
}

/** Read at most limit+1 bytes, rejecting links, directories and oversized files.
 * @param {string} file @param {number} limit
 */
export function readBoundedRegularFile(file, limit) {
  const entry = lstatSync(file);
  if (!entry.isFile() || entry.isSymbolicLink()) throw new Error('不是普通非链接文件');
  const fd = openSync(file, 'r');
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.dev !== entry.dev || stat.ino !== entry.ino || stat.size > limit)
      throw new Error('文件已改变或超过读取上限');
    const bytes = Buffer.alloc(Math.min(stat.size, limit) + 1);
    let length = 0;
    while (length < bytes.length) {
      const count = readSync(fd, bytes, length, bytes.length - length, null);
      if (count === 0) break;
      length += count;
    }
    if (length !== stat.size) throw new Error('读取期间文件大小已改变');
    return bytes.subarray(0, length);
  } finally {
    closeSync(fd);
  }
}

/** Read-only integrity/current-source check, not execution attestation.
 * @param {string} reportPath
 */
export async function verifyDevelopmentReport(reportPath) {
  /** @type {{status:string,exit_code:number,report_path:string,report_sha256:string|null,
   * selected_tests:string[],errors:string[],authority:string}} */
  const result = {
    status: 'invalid',
    exit_code: 2,
    report_path: resolve(reportPath),
    report_sha256: null,
    selected_tests: [],
    errors: [],
    authority: 'local-integrity-not-independent-attestation',
  };
  try {
    const bytes = readBoundedRegularFile(result.report_path, 1024 * 1024);
    result.report_sha256 = createHash('sha256').update(bytes).digest('hex');
    const value = /** @type {unknown} */ (JSON.parse(bytes.toString('utf8')));
    if (
      object(value) &&
      value.schema_version === 1 &&
      value.scope === 'repository-development-checks-not-complete-acceptance'
    ) {
      result.status = 'unbound';
      return result;
    }
    if (!object(value) || !reportShape(value)) throw new Error('开发报告结构或版本无效');
    const report = value;
    if (realpathSync(report.root) !== realpathSync(root)) throw new Error('报告不属于当前仓库');
    verifyPreflight(report);
    const { benchmarkProcessPassed } = await import('../src/core/benchmark-process.js');
    verifyCheckDeclarations(report, dirname(result.report_path), benchmarkProcessPassed);
    const binding = report.source_binding;
    if (
      binding.status !== 'stable' ||
      !binding.before ||
      !binding.after ||
      !isDeepStrictEqual(binding.before, binding.after)
    ) {
      if (report.verdict === 'pass' || report.verdict === 'fail')
        throw new Error('未稳定绑定的报告声称已完成');
      result.status = 'incomplete';
      return result;
    }
    if (binding.error !== null) throw new Error('稳定绑定包含错误');
    const { captureCodeSnapshot } = await import('../src/core/code-snapshot.js');
    if (!isDeepStrictEqual(captureCodeSnapshot(root), binding.after)) {
      result.status = 'stale';
      return result;
    }
    result.status = completedReportVerdict(report);
    if (result.status === 'pass') result.selected_tests = [...report.selected_tests];
    result.exit_code = result.status === 'pass' ? 0 : result.status === 'fail' ? 1 : 2;
  } catch (error) {
    result.errors.push(error instanceof Error ? error.message : String(error));
  }
  return result;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { values } = parseArgs({
      options: {
        node: { type: 'string' },
        test: { type: 'string', multiple: true },
        output: { type: 'string' },
        'timeout-ms': { type: 'string' },
        'verify-report': { type: 'string' },
        help: { type: 'boolean', default: false },
      },
    });
    if (values.help) {
      console.log(
        '用法：node scripts/check-development.mjs [--node <已有 Node 路径>] [--test <测试文件>]... [--output <新目录>] [--timeout-ms <1..300000>]\n只读复核：node scripts/check-development.mjs --verify-report <report.json>\n默认运行六项开发检查并绑定工作区版本；测试需明确指定。退出码：0 所选范围通过且版本匹配；1 检查失败或运行期间版本变化；2 环境、准备、报告错误或复核不能通过；130 取消（SIGTERM 为 143）。默认报告写入系统临时新目录。'
      );
    } else if (values['verify-report'] !== undefined) {
      if (
        ['node', 'test', 'output', 'timeout-ms'].some(
          (key) => values[/** @type {keyof typeof values} */ (key)] !== undefined
        )
      )
        throw new Error('--verify-report 不能和执行选项混用');
      const result = await verifyDevelopmentReport(values['verify-report']);
      console.log(JSON.stringify(result, null, 2));
      process.exitCode = result.exit_code;
    } else {
      const controller = new AbortController();
      /** @type {NodeJS.Signals[]} */
      const signals =
        process.platform === 'win32' ? ['SIGINT', 'SIGTERM', 'SIGBREAK'] : ['SIGINT', 'SIGTERM'];
      const handlers = signals.map((signal) => {
        const handler = () => controller.abort(signal);
        process.on(signal, handler);
        return { signal, handler };
      });
      try {
        const result = await runDevelopmentChecks({
          node: values.node,
          tests: values.test,
          output: values.output,
          timeoutMs: values['timeout-ms'] === undefined ? 300000 : Number(values['timeout-ms']),
          signal: controller.signal,
        });
        console.log(JSON.stringify(result, null, 2));
        process.exitCode = result.exit_code;
      } finally {
        for (const { signal, handler } of handlers) process.removeListener(signal, handler);
      }
    }
  } catch (error) {
    console.error(
      JSON.stringify({
        verdict: 'setup_error',
        error: error instanceof Error ? error.message : String(error),
        exit_code: 2,
      })
    );
    process.exitCode = 2;
  }
}
