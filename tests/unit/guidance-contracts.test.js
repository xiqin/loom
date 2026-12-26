import { afterEach, describe, expect, it } from 'vitest';
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import spawn from 'cross-spawn';
import yaml from 'js-yaml';
import { checkGuidance } from '../../scripts/check-guidance.mjs';
import { initProject } from '../../skills/loom-init-project/scripts/init-project.mjs';
import { put } from '../helpers/quality-project.js';

const root = fileURLToPath(new URL('../../', import.meta.url));
const temporary = [];
const links = [];
const env = {
  ...process.env,
  PATH: `${dirname(process.execPath)}${delimiter}${process.env.PATH || ''}`,
};
function directory() {
  const path = mkdtempSync(join(tmpdir(), 'loom-guidance-contract-'));
  temporary.push(path);
  return path;
}
function dependencyLink(dir) {
  const link = join(dir, 'node_modules');
  symlinkSync(join(root, 'node_modules'), link, process.platform === 'win32' ? 'junction' : 'dir');
  links.push(link);
}
afterEach(() => {
  for (const link of links.splice(0)) if (existsSync(link)) rmSync(link);
  for (const path of temporary.splice(0))
    rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function copySource(dir, names) {
  for (const name of names) cpSync(join(root, name), join(dir, name), { recursive: true });
}
function guidanceFixture() {
  const dir = directory();
  copySource(dir, ['config', 'templates', 'skills', 'README.md', 'package.json']);
  return dir;
}
function bytesInventory(dir) {
  const rows = [];
  const visit = (path, prefix = '') => {
    for (const entry of readdirSync(path, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name)
    )) {
      const file = join(path, entry.name);
      const relative = `${prefix}${entry.name}`;
      if (entry.isDirectory()) visit(file, `${relative}/`);
      else {
        const bytes = entry.isSymbolicLink() ? readlinkSync(file) : readFileSync(file);
        rows.push([relative, createHash('sha256').update(bytes).digest('hex')]);
      }
    }
  };
  visit(dir);
  return rows;
}
function changeJSON(dir, file, action) {
  const value = JSON.parse(readFileSync(join(dir, file), 'utf8'));
  action(value);
  put(dir, file, value);
}

describe('read-only public guidance checks', () => {
  it('checks real source contracts without writing artifacts or claiming agent behavior', () => {
    const dir = guidanceFixture();
    const before = bytesInventory(dir);
    expect(checkGuidance(dir)).toMatchObject({
      ok: true,
      errors: [],
      review_dimensions: 7,
      semantic_verification: 'not_performed',
    });
    expect(bytesInventory(dir)).toEqual(before);
    expect(existsSync(join(dir, '.loom'))).toBe(false);
  });

  it.each([
    [
      'old dimension count',
      (dir) =>
        changeJSON(dir, 'config/review.schema.json', (value) => {
          value.dimensions.pop();
          value.qualityReview.dimensions.pop();
        }),
    ],
    [
      'unknown severity',
      (dir) =>
        changeJSON(dir, 'config/review.schema.json', (value) => {
          value.dimensions[0].defaultSeverity = 'UNKNOWN';
        }),
    ],
    [
      'oversized persistent entry',
      (dir) =>
        put(
          dir,
          'templates/agents.md',
          `${readFileSync(join(dir, 'templates/agents.md'))}\n${'extra\n'.repeat(81)}`
        ),
    ],
    [
      'missing entry reference',
      (dir) =>
        put(
          dir,
          'templates/agents.md',
          readFileSync(join(dir, 'templates/agents.md'), 'utf8').replace(
            '.loom/contexts/agent-workflow.md',
            'removed'
          )
        ),
    ],
    ['missing guide file', (dir) => rmSync(join(dir, 'templates/agent-workflow.md'))],
    [
      'missing guide declaration',
      (dir) =>
        changeJSON(dir, 'config/templates.schema.json', (value) => {
          value.templates = value.templates.filter((record) => record.id !== 'agent-workflow');
        }),
    ],
    [
      'wrong guide destination',
      (dir) =>
        changeJSON(dir, 'config/templates.schema.json', (value) => {
          value.templates.find((record) => record.id === 'agent-workflow').outputPath = 'wrong.md';
        }),
    ],
    [
      'missing packaged templates',
      (dir) =>
        changeJSON(dir, 'package.json', (value) => {
          value.files = value.files.filter((file) => file !== 'templates/');
        }),
    ],
    [
      'stale summary',
      (dir) =>
        put(
          dir,
          'README.md',
          readFileSync(join(dir, 'README.md'), 'utf8').replace(
            '### 7 维审查',
            '### Obsolete summary'
          )
        ),
    ],
    [
      'missing summary markers',
      (dir) =>
        put(
          dir,
          'README.md',
          readFileSync(join(dir, 'README.md'), 'utf8').replace(
            '<!-- /loom:generate:review-summary -->',
            ''
          )
        ),
    ],
    [
      'duplicate summary markers',
      (dir) =>
        put(
          dir,
          'README.md',
          `${readFileSync(join(dir, 'README.md'))}\n<!-- loom:generate:review-summary -->`
        ),
    ],
    [
      'stale full reviewer',
      (dir) =>
        put(
          dir,
          'skills/loom-subagent-driven-development/combined-reviewer-prompt.md',
          readFileSync(
            join(dir, 'skills/loom-subagent-driven-development/combined-reviewer-prompt.md'),
            'utf8'
          ).replace('review-dimension:complexity-necessity', 'obsolete')
        ),
    ],
    [
      'stale shared rule',
      (dir) =>
        put(
          dir,
          'skills/loom-systematic-debugging/SKILL.md',
          readFileSync(join(dir, 'skills/loom-systematic-debugging/SKILL.md'), 'utf8').replace(
            '**独立失败信号与实现顺序**',
            '**Old rule**'
          )
        ),
    ],
    [
      'missing shared policy',
      (dir) =>
        changeJSON(dir, 'config/shared-rules.json', (value) => {
          value.rules = value.rules.filter((rule) => rule.id !== 'independent-failure-signal');
        }),
    ],
    [
      'unsafe shared target',
      (dir) =>
        changeJSON(dir, 'config/shared-rules.json', (value) => {
          value.rules[0].injectTo = ['../outside'];
        }),
    ],
    [
      'fabricated success statistic',
      (dir) =>
        put(
          dir,
          'skills/loom-systematic-debugging/SKILL.md',
          `${readFileSync(join(dir, 'skills/loom-systematic-debugging/SKILL.md'))}\n首次修复率约 95%\n`
        ),
    ],
  ])('rejects %s without mutating the supplied project', (_label, change) => {
    const dir = guidanceFixture();
    change(dir);
    const before = bytesInventory(dir);
    const result = checkGuidance(dir);
    expect(result.ok, JSON.stringify(result)).toBe(false);
    expect(result.errors.length).toBeGreaterThan(0);
    expect(bytesInventory(dir)).toEqual(before);
  });

  it('does not follow a junction at an input guide path', () => {
    const dir = guidanceFixture();
    const link = join(dir, 'templates/agent-workflow.md');
    rmSync(link);
    put(dir, 'other/sentinel.txt', 'Unchanged\n');
    symlinkSync(join(dir, 'other'), link, process.platform === 'win32' ? 'junction' : 'dir');
    try {
      expect(checkGuidance(dir)).toMatchObject({
        ok: false,
        errors: [expect.stringContaining('symlink')],
      });
      expect(readFileSync(join(dir, 'other/sentinel.txt'), 'utf8')).toBe('Unchanged\n');
    } finally {
      rmSync(link);
    }
  });

  it('reports success and failure through the actual CLI exit code', () => {
    const dir = guidanceFixture();
    const command = join(root, 'scripts/check-guidance.mjs');
    const run = () =>
      spawnSync(process.execPath, [command, '--cwd', dir], { encoding: 'utf8', windowsHide: true });
    expect(run().status).toBe(0);
    put(dir, 'templates/agents.md', 'Missing constraints\n');
    const rejected = run();
    expect(rejected.status).toBe(1);
    expect(JSON.parse(rejected.stdout).ok).toBe(false);
  });
});

describe('capability evidence shared guidance generation', () => {
  const targets = [
    'skills/loom-test-after-implementation/SKILL.md',
    'skills/loom-verification-before-completion/SKILL.md',
  ];
  const open = '<!-- loom:generate:rule:capability-evidence -->';
  const close = '<!-- /loom:generate:rule:capability-evidence -->';
  const body = (text) => text.slice(text.indexOf(open) + open.length, text.indexOf(close)).trim();

  it('distributes source changes only to both consumers and is read-only in check mode', () => {
    const dir = guidanceFixture();
    copySource(dir, ['scripts']);
    const rules = JSON.parse(readFileSync(join(dir, 'config/shared-rules.json'), 'utf8'));
    const rule = rules.rules.find((record) => record.id === 'capability-evidence');
    expect(rule.injectTo.map((name) => `skills/${name}/SKILL.md`).sort()).toEqual(
      [...targets].sort()
    );
    const original = Object.fromEntries(
      targets.map((file) => [file, readFileSync(join(dir, file), 'utf8')])
    );
    for (const file of targets)
      expect(body(original[file])).toBe(`**${rule.heading}**\n\n${rule.content}`);
    rule.content += '\n\nTemporary source revision for generation verification.';
    put(dir, 'config/shared-rules.json', rules);
    const before = bytesInventory(dir);
    const run = (...args) =>
      spawnSync(process.execPath, [join(dir, 'scripts/generate-shared-rules.mjs'), ...args], {
        cwd: dir,
        encoding: 'utf8',
        windowsHide: true,
      });
    expect(run('--check').status).toBe(1);
    expect(bytesInventory(dir)).toEqual(before);
    const generated = run();
    expect(generated.status, `${generated.stdout}\n${generated.stderr}`).toBe(0);
    for (const file of targets) {
      const text = readFileSync(join(dir, file), 'utf8');
      expect(text).toBe(
        original[file].replace(
          `${open}\n${body(original[file])}\n${close}`,
          `${open}\n**${rule.heading}**\n\n${rule.content}\n${close}`
        )
      );
    }
    expect(bytesInventory(dir).filter(([file]) => !targets.includes(file))).toEqual(
      before.filter(([file]) => !targets.includes(file))
    );
    expect(checkGuidance(dir)).toMatchObject({
      ok: true,
      semantic_verification: 'not_performed',
    });
    const after = bytesInventory(dir);
    expect(run().status).toBe(0);
    expect(run('--check').status).toBe(0);
    expect(bytesInventory(dir)).toEqual(after);
  });

  for (const file of targets) {
    it.each(['changed', 'missing', 'duplicate'])(
      `rejects a %s capability block in ${file} without changing files`,
      (change) => {
        const dir = guidanceFixture();
        const text = readFileSync(join(dir, file), 'utf8');
        const changed =
          change === 'changed'
            ? text.replace(body(text), 'Stale generated evidence guidance')
            : change === 'missing'
              ? text.slice(0, text.indexOf(open)) + text.slice(text.indexOf(close) + close.length)
              : `${text}\n${open}\n`;
        put(dir, file, changed);
        const before = bytesInventory(dir);
        expect(checkGuidance(dir)).toMatchObject({
          ok: false,
          errors: [expect.stringContaining(change === 'changed' ? file : open)],
        });
        expect(bytesInventory(dir)).toEqual(before);
      }
    );
  }
});

describe('actual compact entry and reference distribution', () => {
  function consumer() {
    const dir = directory();
    put(dir, 'package.json', {
      name: 'guidance-consumer',
      description: 'Temporary consumer',
      scripts: { test: 'node --test' },
    });
    return dir;
  }

  it.each([['dev'], ['pm'], ['pm', 'dev']])(
    'distributes a real on-demand guide and short host entries for roles %j',
    (...roles) => {
      const dir = consumer();
      initProject({
        cwd: dir,
        roles,
        graphBackend: 'none',
        tools: ['codex', 'claude-code', 'cursor', 'copilot', 'opencode'],
      });
      const entry = readFileSync(join(dir, 'AGENTS.md'), 'utf8');
      const guide = readFileSync(join(dir, '.loom/contexts/agent-workflow.md'), 'utf8');
      expect(guide).toBe(readFileSync(join(root, 'templates/agent-workflow.md'), 'utf8'));
      expect(entry).toContain('.loom/contexts/agent-workflow.md');
      expect(readFileSync(join(dir, 'CLAUDE.md'), 'utf8')).toBe('@AGENTS.md\n');
      for (const file of [
        'AGENTS.md',
        '.cursor/rules/loom.mdc',
        '.github/copilot-instructions.md',
      ]) {
        const content = readFileSync(join(dir, file), 'utf8');
        expect(content.trimEnd().split('\n').length).toBeLessThanOrEqual(80);
        expect(content).not.toMatch(/\{\{[A-Z0-9_]+\}\}/);
      }
      if (!roles.includes('dev'))
        expect(existsSync(join(dir, '.loom/rules/constitution.md'))).toBe(false);
    }
  );

  it('preserves customized entries and workflow references unless force is explicit', () => {
    const dir = consumer();
    const options = { cwd: dir, tools: ['codex'], graphBackend: 'none' };
    initProject(options);
    put(dir, 'AGENTS.md', '# My custom entry\n');
    put(dir, '.loom/contexts/agent-workflow.md', '# My custom guide\n');
    initProject(options);
    expect(readFileSync(join(dir, 'AGENTS.md'), 'utf8')).toBe('# My custom entry\n');
    expect(readFileSync(join(dir, '.loom/contexts/agent-workflow.md'), 'utf8')).toBe(
      '# My custom guide\n'
    );
    initProject({ ...options, force: true });
    expect(readFileSync(join(dir, 'AGENTS.md'), 'utf8')).toContain(
      '.loom/contexts/agent-workflow.md'
    );
    expect(readFileSync(join(dir, '.loom/contexts/agent-workflow.md'), 'utf8')).toContain(
      '阶段压缩可选'
    );
  });

  it('supplies the bundled guide for an older custom template set', () => {
    const dir = consumer();
    const legacy = join(directory(), 'templates');
    cpSync(join(root, 'templates'), legacy, { recursive: true });
    rmSync(join(legacy, 'agent-workflow.md'));
    initProject({ cwd: dir, tools: ['codex'], graphBackend: 'none', templateDir: legacy });
    expect(readFileSync(join(dir, '.loom/contexts/agent-workflow.md'), 'utf8')).toBe(
      readFileSync(join(root, 'templates/agent-workflow.md'), 'utf8')
    );
  });

  it('generates the short entry and real guide through the existing init CLI', () => {
    const dir = consumer();
    const result = spawnSync(
      process.execPath,
      [join(root, 'bin/loom.js'), 'init-project', '--cwd', dir, '--tools', 'codex'],
      { encoding: 'utf8', windowsHide: true }
    );
    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(join(dir, 'AGENTS.md'), 'utf8')).toContain(
      '.loom/contexts/agent-workflow.md'
    );
    expect(existsSync(join(dir, '.loom/contexts/agent-workflow.md'))).toBe(true);
  });

  it('includes all actual initialization templates in the real npm package manifest', () => {
    const args = ['pack', '--dry-run', '--ignore-scripts', '--json', '--cache', directory()];
    const result = spawn.sync('npm', args, {
      cwd: root,
      encoding: 'utf8',
      windowsHide: true,
      shell: false,
      env,
    });
    expect(result.status, result.stderr).toBe(0);
    const [pkg] = JSON.parse(result.stdout);
    const files = pkg.files.map((file) => file.path);
    for (const file of [
      'agents.md',
      'agent-workflow.md',
      'constitution.md',
      'workflow.yaml',
      'memory.md',
      'product.md',
    ])
      expect(files).toContain(`templates/${file}`);
    expect(files.filter((file) => /^(?:specs|outputs|coverage|tests|\.loom)\//.test(file))).toEqual(
      []
    );
  }, 30000);

  it('executes guidance checks through the quality command used by CI', () => {
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
    const ci = yaml.load(readFileSync(join(root, '.github/workflows/ci.yml'), 'utf8'));
    expect(pkg.scripts['check:guidance']).toBe('node scripts/check-guidance.mjs');
    expect(pkg.scripts.quality).toContain('npm run check:guidance');
    expect(ci.jobs.test.steps.some((step) => step.run === 'npm run quality')).toBe(true);
  });
});

describe('actual incremental generation input inventory', () => {
  it.each([true, false])(
    'regenerates changed real input bytes in %s Git discovery mode',
    (git) => {
      const dir = directory();
      copySource(dir, [
        'scripts',
        'config',
        'skills',
        'README.md',
        'LOOM.md',
        'package.json',
        '.claude-plugin',
      ]);
      dependencyLink(dir);
      if (git) execFileSync('git', ['init', '--quiet'], { cwd: dir, windowsHide: true });
      const run = () =>
        spawnSync(process.execPath, [join(dir, 'scripts/generate-incremental.mjs')], {
          cwd: dir,
          encoding: 'utf8',
          windowsHide: true,
          env,
        });
      const first = run();
      expect(first.status, `${first.stdout}\n${first.stderr}`).toBe(0);
      const marker = 'Changed untracked review fact';
      changeJSON(dir, 'config/review.schema.json', (value) => {
        value.dimensions[0].checks[0] = marker;
      });
      const second = run();
      expect(second.status, `${second.stdout}\n${second.stderr}`).toBe(0);
      expect(readFileSync(join(dir, 'README.md'), 'utf8')).toContain(marker);
      expect(second.stdout).toMatch(/generate-review-summary — running/);
    },
    30000
  );
});
