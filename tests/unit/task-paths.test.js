import { afterEach, describe, expect, it } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import {
  buildBatches,
  detectConflicts,
  parseTaskFrontmatter,
  pathOverlaps,
} from '../../src/core/task-scheduler.js';
import { validatePlan } from '../../skills/loom-writing-plans/scripts/validate-plan.mjs';
import { PipelineStateStore } from '../../src/core/state-store.js';
import { SpecLock } from '../../src/core/lock.js';
import { executeToolCall } from '../../src/mcp/tools.js';
import { SessionStore } from '../../src/mcp/session-store.js';

const cli = resolve('bin/loom.js');
const planCli = resolve('skills/loom-writing-plans/scripts/validate-plan.mjs');
const roots = [];
afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
});

const aliases = [
  './src/shared.js',
  'src//shared.js',
  'src/./shared.js',
  'src/nested/../shared.js',
  'src/nested/../../src/shared.js',
  '.\\src\\nested\\..\\shared.js',
  'src\\\\shared.js',
  './src//nested/../shared.js',
];
const task = (id, owns, reads = []) => ({ id, owns, reads, depends_on: [] });
function taskText(id, metadata) {
  const fields = {
    reads: [],
    depends_on: [],
    ...metadata,
    requirements: ['REQ-001'],
    behavior_ids: ['REQ-001-B01'],
    complexity: 'low',
  };
  const header = Object.entries(fields)
    .map(([key, value]) => `${key}: ${JSON.stringify(value)}`)
    .join('\n');
  return `---\n${header}\n---\n# Task ${id.slice(1)}\n## Complexity\nLow.\n## Dependencies\nDeclared above.\n## Files\nsrc/\n## Acceptance Mapping\nREQ-001 / REQ-001-B01\n## Test\n- [ ] Verify public behavior.\n`;
}

function fixture(
  declarations = {
    T1: { owns: ['src/shared.js'] },
    T2: { owns: ['./src/shared.js'] },
  }
) {
  const root = mkdtempSync(join(tmpdir(), 'loom-task-paths-'));
  roots.push(root);
  const specDir = join(root, 'specs/change');
  function write(file, bytes) {
    const path = join(specDir, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, bytes);
  }
  write('spec.md', '# Spec\nREQ-001: Compare lexical paths consistently.\n');
  const ids = Object.keys(declarations);
  write(
    'plan.md',
    `# Plan\n## Task Overview\n${ids.map((id) => `- tasks/${id}.md`).join('\n')}\n## Dependencies\nDeclared above.\n`
  );
  write(
    'requirements.json',
    JSON.stringify({
      schema_version: 1,
      requirements: [
        {
          id: 'REQ-001',
          status: 'candidate_implemented',
          acceptance: ['Compare lexical paths.'],
          behaviors: [
            {
              id: 'REQ-001-B01',
              category: 'happy-path',
              status: 'candidate_implemented',
              description: 'Compare declared paths.',
              acceptance: ['Keep shared semantics.'],
            },
          ],
        },
      ],
    })
  );
  write(
    'traceability.json',
    JSON.stringify({
      requirements: {
        'REQ-001': {
          tasks: ids,
          tests: [],
          evidence: [],
          behaviors: {
            'REQ-001-B01': { tasks: ids, tests: [], evidence: [] },
          },
        },
      },
    })
  );
  for (const [id, metadata] of Object.entries(declarations)) {
    write(`tasks/${id}.md`, taskText(id, metadata));
  }
  const store = new PipelineStateStore(specDir, { projectRoot: root });
  const sessions = new SessionStore();
  function run(args, asynchronous = false) {
    const options = { cwd: root, encoding: 'utf8', timeout: 30000, windowsHide: true };
    if (!asynchronous) return spawnSync(process.execPath, args, options);
    return new Promise((resolveRun, reject) => {
      const child = spawn(process.execPath, args, options);
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (data) => {
        stdout += data;
      });
      child.stderr.on('data', (data) => {
        stderr += data;
      });
      child.on('error', reject);
      child.on('close', (status) => resolveRun({ status, stdout, stderr }));
    });
  }
  return {
    root,
    specDir,
    store,
    write,
    schedule(validate = false) {
      return run([cli, 'tasks', '--spec-dir', 'specs/change', ...(validate ? ['--validate'] : [])]);
    },
    planCLI() {
      return run([planCli, '--spec-dir', 'specs/change']);
    },
    start(taskId, asynchronous = false) {
      return run(
        [
          cli,
          'run',
          '--auto',
          '--spec-dir',
          'specs/change',
          '--task',
          taskId,
          '--task-status',
          'executing',
        ],
        asynchronous
      );
    },
    mcp(taskId) {
      return executeToolCall(
        'loom_update_task_state',
        {
          project_root: root,
          spec_dir: 'specs/change',
          task_id: taskId,
          status: 'executing',
        },
        sessions,
        'path-test'
      );
    },
  };
}

