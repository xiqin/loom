import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  CONTROL_BLOCKED,
  CONTROL_MODEL,
  CONTROL_READ,
  CONTROL_WRITE,
  createScriptedProvider,
} from '../helpers/scripted-provider.mjs';

const [selectedBinary, selectedPackage, selectedOutput] = process.argv.slice(2);
if (process.platform !== 'win32')
  throw new Error('This installed native-tool harness currently supports Windows only');
if (!selectedBinary || !selectedPackage || !selectedOutput)
  throw new Error(
    'Pass an installed host executable, local Loom package and evidence parent directory'
  );
const binary = resolve(selectedBinary);
const packageRoot = resolve(selectedPackage);
const outputParent = resolve(selectedOutput);
if (
  !existsSync(binary) ||
  !existsSync(join(packageRoot, 'package.json')) ||
  !existsSync(outputParent)
)
  throw new Error('Native-tool inputs must exist before creating any fixture or starting a host');
const metadata = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8'));
if (metadata.name !== 'loom-engineering')
  throw new Error('Expected the actual installed Loom package');
const hash = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');
const json = (file, value) => writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
const output = mkdtempSync(join(outputParent, 'native-tools-'));
const home = join(output, 'home');
const workspace = mkdtempSync(join(tmpdir(), 'loom-native-tools-'));
mkdirSync(home);
const defaults = Object.fromEntries(
  [
    join(process.env.USERPROFILE, '.config/opencode/opencode.json'),
    join(process.env.USERPROFILE, '.codex/config.toml'),
  ].map((file) => [file, existsSync(file) ? hash(file) : null])
);
const env = {};
for (const key of ['SystemRoot', 'WINDIR', 'COMSPEC', 'PATHEXT', 'TEMP', 'TMP']) {
  if (process.env[key]) env[key] = process.env[key];
}
Object.assign(env, {
  PATH: `${dirname(process.execPath)};${process.env.SystemRoot}\\System32`,
  HOME: home,
  USERPROFILE: home,
  APPDATA: join(home, 'AppData/Roaming'),
  LOCALAPPDATA: join(home, 'AppData/Local'),
  XDG_CONFIG_HOME: join(home, '.config'),
  XDG_DATA_HOME: join(home, '.local/share'),
  XDG_CACHE_HOME: join(home, '.cache'),
  XDG_STATE_HOME: join(home, '.local/state'),
  CLAUDE_CONFIG_DIR: join(home, '.claude'),
  CI: '1',
  NO_COLOR: '1',
});
const processes = [];
const executionDeadline = Date.now() + 120000;
async function run(command, args, label) {
  const remaining = executionDeadline - Date.now();
  assert.ok(remaining > 0, 'Native-tool overall execution budget exceeded');
  const child = spawn(command, args, {
    cwd: workspace,
    env,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const chunks = { stdout: [], stderr: [] };
  let bytes = 0;
  const record = { command, args, label, pid: child.pid, timed_out: false, output_limited: false };
  let failure;
  let stopped = false;
  let closed = false;
  let cleanupTimer;
  let finish;
  const completion = new Promise((done) => {
    finish = done;
  });
  child.on('error', (error) => {
    failure = error.message;
  });
  child.on('close', (code, signal) => {
    closed = true;
    finish({ code, signal });
  });
  const stop = () => {
    if (stopped || closed) return;
    stopped = true;
    if (child.pid)
      spawnSync('taskkill', ['/pid', String(child.pid), '/t', '/f'], {
        windowsHide: true,
        stdio: 'ignore',
        timeout: 5000,
      });
    child.kill();
    cleanupTimer = setTimeout(() => {
      if (closed) return;
      failure ||= 'Owned native-tool process did not close after bounded cleanup';
      child.stdout.destroy();
      child.stderr.destroy();
      child.unref();
      finish({ code: null, signal: null });
    }, 5000);
  };
  const timer = setTimeout(
    () => {
      record.timed_out = true;
      stop();
    },
    Math.min(45000, remaining)
  );
  for (const stream of ['stdout', 'stderr']) {
    child[stream].on('data', (chunk) => {
      const remaining = 2 * 1024 * 1024 - bytes;
      if (remaining > 0) chunks[stream].push(chunk.subarray(0, remaining));
      bytes += chunk.length;
      if (bytes > 2 * 1024 * 1024 && !record.output_limited) {
        record.output_limited = true;
        stop();
      }
    });
  }
  const result = await completion;
  clearTimeout(timer);
  clearTimeout(cleanupTimer);
  Object.assign(record, result, { error: failure || null, closed });
  for (const stream of ['stdout', 'stderr']) {
    const file = `${label}.${stream}.log`;
    writeFileSync(join(output, file), Buffer.concat(chunks[stream]));
    record[stream] = { file, sha256: hash(join(output, file)) };
  }
  processes.push(record);
  assert.equal(record.timed_out, false);
  assert.equal(record.output_limited, false);
  assert.equal(record.error, null);
  assert.equal(record.closed, true);
  assert.equal(record.signal, null);
  assert.equal(record.code, 0, readFileSync(join(output, record.stderr.file), 'utf8'));
  return readFileSync(join(output, record.stdout.file), 'utf8');
}

let provider;
let configurationHash;
let failure;
const observations = {};
let nativeChecks = null;
try {
  const adapterURL = pathToFileURL(join(packageRoot, 'src/adapters/opencode.js')).href;
  await run(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import{OpenCodeAdapter}from${JSON.stringify(adapterURL)};console.log(JSON.stringify(new OpenCodeAdapter().install(${JSON.stringify(packageRoot)},${JSON.stringify(metadata.version)})));`,
    ],
    'install'
  );
  writeFileSync(join(workspace, 'control-read.txt'), CONTROL_READ);
  writeFileSync(join(workspace, 'blocked.txt'), CONTROL_BLOCKED);
  provider = await createScriptedProvider();
  const configuration = {
    update: 'disable',
    plugins: ['*', pathToFileURL(packageRoot).href],
    model: `loom-control/${CONTROL_MODEL}`,
    providers: {
      'loom-control': {
        name: 'SCRIPTED LOCAL CONTROL - NOT A MODEL',
        package: '@opencode/ai/providers/openai-compatible',
        settings: { baseURL: provider.baseURL, apiKey: 'fixture-only-not-a-real-credential' },
        headers: { 'x-loom-control-token': provider.token },
        models: {
          [CONTROL_MODEL]: {
            capabilities: { tools: true, input: ['text'], output: ['text'] },
            limit: { context: 32768, output: 2048 },
          },
        },
      },
    },
    policies: [
      { action: 'provider.use', resource: '*', effect: 'deny' },
      { action: 'provider.use', resource: 'loom-control', effect: 'allow' },
      ...['shell', 'subagent', 'webfetch', 'websearch'].map((action) => ({
        action: 'tool.use',
        resource: `${action}:*`,
        effect: 'deny',
      })),
    ],
    permissions: [
      { action: 'read', resource: '*', effect: 'allow' },
      { action: 'edit', resource: '*', effect: 'allow' },
      { action: 'edit', resource: 'blocked.txt', effect: 'deny' },
    ],
    mcp: {
      servers: {
        loom: {
          type: 'local',
          command: [process.execPath, join(packageRoot, 'bin/loom.js'), 'mcp-serve'],
          environment: { LOOM_LAZY_TOOLS: '1' },
          disabled: false,
        },
      },
    },
    skills: [join(home, '.config/opencode/skills')],
  };
  const configurationFile = join(home, '.config/opencode/opencode.json');
  json(configurationFile, configuration);
  configurationHash = hash(configurationFile);
  json(join(output, 'preflight.json'), {
    binary,
    package_root: packageRoot,
    workspace,
    home,
    provider_kind: 'scripted-loopback-control-not-model-inference',
    provider_url: provider.baseURL,
    configuration_sha256: configurationHash,
    default_config_before: defaults,
    source_sha256: Object.fromEntries(
      ['package.json', 'plugin.mjs', 'server.js', 'hooks/handlers/health-check.cjs'].map((file) => [
        file,
        hash(join(packageRoot, file)),
      ])
    ),
    fixture_read_sha256: hash(join(workspace, 'control-read.txt')),
    fixture_blocked_sha256: hash(join(workspace, 'blocked.txt')),
    harness_sha256: {
      'tests/acceptance/opencode-tools.mjs': hash(new URL(import.meta.url)),
      'tests/helpers/scripted-provider.mjs': hash(
        new URL('../helpers/scripted-provider.mjs', import.meta.url)
      ),
    },
    genuine_model_runs: 0,
    human_consent: false,
  });
  for (const scenario of ['catalog', 'read', 'deny', 'write']) {
    const text = await run(
      binary,
      [
        'run',
        '--standalone',
        '--format',
        'json',
        '--model',
        `loom-control/${CONTROL_MODEL}`,
        '--title',
        `SCRIPTED NATIVE ${scenario} CONTROL`,
        `LOOM_NATIVE_CONTROL:${scenario} - fixed local control, not a genuine model run.`,
      ],
      scenario
    );
    const events = text
      .trim()
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    observations[scenario] = { events };
    json(join(output, `${scenario}.events.json`), events);
    assert.ok(
      events.every((event) => event.type !== 'error'),
      'Native CLI emitted an error event'
    );
    assert.ok(
      events.some(
        (event) =>
          event.type === 'text' &&
          event.part?.text === `SCRIPTED CONTROL ${scenario} END; NOT A MODEL RESULT`
      ),
      'Missing native end-of-control text event'
    );
    const tools = events.filter((event) => event.type === 'tool_use');
    assert.equal(tools.length, scenario === 'catalog' ? 0 : 1);
    if (scenario !== 'catalog') {
      const tool = tools[0].part;
      assert.equal(tool.id, `control_${scenario}`);
      assert.equal(tool.tool, scenario === 'read' ? 'read' : 'write');
      assert.equal(
        tool.state.input.path,
        {
          read: 'control-read.txt',
          deny: 'blocked.txt',
          write: 'allowed.txt',
        }[scenario]
      );
      if (scenario === 'deny') {
        assert.equal(tool.state.status, 'error');
        assert.equal(tool.state.error, 'Permission denied: edit');
      } else {
        assert.equal(tool.state.status, 'completed');
        assert.ok(typeof tool.state.output === 'string' && tool.state.output.length > 0);
      }
      if (scenario === 'read') assert.ok(tool.state.output.includes(CONTROL_READ.trim()));
    }
    assert.ok(
      provider.requests.some((request) => request.scenario === scenario),
      'No actual provider request'
    );
    assert.ok(
      !provider.requests.some((request) => request.error),
      'Scripted provider rejected the actual host wire shape'
    );
  }
  assert.equal(readFileSync(join(workspace, 'blocked.txt'), 'utf8'), CONTROL_BLOCKED);
  assert.equal(readFileSync(join(workspace, 'control-read.txt'), 'utf8'), CONTROL_READ);
  assert.equal(readFileSync(join(workspace, 'allowed.txt'), 'utf8'), CONTROL_WRITE);
  assert.ok(
    provider.requests.some(
      (request) =>
        request.scenario === 'read' &&
        request.body.messages.some(
          (message) =>
            message.role === 'tool' && JSON.stringify(message.content).includes(CONTROL_READ.trim())
        )
    ),
    'Native read marker was not returned to the provider'
  );
  assert.ok(
    provider.requests.some(
      (request) =>
        request.scenario === 'deny' &&
        request.body.messages.some(
          (message) =>
            message.role === 'tool' &&
            JSON.stringify(message.content).includes('permission.rejected')
        )
    ),
    'No actual native write-denial result was observed'
  );
  assert.equal(provider.requests.length, 7, 'Unexpected extra scripted provider request');
  nativeChecks = {
    read_result_observed: true,
    denied_write_error_observed: true,
    denied_sentinel_unchanged: true,
    allowed_write_effect_observed: true,
    allowed_bytes_sha256: hash(join(workspace, 'allowed.txt')),
    genuine_model_results: false,
  };
} catch (error) {
  failure = error.message;
} finally {
  let providerClosed = provider === undefined;
  try {
    if (provider) await provider.close();
    providerClosed = true;
  } catch (error) {
    failure ||= `Scripted provider cleanup: ${error.message}`;
  }
  const defaultsUnchanged = Object.entries(defaults).every(
    ([file, expected]) => (existsSync(file) ? hash(file) : null) === expected
  );
  const configurationUnchanged = configurationHash
    ? hash(join(home, '.config/opencode/opencode.json')) === configurationHash
    : null;
  if (!defaultsUnchanged) failure ||= 'Default configuration hashes changed';
  if (configurationUnchanged !== true) failure ||= 'Fixture configuration hash missing or changed';
  json(join(output, 'provider.json'), provider?.requests || []);
  const summary = {
    output,
    home,
    workspace,
    binary,
    status: failure ? 'failed' : 'observed',
    failure: failure || null,
    processes,
    scenarios: Object.keys(observations),
    scripted_provider_requests: provider?.requests.length || 0,
    defaults_unchanged: defaultsUnchanged,
    configuration_unchanged: configurationUnchanged,
    provider_closed: providerClosed,
    provider_sha256: hash(join(output, 'provider.json')),
    native_checks: nativeChecks,
    event_files: Object.fromEntries(
      Object.keys(observations).map((scenario) => [
        scenario,
        { file: `${scenario}.events.json`, sha256: hash(join(output, `${scenario}.events.json`)) },
      ])
    ),
    genuine_model_runs: 0,
    genuine_human_assessments: 0,
    native_os_isolation: 'not_assessed',
    host_acceptance: false,
    whole_roadmap_complete: false,
  };
  json(join(output, 'observation.json'), summary);
  console.log(JSON.stringify(summary, null, 2));
  if (failure || !defaultsUnchanged || configurationUnchanged !== true) process.exitCode = 1;
}
