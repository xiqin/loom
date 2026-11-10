import { afterAll, describe, expect, it } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../../bin/loom.js', import.meta.url));
const temporaryRoot = realpathSync(tmpdir());
const roots = [];
const files = [
  ['workflow', 'workflow.yaml', '.loom/workflow.yaml'],
  ['memory', 'MEMORY.md', '.loom/memory/MEMORY.md'],
];
const constitutionPath = '.loom/rules/constitution.md';
const contextPath = '.loom/contexts/subagent-context.md';
const documentFiles = [
  ['constitution', 'constitution', constitutionPath],
  ['subagentContext', 'subagent-context', contextPath],
];
const doctorModule = new URL('../../src/commands/doctor.js', import.meta.url).href;

function fixture({
  initialized = true,
  directories = [],
  constitution = '# Rules\n',
  context = null,
} = {}) {
  const base = mkdtempSync(join(temporaryRoot, 'loom-doctor-file-health-'));
  roots.push(base);
  const workspace = join(base, 'workspace');
  const home = join(base, 'home');
  mkdirSync(workspace);
  mkdirSync(home);
  if (initialized) {
    const documents = [
      [constitutionPath, constitution],
      [contextPath, context],
      ...files.map(([, , file]) => [file, file.endsWith('.yaml') ? 'steps: []\n' : '# Memory\n']),
    ];
    for (const [file, content] of documents) {
      const path = join(workspace, file);
      mkdirSync(dirname(path), { recursive: true });
      if (directories.includes(file)) mkdirSync(path);
      else if (content !== null) writeFileSync(path, content);
    }
  }
  return { base, workspace, home };
}

