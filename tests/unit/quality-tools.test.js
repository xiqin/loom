import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { lintWithBaseline } from '../../scripts/check-lint.mjs';
import { checkFormatting } from '../../scripts/check-format.mjs';
import { inspectDependencies } from '../../scripts/check-dependencies.mjs';
import { verificationProject } from '../helpers/verification-project.js';
import { put } from '../helpers/quality-project.js';

const roots = [];
const repoConfig = new URL('../../eslint.config.js', import.meta.url).href;
function project() {
  const p = verificationProject();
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

describe('real repository tooling rejects concrete negative fixtures', () => {
  function lintProject() {
    const p = project();
    put(p.root, 'package.json', { type: 'module' });
    put(p.root, 'eslint.config.js', `export { default } from ${JSON.stringify(repoConfig)};\n`);
    for (const dir of ['src', 'bin', 'hooks', 'scripts', 'tests'])
      put(p.root, `${dir}/clean.js`, 'export const value = 1;\n');
    put(p.root, 'plugin.mjs', 'export const plugin = 1;\n');
    return { ...p, baselineFile: 'lint-baseline.json' };
  }

  it('keeps reviewed historical lint debt visible only while its file and diagnostics remain unchanged', async () => {
    const p = lintProject();
    put(p.root, 'src/old.js', 'const unused = 1;\n');
    expect((await lintWithBaseline({ ...p, writeBaseline: true })).existing_diagnostics).toBe(1);
    expect(await lintWithBaseline(p)).toMatchObject({ ok: true, existing_diagnostics: 1 });
    put(p.root, 'src/old.js', 'const unused = 1;\n// Changed file\n');
    expect(await lintWithBaseline(p)).toMatchObject({
      ok: false,
      new_diagnostics: [expect.objectContaining({ file: 'src/old.js' })],
    });
  });

  it('rejects a new diagnostic outside the historical baseline', async () => {
    const p = lintProject();
    await lintWithBaseline({ ...p, writeBaseline: true });
    put(p.root, 'src/new.js', 'missingValue();\n');
    expect((await lintWithBaseline(p)).ok).toBe(false);
  });

  it('never grandfathers faulty new quality implementation into existing debt', async () => {
    const p = lintProject();
    put(p.root, 'src/core/quality-invalid.js', 'const unused = 1;\n');
    await expect(lintWithBaseline({ ...p, writeBaseline: true })).rejects.toThrow(
      /cannot be grandfathered/
    );
  });

  it('rejects formatter drift without rewriting the file or adopting unrelated files', async () => {
    const p = project();
    put(p.root, 'config/quality-adoption.json', { schema_version: 1, format_files: ['source.js'] });
    put(p.root, 'source.js', 'export const value={a:1}\n');
    const bytes = readFileSync(join(p.root, 'source.js'));
    expect(await checkFormatting(p.root)).toMatchObject({
      ok: false,
      checked: 1,
      unformatted: ['source.js'],
    });
    expect(readFileSync(join(p.root, 'source.js')).equals(bytes)).toBe(true);
    put(p.root, 'source.js', 'export const value = { a: 1 };\n');
    expect((await checkFormatting(p.root)).ok).toBe(true);
  });

  it('rejects a real strict JSDoc type mismatch through the TypeScript CLI', () => {
    const p = project();
    const compiler = fileURLToPath(
      new URL('../../node_modules/typescript/bin/tsc', import.meta.url)
    );
    put(
      p.root,
      'source.js',
      '// @ts-check\n/** @type {number} */\nexport const value = "wrong";\n'
    );
    put(p.root, 'tsconfig.json', {
      compilerOptions: { allowJs: true, checkJs: true, strict: true, noEmit: true, types: [] },
      files: ['source.js'],
    });
    const rejected = spawnSync(process.execPath, [compiler, '-p', join(p.root, 'tsconfig.json')], {
      encoding: 'utf8',
      windowsHide: true,
    });
    expect(rejected.status).not.toBe(0);
    expect(rejected.stdout).toContain('not assignable to type');
    put(p.root, 'source.js', '// @ts-check\n/** @type {number} */\nexport const value = 1;\n');
    expect(() =>
      execFileSync(process.execPath, [compiler, '-p', join(p.root, 'tsconfig.json')], {
        windowsHide: true,
      })
    ).not.toThrow();
  }, 15000);

  function architectureProject() {
    const p = project();
    put(p.root, 'config/architecture-policy.json', {
      schema_version: 1,
      roots: ['src/'],
      forbidden: [{ from: 'src/core/', to: 'src/commands/' }],
      allowed_edges: [],
      allowed_dynamic: [],
    });
    return p;
  }

  it('rejects a static forbidden dependency parsed from an export declaration', () => {
    const p = architectureProject();
    put(p.root, 'src/core/a.js', 'export { value } from "../commands/b.js";\n');
    put(p.root, 'src/commands/b.js', 'export const value = 1;\n');
    expect(inspectDependencies(p.root)).toMatchObject({
      ok: false,
      forbidden: [{ from: 'src/core/a.js', to: 'src/commands/b.js' }],
    });
  });

  it('detects a cycle spanning real ES module files', () => {
    const p = architectureProject();
    put(p.root, 'src/a.js', 'import "./b.js";\n');
    put(p.root, 'src/b.js', 'import "./a.js";\n');
    expect(inspectDependencies(p.root)).toMatchObject({
      ok: false,
      cycles: [['src/a.js', 'src/b.js', 'src/a.js']],
    });
  });

  it('rejects an imported ignored code file instead of silently losing its dependency edge', () => {
    const p = architectureProject();
    put(p.root, 'src/a.js', 'import "../ignored/b.js";\n');
    put(p.root, 'ignored/b.js', 'export const value = 1;\n');
    expect(inspectDependencies(p.root)).toMatchObject({
      ok: false,
      invalid: [
        expect.objectContaining({ error: expect.stringContaining('outside scanned policy roots') }),
      ],
    });
  });

  it('rejects unreviewed runtime imports instead of silently dropping them', () => {
    const p = architectureProject();
    put(p.root, 'src/a.js', 'export const load = name => import(name);\n');
    expect(inspectDependencies(p.root)).toMatchObject({
      ok: false,
      unknown_dynamic: [expect.objectContaining({ file: 'src/a.js' })],
    });
  });

  it('reports syntax errors and missing imports as failed analysis', () => {
    const p = architectureProject();
    put(p.root, 'src/a.js', 'import "./missing.js";\nexport const = ;\n');
    expect(inspectDependencies(p.root)).toMatchObject({
      ok: false,
      invalid: expect.arrayContaining([
        expect.objectContaining({ file: 'src/a.js', error: expect.stringContaining('Unresolved') }),
      ]),
    });
  });

  it('does not treat import-like comments and strings as module dependencies', () => {
    const p = architectureProject();
    put(
      p.root,
      'src/a.js',
      '// import "./missing.js";\nexport const text = \'require("./missing.js")\';\n'
    );
    expect(inspectDependencies(p.root)).toMatchObject({
      ok: true,
      invalid: [],
      forbidden: [],
      cycles: [],
    });
  });
});
