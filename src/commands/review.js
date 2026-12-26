import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { buildCliModelIdentity } from '../core/model-identity.js';
import { recordReview } from '../core/review-gates.js';
import {
  buildCognitiveReviewBrief,
  generateTasteAbDemo,
  renderCognitiveReviewMarkdown,
} from '../core/cognitive-review.js';

function handleRecord(options) {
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
    reviewedBy,
  });
  console.log(JSON.stringify(result, null, 2));
  if (!result.ok || result.verdict !== 'pass') process.exitCode = 1;
  return result;
}

function handleBrief(options) {
  const root = resolve(options.cwd || process.cwd());
  const brief = buildCognitiveReviewBrief({
    projectRoot: root,
    specDir: options.specDir,
    baseRef: options.base || 'HEAD~1',
    headRef: options.head || 'HEAD',
  });
  const markdown = renderCognitiveReviewMarkdown(brief);
  if (options.out) {
    const outPath = isAbsolute(options.out) ? options.out : resolve(root, options.out);
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, markdown, 'utf8');
  }
  if (options.json) console.log(JSON.stringify(brief, null, 2));
  else console.log(markdown);
  return { ok: true, brief, markdown };
}

function handleAbDemo(options) {
  const root = resolve(options.cwd || process.cwd());
  const readHtml = file => {
    if (!file) return undefined;
    const abs = isAbsolute(file) ? file : resolve(root, file);
    if (!existsSync(abs)) throw new Error(`Variant HTML file not found: ${abs}`);
    return readFileSync(abs, 'utf8');
  };
  const result = generateTasteAbDemo({
    projectRoot: root,
    specDir: options.specDir,
    title: options.title,
    variantALabel: options.labelA,
    variantBLabel: options.labelB,
    variantAHtml: readHtml(options.fileA),
    variantBHtml: readHtml(options.fileB),
  });
  console.log(JSON.stringify(result, null, 2));
  return result;
}

export default function reviewCommand(modeOrOptions, maybeOptions) {
  if (typeof modeOrOptions === 'string') {
    const options = maybeOptions || {};
    if (modeOrOptions === 'record') return handleRecord(options);
    if (modeOrOptions === 'brief') return handleBrief(options);
    if (modeOrOptions === 'ab-demo') return handleAbDemo(options);
    throw new Error(`Unknown review action: ${modeOrOptions}`);
  }
  return handleRecord(modeOrOptions || {});
}
