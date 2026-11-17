import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { buildRequirementsFromSpec } from '../../src/core/requirements.js';
import { captureRequirementSource } from '../../src/core/requirement-intent.js';

export function put(root, path, value) {
  const full = join(root, path);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, typeof value === 'string' || Buffer.isBuffer(value) ? value : `${JSON.stringify(value, null, 2)}\n`);
}

export function intentFixture({ git = false, objectForm = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'loom-intent-'));
  const specDir = join(root, 'specs', 'change');
  const original = 'Read the existing item without changing its stored value.\r\nReject an unknown item.\r\n';
  put(root, 'request.txt', original);
  put(specDir, 'spec.md', '# Reader\n\nREQ-001: Read the existing item without mutation.\n');
  put(specDir, 'plan.md', '# Plan\n\nUse the existing public reader.\n');
  const source = captureRequirementSource({ projectRoot: root, specDir, sourceFile: 'request.txt', id: 'SRC-001', version: 1 });
  const ledger = buildRequirementsFromSpec('REQ-001', { intentVersion: 2 });
  ledger.sources.push(source);
  ledger.requirements[0].acceptance = ['Return existing items without mutating storage.'];
  ledger.requirements[0].behaviors[0].description = 'Read an existing item without changing its stored value.';
  ledger.requirements[0].behaviors[0].acceptance = ['The returned value equals the stored value.', 'Storage remains unchanged.'];
  ledger.requirements[0].intent = {
    origin: 'explicit', source_refs: [{ id: 'SRC-001', version: 1, quote: original.split('\r\n')[0] }],
    decision: { status: 'approved', actor: 'requester', reason: 'Confirmed the read-only behavior and examples.' },
    examples: [
      { kind: 'positive', given: 'An existing item', when: 'Reading it', then: 'Return its value without mutation.' },
      { kind: 'negative', given: 'An unknown item', when: 'Reading it', then: 'Reject the request without creating an item.' }
    ],
    non_goals: ['Creating or editing items'], invariants: ['No stored value changes.'], assumptions: [], questions: []
  };
  if (objectForm) {
    const { id, ...entry } = ledger.requirements[0];
    ledger.requirements = { [id]: entry };
  }
  const save = () => put(specDir, 'requirements.json', ledger);
  save();
  put(specDir, 'traceability.json', {
    requirements: { 'REQ-001': { tasks: ['T1'], tests: [], evidence: [],
      behaviors: { 'REQ-001-B01': { tasks: ['T1'], tests: [], evidence: [] } } } }
  });
  put(specDir, 'tasks/T1.md', '---\nid: T1\nrequirements: [REQ-001]\nbehavior_ids: [REQ-001-B01]\nowns: [src/reader.js]\nreads: [src/storage.js]\nverification_commands:\n  - command: node\n    args: [--test, tests/reader.test.js]\n---\n# Read item\n\nUse the public reader without mutation.\n');
  if (git) {
    execFileSync('git', ['init'], { cwd: root, stdio: 'pipe' });
    put(root, '.gitignore', 'specs/\n');
    put(root, 'src/reader.js', 'export const read = value => value;\n');
    execFileSync('git', ['add', '.'], { cwd: root, stdio: 'pipe' });
    execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-m', 'fixture'], { cwd: root, stdio: 'pipe' });
  }
  return { root, specDir, ledger, source, original, save };
}
