#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve, relative } from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { ESLint } from 'eslint';

const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const slash = (path) => path.replaceAll('\\', '/');

export async function lintWithBaseline({ root, baselineFile, writeBaseline = false }) {
  const eslint = new ESLint({ cwd: root });
  const results = await eslint.lintFiles([
    'src/',
    'bin/',
    'hooks/',
    'scripts/',
    'tests/',
    'plugin.mjs',
    'eslint.config.js',
  ]);
  const current = results
    .filter((result) => result.messages.length)
    .map((result) => ({
      file: slash(relative(root, result.filePath)),
      sha256: hash(readFileSync(result.filePath)),
      diagnostics: result.messages.map((message) => ({
        rule: message.ruleId,
        severity: message.severity,
        line: message.line,
        column: message.column,
        message: message.message,
      })),
    }))
    .sort((a, b) => a.file.localeCompare(b.file));
  if (writeBaseline) {
    const protectedPaths =
      /^(?:src\/(?:core\/(?:quality-|failure-signal|benchmark-)|commands\/(?:quality|failure-signals|benchmark)\.js)|scripts\/check-(?:lint|format|dependencies|guidance)\.mjs|scripts\/lib\/review-guidance\.mjs|tests\/.*(?:quality|guidance|failure-signal|benchmark|test-discovery))/;
    if (current.some((entry) => protectedPaths.test(entry.file)))
      throw new Error('New quality implementation cannot be grandfathered into lint debt');
    writeFileSync(
      resolve(root, baselineFile),
      `${JSON.stringify({ schema_version: 1, assurance: 'visible-existing-debt-not-quality-approval', files: current }, null, 2)}\n`
    );
    return {
      ok: true,
      existing_diagnostics: current.reduce((sum, entry) => sum + entry.diagnostics.length, 0),
      new_diagnostics: [],
    };
  }
  const baseline = JSON.parse(readFileSync(resolve(root, baselineFile), 'utf8'));
  if (baseline?.schema_version !== 1 || !Array.isArray(baseline.files))
    throw new Error('Invalid lint baseline');
  const previous = new Map(baseline.files.map((entry) => [entry.file, entry]));
  const newDiagnostics = current.filter(
    (entry) => JSON.stringify(previous.get(entry.file)) !== JSON.stringify(entry)
  );
  return {
    ok: !newDiagnostics.length,
    existing_diagnostics: current
      .filter((entry) => !newDiagnostics.includes(entry))
      .reduce((sum, entry) => sum + entry.diagnostics.length, 0),
    new_diagnostics: newDiagnostics,
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { values } = parseArgs({
      options: {
        cwd: { type: 'string', default: process.cwd() },
        baseline: { type: 'string', default: 'config/lint-baseline.json' },
        'write-baseline': { type: 'boolean', default: false },
      },
    });
    const result = await lintWithBaseline({
      root: resolve(values.cwd),
      baselineFile: values.baseline,
      writeBaseline: values['write-baseline'],
    });
    console.log(JSON.stringify(result, null, 2));
    process.exitCode = result.ok ? 0 : 1;
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
