// @ts-check
import { randomUUID } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { hostname } from 'node:os';
import {
  benchmarkHash,
  validateBenchmarkDockerConfig,
  validateBenchmarkProcess,
} from './benchmark-corpus.js';
import {
  benchmarkInventory,
  benchmarkInventoryHash,
  benchmarkPath,
  readBenchmarkArtifact,
  writeBenchmarkArtifact,
} from './benchmark-workspace.js';
import { benchmarkProcessPassed, recordBenchmarkProcess } from './benchmark-process.js';

/** @typedef {import('./benchmark-contracts.js').BenchmarkSandboxEvidence} Sandbox */
/** @typedef {import('./benchmark-contracts.js').BenchmarkDockerInvocation} Invocation */
/** @typedef {import('./benchmark-contracts.js').BenchmarkProcessResult} ProcessResult */
/** @typedef {ReturnType<typeof import('./benchmark-workspace.js').readPreparedBenchmark>} Prepared */

const OWNER = 'loom.benchmark.grade';
const TMPFS = 'rw,noexec,nosuid,size=16777216';

/** @param {unknown} actual @param {unknown} expected @param {string} label */
function requireEqual(actual, expected, label) {
  if (!isDeepStrictEqual(actual, expected)) throw new Error(`Docker grading ${label} mismatch`);
}

/** @param {string} projectRoot @param {string} file @param {string} workspace @returns {Sandbox} */
export function loadBenchmarkSandbox(projectRoot, file, workspace) {
  const artifact = readBenchmarkArtifact(projectRoot, file);
  const within = relative(workspace, artifact.path);
  if (within === '' || (within !== '..' && !within.startsWith(`..${sep}`)))
    throw new Error('Docker grading declaration must be outside the candidate workspace');
  return {
    config_file: file,
    config_sha256: artifact.sha256,
    config: validateBenchmarkDockerConfig(JSON.parse(artifact.bytes.toString('utf8'))),
    invocations: [],
  };
}

/** @param {Prepared} loaded @param {string} stage */
function stageCandidate(loaded, stage) {
  const inventory = benchmarkInventory(loaded.workspace);
  const path = benchmarkPath(loaded.directory, stage);
  let size = 0;
  for (const file of Object.keys(inventory))
    size += lstatSync(benchmarkPath(loaded.workspace, file)).size;
  if (size > 64 * 1024 * 1024) throw new Error('Docker candidate snapshot exceeds 64 MiB');
  mkdirSync(path, { mode: 0o755 });
  chmodSync(path, 0o755);
  for (const [file, expected] of Object.entries(inventory)) {
    const bytes = readBenchmarkArtifact(loaded.workspace, file).bytes;
    requireEqual(benchmarkHash(bytes), expected, 'candidate snapshot input');
    const destination = benchmarkPath(path, file);
    mkdirSync(dirname(destination), { recursive: true, mode: 0o755 });
    let parent = dirname(destination);
    while (parent !== path) {
      chmodSync(parent, 0o755);
      parent = dirname(parent);
    }
    writeFileSync(destination, bytes, { flag: 'wx', mode: 0o444 });
    chmodSync(destination, 0o444);
  }
  requireEqual(benchmarkInventory(path), inventory, 'staged candidate bytes');
  return benchmarkInventoryHash(inventory);
}