function snapshot(root) {
  const files = {};
  function visit(directory, prefix = '') {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      const key = prefix + entry.name;
      if (entry.isDirectory()) {
        files[`${key}/`] = null;
        visit(path, `${key}/`);
      } else files[key] = readFileSync(path);
    }
  }
  visit(root);
  return files;
}

describe('shared lexical path comparison', () => {
  it.each(aliases)('recognizes relative alias %s symmetrically', (alias) => {
    expect(pathOverlaps('src/shared.js', alias)).toBe(true);
    expect(pathOverlaps(alias, 'src/shared.js')).toBe(true);
  });

  it.each([
    ['src/shared/**', './src/shared/child.js'],
    ['./src/shared/**', 'src/shared/child.js'],
    ['src//shared/**', 'src/shared/child.js'],
    ['src/hidden/../shared/', 'src/shared/deep/file.js'],
    ['src\\hidden\\..\\shared\\**', 'src/shared/file.js'],
    ['src/a/b/../..', './src/file.js'],
  ])('recognizes ancestor %s and descendant %s', (left, right) => {
    expect(pathOverlaps(left, right)).toBe(true);
    expect(pathOverlaps(right, left)).toBe(true);
  });

  it.each(['.', './', 'src/..', 'src/nested/../..'])(
    'treats %s as the project-relative root without inventing an empty path',
    (root) => {
      for (const path of ['src/file.js', '.hidden/file', 'a b.js']) {
        expect(pathOverlaps(root, path)).toBe(true);
        expect(pathOverlaps(path, root)).toBe(true);
      }
      expect(pathOverlaps(root, '.')).toBe(true);
      expect(pathOverlaps(root, '')).toBe(false);
    }
  );

  it.each([
    '../file',
    '..',
    'src/../../file',
    '/src/file',
    'C:/src/file',
    'C:file',
    '\\\\server\\share\\file',
  ])('does not infer that project-relative root is equivalent to %s', (outside) => {
    expect(pathOverlaps('.', outside)).toBe(false);
    expect(pathOverlaps(outside, '.')).toBe(false);
  });

  it.each([
    ['src/x/../left.js', 'src/right.js'],
    ['src/x/../shared', 'src/shared-other/file.js'],
    ['src/auth/./', 'src/authentication/file.js'],
    ['src/x/../../../external.js', 'external.js'],
    ['../src/file.js', 'src/file.js'],
    ['./ src/file.js', 'src/file.js'],
    ['Src/File.js', 'src/file.js'],
    ['src/a,b.js', 'src/a'],
  ])('does not invent overlap between %s and %s', (left, right) => {
    expect(pathOverlaps(left, right)).toBe(false);
    expect(pathOverlaps(right, left)).toBe(false);
  });

  it('normalizes outward relative paths without clamping them into the project', () => {
    expect(pathOverlaps('../src//nested/../file.js', '../src/file.js')).toBe(true);
    expect(pathOverlaps('../src//nested/../file.js', 'src/file.js')).toBe(false);
  });

  it.each([
    ['C:\\src\\file.js', 'C:/src/file.js', true],
    ['C:/src/./file.js', 'C:/src/file.js', false],
    ['C:/src/file.js', 'c:/src/file.js', false],
    ['C:src/file.js', 'src/file.js', false],
    ['./C:file.js', 'C:file.js', false],
    ['nested/../C:/file.js', 'C:/file.js', false],
    ['./C:dir/file.js', 'C:dir/file.js', false],
    ['/src//file.js', '/src/file.js', false],
    ['/src/**', '/src/file.js', true],
    ['\\\\server\\share\\file.js', '//server/share/file.js', true],
    ['//server/share/src//file.js', '/server/share/src/file.js', false],
    ['src/*.js', 'src/file.js', false],
    ['src/**/file.js', 'src/nested/file.js', false],
    ['src/*/../file.js', 'src/file.js', false],
    ['src/?/../file.js', 'src/file.js', false],
    ['src/**/', 'src/file.js', false],
  ])('preserves opaque or supported legacy comparison %s versus %s', (left, right, overlap) => {
    expect(pathOverlaps(left, right)).toBe(overlap);
    expect(pathOverlaps(right, left)).toBe(overlap);
  });

  it('keeps raw metadata and conflict diagnostics unchanged', () => {
    const raw = './src//nested/../shared.js';
    const content = taskText('T1', { owns: [raw] });
    const metadata = parseTaskFrontmatter(content);
    expect(metadata.owns).toEqual([raw]);
    const tasks = [task('T1', Object.freeze(['src/shared.js'])), task('T2', Object.freeze([raw]))];
    for (const entry of tasks) {
      Object.freeze(entry.reads);
      Object.freeze(entry.depends_on);
      Object.freeze(entry);
    }
    Object.freeze(tasks);
    const before = structuredClone(tasks);
    const conflicts = detectConflicts(tasks);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0].overlaps.join(' ')).toContain(raw);
    expect(tasks).toEqual(before);
    expect(buildBatches(tasks).batches).toMatchObject([{ type: 'serial', tasks: ['T1', 'T2'] }]);
  });

  it.each([false, true])('detects normalized write/read overlap with reversed=%s', (reverse) => {
    const tasks = [
      task('T1', ['./src/shared/**']),
      task('T2', ['meta/target.txt'], ['src/nested/../shared/file.js']),
    ];
    expect(detectConflicts(reverse ? tasks.reverse() : tasks)).toHaveLength(1);
  });

  it('keeps read sharing parallel while normalizing its paths', () => {
    const tasks = [
      task('T1', ['meta/left.txt'], ['src/shared.js']),
      task('T2', ['meta/right.txt'], ['./src/nested/../shared.js']),
    ];
    expect(detectConflicts(tasks)).toEqual([]);
    expect(buildBatches(tasks).batches).toEqual([{ type: 'parallel', tasks: ['T1', 'T2'] }]);
  });

  it.each(['./src/shared.js', 'src//shared.js', 'src/nested/../shared.js', '.\\src\\shared.js'])(
    'grounds %s in an actual same-file fixture without links',
    (alias) => {
      const f = fixture();
      mkdirSync(join(f.root, 'src/nested'), { recursive: true });
      writeFileSync(join(f.root, 'src/shared.js'), 'export const shared = true;\n');
      expect(realpathSync(`${f.root}/${alias.replaceAll('\\', '/')}`)).toBe(
        realpathSync(join(f.root, 'src/shared.js'))
      );
      expect(pathOverlaps(alias, 'src/shared.js')).toBe(true);
    }
  );
});

