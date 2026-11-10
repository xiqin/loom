import { spawn } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const [mode, directory, lifetime = '30000'] = process.argv.slice(2);
const deadline = setTimeout(() => process.exit(3), Number(lifetime));
if (mode === 'leaf') {
  writeFileSync(join(directory, 'leaf.json'), JSON.stringify({ pid: process.pid }));
} else {
  const leaf = spawn(
    process.execPath,
    [fileURLToPath(import.meta.url), 'leaf', directory, lifetime],
    {
      windowsHide: true,
      stdio: ['ignore', 'inherit', 'inherit'],
    }
  );
  writeFileSync(
    join(directory, 'tree.json'),
    JSON.stringify({ pid: process.pid, leaf_pid: leaf.pid, owner_pid: process.ppid })
  );
  const stop = setInterval(() => {
    if (existsSync(join(directory, 'release'))) leaf.kill('SIGKILL');
  }, 10);
  leaf.on('close', () => {
    clearInterval(stop);
    clearTimeout(deadline);
  });
  console.log('tree ready');
}
