import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { generateRequirementsFile, validateRequirementsFile } from '../core/requirements.js';
import { captureRequirementSource, compareRequirementIntents, resolveIntentDirectory } from '../core/requirement-intent.js';

export default function intentCommand(action, options) {
  const projectRoot = resolve(options.cwd || process.cwd());
  try {
    const specDir = resolveIntentDirectory(projectRoot, options.specDir);
    let result;
    if (action === 'capture') {
      const text = options.sourceVersion;
      if (typeof text !== 'string' || !/^[1-9]\d*$/.test(text)) throw new Error('--source-version must be a positive integer');
      result = {
        source: captureRequirementSource({
          projectRoot, specDir, sourceFile: options.sourceFile, id: options.id,
          version: Number(text), kind: options.kind, locator: options.locator
        }),
        requirement_inference: 'not_performed', ledger_registration: 'not_performed', authenticated: false
      };
    } else if (action === 'draft') {
      result = generateRequirementsFile(specDir, { intentVersion: 2 });
      if (!result.ok) throw new Error(result.error);
    } else if (action === 'check') {
      const errors = [];
      const checked = validateRequirementsFile(specDir, errors, { required: true, intentReady: !options.draft });
      if (checked.intent?.schema_version !== 2) throw new Error('Intent checking requires a v2 ledger; legacy requirements have no source assurance');
      result = { ...checked.intent, ok: errors.length === 0, errors };
      if (!result.ok) process.exitCode = 1;
    } else if (action === 'impact') {
      const before = resolveIntentDirectory(projectRoot, options.before);
      result = compareRequirementIntents(
        JSON.parse(readFileSync(join(before, 'requirements.json'), 'utf8')),
        JSON.parse(readFileSync(join(specDir, 'requirements.json'), 'utf8'))
      );
    } else throw new Error(`Unknown intent action: ${action}`);
    console.log(JSON.stringify(result, null, 2));
    return result;
  } catch (error) {
    console.error(`Intent ${action} failed: ${error.message}`);
    process.exitCode = 1;
    return { ok: false, error: error.message };
  }
}
