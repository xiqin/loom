// Protocol/lifecycle fixture, never a genuine Codex or model observation.
import { createInterface } from 'node:readline';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

const modes = new Set(process.argv.slice(2));
const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const state = join(process.env.CODEX_HOME || process.cwd(), 'peer-metadata.json');
const pendingServer = new Map();
let descendant;
function handleTransportMode(request) {
  if (modes.has('--silence')) return true;
  if (modes.has('--malformed')) {
    process.stdout.write('not-json\n');
    return true;
  }
  if (modes.has('--oversized')) {
    process.stdout.write('x'.repeat(3 * 1024 * 1024));
    return true;
  }
  if (modes.has('--stderr-limit')) {
    process.stderr.write('x'.repeat(3 * 1024 * 1024));
    return true;
  }
  if (modes.has('--exit')) {
    process.exit(0);
  }
  if (modes.has('--approval') || modes.has('--unknown-request')) {
    pendingServer.set(99, request.id);
    send({
      id: 99,
      method: modes.has('--approval') ? 'item/commandExecution/requestApproval' : 'unknown/request',
      params: {},
    });
    return true;
  }
  return false;
}

function commandResult(request) {
  const writing = request.params.command.at(-1).includes('writeFileSync');
  if (writing && modes.has('--deny-write'))
    return { exitCode: 1, stdout: '', stderr: 'Fixture denial' };
  const executed = spawnSync(request.params.command[0], request.params.command.slice(1), {
    cwd: request.params.cwd,
    encoding: 'utf8',
    windowsHide: true,
  });
  if (writing && modes.has('--timeout-after-write')) return null;
  if (writing && modes.has('--error-after-write')) {
    send({
      id: request.id,
      error: { code: -32000, message: 'Fixture error after the actual write' },
    });
    return null;
  }
  return {
    exitCode: executed.status,
    stdout: executed.stdout || '',
    stderr: executed.stderr || '',
  };
}

const input = createInterface({ input: process.stdin });
input.on('line', (line) => {
  const request = JSON.parse(line);
  if (!request.method) {
    const original = pendingServer.get(request.id);
    if (original) {
      pendingServer.delete(request.id);
      send({ id: original, result: request });
    }
    return;
  }
  if (request.method === 'initialized' || handleTransportMode(request)) return;
  let result;
  if (request.method === 'initialize') {
    if (modes.has('--descendant')) {
      descendant = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], {
        windowsHide: true,
        stdio: ['ignore', 'ignore', 'ignore'],
      });
    }
    result = {
      userAgent: 'loom-protocol-fixture-not-codex',
      descendantPid: descendant?.pid || null,
    };
  } else if (request.method === 'mcpServerStatus/list') {
    result = modes.has('--no-tools')
      ? { data: [] }
      : {
          data: [
            {
              name: 'loom_smoke',
              tools: { loom_list_capabilities: { name: 'loom_list_capabilities' } },
            },
          ],
        };
  } else if (request.method === 'command/exec') {
    result = commandResult(request);
    if (!result) return;
  } else if (request.method === 'thread/start') result = { thread: { id: 'fixture-thread' } };
  else if (request.method === 'thread/name/set') {
    writeFileSync(
      state,
      JSON.stringify({ id: request.params.threadId, name: request.params.name })
    );
    result = {};
  } else if (request.method === 'mcpServer/tool/call')
    result = {
      content: [{ type: 'text', text: JSON.stringify({ groups: [{ group: 'fixture-only' }] }) }],
    };
  else if (request.method === 'thread/resume') {
    const metadata = JSON.parse(readFileSync(state, 'utf8'));
    result = { thread: { ...metadata, ...(modes.has('--bad-recovery') ? { name: 'wrong' } : {}) } };
  } else result = {};
  if (modes.has('--partial')) {
    const bytes = `${JSON.stringify({ id: request.id, result })}\n`;
    process.stdout.write(bytes.slice(0, 3));
    setTimeout(() => process.stdout.write(bytes.slice(3)), 5);
  } else send({ id: request.id, result });
  if (modes.has('--duplicate')) send({ id: request.id, result });
});
