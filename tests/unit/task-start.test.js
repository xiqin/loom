import { afterEach, describe, expect, it } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { PipelineStateStore } from '../../src/core/state-store.js';
import { SpecLock } from '../../src/core/lock.js';
import { executeToolCall } from '../../src/mcp/tools.js';
import { SessionStore } from '../../src/mcp/session-store.js';

const cli = resolve('bin/loom.js');
const roots = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture(declarations = { T1: [], T2: ['T1'] }) {
  const root = mkdtempSync(join(tmpdir(), 'loom-task-start-'));
  roots.push(root);
  const specDir = join(root, 'specs/change');
  mkdirSync(specDir, { recursive: true });
  function write(file, content) {
    const path = join(specDir, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  }
  for (const [id, dependencies] of Object.entries(declarations)) {
    write(`tasks/${id}.md`, `---\ndepends_on: ${JSON.stringify(dependencies)}\n---\n`);
  }
  const store = new PipelineStateStore(specDir, { projectRoot: root });
  const sessions = new SessionStore();
  return {
    root,
    specDir,
    store,
    write,
    mcp(taskId, status = 'executing') {
      return executeToolCall(
        'loom_update_task_state',
        { project_root: root, spec_dir: 'specs/change', task_id: taskId, status },
        sessions,
        'task-start-test'
      );
    },
    cli(taskId, status = 'executing', asynchronous = false) {
      const args = [
        cli,
        'run',
        '--auto',
        '--spec-dir',
        'specs/change',
        '--task',
        taskId,
        '--task-status',
        status,
      ];
      const options = { cwd: root, encoding: 'utf8', windowsHide: true };
      if (!asynchronous) return spawnSync(process.execPath, args, { ...options, timeout: 30000 });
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
    },
  };
}

function snapshot(specDir) {
  const files = {};
  function visit(directory, prefix = '') {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      const key = prefix + entry.name;
      if (entry.isSymbolicLink()) files[key] = { link: readlinkSync(path) };
      else if (entry.isDirectory()) {
        files[`${key}/`] = null;
        visit(path, `${key}/`);
      } else files[key] = readFileSync(path);
    }
  }
  visit(specDir);
  return files;
}

function expectRefusal(f, target, error) {
  const before = snapshot(f.specDir);
  expect(() => f.store.updateTask(target, { status: 'executing' })).toThrow(error);
  expect(snapshot(f.specDir)).toEqual(before);
}

