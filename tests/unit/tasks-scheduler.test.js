import { describe, expect, it } from 'vitest';
import { buildBatches, detectConflicts, parseTaskFrontmatter } from '../../src/commands/tasks.js';

const task = (id, owns = [], reads = [], depends_on = []) => ({
  id,
  owns,
  reads,
  depends_on,
  description: id,
  complexity: 'medium',
});

describe('task scheduler grounding', () => {
  it('treats write/read overlap as a parallel conflict', () => {
    const tasks = [
      task('T1', ['src/shared/']),
      task('T2', ['src/feature.ts'], ['src/shared/types.ts']),
    ];

    expect(detectConflicts(tasks)).toMatchObject([{ taskA: 'T1', taskB: 'T2' }]);
    expect(buildBatches(tasks).batches).toMatchObject([{ type: 'serial', tasks: ['T1', 'T2'] }]);
  });

  it('keeps disjoint tasks parallel', () => {
    const tasks = [task('T1', ['src/a/']), task('T2', ['src/b/'])];
    expect(detectConflicts(tasks)).toEqual([]);
    expect(buildBatches(tasks).batches).toEqual([{ type: 'parallel', tasks: ['T1', 'T2'] }]);
  });

  it.each([
    ['src/shared/**', 'src/shared/a.js'],
    ['src\\shared\\**', 'src/shared/a.js'],
    ['src/shared/', 'src/shared/**'],
    ['src/shared/a.js', 'src/shared/**'],
  ])('detects write ownership overlap between %s and %s', (left, right) => {
    expect(detectConflicts([task('T1', [left]), task('T2', [right])])).toMatchObject([
      { taskA: 'T1', taskB: 'T2' },
    ]);
  });

  it.each([false, true])(
    'detects directory write/read overlap with reversed tasks=%s',
    (reverse) => {
      const tasks = [
        task('T1', ['src/shared/**']),
        task('T2', ['src/other.js'], ['src/shared/a.js']),
      ];
      expect(detectConflicts(reverse ? tasks.reverse() : tasks)).toHaveLength(1);
    }
  );

  it('keeps sibling paths and shared reads parallel', () => {
    const tasks = [
      task('T1', ['src/shared/**'], ['src/common/**']),
      task('T2', ['src/shared-other/a.js'], ['src/common/a.js']),
    ];
    expect(detectConflicts(tasks)).toEqual([]);
    expect(buildBatches(tasks).batches).toEqual([{ type: 'parallel', tasks: ['T1', 'T2'] }]);
  });
});

