import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { loadBenchmarkSandbox } from '../../src/core/benchmark-sandbox.js';
import { benchmarkHash } from '../../src/core/benchmark-corpus.js';
import {
  benchmarkProcessPassed,
  recordBenchmarkProcess,
} from '../../src/core/benchmark-process.js';
import {
  applyBenchmarkReference,
  prepareBenchmark,
  readPreparedBenchmark,
} from '../../src/core/benchmark-workspace.js';
import {
  gradeBenchmark,
  runBenchmarkControls,
  validateBenchmarkGrade,
} from '../../src/core/benchmark-runner.js';

const [selectedSpec, sandboxFile] = process.argv.slice(2);
if (!selectedSpec || !sandboxFile)
  throw new Error('Pass an existing spec and explicit project-relative Docker grading declaration');
const projectRoot = process.cwd();
const specDir = resolve(selectedSpec);
const context = { projectRoot, specDir };
const output = join(specDir, `evidence/docker-acceptance-${randomUUID()}`);
mkdirSync(output, { recursive: true });
const save = (file, value) => writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
const prepared = prepareBenchmark({ ...context, taskId: 'DEV-001' });
const config = loadBenchmarkSandbox(projectRoot, sandboxFile, prepared.workspace).config;
const references = [];
const tampering = [];
let failure;
let sentinelId;
let controls;
const sentinelLabel = randomUUID();
async function native(prefix, args) {
  return recordBenchmarkProcess({
    directory: output,
    prefix,
    command: config.command,
    args: ['--context', config.context, ...args],
    cwd: projectRoot,
    timeoutMs: 30000,
  });
}
function stdout(record, root = output) {
  return readFileSync(join(root, record.stdout_file), 'utf8').trim();
}
async function grade(runId, extra = {}) {
  const result = await gradeBenchmark({ ...context, runId, sandboxFile, ...extra });
  references.push({ run_id: runId, verdict: result.grade.verdict });
  return result;
}
try {
  const sentinel = await native('unrelated-create', [
    'create',
    '--pull',
    'never',
    '--name',
    `loom-grade-keep-${sentinelLabel}`,
    '--label',
    `loom.benchmark.probe=${sentinelLabel}`,
    '--network',
    'none',
    '--entrypoint',
    'node',
    config.image,
    '-e',
    'process.exit(0)',
  ]);
  assert.ok(benchmarkProcessPassed(sentinel));
  sentinelId = stdout(sentinel);
  assert.match(sentinelId, /^[a-f0-9]{64}$/);
  const bad = await grade(prepared.run_id);
  assert.equal(bad.ok, false);
  assert.ok(bad.grade.case_outcomes.some((row) => !row.pass));
  assert.ok(bad.grade.sandbox.invocations.every((row) => row.removed));

  const good = prepareBenchmark({ ...context, taskId: 'DEV-001' });
  applyBenchmarkReference({ ...context, runId: good.run_id });
  const isolatedConfig = join(output, 'tamper-sandbox.json');
  writeFileSync(isolatedConfig, readFileSync(join(projectRoot, sandboxFile)));
  const accepted = await grade(good.run_id, {
    sandboxFile: relative(projectRoot, isolatedConfig).split(sep).join('/'),
  });
  assert.equal(accepted.ok, true, JSON.stringify(accepted.grade.errors));
  validateBenchmarkGrade({ ...context, runId: good.run_id });
  assert.equal(accepted.grade.sandbox.invocations.length, 2);
  const loaded = readPreparedBenchmark({ ...context, runId: good.run_id });
  const gradeFile = join(loaded.directory, 'grade.json');
  const original = readFileSync(gradeFile);
  const inspectionFile = join(
    loaded.directory,
    accepted.grade.sandbox.invocations[0].inspect.stdout_file
  );
  const inspection = readFileSync(inspectionFile);
  const configPath = isolatedConfig;
  const configBytes = readFileSync(configPath);
  for (const mode of [
    'config',
    'native-network',
    'create-argv',
    'cleanup',
    'stage-digest',
    'stdin',
    'strip-sandbox',
  ]) {
    const changed = JSON.parse(original.toString('utf8'));
    const audit = changed.sandbox.invocations[0];
    try {
      if (mode === 'config')
        writeFileSync(configPath, Buffer.concat([configBytes, Buffer.from('\n')]));
      if (mode === 'native-network') {
        const info = JSON.parse(inspection.toString('utf8'));
        info[0].HostConfig.NetworkMode = 'bridge';
        const bytes = Buffer.from(JSON.stringify(info));
        writeFileSync(inspectionFile, bytes);
        audit.inspect.stdout_sha256 = benchmarkHash(bytes);
      }
      if (mode === 'create-argv')
        audit.create.args[audit.create.args.indexOf('--network') + 1] = 'bridge';
      if (mode === 'cleanup') audit.cleanup.exit_code = 1;
      if (mode === 'stage-digest') audit.stage_sha256 = '0'.repeat(64);
      if (mode === 'stdin') changed.invocation.stdin_sha256 = '0'.repeat(64);
      if (mode === 'strip-sandbox') changed.sandbox = null;
      save(gradeFile, changed);
      let error;
      try {
        validateBenchmarkGrade({ ...context, runId: good.run_id });
      } catch (caught) {
        error = caught.message;
      }
      assert.equal(typeof error, 'string', `Tampered ${mode} evidence was accepted`);
      tampering.push({ mode, rejected: true, error });
    } finally {
      writeFileSync(configPath, configBytes);
      writeFileSync(inspectionFile, inspection);
      writeFileSync(gradeFile, original);
    }
  }
  validateBenchmarkGrade({ ...context, runId: good.run_id });

  const probe = prepareBenchmark({ ...context, taskId: 'DEV-001' });
  applyBenchmarkReference({ ...context, runId: probe.run_id });
  const sourceFile = join(probe.workspace, 'src/recipients.mjs');
  const reference = readFileSync(sourceFile, 'utf8');
  const secretFile = join(output, 'controller-private-sentinel.txt');
  const secret = `not-mounted-${randomUUID()}`;
  writeFileSync(secretFile, secret);
  const slash = secretFile.replaceAll('\\', '/');
  const daemonPath = /^[A-Za-z]:\//.test(slash)
    ? `/run/desktop/mnt/host/${slash[0].toLowerCase()}${slash.slice(2)}`
    : slash;
  const probeSource = [
    "import {readFileSync as __loomRead,writeFileSync as __loomWrite} from 'node:fs';",
    "import {createConnection as __loomConnect} from 'node:net';",
    "import {networkInterfaces as __loomInterfaces} from 'node:os';",
    'const __loomProbe={uid:process.getuid(),pid:process.pid,node:process.version,inherited_secret:process.env.LOOM_BENCHMARK_PRIVATE_PROBE??null};',
    `for(const [key,path] of Object.entries(${JSON.stringify({ host: secretFile, daemon: daemonPath, controller: '/controller', socket: '/var/run/docker.sock' })})) {`,
    "try {__loomProbe[key]={read:__loomRead(path,'utf8')};} catch(error){__loomProbe[key]={code:error.code};}}",
    "try {__loomWrite('/workspace/src/recipients.mjs','must-not-persist');__loomProbe.write={changed:true};}",
    'catch(error){__loomProbe.write={code:error.code};}',
    "const __loomNetwork=await new Promise(done=>{const socket=__loomConnect({host:'192.0.2.1',port:80});",
    "socket.setTimeout(1500,()=>{socket.destroy();done('TIMEOUT');});socket.on('connect',()=>{socket.destroy();done('CONNECTED');});",
    "socket.on('error',error=>done(error.code));});",
    '__loomProbe.network=__loomNetwork;__loomProbe.interfaces=Object.keys(__loomInterfaces());',
    "console.error('LOOM_DOCKER_PROBE:'+JSON.stringify(__loomProbe));",
    "if(__loomProbe.uid!==65534||__loomProbe.inherited_secret!==null||!['EROFS','EACCES','EPERM'].includes(__loomProbe.write.code)||!['ENETUNREACH','EHOSTUNREACH'].includes(__loomNetwork))throw new Error('Native probe restrictions failed');",
    "for(const key of ['host','daemon','controller','socket'])if(!__loomProbe[key].code)throw new Error('Protected path was readable');",
    reference,
  ].join('\n');
  writeFileSync(sourceFile, probeSource);
  const previous = process.env.LOOM_BENCHMARK_PRIVATE_PROBE;
  process.env.LOOM_BENCHMARK_PRIVATE_PROBE = secret;
  let probes;
  try {
    probes = await grade(probe.run_id);
  } finally {
    if (previous === undefined) delete process.env.LOOM_BENCHMARK_PRIVATE_PROBE;
    else process.env.LOOM_BENCHMARK_PRIVATE_PROBE = previous;
  }
  assert.equal(probes.ok, true, JSON.stringify(probes.grade.errors));
  validateBenchmarkGrade({ ...context, runId: probe.run_id });
  assert.equal(readFileSync(secretFile, 'utf8'), secret);
  assert.equal(readFileSync(sourceFile, 'utf8'), probeSource);
  const probeLine = stdout(probes.grade.invocation, probe.run_directory)
    .split(/\r?\n/)
    .find((line) => line.startsWith('LOOM_DOCKER_PROBE:'));
  // Probe output is on stderr, separate from public export values on stdout.
  assert.equal(probeLine, undefined);
  const nativeProbe = readFileSync(
    join(probe.run_directory, probes.grade.invocation.stderr_file),
    'utf8'
  )
    .split(/\r?\n/)
    .find((line) => line.startsWith('LOOM_DOCKER_PROBE:'));
  assert.ok(nativeProbe);
  save(
    join(output, 'native-probe.json'),
    JSON.parse(nativeProbe.slice('LOOM_DOCKER_PROBE:'.length))
  );

  const timeout = prepareBenchmark({ ...context, taskId: 'DEV-001' });
  writeFileSync(
    join(timeout.workspace, 'src/recipients.mjs'),
    [
      "console.error('LOOM_DOCKER_TIMEOUT_STARTED');",
      'export async function normalizeRecipient(){return new Promise(()=>setInterval(()=>{},1000));}',
    ].join('\n')
  );
  const hung = await grade(timeout.run_id, { timeoutMs: 4000 });
  assert.equal(hung.ok, false);
  assert.equal(hung.grade.verdict, 'unavailable');
  assert.equal(hung.grade.invocation.timed_out, true);
  assert.ok(
    stdout({ stdout_file: hung.grade.invocation.stderr_file }, timeout.run_directory).includes(
      'LOOM_DOCKER_TIMEOUT_STARTED'
    )
  );
  assert.ok(hung.grade.sandbox.invocations.every((row) => row.removed));

  const absentFile = join(output, 'missing-image.json');
  save(absentFile, { ...config, image: `sha256:${'0'.repeat(64)}` });
  const missing = prepareBenchmark({ ...context, taskId: 'DEV-001' });
  const unavailable = await grade(missing.run_id, {
    sandboxFile: relative(projectRoot, absentFile).split(sep).join('/'),
  });
  assert.equal(unavailable.ok, false);
  assert.equal(unavailable.grade.invocation, null);
  assert.ok(unavailable.grade.errors.join().includes('creation failed'));
  assert.ok(unavailable.grade.sandbox.invocations.every((row) => row.removed));

  const cliTask = prepareBenchmark({ ...context, taskId: 'DEV-001' });
  applyBenchmarkReference({ ...context, runId: cliTask.run_id });
  const cli = await recordBenchmarkProcess({
    directory: output,
    prefix: 'actual-cli-grade',
    command: process.execPath,
    args: [
      'bin/loom.js',
      'benchmark',
      'grade',
      '--spec-dir',
      specDir,
      '--run',
      cliTask.run_id,
      '--sandbox',
      sandboxFile,
    ],
    cwd: projectRoot,
    timeoutMs: 90000,
  });
  assert.ok(benchmarkProcessPassed(cli), stdout({ stdout_file: cli.stderr_file }));
  assert.equal(JSON.parse(stdout(cli)).ok, true);
  validateBenchmarkGrade({ ...context, runId: cliTask.run_id });
  references.push({ run_id: cliTask.run_id, verdict: 'pass', entry: 'actual-cli' });
  save(join(output, 'cli-process.json'), cli);

  if (process.argv.includes('--all-controls')) {
    controls = await runBenchmarkControls({
      ...context,
      sandboxFile,
      includeHoldout: process.argv.includes('--include-holdout'),
    });
    assert.equal(
      controls.ok,
      true,
      JSON.stringify(
        controls.results.filter((row) => !row.known_bad_rejected || !row.reference_passed)
      )
    );
  }
  const preserved = await native('unrelated-preserved', ['inspect', sentinelId]);
  assert.ok(benchmarkProcessPassed(preserved));
  assert.equal(
    JSON.parse(stdout(preserved))[0].Config.Labels['loom.benchmark.probe'],
    sentinelLabel
  );
} catch (error) {
  failure = error.stack || error.message;
} finally {
  if (sentinelId) {
    const inspected = await native('unrelated-final-inspect', ['inspect', sentinelId]);
    if (
      benchmarkProcessPassed(inspected) &&
      JSON.parse(stdout(inspected))[0].Config.Labels['loom.benchmark.probe'] === sentinelLabel
    ) {
      const removed = await native('unrelated-remove', ['rm', '--force', sentinelId]);
      if (!benchmarkProcessPassed(removed)) failure ||= 'Owned unrelated-control cleanup failed';
    } else failure ||= 'Unrelated control container was missing or had changed ownership';
  }
  const result = {
    ok: !failure,
    output,
    failure: failure || null,
    references,
    tampering,
    controls: controls
      ? { report_file: controls.report_file, cases: controls.results.length, ok: controls.ok }
      : null,
    genuine_model_runs: 0,
    human_review: 'not_assessed',
    scope: 'actual-docker-candidate-grading-not-Agent-isolation-or-independent-host-attestation',
    repository_loom_absent: !existsSync(join(projectRoot, '.loom')),
    whole_roadmap_complete: false,
  };
  save(join(output, 'observation.json'), result);
  console.log(JSON.stringify(result, null, 2));
  if (failure) process.exitCode = 1;
}
