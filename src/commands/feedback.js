import { ingestExternalFeedback } from '../core/feedback-ingest.js';

export default async function feedbackCommand(action, options = {}) {
  try {
    if (action !== 'ingest') throw new Error(`Unknown feedback action: ${action}`);
    let expectedValue = null;
    if (options.expected) {
      expectedValue = JSON.parse(options.expected);
    }
    const result = ingestExternalFeedback({
      projectRoot: options.cwd || process.cwd(),
      specDir: options.specDir,
      sourceType: options.sourceType || 'ticket',
      inputFile: options.file || null,
      payloadText: options.text || null,
      requirementId: options.requirement || null,
      behaviorId: options.behavior || 'REQ-001-B01',
      locator: options.locator || null,
      expectedValue,
    });
    console.log(JSON.stringify(result, null, 2));
    return result;
  } catch (error) {
    const res = { ok: false, error: error.message };
    console.error(JSON.stringify(res, null, 2));
    process.exitCode = 1;
    return res;
  }
}
