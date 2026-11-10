import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';

function inside(root, path) {
  const rel = relative(root, path);
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

export function policyArtifactPath(specDir, file) {
  const root = realpathSync(specDir);
  if (typeof file !== 'string' || !file || isAbsolute(file) || /^[A-Za-z]:|\\|\0/.test(file)) {
    throw new Error('Policy artifact must be a relative spec path');
  }
  const path = resolve(root, file);
  if (!inside(root, path) || !inside(root, realpathSync(path))) {
    throw new Error(`Policy artifact escapes spec directory: ${file}`);
  }
  return path;
}

export function readPolicyArtifact(specDir, file) {
  const path = policyArtifactPath(specDir, file);
  if (!statSync(path).isFile()) throw new Error(`Policy artifact is not a file: ${file}`);
  const bytes = readFileSync(path);
  if (!bytes.toString('utf8').trim()) throw new Error(`Policy artifact is empty: ${file}`);
  return { path, bytes, sha256: createHash('sha256').update(bytes).digest('hex') };
}

export function listPolicyArtifacts(specDir, directory, pattern) {
  const path = policyArtifactPath(specDir, directory);
  const entries = readdirSync(path, { withFileTypes: true });
  if (entries.some(entry => entry.isDirectory())) {
    throw new Error(`Policy directory does not support nested directories: ${directory}`);
  }
  return entries.filter(entry => pattern.test(entry.name)).map(entry => `${directory}/${entry.name}`).sort();
}
