import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve, relative, sep } from 'node:path';
import { checkCiTamper } from '../core/ci-tamper-check.js';

const DEFAULT_POLICY = {
  sensitivePaths: ['.env', '.env.*', 'config/production.json'],
  secretPatterns: [
    { id: 'generic-secret', pattern: '(SECRET|TOKEN|API_KEY|PASSWORD)\\s*=' },
  ],
  reversibility: {
    l3: [],
    l2: [],
    l1Allow: [],
  },
};

export default async function policyCommand(action, options = {}) {
  if (action === 'check') return checkPolicy(options);
  if (action === 'check-tamper') {
    const result = checkCiTamper({
      projectRoot: options.cwd || process.cwd(),
      baseRef: options.base || 'HEAD~1',
      headRef: options.head || 'HEAD',
      allowTestEdits: Boolean(options.allowTestEdits),
      allowSpecEdits: Boolean(options.allowSpecEdits),
    });
    if (options.json) console.log(JSON.stringify(result, null, 2));
    else console.log(`\n  policy check-tamper: ${result.verdict} (${result.violations.length} violation(s))\n`);
    return result;
  }
  throw new Error(`Unknown policy action: ${action}`);
}

function loadPromotedValidators(cwd) {
  const dir = join(cwd, '.loom', 'validators');
  if (!existsSync(dir)) return [];
  const validators = [];
  for (const name of readdirSync(dir).sort()) {
    if (!name.startsWith('promoted-') || !name.endsWith('.json')) continue;
    try {
      const spec = JSON.parse(readFileSync(join(dir, name), 'utf-8'));
      if (typeof spec?.pattern === 'string' && spec.pattern.trim()) {
        validators.push({
          id: spec.id || name.replace(/\.json$/, ''),
          pattern: spec.pattern,
          severity: spec.severity || 'high',
          reason: spec.reason || 'Matched promoted validator pattern',
        });
      }
    } catch {
      // Ignore malformed optional validator JSON rather than crashing unrelated policy checks.
    }
  }
  return validators;
}

function scanFilePatterns(file, content, secretPatterns, promotedValidators, violations) {
  for (const item of secretPatterns) {
    const pattern = typeof item === 'string' ? item : item.pattern;
    if (!pattern) continue;
    let re;
    try {
      re = new RegExp(pattern, 'm');
    } catch (err) {
      throw new Error(
        `Invalid secret pattern (${typeof item === 'string' ? 'secret-pattern' : item.id || 'secret-pattern'}): ${err.message}`,
        { cause: err }
      );
    }
    if (re.test(content)) {
      violations.push({
        rule: 'secret-pattern',
        id: typeof item === 'string' ? 'secret-pattern' : item.id || 'secret-pattern',
        path: file,
        severity: 'high',
      });
    }
  }
  for (const validator of promotedValidators) {
    let re;
    try {
      re = new RegExp(validator.pattern, 'm');
    } catch (err) {
      throw new Error(`Invalid promoted validator pattern (${validator.id}): ${err.message}`, { cause: err });
    }
    if (re.test(content)) {
      violations.push({
        rule: 'promoted-validator',
        id: validator.id,
        path: file,
        severity: validator.severity,
        reason: validator.reason,
      });
    }
  }
}

function checkPolicy(options = {}) {
  const cwd = resolve(options.cwd || process.cwd());
  const policyPath = resolveOptionPath(cwd, options.policy || '.loom/policy.json');
  const policy = loadPolicy(policyPath);
  const promotedValidators = loadPromotedValidators(cwd);
  const files = parseFiles(options.files || options.file).map(file => normalizePath(file));
  const violations = [];

  for (const file of files) {
    if (matchesSensitivePath(file, policy.sensitivePaths || [])) {
      violations.push({ rule: 'sensitive-path', path: file, severity: 'high' });
    }
    const abs = resolveInside(cwd, file);
    if (!existsSync(abs)) continue;
    const content = readFileSync(abs, 'utf-8');
    scanFilePatterns(file, content, policy.secretPatterns || [], promotedValidators, violations);
  }

  const verdict = violations.length > 0 ? 'FAIL' : 'PASS';
  const record = {
    timestamp: new Date().toISOString(),
    type: 'policy_check',
    verdict,
    risk: verdict === 'FAIL' ? 'high' : 'low',
    policy_path: relative(cwd, policyPath) || policyPath,
    files,
    violations,
  };

  const outPath = resolveOptionPath(cwd, options.out || '.loom/compliance/policy-audit.jsonl');
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, JSON.stringify(record) + '\n', { encoding: 'utf-8', flag: 'a' });

  console.log(`\n  policy check: ${verdict} (${violations.length} violation${violations.length === 1 ? '' : 's'})`);
  console.log(`  audit: ${relative(cwd, outPath) || outPath}\n`);
  return { verdict, risk: record.risk, violations, auditPath: outPath };
}

function loadPolicy(policyPath) {
  if (!existsSync(policyPath)) return DEFAULT_POLICY;
  const policy = JSON.parse(readFileSync(policyPath, 'utf-8'));
  return {
    ...DEFAULT_POLICY,
    ...policy,
    sensitivePaths: policy.sensitivePaths || DEFAULT_POLICY.sensitivePaths,
    secretPatterns: policy.secretPatterns || DEFAULT_POLICY.secretPatterns,
  };
}

function parseFiles(value) {
  if (!value) return [];
  if (Array.isArray(value)) return value.flatMap(parseFiles);
  return String(value).split(',').map(item => item.trim()).filter(Boolean);
}

function normalizePath(file) {
  return file.replaceAll('\\', '/').replace(/^\.\//, '');
}

function matchesSensitivePath(file, patterns) {
  return patterns.some(pattern => globToRegExp(normalizePath(pattern)).test(file));
}

function globToRegExp(pattern) {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replaceAll('*', '[^/]*');
  return new RegExp(`^${escaped}$`);
}

function resolveInside(root, file) {
  const abs = resolve(root, file);
  if (abs !== root && !abs.startsWith(root + sep)) {
    throw new Error(`policy file escapes project root: ${file}`);
  }
  return abs;
}

function resolveOptionPath(root, path) {
  return isAbsolute(path) ? path : resolve(root, path);
}
