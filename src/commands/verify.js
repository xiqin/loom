import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runVerification } from '../core/verification-runner.js';
import { validateReceiptFile } from '../core/receipts.js';

export default async function verifyCommand(mode, options, command, args) {
  try {
    const root = resolve(options.cwd || process.cwd());
    let result;
    if (mode === 'run') {
      result = await runVerification({
        projectRoot: root,
        specDir: options.specDir,
        command,
        args,
        stage: options.stage,
        timeoutMs: Number(options.timeout),
        signingKeyFile: options.signingKey,
        requirements: options.requirement || [],
        behaviors: options.behavior || [],
        resolvedFindings: options.resolves || []
      });
    } else {
      const receiptPath = resolve(root, options.receipt);
      const reviewReceipt = options.requireTrusted === true &&
        JSON.parse(readFileSync(receiptPath, 'utf8')).schema_version === 3;
      const checked = validateReceiptFile(receiptPath, [], {
        specDir: options.specDir ? resolve(root, options.specDir) : undefined,
        projectRoot: root,
        requireVersionBinding: true,
        requireRunner: options.requireTrusted === true && !reviewReceipt,
        requireSignature: options.requireTrusted === true,
        trustedPublicKey: options.publicKey ? readFileSync(resolve(root, options.publicKey), 'utf8') : undefined
      });
      result = {
        ok: checked.ok && checked.receipt?.verdict === 'pass',
        errors: checked.errors,
        verdict: checked.receipt?.verdict || null,
        authenticated: checked.authenticated === true,
        version_bound: checked.versionBound === true
      };
    }
    console.log(JSON.stringify(result, null, 2));
    if (!result.ok) process.exitCode = 1;
    return result;
  } catch (error) {
    const result = { ok: false, errors: [error.message] };
    console.error(JSON.stringify(result));
    process.exitCode = 1;
    return result;
  }
}
