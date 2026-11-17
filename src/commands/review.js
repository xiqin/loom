import { resolve } from 'node:path';
import { recordReview } from '../core/review-gates.js';

export default function reviewCommand(options) {
  const result = recordReview({
    projectRoot: resolve(options.cwd || process.cwd()),
    specDir: options.specDir,
    taskId: options.task,
    role: options.role,
    actor: options.actor,
    verdict: options.verdict,
    reportFile: options.reportFile,
    findingsFile: options.findingsFile,
    signingKeyFile: options.signingKey
  });
  console.log(JSON.stringify(result, null, 2));
  if (!result.ok || result.verdict !== 'pass') process.exitCode = 1;
  return result;
}