afterAll(() => {
  for (const base of roots) {
    const absolute = realpathSync(base);
    expect(dirname(absolute)).toBe(temporaryRoot);
    expect(basename(absolute)).toMatch(/^loom-doctor-file-health-/);
    rmSync(absolute, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

function commandEnvironment(data) {
  return {
    ...process.env,
    PATH: '',
    Path: '',
    HOME: data.home,
    USERPROFILE: data.home,
    CODEX_HOME: join(data.home, '.codex'),
  };
}

function captureOutput(capture) {
  const outputFile = join(capture, 'stdout.log');
  const errorFile = join(capture, 'stderr.log');
  expect(lstatSync(outputFile).size).toBeLessThanOrEqual(1024 * 1024);
  expect(lstatSync(errorFile).size).toBeLessThanOrEqual(1024 * 1024);
  return {
    stdout: readFileSync(outputFile, 'utf8'),
    stderr: readFileSync(errorFile, 'utf8'),
  };
}

function runNode(data, args, expectedStatus = 0) {
  const capture = mkdtempSync(join(data.base, 'capture-'));
  const outputFile = join(capture, 'stdout.log');
  const errorFile = join(capture, 'stderr.log');
  const stdout = openSync(outputFile, 'wx');
  let stderr;
  let result;
  try {
    stderr = openSync(errorFile, 'wx');
    result = spawnSync(process.execPath, args, {
      cwd: data.workspace,
      // Diagnose project files without consulting the user's integration or launching a host.
      env: commandEnvironment(data),
      stdio: ['ignore', stdout, stderr],
      windowsHide: true,
      timeout: 15000,
    });
  } finally {
    try {
      closeSync(stdout);
    } finally {
      if (stderr !== undefined) closeSync(stderr);
    }
  }
  const output = captureOutput(capture);
  expect(result.error, JSON.stringify(output)).toBeUndefined();
  expect(result.status, JSON.stringify(output)).toBe(expectedStatus);
  return output;
}

function runResult(data, args, expectedStatus = 0) {
  return runNode(data, [cli, 'doctor', '--tool', 'codex', ...args], expectedStatus);
}

function run(data, ...args) {
  const result = runResult(data, args);
  expect(result.stderr).toBe('');
  return result.stdout;
}

function runConcurrentPlan(data, path) {
  const capture = mkdtempSync(join(data.base, 'capture-'));
  const stdout = openSync(join(capture, 'stdout.log'), 'wx');
  let stderr;
  let child;
  try {
    stderr = openSync(join(capture, 'stderr.log'), 'wx');
    child = spawn(
      process.execPath,
      [cli, 'doctor', '--tool', 'codex', '--json', '--fix-plan', '--fix-plan-out', path],
      {
        cwd: data.workspace,
        env: commandEnvironment(data),
        windowsHide: true,
        stdio: ['ignore', stdout, stderr],
      }
    );
  } finally {
    try {
      closeSync(stdout);
    } finally {
      if (stderr !== undefined) closeSync(stderr);
    }
  }
  return new Promise((resolve, reject) => {
    let failure;
    const timer = setTimeout(() => {
      failure = new Error('Concurrent doctor exceeded the 15-second deadline');
      child.kill('SIGKILL');
    }, 15000);
    child.once('error', (error) => {
      failure = error;
    });
    child.once('close', (status, signal) => {
      clearTimeout(timer);
      if (failure) return reject(failure);
      try {
        expect(signal).toBeNull();
        resolve({ status, ...captureOutput(capture) });
      } catch (error) {
        reject(error);
      }
    });
  });
}

function inventory(directory, base = directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    const stat = lstatSync(path);
    const item = [path.slice(base.length), stat.isDirectory() ? 'directory' : 'file', stat.mtimeMs];
    if (stat.isDirectory()) return [item, ...inventory(path, base)];
    return [[...item, createHash('sha256').update(readFileSync(path)).digest('hex')]];
  });
}

describe('doctor project file health through the real CLI', () => {
  it.each(files)('does not report a directory as healthy %s', (key, _label, file) => {
    const data = fixture({ directories: [file] });
    const report = JSON.parse(run(data, '--json'));
    expect(report.project.health[key]).toEqual({
      status: 'invalid',
      path: join(data.workspace, file),
      exists: true,
    });
    expect(report.tools[0]).toMatchObject({
      id: 'codex',
      installed: false,
      contract: { version: { status: 'unavailable' } },
    });
  });

  it.each(files)('distinguishes an invalid %s path in text output', (_key, label, file) => {
    const data = fixture({ directories: [file] });
    const line = run(data)
      .split(/\r?\n/)
      .find((row) => row.trimStart().startsWith(`${label}:`));
    expect(line).toContain('路径不是普通文件');
    expect(line).not.toContain('missing');
  });

  it.each(files)('suggests manual review without overwriting invalid %s', (key, _label, file) => {
    const data = fixture({ directories: [file] });
    const before = inventory(data.workspace);
    const planPath = join(data.base, 'plan.json');
    const report = JSON.parse(run(data, '--json', '--fix-plan', '--fix-plan-out', planPath));
    const plan = JSON.parse(readFileSync(planPath, 'utf8'));
    const action = plan.actions.find((item) => item.id === `review-${key}-file`);
    expect(action).toMatchObject({
      status: 'manual-review',
      target: join(data.workspace, file),
    });
    expect(action).not.toHaveProperty('command');
    expect(plan.actions.some((item) => item.id === `create-${key}`)).toBe(false);
    expect(report.fixPlan.path).toBe(planPath);
    expect(inventory(data.workspace)).toEqual(before);
  });

  it('preserves healthy regular files without changing any project files', () => {
    const data = fixture();
    const before = inventory(data.workspace);
    const report = JSON.parse(run(data, '--json'));
    for (const [key, , file] of files) {
      expect(report.project.health[key]).toEqual({
        status: 'ok',
        path: join(data.workspace, file),
        exists: true,
      });
    }
    expect(inventory(data.workspace)).toEqual(before);
  });

  it.each(files)('preserves missing %s status and its creation suggestion', (key, label, file) => {
    const data = fixture();
    rmSync(join(data.workspace, file));
    const before = inventory(data.workspace);
    const report = JSON.parse(
      run(data, '--json', '--fix-plan', '--fix-plan-out', join(data.base, 'plan.json'))
    );
    expect(report.project.health[key]).toEqual({
      status: 'missing',
      path: join(data.workspace, file),
      exists: false,
    });
    expect(report.fixPlan.actions).toContainEqual(
      expect.objectContaining({ id: `create-${key}`, command: 'loom init-project' })
    );
    const line = run(data)
      .split(/\r?\n/)
      .find((row) => row.trimStart().startsWith(`${label}:`));
    expect(line).toContain('missing');
    expect(inventory(data.workspace)).toEqual(before);
  });

  it('does not initialize a project when .loom is absent', () => {
    const data = fixture({ initialized: false });
    const before = inventory(data.workspace);
    const report = JSON.parse(run(data, '--json'));
    expect(report.project.exists).toBe(false);
    expect(report.project.health).toEqual({});
    expect(inventory(data.workspace)).toEqual(before);
    expect(existsSync(join(data.workspace, '.loom'))).toBe(false);
  });

  it('preserves installed Codex contract text without modifying its isolated home', () => {
    const data = fixture();
    const skillDirectory = join(data.home, '.codex/skills/loom-example');
    mkdirSync(skillDirectory, { recursive: true });
    writeFileSync(join(skillDirectory, 'SKILL.md'), '# Example\n');
    const before = inventory(data.home);
    const output = run(data);
    expect(output).toContain(`user dir:  ${join(data.home, '.codex')}`);
    expect(output).toContain('1 skill(s)');
    expect(output).toContain('config surfaces: config.toml, skills/');
    expect(output).toContain(
      'managed artifacts: mcp_servers.loom, mcp_servers.codegraph, loom-* skills, loom-init-project/templates'
    );
    expect(output).toContain(
      'mcp servers: loom local required @ config.toml#mcp_servers.loom; codegraph local optional @ config.toml#mcp_servers.codegraph'
    );
    expect(output).toContain('directory layout: config user ./config.toml managed; skills user');
    expect(output).not.toContain('hook handlers:');
    expect(inventory(data.home)).toEqual(before);
  });
});

describe('doctor constitution and context health through the real CLI', () => {
  it.each(documentFiles)(
    'reports invalid %s without aborting other diagnostics',
    (key, _label, file) => {
      const data = fixture({ directories: [file], context: '# Context\n' });
      const before = inventory(data.workspace);
      const report = JSON.parse(run(data, '--json'));
      expect(report.project.health[key]).toMatchObject({
        status: 'invalid',
        path: join(data.workspace, file),
        exists: true,
      });
      expect(report.project.health.workflow.status).toBe('ok');
      expect(report.project.health.memory.status).toBe('ok');
      expect(inventory(data.workspace)).toEqual(before);
    }
  );

  it.each(documentFiles)('explains an invalid %s path in text', (_key, label, file) => {
    const data = fixture({ directories: [file], context: '# Context\n' });
    const line = run(data)
      .split(/\r?\n/)
      .find((row) => row.trimStart().startsWith(`${label}:`));
    expect(line).toContain('路径不是普通文件');
    expect(line).not.toContain('missing');
  });

  it.each(documentFiles)('only suggests manual review of invalid %s', (_key, label, file) => {
    const data = fixture({ directories: [file], context: '# Context\n' });
    const before = inventory(data.workspace);
    const report = JSON.parse(
      run(data, '--json', '--fix-plan', '--fix-plan-out', join(data.base, 'plan.json'))
    );
    const action = report.fixPlan.actions.find((item) => item.id === `review-${label}-file`);
    expect(action).toMatchObject({
      status: 'manual-review',
      target: join(data.workspace, file),
    });
    expect(action).not.toHaveProperty('command');
    expect(report.fixPlan.actions.some((item) => item.id === 'refresh-subagent-context')).toBe(
      false
    );
    expect(report.fixPlan.actions.some((item) => item.id === 'create-constitution')).toBe(false);
    expect(inventory(data.workspace)).toEqual(before);
  });

  it.each(['missing', 'invalid'])('cannot confirm freshness with %s constitution', (state) => {
    const data = fixture({
      constitution: null,
      directories: state === 'invalid' ? [constitutionPath] : [],
      context: '# Existing context\n',
    });
    const before = inventory(data.workspace);
    const report = JSON.parse(
      run(data, '--json', '--fix-plan', '--fix-plan-out', join(data.base, 'plan.json'))
    );
    expect(report.project.health.subagentContext).toMatchObject({
      exists: true,
      stale: null,
      status: 'unavailable',
      reason: `constitution_${state}`,
    });
    const action = report.fixPlan.actions.find(
      (item) => item.id === 'review-subagent-context-file'
    );
    expect(action.status).toBe('manual-review');
    expect(action).not.toHaveProperty('command');
    expect(report.fixPlan.actions.some((item) => item.id === 'refresh-subagent-context')).toBe(
      false
    );
    expect(report.fixPlan.actions.some((item) => item.id === 'create-constitution')).toBe(
      state === 'missing'
    );
    const line = run(data)
      .split(/\r?\n/)
      .find((row) => row.trimStart().startsWith('subagent-context:'));
    expect(line).toContain('无法判断是否过期');
    expect(inventory(data.workspace)).toEqual(before);
  });

  it('keeps a missing context distinct from an existing unassessed context', () => {
    const report = JSON.parse(run(fixture(), '--json'));
    expect(report.project.health.subagentContext).toEqual({ exists: false, status: 'missing' });
  });

  it('does not invent an existing context when both documents are missing', () => {
    const report = JSON.parse(run(fixture({ constitution: null }), '--json'));
    expect(report.project.health.constitution.status).toBe('missing');
    expect(report.project.health.subagentContext).toEqual({ exists: false, status: 'missing' });
  });

  it.each([true, false])(
    'prefers embedded hash over conflicting timestamps (match=%s)',
    (matches) => {
      const constitution = '# Constitution body sentinel\n';
      const hash = createHash('sha256')
        .update(matches ? constitution : '# Prior rules\n')
        .digest('hex');
      const data = fixture({
        constitution,
        context: `<!-- constitution-sha256: ${hash} -->\n# Context body sentinel\n`,
      });
      const old = new Date('2020-01-01T00:00:00Z');
      const recent = new Date('2021-01-01T00:00:00Z');
      const constitutionTime = matches ? recent : old;
      const contextTime = matches ? old : recent;
      utimesSync(join(data.workspace, constitutionPath), constitutionTime, constitutionTime);
      utimesSync(join(data.workspace, contextPath), contextTime, contextTime);
      const before = inventory(data.workspace);
      const report = JSON.parse(
        run(data, '--json', '--fix-plan', '--fix-plan-out', join(data.base, 'plan.json'))
      );
      expect(report.project.health.subagentContext).toEqual({
        exists: true,
        stale: !matches,
        status: matches ? 'ok' : 'warning',
      });
      const refresh = report.fixPlan.actions.find((item) => item.id === 'refresh-subagent-context');
      if (matches) expect(refresh).toBeUndefined();
      else expect(refresh.command).toBe('loom init-project --force');
      expect(JSON.stringify(report)).not.toContain('body sentinel');
      expect(inventory(data.workspace)).toEqual(before);
    }
  );

  it.each([true, false])(
    'preserves timestamp fallback without embedded hash (stale=%s)',
    (stale) => {
      const data = fixture({ context: '# Legacy context\n' });
      const old = new Date('2020-01-01T00:00:00Z');
      const recent = new Date('2021-01-01T00:00:00Z');
      const constitutionTime = stale ? recent : old;
      const contextTime = stale ? old : recent;
      utimesSync(join(data.workspace, constitutionPath), constitutionTime, constitutionTime);
      utimesSync(join(data.workspace, contextPath), contextTime, contextTime);
      const report = JSON.parse(run(data, '--json'));
      expect(report.project.health.subagentContext).toEqual({
        exists: true,
        stale,
        status: stale ? 'warning' : 'ok',
      });
      const line = run(data)
        .split(/\r?\n/)
        .find((row) => row.trimStart().startsWith('subagent-context:'));
      if (stale) expect(line).toContain('stale');
      else expect(line).toContain('✓');
    }
  );

  it('preserves placeholder warnings without exposing the constitution body', () => {
    const data = fixture({
      constitution: '# Hidden body sentinel\n{{PROJECT_NAME}}\n{{BUILD_CMD}}\n{{PROJECT_NAME}}\n',
    });
    const report = JSON.parse(
      run(data, '--json', '--fix-plan', '--fix-plan-out', join(data.base, 'plan.json'))
    );
    expect(report.project.health.constitution).toMatchObject({
      status: 'warning',
      placeholders: ['{{PROJECT_NAME}}', '{{BUILD_CMD}}'],
    });
    expect(report.fixPlan.actions).toContainEqual(
      expect.objectContaining({ id: 'render-constitution', status: 'manual-review' })
    );
    expect(JSON.stringify(report)).not.toContain('Hidden body sentinel');
  });

  it('reports both invalid paths without losing either diagnosis', () => {
    const data = fixture({ directories: [constitutionPath, contextPath] });
    const before = inventory(data.workspace);
    const report = JSON.parse(run(data, '--json'));
    expect(report.project.health.constitution.status).toBe('invalid');
    expect(report.project.health.subagentContext).toMatchObject({ status: 'invalid', stale: null });
    expect(inventory(data.workspace)).toEqual(before);
  });
});

describe('doctor fix-plan output safety', () => {
  function rejectedPlan(data, path) {
    const result = runResult(data, ['--json', '--fix-plan', '--fix-plan-out', path], 1);
    expect(result.stderr).toBe('');
    const report = JSON.parse(result.stdout);
    expect(report.fixPlan).toMatchObject({ status: 'error', published: false });
    expect(report.project.root).toBe(data.workspace);
    expect(report.fixPlan).not.toHaveProperty('summary');
    return report;
  }

  it('preserves an existing business output and returns a complete JSON diagnostic', () => {
    const data = fixture();
    const path = join(data.base, 'business.txt');
    writeFileSync(path, 'Original business content.\n');
    const before = inventory(data.workspace);
    const file = lstatSync(path);
    const report = rejectedPlan(data, path);
    expect(report.fixPlan.error).toMatchObject({ code: 'EEXIST' });
    expect(report.fixPlan.error.message).toContain('未覆盖');
    expect(readFileSync(path, 'utf8')).toBe('Original business content.\n');
    expect(lstatSync(path).mtimeMs).toBe(file.mtimeMs);
    expect(inventory(data.workspace)).toEqual(before);
    expect(readdirSync(data.base).filter((name) => name.startsWith('.loom-doctor-'))).toEqual([]);
  });

  it('reports text-mode conflicts on stderr without a saved-plan success summary', () => {
    const data = fixture();
    const path = join(data.base, 'existing.json');
    writeFileSync(path, 'Keep unchanged.\n');
    const result = runResult(data, ['--fix-plan', '--fix-plan-out', path], 1);
    expect(result.stderr).toContain('目标已存在');
    expect(result.stderr).toContain('EEXIST');
    expect(result.stderr).not.toMatch(/\n\s+at /);
    expect(result.stdout).toContain('[project health]');
    expect(result.stdout).not.toContain('fix plan:');
    expect(readFileSync(path, 'utf8')).toBe('Keep unchanged.\n');
  });

  it('does not replace an existing output directory', () => {
    const data = fixture();
    const path = join(data.base, 'existing-directory');
    mkdirSync(path);
    writeFileSync(join(path, 'keep.txt'), 'Keep.\n');
    const before = inventory(path);
    expect(rejectedPlan(data, path).fixPlan.error.code).toBe('EEXIST');
    expect(lstatSync(path).isDirectory()).toBe(true);
    expect(inventory(path)).toEqual(before);
  });

  it.each([constitutionPath, contextPath])('does not overwrite diagnosed document %s', (file) => {
    const data = fixture({ context: '# Existing context\n' });
    const before = inventory(data.workspace);
    const report = rejectedPlan(data, join(data.workspace, file));
    expect(report.fixPlan.error.code).toBe('EEXIST');
    expect(inventory(data.workspace)).toEqual(before);
  });

  it('handles a non-directory parent without a stack trace or incomplete output', () => {
    const data = fixture();
    const parent = join(data.base, 'parent-file');
    writeFileSync(parent, 'Not a directory.\n');
    const before = inventory(data.workspace);
    const report = rejectedPlan(data, join(parent, 'plan.json'));
    expect(['EEXIST', 'ENOTDIR']).toContain(report.fixPlan.error.code);
    expect(report.fixPlan.error.message).toContain('父');
    expect(report.fixPlan.error.message).toContain('目录');
    expect(readFileSync(parent, 'utf8')).toBe('Not a directory.\n');
    expect(inventory(data.workspace)).toEqual(before);
    expect(readdirSync(data.base).filter((name) => name.startsWith('.loom-doctor-'))).toEqual([]);
  });

  it.each(['', '   '])(
    'rejects an explicitly empty output %j instead of writing the default',
    (path) => {
      const data = fixture();
      const before = inventory(data.workspace);
      expect(rejectedPlan(data, path).fixPlan.error.code).toBe('EINVAL');
      expect(inventory(data.workspace)).toEqual(before);
      expect(existsSync(join(data.workspace, '.loom/doctor'))).toBe(false);
    }
  );

  it('rejects a NUL path through the public handler without passing invalid bytes to OS argv', () => {
    const data = fixture();
    const before = inventory(data.workspace);
    const result = runNode(
      data,
      [
        '--input-type=module',
        '-e',
        'const {default:doctor}=await import(process.argv[1]);await doctor({tool:"codex",json:true,fixPlan:true,fixPlanOut:JSON.parse(process.argv[2])});',
        doctorModule,
        JSON.stringify('\0'),
      ],
      1
    );
    expect(result.stderr).toBe('');
    expect(JSON.parse(result.stdout).fixPlan).toMatchObject({
      status: 'error',
      published: false,
      error: { code: 'EINVAL' },
    });
    expect(inventory(data.workspace)).toEqual(before);
  });

  it('publishes a complete advisory plan at a relative path with spaces and removes staging files', () => {
    const data = fixture();
    const before = inventory(join(data.workspace, '.loom'));
    const relativePath = 'outputs with spaces/plan.json';
    const report = JSON.parse(run(data, '--json', '--fix-plan', '--fix-plan-out', relativePath));
    const path = join(data.workspace, relativePath);
    const { path: reportedPath, status, ...plan } = report.fixPlan;
    expect(reportedPath).toBe(path);
    expect(status).toBe('written');
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual(plan);
    expect(plan.schema).toBe('loom.doctor-fix-plan.v1');
    expect(plan.safety).toMatchObject({ autoApply: false, requiresReview: true });
    expect(readdirSync(dirname(path))).toEqual(['plan.json']);
    expect(inventory(join(data.workspace, '.loom'))).toEqual(before);
  });

  it('supports an explicit absolute output without modifying diagnosed project files', () => {
    const data = fixture();
    const before = inventory(data.workspace);
    const path = join(data.base, 'external output', 'plan.json');
    const report = JSON.parse(run(data, '--json', '--fix-plan', '--fix-plan-out', path));
    expect(report.fixPlan).toMatchObject({ status: 'written', path });
    expect(JSON.parse(readFileSync(path, 'utf8')).schema).toBe('loom.doctor-fix-plan.v1');
    expect(readdirSync(dirname(path))).toEqual(['plan.json']);
    expect(inventory(data.workspace)).toEqual(before);
  });

  it('refuses to replace an earlier default plan on repeated execution', () => {
    const data = fixture();
    const first = JSON.parse(run(data, '--json', '--fix-plan'));
    const path = join(data.workspace, '.loom/doctor/fix-plan.json');
    expect(first.fixPlan).toMatchObject({ status: 'written', path });
    const before = inventory(data.workspace);
    const bytes = readFileSync(path, 'utf8');
    const second = runResult(data, ['--json', '--fix-plan'], 1);
    expect(second.stderr).toBe('');
    expect(JSON.parse(second.stdout).fixPlan).toMatchObject({
      status: 'error',
      published: false,
      error: { code: 'EEXIST' },
    });
    expect(readFileSync(path, 'utf8')).toBe(bytes);
    expect(inventory(data.workspace)).toEqual(before);
  });

  it('does not write an output path without the explicit fix-plan flag', () => {
    const data = fixture();
    const path = join(data.base, 'unused.json');
    const before = inventory(data.workspace);
    const report = JSON.parse(run(data, '--json', '--fix-plan-out', path));
    expect(report).not.toHaveProperty('fixPlan');
    expect(existsSync(path)).toBe(false);
    expect(inventory(data.workspace)).toEqual(before);
  });

  it('does not modify an existing output hard link or its original file', () => {
    const data = fixture();
    const original = join(data.base, 'original.txt');
    const path = join(data.base, 'linked-output.json');
    writeFileSync(original, 'Hard link sentinel.\n');
    linkSync(original, path);
    expect(rejectedPlan(data, path).fixPlan.error.code).toBe('EEXIST');
    expect(readFileSync(original, 'utf8')).toBe('Hard link sentinel.\n');
    expect(readFileSync(path, 'utf8')).toBe('Hard link sentinel.\n');
  });

  it.each([true, false])(
    'refuses an existing output junction or directory link (target exists=%s)',
    (exists) => {
      const data = fixture();
      const target = join(data.base, 'link-target');
      const path = join(data.base, 'linked-output');
      if (exists) mkdirSync(target);
      symlinkSync(target, path, process.platform === 'win32' ? 'junction' : 'dir');
      const link = readlinkSync(path);
      expect(rejectedPlan(data, path).fixPlan.error.code).toBe('EEXIST');
      expect(lstatSync(path).isSymbolicLink()).toBe(true);
      expect(readlinkSync(path)).toBe(link);
      expect(existsSync(target)).toBe(exists);
      if (exists) expect(readdirSync(target)).toEqual([]);
    }
  );

  it.each([1, 2])(
    'allows only one concurrent publisher and leaves only complete output (run %s)',
    async () => {
      const data = fixture();
      const folder = join(data.base, 'concurrent-output');
      mkdirSync(folder);
      const path = join(folder, 'plan.json');
      const before = inventory(data.workspace);
      const completed = await Promise.allSettled([
        runConcurrentPlan(data, path),
        runConcurrentPlan(data, path),
      ]);
      for (const result of completed) expect(result.status).toBe('fulfilled');
      const results = completed.map((result) => result.value);
      expect(results.map((result) => result.status).sort()).toEqual([0, 1]);
      for (const result of results) {
        expect(result.stderr).toBe('');
        const report = JSON.parse(result.stdout);
        if (result.status === 0) {
          const { path: reportedPath, status, ...plan } = report.fixPlan;
          expect(reportedPath).toBe(path);
          expect(status).toBe('written');
          expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual(plan);
        } else {
          expect(report.fixPlan).toMatchObject({
            status: 'error',
            published: false,
            error: { code: 'EEXIST' },
          });
        }
      }
      expect(readdirSync(folder)).toEqual(['plan.json']);
      expect(inventory(data.workspace)).toEqual(before);
    },
    20000
  );
});
