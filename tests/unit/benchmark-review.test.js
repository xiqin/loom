import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  prepareMaintenanceReview,
  readMaintenanceReview,
  REVIEW_DIMENSIONS,
  reviewSnapshot,
} from '../../src/core/benchmark-review-pack.js';
import {
  checkMaintenanceSession,
  reportMaintenanceReview,
  startMaintenanceSession,
  submitMaintenanceReview,
} from '../../src/core/benchmark-review-session.js';
import {
  applyBenchmarkReference,
  benchmarkRegressionSource,
  prepareBenchmark,
  readPreparedBenchmark,
} from '../../src/core/benchmark-workspace.js';
import { gradeBenchmark } from '../../src/core/benchmark-runner.js';
import { verificationProject } from '../helpers/verification-project.js';

const roots = [];
function project() {
  const value = verificationProject();
  roots.push(value.root);
  return { ...value, projectRoot: value.root };
}
async function candidate(context, taskId = 'DEV-001', reference = true, variant = 'concise') {
  const run = prepareBenchmark({
    ...context,
    taskId,
    variant,
    includeHoldout: taskId.startsWith('HOLD-'),
  });
  const selected = { ...context, runId: run.run_id };
  if (reference) applyBenchmarkReference(selected);
  await gradeBenchmark(selected);
  return { run, selected, loaded: readPreparedBenchmark(selected) };
}
async function delivery(taskId = 'DEV-001') {
  const context = project();
  const source = await candidate(context, taskId);
  const pack = prepareMaintenanceReview({
    ...context,
    runIds: [source.run.run_id],
    includeHoldout: taskId.startsWith('HOLD-'),
  });
  const selected = { ...context, reviewId: pack.review_id };
  const loaded = readMaintenanceReview(selected);
  return { context, source, pack, selected, loaded, entry: loaded.binding.cases[0] };
}
async function sessionFixture() {
  const fixture = await delivery();
  const started = startMaintenanceSession({ ...fixture.selected, caseId: fixture.entry.case_id });
  const directory = join(fixture.loaded.directory, 'sessions', started.session_id);
  const options = {
    ...fixture.selected,
    sessionId: started.session_id,
    responseFile: started.response_file,
    execute: true,
  };
  return { ...fixture, started, directory, options };
}
function putResponse(fixture, mutate = () => {}) {
  const file = join(fixture.context.root, fixture.started.response_file);
  const response = JSON.parse(readFileSync(file, 'utf8'));
  const sourcePath = fixture.source.loaded.task.entry.file;
  const lines = fixture.source.loaded.task.reference_files[sourcePath].split(/\r?\n/);
  const index = lines.findIndex((line) => line.trim());
  const citation = {
    path: sourcePath,
    line: index + 1,
    quote: lines[index],
    reason: 'Unverified automated fixture reference, not a human judgment.',
  };
  Object.assign(response, {
    state: 'submitted',
    origin: 'unspecified',
    reviewer_alias: 'fixture-not-a-human-reviewer',
    blinding: {
      exposure: 'mapping-seen',
      notes: 'Automated test deliberately reads the private source mapping.',
    },
    summary: 'UNVERIFIED TEST INPUT: assessment parser and local execution only.',
    understood_behavior: 'Fixture references the actual frozen public contract.',
    next_change: citation,
    failure_recovery: 'Fixture records failure notes without semantic human acceptance.',
    follow_up: {
      scope:
        'Fixture-only source comment and supplied regression; not a genuine completed maintenance task.',
      acceptance: ['Exercise real public API regression capture.'],
      claimed_minutes: null,
      iterations: null,
      corrections: null,
    },
  });
  for (const id of REVIEW_DIMENSIONS)
    response.dimensions[id] = {
      score: null,
      reason: 'No human quality assessment was performed by this fixture.',
      evidence: [],
    };
  mutate(response, citation);
  writeFileSync(file, `${JSON.stringify(response, null, 2)}\n`);
  return response;
}
function followup(fixture, source = benchmarkRegressionSource(fixture.source.loaded.task)) {
  const file = fixture.source.loaded.task.entry.file;
  writeFileSync(
    join(fixture.started.workspace, file),
    `${readFileSync(join(fixture.started.workspace, file), 'utf8')}\n// Automated fixture-only maintenance input.\n`
  );
  writeFileSync(join(fixture.started.workspace, 'tests', 'followup.test.mjs'), source);
}
function resultFile(fixture) {
  return join(fixture.directory, 'result.json');
}
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe('frozen presentation-blind review delivery', () => {
  it('delivers real code/diff/rubric without origin metadata or invented scores', async () => {
    const context = project();
    const reference = await candidate(context, 'DEV-001', true, 'kernel');
    const bad = await candidate(context, 'DEV-002', false, 'baseline');
    const pack = prepareMaintenanceReview({
      ...context,
      runIds: [reference.run.run_id, bad.run.run_id],
    });
    const loaded = readMaintenanceReview({ ...context, reviewId: pack.review_id });
    expect(loaded.binding.cases.map((entry) => entry.origin)).toEqual([
      'unexecuted-candidate-calibration',
      'unexecuted-candidate-calibration',
    ]);
    const files = reviewSnapshot(pack.reviewer_directory).files;
    const all = Object.values(files).join('\n');
    expect(all).not.toContain(reference.run.run_id);
    expect(all).not.toContain(bad.run.run_id);
    expect(all).not.toContain('Kernel candidate:');
    expect(
      Object.keys(files).some((file) => /AGENTS\.md|WORKFLOW\.md|binding\.json/.test(file))
    ).toBe(false);
    for (const entry of loaded.binding.cases) {
      const response = JSON.parse(files[`${entry.case_id}/response-template.json`]);
      expect(response.state).toBe('draft');
      expect(response.reviewer_alias).toBeNull();
      expect(
        Object.values(response.dimensions).every((dimension) => dimension.score === null)
      ).toBe(true);
    }
    expect(
      Object.entries(files).some(
        ([file, text]) => file.endsWith('changes.patch') && text.includes('diff --git')
      )
    ).toBe(true);
    expect(reportMaintenanceReview({ ...context, reviewId: pack.review_id })).toMatchObject({
      authenticated_human_reviews: 0,
      pending_human_cases: 2,
      human_scores: null,
      active_human_minutes: null,
    });
  });

  it.each([[], ['RUN-duplicate', 'RUN-duplicate']])(
    'rejects missing or duplicate run selection',
    (runIds) => {
      const context = project();
      expect(() => prepareMaintenanceReview({ ...context, runIds })).toThrow('distinct');
    }
  );

  it('requires explicit held-out sample permission', async () => {
    const context = project();
    const source = await candidate(context, 'HOLD-001');
    expect(() => prepareMaintenanceReview({ ...context, runIds: [source.run.run_id] })).toThrow(
      'include-holdout'
    );
    const pack = prepareMaintenanceReview({
      ...context,
      runIds: [source.run.run_id],
      includeHoldout: true,
    });
    expect(
      readMaintenanceReview({ ...context, reviewId: pack.review_id }).binding.include_holdout
    ).toBe(true);
  });

  it('rejects candidate/grade drift after delivery', async () => {
    const fixture = await delivery();
    writeFileSync(
      join(fixture.source.run.workspace, fixture.source.loaded.task.entry.file),
      '// changed candidate\n'
    );
    expect(() => readMaintenanceReview(fixture.selected)).toThrow();
  });

  it('rejects edited reviewer snapshots', async () => {
    const fixture = await delivery();
    writeFileSync(
      join(fixture.pack.reviewer_directory, fixture.entry.case_id, 'CASE.md'),
      'Changed request\n'
    );
    expect(() => readMaintenanceReview(fixture.selected)).toThrow('delivery bytes changed');
  });

  it('rejects forged implementation/rubric bindings', async () => {
    const fixture = await delivery();
    const binding = { ...fixture.loaded.binding, harness_sha256: '0'.repeat(64) };
    writeFileSync(join(fixture.loaded.directory, 'binding.json'), JSON.stringify(binding));
    expect(() => readMaintenanceReview(fixture.selected)).toThrow('binding changed');
  });

  it('rejects a reviewer directory junction rather than reading external data', async () => {
    const fixture = await delivery();
    rmSync(fixture.pack.reviewer_directory, { recursive: true });
    const outside = join(fixture.context.root, 'outside');
    mkdirSync(outside);
    symlinkSync(
      outside,
      fixture.pack.reviewer_directory,
      process.platform === 'win32' ? 'junction' : 'dir'
    );
    expect(() => readMaintenanceReview(fixture.selected)).toThrow('symlink');
  });

  it.each(['binary', 'oversized'])(
    'rejects %s candidate data before reporting delivery readiness',
    async (kind) => {
      const context = project();
      const source = await candidate(context);
      writeFileSync(
        join(source.run.workspace, 'extra.dat'),
        kind === 'binary' ? Buffer.from([0, 255]) : 'x'.repeat(9 * 1024 * 1024)
      );
      await gradeBenchmark(source.selected);
      expect(() => prepareMaintenanceReview({ ...context, runIds: [source.run.run_id] })).toThrow(
        'UTF-8'
      );
    }
  );

  it('does not invent executable maintenance scope for clarification policy', async () => {
    const fixture = await delivery('DEV-003');
    expect(() =>
      startMaintenanceSession({ ...fixture.selected, caseId: fixture.entry.case_id })
    ).toThrow('resolved business policy');
  });
});

