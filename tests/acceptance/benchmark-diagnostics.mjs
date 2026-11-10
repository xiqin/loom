import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { benchmarkHash } from '../../src/core/benchmark-corpus.js';
import {
  diagnoseBenchmark,
  validateBenchmarkDiagnosis,
} from '../../src/core/benchmark-diagnostics.js';
import { planBenchmark, readBenchmarkPlan } from '../../src/core/benchmark-report.js';
import {
  benchmarkInventory,
  benchmarkInventoryHash,
  prepareBenchmark,
  writeBenchmarkArtifact,
} from '../../src/core/benchmark-workspace.js';
import {
  gradeBenchmark,
  runBenchmark,
  validateBenchmarkExecution,
  validateBenchmarkGrade,
} from '../../src/core/benchmark-runner.js';
import { recordBenchmarkProcess } from '../../src/core/benchmark-process.js';

const [selectedSpec, runnerFile] = process.argv.slice(2);
if (!selectedSpec || !runnerFile)
  throw new Error(
    'Pass an existing spec and explicitly labeled local protocol fixture declaration'
  );
const projectRoot = process.cwd(),
  specDir = resolve(selectedSpec);
const context = { projectRoot, specDir };
const outputRelative = `evidence/diagnostic-acceptance-${randomUUID()}`;
const output = join(specDir, outputRelative);
writeBenchmarkArtifact(specDir, `${outputRelative}/provenance.json`, {
  kind: 'local-synthetic-protocol-control',
  genuine_model_runs: 0,
  note: 'The runner uses the Agent trace contract solely as a conformance fixture, not a real model.',
});
const source = JSON.parse(readFileSync(resolve(runnerFile), 'utf8'));
assert.match(source.model, /^synthetic-protocol-control-/);
assert.equal(
  source.command.toLowerCase().replaceAll('\\', '/'),
  process.execPath.toLowerCase().replaceAll('\\', '/')
);
assert.equal(
  source.args[0].replaceAll('\\', '/'),
  resolve('tests/helpers/benchmark-diagnostic-runner.mjs').replaceAll('\\', '/')
);
const policyFile = resolve('config/model-selection.schema.json');
const policyHash = benchmarkHash(readFileSync(policyFile));
const controls = [],
  negativeControls = [],
  subprocesses = {};
const rel = (file) => relative(projectRoot, file).split(sep).join('/');
const specRel = (file) => relative(specDir, file).split(sep).join('/');
const load = (file) => JSON.parse(readFileSync(file, 'utf8'));
let failure = null,
  complete,
  partial,
  mixed,
  completePlan,
  candidatePlan;
