import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
  existsSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { validatePlan } from '../../skills/loom-writing-plans/scripts/validate-plan.mjs';
import { analyzeTaskDependencies } from '../../src/core/task-scheduler.js';

const cli = resolve('bin/loom.js');
const planCli = resolve('skills/loom-writing-plans/scripts/validate-plan.mjs');
const roots = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function header(owns = '[src/a.js]', depends = '[]', reads = '[]') {
  return `owns: ${owns}\nreads: ${reads}\ndepends_on: ${depends}\nrequirements: [REQ-001]\nbehavior_ids: [REQ-001-B01]\ncomplexity: low`;
}

function taskText(id, metadata = header()) {
  return `---\n${metadata}\n---\n# Task ${id}\n## Complexity\nLow.\n## Dependencies\nDeclared in metadata.\n## Files\nsrc/\n## Acceptance Mapping\nREQ-001 / REQ-001-B01\n## Test\n- [ ] Verify public behavior.\n`;
}

function fixture(tasks) {
  const root = mkdtempSync(join(tmpdir(), 'loom-task-consistency-'));
  roots.push(root);
  const specDir = join(root, 'specs/change');
  mkdirSync(join(specDir, 'tasks'), { recursive: true });
  writeFileSync(join(specDir, 'spec.md'), '# Spec\nREQ-001: Keep task contracts consistent.\n');
  writeFileSync(
    join(specDir, 'plan.md'),
    '# Plan\n## Task Overview\n' +
      Object.keys(tasks)
        .map((name) => `- tasks/${name}`)
        .join('\n') +
      '\n## Dependencies\nDeclared in task metadata.\n'
  );
  const ids = Object.keys(tasks).map((name) => name.replace(/\.md$/i, '').toUpperCase());
  writeFileSync(
    join(specDir, 'requirements.json'),
    JSON.stringify({
      schema_version: 1,
      requirements: [
        {
          id: 'REQ-001',
          status: 'candidate_implemented',
          acceptance: ['Consistent common task rules.'],
          behaviors: [
            {
              id: 'REQ-001-B01',
              category: 'happy-path',
              status: 'candidate_implemented',
              description: 'Validate task contracts.',
              acceptance: ['Keep role-specific rules.'],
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
          tasks: ids,
          tests: [],
          evidence: [],
          behaviors: { 'REQ-001-B01': { tasks: ids, tests: [], evidence: [] } },
        },
      },
    })
  );
  for (const [name, content] of Object.entries(tasks))
    writeFileSync(join(specDir, 'tasks', name), content);
  return { root, specDir };
}

function schedule(data, ...args) {
  return spawnSync(process.execPath, [cli, 'tasks', '--spec-dir', 'specs/change', ...args], {
    cwd: data.root,
    encoding: 'utf8',
    timeout: 30000,
    windowsHide: true,
  });
}

function planCommand(data) {
  return spawnSync(process.execPath, [planCli, '--spec-dir', 'specs/change'], {
    cwd: data.root,
    encoding: 'utf8',
    timeout: 30000,
    windowsHide: true,
  });
}

function snapshot(root) {
  const files = {};
  function visit(directory, prefix = '') {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      const relative = prefix + entry.name;
      if (entry.isDirectory()) visit(path, relative + '/');
      else files[relative] = readFileSync(path);
    }
  }
  visit(root);
  return files;
}

describe('planning and scheduling common task contracts', () => {
  it.each(['T1.md', 't001.MD', ' T0001.md ', 't1'])(
    'accepts dependency alias %s in both entries',
    (reference) => {
      const data = fixture({
        'T1.md': taskText(1),
        'T2.md': taskText(2, header('[src/b.js]', `[${JSON.stringify(reference)}]`)),
      });
      expect(validatePlan(data).errors).toEqual([]);
      const result = schedule(data);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toMatch(/Batch 1[\s\S]*T1:[\s\S]*Batch 2[\s\S]*T2:/);
    }
  );

  it.each([
    ['LF', '\n', ''],
    ['CRLF', '\r\n', ''],
    ['BOM/LF', '\n', '\uFEFF'],
    ['BOM/CRLF', '\r\n', '\uFEFF'],
  ])('preserves block lists and comments with %s', (_name, newline, prefix) => {
    const metadata =
      'owns:\n  - "src/a,b.js" # comma belongs to the path\nreads: []\ndepends_on: []\nrequirements:\n  - REQ-001\nbehavior_ids:\n  - REQ-001-B01\ncomplexity: low # comment';
    const data = fixture({
      'T1.md': prefix + taskText(1, metadata).replace(/\n/g, newline),
      'T2.md': taskText(2, header('[src/a]')),
    });
    expect(validatePlan(data).errors).toEqual([]);
    const result = schedule(data, '--validate');
    expect(result.status, result.stderr).toBe(0);
  });

  it.each([
    ['src/shared/', 'src/shared/a.js'],
    ['src/shared/**', 'src/shared/a.js'],
    ['src/shared/a.js', 'src/shared/**'],
    ['src\\shared\\**', 'src/shared/a.js'],
    ['src/shared', 'src/shared/**'],
  ])('rejects write ownership overlap between %s and %s', (left, right) => {
    const data = fixture({
      'T1.md': taskText(1, header(`[${JSON.stringify(left)}]`)),
      'T2.md': taskText(2, header(`[${JSON.stringify(right)}]`)),
    });
    const plan = validatePlan(data);
    expect(plan.ok).toBe(false);
    expect(plan.errors.join('\n')).toContain('overlap across tasks: T1, T2');
    const result = schedule(data, '--validate');
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('1 file ownership conflict(s)');
  });

  it('does not invent overlap between sibling directories or quoted comma paths', () => {
    const data = fixture({
      'T1.md': taskText(1, header('[src/shared/**, "src/a,b.js"]')),
      'T2.md': taskText(2, header('[src/shared-other/a.js, src/a]')),
    });
    expect(validatePlan(data).errors).toEqual([]);
    expect(schedule(data, '--validate').status).toBe(0);
  });

  it('does not reject overlapping declarations within one task', () => {
    const data = fixture({ 'T1.md': taskText(1, header('[src/shared/**, src/shared/a.js]')) });
    expect(validatePlan(data).errors).toEqual([]);
    expect(schedule(data, '--validate').status).toBe(0);
  });

  it.each([
    ['duplicate YAML keys', header() + '\nowns: [src/b.js]'],
    ['broken YAML', header().replace('[src/a.js]', '[src/a.js')],
    ['scalar owns', header('src/a.js')],
    ['null reads', header('[src/a.js]', '[]', 'null')],
    ['object dependencies', header('[src/a.js]', '{}')],
    ['numeric complexity', header().replace('complexity: low', 'complexity: 7')],
    ['array document', '[owns, reads]'],
    ['scalar document', 'text'],
    ['null document', 'null'],
  ])('rejects %s without throwing or printing success', (_name, metadata) => {
    const data = fixture({ 'T1.md': taskText(1, metadata) });
    const plan = validatePlan(data);
    expect(plan.ok).toBe(false);
    expect(plan.errors.join('\n')).toContain('tasks/T1.md');
    for (const run of [planCommand(data), schedule(data, '--validate')]) {
      expect(run.status, run.stderr).toBe(1);
      expect(run.stderr).not.toMatch(/\n\s+at /);
      expect(run.stdout).not.toContain('Dependency graph valid');
    }
  });

  it('rejects an unclosed header in both entries', () => {
    const data = fixture({ 'T1.md': '---\nowns: [src/a.js]\n' });
    expect(validatePlan(data).errors.join('\n')).toContain('Unclosed YAML frontmatter');
    expect(schedule(data, '--validate').stderr).toContain('Unclosed YAML frontmatter');
  });

  it.each(['requirements', 'behavior_ids'])(
    'validates planning-specific %s as a string array',
    (field) => {
      const data = fixture({
        'T1.md': taskText(
          1,
          header().replace(
            `${field}: [${field === 'requirements' ? 'REQ-001' : 'REQ-001-B01'}]`,
            `${field}: [7]`
          )
        ),
      });
      const plan = validatePlan(data);
      expect(plan.ok).toBe(false);
      expect(plan.errors.join('\n')).toContain(
        `Task field "${field}" must be an array of nonempty strings`
      );
      expect(schedule(data, '--validate').status).toBe(0);
    }
  );

  it('retains missing-edge and actual-cycle diagnostics together', () => {
    const data = fixture({
      'T1.md': taskText(1, header('[src/a.js]', '[T2.md]')),
      'T2.md': taskText(2, header('[src/b.js]', '[T1, t009.MD]')),
    });
    const plan = validatePlan(data);
    expect(plan.errors).toContain('Missing dependency T9 referenced by tasks/T2.md');
    expect(plan.errors).toContain('task dependency graph contains a cycle: T1 -> T2 -> T1');
    const result = schedule(data, '--validate');
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Missing dependency T9');
    expect(result.stdout).toBe('');
  });

  it.each([
    ['[t001.MD]', 'Self dependency'],
    ['[../T2.md]', 'Invalid dependency'],
    ['[T9.md]', 'Missing dependency T9'],
  ])('rejects dependency %s consistently', (dependencies, diagnostic) => {
    const data = fixture({ 'T1.md': taskText(1, header('[src/a.js]', dependencies)) });
    expect(validatePlan(data).errors.join('\n')).toContain(diagnostic);
    const result = schedule(data, '--validate');
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(diagnostic);
  });

  it('keeps planning strictness without rejecting legitimate ordered read/write work', () => {
    const data = fixture({
      'T1.md': taskText(1, header('[src/shared.js]')),
      'T2.md': taskText(2, header('[src/b.js]', '[T1.md]', '[src/shared.js]')),
    });
    expect(validatePlan(data).errors).toEqual([]);
    expect(schedule(data).status).toBe(0);
    // Validation intentionally reports global write/read conflicts even if ordered.
    expect(schedule(data, '--validate').status).toBe(1);
  });

  it('retains strict contiguous filenames only for planning', () => {
    const data = fixture({
      'T1.md': taskText(1),
      'T3.md': taskText(3, header('[src/b.js]', '[T1]')),
    });
    expect(validatePlan(data).errors.join('\n')).toContain('Task files must be contiguous');
    expect(schedule(data, '--validate').status).toBe(0);
  });

  it('retains task checklist and requirement/behavior mapping validation', () => {
    const data = fixture({
      'T1.md': taskText(1)
        .replace('- [ ] Verify public behavior.', 'Verify public behavior.')
        .replace('requirements: [REQ-001]', 'requirements: [REQ-999]')
        .replace('behavior_ids: [REQ-001-B01]', 'behavior_ids: [REQ-001-B99]'),
    });
    const errors = validatePlan(data).errors.join('\n');
    expect(errors).toContain('missing checklist steps');
    expect(errors).toContain('references unknown spec requirement REQ-999');
    expect(errors).toContain('references unknown behavior REQ-001-B99');
    expect(errors).toContain('is not mapped to any task');
  });

  it('keeps legacy no-header tasks schedulable while planning rejects them', () => {
    const data = fixture({ 'T1.md': '# Task 1\n\nLegacy work.\n' });
    expect(validatePlan(data).errors.join('\n')).toContain('missing YAML frontmatter');
    const result = schedule(data);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('no "owns" declaration');
  });

  it.each([false, true])('keeps both real CLI entries read-only with invalid=%s', (invalid) => {
    const data = fixture({
      'T1.md': taskText(1),
      'T2.md': taskText(2, header('[src/b.js]', invalid ? '[T9]' : '[T1.md]')),
    });
    const before = snapshot(data.root);
    for (const run of [planCommand(data), schedule(data, '--validate')]) {
      expect(run.status, run.stderr).toBe(invalid ? 1 : 0);
      expect(snapshot(data.root)).toEqual(before);
      expect(existsSync(join(data.root, '.loom'))).toBe(false);
    }
  });
});

describe('shared dependency analysis for plan aggregation', () => {
  it('retains multiple input errors and no-file labels without mutating tasks', () => {
    const tasks = [
      { id: 'T1', depends_on: ['T9', 'T1', '../T2'] },
      { id: 't001.MD', depends_on: [] },
      { id: 'T2', depends_on: 'T1' },
      { id: 'invalid' },
      { id: 'T3' },
    ];
    const before = structuredClone(tasks);
    const result = analyzeTaskDependencies(tasks);
    expect(result.errors).toEqual(
      expect.arrayContaining([
        'Duplicate task ID T1: T1 and t001.MD',
        'Invalid task ID: invalid',
        'Missing dependency T9 referenced by T1',
        'Self dependency in T1: T1 -> T1',
        'Invalid dependency in T1: ../T2',
        'Invalid dependencies in T2: expected an array',
      ])
    );
    expect(result.cycle).toBe(null);
    expect(tasks).toEqual(before);
  });

  it.each([false, true])(
    'handles long dependency chains without recursive stack growth, cyclic=%s',
    (cyclic) => {
      const count = 12000;
      const tasks = Array.from({ length: count }, (_, index) => ({
        id: `T${index + 1}`,
        depends_on: index + 1 < count ? [`T${index + 2}`] : cyclic ? ['T1'] : [],
      }));
      const result = analyzeTaskDependencies(tasks);
      expect(result.errors).toEqual([]);
      if (cyclic) {
        expect(result.cycle).toHaveLength(count + 1);
        expect(result.cycle[0]).toBe('T1');
        expect(result.cycle.at(-1)).toBe('T1');
      } else expect(result.cycle).toBe(null);
    }
  );
});
