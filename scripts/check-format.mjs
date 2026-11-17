#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import * as prettier from 'prettier';

export async function checkFormatting(root, adoptionFile = 'config/quality-adoption.json') {
  const adoption = JSON.parse(readFileSync(resolve(root, adoptionFile), 'utf8'));
  if (
    adoption?.schema_version !== 1 ||
    !Array.isArray(adoption.format_files) ||
    !adoption.format_files.length
  )
    throw new Error('Formatting needs a nonempty explicit adoption list');
  const unformatted = [];
  for (const file of adoption.format_files) {
    const path = resolve(root, file);
    const config = await prettier.resolveConfig(path);
    const ok = await prettier.check(readFileSync(path, 'utf8'), { ...config, filepath: path });
    if (!ok) unformatted.push(file);
  }
  return {
    ok: !unformatted.length,
    checked: adoption.format_files.length,
    unformatted,
    scope: 'explicit-adopted-files-not-whole-repository',
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { values } = parseArgs({ options: { cwd: { type: 'string', default: process.cwd() } } });
    const result = await checkFormatting(resolve(values.cwd));
    console.log(JSON.stringify(result, null, 2));
    process.exitCode = result.ok ? 0 : 1;
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
