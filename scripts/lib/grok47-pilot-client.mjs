import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const binary = 'I:/nvmNodejs/nodejs/node_modules/@opencode/cli/bin/opencode.exe';
const binaryHash = '39b9df25675050b1162e30d09326231bde84bf6db9c63605d1a68221bd091517';
const prompt =
  'Read TASK.md and the listed source. Implement only the allowed change and add the persistent regression test. The operator runs tests; keep the final Chinese candidate summary short.';

try {
  const mode = process.argv[2];
  assert.ok(process.argv.length === 3 && ['--validate', '--execute'].includes(mode));
  const chunks = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    bytes += chunk.length;
    assert.ok(bytes <= 8192);
    chunks.push(chunk);
  }
  const input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  assert.deepEqual(Object.keys(input).sort(), ['password', 'port', 'prompt', 'session_id']);
  assert.ok(Number.isSafeInteger(input.port) && input.port > 0 && input.port <= 65535);
  assert.match(input.session_id, /^ses_[A-Za-z0-9]{1,128}$/);
  assert.match(input.password, /^[A-Za-z0-9-]{16,128}$/);
  assert.equal(input.prompt, prompt);
  assert.equal(createHash('sha256').update(readFileSync(binary)).digest('hex'), binaryHash);
  if (mode === '--validate') {
    console.log('PINNED_NATIVE_CLIENT_VALIDATED_NO_TASK_SENT');
  } else {
    const child = spawn(
      binary,
      [
        'run',
        '--server',
        `http://127.0.0.1:${input.port}`,
        '--session',
        input.session_id,
        '--model',
        'seasun/grok-4.7',
        '--agent',
        'loom-economy-pilot',
        '--format',
        'json',
        input.prompt,
      ],
      {
        cwd: process.cwd(),
        env: { ...process.env, OPENCODE_PASSWORD: input.password },
        windowsHide: true,
        stdio: ['ignore', 'inherit', 'inherit'],
      }
    );
    child.on('error', () => {
      console.error('PINNED_NATIVE_CLIENT_SPAWN_FAILED');
      process.exitCode = 1;
    });
    child.on('close', (code) => {
      process.exitCode = code ?? 1;
    });
  }
} catch {
  console.error('PINNED_NATIVE_CLIENT_ADMISSION_REJECTED');
  process.exitCode = 1;
}
