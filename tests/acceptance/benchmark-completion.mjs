import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import {
  executeBenchmark,
  validateBenchmarkCompletion,
} from '../../src/core/benchmark-completion.js';
import { planBenchmark } from '../../src/core/benchmark-plan.js';
import {
  benchmarkRegressionSource,
  benchmarkTask,
  prepareBenchmark,
  readBenchmarkArtifact,
  writeBenchmarkArtifact,
} from '../../src/core/benchmark-workspace.js';
import { resolveIntentDirectory } from '../../src/core/requirement-intent.js';

const [selectedSpec, sandboxFile] = process.argv.slice(2);
if (!selectedSpec || !sandboxFile)
  throw new Error('Pass an existing spec and explicit project-relative Docker grading declaration');
const projectRoot = process.cwd();
const specDir = resolveIntentDirectory(projectRoot, resolve(selectedSpec));
const directory = join(specDir, `evidence/completion-acceptance-${randomUUID()}`);
mkdirSync(directory, { recursive: true });
const context = { projectRoot, specDir };
const { task } = benchmarkTask('DEV-009');
const results = [];
let failure = null;
try {
  for (const mode of ['reference', 'incorrect']) {
    // Only explicit control source enters the runner, never a model or corpus lookup.
    const files = {
      ...(mode === 'reference' ? task.reference_files : {}),
      'tests/regression.test.mjs':
        mode === 'reference'
          ? benchmarkRegressionSource(task)
          : "import assert from 'node:assert/strict'; assert.equal(1, 1);\n",
    };
    const script = [
      "const fs=require('node:fs');",
      ...Object.entries(files).map(
        ([file, bytes]) => `fs.writeFileSync(${JSON.stringify(file)},${JSON.stringify(bytes)});`
      ),
      "console.log('CONTROL ONLY: candidate_complete');",
    ].join(' ');
    const runner = {
      schema_version: 1,
      kind: 'control',
      command: process.execPath,
      args: ['-e', script],
      model: 'not-a-model-native-completion-control',
      budget: 'one-explicit-control-no-retry-no-inference',
      isolation: 'local-workspace',
      trace_format: 'none',
      timeout_ms: 30000,
    };
    writeBenchmarkArtifact(directory, `${mode}-runner.json`, runner);
    const runnerFile = relative(projectRoot, join(directory, `${mode}-runner.json`))
      .split(sep)
      .join('/');
    const plan = planBenchmark({ ...context, runnerFile, taskIds: [task.id], repetitions: 1 });
    const prepared = prepareBenchmark({
      ...context,
      taskId: task.id,
      variant: 'kernel',
      planSha256: plan.plan_sha256,
    });
    const options = {
      ...context,
      runId: prepared.run_id,
      runnerFile,
      planFile: plan.plan_file,
      sandboxFile,
      execute: true,
    };
    const result = await executeBenchmark(options);
    const row = { mode, run_id: prepared.run_id, result, checked: null };
    results.push(row);
    assert.equal(result.status, mode === 'reference' ? 'pass' : 'fail', JSON.stringify(result));
    assert.equal(result.ok, mode === 'reference');
    const checked = validateBenchmarkCompletion(options);
    assert.equal(checked.task_passed, mode === 'reference');
    row.checked = checked;
    const preflight = JSON.parse(
      readBenchmarkArtifact(prepared.run_directory, 'verification/preflight.json').bytes
    );
    const grade = JSON.parse(readBenchmarkArtifact(prepared.run_directory, 'grade.json').bytes);
    assert.equal(preflight.sandbox.invocations.length, 1);
    assert.equal(grade.sandbox.invocations.length, 2);
    assert.ok(
      [...preflight.sandbox.invocations, ...grade.sandbox.invocations].every((item) => item.removed)
    );
    if (mode === 'incorrect') assert.ok(grade.case_outcomes.some((item) => !item.pass));
  }
} catch (error) {
  failure = error instanceof Error ? error.message : String(error);
}
const report = {
  schema_version: 1,
  kind: 'native-docker-completion-controls',
  ok: failure === null && results.length === 2,
  results,
  failure,
  actual_agent_runs: 0,
  human_review: 'not_assessed',
  protected_agent_execution: false,
  protected_kernel: 'not_attested',
  whole_m3_complete: false,
};
writeBenchmarkArtifact(directory, 'report.json', report);
console.log(JSON.stringify({ ...report, report_directory: directory }, null, 2));
if (!report.ok) process.exitCode = 1;
