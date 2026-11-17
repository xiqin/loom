import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import yaml from 'js-yaml';

const workflow = yaml.load(readFileSync(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8'));

describe('CI quality gates', () => {
  it('runs supported Node versions on Windows and Linux for pushes and pull requests', () => {
    expect(Object.keys(workflow.on).sort()).toEqual(['pull_request', 'push']);
    expect(workflow.jobs.test.strategy.matrix).toEqual({
      os: ['ubuntu-latest', 'windows-latest'],
      node: [22, 24]
    });
  });

  it('checks generation, versions, skills, tests, package contents and dependency security', () => {
    const commands = workflow.jobs.test.steps.filter(step => step.run).map(step => step.run);
    expect(commands).toEqual(expect.arrayContaining([
      'npm ci', 'npm run generate:check', 'npm run sync-version:check',
      'npm run test:skills', 'npm run quality', 'npm test', 'git diff --exit-code',
      'npm pack --dry-run --ignore-scripts'
    ]));
    expect(workflow.jobs['dependency-audit'].steps.some(step => step.run === 'npm run audit:deps')).toBe(true);
  });

  it('uses read-only permissions and immutable action references without persisted credentials', () => {
    expect(workflow.permissions).toEqual({ contents: 'read' });
    for (const job of Object.values(workflow.jobs)) {
      for (const step of job.steps.filter(step => step.uses)) {
        expect(step.uses).toMatch(/^actions\/[\w-]+@[a-f0-9]{40}$/);
        if (step.uses.startsWith('actions/checkout@')) expect(step.with['persist-credentials']).toBe(false);
      }
    }
  });
});
