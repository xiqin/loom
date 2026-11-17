import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, readFileSync, rmSync, symlinkSync, truncateSync } from 'node:fs';
import { join } from 'node:path';
import {
  discoverQualityTools,
  loadQualityProfile,
  readQualityInputs,
} from '../../src/core/quality-profile.js';
import { bindQualityProfile } from '../../src/core/quality-runner.js';
import { captureCodeSnapshot } from '../../src/core/code-snapshot.js';
import { SpecLock } from '../../src/core/lock.js';
import { put, qualityProject } from '../helpers/quality-project.js';

const roots = [];
function project() {
  const p = qualityProject();
  roots.push(p.root);
  return p;
}
afterEach(() =>
  roots
    .splice(0)
    .forEach((root) =>
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    )
);

describe('read-only quality discovery and declarations', () => {
  it('reports existing tools without importing configs, installing tools or initializing .loom', () => {
    const p = project();
    put(p.root, 'eslint.config.js', 'throw new Error("must not import");\n');
    put(p.root, 'package.json', { scripts: { test: 'node --test' } });
    const result = discoverQualityTools(p.root);
    expect(result).toMatchObject({
      executed: false,
      installed: false,
      scripts: { test: 'node --test' },
    });
    expect(result.files).toEqual([expect.objectContaining({ path: 'eslint.config.js' })]);
    expect(existsSync(join(p.root, '.loom'))).toBe(false);
    expect(existsSync(join(p.root, 'node_modules'))).toBe(false);
  });

  it('loads real rule sources, configs, examples and explicit missing-capability reasons', () => {
    const p = project();
    expect(loadQualityProfile(p.root, p.profileFile)).toMatchObject({
      profile: p.profile,
      inputs: {
        assurance: 'declared-project-inputs-not-authenticated-approval',
        files: {
          'source.js': expect.stringMatching(/^[a-f0-9]{64}$/),
          'tool.json': expect.any(String),
        },
      },
    });
  });

  it.each([
    [
      'schema version',
      (p) => {
        p.profile.schema_version = 2;
      },
    ],
    [
      'unknown field',
      (p) => {
        p.profile.auto_install = true;
      },
    ],
    [
      'absent category',
      (p) => {
        p.profile.not_applicable.pop();
      },
    ],
    [
      'duplicate check',
      (p) => {
        p.profile.checks.push(p.profile.checks[0]);
      },
    ],
    [
      'duplicate execution with a different check ID',
      (p) => {
        p.profile.checks.push({ ...p.profile.checks[0], id: 'duplicate' });
      },
    ],
    [
      'duplicate rule',
      (p) => {
        p.profile.rules.push(p.profile.rules[0]);
      },
    ],
    [
      'overlapping category',
      (p) => {
        p.profile.not_applicable.push({ category: 'test', reason: 'No.' });
      },
    ],
    [
      'blank command',
      (p) => {
        p.profile.checks[0].command = ' ';
      },
    ],
    [
      'newline command',
      (p) => {
        p.profile.checks[0].command = 'node\nexit';
      },
    ],
    [
      'unknown check',
      (p) => {
        p.profile.rules[0].check_id = 'missing';
      },
    ],
    [
      'machine-only rules',
      (p) => {
        p.profile.rules.pop();
      },
    ],
    [
      'machine human check',
      (p) => {
        p.profile.rules[1].check_id = 'test';
      },
    ],
    [
      'duplicate example',
      (p) => {
        p.profile.examples[1] = p.profile.examples[0];
      },
    ],
    [
      'unknown example rule',
      (p) => {
        p.profile.examples[0].rule_ids = ['unknown'];
      },
    ],
    [
      'one example',
      (p) => {
        p.profile.examples.pop();
      },
    ],
    [
      'missing config',
      (p) => {
        p.profile.config_files = ['missing.json'];
      },
    ],
    [
      'directory used as config',
      (p) => {
        p.profile.config_files = ['config'];
      },
    ],
    [
      'parent scope',
      (p) => {
        p.profile.scope = ['../outside'];
      },
    ],
    [
      'Git scope',
      (p) => {
        p.profile.scope = ['.git'];
      },
    ],
    [
      'nested dependency scope',
      (p) => {
        p.profile.scope = ['app/node_modules'];
      },
    ],
    [
      'runtime scope',
      (p) => {
        p.profile.scope = ['specs/feature'];
      },
    ],
    [
      'mutable state scope',
      (p) => {
        p.profile.scope = ['.loom'];
      },
    ],
    [
      'Windows alias',
      (p) => {
        p.profile.scope = ['CON.txt'];
      },
    ],
  ])('rejects %s before any commands execute', (_name, change) => {
    const p = project();
    change(p);
    p.save();
    expect(() => loadQualityProfile(p.root, p.profileFile)).toThrow();
    expect(existsSync(join(p.specDir, 'receipts'))).toBe(false);
  });

  it('rejects a junction in a code scope without following it', () => {
    const p = project();
    put(p.root, 'actual/source.js', 'export const value = 3;\n');
    symlinkSync(
      join(p.root, 'actual'),
      join(p.root, 'linked'),
      process.platform === 'win32' ? 'junction' : 'dir'
    );
    p.profile.scope = ['linked'];
    p.save();
    try {
      expect(() => loadQualityProfile(p.root, p.profileFile)).toThrow(/symlink/);
    } finally {
      rmSync(join(p.root, 'linked'));
    }
  });

  it('rejects an empty golden example instead of treating path existence as useful guidance', () => {
    const p = project();
    put(p.root, 'example.js', ' \n');
    expect(() => loadQualityProfile(p.root, p.profileFile)).toThrow(/actual content/);
  });
});