/** @param {string} path @param {string} target */
function bind(path, target) {
  if (/[,"\r\n]/.test(path)) throw new Error('Unsupported Docker bind source characters');
  return `type=bind,source=${path},target=${target},readonly`;
}

/** @param {Sandbox} sandbox @param {Prepared} loaded @param {Invocation} audit @param {string[]} args */
function createArgs(sandbox, loaded, audit, args) {
  const mounts = ['--mount', bind(join(loaded.directory, audit.stage_directory), '/workspace')];
  if (audit.bridge_file)
    mounts.push('--mount', bind(join(loaded.directory, audit.bridge_file), '/bridge.mjs'));
  return [
    'create',
    '--pull',
    'never',
    '--name',
    audit.container_name,
    '--label',
    `${OWNER}=${audit.container_name}`,
    '--network',
    'none',
    '--log-driver',
    'none',
    '--ulimit',
    'nofile=128:128',
    '--read-only',
    '--cap-drop',
    'ALL',
    '--security-opt',
    'no-new-privileges',
    '--user',
    '65534:65534',
    '--pids-limit',
    '64',
    '--memory',
    '256m',
    '--memory-swap',
    '256m',
    '--cpus',
    '1',
    '--tmpfs',
    `/tmp:${TMPFS}`,
    '--env',
    'HOME=/tmp',
    '--env',
    'TMPDIR=/tmp',
    '--workdir',
    '/workspace',
    '--entrypoint',
    'node',
    '--interactive',
    ...mounts,
    sandbox.config.image,
    ...args,
  ];
}

/** @param {string} actual @param {string} expected */
function sourceMatches(actual, expected) {
  const path = expected.replaceAll('\\', '/');
  const options = [path];
  if (/^[A-Za-z]:\//.test(path)) {
    const drive = path[0].toLowerCase(),
      tail = path.slice(2);
    options.push(`/run/desktop/mnt/host/${drive}${tail}`, `/host_mnt/${drive}${tail}`);
    return options.some(
      (item) => item.toLowerCase() === actual.replaceAll('\\', '/').toLowerCase()
    );
  }
  return options.includes(actual);
}

/** @param {any} info @param {Sandbox} sandbox @param {Prepared} loaded @param {Invocation} audit @param {string[]} args */
function validateInspection(info, sandbox, loaded, audit, args) {
  requireEqual(info.Id, audit.container_id, 'container identity');
  requireEqual(info.Config.Labels?.[OWNER], audit.container_name, 'container ownership');
  requireEqual(info.Config.Image, sandbox.config.image, 'pinned image');
  requireEqual(info.Config.Entrypoint, ['node'], 'entrypoint');
  requireEqual(info.Config.Cmd, args, 'candidate argv');
  requireEqual(info.Config.User, '65534:65534', 'non-root user');
  requireEqual(info.Config.WorkingDir, '/workspace', 'working directory');
  requireEqual(info.State.Status, 'created', 'pre-execution state');
  const host = info.HostConfig;
  requireEqual(
    {
      network: host.NetworkMode,
      readonly: host.ReadonlyRootfs,
      privileged: host.Privileged,
      caps: host.CapDrop,
      extra_caps: host.CapAdd,
      security: host.SecurityOpt,
      memory: host.Memory,
      swap: host.MemorySwap,
      cpus: host.NanoCpus,
      pids: host.PidsLimit,
      pid_mode: host.PidMode,
      ipc: host.IpcMode,
      tmpfs: host.Tmpfs,
      logging: host.LogConfig,
      ulimits: host.Ulimits,
    },
    {
      network: 'none',
      readonly: true,
      privileged: false,
      caps: ['ALL'],
      extra_caps: null,
      security: ['no-new-privileges'],
      memory: 268435456,
      swap: 268435456,
      cpus: 1000000000,
      pids: 64,
      pid_mode: '',
      ipc: 'private',
      tmpfs: { '/tmp': TMPFS },
      logging: { Type: 'none', Config: {} },
      ulimits: [{ Name: 'nofile', Hard: 128, Soft: 128 }],
    },
    'native restrictions'
  );
  const mounts = info.Mounts.filter((/** @type {any} */ item) => item.Type !== 'tmpfs');
  requireEqual(mounts.length, audit.bridge_file ? 2 : 1, 'mount count');
  const expected = new Map([['/workspace', join(loaded.directory, audit.stage_directory)]]);
  if (audit.bridge_file) expected.set('/bridge.mjs', join(loaded.directory, audit.bridge_file));
  for (const mount of mounts) {
    const source = expected.get(mount.Destination);
    if (
      !source ||
      mount.Type !== 'bind' ||
      mount.RW !== false ||
      !sourceMatches(mount.Source, source)
    )
      throw new Error('Docker grading mount boundary mismatch');
    expected.delete(mount.Destination);
  }
  requireEqual(expected.size, 0, 'required mounts');
}

/** @param {Prepared} loaded @param {ProcessResult} result */
function stdout(loaded, result) {
  return readBenchmarkArtifact(loaded.directory, result.stdout_file).bytes.toString('utf8').trim();
}

/** @param {Sandbox} sandbox @param {Prepared} loaded @param {string} prefix @param {string[]} args @param {string} [input] @param {number} [timeoutMs] */
function docker(sandbox, loaded, prefix, args, input = '', timeoutMs = 15000) {
  return recordBenchmarkProcess({
    directory: loaded.directory,
    prefix,
    command: sandbox.config.command,
    args: ['--context', sandbox.config.context, ...args],
    cwd: loaded.directory,
    input,
    timeoutMs,
  });
}

/** @param {Sandbox} sandbox @param {Prepared} loaded @param {Invocation} audit */
async function removeOwned(sandbox, loaded, audit) {
  const suffix = audit.container_name.slice('loom-grade-'.length);
  if (!audit.inspect || !benchmarkProcessPassed(audit.inspect)) {
    audit.inspect = await docker(sandbox, loaded, `docker-find-${suffix}`, [
      'inspect',
      audit.container_name,
    ]);
  }
  if (benchmarkProcessPassed(audit.inspect)) {
    const info = JSON.parse(stdout(loaded, audit.inspect))[0];
    if (info.Config.Labels?.[OWNER] !== audit.container_name || !/^[a-f0-9]{64}$/.test(info.Id))
      throw new Error('Refusing to remove a container without the expected unique ownership label');
    if (audit.container_id && info.Id !== audit.container_id)
      throw new Error('Refusing to remove a different container identity');
    audit.container_id = info.Id;
    audit.cleanup = await docker(sandbox, loaded, `docker-remove-${suffix}`, [
      'rm',
      '--force',
      '--volumes',
      info.Id,
    ]);
    if (!benchmarkProcessPassed(audit.cleanup) || stdout(loaded, audit.cleanup) !== info.Id)
      throw new Error('Docker owned-container removal failed');
  }
  audit.absence = await docker(sandbox, loaded, `docker-absence-${suffix}`, [
    'ps',
    '--all',
    '--quiet',
    '--no-trunc',
    '--filter',
    `label=${OWNER}=${audit.container_name}`,
  ]);
  audit.removed = benchmarkProcessPassed(audit.absence) && stdout(loaded, audit.absence) === '';
  if (!audit.removed) throw new Error('Docker owned-container absence was not observed');
}

/**
 * Only the bounded read-only snapshot and generic bridge enter the container.
 * @param {{sandbox:Sandbox,loaded:Prepared,prefix:string,args:string[],input?:string,timeoutMs:number,bridge?:string}} options
 * @returns {Promise<ProcessResult>}
 */
export async function runSandboxedBenchmark({
  sandbox,
  loaded,
  prefix,
  args,
  input = '',
  timeoutMs,
  bridge,
}) {
  const suffix = randomUUID();
  /** @type {Invocation} */
  const audit = {
    container_name: `loom-grade-${suffix}`,
    container_id: null,
    stage_directory: `sandbox-stage-${suffix}`,
    stage_sha256: '',
    bridge_file: bridge || null,
    output_prefix: prefix,
    context: null,
    create: null,
    inspect: null,
    cleanup: null,
    absence: null,
    removed: false,
  };
  sandbox.invocations.push(audit);
  audit.stage_sha256 = stageCandidate(loaded, audit.stage_directory);
  if (bridge) chmodSync(readBenchmarkArtifact(loaded.directory, bridge).path, 0o444);
  const sessionFile = `docker-session-${suffix}.json`;
  /** @type {import('./benchmark-contracts.js').BenchmarkDockerSession} */
  const session = {
    schema_version: 1,
    run_id: loaded.prepared.run_id,
    prepared_sha256: loaded.sha256,
    controller: { pid: process.pid, host: hostname(), platform: process.platform },
    started_at: new Date().toISOString(),
    finished_at: null,
    sandbox: { ...sandbox, invocations: [audit] },
  };
  writeBenchmarkArtifact(loaded.directory, sessionFile, session);
  /** @type {ProcessResult | null} */
  let execution = null;
  let failure = '';
  try {
    audit.context = await docker(sandbox, loaded, `docker-context-${suffix}`, [
      'context',
      'inspect',
      sandbox.config.context,
      '--format',
      '{{json .Endpoints.docker.Host}}',
    ]);
    if (!benchmarkProcessPassed(audit.context))
      throw new Error('Docker local context is unavailable');
    const endpoint = JSON.parse(stdout(loaded, audit.context));
    if (typeof endpoint !== 'string' || !/^(?:unix|npipe):\/\/\//.test(endpoint))
      throw new Error('Docker grading requires an explicit local Unix or named-pipe context');
    writeBenchmarkArtifact(loaded.directory, sessionFile, session, true);
    audit.create = await docker(
      sandbox,
      loaded,
      `docker-create-${suffix}`,
      createArgs(sandbox, loaded, audit, args)
    );
    if (!benchmarkProcessPassed(audit.create))
      throw new Error('Docker grading container creation failed');
    const id = stdout(loaded, audit.create);
    if (!/^[a-f0-9]{64}$/.test(id))
      throw new Error('Docker returned an invalid container identity');
    audit.container_id = id;
    writeBenchmarkArtifact(loaded.directory, sessionFile, session, true);
    audit.inspect = await docker(sandbox, loaded, `docker-inspect-${suffix}`, ['inspect', id]);
    if (!benchmarkProcessPassed(audit.inspect)) throw new Error('Docker grading inspection failed');
    validateInspection(JSON.parse(stdout(loaded, audit.inspect))[0], sandbox, loaded, audit, args);
    writeBenchmarkArtifact(loaded.directory, sessionFile, session, true);
    execution = await docker(
      sandbox,
      loaded,
      prefix,
      ['start', '--attach', '--interactive', id],
      input,
      timeoutMs
    );
  } catch (error) {
    failure = error instanceof Error ? error.message : String(error);
  } finally {
    if (audit.create) {
      try {
        await removeOwned(sandbox, loaded, audit);
      } catch (error) {
        failure += `; ${error instanceof Error ? error.message : String(error)}`;
      }
    }
    session.finished_at = new Date().toISOString();
    writeBenchmarkArtifact(loaded.directory, sessionFile, session, true);
  }
  if (failure || !execution || !audit.removed)
    throw new Error(failure || 'Docker execution or cleanup was not observed');
  requireEqual(
    benchmarkInventoryHash(benchmarkInventory(join(loaded.directory, audit.stage_directory))),
    audit.stage_sha256,
    'post-run snapshot'
  );
  return execution;
}

/** @param {Prepared} loaded @param {Sandbox} sandbox @param {ProcessResult} record @param {string[]} args @param {string} input */
function validateRecord(loaded, sandbox, record, args, input) {
  validateBenchmarkProcess(record);
  for (const stream of ['stdout', 'stderr']) {
    const file = stream === 'stdout' ? record.stdout_file : record.stderr_file;
    const expected = stream === 'stdout' ? record.stdout_sha256 : record.stderr_sha256;
    requireEqual(readBenchmarkArtifact(loaded.directory, file).sha256, expected, 'process log');
  }
  requireEqual(record.command, sandbox.config.command, 'Docker command');
  requireEqual(record.args, ['--context', sandbox.config.context, ...args], 'Docker argv');
  requireEqual(record.cwd, loaded.directory, 'Docker client cwd');
  requireEqual(record.stdin_sha256, benchmarkHash(input), 'Docker input');
}

/**
 * Validate retained native observations, not a writable success label.
 * @param {{projectRoot:string,loaded:Prepared,sandbox:Sandbox,process:ProcessResult,args:string[],input:string,bridge?:string}} options
 */
export function validateSandboxedBenchmark({
  projectRoot,
  loaded,
  sandbox,
  process,
  args,
  input,
  bridge,
}) {
  const current = loadBenchmarkSandbox(projectRoot, sandbox.config_file, loaded.workspace);
  requireEqual(current.config_sha256, sandbox.config_sha256, 'current configuration hash');
  requireEqual(current.config, sandbox.config, 'current configuration');
  const audit = sandbox.invocations.find(
    (item) => `${item.output_prefix}.stdout.log` === process.stdout_file
  );
  if (
    !audit ||
    !audit.container_id ||
    !audit.context ||
    !audit.create ||
    !audit.inspect ||
    !audit.cleanup ||
    !audit.absence ||
    !audit.removed
  )
    throw new Error('Incomplete Docker grading lifecycle evidence');
  requireEqual(audit.bridge_file, bridge || null, 'bridge selection');
  const stage = benchmarkInventory(join(loaded.directory, audit.stage_directory));
  requireEqual(stage, benchmarkInventory(loaded.workspace), 'current snapshot bytes');
  requireEqual(benchmarkInventoryHash(stage), audit.stage_sha256, 'snapshot digest');
  validateRecord(
    loaded,
    sandbox,
    audit.context,
    ['context', 'inspect', sandbox.config.context, '--format', '{{json .Endpoints.docker.Host}}'],
    ''
  );
  const endpoint = JSON.parse(stdout(loaded, audit.context));
  if (typeof endpoint !== 'string' || !/^(?:unix|npipe):\/\/\//.test(endpoint))
    throw new Error('Retained Docker context is not local');
  validateRecord(loaded, sandbox, audit.create, createArgs(sandbox, loaded, audit, args), '');
  requireEqual(stdout(loaded, audit.create), audit.container_id, 'created container');
  validateRecord(loaded, sandbox, audit.inspect, ['inspect', audit.container_id], '');
  validateInspection(JSON.parse(stdout(loaded, audit.inspect))[0], sandbox, loaded, audit, args);
  validateRecord(
    loaded,
    sandbox,
    process,
    ['start', '--attach', '--interactive', audit.container_id],
    input
  );
  validateRecord(
    loaded,
    sandbox,
    audit.cleanup,
    ['rm', '--force', '--volumes', audit.container_id],
    ''
  );
  requireEqual(stdout(loaded, audit.cleanup), audit.container_id, 'removed container');
  validateRecord(
    loaded,
    sandbox,
    audit.absence,
    ['ps', '--all', '--quiet', '--no-trunc', '--filter', `label=${OWNER}=${audit.container_name}`],
    ''
  );
  requireEqual(stdout(loaded, audit.absence), '', 'owned-container absence');
  if (
    ![audit.context, audit.create, audit.inspect, audit.cleanup, audit.absence].every(
      benchmarkProcessPassed
    )
  )
    throw new Error('Docker grading lifecycle contains a failed operation');
}
