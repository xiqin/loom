import { generateKeyPairSync } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import yaml from 'js-yaml';
import { PipelineEngine } from '../../src/core/pipeline-engine.js';
import { recordReview } from '../../src/core/review-gates.js';
import { signReceipt } from '../../src/core/receipts.js';
import { git, verificationProject } from './verification-project.js';

export function policyProject() {
  const project = verificationProject();
  const keyDir = mkdtempSync(join(tmpdir(), 'loom-policy-keys-'));
  const pair = generateKeyPairSync('ed25519', {
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' }
  });
  const signingKeyFile = join(keyDir, 'private.pem');
  writeFileSync(signingKeyFile, pair.privateKey);
  mkdirSync(join(project.specDir, 'evidence'));
  mkdirSync(join(project.specDir, 'findings'));
  const p = { ...project, ...pair, keyDir, signingKeyFile };
  writeTask(p);
  writeFindings(p, []);
  return p;
}

export function cleanupPolicyProject(p) {
  for (const root of [p.root, p.keyDir]) {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

export function writeTask(p, owns = ['source.js'], id = 'T1') {
  writeFileSync(join(p.specDir, 'tasks', `${id}.md`),
    `---\r\n${yaml.dump({ owns, requirements: ['REQ-001'], behavior_ids: ['REQ-001-B01'] }).replaceAll('\n', '\r\n')}---\r\n# ${id}\r\n`);
}

export function writeFindings(p, findings, filename = 'current.json') {
  writeFileSync(join(p.specDir, 'findings', filename), JSON.stringify({ findings }, null, 2));
}

export function issueReview(p, options = {}) {
  const role = options.role || 'standards';
  const taskId = options.taskId || 'T1';
  const reportFile = options.reportFile || `evidence/${taskId}-${role}.md`;
  writeFileSync(join(p.specDir, reportFile), options.report || '# Review\nCode and acceptance reviewed.\n');
  return recordReview({
    projectRoot: p.root, specDir: p.specDir, taskId, role, actor: 'fixture-reviewer',
    verdict: 'pass', reportFile, findingsFile: 'findings/current.json',
    signingKeyFile: p.signingKeyFile, ...options
  });
}

export function rewriteReview(p, review, patch) {
  const receipt = JSON.parse(readFileSync(review.path, 'utf8'));
  writeFileSync(review.path, JSON.stringify(signReceipt({ ...receipt, ...patch }, p.privateKey)));
}

export function policyEngine(p, steps = [{ id: 'verification', validators: ['diff-within-ownership', 'review-receipts-pass', 'no-blocking-findings'] }]) {
  mkdirSync(join(p.root, '.loom'), { recursive: true });
  writeFileSync(join(p.root, '.loom', 'workflow.yaml'), yaml.dump({
    defaults: { pipeline_type: 'chore' }, pipelines: { chore: { steps } }
  }));
  git(p.root, 'add', '.loom');
  git(p.root, 'commit', '--quiet', '-m', 'consumer workflow');
  return new PipelineEngine(p.root, p.specDir);
}

export function withPolicyKeys(p, callback) {
  const names = ['LOOM_REVIEW_PUBLIC_KEY', 'LOOM_RECEIPT_PUBLIC_KEY'];
  const previous = names.map(name => process.env[name]);
  for (const name of names) process.env[name] = p.publicKey;
  try { return callback(); }
  finally {
    names.forEach((name, index) => {
      if (previous[index] === undefined) delete process.env[name];
      else process.env[name] = previous[index];
    });
  }
}
