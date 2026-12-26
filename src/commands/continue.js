import {
  bindContinuation,
  inspectContinuationStatus,
  pauseContinuation,
  planNextContinuationStep,
  readContinuationRecord,
  resumeContinuation,
} from '../core/continuation-controller.js';
import { resolvePipelineDir } from '../core/spec-dir.js';
import { resolve } from 'node:path';

export default async function continueCommand(action, options = {}) {
  try {
    const projectRoot = resolve(options.cwd || process.cwd());
    let result;
    if (action === 'bind') {
      result = bindContinuation({
        projectRoot,
        specDir: options.specDir,
        host: options.host || 'generic',
      });
    } else if (action === 'pause') {
      result = pauseContinuation({
        projectRoot,
        specDir: options.specDir,
        reason: options.reason || 'paused',
      });
    } else if (action === 'resume') {
      result = resumeContinuation({ projectRoot, specDir: options.specDir });
    } else if (action === 'next') {
      result = planNextContinuationStep({ projectRoot, specDir: options.specDir });
    } else if (action === 'status') {
      const specAbs = resolvePipelineDir(projectRoot, options.specDir);
      result = {
        ok: true,
        record: readContinuationRecord(specAbs),
        inspection: inspectContinuationStatus({ projectRoot, specDir: specAbs }),
      };
    } else {
      throw new Error(`Unknown continue action: ${action}`);
    }
    console.log(JSON.stringify(result, null, 2));
    if (result && result.ok === false) process.exitCode = 1;
    return result;
  } catch (error) {
    const res = { ok: false, error: error.message };
    console.error(JSON.stringify(res, null, 2));
    process.exitCode = 1;
    return res;
  }
}
