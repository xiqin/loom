// @ts-check
import { startVitest } from 'vitest/node';
import { fileURLToPath } from 'node:url';
import { resolveDevelopmentTests } from '../check-development.mjs';

const files = resolveDevelopmentTests(process.argv.slice(2));
if (!files.length) throw new Error('需要明确指定测试文件；不自动运行全量套件');

const context = await startVitest('test', [], {
  root: fileURLToPath(new URL('../../', import.meta.url)),
  include: files,
  watch: false,
  passWithNoTests: false,
  allowOnly: false,
});
await context.close();
