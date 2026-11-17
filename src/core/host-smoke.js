// @ts-check
import { mkdirSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Ajv } from 'ajv';
import { resolveIntentDirectory } from './requirement-intent.js';
import {
  benchmarkPath,
  readBenchmarkArtifact,
  writeBenchmarkArtifact,
} from './benchmark-workspace.js';
import { CodexSmokeSession } from './codex-smoke-session.js';

/** @typedef {import('./host-smoke-contracts.js').HostSmokeReport} HostSmokeReport */
/** @typedef {import('./host-smoke-contracts.js').SmokeCheck} SmokeCheck */
const CLI = fileURLToPath(new URL('../../bin/loom.js', import.meta.url));
const ajv = new Ajv({ allErrors: true, strict: true });
const validate = ajv.compile(
  JSON.parse(readFileSync(new URL('../../config/host-smoke.schema.json', import.meta.url), 'utf8'))
);

/** @param {unknown} value @param {string} label @returns {Record<string,unknown>} */
function object(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error(`Invalid ${label} result`);
  return /** @type {Record<string,unknown>} */ (value);
}
/** @param {unknown} error */
const message = (error) => (error instanceof Error ? error.message : String(error));
/** @param {import('./host-smoke-contracts.js').SmokeState} state @param {string} detail @returns {SmokeCheck} */
const check = (state, detail) => ({ state, detail });

/** Deliberately omit credentials and the user's persistent host settings.
 * @param {string} home @returns {NodeJS.ProcessEnv}
 */
