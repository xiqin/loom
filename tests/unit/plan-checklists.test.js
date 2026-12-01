import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validatePlan } from '../../skills/loom-writing-plans/scripts/validate-plan.mjs';

const roots = [];
function planWithChecklist(
  steps,
  plan = '# Plan\n## Task Overview\nTask 1: tasks/T1.md\n## Dependencies\nNone.\n'
) {
  const specDir = mkdtempSync(join(tmpdir(), 'loom-plan-checklist-'));
  roots.push(specDir);
  mkdirSync(join(specDir, 'tasks'));
  writeFileSync(join(specDir, 'spec.md'), '# REQ-001 Existing behavior\n');
  writeFileSync(join(specDir, 'plan.md'), plan);
  writeFileSync(
    join(specDir, 'requirements.json'),
    JSON.stringify({
      schema_version: 1,
      requirements: [
        {
          id: 'REQ-001',
          status: 'candidate_implemented',
          acceptance: ['Keep task structure valid across progress states.'],
          behaviors: [
            {
              id: 'REQ-001-B01',
              category: 'happy-path',
              status: 'candidate_implemented',
              description: 'Recognize a declared task checklist.',
              acceptance: ['Valid checklist syntax is recognized.'],
            },
          ],
        },
      ],
    })
  );
  writeFileSync(
    join(specDir, 'traceability.json'),
    JSON.stringify({
      requirements: {
        'REQ-001': {
          tasks: ['T1'],
          tests: [],
          evidence: [],
          behaviors: { 'REQ-001-B01': { tasks: ['T1'], tests: [], evidence: [] } },
        },
      },
    })
  );
  writeFileSync(
    join(specDir, 'tasks', 'T1.md'),
    [
      '---',
      'owns: [src/example.js]',
      'reads: []',
      'depends_on: []',
      'requirements: [REQ-001]',
      'behavior_ids: [REQ-001-B01]',
      'complexity: low',
      '---',
      '# Task 1: Existing behavior',
      '## Dependencies',
      'None.',
      '## Complexity',
      'Low.',
      '## Files',
      'src/example.js',
      '## Acceptance Mapping',
      'REQ-001 / REQ-001-B01',
      'Run public behavior tests; the checklist is not proof of execution.',
      steps,
      '',
    ].join('\n')
  );
  return specDir;
}
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true, maxRetries: 10 });
});

describe('plan checklist syntax across task progress', () => {
  it('validates the current template with a linked task list', () => {
    const template = readFileSync(
      new URL('../../skills/loom-writing-plans/assets/plan-template.md', import.meta.url),
      'utf8'
    );
    const plan = template.replace(/^- \[T2 .+\n/m, '');
    const result = validatePlan({
      specDir: planWithChecklist('- [ ] Implement the behavior.', plan),
    });

    expect(result).toMatchObject({ ok: true, errors: [], warnings: [] });
  });

  it.each([
    '- [ ] Implement the behavior.',
    '- [x] Implemented the behavior.',
    '- [X] Implemented the behavior.',
    '- [x] Implemented the behavior.\n- [ ] Run final verification.',
  ])('retains plan structure validity for %s', (steps) => {
    const result = validatePlan({ specDir: planWithChecklist(steps) });
    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);
  });

  it.each(['No checklist.', '- [] Invalid marker.', '- [y] Invalid state.'])(
    'still rejects missing or malformed checklist %s',
    (steps) => {
      const result = validatePlan({ specDir: planWithChecklist(steps) });
      expect(result.ok).toBe(false);
      expect(result.errors).toContain('tasks/T1.md missing checklist steps');
    }
  );
});
