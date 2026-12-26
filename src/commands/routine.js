import {
  disableRoutine,
  dryRunRoutine,
  enableRoutine,
  exportRoutineCiWorkflow,
  initRoutine,
  listRoutines,
  runRoutine,
} from '../core/routine-engine.js';

export default async function routineCommand(action, options = {}) {
  try {
    const projectRoot = options.cwd || process.cwd();
    let result;
    if (action === 'init') {
      result = initRoutine({
        projectRoot,
        id: options.id,
        preset: options.preset || 'dead-code',
        force: Boolean(options.force),
      });
    } else if (action === 'list') {
      result = listRoutines(projectRoot);
      if (!options.json) {
        printRoutineList(result);
        return result;
      }
    } else if (action === 'dry-run') {
      result = await dryRunRoutine({ projectRoot, id: options.id });
    } else if (action === 'enable') {
      result = enableRoutine({ projectRoot, id: options.id });
    } else if (action === 'disable') {
      result = disableRoutine({ projectRoot, id: options.id });
    } else if (action === 'run') {
      result = await runRoutine({
        projectRoot,
        id: options.id,
        keepWorktree: Boolean(options.keepWorktree),
      });
    } else if (action === 'export-ci') {
      result = exportRoutineCiWorkflow({
        projectRoot,
        id: options.id,
        outPath: options.out || null,
        allowUnverifiedDraft: Boolean(options.allowUnverifiedDraft),
      });
    } else {
      throw new Error(`Unknown routine action: ${action}`);
    }

    console.log(JSON.stringify(result, null, 2));
    if (result && result.ok === false) process.exitCode = 1;
    return result;
  } catch (error) {
    const result = { ok: false, error: error.message };
    console.error(JSON.stringify(result, null, 2));
    process.exitCode = 1;
    return result;
  }
}

function printRoutineList(result) {
  console.log('\n  loom routine — Unattended Maintenance Routines\n');
  if (!result.routines.length) {
    console.log(
      '  No routines found in .loom/routines/. Create one with: loom routine init --id weekly-sweep\n'
    );
    return;
  }
  for (const r of result.routines) {
    if (!r.valid) {
      console.log(`  ✗ ${r.id} — INVALID (${r.error})`);
      continue;
    }
    const status = r.enabled
      ? '✓ enabled'
      : r.dry_run_fresh
        ? '○ ready (dry-run passed)'
        : r.stale_since_dry_run
          ? '⚠ stale (re-run dry-run)'
          : '– needs dry-run';
    console.log(`  ${r.id} [${r.kind}] — ${status}`);
    if (r.schedule?.cron) console.log(`    cron: ${r.schedule.cron}`);
    if (r.last_run) console.log(`    last run: ${r.last_run.verdict} (${r.last_run.finished_at})`);
  }
  console.log('');
}