describe('declared task start through the public state store', () => {
  it.each(['missing', 'pending', 'executing', 'reviewing', 'failed', 'blocked'])(
    'refuses an unfinished %s prerequisite without changing existing state or progress',
    (status) => {
      const f = fixture();
      if (status !== 'missing') f.store.updateTask('T1', { status });
      f.store.updateTask('T2', { status: 'blocked', blocker: 'Keep this diagnostic' });
      expectRefusal(f, 'T2', new RegExp(`T1 \\(${status}\\)`));
    }
  );

  it('does not even create task-states for a rejected fresh start', () => {
    const f = fixture();
    expectRefusal(f, 'T2', /T1 \(missing\)/);
    expect(existsSync(join(f.specDir, 'task-states'))).toBe(false);
    expect(existsSync(join(f.specDir, 'progress.md'))).toBe(false);
  });

  it('starts a dependency-free declared task', () => {
    const f = fixture();
    expect(f.store.updateTask('T1', { status: 'executing' }).status).toBe('executing');
  });

  it('starts when every direct and transitive prerequisite is done', () => {
    const f = fixture({ T1: [], T2: ['T1'], T3: ['T1'], T4: ['T2', 'T3'] });
    for (const id of ['T1', 'T2', 'T3']) f.store.updateTask(id, { status: 'done' });
    expect(f.store.updateTask('T4', { status: 'executing' }).status).toBe('executing');
    expect(readFileSync(join(f.specDir, 'progress.md'), 'utf8')).toContain('`T4`');
  });

  it('checks unfinished transitive prerequisites even when direct prerequisites are done', () => {
    const f = fixture({ T1: [], T2: ['T1'], T3: ['T2'] });
    f.store.updateTask('T2', { status: 'done' });
    expectRefusal(f, 'T3', /T1 \(missing\)/);
  });

  it('names all unfinished ancestors, deduplicating shared prerequisites', () => {
    const f = fixture({ T1: [], T2: ['T1'], T3: ['T1'], T4: ['T2', 'T3'] });
    f.store.updateTask('T2', { status: 'pending' });
    f.store.updateTask('T3', { status: 'blocked' });
    const before = snapshot(f.specDir);
    let failure;
    try {
      f.store.updateTask('T4', { status: 'executing' });
    } catch (error) {
      failure = error;
    }
    expect(failure?.message).toContain('T1 (missing)');
    expect(failure?.message).toContain('T2 (pending)');
    expect(failure?.message).toContain('T3 (blocked)');
    expect(failure.message.match(/T1 \(missing\)/g)).toHaveLength(1);
    expect(snapshot(f.specDir)).toEqual(before);
  });

  it.each([
    ['missing dependency', { T1: [], T2: ['T99'] }, /Missing dependency T99/],
    ['invalid reference', { T1: [], T2: ['no-task'] }, /Invalid dependency/],
    ['self dependency', { T1: [], T2: ['T2'] }, /Self dependency/],
    ['cycle elsewhere', { T1: [], T2: ['T3'], T3: ['T2'] }, /T2 -> T3 -> T2/],
    ['duplicate alias', { T1: [], T01: [] }, /Duplicate task ID T1/],
  ])('rejects the whole invalid graph: %s', (_label, declarations, error) => {
    const f = fixture(declarations);
    expectRefusal(f, 'T1', error);
  });

  it.each([
    ['invalid YAML', '---\ndepends_on: [T1\n---\n', /YAML/],
    ['duplicate key', '---\ndepends_on: []\ndepends_on: []\n---\n', /YAML/],
    ['invalid list', '---\ndepends_on: T1\n---\n', /array/],
    ['unclosed header', '---\ndepends_on: []\n', /Unclosed/],
    ['empty file', '  \n', /empty/],
  ])('rejects a declaration with %s and reports its filename', (_label, content, error) => {
    const f = fixture();
    f.write('tasks/T2.md', content);
    expectRefusal(f, 'T1', error);
    expectRefusal(f, 'T1', /tasks\/T2.md/);
  });

  it('rejects undeclared targets', () => {
    expectRefusal(fixture(), 'T99', /Undeclared task: T99/);
  });

  it.each(['t1', 'T01', 't001', 'legacy-task'])(
    'rejects noncanonical declared-start state ID %s without migration',
    (id) => {
      expectRefusal(fixture(), id, /canonical state ID|Invalid task ID/);
    }
  );

  it('normalizes declaration filenames and dependency references, not state IDs', () => {
    const f = fixture({ t001: [], T02: [' t01.MD '] });
    f.store.updateTask('T1', { status: 'done' });
    expect(f.store.updateTask('T2', { status: 'executing' }).task_id).toBe('T2');
    expect(existsSync(join(f.specDir, 'task-states/T02.state.json'))).toBe(false);
  });

  it('does not trust a done state stored only under an alias filename', () => {
    const f = fixture();
    f.write('task-states/t01.state.json', JSON.stringify({ task_id: 'T1', status: 'done' }));
    expectRefusal(f, 'T2', /T1 \(missing\)/);
  });

  it.each([
    ['bad JSON', '{', /Corrupt prerequisite T1/],
    ['array', '[]', /Invalid prerequisite state T1/],
    ['null', 'null', /Invalid prerequisite state T1/],
    ['string', '"done"', /Invalid prerequisite state T1/],
    ['wrong identity', '{"task_id":"T99","status":"done"}', /Invalid prerequisite state T1/],
    ['alias identity', '{"task_id":"t01","status":"done"}', /Invalid prerequisite state T1/],
    ['missing status', '{"task_id":"T1"}', /Invalid prerequisite state T1/],
    ['non-string status', '{"task_id":"T1","status":true}', /Invalid prerequisite state T1/],
    ['blank status', '{"task_id":"T1","status":"  "}', /Invalid prerequisite state T1/],
    ['empty file', '', /Unreadable prerequisite T1.*empty/],
    ['unknown status', '{"task_id":"T1","status":"complete"}', /T1 \(complete\)/],
  ])('never skips invalid prerequisite evidence: %s', (_label, raw, error) => {
    const f = fixture();
    f.write('task-states/T1.state.json', raw);
    expectRefusal(f, 'T2', error);
  });

  it('refuses a state path that is a directory', () => {
    const f = fixture();
    mkdirSync(join(f.specDir, 'task-states/T1.state.json'), { recursive: true });
    expectRefusal(f, 'T2', /Unreadable prerequisite T1.*not a file/);
  });

  it('refuses a task filename that is a directory', () => {
    const f = fixture({});
    mkdirSync(join(f.specDir, 'tasks/T1.md'), { recursive: true });
    expectRefusal(f, 'T1', /Invalid task declaration.*not a file/);
  });

  it('rejects a tasks path that is a file without changing it', () => {
    const f = fixture({});
    f.write('tasks', 'preserved');
    expectRefusal(f, 'T1', /ENOTDIR/);
  });

  it('rejects a tasks directory junction escaping the spec root', () => {
    const f = fixture({});
    const outside = join(f.root, 'outside');
    mkdirSync(outside);
    writeFileSync(join(outside, 'T1.md'), '# Legacy task\n');
    symlinkSync(outside, join(f.specDir, 'tasks'), 'junction');
    expectRefusal(f, 'T1', /escapes spec directory/);
  });

  it('rejects prerequisite state directory junctions escaping the spec root', () => {
    const f = fixture();
    const outside = join(f.root, 'outside');
    mkdirSync(outside);
    writeFileSync(join(outside, 'T1.state.json'), '{"task_id":"T1","status":"done"}');
    symlinkSync(outside, join(f.specDir, 'task-states'), 'junction');
    expectRefusal(f, 'T2', /Unreadable prerequisite T1.*escapes spec directory/);
  });

  it('preserves existing task metadata on repeated legal starts', () => {
    const f = fixture();
    f.store.updateTask('T1', { status: 'done' });
    const original = f.store.updateTask('T2', {
      status: 'failed',
      retry_count: 3,
      agent_session_id: 'existing-session',
      last_reviewer_result: { verdict: 'retry' },
      blocker: 'existing diagnostic',
    });
    for (let attempt = 0; attempt < 3; attempt++) {
      const current = f.store.updateTask('T2', { status: 'executing' });
      expect(current).toMatchObject({
        ...original,
        status: 'executing',
        updated_at: expect.any(String),
      });
    }
  });
});

