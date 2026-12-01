import { isAbsolute } from 'node:path';

const DIRECTORIES = /^(evidence|receipts|findings|handoffs|task-states|implementation-packets|\.loom-tasks)\//;
const FILES = new Set([
  'test-report.md', 'verify-report.md', 'progress.md', 'pipeline.state.json',
  'convergence-report.json', 'artifact-analysis.json', '.loom-run.lock',
  'quality-report.json', 'failure-signal-report.json'
]);
const REVIEW_REPORTS = new Set(['review-request.md', 'review-feedback.md', 'review-response.md']);

export function isSpecRuntimeOutput(path, specRelative, { reviewReports = false } = {}) {
  if (!specRelative || specRelative === '..' || specRelative.startsWith('../') || isAbsolute(specRelative)) return false;
  const prefix = `${specRelative}/`;
  if (!path.startsWith(prefix)) return false;
  const local = path.slice(prefix.length);
  return DIRECTORIES.test(local) || FILES.has(local) || (reviewReports && REVIEW_REPORTS.has(local));
}
