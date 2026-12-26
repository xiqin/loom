import { readFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { buildImplementationPacket, generateImplementationPacket, validateImplementationPacket } from '../core/implementation-packets.js';
import { generateRequirementsFile, validateRequirementsFile } from '../core/requirements.js';
import { captureRequirementSource, compareRequirementIntents, resolveIntentDirectory } from '../core/requirement-intent.js';
import { queryRelevantMemoriesForFiles } from '../core/memory-promotion.js';

function normalizeConnectorJsonPayload(projectRoot, fromJsonPath, kind) {
  const abs = isAbsolute(fromJsonPath) ? resolve(fromJsonPath) : resolve(projectRoot, fromJsonPath);
  const raw = readFileSync(abs, 'utf8');
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('--from-json must point to a JSON object or array');
  }
  const title = parsed.title || parsed.message || parsed.error || parsed.subject || `${kind || 'external'} signal`;
  const locator = parsed.html_url || parsed.url || parsed.permalink || (parsed.id ? String(parsed.id) : undefined);
  const content = [
    `# External Source (${kind || 'user-request'}): ${String(title).trim()}`,
    ...(locator ? [`Locator: ${locator}`] : []),
    '',
    raw.trim(),
    '',
  ].join('\n');
  return { content, locator: locator ? String(locator) : undefined };
}

function taskPacket(projectRoot, specDir, { task, freeze, check, checkExpectations, force }) {
  const modeCount = [Boolean(freeze), Boolean(check), Boolean(checkExpectations)].filter(Boolean).length;
  if (modeCount > 1) throw new Error('Choose at most one of --freeze, --check, or --check-expectations');
  if (force && !freeze) throw new Error('--force requires --freeze');
  if (checkExpectations) return validateImplementationPacket(specDir, task, [], { expectationsOnly: true });
  if (check) return validateImplementationPacket(specDir, task);
  if (freeze) return generateImplementationPacket(specDir, task, { force });
  const built = buildImplementationPacket(specDir, task);
  if (!built.ok) return built;
  const advisoryMemories = queryRelevantMemoriesForFiles(projectRoot, {
    files: [...(built.packet.allowed_files || []), ...(built.packet.read_only_files || [])],
    tags: [...(built.packet.requirement_ids || []), ...(built.packet.obligation_ids || [])],
  });
  return advisoryMemories.length > 0 ? { ...built, advisory_memories: advisoryMemories } : built;
}

function runCaptureAction(projectRoot, specDir, options) {
  const text = options.sourceVersion;
  if (typeof text !== 'string' || !/^[1-9]\d*$/.test(text)) {
    throw new Error('--source-version must be a positive integer');
  }
  if (!options.sourceFile && !options.fromJson) {
    throw new Error('Either --source-file or --from-json is required');
  }
  const connector = options.fromJson
    ? normalizeConnectorJsonPayload(projectRoot, options.fromJson, options.kind)
    : null;
  return {
    source: captureRequirementSource({
      projectRoot,
      specDir,
      ...(connector ? { sourceContent: connector.content } : { sourceFile: options.sourceFile }),
      id: options.id,
      version: Number(text),
      kind: options.kind,
      locator: options.locator ?? connector?.locator,
    }),
    requirement_inference: 'not_performed',
    ledger_registration: 'not_performed',
    authenticated: false,
  };
}

export default function intentCommand(action, options) {
  const projectRoot = resolve(options.cwd || process.cwd());
  try {
    const specDir = resolveIntentDirectory(projectRoot, options.specDir);
    let result;
    if (action === 'capture') {
      result = runCaptureAction(projectRoot, specDir, options);
    } else if (action === 'draft') {
      result = generateRequirementsFile(specDir, { intentVersion: 2 });
      if (!result.ok) throw new Error(result.error);
    } else if (action === 'check') {
      const errors = [];
      const checked = validateRequirementsFile(specDir, errors, { required: true, intentReady: !options.draft });
      if (checked.intent?.schema_version !== 2) throw new Error('Intent checking requires a v2 ledger; legacy requirements have no source assurance');
      result = { ...checked.intent, ok: errors.length === 0, errors };
    } else if (action === 'packet') {
      result = taskPacket(projectRoot, specDir, options);
    } else if (action === 'impact') {
      const before = resolveIntentDirectory(projectRoot, options.before);
      result = compareRequirementIntents(
        JSON.parse(readFileSync(join(before, 'requirements.json'), 'utf8')),
        JSON.parse(readFileSync(join(specDir, 'requirements.json'), 'utf8'))
      );
    } else throw new Error(`Unknown intent action: ${action}`);
    console.log(JSON.stringify(result, null, 2));
    if (result.ok === false) process.exitCode = 1;
    return result;
  } catch (error) {
    console.error(`Intent ${action} failed: ${error.message}`);
    process.exitCode = 1;
    return { ok: false, error: error.message };
  }
}
