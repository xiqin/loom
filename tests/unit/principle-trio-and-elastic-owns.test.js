import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Ajv } from 'ajv';
import yaml from 'js-yaml';
import { initProject } from '../../skills/loom-init-project/scripts/init-project.mjs';
import { DOC_KEYS, loadContextIndex, resolveDocPath } from '../../src/core/context-index.js';
import { resolveElasticOwns, validateModelPolicy } from '../../src/core/model-policy.js';
import {
  captureOwnershipBase,
  captureTaskBaseline,
  validateOwnership,
  validateTaskOwnership,
} from '../../src/core/ownership.js';
import { PipelineEngine } from '../../src/core/pipeline-engine.js';

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const TEMPLATE_DIR = join(REPO_ROOT, 'templates');
const tempDirs = [];

function makeTempDir(prefix = 'loom-evolution-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function initGitRepo(root) {
  execFileSync('git', ['init', '-q'], { cwd: root, windowsHide: true });
  execFileSync('git', ['-c', 'user.email=test@example.com', '-c', 'user.name=test', 'add', '.'], {
    cwd: root,
    windowsHide: true,
  });
  execFileSync(
    'git',
    ['-c', 'user.email=test@example.com', '-c', 'user.name=test', 'commit', '-qm', 'init'],
    { cwd: root, windowsHide: true }
  );
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

describe('Principle document trio (product / design / security)', () => {
  it('generates rendered product.md, design.md, and bidirectional security.md for dev role and exposes them in ContextIndex & doctor', () => {
    const dir = makeTempDir('loom-trio-dev-');
    writeFileSync(
      join(dir, 'package.json'),
      JSON.stringify({ name: 'trio-app', description: 'Trio test app' })
    );

    initProject({ cwd: dir, templateDir: TEMPLATE_DIR, tools: ['codex'] });

    for (const ruleFile of ['product.md', 'design.md', 'security.md', 'constitution.md']) {
      const fullPath = join(dir, '.loom', 'rules', ruleFile);
      expect(existsSync(fullPath), ruleFile).toBe(true);
      expect(readFileSync(fullPath, 'utf8'), ruleFile).not.toMatch(/\{\{[A-Z0-9_]+\}\}/);
    }

    const securityText = readFileSync(join(dir, '.loom', 'rules', 'security.md'), 'utf8');
    expect(securityText).toContain('防漏防');
    expect(securityText).toContain('防过度保守');

    // ContextIndex supports progressive L0/L1 disclosure for all three principle docs.
    expect(DOC_KEYS).toEqual(expect.arrayContaining(['product', 'design', 'security']));
    for (const key of ['product', 'design', 'security']) {
      expect(resolveDocPath(join(dir, '.loom'), key)).toMatch(new RegExp(`${key}\\.md$`));
      const idx = loadContextIndex(join(dir, '.loom'), key);
      expect(idx).not.toBeNull();
      expect(idx.outline().section_count).toBeGreaterThanOrEqual(3);
    }

    const docRun = spawnSync(
      process.execPath,
      [join(REPO_ROOT, 'bin/loom.js'), 'doctor', '--cwd', dir, '--json'],
      { encoding: 'utf8', windowsHide: true }
    );
    expect(docRun.status, docRun.stderr).toBe(0);
    const doctorJson = JSON.parse(docRun.stdout);
    expect(doctorJson.project.health.principles.product.status).toBe('ok');
    expect(doctorJson.project.health.principles.design.status).toBe('ok');
    expect(doctorJson.project.health.principles.security.status).toBe('ok');
  });

  it('preserves PM questionnaire placeholders in product.md when pm role is requested', () => {
    const dir = makeTempDir('loom-trio-pm-');
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'pm-app' }));

    initProject({ cwd: dir, templateDir: TEMPLATE_DIR, roles: ['pm'], tools: ['codex'] });

    const product = readFileSync(join(dir, '.loom', 'rules', 'product.md'), 'utf8');
    expect(product).toContain('{{PRODUCT_NAME}}');
    expect(existsSync(join(dir, '.loom', 'rules', 'design.md'))).toBe(true);
  });
});

