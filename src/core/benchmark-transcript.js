// @ts-check
import { isUtf8 } from 'node:buffer';
import { closeSync, fstatSync, lstatSync, openSync, readSync } from 'node:fs';
import { benchmarkPath } from './benchmark-workspace.js';
import { benchmarkHash } from './benchmark-corpus.js';
import { resolveIntentDirectory } from './requirement-intent.js';
import { parseCodexRpcTranscript } from './benchmark-codex-rpc.js';

const MAX_TRANSCRIPT_BYTES = 2 * 1024 * 1024;

/** @param {string} spec @param {string} file */
function transcriptInput(spec, file) {
  const path = benchmarkPath(spec, file);
  if (!lstatSync(path).isFile()) throw new Error('Desktop transcript must be a regular file');
  const fd = openSync(path, 'r');
  try {
    if (!fstatSync(fd).isFile()) throw new Error('Desktop transcript must be a regular file');
    // The extra byte detects oversized or growing files with a bounded allocation.
    const buffer = Buffer.alloc(MAX_TRANSCRIPT_BYTES + 1);
    let length = 0;
    while (length < buffer.length) {
      const count = readSync(fd, buffer, length, buffer.length - length, null);
      if (count === 0) break;
      length += count;
    }
    if (length > MAX_TRANSCRIPT_BYTES)
      throw new Error('Desktop transcript exceeds the two-MiB inspection limit');
    const bytes = buffer.subarray(0, length);
    if (!isUtf8(bytes)) throw new Error('Desktop transcript must be valid UTF-8');
    return { bytes, sha256: benchmarkHash(bytes) };
  } finally {
    closeSync(fd);
  }
}

/** Inspect local saved bytes without starting a host or changing any artifact.
 * @param {{projectRoot:string,specDir:string,transcriptFile:string,model:string,provider:string}} options
 */
export function inspectDesktopTranscript({
  projectRoot,
  specDir,
  transcriptFile,
  model,
  provider,
}) {
  for (const value of [transcriptFile, model, provider])
    if (typeof value !== 'string' || !value.trim())
      throw new Error('Desktop inspection requires transcript, model and provider');
  const spec = resolveIntentDirectory(projectRoot, specDir);
  const input = transcriptInput(spec, transcriptFile);
  const evidence = parseCodexRpcTranscript({
    text: input.bytes.toString('utf8'),
    model,
    provider,
  });
  return {
    ok: evidence.status === 'observed',
    assessment_scope: 'detached-local-desktop-transcript-inspection',
    source: { file: transcriptFile, sha256: input.sha256 },
    evidence,
    host_started: false,
    genuine_model_calls_requested: 0,
    campaign_attached: false,
  };
}
