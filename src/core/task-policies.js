import yaml from 'js-yaml';
import { basename } from 'node:path';
import { listPolicyArtifacts, readPolicyArtifact } from './policy-artifacts.js';

export function readTaskPolicies(specDir) {
  const files = listPolicyArtifacts(specDir, 'tasks', /^T\d+\.md$/);
  if (!files.length) throw new Error('Policy gate requires at least one tasks/Tn.md');
  return files.map(file => {
    const text = readPolicyArtifact(specDir, file).bytes.toString('utf8');
    const match = text.match(/^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
    if (!match) throw new Error(`Task requires YAML frontmatter: ${file}`);
    const data = yaml.load(match[1], { schema: yaml.JSON_SCHEMA });
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error(`Invalid task frontmatter: ${file}`);
    return { id: basename(file, '.md'), owns: data.owns, complexity: data.complexity };
  });
}