async function execute(plan, cell, selectedRunner) {
  const prepared = prepareBenchmark({
    ...context,
    taskId: cell.task_id,
    variant: cell.variant,
    repetition: cell.repetition,
    planSha256: plan.plan_sha256,
  });
  const execution = await runBenchmark({
    ...context,
    runId: prepared.run_id,
    runnerFile: selectedRunner,
    planFile: plan.plan_file,
    execute: true,
  });
  assert.equal(execution.ok, true);
  assert.equal(execution.authenticated, false);
  await gradeBenchmark({ ...context, runId: prepared.run_id });
  const checked = validateBenchmarkGrade({ ...context, runId: prepared.run_id });
  controls.push({
    run_id: prepared.run_id,
    execution_sha256: validateBenchmarkExecution({
      ...context,
      runId: prepared.run_id,
    }).sha256,
    grade_sha256: checked.sha256,
    workspace_sha256: benchmarkInventoryHash(benchmarkInventory(prepared.workspace)),
  });
  return prepared;
}
async function cli(prefix, args, expectedExit) {
  const result = await recordBenchmarkProcess({
    directory: output,
    prefix,
    command: process.execPath,
    args: [
      fileURLToPath(new URL('../../bin/loom.js', import.meta.url)),
      'benchmark',
      ...args,
      '--cwd',
      projectRoot,
    ],
    cwd: projectRoot,
    timeoutMs: 120000,
  });
  subprocesses[prefix] = result;
  assert.equal(result.exit_code, expectedExit);
  assert.equal(result.timed_out, false);
  assert.equal(result.error, null);
  return JSON.parse(readFileSync(join(output, result.stdout_file), 'utf8'));
}
function reject(label, action) {
  let error;
  try {
    action();
  } catch (caught) {
    error = caught instanceof Error ? caught.message : String(caught);
  }
  assert.equal(typeof error, 'string', label);
  negativeControls.push({ label, rejected: true, error });
}
try {
  completePlan = planBenchmark({ ...context, runnerFile, repetitions: 1 });
  const frozen = readBenchmarkPlan({ ...context, planFile: completePlan.plan_file });
  assert.equal(frozen.plan.cells.length, 90);
  for (const cell of frozen.plan.cells) await execute(completePlan, cell, runnerFile);
  complete = diagnoseBenchmark({ ...context, planFiles: [completePlan.plan_file] });
  assert.equal(complete.ok, true);
  assert.equal(complete.status, 'machine-diagnostics-only');
  assert.equal(complete.data.complete_machine_matrix, true);
  assert.equal(complete.data.sources[0].counts.pass, 90);
  assert.equal(complete.data.sources[0].repetitions, 1);
  assert.equal(complete.data.sources[0].include_holdout, false);
  assert.equal(complete.data.authenticated, false);
  assert.equal(complete.data.policy_applied, false);
  assert.ok(
    complete.data.policy_gaps.every(
      (gap) => gap.value === null && gap.status === 'insufficient_evidence'
    )
  );
  const completeCheck = await cli(
    'actual-complete-check',
    ['diagnosis-check', '--spec-dir', specDir, '--diagnosis', complete.diagnosis_file],
    0
  );
  assert.equal(completeCheck.policy_ready, false);

  const second = structuredClone(source);
  second.model = 'synthetic-protocol-control-B-not-a-model';
  second.args[second.args.indexOf('--model') + 1] = second.model;
  second.args[second.args.indexOf('--scenario') + 1] = 'paired';
  writeBenchmarkArtifact(output, 'runner-B.json', second);
  const secondRunner = rel(join(output, 'runner-B.json'));
  candidatePlan = planBenchmark({ ...context, runnerFile: secondRunner, repetitions: 1 });
  let candidate;
  for (const variant of ['baseline', 'concise', 'kernel'])
    candidate = await execute(
      candidatePlan,
      { task_id: 'DEV-001', variant, repetition: 1 },
      secondRunner
    );
  partial = await cli(
    'actual-partial-diagnosis',
    ['diagnose', '--spec-dir', specDir, '--plan', completePlan.plan_file, candidatePlan.plan_file],
    1
  );
  assert.equal(partial.status, 'insufficient_evidence');
  assert.equal(partial.data.comparisons.filter((row) => row.kind === 'runner').length, 3);
  const regression = partial.data.comparisons.find(
    (row) => row.kind === 'runner' && row.right.variant === 'kernel'
  );
  assert.equal(regression.first_attempt.regressed, 1);
  assert.equal(
    partial.data.policy_gaps.every((gap) => gap.value === null),
    true
  );
  assert.ok(partial.data.next_experiments.some((row) => row.kind === 'inspect_paired_regressions'));

  const third = structuredClone(second);
  third.model = 'synthetic-protocol-control-C-not-a-model';
  third.args[third.args.indexOf('--model') + 1] = third.model;
  third.budget = 'deliberately incompatible local fixture budget; zero model calls';
  writeBenchmarkArtifact(output, 'runner-C.json', third);
  const mixedPlan = planBenchmark({
    ...context,
    runnerFile: rel(join(output, 'runner-C.json')),
    repetitions: 1,
  });
  mixed = diagnoseBenchmark({
    ...context,
    planFiles: [completePlan.plan_file, mixedPlan.plan_file],
  });
  assert.ok(
    mixed.data.comparisons
      .filter((row) => row.kind === 'runner')
      .every((row) => row.incompatible_reasons.includes('runner.budget') && !row.tasks.length)
  );

  const saved = join(specDir, partial.diagnosis_file),
    original = readFileSync(saved);
  for (const mode of ['policy', 'counts']) {
    const changed = JSON.parse(original.toString('utf8'));
    if (mode === 'policy') changed.data.policy_gaps[0].value = 'invented-model-winner';
    else changed.data.sources[0].counts.pass--;
    writeFileSync(saved, `${JSON.stringify(changed, null, 2)}\n`);
    try {
      reject(`changed saved ${mode}`, () =>
        validateBenchmarkDiagnosis({
          ...context,
          diagnosisFile: partial.diagnosis_file,
        })
      );
    } finally {
      writeFileSync(saved, original);
    }
  }
  const grade = load(join(candidate.run_directory, 'grade.json'));
  const rawLog = join(candidate.run_directory, grade.invocation.stdout_file);
  const rawBytes = readFileSync(rawLog);
  writeFileSync(rawLog, Buffer.concat([rawBytes, Buffer.from('\n')]));
  try {
    reject('changed raw grade log', () =>
      validateBenchmarkDiagnosis({
        ...context,
        diagnosisFile: partial.diagnosis_file,
      })
    );
  } finally {
    writeFileSync(rawLog, rawBytes);
  }
  const sourceFile = join(candidate.workspace, 'src/recipients.mjs');
  const sourceBytes = readFileSync(sourceFile);
  writeFileSync(sourceFile, Buffer.concat([sourceBytes, Buffer.from('\n')]));
  try {
    reject('changed candidate bytes', () =>
      validateBenchmarkDiagnosis({
        ...context,
        diagnosisFile: partial.diagnosis_file,
      })
    );
  } finally {
    writeFileSync(sourceFile, sourceBytes);
  }
  const runnerPath = join(output, 'runner-B.json'),
    runnerBytes = readFileSync(runnerPath);
  writeFileSync(runnerPath, `${JSON.stringify({ ...second, budget: 'drift' })}\n`);
  try {
    reject('changed frozen runner', () =>
      validateBenchmarkDiagnosis({
        ...context,
        diagnosisFile: partial.diagnosis_file,
      })
    );
  } finally {
    writeFileSync(runnerPath, runnerBytes);
  }
  reject('duplicate selected plan', () =>
    diagnoseBenchmark({
      ...context,
      planFiles: [completePlan.plan_file, completePlan.plan_file],
    })
  );
  for (const result of [complete, partial, mixed])
    assert.equal(
      validateBenchmarkDiagnosis({ ...context, diagnosisFile: result.diagnosis_file }).ok,
      true
    );
  assert.equal(benchmarkHash(readFileSync(policyFile)), policyHash);
  for (const row of controls) {
    assert.equal(
      validateBenchmarkExecution({ ...context, runId: row.run_id }).sha256,
      row.execution_sha256
    );
    assert.equal(
      validateBenchmarkGrade({ ...context, runId: row.run_id }).sha256,
      row.grade_sha256
    );
  }
} catch (error) {
  failure = error instanceof Error ? error.stack : String(error);
}
const diagnosisHashes = Object.fromEntries(
  [complete, partial, mixed]
    .filter(Boolean)
    .map((result) => [
      result.diagnosis_file,
      benchmarkHash(readFileSync(join(specDir, result.diagnosis_file))),
    ])
);
const result = {
  ok: failure === null,
  failure,
  output: specRel(output),
  complete_plan: completePlan?.plan_file || null,
  candidate_plan: candidatePlan?.plan_file || null,
  diagnosis_sha256: diagnosisHashes,
  controls,
  negative_controls: negativeControls,
  subprocesses,
  complete_local_matrix_cells: complete?.data.sources[0].planned_attempts || 0,
  genuine_model_runs: 0,
  human_review: 'not_assessed',
  protected_kernel: 'not_attested',
  policy_file: 'config/model-selection.schema.json',
  policy_sha256: policyHash,
  policy_applied: false,
  grading_mode: 'local-process-controlled-reference-fixtures-only',
  whole_roadmap_complete: false,
};
writeBenchmarkArtifact(output, 'observation.json', result);
console.log(
  JSON.stringify(
    {
      ok: result.ok,
      failure,
      observation_file: `${outputRelative}/observation.json`,
      observation_sha256: benchmarkHash(readFileSync(join(output, 'observation.json'))),
      local_protocol_control_runs: controls.length,
      complete_local_matrix_cells: result.complete_local_matrix_cells,
      negative_controls: negativeControls.length,
      genuine_model_runs: 0,
      human_review: 'not_assessed',
      policy_applied: false,
      whole_roadmap_complete: false,
    },
    null,
    2
  )
);
if (!result.ok) process.exitCode = 1;
