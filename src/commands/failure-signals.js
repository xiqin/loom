// @ts-check
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { captureCodeSnapshot } from '../core/code-snapshot.js';
import {
  inspectFailureSignals,
  runFailureSignals,
  validateFailureSignalReport,
} from '../core/failure-signals.js';

/**
 * @param {string} action
 * @param {{cwd?: string, specDir?: string, signingKey?: string, publicKey?: string,
 * requireTrusted?: boolean, behavior?: string[]}} options
 */
export default async function failureSignalsCommand(action, options) {
  const projectRoot = resolve(options.cwd || process.cwd());
  try {
    let result;
    if (action === 'snapshot')
      result = { ok: true, snapshot: captureCodeSnapshot(projectRoot), authenticated: false };
    else {
      if (!options.specDir) throw new Error('spec-dir is required');
      const context = { projectRoot, specDir: options.specDir };
      if (action === 'inspect') result = inspectFailureSignals(context);
      else if (action === 'run')
        result = await runFailureSignals({ ...context, signingKeyFile: options.signingKey });
      else if (action === 'check')
        result = validateFailureSignalReport({
          ...context,
          requiredBehaviors: options.behavior || [],
          requireTrusted: options.requireTrusted === true,
          ...(options.publicKey
            ? { trustedPublicKey: readFileSync(resolve(projectRoot, options.publicKey), 'utf8') }
            : {}),
        });
      else throw new Error(`Unknown failure-signals action: ${action}`);
    }
    if (!result.ok) process.exitCode = 1;
    console.log(JSON.stringify(result, null, 2));
    return result;
  } catch (error) {
    const result = {
      ok: false,
      errors: [error instanceof Error ? error.message : String(error)],
      authenticated: false,
    };
    console.log(JSON.stringify(result, null, 2));
    process.exitCode = 1;
    return result;
  }
}
