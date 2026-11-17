// @ts-check
import { resolve } from 'node:path';
import { prepareMaintenanceReview, readMaintenanceReview } from '../core/benchmark-review-pack.js';
import {
  checkMaintenanceSession,
  reportMaintenanceReview,
  startMaintenanceSession,
  submitMaintenanceReview,
} from '../core/benchmark-review-session.js';

/** @param {unknown} value @param {string} label */
function required(value, label) {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${label} is required`);
  return value;
}

/** @param {string} action
 * @param {{cwd?:string,specDir:string,sourceSpecDir?:string,runs?:string[],includeHoldout?:boolean,
 * pack?:string,case?:string,session?:string,response?:string,execute?:boolean,timeoutMs?:string}} options
 */
export default async function benchmarkReviewCommand(action, options) {
  try {
    const context = {
      projectRoot: resolve(options.cwd || process.cwd()),
      specDir: required(options.specDir, 'spec-dir'),
    };
    /** @type {{ok:boolean} & Record<string,unknown>} */
    let result;
    if (action === 'prepare')
      result = prepareMaintenanceReview({
        ...context,
        sourceSpecDir: options.sourceSpecDir,
        runIds: options.runs || [],
        includeHoldout: options.includeHoldout === true,
      });
    else {
      const selected = { ...context, reviewId: required(options.pack, 'pack') };
      if (action === 'start')
        result = startMaintenanceSession({ ...selected, caseId: required(options.case, 'case') });
      else if (action === 'submit')
        result = await submitMaintenanceReview({
          ...selected,
          sessionId: required(options.session, 'session'),
          responseFile: required(options.response, 'response'),
          execute: options.execute === true,
          ...(options.timeoutMs === undefined ? {} : { timeoutMs: Number(options.timeoutMs) }),
        });
      else if (action === 'check') {
        if (options.session)
          result = checkMaintenanceSession({ ...selected, sessionId: options.session });
        else {
          const pack = readMaintenanceReview(selected);
          result = {
            ok: true,
            assessment_scope: 'frozen-review-delivery-integrity',
            cases: pack.binding.cases.length,
            human_verified: false,
          };
        }
      } else if (action === 'report') result = reportMaintenanceReview(selected);
      else throw new Error(`Unknown benchmark-review action: ${action}`);
    }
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