describe('explicit quality binding and snapshot facts', () => {
  it('rejects an unsupported persisted binding instead of silently upgrading it', () => {
    const p = project();
    put(p.specDir, 'quality-inputs.json', { schema_version: 2, profile_file: p.profileFile });
    expect(() => readQualityInputs(p.root, p.specDir)).toThrow(/Unsupported or malformed/);
  });

  it('rejects a junction at the binding path without overwriting its destination', () => {
    const p = project();
    put(p.root, 'target/untouched.txt', 'Original\n');
    const link = join(p.specDir, 'quality-inputs.json');
    symlinkSync(join(p.root, 'target'), link, process.platform === 'win32' ? 'junction' : 'dir');
    try {
      expect(() => readQualityInputs(p.root, p.specDir)).toThrow(/symlink/);
      expect(() => bindQualityProfile({ ...p, replace: true })).toThrow(/regular file/);
      expect(readFileSync(join(p.root, 'target/untouched.txt'), 'utf8')).toBe('Original\n');
    } finally {
      rmSync(link);
    }
  });

  it('bounds recursive scope discovery before creating a binding', () => {
    const p = project();
    for (let index = 0; index < 5001; index++) put(p.root, `bulk/${index}.js`, '');
    p.profile.scope = ['bulk'];
    p.save();
    expect(() => bindQualityProfile(p)).toThrow(/5000 files/);
    expect(existsSync(join(p.specDir, 'quality-inputs.json'))).toBe(false);
  }, 20000);

  it('requires explicit replacement and never changes an existing binding on failure', () => {
    const p = project();
    const bound = bindQualityProfile(p);
    const bytes = readFileSync(bound.path);
    expect(() => bindQualityProfile(p)).toThrow();
    expect(readFileSync(bound.path).equals(bytes)).toBe(true);
    expect(bindQualityProfile({ ...p, replace: true }).ok).toBe(true);
    expect(readQualityInputs(p.root, p.specDir).binding_sha256).toBe(bound.binding_sha256);
  });

  it.each(['source.js', 'tool.json', 'rules.md', 'example.js'])(
    'rejects changed bound bytes in %s',
    (file) => {
      const p = project();
      bindQualityProfile(p);
      put(p.root, file, 'Changed input.\n');
      expect(() => readQualityInputs(p.root, p.specDir)).toThrow(/rebind/);
    }
  );

  it('includes Git-ignored scope files and detects newly added ignored files', () => {
    const p = project();
    put(p.root, 'ignored/settings.js', 'export const value = 1;\n');
    p.profile.scope.push('ignored');
    p.save();
    bindQualityProfile(p);
    expect(readQualityInputs(p.root, p.specDir).inputs.files['ignored/settings.js']).toMatch(
      /^[a-f0-9]{64}$/
    );
    const before = captureCodeSnapshot(p.root, { specDir: p.specDir });
    put(p.root, 'ignored/extra.js', 'export const value = 2;\n');
    expect(() => readQualityInputs(p.root, p.specDir)).toThrow(/rebind/);
    bindQualityProfile({ ...p, replace: true });
    const after = captureCodeSnapshot(p.root, { specDir: p.specDir });
    expect(after.sha256).not.toBe(before.sha256);
    expect(after.file_count).toBe(before.file_count);
  });

  it('rejects removed scope files instead of retaining prior hashes', () => {
    const p = project();
    bindQualityProfile(p);
    rmSync(join(p.root, 'source.js'));
    expect(() => readQualityInputs(p.root, p.specDir)).toThrow();
  });

  it('serializes binding writes with the real spec lock', () => {
    const p = project();
    const lock = new SpecLock(p.specDir);
    expect(lock.acquire().acquired).toBe(true);
    try {
      expect(() => bindQualityProfile(p)).toThrow(/locked/);
    } finally {
      lock.release();
    }
    expect(existsSync(join(p.specDir, 'quality-inputs.json'))).toBe(false);
  });

  it('rejects oversized input bytes before hashing them into an approved binding', () => {
    const p = project();
    put(p.root, 'large.js', '');
    truncateSync(join(p.root, 'large.js'), 64 * 1024 * 1024 + 1);
    p.profile.scope = ['large.js'];
    p.save();
    expect(() => bindQualityProfile(p)).toThrow(/64 MiB/);
    expect(existsSync(join(p.specDir, 'quality-inputs.json'))).toBe(false);
  });
});

