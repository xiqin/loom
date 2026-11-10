// @ts-check
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { discoverQualityTools, loadQualityProfile } from '../core/quality-profile.js';
import {
  bindQualityProfile,
  runQualityProfile,
  validateQualityReport,
} from '../core/quality-runner.js';

/** @param {unknown} value @param {string} name */
function required(value, name) {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${name} is required`);
  return value;
}

/**
 * @param {string} action
 * @param {{cwd?: string, profile?: string, specDir?: string, replace?: boolean,
 * signingKey?: string, publicKey?: string, requireTrusted?: boolean}} options
 */
export default async function qualityCommand(action, options) {
  const projectRoot = resolve(options.cwd || process.cwd());
  try {
    /** @type {Record<string, unknown> & {ok?: boolean}} */
    let result;
    if (action === 'discover') result = discoverQualityTools(projectRoot);
    else if (action === 'inspect') {
      const loaded = loadQualityProfile(projectRoot, required(options.profile, 'profile'));
      result = {
        ok: true,
        profile: loaded.profile,
        inputs: loaded.inputs,
        executed: false,
        human_review: 'not_assessed',
      };
    } else if (action === 'bind') {
      result = bindQualityProfile({
        projectRoot,
        specDir: required(options.specDir, 'spec-dir'),
        profileFile: required(options.profile, 'profile'),
        replace: options.replace === true,
      });
    } else if (action === 'run') {
      result = await runQualityProfile({
        projectRoot,
        specDir: required(options.specDir, 'spec-dir'),
        signingKeyFile: options.signingKey,
      });
    } else if (action === 'check') {
      const trustedPublicKey = options.publicKey
        ? readFileSync(resolve(projectRoot, options.publicKey), 'utf8')
        : undefined;
      result = {
        ...validateQualityReport({
          projectRoot,
          specDir: required(options.specDir, 'spec-dir'),
          trustedPublicKey,
          requireTrusted: options.requireTrusted === true,
        }),
      };
    } else throw new Error(`Unknown quality action: ${action}`);
    if (result.ok === false) process.exitCode = 1;
    console.log(JSON.stringify(result, null, 2));
    return result;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`Quality ${action} failed: ${message}`);
    process.exitCode = 1;
    return { ok: false, error: message };
  }
}
