import { resolve } from 'node:path';
import { buildCliModelIdentity } from '../core/model-identity.js';
import { recordReview } from '../core/review-gates.js';

export default function reviewCommand(options) {
  let reviewedBy;
  try {
    reviewedBy = buildCliModelIdentity(
      {
        host: options.host,
        model: options.model,
        tier: options.tier,
        identitySource: options.identitySource,
      },
      'reviewed_by'
    );
  } catch (error) {
    const result = { ok: false, errors: [error.message] };
    console.log(JSON.stringify(result, null, 2));
    process.exitCode = 1;
    return result;
  }

  const result = recordReview({
    projectRoot: resolve(options.cwd || process.cwd()),
    specDir: options.specDir,
    taskId: options.task,
    role: options.role,
    actor: options.actor,
    verdict: options.verdict,
    reportFile: options.reportFile,
    findingsFile: options.findingsFile,
    signingKeyFile: options.signingKey,
    reviewedBy
  });
  console.log(JSON.stringify(result, null, 2));
  if (!result.ok || result.verdict !== 'pass') process.exitCode = 1;
  return result;
}
