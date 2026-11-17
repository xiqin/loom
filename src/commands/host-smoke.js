// @ts-check
import { resolve } from 'node:path';
import { checkHostSmoke, runCodexHostSmoke } from '../core/host-smoke.js';

/** @param {string} action
 * @param {{cwd?:string,specDir:string,codexBin?:string,timeoutMs?:string,run?:string}} options
 */
export default async function hostSmokeCommand(action, options) {
  try {
    const context = {
      projectRoot: resolve(options.cwd || process.cwd()),
      specDir: options.specDir,
    };
    const result =
      action === 'run'
        ? await runCodexHostSmoke({
            ...context,
            command: options.codexBin,
            timeoutMs: options.timeoutMs === undefined ? undefined : Number(options.timeoutMs),
          })
        : action === 'check' && options.run
          ? checkHostSmoke({ ...context, runId: options.run })
          : { ok: false, error: 'Unknown host-smoke action or missing run ID' };
    console.log(JSON.stringify(result, null, 2));
    if (!result.ok) process.exitCode = 1;
    return result;
  } catch (error) {
    const result = { ok: false, error: error instanceof Error ? error.message : String(error) };
    console.log(JSON.stringify(result, null, 2));
    process.exitCode = 1;
    return result;
  }
}
