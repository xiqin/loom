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
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
});

function fixture(
  declarations = {
    T1: { owns: ['src/shared.js'] },
    T2: { owns: ['src/shared.js'] },
  }
) {
  const root = mkdtempSync(join(tmpdir(), 'loom-task-concurrency-'));
  roots.push(root);
  const specDir = join(root, 'specs/change');
  mkdirSync(specDir, { recursive: true });
  function write(file, contents) {
    const path = join(specDir, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, contents);
  }
  for (const [id, metadata] of Object.entries(declarations)) {
    const header = Object.entries(metadata)
      .map(([key, value]) => `${key}: ${JSON.stringify(value)}`)
      .join('\n');
    write(`tasks/${id}.md`, `---\n${header}\n---\n`);
  }
  const store = new PipelineStateStore(specDir, { projectRoot: root });
  const sessions = new SessionStore();
  return {
    root,
    specDir,
    store,
    write,
    mcp(taskId) {
      return executeToolCall(
        'loom_update_task_state',
        { project_root: root, spec_dir: 'specs/change', task_id: taskId, status: 'executing' },
        sessions,
        'concurrency-test'
      );
    },
    cli(taskId, asynchronous = false) {
      const args = [
        cli,
        'run',
        '--auto',
        '--spec-dir',
        'specs/change',
        '--task',
        taskId,
        '--task-status',
        'executing',
      ];
      const options = { cwd: root, encoding: 'utf8', windowsHide: true, timeout: 30000 };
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

function expectRefusal(f, expected, target = 'T2') {
  const before = snapshot(f.specDir);
  let failure;
  try {
    f.store.updateTask(target, { status: 'executing' });
  } catch (error) {
    failure = error;
  }
  expect(failure).toBeInstanceOf(Error);
  expect(failure.message).toMatch(expected);
  expect(snapshot(f.specDir)).toEqual(before);
  return failure.message;
}

const conflictingPaths = [
  ['write/write', { owns: ['src/shared.js'] }, { owns: ['src/shared.js'] }, 'src/shared.js'],
  ['target writer', { reads: ['src/shared.js'] }, { owns: ['src/shared.js'] }, 'src/shared.js'],
  ['target reader', { owns: ['src/shared.js'] }, { reads: ['src/shared.js'] }, 'src/shared.js'],
  ['owned tree', { owns: ['src/auth/**'] }, { owns: ['src/auth/user.js'] }, 'src/auth'],
  ['read tree', { reads: ['src/auth/'] }, { owns: ['src/auth/user.js'] }, 'src/auth'],
  ['Windows separators', { owns: ['src\\auth\\'] }, { reads: ['src/auth/user.js'] }, 'src/auth'],
  ['quoted comma', { owns: ['src/data,a.js'] }, { reads: ['src/data,a.js'] }, 'src/data,a.js'],
];

describe('file conflict admission through the public state store', () => {
  describe.each(['executing', 'reviewing'])('peer state %s', (status) => {
    it.each(conflictingPaths)(
      'refuses %s without changing state or progress',
      (_name, peer, target, path) => {
        const f = fixture({ T1: peer, T2: target });
        f.store.updateTask('T1', { status });
        const message = expectRefusal(f, `T1 (${status})`);
        expect(message).toContain(path);
        expect(existsSync(join(f.specDir, 'task-states/T2.state.json'))).toBe(false);
      }
    );
  });

  it.each([
    ['read sharing', { reads: ['src/shared.js'] }, { reads: ['src/shared.js'] }],
    ['disjoint writes', { owns: ['src/a.js'] }, { owns: ['src/b.js'] }],
    ['sibling prefixes', { owns: ['src/auth'] }, { owns: ['src/authentication/user.js'] }],
    ['unrelated reads', { reads: ['src/a.js'] }, { owns: ['src/b.js'] }],
  ])('allows %s alongside an executing peer', (_name, peer, target) => {
    const f = fixture({ T1: peer, T2: target });
    f.store.updateTask('T1', { status: 'executing' });
    expect(f.store.updateTask('T2', { status: 'executing' }).status).toBe('executing');
  });

  it.each(['missing', 'pending', 'done', 'failed', 'blocked'])(
    'does not reserve paths for an absent or inactive %s peer',
    (status) => {
      const f = fixture();
      if (status !== 'missing') f.store.updateTask('T1', { status });
      expect(f.store.updateTask('T2', { status: 'executing' }).status).toBe('executing');
      if (status === 'missing') {
        expect(existsSync(join(f.specDir, 'task-states/T1.state.json'))).toBe(false);
      }
    }
  );

  it('allows sequential write/read cooperation after the prerequisite is done', () => {
    const f = fixture({
      T1: { owns: ['src/shared.js'] },
      T2: { reads: ['src/shared.js'], depends_on: ['T1'] },
    });
    f.store.updateTask('T1', { status: 'executing' });
    expectRefusal(f, /unfinished prerequisites: T1 \(executing\)/);
    f.store.updateTask('T1', { status: 'done' });
    expect(f.store.updateTask('T2', { status: 'executing' }).status).toBe('executing');
  });

  it('names every conflicting active peer and does not include released peers', () => {
    const f = fixture({
      T1: { owns: ['src/a.js'] },
      T2: { owns: ['src/b.js'] },
      T3: { owns: ['src/c.js'] },
      T4: { owns: ['src/a.js', 'src/b.js', 'src/c.js'] },
    });
    f.store.updateTask('T1', { status: 'executing' });
    f.store.updateTask('T2', { status: 'reviewing' });
    f.store.updateTask('T3', { status: 'failed' });
    const message = expectRefusal(f, /file conflicts/, 'T4');
    expect(message).toContain('T1 (executing)');
    expect(message).toContain('T2 (reviewing)');
    expect(message).toContain('src/a.js');
    expect(message).toContain('src/b.js');
    expect(message).not.toContain('T3 (failed)');
  });

  it('does not reject a target because other peers conflict with each other', () => {
    const f = fixture({
      T1: { owns: ['src/shared.js'] },
      T2: { owns: ['src/shared.js'] },
      T3: { owns: ['src/independent.js'] },
    });
    for (const id of ['T1', 'T2']) f.store.updateTask(id, { status: 'reviewing' });
    expect(f.store.updateTask('T3', { status: 'executing' }).status).toBe('executing');
  });

  it('normalizes declared IDs and checks the canonical peer state', () => {
    const f = fixture({ t001: { owns: ['src/a.js'] }, T002: { owns: ['src/a.js'] } });
    f.store.updateTask('T1', { status: 'executing' });
    expectRefusal(f, 'T1 (executing)');
  });

  it('ignores self on repeated legal starts and keeps existing metadata', () => {
    const f = fixture();
    const original = f.store.updateTask('T1', {
      status: 'failed',
      retry_count: 3,
      agent_session_id: 'existing-session',
      last_reviewer_result: { verdict: 'retry' },
    });
    for (let attempt = 0; attempt < 3; attempt++) {
      expect(f.store.updateTask('T1', { status: 'executing' })).toMatchObject({
        ...original,
        status: 'executing',
        updated_at: expect.any(String),
      });
    }
  });

  it('rechecks peer conflicts even when the target is already executing', () => {
    const f = fixture();
    f.store.updateTask('T2', { status: 'executing', retry_count: 2 });
    f.store.updateTask('T1', { status: 'reviewing' });
    expectRefusal(f, 'T1 (reviewing)');
  });
});

describe('strict evidence and refusal without writes', () => {
  it.each([
    ['bad JSON', '{', /Corrupt conflicting task T1/],
    ['array', '[]', /Invalid conflicting task state T1/],
    ['null', 'null', /Invalid conflicting task state T1/],
    ['scalar', '"executing"', /Invalid conflicting task state T1/],
    ['wrong ID', '{"task_id":"T99","status":"executing"}', /Invalid conflicting task state T1/],
    ['alias ID', '{"task_id":"t01","status":"executing"}', /Invalid conflicting task state T1/],
    ['missing status', '{"task_id":"T1"}', /Invalid conflicting task state T1/],
    ['null status', '{"task_id":"T1","status":null}', /Invalid conflicting task state T1/],
    ['number status', '{"task_id":"T1","status":1}', /Invalid conflicting task state T1/],
    ['blank status', '{"task_id":"T1","status":" "}', /Invalid conflicting task state T1/],
    ['empty file', '', /Unreadable conflicting task T1.*empty/],
    ['unknown status', '{"task_id":"T1","status":"unknown"}', /T1 \(unknown\)/],
    ['fake missing', '{"task_id":"T1","status":"missing"}', /T1 \(missing\)/],
    ['padded done', '{"task_id":"T1","status":"done "}', /T1 \(done \)/],
  ])('does not silently release an overlapping peer with %s', (_name, raw, error) => {
    const f = fixture();
    f.write('task-states/T1.state.json', raw);
    expectRefusal(f, error);
    expect(existsSync(join(f.specDir, 'progress.md'))).toBe(false);
  });

  it('keeps the existing target record and progress when peer evidence is corrupt', () => {
    const f = fixture();
    f.store.updateTask('T2', { status: 'blocked', blocker: 'Keep this', retry_count: 4 });
    f.write('task-states/T1.state.json', '{');
    expectRefusal(f, /Corrupt conflicting task T1/);
  });

  it('rejects a peer state path that is a directory', () => {
    const f = fixture();
    mkdirSync(join(f.specDir, 'task-states/T1.state.json'), { recursive: true });
    expectRefusal(f, /Unreadable conflicting task T1.*not a file/);
  });

  it('rejects a state directory junction escaping the spec', () => {
    const f = fixture();
    const outside = join(f.root, 'outside');
    mkdirSync(outside);
    writeFileSync(join(outside, 'T1.state.json'), '{"task_id":"T1","status":"executing"}');
    symlinkSync(outside, join(f.specDir, 'task-states'), 'junction');
    expectRefusal(f, /Unreadable conflicting task T1.*escapes spec directory/);
  });

  it('does not expand admission checks to corrupt but disjoint peers', () => {
    const f = fixture({ T1: { owns: ['src/a.js'] }, T2: { owns: ['src/b.js'] } });
    f.write('task-states/T1.state.json', '{');
    expect(f.store.updateTask('T2', { status: 'executing' }).status).toBe('executing');
    expect(readFileSync(join(f.specDir, 'task-states/T1.state.json'), 'utf8')).toBe('{');
  });
});

describe('compatibility with existing task-start behavior', () => {
  it('retains legacy starts when no task declarations exist', () => {
    const f = fixture({});
    expect(f.store.updateTask('legacy-task', { status: 'executing' }).status).toBe('executing');
    expect(existsSync(join(f.root, '.loom'))).toBe(false);
  });

  it('treats absent ownership fields and no-header tasks as empty declarations', () => {
    const f = fixture({ T1: {}, T2: {} });
    f.write('tasks/T1.md', '# Old task\n');
    for (const id of ['T1', 'T2']) {
      expect(f.store.updateTask(id, { status: 'executing' }).status).toBe('executing');
    }
  });

  it('preserves explicit non-start transitions and metadata-only updates', () => {
    const f = fixture();
    f.store.updateTask('T1', { status: 'executing' });
    for (const status of ['pending', 'reviewing', 'done', 'failed', 'blocked']) {
      expect(f.store.updateTask('T2', { status }).status).toBe(status);
    }
    expect(f.store.updateTask('T2', { blocker: 'detail' }).blocker).toBe('detail');
  });

  it('retains canonical-only state lookup without guessing legacy alias records', () => {
    const f = fixture();
    f.write('task-states/t01.state.json', '{"task_id":"t01","status":"executing"}');
    expect(f.store.updateTask('T2', { status: 'executing' }).status).toBe('executing');
    expect(existsSync(join(f.specDir, 'task-states/T1.state.json'))).toBe(false);
  });
});

describe('CLI and MCP resource admission', () => {
  describe.each(['cli', 'mcp'])('%s', (entry) => {
    it.each(['executing', 'reviewing'])(
      'rejects overlapping starts beside a %s peer without writes',
      async (status) => {
        const f = fixture();
        f.store.updateTask('T1', { status });
        const before = snapshot(f.specDir);
        for (let attempt = 0; attempt < 2; attempt++) {
          if (entry === 'cli') {
            const result = f.cli('T2');
            expect(result.status).toBe(1);
            expect(result.stderr).toContain(`T1 (${status})`);
            expect(result.stderr).toContain('src/shared.js');
          } else await expect(f.mcp('T2')).rejects.toThrow(`T1 (${status})`);
          expect(snapshot(f.specDir)).toEqual(before);
        }
      }
    );

    it('allows reuse after release with no workflow configuration', async () => {
      const f = fixture();
      f.store.updateTask('T1', { status: 'executing' });
      f.store.updateTask('T1', { status: 'done' });
      const original = f.store.updateTask('T2', {
        status: 'pending',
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
      expect(existsSync(join(f.root, '.loom'))).toBe(false);
    });

    it('rejects corrupt peer records without writing an initial target', async () => {
      const f = fixture();
      f.write('task-states/T1.state.json', '{');
      const before = snapshot(f.specDir);
      if (entry === 'cli') {
        const result = f.cli('T2');
        expect(result.status).toBe(1);
        expect(result.stderr).toContain('Corrupt conflicting task T1');
      } else await expect(f.mcp('T2')).rejects.toThrow('Corrupt conflicting task T1');
      expect(snapshot(f.specDir)).toEqual(before);
    });
  });

  it('admits only one of two concurrent overlapping MCP starts', async () => {
    const f = fixture();
    const results = await Promise.allSettled([f.mcp('T1'), f.mcp('T2')]);
    const accepted = results.filter((result) => result.status === 'fulfilled' && result.value.ok);
    const rejected = results.filter((result) => result.status === 'rejected');
    expect(accepted).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0].reason.message).toContain('file conflicts');
    const winner = accepted[0].value.task.task_id;
    const loser = winner === 'T1' ? 'T2' : 'T1';
    expect(f.store.readAllTasks()).toHaveLength(1);
    expect(f.store.readTask(loser)).toBeNull();
    const progress = readFileSync(join(f.specDir, 'progress.md'), 'utf8');
    expect(progress).toContain(`\`${winner}\``);
    expect(progress).not.toContain(`\`${loser}\``);
    const before = snapshot(f.specDir);
    await expect(f.mcp(loser)).rejects.toThrow('file conflicts');
    expect(snapshot(f.specDir)).toEqual(before);
  });

  it('rechecks resource occupancy after waiting for a real spec lock', async () => {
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

  it('admits at most one conflicting task across concurrent CLI and MCP requests', async () => {
    const f = fixture();
    const [cliResult, mcpResult] = await Promise.allSettled([f.cli('T1', true), f.mcp('T2')]);
    expect(cliResult.status).toBe('fulfilled');
    const cliAccepted = cliResult.value.status === 0;
    const mcpAccepted = mcpResult.status === 'fulfilled' && mcpResult.value.ok === true;
    expect(Number(cliAccepted) + Number(mcpAccepted)).toBe(1);
    if (!cliAccepted) {
      expect(cliResult.value.stderr).toMatch(/file conflicts|lock|锁/);
      const retry = f.cli('T1');
      expect(retry.status).toBe(1);
      expect(retry.stderr).toContain('file conflicts');
    }
    if (!mcpAccepted) expect(mcpResult.reason.message).toContain('file conflicts');
    expect(f.store.readAllTasks()).toHaveLength(1);
    const winner = cliAccepted ? 'T1' : 'T2';
    expect(f.store.readTask(winner).status).toBe('executing');
    expect(readFileSync(join(f.specDir, 'progress.md'), 'utf8')).toContain(`\`${winner}\``);
    expect(existsSync(join(f.specDir, '.loom-run.lock'))).toBe(false);
  });
});