describe('task frontmatter public parser', () => {
  it.each([
    ['LF', '\n', ''],
    ['CRLF', '\r\n', ''],
    ['BOM with LF', '\n', '\uFEFF'],
    ['BOM with CRLF', '\r\n', '\uFEFF'],
  ])('parses block metadata with %s', (_name, newline, prefix) => {
    const content = [
      '---',
      'owns:',
      '  - "src/a,b.js" # a comma is part of the path',
      "reads: [src/shared/, 'src/#literal.js']",
      'depends_on:',
      '  - T2.md',
      'complexity: "custom level" # not a scheduling enum',
      'requirements: [REQ-001]',
      '---',
      '# Task',
    ].join(newline);
    expect(parseTaskFrontmatter(prefix + content)).toEqual({
      owns: ['src/a,b.js'],
      reads: ['src/shared/', 'src/#literal.js'],
      depends_on: ['T2.md'],
      complexity: 'custom level',
    });
  });

  it('preserves quoted inline values without comma splitting', () => {
    expect(
      parseTaskFrontmatter(
        '---\nowns: ["src/a,b.js", \'src/c,d.js\']\nreads: []\ndepends_on: []\n---'
      )
    ).toEqual({ owns: ['src/a,b.js', 'src/c,d.js'], reads: [], depends_on: [] });
  });

  it.each([
    '# Legacy task\n\nBody\n---\nowns: [not-frontmatter]\n---\n',
    '---\n---',
    '---\r\n# only a comment\r\n---\r\n',
    '---\nrequirements: [REQ-001]\n---\n',
  ])('returns no scheduling fields for legacy, empty or unrelated metadata %#', (content) => {
    expect(parseTaskFrontmatter(content)).toEqual({});
  });

  it.each(['owns', 'reads', 'depends_on'])('allows an explicitly empty %s list', (field) => {
    expect(parseTaskFrontmatter(`---\n${field}: []\n---\n`)).toEqual({ [field]: [] });
  });

  it.each(['owns', 'reads', 'depends_on'])('rejects invalid %s values', (field) => {
    for (const value of [
      'null',
      'src/file.js',
      '{}',
      '[false]',
      '[7]',
      '[""]',
      '["  "]',
      '[[nested]]',
    ]) {
      expect(() => parseTaskFrontmatter(`---\n${field}: ${value}\n---\n`)).toThrow(
        `Task field "${field}" must be an array of nonempty strings`
      );
    }
  });

  it.each(['null', '[]', '{}', '7', 'false', '""', '"  "'])(
    'rejects invalid complexity %s',
    (value) => {
      expect(() => parseTaskFrontmatter(`---\ncomplexity: ${value}\n---\n`)).toThrow(
        'Task field "complexity" must be a nonempty string'
      );
    }
  );

  it.each(['null', 'false', '7', 'scalar', '[src/file.js]'])(
    'rejects a non-mapping document %s',
    (value) => {
      expect(() => parseTaskFrontmatter(`---\n${value}\n---\n`)).toThrow('must be a YAML mapping');
    }
  );

  it.each(['---\nowns: [src/a.js\n---\n', '---\nowns: []\nowns: [src/a.js]\n---\n'])(
    'rejects malformed YAML and duplicate keys %#',
    (content) => {
      expect(() => parseTaskFrontmatter(content)).toThrow('Invalid YAML frontmatter');
    }
  );

  it.each(['---\nowns: []\n', '---\nowns: []\n---not-a-delimiter\n'])(
    'rejects an unclosed header %#',
    (content) => {
      expect(() => parseTaskFrontmatter(content)).toThrow('Unclosed YAML frontmatter');
    }
  );

  it('honors parsed block dependencies even when task numbers suggest the reverse order', () => {
    const metadata = parseTaskFrontmatter('---\nowns: [src/a.js]\ndepends_on:\n  - T2.md\n---\n');
    const result = buildBatches([{ ...task('T1'), ...metadata }, task('T2', ['src/b.js'])]);
    expect(result).toEqual({
      batches: [
        { type: 'parallel', tasks: ['T2'] },
        { type: 'parallel', tasks: ['T1'] },
      ],
      cycle: null,
    });
  });
});

