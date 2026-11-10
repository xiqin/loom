import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { verificationProject } from './verification-project.js';
import { put } from './quality-project.js';

export function benchmarkProject(script = 'console.log("actual control process");') {
  const project = verificationProject();
  const runnerFile = 'runner.json';
  const runner = {
    schema_version: 1,
    kind: 'control',
    command: process.execPath,
    args: ['-e', script],
    model: 'not-a-model-control',
    budget: 'single-control-process',
    isolation: 'local-workspace',
    trace_format: 'none',
    timeout_ms: 30000,
  };
  const save = () => put(project.root, runnerFile, runner);
  save();
  return {
    ...project,
    projectRoot: project.root,
    runnerFile,
    runner,
    save,
    json(file) {
      return JSON.parse(readFileSync(join(project.specDir, file), 'utf8'));
    },
  };
}
