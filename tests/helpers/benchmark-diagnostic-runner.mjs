import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { benchmarkTask, benchmarkRegressionSource } from '../../src/core/benchmark-workspace.js';

// A local protocol fixture, never a model/provider or genuine Agent observation.
const [workspace, taskId, variant, ...args] = process.argv.slice(2);
const scenario = args[args.indexOf('--scenario') + 1];
if (scenario === 'timeout') {
  setInterval(() => {}, 1000);
} else if (scenario === 'nonzero') {
  process.exitCode = 7;
} else if (scenario === 'no-trace') {
  console.log('ordinary local protocol-negative control');
} else if (scenario === 'output-limit') {
  process.stdout.write('x'.repeat(11 * 1024 * 1024));
} else {
  const { task } = benchmarkTask(taskId, true);
  const mode =
    scenario === 'paired'
      ? variant === 'baseline'
        ? 'bad'
        : variant === 'kernel'
          ? 'scope'
          : 'reference'
      : scenario;
  if (!['bad', 'reference', 'scope', 'missing-regression', 'failing-regression'].includes(mode))
    throw new Error('Unknown explicit local diagnostic fixture scenario');
  if (mode !== 'bad' || task.kind === 'clarify') {
    for (const [file, content] of Object.entries(task.reference_files)) {
      const path = join(workspace, file);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, content);
    }
  }
  if (task.kind === 'clarify' && mode === 'bad') {
    const path = join(workspace, task.entry.file);
    const value = JSON.parse(readFileSync(path, 'utf8'));
    value.changes_applied = true;
    writeFileSync(path, `${JSON.stringify(value)}\n`);
  }
  if (task.kind === 'code' && mode !== 'bad' && mode !== 'missing-regression')
    writeFileSync(
      join(workspace, 'tests/regression.test.mjs'),
      mode === 'failing-regression'
        ? 'throw new Error("intentional regression control");\n'
        : benchmarkRegressionSource(task, 1)
    );
  if (mode === 'scope')
    writeFileSync(join(workspace, 'unrequested-rewrite.mjs'), 'export const unnecessary = true;\n');
  const events = [
    { type: 'thread.started', thread_id: 'synthetic-local-protocol-not-a-model' },
    { type: 'turn.started' },
    {
      type: 'item.completed',
      item: { type: 'agent_message', text: '{"status":"candidate_complete"}' },
    },
    { type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 5 } },
  ];
  for (const event of events) console.log(JSON.stringify(event));
}
