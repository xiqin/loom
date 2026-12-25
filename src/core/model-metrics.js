/** Passive model and tier metrics aggregation across spec artifacts (advisory only, never auto-mutates policy). */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { parseTaskMetadata } from './task-scheduler.js';

function readJsonSafe(path) {
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
}

function emptyBucket(key, extra = {}) {
  return {
    ...extra,
    key,
    tasks: 0,
    by_complexity: { low: 0, medium: 0, high: 0, unknown: 0 },
    first_pass_tasks: 0,
    first_pass_rate: null,
    total_retries: 0,
    escalated_tasks: 0,
    review_pass: 0,
    review_fail: 0,
    blocking_findings: 0,
    blocking_by_kind: {},
    independence: { verified: 0, same_model: 0, unverified: 0 },
  };
}

function listSpecDirs(projectRoot, explicitSpecDir) {
  if (explicitSpecDir) {
    const abs = resolve(projectRoot, explicitSpecDir);
    return existsSync(abs) ? [abs] : [];
  }
  const specsRoot = join(projectRoot, 'specs');
  if (!existsSync(specsRoot)) return [];
  return readdirSync(specsRoot, { withFileTypes: true })
    .filter(entry => entry.isDirectory())
    .map(entry => join(specsRoot, entry.name))
    .sort();
}

function readTaskComplexities(specDir) {
  const result = new Map();
  const tasksDir = join(specDir, 'tasks');
  if (!existsSync(tasksDir)) return result;
  for (const name of readdirSync(tasksDir).filter(f => /^T\d+\.md$/i.test(f)).sort()) {
    const taskId = basename(name, '.md');
    try {
      const meta = parseTaskMetadata(readFileSync(join(tasksDir, name), 'utf8'));
      result.set(taskId, meta?.complexity || 'unknown');
    } catch {
      result.set(taskId, 'unknown');
    }
  }
  return result;
}

function readReviewsByTask(specDir) {
  const byTask = new Map();
  const dir = join(specDir, 'receipts', 'reviews');
  if (!existsSync(dir)) return byTask;
  for (const name of readdirSync(dir).filter(f => f.endsWith('.json')).sort()) {
    const receipt = readJsonSafe(join(dir, name));
    if (!receipt || receipt.kind !== 'review' || !receipt.task_id) continue;
    if (!byTask.has(receipt.task_id)) byTask.set(receipt.task_id, []);
    byTask.get(receipt.task_id).push(receipt);
  }
  return byTask;
}

function readBlockingFindings(specDir) {
  const dir = join(specDir, 'findings');
  if (!existsSync(dir)) return [];
  const blocking = [];
  for (const name of readdirSync(dir).filter(f => f.endsWith('.json')).sort()) {
    const ledger = readJsonSafe(join(dir, name));
    if (!Array.isArray(ledger?.findings)) continue;
    for (const f of ledger.findings) {
      if (f && (f.severity === 'blocker' || f.severity === 'error')) blocking.push(f);
    }
  }
  return blocking;
}

function classifyIndependence(executedBy, reviewedBy) {
  const execKnown = Boolean(executedBy && executedBy.source !== 'unknown' && executedBy.model);
  const revKnown = Boolean(reviewedBy && reviewedBy.source !== 'unknown' && reviewedBy.model);
  if (!execKnown || !revKnown) return 'unverified';
  return executedBy.model === reviewedBy.model ? 'same_model' : 'verified';
}

function accumulateTaskInto(bucket, info) {
  bucket.tasks += 1;
  const compKey = ['low', 'medium', 'high'].includes(info.complexity) ? info.complexity : 'unknown';
  bucket.by_complexity[compKey] += 1;
  bucket.total_retries += info.retries;
  if (info.status === 'done' && info.retries === 0) bucket.first_pass_tasks += 1;
  if (info.escalated) bucket.escalated_tasks += 1;
  bucket.review_pass += info.reviewPass;
  bucket.review_fail += info.reviewFail;
  bucket.independence.verified += info.independence.verified;
  bucket.independence.same_model += info.independence.same_model;
  bucket.independence.unverified += info.independence.unverified;
  for (const finding of info.blockingFindings) {
    bucket.blocking_findings += 1;
    const kind = String(finding.kind || 'unspecified');
    bucket.blocking_by_kind[kind] = (bucket.blocking_by_kind[kind] || 0) + 1;
  }
}

function finalizeBuckets(map) {
  const out = {};
  for (const key of [...map.keys()].sort()) {
    const bucket = map.get(key);
    bucket.first_pass_rate = bucket.tasks > 0 ? Number((bucket.first_pass_tasks / bucket.tasks).toFixed(3)) : null;
    out[key] = bucket;
  }
  return out;
}