describe('real follow-up and unverified assessment evidence', () => {
  it('records actual supplied tests but never converts fixture data into human or semantic acceptance', async () => {
    const fixture = await sessionFixture();
    putResponse(fixture);
    followup(fixture);
    const submitted = await submitMaintenanceReview(fixture.options);
    expect(submitted.ok).toBe(true);
    expect(submitted.result).toMatchObject({
      execution_status: 'pass',
      active_human_minutes: null,
      human_verified: false,
      human_scores: null,
      follow_up_acceptance: 'not_semantically_verified',
    });
    expect(submitted.result.changed_paths).toContain('tests/followup.test.mjs');
    expect(checkMaintenanceSession(fixture.options)).toMatchObject({
      ok: true,
      human_verified: false,
      origin: 'unspecified',
    });
    const report = reportMaintenanceReview(fixture.selected);
    expect(report.authenticated_human_reviews).toBe(0);
    expect(report.pending_human_cases).toBe(1);
    expect(report.human_scores).toBeNull();
    expect(report.recommendation).toBe('insufficient_evidence');
  });

  it('requires explicit code execution and leaves no attempt marker when omitted', async () => {
    const fixture = await sessionFixture();
    await expect(submitMaintenanceReview({ ...fixture.options, execute: false })).rejects.toThrow(
      'Explicit execute'
    );
    expect(existsSync(join(fixture.directory, 'attempt.json'))).toBe(false);
  });

  it('rejects pending forms before running follow-up code', async () => {
    const fixture = await sessionFixture();
    followup(fixture);
    await expect(submitMaintenanceReview(fixture.options)).rejects.toThrow('Pending');
    expect(existsSync(join(fixture.directory, 'followup.stdout.log'))).toBe(false);
  });

  it.each([
    [
      'blank narrative',
      (response) => {
        response.summary = ' ';
      },
    ],
    [
      'wrong case',
      (response) => {
        response.case_id = `CASE-${'a'.repeat(36)}`;
      },
    ],
    [
      'out-of-range score',
      (response) => {
        response.dimensions.naming.score = 6;
      },
    ],
    [
      'uncited score',
      (response) => {
        response.dimensions.naming.score = 3;
      },
    ],
    [
      'wrong quote',
      (response) => {
        response.next_change.quote = 'not an actual source line';
      },
    ],
    [
      'traversal citation',
      (response) => {
        response.next_change.path = '../outside';
      },
    ],
    [
      'missing exposure',
      (response) => {
        response.blinding.exposure = 'not-declared';
      },
    ],
  ])('rejects %s without source execution', async (_name, mutate) => {
    const fixture = await sessionFixture();
    putResponse(fixture, mutate);
    followup(fixture);
    await expect(submitMaintenanceReview(fixture.options)).rejects.toThrow();
    expect(existsSync(join(fixture.directory, 'attempt.json'))).toBe(false);
  });

  it('accepts a cited ordinal fixture while keeping human metrics and active effort null', async () => {
    const fixture = await sessionFixture();
    putResponse(fixture, (response, citation) => {
      response.dimensions.naming = {
        score: 3,
        reason: 'Ordinal parser fixture only, not a human score.',
        evidence: [citation],
      };
      response.follow_up.claimed_minutes = 12;
    });
    followup(fixture);
    const submitted = await submitMaintenanceReview(fixture.options);
    expect(submitted.result.active_human_minutes).toBeNull();
    expect(submitted.result.elapsed_wall_ms).toBeGreaterThanOrEqual(0);
    expect(submitted.result.human_scores).toBeNull();
    expect(checkMaintenanceSession(fixture.options).human_verified).toBe(false);
  });

  it.each(['original test', 'unauthorized path', 'missing regression', 'no source change'])(
    'rejects %s follow-up',
    async (mode) => {
      const fixture = await sessionFixture();
      putResponse(fixture);
      followup(fixture);
      if (mode === 'original test')
        writeFileSync(
          join(fixture.started.workspace, 'tests', 'smoke.test.mjs'),
          '// changed baseline\n'
        );
      if (mode === 'unauthorized path')
        writeFileSync(join(fixture.started.workspace, 'extra.mjs'), '// unrelated\n');
      if (mode === 'missing regression')
        rmSync(join(fixture.started.workspace, 'tests', 'followup.test.mjs'));
      if (mode === 'no source change') {
        const file = fixture.source.loaded.task.entry.file;
        writeFileSync(
          join(fixture.started.workspace, file),
          fixture.source.loaded.task.reference_files[file]
        );
      }
      await expect(submitMaintenanceReview(fixture.options)).rejects.toThrow();
      expect(existsSync(join(fixture.directory, 'attempt.json'))).toBe(false);
    }
  );

  it('retains actual failing public regression output rather than reporting successful follow-up', async () => {
    const fixture = await sessionFixture();
    putResponse(fixture);
    followup(
      fixture,
      benchmarkRegressionSource(fixture.source.loaded.task).replace(
        'assert.deepEqual',
        'assert.notDeepEqual'
      )
    );
    const result = await submitMaintenanceReview(fixture.options);
    expect(result.ok).toBe(false);
    expect(result.result.execution_status).toBe('fail');
    expect(checkMaintenanceSession(fixture.options).execution_status).toBe('fail');
  });

  it('records an actual timeout as unavailable', async () => {
    const fixture = await sessionFixture();
    putResponse(fixture);
    followup(fixture, 'setInterval(()=>{},1000); await new Promise(()=>{});\n');
    const result = await submitMaintenanceReview({ ...fixture.options, timeoutMs: 200 });
    expect(result.ok).toBe(false);
    expect(result.result.execution.timed_out).toBe(true);
    expect(result.result.execution_status).toBe('unavailable');
  });

  it('detects candidate mutation caused by supplied tests', async () => {
    const fixture = await sessionFixture();
    putResponse(fixture);
    followup(
      fixture,
      `import{appendFileSync}from'node:fs';appendFileSync(new URL('../${fixture.source.loaded.task.entry.file}',import.meta.url),'\\n// during execution\\n');\n`
    );
    const result = await submitMaintenanceReview(fixture.options);
    expect(result.result.execution_status).toBe('unavailable');
    expect(result.result.errors.join(' ')).toContain('changed its candidate input');
    expect(() => checkMaintenanceSession(fixture.options)).toThrow('current source');
  });

  it('does not overwrite a submitted attempt', async () => {
    const fixture = await sessionFixture();
    putResponse(fixture);
    followup(fixture);
    await submitMaintenanceReview(fixture.options);
    const before = readFileSync(resultFile(fixture), 'utf8');
    await expect(submitMaintenanceReview(fixture.options)).rejects.toThrow('already attempted');
    expect(readFileSync(resultFile(fixture), 'utf8')).toBe(before);
  });

  it.each(['submitted-response.json', 'followup.stdout.log', 'followup.stderr.log'])(
    'rejects changed %s evidence',
    async (file) => {
      const fixture = await sessionFixture();
      putResponse(fixture);
      followup(fixture);
      await submitMaintenanceReview(fixture.options);
      const path = join(fixture.directory, file);
      writeFileSync(path, `${readFileSync(path, 'utf8')}\n `);
      expect(() => checkMaintenanceSession(fixture.options)).toThrow();
    }
  );

  it('rejects changed result timestamps rather than implying human effort', async () => {
    const fixture = await sessionFixture();
    putResponse(fixture);
    followup(fixture);
    await submitMaintenanceReview(fixture.options);
    const result = JSON.parse(readFileSync(resultFile(fixture), 'utf8'));
    result.elapsed_wall_ms += 10;
    writeFileSync(resultFile(fixture), JSON.stringify(result));
    expect(() => checkMaintenanceSession(fixture.options)).toThrow('current source');
  });

  it('reports an interrupted attempt as unavailable, not as a pending untouched session', async () => {
    const fixture = await sessionFixture();
    writeFileSync(join(fixture.directory, 'attempt.json'), '{"state":"recording"}\n');
    expect(reportMaintenanceReview(fixture.selected).sessions[0].status).toBe('unavailable');
  });
});
