// @ts-check
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { Ajv } from 'ajv';
import { assertArtifactPath } from './workflow-contract.js';
import { canonicalJSON } from './requirement-intent.js';

/** @typedef {import('./quality-contracts.js').QualityProfile} QualityProfile */
/** @typedef {import('./quality-contracts.js').QualityInputs} QualityInputs */
/** @typedef {import('./quality-contracts.js').LoadedQualityProfile} LoadedQualityProfile */

const categories = ['lint', 'format', 'typecheck', 'test', 'security', 'architecture'];
const optionalCategories = ['mutation'];
const ajv = new Ajv({ allErrors: true, strict: true });
const validateProfile = ajv.compile(
  JSON.parse(
    readFileSync(new URL('../../config/quality-profile.schema.json', import.meta.url), 'utf8')
  )
);

/** @param {string | Buffer} bytes */
export function qualityHash(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

/** Resolve only project-local paths, rejecting symlinks and platform aliases.
 * @param {string} root
 * @param {string} file
 * @param {boolean} [directory]
 */
export function qualityPath(root, file, directory = false) {
  assertArtifactPath(file, 'Quality path', { directory });
  if (/(?:^|\/)(?:\.git|node_modules)(?:\/|$)/.test(file))
    throw new Error('Quality inputs cannot include nested Git internals or dependencies');
  if (/^(?:\.git|node_modules|specs|qa|outputs|coverage)(?:\/|$)/.test(file))
    throw new Error('Quality inputs cannot be dependencies, Git internals or runtime artifacts');
  const path = resolve(root, file);
  const rel = relative(root, path);
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`))
    throw new Error('Quality path must remain inside the project');
  let current = root;
  for (const part of rel.split(sep)) {
    current = join(current, part);
    if (lstatSync(current).isSymbolicLink())
      throw new Error(`Quality path cannot contain symlinks: ${file}`);
  }
  const stat = lstatSync(path);
  if (directory ? !stat.isDirectory() && !stat.isFile() : !stat.isFile())
    throw new Error(`Quality input is not a regular ${directory ? 'path' : 'file'}: ${file}`);
  return path;
}

/** @param {Array<{id: string}>} entries @param {string} label */
function unique(entries, label) {
  if (new Set(entries.map((entry) => entry.id)).size !== entries.length)
    throw new Error(`Duplicate quality ${label} id`);
}

/** @param {string} root @param {QualityProfile['exceptions'][number]} exception */
function validateException(root, exception) {
  const record = JSON.parse(readFileSync(qualityPath(root, exception.file), 'utf8'));
  if (
    record?.schema_version !== 1 ||
    record.rule_id !== exception.rule_id ||
    record.decision !== 'approved' ||
    typeof record.approved_by !== 'string' ||
    !record.approved_by.trim() ||
    typeof record.reason !== 'string' ||
    !record.reason.trim() ||
    !Array.isArray(record.scope) ||
    !record.scope.length ||
    typeof record.expires_at !== 'string' ||
    !Number.isFinite(Date.parse(record.expires_at)) ||
    Date.parse(record.expires_at) <= Date.now()
  )
    throw new Error(
      'Quality exception needs declared actor, reason, scope and an unexpired decision'
    );
  for (const path of record.scope) qualityPath(root, path, true);
}

/** @param {QualityProfile} profile */
function validateCategories(profile) {
  unique(profile.checks, 'check');
  const executions = profile.checks.map((check) => JSON.stringify([check.command, ...check.args]));
  if (new Set(executions).size !== executions.length)
    throw new Error('Quality checks must declare distinct command/args executions');
  for (const check of profile.checks)
    if (!check.command.trim()) throw new Error('Quality command must not be blank');
  for (const entry of profile.not_applicable)
    if (!entry.reason.trim()) throw new Error('Not-applicable reasons must not be blank');
  for (const category of categories) {
    const checks = profile.checks.filter((check) => check.category === category).length;
    const excluded = profile.not_applicable.filter((entry) => entry.category === category).length;
    if ((checks === 0 && excluded !== 1) || (checks > 0 && excluded !== 0))
      throw new Error(
        `Quality category ${category} needs checks or one explicit not-applicable reason`
      );
  }
  for (const category of optionalCategories) {
    const checks = profile.checks.filter((check) => check.category === category).length;
    const excluded = profile.not_applicable.filter((entry) => entry.category === category).length;
    if (excluded > 1 || (checks > 0 && excluded !== 0))
      throw new Error(
        `Optional quality category ${category} cannot declare both checks and not-applicable reasons`
      );
  }
}

/** @param {string} root @param {QualityProfile} profile */
function validateRules(root, profile) {
  validateCategories(profile);
  unique(profile.rules, 'rule');
  if (!profile.rules.some((rule) => rule.kind === 'human'))
    throw new Error('Quality profile must retain explicit human maintainability review');
  const rules = new Map(profile.rules.map((rule) => [rule.id, rule]));
  for (const rule of profile.rules) {
    qualityPath(root, rule.source);
    if (!rule.guidance.trim()) throw new Error('Quality rule guidance must not be blank');
    if (rule.kind === 'mechanical' && !profile.checks.some((check) => check.id === rule.check_id))
      throw new Error(`Quality rule ${rule.id} needs a declared check_id`);
    if (rule.kind === 'human' && rule.check_id !== undefined)
      throw new Error('Human review must not be presented as a machine check');
  }
  if (new Set(profile.examples.map((example) => example.path)).size !== profile.examples.length)
    throw new Error('Golden examples must be distinct files');
  for (const example of profile.examples) {
    const examplePath = qualityPath(root, example.path);
    if (!readFileSync(examplePath).toString('utf8').trim())
      throw new Error('Golden examples must contain actual content');
    for (const id of example.rule_ids)
      if (!rules.has(id)) throw new Error(`Golden example references unknown rule ${id}`);
  }
  const exceptions = new Set();
  for (const exception of profile.exceptions) {
    if (exceptions.has(exception.rule_id)) throw new Error('Duplicate quality exception');
    exceptions.add(exception.rule_id);
    if (rules.get(exception.rule_id)?.kind !== 'human')
      throw new Error('Quality exceptions cannot waive machine checks');
    validateException(root, exception);
  }
}

/** @param {string} root @param {string[]} scopes */
function scopeFiles(root, scopes) {
  const files = new Set();
  /** @param {string} file */
  const visit = (file) => {
    const path = qualityPath(root, file, true);
    if (lstatSync(path).isDirectory()) {
      for (const name of readdirSync(path).sort()) visit(`${file.replace(/\/$/, '')}/${name}`);
    } else files.add(file);
    if (files.size > 5000)
      throw new Error('Quality scope exceeds 5000 files; select a smaller explicit scope');
  };
  for (const scope of scopes) {
    if (scope === '.loom' || scope.startsWith('.loom/'))
      throw new Error('Quality code scope cannot include mutable Loom state');
    visit(scope);
  }
  return [...files];
}

/** Load a declaration without importing configuration modules or executing tools.
 * @param {string} projectRoot @param {string} profileFile
 * @returns {LoadedQualityProfile}
 */
export function loadQualityProfile(projectRoot, profileFile) {
  const root = realpathSync(resolve(projectRoot));
  const profilePath = qualityPath(root, profileFile);
  const bytes = readFileSync(profilePath);
  const value = JSON.parse(bytes.toString('utf8'));
  if (!validateProfile(value))
    throw new Error(`Invalid quality profile: ${ajv.errorsText(validateProfile.errors)}`);
  const profile = /** @type {QualityProfile} */ (value);
  validateRules(root, profile);
  const paths = [
    ...new Set([
      profileFile,
      ...profile.config_files,
      ...profile.rules.map((rule) => rule.source),
      ...profile.examples.map((example) => example.path),
      ...profile.exceptions.map((exception) => exception.file),
      ...scopeFiles(root, profile.scope),
    ]),
  ].sort();
  let size = 0;
  const files = Object.fromEntries(
    paths.map((file) => {
      const path = qualityPath(root, file);
      size += lstatSync(path).size;
      if (size > 64 * 1024 * 1024)
        throw new Error('Quality inputs exceed 64 MiB; select a smaller explicit scope');
      return [file, qualityHash(readFileSync(path))];
    })
  );
  return {
    root,
    profile,
    inputs: {
      schema_version: 1,
      profile_file: profileFile,
      profile_sha256: qualityHash(bytes),
      files,
      assurance: 'declared-project-inputs-not-authenticated-approval',
    },
  };
}

/** Verify frozen facts; new tool/config/example bytes require explicit rebinding.
 * @param {string} projectRoot @param {string} specDir
 * @returns {LoadedQualityProfile}
 */
export function readQualityInputs(projectRoot, specDir) {
  const path = join(specDir, 'quality-inputs.json');
  if (lstatSync(path).isSymbolicLink())
    throw new Error('quality-inputs.json must not be a symlink');
  const bytes = readFileSync(path);
  const inputs = JSON.parse(bytes.toString('utf8'));
  if (inputs?.schema_version !== 1 || typeof inputs.profile_file !== 'string')
    throw new Error('Unsupported or malformed quality input binding');
  const loaded = loadQualityProfile(projectRoot, inputs.profile_file);
  if (canonicalJSON(inputs) !== canonicalJSON(loaded.inputs))
    throw new Error(
      'Quality profile/config/example inputs changed; explicitly rebind and reapprove'
    );
  return { ...loaded, binding_sha256: qualityHash(bytes) };
}

/** Report existing files/scripts only; no tool installation or config import.
 * @param {string} projectRoot
 */
export function discoverQualityTools(projectRoot) {
  const root = realpathSync(resolve(projectRoot));
  const candidates = [
    'eslint.config.js',
    'eslint.config.mjs',
    '.eslintrc.json',
    'biome.json',
    '.prettierrc',
    '.prettierrc.json',
    'prettier.config.js',
    'tsconfig.json',
    'tsconfig.quality.json',
    'pyproject.toml',
    'ruff.toml',
    'Cargo.toml',
    'go.mod',
    'package-lock.json',
    'pnpm-lock.yaml',
    'yarn.lock',
  ];
  const files = candidates
    .filter((file) => existsSync(join(root, file)))
    .map((file) => {
      const path = qualityPath(root, file);
      return { path: file, sha256: qualityHash(readFileSync(path)) };
    });
  const packageFile = join(root, 'package.json');
  const scripts = existsSync(packageFile)
    ? JSON.parse(readFileSync(qualityPath(root, 'package.json'), 'utf8')).scripts || {}
    : {};
  return {
    files,
    scripts,
    executed: false,
    installed: false,
    assurance: 'discovery-not-validation',
  };
}
