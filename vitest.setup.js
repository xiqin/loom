import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';

// Prevent Claude CLI calls during tests
process.env.CI = '1';

if (process.platform === 'win32') {
  // Git expands Windows 8.3 aliases when reporting the worktree root.
  const temp = realpathSync.native(tmpdir());
  process.env.TEMP = temp;
  process.env.TMP = temp;
}