describe('human exceptions are explicit facts, not machine waivers', () => {
  function exception(p, patch = {}) {
    p.profile.exceptions = [{ rule_id: 'maintainability', file: 'exception.json' }];
    put(p.root, 'exception.json', {
      schema_version: 1,
      rule_id: 'maintainability',
      decision: 'approved',
      approved_by: 'maintainer',
      reason: 'Preserve an existing compatibility name.',
      scope: ['source.js'],
      expires_at: '2099-01-01T00:00:00.000Z',
      ...patch,
    });
    p.save();
  }
  it('binds an unexpired human decision without asserting authenticated approval', () => {
    const p = project();
    exception(p);
    bindQualityProfile(p);
    expect(readQualityInputs(p.root, p.specDir).inputs.files['exception.json']).toMatch(
      /^[a-f0-9]{64}$/
    );
  });
  it.each([
    { decision: 'proposed' },
    { approved_by: ' ' },
    { reason: '' },
    { scope: [] },
    { scope: ['../outside'] },
    { expires_at: '2000-01-01' },
    { expires_at: 'invalid' },
  ])('rejects an invalid exception %j', (patch) => {
    const p = project();
    exception(p, patch);
    expect(() => loadQualityProfile(p.root, p.profileFile)).toThrow();
  });
  it('does not allow an exception to waive a machine check', () => {
    const p = project();
    exception(p);
    p.profile.exceptions[0].rule_id = 'behavior';
    p.save();
    expect(() => loadQualityProfile(p.root, p.profileFile)).toThrow(/cannot waive machine/);
  });
});