describe('legacy and non-start compatibility', () => {
  it.each(['absent', 'empty', 'readme-only', 'archive-only'])(
    'allows legacy IDs when task declarations are %s',
    (kind) => {
      const f = fixture({});
      if (kind !== 'absent') mkdirSync(join(f.specDir, 'tasks'));
      if (kind === 'readme-only') f.write('tasks/README.md', '# Tasks\n');
      if (kind === 'archive-only') mkdirSync(join(f.specDir, 'tasks/archive'));
      expect(f.store.updateTask('legacy-task', { status: 'executing' }).status).toBe('executing');
      expect(existsSync(join(f.root, '.loom'))).toBe(false);
    }
  );

  it('allows a nonempty no-header task and unrelated subdirectories', () => {
    const f = fixture({});
    f.write('tasks/T1.md', '# Legacy task\n');
    mkdirSync(join(f.specDir, 'tasks/archive'));
    expect(f.store.updateTask('T1', { status: 'executing' }).status).toBe('executing');
  });

  it('retains non-start updates even when declarations are invalid', () => {
    const f = fixture({ T1: ['T99'] });
    for (const status of ['pending', 'reviewing', 'done', 'failed', 'blocked']) {
      expect(f.store.updateTask('legacy-task', { status }).status).toBe(status);
    }
    expect(f.store.updateTask('legacy-task', { blocker: 'detail only' }).blocker).toBe(
      'detail only'
    );
  });
});