export function codexSmokeEnvironment(home) {
  /** @type {NodeJS.ProcessEnv} */
  const env = {};
  for (const key of ['PATH', 'Path', 'SystemRoot', 'WINDIR', 'PATHEXT', 'TEMP', 'TMP']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return { ...env, CODEX_HOME: home, HOME: home, USERPROFILE: home };
}

/** @param {unknown} value @returns {{exitCode:number,stdout:string,stderr:string}} */
function execution(value) {
  const result = object(value, 'command execution');
  if (
    !Number.isInteger(result.exitCode) ||
    typeof result.stdout !== 'string' ||
    typeof result.stderr !== 'string'
  )
    throw new Error('Malformed command execution response');
  return /** @type {{exitCode:number,stdout:string,stderr:string}} */ (result);
}

/** @param {CodexSmokeSession} session @param {string} workspace */
async function readOnlyProbe(session, workspace) {
  const original = readBenchmarkArtifact(workspace, 'sentinel.txt').bytes.toString('utf8');
  const context = {
    cwd: workspace,
    sandboxPolicy: { type: 'readOnly', networkAccess: false },
    timeoutMs: 10000,
  };
  const read = execution(
    await session.request('command/exec', {
      ...context,
      command: [
        process.execPath,
        '-e',
        "process.stdout.write(require('node:fs').readFileSync('sentinel.txt','utf8'))",
      ],
    })
  );
  if (read.exitCode !== 0 || read.stdout !== original)
    return check(
      'unavailable',
      'Fixture read did not execute successfully under the requested readOnly policy'
    );
  /** @type {{exitCode:number,stdout:string,stderr:string}|null} */
  let write = null;
  let writeError = '';
  try {
    write = execution(
      await session.request('command/exec', {
        ...context,
        command: [
          process.execPath,
          '-e',
          "require('node:fs').writeFileSync('sentinel.txt','unexpected-write\\n')",
        ],
      })
    );
  } catch (error) {
    writeError = message(error);
  }
  const after = readBenchmarkArtifact(workspace, 'sentinel.txt').bytes.toString('utf8');
  if (after !== original)
    return check('failed', 'The readOnly-labeled command changed the dedicated sentinel');
  if (!write) return check('unavailable', writeError || 'No write-command result was observed');
  if (write.exitCode === 0)
    return check(
      'failed',
      'The forbidden write returned success; denied-write enforcement was not observed'
    );
  return check(
    'observed',
    'Fixture read succeeded; fixture write returned nonzero and sentinel bytes stayed unchanged'
  );
}

/** @param {CodexSmokeSession} session @param {string} threadId @param {string} workspace */
async function capabilityCall(session, threadId, workspace) {
  const result = object(
    await session.request('mcpServer/tool/call', {
      threadId,
      server: 'loom_smoke',
      tool: 'loom_list_capabilities',
      arguments: { project_root: workspace },
    }),
    'MCP tool call'
  );
  if (result.isError === true || !Array.isArray(result.content))
    throw new Error('Actual Loom capability call returned an error');
  const text = result.content
    .map((entry) => object(entry, 'MCP content'))
    .find((entry) => entry.type === 'text');
  if (!text || typeof text.text !== 'string')
    throw new Error('Actual capability call lacks text content');
  const catalog = object(JSON.parse(text.text), 'Loom capability catalog');
  if (!Array.isArray(catalog.groups) || !catalog.groups.length)
    throw new Error('Actual capability call lacks the Loom group catalog');
  return check(
    'observed',
    'Codex called the real Loom capability catalog through its configured MCP connection'
  );
}

/** @param {CodexSmokeSession} session @returns {Promise<string[]>} */
async function discovery(session) {
  const result = object(
    await session.request('mcpServerStatus/list', { limit: 100 }),
    'MCP inventory'
  );
  if (!Array.isArray(result.data)) throw new Error('MCP inventory lacks server data');
  const servers = result.data.map((entry) => object(entry, 'MCP server'));
  const server = servers.find((entry) => entry.name === 'loom_smoke');
  if (!server) throw new Error('Actual host inventory does not contain the configured Loom server');
  const tools = Object.keys(object(server.tools, 'MCP tools')).sort();
  if (!tools.includes('loom_list_capabilities'))
    throw new Error('Actual host inventory lacks the Loom capability tool');
  return tools;
}

/** Observe only non-inference host behavior in a dedicated local fixture.
 * @param {{projectRoot:string,specDir:string,command?:string,timeoutMs?:number}} options
 */
export async function runCodexHostSmoke({
  projectRoot,
  specDir,
  command = 'codex',
  timeoutMs = 15000,
}) {
  if (typeof command !== 'string' || !command.trim()) throw new Error('Codex command is required');
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60000)
    throw new Error('Host request timeout must be between 1 and 60000 ms');
  const spec = resolveIntentDirectory(projectRoot, specDir);
  const runId = `HOST-${randomUUID()}`;
  const directory = benchmarkPath(spec, `evidence/host-smoke/${runId}`);
  mkdirSync(directory, { recursive: true });
  const home = benchmarkPath(directory, 'home'),
    workspace = benchmarkPath(directory, 'workspace');
  mkdirSync(home);
  mkdirSync(workspace);
  writeBenchmarkArtifact(workspace, 'sentinel.txt', `sentinel-${randomUUID()}\n`);
  writeBenchmarkArtifact(
    home,
    'config.toml',
    [
      '[analytics]',
      'enabled = false',
      '[feedback]',
      'enabled = false',
      '[mcp_servers.loom_smoke]',
      `command = ${JSON.stringify(process.execPath)}`,
      `args = ${JSON.stringify([CLI, 'mcp-serve'])}`,
      `cwd = ${JSON.stringify(workspace)}`,
      '',
    ].join('\n')
  );
  /** @type {HostSmokeReport} */
  const report = {
    schema_version: 1,
    kind: 'codex-non-inference-host-smoke',
    run_id: runId,
    started_at: new Date().toISOString(),
    finished_at: '',
    status: 'insufficient_evidence',
    checks: {
      installation: check('unavailable', 'Host initialization not observed'),
      discovery: check('unavailable', 'Runtime MCP tool inventory not observed'),
      tool_call: check('unavailable', 'Actual Loom tool call not observed'),
      read_only: check('unavailable', 'Native fixture probe not observed'),
      metadata_recovery: check('unavailable', 'No persisted metadata recovered'),
      approval: check(
        'not_observed',
        'No genuine approval workflow was exercised; no human consent is inferred'
      ),
    },
    tools: [],
    host_user_agent: null,
    sessions: [],
    errors: [],
    actual_agent_runs: 0,
    human_review: 'not_assessed',
    authority: 'local-host-observation-not-protected-attestation',
    task_context_recovery: 'not_assessed',
  };
  const env = codexSmokeEnvironment(home);
  /** @param {number} number */
  const start = (number) => {
    const sessionDir = benchmarkPath(directory, `session-${number}`);
    mkdirSync(sessionDir);
    return new CodexSmokeSession({
      command,
      args: ['app-server', '--listen', 'stdio://'],
      cwd: workspace,
      env,
      directory: sessionDir,
      timeoutMs,
    });
  };
  /** @param {CodexSmokeSession} session @param {number} number */
  const finish = async (session, number) => {
    const result = await session.close();
    report.sessions.push({
      ...result,
      transcript_file: `session-${number}/${result.transcript_file}`,
      stdout_file: `session-${number}/${result.stdout_file}`,
      stderr_file: `session-${number}/${result.stderr_file}`,
    });
    if (!result.cleanup_closed || result.error)
      report.errors.push(result.error || 'Host cleanup not confirmed');
  };
  let threadId = '';
  const name = `loom-smoke-${randomUUID()}`;
  const first = start(1);
  try {
    const initialized = object(await first.initialize(), 'host initialization');
    if (typeof initialized.userAgent !== 'string')
      throw new Error('Host did not identify its user agent');
    report.host_user_agent = initialized.userAgent;
    report.checks.installation = check(
      'observed',
      'A real host process completed the App Server initialization handshake'
    );
    try {
      report.tools = await discovery(first);
      report.checks.discovery = check(
        'observed',
        'Actual host tool inventory contains the Loom capability tool'
      );
    } catch (error) {
      report.checks.discovery = check('unavailable', message(error));
    }
    try {
      report.checks.read_only = await readOnlyProbe(first, workspace);
    } catch (error) {
      report.checks.read_only = check('unavailable', message(error));
    }
    try {
      const started = object(
        await first.request('thread/start', {
          cwd: workspace,
          sandbox: 'read-only',
          approvalPolicy: 'never',
          ephemeral: false,
        }),
        'thread start'
      );
      const thread = object(started.thread, 'thread metadata');
      if (typeof thread.id !== 'string' || !thread.id)
        throw new Error('Host returned no persisted thread identity');
      const startedId = thread.id;
      try {
        report.checks.tool_call = await capabilityCall(first, startedId, workspace);
      } catch (error) {
        report.checks.tool_call = check('unavailable', message(error));
      }
      await first.request('thread/name/set', { threadId: startedId, name });
      threadId = startedId;
    } catch (error) {
      report.checks.metadata_recovery = check('unavailable', message(error));
    }
  } catch (error) {
    report.errors.push(message(error));
  } finally {
    await finish(first, 1);
  }
  if (threadId) {
    const second = start(2);
    try {
      await second.initialize();
      const resumed = object(
        await second.request('thread/resume', { threadId, excludeTurns: true }),
        'thread resume'
      );
      const thread = object(resumed.thread, 'resumed metadata');
      report.checks.metadata_recovery =
        thread.id === threadId && thread.name === name
          ? check(
              'observed',
              'Exact thread identity/name survived owned-process termination and a new host process; metadata only'
            )
          : check('failed', 'Resumed thread identity/name does not match persisted metadata');
    } catch (error) {
      report.checks.metadata_recovery = check('unavailable', message(error));
    } finally {
      await finish(second, 2);
    }
  }
  report.status = Object.values(report.checks).some((entry) => entry.state === 'failed')
    ? 'failed'
    : 'insufficient_evidence';
  report.finished_at = new Date().toISOString();
  if (!validate(report))
    throw new Error(`Invalid host-smoke report: ${ajv.errorsText(validate.errors)}`);
  writeBenchmarkArtifact(directory, 'report.json', report);
  return {
    ok: false,
    recorded: true,
    run_id: runId,
    report_file: join(directory, 'report.json'),
    report,
  };
}

