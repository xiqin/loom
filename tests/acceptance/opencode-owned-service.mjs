import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startOwnedOpenCodeService } from '../../scripts/lib/opencode-owned-service.mjs';
import { codexSmokeEnvironment } from '../../src/core/host-smoke.js';
import { recordBenchmarkProcess } from '../../src/core/benchmark-process.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const [binary, target] = process.argv.slice(2);
assert.ok(binary && target && process.argv.length === 4);
const directory = resolve(target);
mkdirSync(directory);
const temp = realpathSync(tmpdir());
const runtime = mkdtempSync(join(temp, 'loom-owned-lifecycle-'));
const home = join(runtime, 'home');
mkdirSync(join(home, '.config/opencode'), { recursive: true });
writeFileSync(
  join(home, '.config/opencode/opencode.json'),
  JSON.stringify({
    update: 'disable',
    plugins: [],
    mcp: {},
    skills: [],
    policies: [{ action: 'provider.use', resource: '*', effect: 'deny' }],
  }),
  { flag: 'wx' }
);
const password = randomUUID();
const env = {
  ...codexSmokeEnvironment(home),
  APPDATA: join(home, 'AppData/Roaming'),
  LOCALAPPDATA: join(home, 'AppData/Local'),
  XDG_CONFIG_HOME: join(home, '.config'),
  XDG_DATA_HOME: join(home, '.local/share'),
  XDG_CACHE_HOME: join(home, '.cache'),
  XDG_STATE_HOME: join(home, '.local/state'),
  TEMP: runtime,
  TMP: runtime,
  CI: '1',
  NO_COLOR: '1',
};
const sources = [
  'scripts/lib/opencode-owned-service.mjs',
  'scripts/lib/grok47-pilot-client.mjs',
  'tests/acceptance/opencode-owned-service.mjs',
];
const hash = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');
const sourceHashes = Object.fromEntries(sources.map((file) => [file, hash(join(root, file))]));
const service = startOwnedOpenCodeService({ binary, cwd: runtime, env, password });
const watchdog = setTimeout(() => service.stop(), 65000);
const result = {
  schema_version: 1,
  authority: 'real-host-zero-model-lifecycle-not-development-acceptance',
  ok: false,
  stage: 'readiness',
  prompts_submitted: 0,
  controller_model_requests: 0,
  source_hashes: sourceHashes,
};
let session;
let deadline;
try {
  await service.ready();
  assert.ok(Array.isArray((await service.metadata('models')).data));
  result.model_catalogue_route_verified = true;
  result.stage = 'session-lifecycle';
  const created = await service.metadata('create', { payload: { title: 'LOOM owned lifecycle' } });
  session = created.data.id;
  assert.match(session, /^ses_[A-Za-z0-9]+$/);
  const readback = await service.metadata('session', { id: session });
  assert.equal(readback.data.id, session);
  assert.equal(readback.data.title, 'LOOM owned lifecycle');
  const modelRef = { providerID: 'seasun', id: 'grok-4.7', variant: 'default' };
  const configured = await service.metadata('create', {
    payload: {
      title: 'LOOM model-reference metadata only',
      model: modelRef,
      permissions: [{ action: '*', resource: '*', effect: 'deny' }],
      location: { directory: runtime },
    },
  });
  try {
    const configuredReadback = (await service.metadata('session', { id: configured.data.id })).data;
    assert.deepEqual(configuredReadback.model, modelRef);
    assert.deepEqual(configuredReadback.permissions, [
      { action: '*', resource: '*', effect: 'deny' },
    ]);
    assert.equal(resolve(configuredReadback.location.directory), resolve(runtime));
    assert.deepEqual((await service.metadata('messages', { id: configured.data.id })).data, []);
    result.explicit_default_variant_readback = true;
  } finally {
    await service.metadata('remove', { id: configured.data.id });
    await service.metadata('absent', { id: configured.data.id });
  }
  assert.deepEqual((await service.metadata('messages', { id: session })).data, []);
  assert.deepEqual(await service.interrupt(session), { status: 'observed', interrupted: false });
  await service.metadata('remove', { id: session });
  await service.metadata('absent', { id: session });
  result.empty_session_deleted = true;
  session = (await service.metadata('create', { payload: { title: 'LOOM deadline idle only' } }))
    .data.id;
  result.stage = 'client-validation';
  const validation = spawnSync(
    process.execPath,
    [join(root, 'scripts/lib/grok47-pilot-client.mjs'), '--validate'],
    {
      cwd: runtime,
      input: JSON.stringify({
        password,
        port: service.state.port,
        session_id: session,
        prompt:
          'Read TASK.md and the listed source. Implement only the allowed change and add the persistent regression test. The operator runs tests; keep the final Chinese candidate summary short.',
      }),
      windowsHide: true,
      encoding: 'utf8',
      timeout: 10000,
    }
  );
  assert.equal(validation.status, 0);
  assert.equal(validation.stdout.trim(), 'PINNED_NATIVE_CLIENT_VALIDATED_NO_TASK_SENT');
  result.client_validated_without_task = true;
  result.stage = 'deadline';
  const port = service.state.port;
  deadline = service.armDeadline(session, 2000);
  const control = await recordBenchmarkProcess({
    directory,
    prefix: 'node-control',
    command: process.execPath,
    args: ['-e', "console.log('NODE_CONTROL_ONLY');setTimeout(()=>{},60000)"],
    cwd: runtime,
    timeoutMs: 2000,
  });
  assert.equal(control.timed_out, true);
  result.process = control;
  result.service = await service.close();
  assert.equal(result.service.closed, true);
  result.deadline = await deadline.finish();
  assert.equal(result.deadline.expired, true);
  assert.deepEqual(result.deadline.interrupt, { status: 'observed', interrupted: false });
  await assert.rejects(
    fetch(`http://127.0.0.1:${port}/api/info`, { signal: AbortSignal.timeout(1000) })
  );
  result.port_unreachable_after_stop = true;
  result.stage = 'verified';
  result.ok = true;
} catch {
  result.failure = `Zero-model lifecycle failed at ${result.stage}`;
} finally {
  result.service = await service.close();
  if (deadline) result.deadline = await deadline.finish();
  clearTimeout(watchdog);
  result.requests = service.requests;
  result.runtime_removed = false;
  if (result.service.closed) {
    assert.equal(dirname(realpathSync(runtime)), temp);
    assert.ok(basename(runtime).startsWith('loom-owned-lifecycle-'));
    rmSync(runtime, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    result.runtime_removed = !existsSync(runtime);
  }
}
assert.equal(JSON.stringify(result).includes(password), false);
assert.equal(JSON.stringify(result).includes(session), false);
assert.deepEqual(
  Object.fromEntries(sources.map((file) => [file, hash(join(root, file))])),
  sourceHashes
);
result.ok &&= result.runtime_removed && result.service.closed;
writeFileSync(join(directory, 'result.json'), `${JSON.stringify(result, null, 2)}\n`, {
  flag: 'wx',
});
console.log(JSON.stringify({ directory, ok: result.ok, stage: result.stage }));
if (!result.ok) process.exitCode = 1;