describe('real CLI and MCP task-start boundaries', () => {
  it.each(['cli', 'mcp'])(
    '%s rejects unfinished starts repeatedly without state or progress writes',
    async (entry) => {
      const f = fixture();
      const before = snapshot(f.specDir);
      for (let attempt = 0; attempt < 2; attempt++) {
        if (entry === 'cli') {
          const result = f.cli('T2');
          expect(result.status).toBe(1);
          expect(result.stderr).toContain('T1 (missing)');
        } else await expect(f.mcp('T2')).rejects.toThrow('T1 (missing)');
        expect(snapshot(f.specDir)).toEqual(before);
      }
    }
  );

  it.each(['cli', 'mcp'])(
    '%s accepts ready starts with no workflow configuration',
    async (entry) => {
      const f = fixture();
      f.store.updateTask('T1', { status: 'done' });
      if (entry === 'cli') expect(f.cli('T2').status).toBe(0);
      else expect((await f.mcp('T2')).ok).toBe(true);
      expect(f.store.readTask('T2').status).toBe('executing');
      expect(existsSync(join(f.root, '.loom'))).toBe(false);
    }
  );

  it.each(['cli', 'mcp'])(
    '%s rejects a bad graph without modifying existing progress',
    async (entry) => {
      const f = fixture({ T1: ['T99'] });
      f.store.updateTask('T1', { status: 'pending' });
      const before = snapshot(f.specDir);
      if (entry === 'cli') {
        const result = f.cli('T1');
        expect(result.status).toBe(1);
        expect(result.stderr).toContain('Missing dependency T99');
      } else await expect(f.mcp('T1')).rejects.toThrow('Missing dependency T99');
      expect(snapshot(f.specDir)).toEqual(before);
    }
  );

  it.each(['cli', 'mcp'])('%s preserves metadata on repeated ready starts', async (entry) => {
    const f = fixture();
    f.store.updateTask('T1', { status: 'done' });
    const original = f.store.updateTask('T2', {
      status: 'failed',
      retry_count: 4,
      agent_session_id: 'keep-session',
    });
    for (let attempt = 0; attempt < 2; attempt++) {
      if (entry === 'cli') expect(f.cli('T2').status).toBe(0);
      else expect((await f.mcp('T2')).ok).toBe(true);
      expect(f.store.readTask('T2')).toMatchObject({
        ...original,
        status: 'executing',
        updated_at: expect.any(String),
      });
    }
  });

  it.each(['executing', 'done', 'pending', 'failed'])(
    'MCP waits for the real spec lock before updating %s',
    async (status) => {
      const f = fixture();
      f.store.updateTask('T1', { status: 'done' });
      f.store.updateTask('T2', { status: 'pending', retry_count: 2 });
      const lock = new SpecLock(f.specDir);
      expect(lock.acquire().acquired).toBe(true);
      const before = snapshot(f.specDir);
      const pending = f.mcp('T2', status);
      try {
        await Promise.resolve();
        expect(snapshot(f.specDir)).toEqual(before);
      } finally {
        lock.release();
        await pending;
      }
      expect((await pending).ok).toBe(true);
      expect(f.store.readTask('T2')).toMatchObject({
        status,
        retry_count: status === 'failed' ? 3 : 2,
      });
    }
  );

  it('checks prerequisites after acquiring the lock, not before waiting', async () => {
    const f = fixture();
    f.store.updateTask('T1', { status: 'done' });
    const lock = new SpecLock(f.specDir);
    expect(lock.acquire().acquired).toBe(true);
    const pending = f.mcp('T2').catch((error) => ({ error: error.message }));
    let before;
    try {
      await Promise.resolve();
      f.store.updateTask('T1', { status: 'pending' });
      before = snapshot(f.specDir);
    } finally {
      lock.release();
    }
    expect((await pending).error).toContain('T1 (pending)');
    delete before['.loom-run.lock'];
    expect(snapshot(f.specDir)).toEqual(before);
  });

  it('CLI refuses a held spec lock without changing any state', () => {
    const f = fixture();
    f.store.updateTask('T1', { status: 'done' });
    const lock = new SpecLock(f.specDir);
    expect(lock.acquire().acquired).toBe(true);
    try {
      const before = snapshot(f.specDir);
      const result = f.cli('T2');
      expect(result.status).toBe(1);
      expect(result.stderr).toMatch(/lock|锁/i);
      expect(snapshot(f.specDir)).toEqual(before);
    } finally {
      lock.release();
    }
  });

  it('serializes concurrent MCP failure counters without lost updates', async () => {
    const f = fixture();
    f.store.updateTask('T2', { status: 'pending', retry_count: 0 });
    const results = await Promise.all([f.mcp('T2', 'failed'), f.mcp('T2', 'failed')]);
    expect(results.every((result) => result.ok)).toBe(true);
    expect(f.store.readTask('T2')).toMatchObject({ status: 'failed', retry_count: 2 });
  });

  it('keeps all task and progress entries across concurrent CLI and MCP starts', async () => {
    const f = fixture({ T1: [], T2: ['T1'], T3: ['T1'], T4: ['T1'] });
    f.store.updateTask('T1', { status: 'done' });
    const [cliResult, ...mcpResults] = await Promise.all([
      f.cli('T2', 'executing', true),
      f.mcp('T3'),
      f.mcp('T4'),
    ]);
    expect(mcpResults.every((result) => result.ok)).toBe(true);
    if (cliResult.status !== 0) {
      expect(cliResult.stderr).toMatch(/lock|锁/i);
      expect(f.cli('T2').status).toBe(0);
    }
    for (const id of ['T2', 'T3', 'T4']) {
      expect(f.store.readTask(id).status).toBe('executing');
      expect(readFileSync(join(f.specDir, 'progress.md'), 'utf8')).toContain(`\`${id}\``);
    }
    expect(existsSync(join(f.specDir, '.loom-run.lock'))).toBe(false);
  });
});