describe('planning and scheduling public path contracts', () => {
  it.each(aliases)('rejects cross-task write aliases %s without rewriting inputs', (alias) => {
    const f = fixture({ T1: { owns: ['src/shared.js'] }, T2: { owns: [alias] } });
    const before = snapshot(f.root);
    const plan = validatePlan(f);
    expect(plan.ok).toBe(false);
    expect(plan.errors.join('\n')).toContain('overlap across tasks: T1, T2');
    const schedule = f.schedule();
    expect(schedule.status, schedule.stderr).toBe(0);
    expect(schedule.stdout).toContain('Serial (file conflict)');
    expect(schedule.stdout).toContain(alias);
    expect(snapshot(f.root)).toEqual(before);
  });

  it.each(['./src/shared.js', 'src/nested/../shared.js', 'src//shared.js'])(
    'both actual validation CLIs reject alias %s read-only',
    (alias) => {
      const f = fixture({ T1: { owns: ['src/shared.js'] }, T2: { owns: [alias] } });
      const before = snapshot(f.root);
      for (const result of [f.planCLI(), f.schedule(true)]) {
        expect(result.status).toBe(1);
        expect(result.stderr).toMatch(/overlap|conflict/);
        expect(result.stdout).not.toContain('Dependency graph valid');
        expect(snapshot(f.root)).toEqual(before);
      }
      expect(existsSync(join(f.root, '.loom'))).toBe(false);
    }
  );

  it('rejects a root ownership overlap in planning and marks scheduling serial', () => {
    const f = fixture({ T1: { owns: ['src/..'] }, T2: { owns: ['other/file.js'] } });
    expect(validatePlan(f).errors.join('\n')).toContain('overlap across tasks: T1, T2');
    expect(f.schedule().stdout).toContain('Serial (file conflict)');
  });

  it('keeps sibling ownership separate after dot segments are folded', () => {
    const f = fixture({
      T1: { owns: ['./src/nested/../left/**'] },
      T2: { owns: ['src/right/file.js'] },
    });
    const before = snapshot(f.root);
    expect(validatePlan(f).errors).toEqual([]);
    expect(f.planCLI().status).toBe(0);
    expect(f.schedule(true).status).toBe(0);
    expect(snapshot(f.root)).toEqual(before);
  });

  it('keeps ordered write/read cooperation valid for planning', () => {
    const f = fixture({
      T1: { owns: ['src/shared.js'] },
      T2: {
        owns: ['meta/target.txt'],
        reads: ['./src/nested/../shared.js'],
        depends_on: ['T1'],
      },
    });
    expect(validatePlan(f).errors).toEqual([]);
    expect(f.schedule().status).toBe(0);
    expect(f.schedule(true).status).toBe(1);
    f.store.updateTask('T1', { status: 'done' });
    expect(f.store.updateTask('T2', { status: 'executing' }).status).toBe('executing');
  });
});

