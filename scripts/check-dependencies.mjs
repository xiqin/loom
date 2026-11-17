#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { createHash } from 'node:crypto';
import ts from 'typescript';

const slash = (path) => path.replaceAll('\\', '/');
const hash = (value) => createHash('sha256').update(value).digest('hex');

function cyclesIn(graph) {
  const done = new Set();
  const active = [];
  const cycles = [];
  const visit = (file) => {
    const index = active.indexOf(file);
    if (index >= 0) {
      cycles.push([...active.slice(index), file]);
      return;
    }
    if (done.has(file)) return;
    active.push(file);
    for (const target of graph.get(file) || []) visit(target);
    active.pop();
    done.add(file);
  };
  for (const file of graph.keys()) visit(file);
  return cycles;
}

export function inspectDependencies(root, policyFile = 'config/architecture-policy.json') {
  const policy = JSON.parse(readFileSync(resolve(root, policyFile), 'utf8'));
  if (
    policy?.schema_version !== 1 ||
    !Array.isArray(policy.roots) ||
    !Array.isArray(policy.forbidden) ||
    !Array.isArray(policy.allowed_edges) ||
    !Array.isArray(policy.allowed_dynamic)
  )
    throw new Error('Invalid architecture policy');
  const files = execFileSync(
    'git',
    ['ls-files', '--cached', '--others', '--exclude-standard', '-z'],
    { cwd: root, encoding: 'utf8' }
  )
    .split('\0')
    .filter(
      (file) =>
        file &&
        policy.roots.some((prefix) => file.startsWith(prefix)) &&
        /\.(?:[cm]?js|ts)$/.test(file) &&
        !file.endsWith('.d.ts') &&
        existsSync(resolve(root, file))
    )
    .sort();
  const known = new Set(files);
  const graph = new Map(files.map((file) => [file, new Set()]));
  const dynamic = [];
  const invalid = [];
  for (const file of files) {
    const text = readFileSync(resolve(root, file), 'utf8');
    const source = ts.createSourceFile(
      file,
      text,
      ts.ScriptTarget.Latest,
      true,
      file.endsWith('.ts') ? ts.ScriptKind.TS : ts.ScriptKind.JS
    );
    if (source.parseDiagnostics.length)
      invalid.push({
        file,
        error: ts.flattenDiagnosticMessageText(source.parseDiagnostics[0].messageText, '\n'),
      });
    const edge = (value) => {
      if (!value.startsWith('.')) return;
      const base = resolve(root, dirname(file), value);
      const candidates = [
        base,
        `${base}.js`,
        `${base}.mjs`,
        `${base}.cjs`,
        `${base}.ts`,
        `${base}/index.js`,
        `${base}/index.ts`,
      ];
      const target = candidates
        .map((path) => slash(relative(root, path)))
        .find((path) => known.has(path));
      if (target) graph.get(file).add(target);
      else if (candidates.some((path) => existsSync(path) && /\.(?:[cm]?js|ts)$/.test(path)))
        invalid.push({
          file,
          error: `Local code import is outside scanned policy roots or Git discovery: ${value}`,
        });
      else if (!existsSync(base))
        invalid.push({ file, error: `Unresolved static local import: ${value}` });
    };
    const visit = (node) => {
      if (
        (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
        node.moduleSpecifier &&
        ts.isStringLiteral(node.moduleSpecifier)
      )
        edge(node.moduleSpecifier.text);
      if (
        ts.isCallExpression(node) &&
        (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
          node.expression.getText(source) === 'require')
      ) {
        const argument = node.arguments[0];
        if (
          argument &&
          (ts.isStringLiteral(argument) || ts.isNoSubstitutionTemplateLiteral(argument))
        )
          edge(argument.text);
        else
          dynamic.push({
            file,
            expression_sha256: hash(node.getText(source)),
            expression: node.getText(source),
          });
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  const forbidden = [...graph].flatMap(([from, targets]) =>
    [...targets]
      .filter(
        (to) =>
          policy.forbidden.some((rule) => from.startsWith(rule.from) && to.startsWith(rule.to)) &&
          !policy.allowed_edges.some(
            (rule) =>
              rule.from === from &&
              rule.to === to &&
              typeof rule.reason === 'string' &&
              rule.reason.trim()
          )
      )
      .map((to) => ({ from, to }))
  );
  const unknownDynamic = dynamic.filter(
    (entry) =>
      !policy.allowed_dynamic.some(
        (known) =>
          known.file === entry.file &&
          known.expression_sha256 === entry.expression_sha256 &&
          known.reason?.trim()
      )
  );
  const cycles = cyclesIn(graph);
  return {
    ok: !forbidden.length && !unknownDynamic.length && !cycles.length && !invalid.length,
    files: files.length,
    forbidden,
    cycles,
    invalid,
    unknown_dynamic: unknownDynamic,
    dynamic,
    assurance: 'static-AST-graph-only; reviewed dynamic declarations remain explicit',
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { values } = parseArgs({
      options: {
        cwd: { type: 'string', default: process.cwd() },
        policy: { type: 'string', default: 'config/architecture-policy.json' },
        'record-dynamic': { type: 'boolean', default: false },
      },
    });
    const root = resolve(values.cwd);
    const result = inspectDependencies(root, values.policy);
    if (values['record-dynamic']) {
      const path = resolve(root, values.policy);
      const policy = JSON.parse(readFileSync(path, 'utf8'));
      policy.allowed_dynamic = result.dynamic.map(({ file, expression_sha256 }) => ({
        file,
        expression_sha256,
        reason: 'Existing dynamic dispatch; review target resolution when this expression changes.',
      }));
      writeFileSync(path, `${JSON.stringify(policy, null, 2)}\n`);
    }
    console.log(JSON.stringify(result, null, 2));
    process.exitCode = result.ok ? 0 : 1;
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