describe('task dependency graph public boundary', () => {
  it('keeps valid DAG batches and public task labels unchanged', () => {
    const tasks = [
      task('t01.MD', ['src/end.js'], [], [' T002.md ', 't003']),
      task('T002', ['src/left.js'], [], ['T4.md']),
      task('t003.md', ['src/right.js'], [], ['t004']),
      task('T4', ['src/start.js']),
    ];
    const before = structuredClone(tasks);
    expect(buildBatches(tasks)).toEqual({
      batches: [
        { type: 'parallel', tasks: ['T4'] },
        { type: 'parallel', tasks: ['T002', 't003.md'] },
        { type: 'parallel', tasks: ['t01.MD'] },
      ],
      cycle: null,
    });
    expect(tasks).toEqual(before);
  });

  it('keeps ownership conflicts serial after resolving dependency aliases', () => {
    expect(
      buildBatches([
        task('T1', ['src/shared/**'], [], ['t003.MD']),
        task('T2', ['src/shared/a.js'], [], ['T03']),
        task('T3', ['src/base.js']),
      ])
    ).toEqual({
      batches: [
        { type: 'parallel', tasks: ['T3'] },
        { type: 'serial', tasks: ['T1', 'T2'], reason: 'file conflict' },
      ],
      cycle: null,
    });
  });

  it('does not round large task numbers into the same ID', () => {
    expect(
      buildBatches([
        task('T9007199254740993', [], [], ['t09007199254740992.md']),
        task('T9007199254740992'),
      ])
    ).toEqual({
      batches: [
        { type: 'parallel', tasks: ['T9007199254740992'] },
        { type: 'parallel', tasks: ['T9007199254740993'] },
      ],
      cycle: null,
    });
  });

  it('accepts an empty graph and does not repeat tasks for repeated references', () => {
    expect(buildBatches([])).toEqual({ batches: [], cycle: null });
    expect(buildBatches([task('T1', [], [], ['T0', 't000.md']), task('T000')])).toEqual({
      batches: [
        { type: 'parallel', tasks: ['T000'] },
        { type: 'parallel', tasks: ['T1'] },
      ],
      cycle: null,
    });
  });

  it('identifies a missing dependency rather than returning a cycle', () => {
    const tasks = [task('T2'), task('T1', [], [], ['t009.MD'])];
    expect(() => buildBatches(tasks)).toThrow('Missing dependency T9 referenced by T1');
  });

  it.each(['T1', 't001.md', ' T0001.MD '])('rejects a self dependency via %s', (reference) => {
    expect(() => buildBatches([task('T1', [], [], [reference])])).toThrow(
      'Self dependency in T1: T1 -> T1'
    );
  });

  it.each([
    ['T1', 'T1'],
    ['T1', 't001.MD'],
    ['T000', 'T0.md'],
  ])('rejects duplicate task identities %s and %s', (left, right) => {
    const tasks = [
      { ...task(left), file: 'tasks/first.md' },
      { ...task(right), file: 'tasks/second.md' },
    ];
    expect(() => buildBatches(tasks)).toThrow(/Duplicate task ID .*first\.md and .*second\.md/);
  });

  it.each(['../T2.md', 'T2.txt', 'T2.md.md', 'T2/T3', '', null, 2])(
    'rejects an invalid dependency reference %s with task context',
    (reference) => {
      expect(() =>
        buildBatches([{ ...task('T1', [], [], [reference]), file: 'tasks/T1.md' }, task('T2')])
      ).toThrow('Invalid dependency in tasks/T1.md');
    }
  );

  it.each(['not-a-task', 'T-1', '../T1', null, 1])('rejects invalid task ID %s', (id) => {
    expect(() => buildBatches([task(id)])).toThrow('Invalid task ID');
  });

  it.each(['T2', {}, 2])('rejects a non-array dependency declaration %s', (references) => {
    expect(() => buildBatches([task('T1', [], [], references)])).toThrow(
      'Invalid dependencies in T1: expected an array'
    );
  });

  it('reports a closed two-node cycle without mutating input', () => {
    const tasks = [task('T1', [], [], ['t002.MD']), task('T2', [], [], ['T01'])];
    const before = structuredClone(tasks);
    expect(buildBatches(tasks)).toEqual({ batches: [], cycle: ['T1', 'T2', 'T1'] });
    expect(tasks).toEqual(before);
  });

  it('excludes blocked downstream tasks and completed dependencies from the cycle', () => {
    const tasks = [
      task('T9', [], [], ['T1']),
      task('T1', [], [], ['T0', 'T2']),
      task('T2', [], [], ['T3']),
      task('T3', [], [], ['T1']),
      task('T0'),
    ];
    expect(buildBatches(tasks)).toEqual({
      batches: [{ type: 'parallel', tasks: ['T0'] }],
      cycle: ['T1', 'T2', 'T3', 'T1'],
    });
  });

  it('reports one real cycle when disconnected cycles exist', () => {
    const tasks = [
      task('T1', [], [], ['T2']),
      task('T2', [], [], ['T1']),
      task('T3', [], [], ['T4']),
      task('T4', [], [], ['T3']),
    ];
    expect(buildBatches(tasks)).toEqual({ batches: [], cycle: ['T1', 'T2', 'T1'] });
  });
});
