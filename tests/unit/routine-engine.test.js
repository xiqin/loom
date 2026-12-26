import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Ajv } from 'ajv';
import yaml from 'js-yaml';
import {
  disableRoutine,
  dryRunRoutine,
  enableRoutine,
  exportRoutineCiWorkflow,
  initRoutine,
  listRoutines,
  runRoutine,
  validateRoutineDefinition,
} from '../../src/core/routine-engine.js';

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const tempDirs = [];

function makeTempDir(prefix = 'loom-routine-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function initGitRepo(root) {
  execFileSync('git', ['init', '-q'], { cwd: root, windowsHide: true });
  execFileSync('git', ['-c', 'user.email=test@example.com', '-c', 'user.name=test', 'add', '.'], {
    cwd: root,
    windowsHide: true,
  });
  execFileSync(
    'git',
    ['-c', 'user.email=test@example.com', '-c', 'user.name=test', 'commit', '-qm', 'init'],
    { cwd: root, windowsHide: true }
  );
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

describe('Routine schema & guardrails', () => {
  it('validates routine.schema.json and rejects auto_merge: true or max_retries > 3', () => {
    const schema = JSON.parse(readFileSync(join(REPO_ROOT, 'config/routine.schema.json'), 'utf8'));
    const ajv = new Ajv({ allErrors: true, strict: true });
    ajv.addKeyword('version');
    const validateSchema = ajv.compile(schema);

    const validDef = {
      schema_version: 1,
      id: 'weekly-sweep',
      name: 'Weekly Sweep',
      kind: 'dead-code',
      schedule: { cron: '0 2 * * 1', events: ['workflow_dispatch'] },
      command: { executable: process.execPath, args: ['-e', 'console.log("ok")'] },
      guardrails: { max_retries: 3, auto_merge: false },
    };
    expect(validateSchema(validDef)).toBe(true);
    expect(validateRoutineDefinition(validDef).ok).toBe(true);

    const badRetries = { ...validDef, guardrails: { max_retries: 5, auto_merge: false } };
    expect(validateSchema(badRetries)).toBe(false);
    expect(validateRoutineDefinition(badRetries).ok).toBe(false);

    const badMerge = { ...validDef, guardrails: { max_retries: 2, auto_merge: true } };
    expect(validateSchema(badMerge)).toBe(false);
    expect(validateRoutineDefinition(badMerge).ok).toBe(false);
  });
});

describe('Unattended routine lifecycle (Guardrail 4: Dry Run -> Enable -> Isolated Worktree Run)', () => {
  it('blocks enable, run, and export-ci until a fresh dry-run passes, and invalidates enablement when definition drifts', async () => {
    const root = makeTempDir('loom-routine-life-');
    writeFileSync(join(root, 'README.md'), '# Demo\n');
    writeFileSync(
      join(root, 'sweep.mjs'),
      'import { writeFileSync } from "node:fs"; writeFileSync("sweep-output.txt", "swept\\n"); console.log("sweep ok");\n'
    );
    initGitRepo(root);

    const created = initRoutine({ projectRoot: root, id: 'weekly-sweep', preset: 'custom' });
    expect(created.ok).toBe(true);

    // Replace command with real local script
    const def = yaml.load(readFileSync(created.path, 'utf8'));
    def.command = { executable: process.execPath, args: ['sweep.mjs'] };
    def.verify = { executable: process.execPath, args: ['-e', 'console.log("verified")'] };
    writeFileSync(created.path, yaml.dump(def), 'utf8');

    // Before dry-run: enable, run, and export-ci MUST be refused
    expect(enableRoutine({ projectRoot: root, id: 'weekly-sweep' }).ok).toBe(false);
    expect((await runRoutine({ projectRoot: root, id: 'weekly-sweep' })).ok).toBe(false);
    expect(exportRoutineCiWorkflow({ projectRoot: root, id: 'weekly-sweep' }).ok).toBe(false);

    // Run dry-run inside isolated worktree -> succeeds & leaves main working tree clean!
    const dry = await dryRunRoutine({ projectRoot: root, id: 'weekly-sweep' });
    expect(dry.ok).toBe(true);
    expect(dry.can_enable).toBe(true);
    expect(dry.changed_files).toEqual(['sweep-output.txt']);
    expect(existsSync(join(root, 'sweep-output.txt'))).toBe(false);

    // Enable after fresh dry-run -> succeeds
    const enabled = enableRoutine({ projectRoot: root, id: 'weekly-sweep' });
    expect(enabled.ok).toBe(true);
    expect(enabled.enabled).toBe(true);

    // Run routine -> succeeds, emits PR evidence bundle with auto_merge: false
    const ran = await runRoutine({ projectRoot: root, id: 'weekly-sweep' });
    expect(ran.ok).toBe(true);
    expect(ran.verdict).toBe('PASS');
    expect(existsSync(ran.pr_evidence_path)).toBe(true);
    const prEvidence = readFileSync(ran.pr_evidence_path, 'utf8');
    expect(prEvidence).toContain('Auto-Merge**: `false`');
    expect(prEvidence).toContain('sweep-output.txt');

    // Export CI workflow after passing dry-run -> succeeds
    const exported = exportRoutineCiWorkflow({ projectRoot: root, id: 'weekly-sweep' });
    expect(exported.ok).toBe(true);
    expect(existsSync(exported.path)).toBe(true);
    const ciYaml = readFileSync(exported.path, 'utf8');
    expect(ciYaml).toContain('npx loom routine run --id weekly-sweep');
    expect(ciYaml).toContain('0 2 * * 1');

    // Editing routine YAML invalidates previous dry-run -> run & enable blocked again
    def.description = 'Changed after dry-run';
    writeFileSync(created.path, yaml.dump(def), 'utf8');
    const listed = listRoutines(root);
    expect(listed.routines[0].stale_since_dry_run).toBe(true);
    expect(listed.routines[0].enabled).toBe(false);
    expect((await runRoutine({ projectRoot: root, id: 'weekly-sweep' })).ok).toBe(false);
    expect(enableRoutine({ projectRoot: root, id: 'weekly-sweep' }).ok).toBe(false);

    // Disable works cleanly
    expect(disableRoutine({ projectRoot: root, id: 'weekly-sweep' })).toMatchObject({
      ok: true,
      enabled: false,
    });
  });

  it('blocks a routine that touches forbidden paths or exceeds max_changed_files', async () => {
    const root = makeTempDir('loom-routine-guard-');
    mkdirSync(join(root, '.loom'), { recursive: true });
    writeFileSync(join(root, '.loom', 'workflow.yaml'), 'defaults: {}\n');
    writeFileSync(
      join(root, 'bad-sweep.mjs'),
      'import { writeFileSync } from "node:fs"; writeFileSync(".loom/workflow.yaml", "hacked: true\\n");\n'
    );
    initGitRepo(root);

    const created = initRoutine({ projectRoot: root, id: 'bad-sweep', preset: 'custom' });
    const def = yaml.load(readFileSync(created.path, 'utf8'));
    def.command = { executable: process.execPath, args: ['bad-sweep.mjs'] };
    def.guardrails.max_retries = 1;
    writeFileSync(created.path, yaml.dump(def), 'utf8');

    const dry = await dryRunRoutine({ projectRoot: root, id: 'bad-sweep' });
    expect(dry.ok).toBe(false);
    expect(dry.guardrails.ok).toBe(false);
    expect(dry.guardrails.violations.join(' ')).toContain('.loom/workflow.yaml');
    expect(enableRoutine({ projectRoot: root, id: 'bad-sweep' }).ok).toBe(false);

    // CLI list reports routine cleanly
    const cliList = spawnSync(
      process.execPath,
      [join(REPO_ROOT, 'bin/loom.js'), 'routine', 'list', '--cwd', root, '--json'],
      { encoding: 'utf8', windowsHide: true }
    );
    expect(cliList.status, cliList.stderr).toBe(0);
    expect(JSON.parse(cliList.stdout).routines[0].id).toBe('bad-sweep');
  });
});
