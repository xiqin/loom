import { createHash, generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { captureCodeSnapshot } from '../../src/core/code-snapshot.js';
import { verificationProject } from './verification-project.js';
import { put } from './quality-project.js';

export const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');

export function failureSignalProject({ bugfix = false } = {}) {
  const project = verificationProject();
  const baseline = bugfix ? verificationProject() : null;
  const source = 'The public value must equal one.\n';
  put(project.specDir, 'sources/SRC-001/v1.txt', source);
  const behavior = {
    id: 'REQ-001-B01',
    category: 'happy-path',
    status: 'candidate_implemented',
    description: 'Observe the public value.',
    acceptance: ['The public value equals one.'],
    test_plan: {
      strategy: 'Read the real public export.',
      inputs: ['public module'],
      expected: ['value is one'],
    },
  };
  const ledger = {
    schema_version: 2,
    sources: [
      {
        id: 'SRC-001',
        version: 1,
        kind: 'user-request',
        artifact: 'sources/SRC-001/v1.txt',
        sha256: digest(source),
      },
    ],
    requirements: [
      {
        id: 'REQ-001',
        types: ['functional'],
        status: 'candidate_implemented',
        required_categories: ['happy-path'],
        acceptance: ['The public value equals one.'],
        behaviors: [behavior],
        intent: {
          origin: 'explicit',
          source_refs: [{ id: 'SRC-001', version: 1, quote: source.trim() }],
          decision: {
            status: 'approved',
            actor: 'fixture-user',
            reason: 'Observable fixture intent, not authentication.',
          },
          examples: [
            {
              kind: 'positive',
              given: 'The public module',
              when: 'Reading value',
              then: 'It is one.',
            },
          ],
          non_goals: ['No real-agent claims.'],
          invariants: ['Do not alter probe expectations.'],
          assumptions: [],
          questions: [],
        },
      },
    ],
  };
  put(project.specDir, 'requirements.json', ledger);
  put(project.root, 'package.json', { type: 'module' });
  put(
    project.root,
    'regression.test.mjs',
    "import assert from 'node:assert/strict';\nimport {value} from './source.js';\nassert.equal(value, 1);\n"
  );
  put(
    project.specDir,
    'sources/probe.mjs',
    [
      "import {pathToFileURL} from 'node:url';",
      "import {resolve} from 'node:path';",
      "const {value} = await import(pathToFileURL(resolve('source.js')));",
      'console.log("LOOM_OBSERVATION " + JSON.stringify({protocol:"loom-observation-v1",status:"observed",value}));',
      '',
    ].join('\n')
  );
  const signal = {
    id: 'SIG-001',
    behavior_id: 'REQ-001-B01',
    mode: bugfix ? 'bugfix' : 'invariant',
    source_refs: [{ id: 'SRC-001', version: 1 }],
    probe_file: 'sources/probe.mjs',
    args: [],
    expected: 1,
  };
  if (baseline) {
    put(baseline.root, 'package.json', { type: 'module' });
    put(baseline.root, 'source.js', 'export const value = 0;\n');
    signal.baseline = {
      project_root: baseline.root,
      snapshot_sha256: captureCodeSnapshot(baseline.root).sha256,
    };
  }
  const manifest = {
    schema_version: 1,
    signals: [signal],
    regression: {
      command: process.execPath,
      args: ['--test', 'regression.test.mjs'],
      files: [
        {
          path: 'regression.test.mjs',
          sha256: digest(readFileSync(join(project.root, 'regression.test.mjs'))),
        },
      ],
    },
  };
  const save = () => put(project.specDir, 'sources/failure-signals.json', manifest);
  save();
  const pair = generateKeyPairSync('ed25519', {
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  const keyDirectory = mkdtempSync(join(tmpdir(), 'loom-signing-key-'));
  const privateKeyFile = join(keyDirectory, 'private.pem');
  put(keyDirectory, 'private.pem', pair.privateKey);
  const context = { projectRoot: project.root, specDir: project.specDir };
  return {
    ...project,
    ...context,
    ...pair,
    manifest,
    ledger,
    signal,
    save,
    privateKeyFile,
    baseline,
    cleanup() {
      for (const root of [project.root, keyDirectory, baseline?.root].filter(Boolean)) {
        rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      }
    },
  };
}