describe('normalized task start admission', () => {
  it.each(aliases)('refuses active write alias %s with original paths and zero writes', (alias) => {
    const f = fixture({ T1: { owns: ['src/shared.js'] }, T2: { owns: [alias] } });
    f.store.updateTask('T1', { status: 'executing' });
    const before = snapshot(f.specDir);
    expect(() => f.store.updateTask('T2', { status: 'executing' })).toThrow('T1 (executing)');
    expect(() => f.store.updateTask('T2', { status: 'executing' })).toThrow(alias);
    expect(snapshot(f.specDir)).toEqual(before);
    expect(f.store.readTask('T2')).toBeNull();
  });

  it.each(['.', 'src/..'])('blocks new starts while %s owns the relative root', (root) => {
    const f = fixture({ T1: { owns: [root] }, T2: { owns: ['other/file.js'] } });
    f.store.updateTask('T1', { status: 'executing' });
    const before = snapshot(f.specDir);
    expect(() => f.store.updateTask('T2', { status: 'executing' })).toThrow('T1 (executing)');
    expect(snapshot(f.specDir)).toEqual(before);
  });

  it('keeps an existing blocked target and progress unchanged on alias refusal', () => {
    const f = fixture();
    f.store.updateTask('T2', { status: 'blocked', retry_count: 3, blocker: 'Keep this' });
    f.store.updateTask('T1', { status: 'executing' });
    const before = snapshot(f.specDir);
    expect(() => f.store.updateTask('T2', { status: 'executing' })).toThrow('file conflicts');
    expect(snapshot(f.specDir)).toEqual(before);
  });

  describe.each(['cli', 'mcp'])('%s', (entry) => {
    it.each(['executing', 'reviewing'])(
      'refuses normalized aliases beside a %s peer',
      async (status) => {
        const alias = './src//nested/../shared.js';
        const f = fixture({ T1: { owns: ['src/shared.js'] }, T2: { owns: [alias] } });
        f.store.updateTask('T1', { status });
        const before = snapshot(f.specDir);
        if (entry === 'cli') {
          const result = f.start('T2');
          expect(result.status).toBe(1);
          expect(result.stderr).toContain(`T1 (${status})`);
          expect(result.stderr).toContain(alias);
        } else await expect(f.mcp('T2')).rejects.toThrow(`T1 (${status})`);
        expect(snapshot(f.specDir)).toEqual(before);
      }
    );

    it('allows sequential reuse and repeated starts without resetting metadata', async () => {
      const f = fixture();
      f.store.updateTask('T1', { status: 'executing' });
      f.store.updateTask('T1', { status: 'done' });
      const original = f.store.updateTask('T2', {
        status: 'pending',
        retry_count: 2,
        agent_session_id: 'keep-session',
      });
      for (let attempt = 0; attempt < 2; attempt++) {
        if (entry === 'cli') expect(f.start('T2').status).toBe(0);
        else expect((await f.mcp('T2')).ok).toBe(true);
        expect(f.store.readTask('T2')).toMatchObject({
          ...original,
          status: 'executing',
          updated_at: expect.any(String),
        });
      }
      expect(existsSync(join(f.root, '.loom'))).toBe(false);
    });
  });

  it('allows alias read sharing while both tasks execute', async () => {
    const f = fixture({
      T1: { owns: ['meta/left.txt'], reads: ['src/shared.js'] },
      T2: { owns: ['meta/right.txt'], reads: ['./src/nested/../shared.js'] },
    });
    const results = await Promise.all([f.mcp('T1'), f.mcp('T2')]);
    expect(results.every((result) => result.ok)).toBe(true);
    expect(f.store.readAllTasks()).toHaveLength(2);
  });

  it('admits only one of concurrent MCP requests with equivalent paths', async () => {
    const f = fixture({
      T1: { owns: ['src/nested/../shared.js'] },
      T2: { owns: ['./src//shared.js'] },
    });
    const results = await Promise.allSettled([f.mcp('T1'), f.mcp('T2')]);
    expect(
      results.filter((result) => result.status === 'fulfilled' && result.value.ok)
    ).toHaveLength(1);
    const refused = results.filter((result) => result.status === 'rejected');
    expect(refused).toHaveLength(1);
    expect(refused[0].reason.message).toContain('file conflicts');
    expect(f.store.readAllTasks()).toHaveLength(1);
    expect(existsSync(join(f.specDir, '.loom-run.lock'))).toBe(false);
  });

  it('rechecks alias occupancy after waiting for the real spec lock', async () => {
    const f = fixture();
    f.store.updateTask('T1', { status: 'done' });
    const lock = new SpecLock(f.specDir);
    expect(lock.acquire().acquired).toBe(true);
    const pending = f.mcp('T2').catch((error) => ({ error: error.message }));
    let beforeRelease;
    try {
      const before = snapshot(f.specDir);
      await Promise.resolve();
      expect(snapshot(f.specDir)).toEqual(before);
      f.store.updateTask('T1', { status: 'executing' });
      beforeRelease = snapshot(f.specDir);
    } finally {
      lock.release();
      await pending;
    }
    expect((await pending).error).toContain('T1 (executing)');
    delete beforeRelease['.loom-run.lock'];
    expect(snapshot(f.specDir)).toEqual(beforeRelease);
  });

  it('admits at most one equivalent-path task across concurrent CLI and MCP starts', async () => {
    const f = fixture({
      T1: { owns: ['src/nested/../shared.js'] },
      T2: { owns: ['./src//shared.js'] },
    });
    const [command, tool] = await Promise.allSettled([f.start('T1', true), f.mcp('T2')]);
    expect(command.status).toBe('fulfilled');
    const cliAccepted = command.value.status === 0;
    const mcpAccepted = tool.status === 'fulfilled' && tool.value.ok === true;
    expect(Number(cliAccepted) + Number(mcpAccepted)).toBe(1);
    if (!cliAccepted) {
      expect(command.value.stderr).toMatch(/file conflicts|lock|锁/);
      expect(f.start('T1').stderr).toContain('file conflicts');
    }
    if (!mcpAccepted) expect(tool.reason.message).toContain('file conflicts');
    expect(f.store.readAllTasks()).toHaveLength(1);
  });
});