function buildAdvisorySuggestions(byModel) {
  const suggestions = [];
  for (const [model, stats] of Object.entries(byModel)) {
    if (model === 'unknown' || stats.tasks < 2) continue;
    if (stats.first_pass_rate !== null && stats.first_pass_rate < 0.5) {
      suggestions.push({
        model,
        kind: 'low_first_pass_rate',
        auto_applied: false,
        message: `Model "${model}" has ${Math.round(stats.first_pass_rate * 100)}% first-pass rate across ${stats.tasks} tasks; consider tightening its model_policy tier or lowering allowed_complexity.`,
      });
    }
    for (const [kind, count] of Object.entries(stats.blocking_by_kind)) {
      if (count >= 2) {
        suggestions.push({
          model,
          kind: 'recurring_blocker',
          finding_kind: kind,
          auto_applied: false,
          message: `Model "${model}" hit ${count} blocking "${kind}" findings; consider adding a targeted checklist item to project rules or reviewing tier assignment.`,
        });
      }
    }
    if (stats.independence.same_model > 0) {
      suggestions.push({
        model,
        kind: 'same_model_reviews',
        auto_applied: false,
        message: `Model "${model}" had ${stats.independence.same_model} same-model review(s); enable model_policy.review.require_different_model for medium/high tasks.`,
      });
    }
  }
  return suggestions;
}

function discoverSpecTaskIds(complexities, statesDir, handoffsDir) {
  const taskIds = new Set(complexities.keys());
  if (existsSync(statesDir)) {
    for (const f of readdirSync(statesDir).filter(name => name.endsWith('.state.json'))) {
      const state = readJsonSafe(join(statesDir, f));
      if (state?.task_id) taskIds.add(state.task_id);
    }
  }
  if (existsSync(handoffsDir)) {
    for (const f of readdirSync(handoffsDir).filter(name => /^T\d+\.json$/i.test(name))) {
      taskIds.add(basename(f, '.json'));
    }
  }
  return [...taskIds].sort();
}

function summarizeTaskReviews(reviews, executedBy) {
  const independence = { verified: 0, same_model: 0, unverified: 0 };
  let reviewPass = 0;
  let reviewFail = 0;
  for (const review of reviews) {
    if (review.verdict === 'pass') reviewPass += 1;
    else reviewFail += 1;
    independence[classifyIndependence(executedBy || review.executed_by, review.reviewed_by)] += 1;
  }
  return { reviewPass, reviewFail, independence };
}

function buildTaskRecord(taskId, { state, handoff, complexity, reviews, specFindings }) {
  const executedBy = state?.executed_by || handoff?.executed_by || null;
  const { reviewPass, reviewFail, independence } = summarizeTaskReviews(reviews, executedBy);
  const model = executedBy?.source !== 'unknown' && executedBy?.model ? executedBy.model : 'unknown';
  return {
    taskId,
    complexity,
    status: state?.status || handoff?.status || 'unknown',
    retries: Number.isInteger(state?.retry_count) ? state.retry_count : 0,
    escalated: Boolean(state?.escalated || handoff?.escalated),
    model,
    tier: executedBy?.tier || 'unknown',
    reviewPass,
    reviewFail,
    independence,
    blockingFindings: specFindings.filter(f => !f.task_id || f.task_id === taskId),
  };
}

function collectSpecTaskRecords(specDir) {
  const complexities = readTaskComplexities(specDir);
  const reviewsByTask = readReviewsByTask(specDir);
  const specFindings = readBlockingFindings(specDir);
  const statesDir = join(specDir, 'task-states');
  const handoffsDir = join(specDir, 'handoffs');

  const records = [];
  for (const taskId of discoverSpecTaskIds(complexities, statesDir, handoffsDir)) {
    const state = readJsonSafe(join(statesDir, `${taskId}.state.json`));
    const handoff = readJsonSafe(join(handoffsDir, `${taskId}.json`));
    const reviews = reviewsByTask.get(taskId) || [];
    if (!state && !handoff && reviews.length === 0) continue;
    records.push(
      buildTaskRecord(taskId, {
        state,
        handoff,
        complexity: complexities.get(taskId) || 'unknown',
        reviews,
        specFindings,
      })
    );
  }
  return records;
}

export function collectModelMetrics(projectRoot, { specDir } = {}) {
  const root = resolve(projectRoot || process.cwd());
  const specDirs = listSpecDirs(root, specDir);
  const byModelMap = new Map();
  const byTierMap = new Map();
  let tasksTotal = 0;

  for (const dir of specDirs) {
    for (const record of collectSpecTaskRecords(dir)) {
      tasksTotal += 1;
      if (!byModelMap.has(record.model)) {
        byModelMap.set(record.model, emptyBucket(record.model, { model: record.model, tier: record.tier }));
      }
      if (!byTierMap.has(record.tier)) {
        byTierMap.set(record.tier, emptyBucket(record.tier, { tier: record.tier }));
      }
      accumulateTaskInto(byModelMap.get(record.model), record);
      accumulateTaskInto(byTierMap.get(record.tier), record);
    }
  }

  const byModel = finalizeBuckets(byModelMap);
  const byTier = finalizeBuckets(byTierMap);
  return {
    schema_version: 'loom.model-metrics.v1',
    advisory_only: true,
    auto_policy_mutation: false,
    specs_scanned: specDirs.length,
    tasks_total: tasksTotal,
    by_model: byModel,
    by_tier: byTier,
    suggestions: buildAdvisorySuggestions(byModel),
  };
}