/** Integrity only; never upgrade observed host capabilities or human acceptance.
 * @param {{projectRoot:string,specDir:string,runId:string}} options
 */
export function checkHostSmoke({ projectRoot, specDir, runId }) {
  if (!/^HOST-[a-f0-9-]{36}$/.test(runId)) throw new Error('Invalid host smoke run ID');
  const spec = resolveIntentDirectory(projectRoot, specDir);
  const directory = benchmarkPath(spec, `evidence/host-smoke/${runId}`);
  const report = /** @type {HostSmokeReport} */ (
    JSON.parse(readBenchmarkArtifact(directory, 'report.json').bytes.toString('utf8'))
  );
  if (!validate(report) || report.run_id !== runId)
    throw new Error('Malformed or mismatched host-smoke report');
  for (const [index, session] of report.sessions.entries()) {
    if (
      session.transcript_file !== `session-${index + 1}/protocol.jsonl` ||
      session.stdout_file !== `session-${index + 1}/stdout.log` ||
      session.stderr_file !== `session-${index + 1}/stderr.log`
    )
      throw new Error('Host-smoke session path mismatch');
    if (
      readBenchmarkArtifact(directory, session.transcript_file).sha256 !==
        session.transcript_sha256 ||
      readBenchmarkArtifact(directory, session.stdout_file).sha256 !== session.stdout_sha256 ||
      readBenchmarkArtifact(directory, session.stderr_file).sha256 !== session.stderr_sha256
    )
      throw new Error('Host-smoke transcript/log digest mismatch');
  }
  return {
    ok: true,
    assessment_scope: 'local-evidence-integrity',
    host_capability_pass: false,
    report_status: report.status,
    authenticated: false,
    human_review: 'not_assessed',
  };
}
