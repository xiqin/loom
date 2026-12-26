import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runVerification } from '../core/verification-runner.js';
import { runLiveVerification } from '../core/live-verification-runner.js';
import { validateReceiptFile } from '../core/receipts.js';

function runStandardVerify(root, options, command, args) {
  return runVerification({
    projectRoot: root,
    specDir: options.specDir,
    command,
    args,
    stage: options.stage,
    timeoutMs: Number(options.timeout),
    signingKeyFile: options.signingKey,
    requirements: options.requirement || [],
    behaviors: options.behavior || [],
    resolvedFindings: options.resolves || [],
    assumptions: options.assumption || [],
    unverified: options.unverified || [],
  });
}

function runLiveVerify(root, options) {
  return runLiveVerification({
    projectRoot: root,
    specDir: options.specDir,
    configFile: options.config || null,
    startCommand: options.start || null,
    startArgs: options.startArg || [],
    healthUrl: options.healthUrl || null,
    healthCommand: options.healthCmd || null,
    healthArgs: options.healthArg || [],
    healthTimeoutMs: Number(options.healthTimeout || 15000),
    probeUrl: options.probeUrl || null,
    probeCommand: options.probeCmd || null,
    probeArgs: options.probeArg || [],
    stage: options.stage,
    timeoutMs: Number(options.timeout || 120000),
    signingKeyFile: options.signingKey || null,
    requirements: options.requirement || [],
    behaviors: options.behavior || [],
    resolvedFindings: options.resolves || [],
    assumptions: options.assumption || [],
    unverified: options.unverified || [],
  });
}

function runCheckVerify(root, options) {
  const receiptPath = resolve(root, options.receipt);
  const reviewReceipt = options.requireTrusted === true &&
    JSON.parse(readFileSync(receiptPath, 'utf8')).schema_version === 3;
  const checked = validateReceiptFile(receiptPath, [], {
    specDir: options.specDir ? resolve(root, options.specDir) : undefined,
    projectRoot: root,
    requireVersionBinding: true,
    requireRunner: options.requireTrusted === true && !reviewReceipt,
    requireSignature: options.requireTrusted === true,
    trustedPublicKey: options.publicKey ? readFileSync(resolve(root, options.publicKey), 'utf8') : undefined,
  });
  return {
    ok: checked.ok && checked.receipt?.verdict === 'pass',
    errors: checked.errors,
    verdict: checked.receipt?.verdict || null,
    authenticated: checked.authenticated === true,
    version_bound: checked.versionBound === true,
  };
}

export default async function verifyCommand(mode, options, command, args) {
  try {
    const root = resolve(options.cwd || process.cwd());
    const result = mode === 'run'
      ? await runStandardVerify(root, options, command, args)
      : mode === 'live'
        ? await runLiveVerify(root, options)
        : runCheckVerify(root, options);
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