describe('Strong-tier elastic_owns policy and single front gate', () => {
  it('validates elastic_owns in model-policy schema and defaults to true only for strong tier', () => {
    const schema = JSON.parse(
      readFileSync(join(REPO_ROOT, 'config/model-policy.schema.json'), 'utf8')
    );
    const ajv = new Ajv({ allErrors: true, strict: true });
    ajv.addKeyword('version');
    const validate = ajv.compile(schema);

    const policyInput = {
      unmapped: 'standard',
      models: [
        { match: 'mini-*', tier: 'light' },
        { match: 'mid-*', tier: 'standard' },
        { match: 'pro-*', tier: 'strong' },
      ],
      profiles: {
        strong: { elastic_owns: true },
        standard: { elastic_owns: false },
      },
    };
    expect(validate(policyInput)).toBe(true);
    const checked = validateModelPolicy(policyInput);
    expect(checked.ok).toBe(true);

    expect(
      resolveElasticOwns(checked.normalized, { modelIdentity: { model: 'pro-1', source: 'host' } })
    ).toMatchObject({
      enabled: true,
      tier: 'strong',
    });
    expect(
      resolveElasticOwns(checked.normalized, { modelIdentity: { model: 'mid-1', source: 'host' } })
    ).toMatchObject({
      enabled: false,
      tier: 'standard',
    });
    expect(
      resolveElasticOwns(checked.normalized, { modelIdentity: { model: 'mini-1', source: 'host' } })
    ).toMatchObject({
      enabled: false,
      tier: 'light',
    });

    // Reject non-boolean elastic_owns
    const invalid = { ...policyInput, profiles: { strong: { elastic_owns: 'yes' } } };
    expect(validate(invalid)).toBe(false);
    expect(validateModelPolicy(invalid).ok).toBe(false);
  });

  it('allows non-protected cross-file adjustments under elasticOwns while still blocking redline paths', () => {
    const root = makeTempDir('loom-elastic-owns-');
    mkdirSync(join(root, 'src'), { recursive: true });
    mkdirSync(join(root, '.loom'), { recursive: true });
    const specDir = join(root, 'specs', '2026-12-26+elastic');
    mkdirSync(join(specDir, 'tasks'), { recursive: true });
    writeFileSync(join(root, 'src', 'a.js'), 'export const a = 1;\n');
    writeFileSync(join(root, 'src', 'b.js'), 'export const b = 1;\n');
    writeFileSync(
      join(root, '.loom', 'policy.json'),
      JSON.stringify({ sensitivePaths: ['secrets/'] })
    );
    writeFileSync(join(specDir, 'spec.md'), '# Spec\nREQ-001: test\n');
    writeFileSync(
      join(specDir, 'tasks', 'T1.md'),
      '---\nowns: [src/a.js]\nreads: []\ndepends_on: []\nrequirements: [REQ-001]\nbehavior_ids: [REQ-001-B01]\ncomplexity: high\n---\n# T1\n'
    );
    initGitRepo(root);
    const baseCommit = captureOwnershipBase(root);
    const taskBaseline = captureTaskBaseline(root, { specDir });

    // Edit src/b.js (outside T1 owns, non-protected)
    writeFileSync(join(root, 'src', 'b.js'), 'export const b = 2;\n');

    // Strict mode blocks
    const strict = validateOwnership({
      projectRoot: root,
      specDir,
      baseCommit,
      elasticOwns: false,
    });
    expect(strict.ok).toBe(false);
    expect(strict.outside).toContain('src/b.js');

    // Elastic mode allows and audits src/b.js
    const elastic = validateOwnership({
      projectRoot: root,
      specDir,
      baseCommit,
      elasticOwns: true,
    });
    expect(elastic.ok).toBe(true);
    expect(elastic.elastic_expanded).toEqual(['src/b.js']);
    expect(elastic.warnings.length).toBeGreaterThan(0);

    const taskElastic = validateTaskOwnership({
      projectRoot: root,
      specDir,
      taskId: 'T1',
      baseline: taskBaseline,
      elasticOwns: true,
    });
    expect(taskElastic.ok).toBe(true);
    expect(taskElastic.elastic_expanded).toEqual(['src/b.js']);

    // Editing a protected redline file (.env or sensitivePaths or workflow.yaml) MUST still block even under elasticOwns
    writeFileSync(join(root, '.env.local'), 'SECRET=123\n');
    const redline = validateOwnership({
      projectRoot: root,
      specDir,
      baseCommit,
      elasticOwns: true,
    });
    expect(redline.ok).toBe(false);
    expect(redline.outside).toContain('.env.local');
    expect(redline.errors.join(' ')).toContain('protected redline');
  });

  it('uses strong-tier elastic_owns inside PipelineEngine diff-within-ownership validator', () => {
    const root = makeTempDir('loom-engine-elastic-');
    mkdirSync(join(root, '.loom'), { recursive: true });
    mkdirSync(join(root, 'src'), { recursive: true });
    const specDir = join(root, 'specs', '2026-12-26+strong-run');
    mkdirSync(join(specDir, 'tasks'), { recursive: true });

    const workflow = {
      defaults: { pipeline_type: 'custom' },
      model_policy: {
        unmapped: 'standard',
        models: [{ match: 'pro-*', tier: 'strong' }],
      },
      pipelines: {
        custom: {
          steps: [
            {
              id: 'executing',
              outputs: ['handoffs/executing.json'],
              validators: ['diff-within-ownership'],
              next: 'done',
            },
            { id: 'done', outputs: [] },
          ],
        },
      },
    };
    writeFileSync(join(root, '.loom', 'workflow.yaml'), yaml.dump(workflow));
    writeFileSync(join(root, 'src', 'a.js'), 'export const a = 1;\n');
    writeFileSync(join(root, 'src', 'helper.js'), 'export const h = 1;\n');
    writeFileSync(join(specDir, 'spec.md'), '# Spec\nREQ-001: test\n');
    writeFileSync(
      join(specDir, 'tasks', 'T1.md'),
      '---\nowns: [src/a.js]\nreads: []\ndepends_on: []\nrequirements: [REQ-001]\nbehavior_ids: [REQ-001-B01]\ncomplexity: high\n---\n# T1\n'
    );
    initGitRepo(root);

    const engine = new PipelineEngine(root, specDir);
    expect(engine.initialize('custom').ok).toBe(true);
    engine.store.updateTask('T1', { status: 'done' });
    writeFileSync(join(root, 'src', 'helper.js'), 'export const h = 2;\n');

    // Standard model -> blocked
    engine.store.writeStageHandoff('executing', {
      status: 'done',
      summary: 'done with standard',
      executed_by: { host: 'codex', model: 'std-1', tier: 'standard', source: 'host' },
    });
    expect(engine.advance().ok).toBe(false);

    // Strong model -> elastic_owns passes
    engine.store.writeStageHandoff('executing', {
      status: 'done',
      summary: 'done with strong',
      executed_by: { host: 'codex', model: 'pro-max', tier: 'strong', source: 'host' },
    });
    expect(engine.advance()).toMatchObject({ ok: true, to: 'done' });
  });
});
