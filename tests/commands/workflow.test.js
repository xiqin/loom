import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import yaml from 'js-yaml';

const cli = resolve('bin/loom.js');
const roots = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function fixture(workflow) {
  const root = mkdtempSync(join(tmpdir(), 'loom-workflow-cli-'));
  roots.push(root);
  if (workflow) put(root, '.loom/workflow.yaml', yaml.dump(workflow));
  return root;
}

function put(root, path, value) {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), typeof value === 'string' ? value : JSON.stringify(value));
}

function run(root, ...args) {
  return spawnSync(process.execPath, [cli, ...args], { cwd: root, encoding: 'utf8', timeout: 30000 });
}

describe('workflow CLI', () => {
  it('does not create .loom when there is no consumer workflow', () => {
    const root = fixture();
    const result = run(root, 'workflow', 'check');
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('nothing was initialized');
    expect(existsSync(join(root, '.loom'))).toBe(false);
  });

  it('reports adapter declarations without claiming host runtime verification', () => {
    const root = fixture({ workflow_version: 2, host_tool: 'codex', requires_capabilities: ['skills'], step_catalog: { verification: {} } });
    const result = run(root, 'workflow', 'check');
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ ok: true, workflow_version: 2, capability_basis: 'repository-adapter-declarations-only' });
  });

  it('returns an actionable validation error without a stack trace', () => {
    const root = fixture({ workflow_version: 2, pipelines: { feature: [{ id: 'start', next: 'missing' }] } });
    const result = run(root, 'run', '--spec-dir', 'specs/new');
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Pipeline configuration error');
    expect(result.stderr).toContain('ordered successor');
    expect(result.stderr).not.toContain('at new PipelineEngine');
    expect(existsSync(join(root, 'specs/new/pipeline.state.json'))).toBe(false);
  });

  it('handles initialization rejection without dereferencing a missing state', () => {
    const root = fixture({ workflow_version: 2, defaults: { pipeline_type: 'feature' }, pipelines: { feature: [{ id: 'start' }] } });
    const result = run(root, 'run', '--spec-dir', 'specs/new', '--type', 'missing');
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('nonempty list');
    expect(result.stderr).not.toContain('Cannot read properties');
    expect(existsSync(join(root, 'specs/new/pipeline.state.json'))).toBe(false);
  });

  it('previews, rejects a wrong digest and explicitly creates a pending v2 run', () => {
    const root = fixture({ pipelines: { feature: [{ id: 'planning' }, { id: 'verification' }] } });
    put(root, 'specs/old/pipeline.state.json', { pipeline_type: 'feature', current_stage: 'verification', stage_history: [] });
    put(root, 'specs/old/spec.md', '# Change\n\nREQ-001: Read input.\n');
    const preview = run(root, 'workflow', 'migrate', 'plan', '--source', 'specs/old', '--target', 'specs/new', '--out', 'migration.json');
    expect(preview.status).toBe(0);
    const digest = JSON.parse(preview.stdout).approval_sha256;
    expect(existsSync(join(root, 'specs/new'))).toBe(false);
    const rejected = run(root, 'workflow', 'migrate', 'apply', '--plan', 'migration.json', '--approve', '0'.repeat(64));
    expect(rejected.status).toBe(1);
    const applied = run(root, 'workflow', 'migrate', 'apply', '--plan', 'migration.json', '--approve', digest);
    expect(applied.status).toBe(0);
    expect(JSON.parse(applied.stdout).ok).toBe(true);
    const context = run(root, 'run', '--spec-dir', 'specs/new', '--context');
    expect(context.status).toBe(0);
    expect(JSON.parse(context.stdout).current_stage).toBe('planning');
    expect(JSON.parse(readFileSync(join(root, 'specs/old/pipeline.state.json'))).current_stage).toBe('verification');
  });

  it('prints a preview to stdout without mutating the consumer', () => {
    const root = fixture({ pipelines: { feature: [{ id: 'planning' }] } });
    put(root, 'qa/old/pipeline.state.json', { pipeline_type: 'feature', current_stage: 'planning', stage_history: [] });
    put(root, 'qa/old/spec.md', '# Change\n');
    const preview = run(root, 'workflow', 'migrate', 'plan', '--source', 'qa/old', '--target', 'qa/new');
    expect(preview.status).toBe(0);
    expect(JSON.parse(preview.stdout).files.some(file => file.path === 'spec.md')).toBe(true);
    expect(existsSync(join(root, 'qa/new'))).toBe(false);
  });
});
