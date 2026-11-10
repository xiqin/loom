import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { observeOpenCodePermissions } from '../helpers/opencode-permissions.mjs';

const [binary, selected] = process.argv.slice(2);
if (process.platform !== 'win32')
  throw new Error('This installed-host harness currently supports Windows only');
if (!binary || !selected)
  throw new Error('Pass actual executable and a completed fixture directory');
const fixture = resolve(selected);
const previous = JSON.parse(readFileSync(join(fixture, 'preflight.json'), 'utf8'));
const { home, workspace } = previous;
const fileHash = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');
if (!previous.package_root || !previous.default_config_before) {
  throw new Error('Fixture must declare its package root and default configuration hash baseline');
}
const permissionMode = process.argv.includes('--permissions');
if (permissionMode && previous.permission_probe !== true) {
  throw new Error('Fixture must explicitly declare permission_probe: true');
}
const permissionConfig = join(home, '.config/opencode/opencode.json');
if (
  permissionMode &&
  (!/^[a-f0-9]{64}$/.test(previous.configuration_sha256 || '') ||
    !existsSync(permissionConfig) ||
    fileHash(permissionConfig) !== previous.configuration_sha256)
) {
  throw new Error('Permission fixture configuration binding is missing or stale');
}
const output = join(fixture, `persistent-${Date.now()}`);
mkdirSync(output);
const env = {};
const password = randomUUID();
for (const key of ['SystemRoot', 'WINDIR', 'COMSPEC', 'PATHEXT', 'TEMP', 'TMP']) {
  if (process.env[key]) env[key] = process.env[key];
}
Object.assign(env, {
  PATH: `${resolve(process.execPath, '..')};${process.env.SystemRoot}\\System32`,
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
  OPENCODE_PASSWORD: password,
});
const args = ['serve', '--hostname', '127.0.0.1', '--port', '0'];
const child = spawn(binary, args, { cwd: workspace, env, windowsHide: true });
const chunks = { stdout: [], stderr: [] };
let bytes = 0;
let baseUrl;
let closed = false;
let failure;
const completion = new Promise((done) => {
  child.on('error', (error) => {
    failure = error.message;
  });
  child.on('close', (code, signal) => {
    closed = true;
    done({ code, signal });
  });
});
for (const stream of ['stdout', 'stderr']) {
  child[stream].on('data', (chunk) => {
    bytes += chunk.length;
    if (bytes > 2 * 1024 * 1024) {
      failure = 'Server output exceeded two MiB';
      return;
    }
    chunks[stream].push(chunk);
    const text = Buffer.concat(chunks[stream]).toString('utf8');
    baseUrl ||= text.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
  });
}
const requests = [];
const start = Date.now();
const overallDeadline = start + 60000;
const wait = (ms) => new Promise((done) => setTimeout(done, ms));
let result = {};
let permissionObservation = null;
let traceBytes = 0;
async function request(path, method = 'GET', body) {
  const remaining = overallDeadline - Date.now();
  if (closed || failure) throw new Error(failure || 'Owned server stopped');
  if (remaining < 1 || requests.length >= 256)
    throw new Error('Installed-host request/time budget exceeded');
  const response = await fetch(new URL(path, baseUrl), {
    method,
    signal: AbortSignal.timeout(Math.min(3000, remaining)),
    redirect: 'error',
    headers: {
      authorization: `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const reader = response.body?.getReader();
  const content = [];
  let size = 0;
  if (reader) {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.length;
      traceBytes += chunk.value.length;
      if (size > 1024 * 1024 || traceBytes > 8 * 1024 * 1024) {
        await reader.cancel();
        throw new Error('Installed-host HTTP response/trace exceeded its byte budget');
      }
      content.push(chunk.value);
    }
  }
  const text = Buffer.concat(content).toString('utf8');
  const value = { status: response.status, body: text.trim() ? JSON.parse(text) : null };
  requests.push({ resource: path, method, observed_at: new Date().toISOString(), ...value });
  return value;
}
async function terminateOwnedServer() {
  if (!closed && child.pid) {
    await new Promise((done) => {
      const killer = spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], {
        windowsHide: true,
        stdio: 'ignore',
      });
      const timer = setTimeout(() => {
        killer.kill();
        child.kill();
        done();
      }, 5000);
      const finish = () => {
        clearTimeout(timer);
        done();
      };
      killer.on('error', () => {
        child.kill();
        finish();
      });
      killer.on('close', finish);
    });
  }
  const ended = await new Promise((done) => {
    const timer = setTimeout(() => done(null), 5000);
    completion.then((value) => {
      clearTimeout(timer);
      done(value);
    });
  });
  if (ended) return ended;
  failure ||= 'Owned server did not close after bounded cleanup';
  child.stdin?.destroy();
  child.stdout?.destroy();
  child.stderr?.destroy();
  child.unref();
  return { code: null, signal: null };
}
try {
  while (!baseUrl && !closed && !failure && Date.now() - start < 15000) await wait(100);
  if (!baseUrl) throw new Error(failure || 'Owned server did not publish its loopback URL');
  for (const resource of ['config', 'plugin', 'mcp', 'skill', 'command']) {
    let value;
    const deadline = Date.now() + 8000;
    do {
      value = await request(`/api/${resource}`);
      if (value.status !== 200) break;
      const data = value.body.data;
      const ready =
        resource === 'config' ||
        (resource === 'plugin' &&
          data?.some((row) => row.id === 'loom-engineering' && row.state?.status === 'active')) ||
        (resource === 'mcp' &&
          data?.some((row) => row.name === 'loom' && row.status?.status === 'connected')) ||
        (resource === 'skill' && data?.filter((row) => row.id?.startsWith('loom-')).length >= 22) ||
        (resource === 'command' && data?.some((row) => row.name?.startsWith('loom:')));
      if (ready) break;
      await wait(200);
    } while (Date.now() < deadline);
    result[resource] = value;
  }
  if (permissionMode) permissionObservation = await observeOpenCodePermissions(request);
} catch (error) {
  failure = error.message;
} finally {
  const ended = await terminateOwnedServer();
  const logs = {};
  for (const stream of ['stdout', 'stderr']) {
    const content = Buffer.from(
      Buffer.concat(chunks[stream])
        .toString('utf8')
        .replaceAll(password, '<fixture-secret-redacted>')
    );
    const file = `${stream}.log`;
    writeFileSync(join(output, file), content);
    logs[stream] = { file, sha256: createHash('sha256').update(content).digest('hex') };
  }
  const summary = {
    binary,
    args,
    workspace,
    output,
    owned_process: { pid: child.pid, ...ended, closed },
    failure: failure || null,
    observations: result,
    logs,
    request_count: requests.length,
    model_invocations: 0,
    entry_manifest:
      JSON.parse(readFileSync(join(previous.package_root || process.cwd(), 'package.json'), 'utf8'))
        .exports || null,
    repository_loom_absent: !existsSync(join(process.cwd(), '.loom')),
    host_acceptance: false,
    permission_observation: permissionObservation,
  };
  writeFileSync(join(output, 'requests.json'), `${JSON.stringify(requests, null, 2)}\n`);
  writeFileSync(join(output, 'observation.json'), `${JSON.stringify(summary, null, 2)}\n`);
  const compact = Object.fromEntries(
    Object.entries(result).map(([resource, value]) => [
      resource,
      {
        status: value.status,
        total: value.body.data?.length || 0,
        data: Array.isArray(value.body.data)
          ? value.body.data
              .filter((row) => (row.id || row.name)?.startsWith('loom'))
              .map((row) => ({
                id: row.id || row.name,
                state: row.state || row.status || null,
              }))
          : null,
      },
    ])
  );
  console.log(JSON.stringify({ ...summary, observations: compact }, null, 2));
  const pluginActive = result.plugin?.body.data?.some(
    (row) => row.id === 'loom-engineering' && row.state?.status === 'active'
  );
  const mcpConnected = result.mcp?.body.data?.some(
    (row) => row.name === 'loom' && row.status?.status === 'connected'
  );
  const skillCount =
    result.skill?.body.data?.filter(
      (row) => row.id?.startsWith('loom-') && resolve(row.path).startsWith(resolve(home))
    ).length || 0;
  const commandCount =
    result.command?.body.data?.filter((row) => row.name?.startsWith('loom:')).length || 0;
  const checks = {
    plugin_active: pluginActive === true,
    mcp_connected: mcpConnected === true,
    local_loom_skills: skillCount,
    mcp_commands: commandCount,
    process_closed: closed,
    model_invocations: 0,
    host_acceptance: false,
    termination: 'owned-process-tree-cleanup-not-host-runtime-failure',
    legacy_skill_root_isolation: 'not_enforced',
    permission_protocol: permissionMode ? permissionObservation : null,
    permission_process_matches: permissionMode
      ? permissionObservation?.server_pid === child.pid
      : null,
    permission_fixture_unchanged: permissionMode
      ? existsSync(permissionConfig) && fileHash(permissionConfig) === previous.configuration_sha256
      : null,
    default_config_unchanged: Object.entries(previous.default_config_before).every(
      ([file, expected]) => {
        const actual = existsSync(file) ? fileHash(file) : null;
        return actual === expected;
      }
    ),
  };
  writeFileSync(join(output, 'checks.json'), `${JSON.stringify(checks, null, 2)}\n`);
  console.log(JSON.stringify({ checks, output }, null, 2));
  if (
    failure ||
    !pluginActive ||
    !mcpConnected ||
    skillCount < 22 ||
    commandCount < 4 ||
    !closed ||
    (permissionMode && permissionObservation === null) ||
    (permissionMode && !checks.permission_process_matches) ||
    (permissionMode && !checks.permission_fixture_unchanged) ||
    !checks.default_config_unchanged
  ) {
    process.exitCode = 1;
  }
}
