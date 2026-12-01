import { afterAll, describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const temporaryRoot = realpathSync(tmpdir());
const workspaces = [];
function fixture(skills = {}, commands = []) {
  const directory = mkdtempSync(join(temporaryRoot, 'loom-list-description-'));
  workspaces.push(directory);
  mkdirSync(join(directory, 'src/commands'), { recursive: true });
  mkdirSync(join(directory, 'skills'));
  mkdirSync(join(directory, 'commands'));
  writeFileSync(join(directory, 'package.json'), '{"type":"module"}\n');
  copyFileSync(join(root, 'src/commands/list.js'), join(directory, 'src/commands/list.js'));
  symlinkSync(
    realpathSync(join(root, 'node_modules')),
    join(directory, 'node_modules'),
    process.platform === 'win32' ? 'junction' : 'dir'
  );
  for (const [name, content] of Object.entries(skills)) {
    mkdirSync(join(directory, 'skills', name));
    writeFileSync(join(directory, 'skills', name, 'SKILL.md'), content);
  }
  for (const name of commands) writeFileSync(join(directory, 'commands', name), '# Command\n');
  return directory;
}
afterAll(() => {
  for (const directory of workspaces) {
    const absolute = realpathSync(directory);
    expect(dirname(absolute)).toBe(temporaryRoot);
    expect(basename(absolute)).toMatch(/^loom-list-description-/);
    rmSync(absolute, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
function runProcess(args, directory = root, expectedStatus = 0) {
  const capture = mkdtempSync(join(temporaryRoot, 'loom-list-description-'));
  workspaces.push(capture);
  const stdoutFile = join(capture, 'stdout.log');
  const stderrFile = join(capture, 'stderr.log');
  const stdout = openSync(stdoutFile, 'wx', 0o600);
  let stderr;
  let result;
  const started = performance.now();
  try {
    stderr = openSync(stderrFile, 'wx', 0o600);
    // Keep synchronous capture independent of pipe EOF during parallel worker runs.
    result = spawnSync(process.execPath, args, {
      cwd: directory,
      windowsHide: true,
      timeout: 15000,
      stdio: ['ignore', stdout, stderr],
    });
  } finally {
    try {
      closeSync(stdout);
    } finally {
      if (stderr !== undefined) closeSync(stderr);
    }
  }
  expect(lstatSync(stdoutFile).size).toBeLessThanOrEqual(1024 * 1024);
  expect(lstatSync(stderrFile).size).toBeLessThanOrEqual(1024 * 1024);
  const output = readFileSync(stdoutFile, 'utf8');
  const errors = readFileSync(stderrFile, 'utf8');
  const diagnostic = JSON.stringify({
    elapsed_ms: Math.round(performance.now() - started),
    pid: result.pid,
    status: result.status,
    signal: result.signal,
    error: result.error?.message,
    stdout: output,
    stderr: errors,
  });
  expect(result.error, diagnostic).toBeUndefined();
  expect(result.status, diagnostic).toBe(expectedStatus);
  return { stdout: output, stderr: errors };
}
function run(args, directory = root) {
  return runProcess(args, directory).stdout;
}
function listFixture(directory, type = 'skills') {
  return run(
    [
      '--input-type=module',
      '-e',
      'process.stderr.write("fixture-start\\n");const {default:list}=await import(process.argv[1]);process.stderr.write("fixture-imported\\n");await list({type:process.argv[2]});process.stderr.write("fixture-finished\\n");',
      pathToFileURL(join(directory, 'src/commands/list.js')).href,
      type,
    ],
    directory
  );
}
function jsonFixtureOutput(directory, type = 'all', expectedStatus = 0) {
  const result = runProcess(
    [
      '--input-type=module',
      '-e',
      'const {default:list}=await import(process.argv[1]);await list(JSON.parse(process.argv[2]));',
      pathToFileURL(join(directory, 'src/commands/list.js')).href,
      JSON.stringify({ type, json: true }),
    ],
    directory,
    expectedStatus
  );
  expect(result.stderr).toBe('');
  return result.stdout;
}
function jsonFixture(directory, type = 'all', expectedStatus = 0) {
  return JSON.parse(jsonFixtureOutput(directory, type, expectedStatus));
}
function description(output, name = 'example') {
  const prefix = `    ${name} — `;
  const row = output.split(/\r?\n/).find((line) => line.startsWith(prefix));
  expect(row, output).toBeDefined();
  return row.slice(prefix.length);
}
function skill(frontmatter, body = '# Title fallback\n') {
  return `---\nname: example\n${frontmatter}\n---\n\n${body}`;
}
function inventory(directory, base = directory) {
  const entries = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) continue;
    if (stat.isDirectory()) entries.push(...inventory(path, base));
    else
      entries.push([
        path.slice(base.length),
        stat.mtimeMs,
        createHash('sha256').update(readFileSync(path)).digest('hex'),
      ]);
  }
  return entries;
}

describe('list command', () => {
  it('lists skills when type is "skills"', () => {
    const output = run(['bin/loom.js', 'list', '--type', 'skills']);
    expect(output).toContain('brainstorming');
    expect(output).toContain('writing-plans');
    expect(description(output, 'loom-brainstorming')).toContain(
      'Explore 2-3 implementation options'
    );
    expect(output).not.toContain('Commands:');
  });

  it('lists commands when type is "commands"', () => {
    const output = run(['bin/loom.js', 'list', '--type', 'commands']);
    expect(output).toContain('Commands:');
    expect(output).not.toContain('Skills:');
  });

  it('lists all by default', () => {
    const output = run(['bin/loom.js', 'list']);
    expect(output).toContain('Skills');
    expect(output).toContain('Commands');
  });

  it('keeps explicit all identical to the default listing', () => {
    expect(run(['bin/loom.js', 'list', '--type', 'all'])).toBe(run(['bin/loom.js', 'list']));
  });

  it.each(['invalid', 'skill', 'Skills', '', ' skills ', ' '])(
    'rejects unsupported type %j with useful stderr and no success output',
    (type) => {
      const result = runProcess(['bin/loom.js', 'list', '--type', type], root, 1);
      expect(result.stdout).toBe('');
      expect(result.stderr).toContain(JSON.stringify(type));
      expect(result.stderr).toContain('skills | commands | all');
      expect(result.stderr).not.toMatch(/\n\s+at /);
    }
  );

  it('does not modify the caller directory when rejecting an invalid type', () => {
    const directory = fixture({ example: skill('description: Keep unchanged.') }, ['inspect.md']);
    const before = inventory(directory);
    const result = runProcess(
      [join(root, 'bin/loom.js'), 'list', '--type', 'invalid'],
      directory,
      1
    );
    expect(result.stdout).toBe('');
    expect(inventory(directory)).toEqual(before);
    expect(existsSync(join(directory, '.loom'))).toBe(false);
  });
});

describe('real installed-layout skill descriptions', () => {
  it.each([
    ['plain', 'description: Validate input before storing results.'],
    ['double quoted', 'description: "Validate input before storing results." # ignored comment'],
    ['single quoted', "description: 'Validate input before storing results.'"],
    ['folded', 'description: >\n  Validate input\n  before storing results.'],
    ['literal', 'description: |\n  Validate input\n  before storing results.'],
    ['folded strip', 'description: >-\n  Validate input\n  before storing results.'],
    ['literal keep', 'description: |+\n  Validate input\n  before storing results.\n\n'],
    ['explicit indentation', 'description: >2-\n  Validate input\n  before storing results.'],
    ['continued scalar', 'description: Validate input\n  before storing results.'],
  ])('reads %s YAML descriptions', (_name, yaml) => {
    const directory = fixture({ example: skill(yaml) });
    expect(description(listFixture(directory))).toBe('Validate input before storing results.');
  });
  it('preserves quoted punctuation instead of showing YAML syntax', () => {
    const directory = fixture({ example: skill('description: "Check: keep # in quotes."') });
    expect(description(listFixture(directory))).toBe('Check: keep # in quotes.');
  });
  it('decodes single-quoted apostrophes', () => {
    const directory = fixture({ example: skill("description: 'It''s ready.'") });
    expect(description(listFixture(directory))).toBe("It's ready.");
  });
  it('reads BOM and CRLF skill files on the same public boundary', () => {
    const content =
      '\uFEFF' + skill('description: >-\n  检查需求\n  并记录边界。').replaceAll('\n', '\r\n');
    const directory = fixture({ example: content });
    expect(description(listFixture(directory))).toBe('检查需求 并记录边界。');
  });
  it.each([
    ['missing', 'when_to_use: explicit request'],
    ['null', 'description: null'],
    ['empty', 'description: ""'],
    ['whitespace', 'description: "\\n\\t"'],
    ['boolean', 'description: true'],
    ['number', 'description: 42'],
    ['array', 'description: [first, second]'],
    ['object', 'description: {text: not-a-string}'],
    ['invalid YAML', 'description: [unterminated'],
  ])('uses the title for a %s description without hiding the skill', (_name, yaml) => {
    const directory = fixture({
      example: skill(yaml),
      neighbor: skill('description: A valid neighboring skill.'),
    });
    const output = listFixture(directory);
    expect(description(output)).toBe('Title fallback');
    expect(description(output, 'neighbor')).toBe('A valid neighboring skill.');
  });
  it('does not mistake a body description key for frontmatter', () => {
    const directory = fixture({ example: '# Actual title\n\ndescription: Not metadata\n' });
    expect(description(listFixture(directory))).toBe('Actual title');
  });
  it('ignores body metadata lookalikes even when a valid header is present', () => {
    const directory = fixture({
      example: skill(
        'when_to_use: explicit request',
        '# Actual title\n\ndescription: Not metadata\n'
      ),
    });
    expect(description(listFixture(directory))).toBe('Actual title');
  });
  it('falls back for scalar or sequence frontmatter', () => {
    const directory = fixture({
      scalar: '---\nA scalar value\n---\n# Scalar title\n',
      sequence: '---\n- first\n- second\n---\n# Sequence title\n',
    });
    const output = listFixture(directory);
    expect(description(output, 'scalar')).toBe('Scalar title');
    expect(description(output, 'sequence')).toBe('Sequence title');
  });
  it('keeps the original placeholder when neither metadata nor title is usable', () => {
    const directory = fixture({ example: '---\nname: example\n---\nNo title here.\n' });
    expect(description(listFixture(directory))).toBe('(no description)');
  });
  it('limits descriptions to 80 Unicode code points without splitting a surrogate pair', () => {
    const text = 'a'.repeat(79) + '😀' + 'tail';
    const directory = fixture({ example: skill(`description: "${text}"`) });
    const shown = description(listFixture(directory));
    expect(Array.from(shown)).toHaveLength(80);
    expect(shown).toBe('a'.repeat(79) + '😀');
  });
  it('normalizes and bounds the title fallback as a single line', () => {
    const directory = fixture({ example: '#   ' + '标题'.repeat(50) + '   \n' });
    expect(description(listFixture(directory))).toBe('标题'.repeat(40));
  });
  it('preserves command filtering and actual command names', () => {
    const directory = fixture({ example: skill('description: Example.') }, [
      'inspect.md',
      'notes.txt',
    ]);
    const commands = listFixture(directory, 'commands');
    expect(commands).toContain('/inspect');
    expect(commands).not.toContain('/notes');
    expect(commands).not.toContain('example —');
    const all = listFixture(directory, 'all');
    expect(all).toContain('example — Example.');
    expect(all).toContain('/inspect');
  });
  it('skips a missing skill file but leaves valid entries and empty-command feedback intact', () => {
    const directory = fixture({ example: skill('description: Example.') });
    mkdirSync(join(directory, 'skills/missing'));
    mkdirSync(join(directory, 'skills/not-a-file/SKILL.md'), { recursive: true });
    const output = listFixture(directory, 'all');
    expect(description(output)).toBe('Example.');
    expect(output).not.toContain('missing —');
    expect(output).not.toContain('not-a-file —');
    expect(output).toContain('(no commands found)');
  });
  it('does not modify installed assets or create project configuration', () => {
    const directory = fixture({ example: skill('description: >\n  Read only\n  listing.') }, [
      'inspect.md',
    ]);
    const before = inventory(directory);
    expect(listFixture(directory, 'all')).toContain('Read only listing.');
    expect(inventory(directory)).toEqual(before);
    expect(existsSync(join(directory, '.loom'))).toBe(false);
  });
});

describe('JSON list public contract', () => {
  it('advertises the JSON option at the real CLI boundary', () => {
    expect(run(['bin/loom.js', 'list', '--help'])).toContain('--json');
  });

  it.each(['skills', 'commands', 'all'])('returns versioned %s JSON from the real CLI', (type) => {
    const result = runProcess(['bin/loom.js', 'list', '--json', '--type', type]);
    expect(result.stderr).toBe('');
    const catalog = JSON.parse(result.stdout);
    expect(Object.keys(catalog)).toEqual([
      'schema_version',
      'ok',
      'type',
      'skills',
      'commands',
      'errors',
    ]);
    expect(catalog).toMatchObject({ schema_version: 1, ok: true, type, errors: [] });
    if (type === 'commands') expect(catalog.skills).toEqual([]);
    else
      expect(catalog.skills).toContainEqual(
        expect.objectContaining({ name: 'loom-brainstorming' })
      );
    if (type === 'skills') expect(catalog.commands).toEqual([]);
    else expect(Array.isArray(catalog.commands)).toBe(true);
  });

  it('uses the same deterministic JSON for default and explicit all', () => {
    expect(run(['bin/loom.js', 'list', '--json'])).toBe(
      run(['bin/loom.js', 'list', '--type', 'all', '--json'])
    );
  });

  it.each(['invalid', 'Skills', ''])(
    'reports invalid JSON filter %j without text mixing',
    (type) => {
      const result = runProcess(['bin/loom.js', 'list', '--type', type, '--json'], root, 1);
      expect(result.stderr).toBe('');
      const catalog = JSON.parse(result.stdout);
      expect(catalog).toMatchObject({
        schema_version: 1,
        ok: false,
        type,
        skills: [],
        commands: [],
        errors: [{ code: 'INVALID_TYPE' }],
      });
      expect(catalog.errors[0].message).toContain('skills | commands | all');
    }
  );

  it('uses real directory names and ordinal sorting instead of YAML names or locale order', () => {
    const directory = fixture(
      {
        'z-last': skill('description: Last.'),
        中文: skill('description: 中文描述。'),
        'a-lower': skill('description: Lowercase.'),
        'A-upper': skill('description: Uppercase.'),
      },
      ['z.md', 'alpha.md', 'Beta.md', '多语言.md']
    );
    const catalog = jsonFixture(directory);
    expect(catalog.skills.map((item) => item.name)).toEqual([
      'A-upper',
      'a-lower',
      'z-last',
      '中文',
    ]);
    expect(catalog.commands).toEqual([
      { name: 'Beta' },
      { name: 'alpha' },
      { name: 'z' },
      { name: '多语言' },
    ]);
    expect(catalog.skills.every((item) => Object.keys(item).join(',') === 'name,description')).toBe(
      true
    );
  });

  it('preserves full normalized Unicode descriptions while text still truncates at 80 code points', () => {
    const text = '说明😀'.repeat(35) + ' "quoted" \\path';
    const content =
      '\uFEFF' + skill(`description: >-\n  ${text}\n  下一行内容。`).replaceAll('\n', '\r\n');
    const directory = fixture({ example: content });
    const full = `${text} 下一行内容。`;
    expect(jsonFixture(directory).skills).toEqual([{ name: 'example', description: full }]);
    expect(description(listFixture(directory))).toBe(Array.from(full).slice(0, 80).join(''));
  });

  it('retains title and placeholder fallbacks for malformed or absent optional metadata', () => {
    const directory = fixture({
      malformed: skill('description: [unterminated'),
      empty: skill('description: ""'),
      object: skill('description: {text: not a string}'),
      body: '# Body title\n\ndescription: Not metadata\n',
      untitled: 'No title or header.\n',
    });
    const catalog = jsonFixture(directory);
    expect(catalog.ok).toBe(true);
    expect(Object.fromEntries(catalog.skills.map((item) => [item.name, item.description]))).toEqual(
      {
        body: 'Body title',
        empty: 'Title fallback',
        malformed: 'Title fallback',
        object: 'Title fallback',
        untitled: '(no description)',
      }
    );
  });

  it('filters ordinary command files and only strips the final extension in JSON', () => {
    const directory = fixture({}, ['inspect.md.backup.md', 'skip.txt', 'UPPER.MD']);
    mkdirSync(join(directory, 'commands/folder.md'));
    expect(jsonFixture(directory, 'commands').commands).toEqual([{ name: 'inspect.md.backup' }]);
    expect(listFixture(directory, 'commands')).toContain('/inspect.backup.md');
  });

  it('represents existing empty asset directories as a successful empty catalog', () => {
    expect(jsonFixture(fixture())).toEqual({
      schema_version: 1,
      ok: true,
      type: 'all',
      skills: [],
      commands: [],
      errors: [],
    });
  });

  it.each(['skills', 'commands'])(
    'does not confuse a missing %s directory with an empty catalog',
    (kind) => {
      const directory = fixture();
      rmdirSync(join(directory, kind));
      expect(jsonFixture(directory, kind, 1)).toMatchObject({
        ok: false,
        type: kind,
        skills: [],
        commands: [],
        errors: [{ code: 'DIRECTORY_READ_FAILED', kind }],
      });
    }
  );

  it('keeps usable skills but marks an unavailable command directory as incomplete', () => {
    const directory = fixture({ example: skill('description: Still usable.') });
    rmdirSync(join(directory, 'commands'));
    writeFileSync(join(directory, 'commands'), 'Not a directory.\n');
    expect(jsonFixture(directory, 'all', 1)).toMatchObject({
      ok: false,
      skills: [{ name: 'example', description: 'Still usable.' }],
      commands: [],
      errors: [{ code: 'DIRECTORY_READ_FAILED', kind: 'commands' }],
    });
  });

  it.each(['skills', 'commands'])('does not read the broken unselected category for %s', (type) => {
    const directory = fixture();
    rmdirSync(join(directory, type === 'skills' ? 'commands' : 'skills'));
    expect(jsonFixture(directory, type)).toMatchObject({ ok: true, type, errors: [] });
  });

  it('sorts multiple directory errors deterministically and repeats identical bytes', () => {
    const directory = fixture();
    rmdirSync(join(directory, 'skills'));
    rmdirSync(join(directory, 'commands'));
    const first = jsonFixtureOutput(directory, 'all', 1);
    expect(jsonFixtureOutput(directory, 'all', 1)).toBe(first);
    expect(JSON.parse(first).errors.map((item) => item.kind)).toEqual(['commands', 'skills']);
  });

  it('reads installed assets rather than an unrelated caller directory without creating .loom', () => {
    const directory = fixture({ callerOnly: skill('description: Not installed.') });
    const before = inventory(directory);
    const result = runProcess(
      [join(root, 'bin/loom.js'), 'list', '--json', '--type', 'skills'],
      directory
    );
    expect(result.stderr).toBe('');
    const catalog = JSON.parse(result.stdout);
    expect(catalog.skills.some((item) => item.name === 'loom-brainstorming')).toBe(true);
    expect(catalog.skills.some((item) => item.name === 'callerOnly')).toBe(false);
    expect(inventory(directory)).toEqual(before);
    expect(existsSync(join(directory, '.loom'))).toBe(false);
  });

  it('does not modify installation files or timestamps when serializing JSON', () => {
    const directory = fixture({ example: skill('description: Read only.') }, ['inspect.md']);
    const before = inventory(directory);
    expect(jsonFixture(directory).ok).toBe(true);
    expect(inventory(directory)).toEqual(before);
    expect(existsSync(join(directory, '.loom'))).toBe(false);
  });

  it('repeats successful JSON bytes without generated times or machine paths', () => {
    const directory = fixture({ example: skill('description: Stable.') }, ['inspect.md']);
    const first = jsonFixtureOutput(directory);
    expect(jsonFixtureOutput(directory)).toBe(first);
    expect(first).not.toContain(directory);
    expect(first).not.toContain('generated_at');
  });

  it('skips non-skill directories without changing valid neighboring JSON entries', () => {
    const directory = fixture({ example: skill('description: Usable.') });
    mkdirSync(join(directory, 'skills/missing'));
    mkdirSync(join(directory, 'skills/not-file/SKILL.md'), { recursive: true });
    expect(jsonFixture(directory, 'skills')).toMatchObject({
      ok: true,
      skills: [{ name: 'example', description: 'Usable.' }],
      errors: [],
    });
  });

  it('preserves legacy text placeholders and success status for unavailable directories', () => {
    const directory = fixture();
    rmdirSync(join(directory, 'skills'));
    rmdirSync(join(directory, 'commands'));
    expect(listFixture(directory, 'all')).toBe(
      '\n  Skills:\n    (no skills found)\n\n  Commands:\n    (no commands found)\n\n'
    );
  });

  it.runIf(process.platform === 'win32')(
    'reports a real Windows sharing-denied skill read without hiding a neighbor',
    () => {
      const directory = fixture({
        locked: skill('description: Locked by another process.'),
        neighbor: skill('description: A readable neighbor.'),
      });
      const locked = join(directory, 'skills/locked/SKILL.md');
      const before = readFileSync(locked, 'utf8');
      const entry = join(directory, 'invoke-list.mjs');
      writeFileSync(
        entry,
        'import list from "./src/commands/list.js";await list({json:true,type:"skills"});\n'
      );
      // Windows worker threads preserve the spelling of environment variable names.
      const systemRoot = Object.entries(process.env).find(
        ([name]) => name.toLowerCase() === 'systemroot'
      )?.[1];
      const powershell = systemRoot
        ? join(systemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe')
        : 'powershell.exe';
      const script = [
        '$ErrorActionPreference = "Stop"',
        '$stream = [System.IO.File]::Open($env:LOOM_LOCKED_SKILL, [System.IO.FileMode]::Open, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None)',
        'try { & $env:LOOM_LIST_NODE $env:LOOM_LIST_ENTRY; $status = $LASTEXITCODE } finally { $stream.Dispose() }',
        'exit $status',
      ].join('\n');
      const result = runProcess(
        [
          '--input-type=module',
          '-e',
          'import{spawnSync}from"node:child_process";const result=spawnSync(process.argv[1],["-NoProfile","-NonInteractive","-Command",process.argv[2]],{stdio:"inherit",timeout:10000,windowsHide:true,env:{...process.env,LOOM_LOCKED_SKILL:process.argv[3],LOOM_LIST_ENTRY:process.argv[4],LOOM_LIST_NODE:process.execPath}});if(result.error)throw result.error;process.exitCode=result.status??1;',
          powershell,
          script,
          locked,
          entry,
        ],
        directory,
        1
      );
      expect(result.stderr).toBe('');
      expect(JSON.parse(result.stdout)).toMatchObject({
        ok: false,
        skills: [{ name: 'neighbor', description: 'A readable neighbor.' }],
        errors: [{ code: 'SKILL_READ_FAILED', kind: 'skills', name: 'locked' }],
      });
      expect(readFileSync(locked, 'utf8')).toBe(before);
    }
  );
});
