import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { verificationProject } from './verification-project.js';

export function put(root, file, value) {
  const path = join(root, file);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(
    path,
    typeof value === 'string' || Buffer.isBuffer(value)
      ? value
      : `${JSON.stringify(value, null, 2)}\n`
  );
}

export function qualityProject() {
  const project = verificationProject();
  const profileFile = 'config/quality.json';
  put(project.root, 'rules.md', 'Review names, control flow and recovery.\n');
  put(project.root, 'tool.json', { version: 1 });
  put(project.root, 'example.js', 'export const example = 2;\n');
  const profile = {
    schema_version: 1,
    id: 'fixture',
    stack: 'Node CLI',
    scope: ['source.js'],
    config_files: ['tool.json'],
    checks: [
      {
        id: 'test',
        category: 'test',
        command: process.execPath,
        args: ['-e', 'console.log("actual check")'],
      },
    ],
    not_applicable: ['lint', 'format', 'typecheck', 'security', 'architecture'].map((category) => ({
      category,
      reason: 'Outside this fixture profile.',
    })),
    rules: [
      {
        id: 'behavior',
        kind: 'mechanical',
        severity: 'error',
        source: 'rules.md',
        guidance: 'Run the real command.',
        check_id: 'test',
      },
      {
        id: 'maintainability',
        kind: 'human',
        severity: 'error',
        source: 'rules.md',
        guidance: 'Review names and recovery with code references.',
      },
    ],
    examples: [
      { path: 'source.js', purpose: 'Public export.', rule_ids: ['maintainability'] },
      { path: 'example.js', purpose: 'Second concrete example.', rule_ids: ['maintainability'] },
    ],
    exceptions: [],
  };
  const save = () => put(project.root, profileFile, profile);
  save();
  return { ...project, projectRoot: project.root, profileFile, profile, save };
}
