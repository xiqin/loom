/** Heuristic AST-based DI smell detector for JS/TS (advisory warnings for reviewer dimension 7). */
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { extname, join, relative, resolve, sep } from 'node:path';
import { isSpecRuntimeOutput } from './spec-runtime.js';
import { readTaskPolicies } from './task-policies.js';

const JS_TS_EXTS = new Set(['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx']);
const TEST_PATH_RE = /(?:^|\/)(?:tests?|__tests__|spec)\/|\.(?:test|spec)\.[A-Za-z0-9]+$/i;
const ENTRYPOINT_RE = /(?:^|\/)(?:index|cli|main|server)\.[A-Za-z0-9]+$|^bin\//i;
const IGNORED_DIRS = new Set(['.git', 'node_modules', 'dist', 'build', 'coverage', 'outputs', '.loom']);

function loadTypeScript(projectRoot) {
  for (const base of [join(projectRoot, 'package.json'), import.meta.url]) {
    try {
      const loader = createRequire(base);
      return loader('typescript');
    } catch {
      // Fall back to next resolution location or unavailable status.
    }
  }
  return null;
}

function isJsTs(relPath) {
  return JS_TS_EXTS.has(extname(relPath).toLowerCase()) && !relPath.endsWith('.d.ts');
}

function isTestPath(relPath) {
  return TEST_PATH_RE.test(relPath.replaceAll('\\', '/'));
}

function scriptKindFor(ts, relPath) {
  const ext = extname(relPath).toLowerCase();
  if (ext === '.ts') return ts.ScriptKind.TS;
  if (ext === '.tsx') return ts.ScriptKind.TSX;
  if (ext === '.jsx') return ts.ScriptKind.JSX;
  return ts.ScriptKind.JS;
}

function parseSource(ts, absPath, relPath) {
  const text = readFileSync(absPath, 'utf8');
  return ts.createSourceFile(relPath, text, ts.ScriptTarget.Latest, true, scriptKindFor(ts, relPath));
}

function listProjectJsTsFiles(root) {
  try {
    const out = execFileSync(
      'git',
      ['ls-files', '--cached', '--others', '--exclude-standard', '-z'],
      { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }
    );
    return out
      .split('\0')
      .filter(rel => rel && isJsTs(rel) && !rel.startsWith('specs/') && !rel.startsWith('qa/') && existsSync(resolve(root, rel)))
      .sort();
  } catch {
    const found = [];
    const visit = (dir, prefix = '') => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (IGNORED_DIRS.has(entry.name)) continue;
        const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
        const abs = join(dir, entry.name);
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) visit(abs, rel);
        else if (entry.isFile() && isJsTs(rel)) found.push(rel);
      }
    };
    visit(root);
    return found.sort();
  }
}

function resolveTargetFiles(root, { files, baseCommit, specDir, taskId }) {
  if (Array.isArray(files)) {
    return files
      .map(f => String(f).replaceAll('\\', '/'))
      .filter(rel => isJsTs(rel) && !isTestPath(rel) && existsSync(resolve(root, rel)));
  }
  if (!baseCommit) {
    return listProjectJsTsFiles(root).filter(rel => !isTestPath(rel));
  }
  const git = args =>
    execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  const tracked = git(['diff', '--no-ext-diff', '--no-renames', '--name-only', '-z', baseCommit, '--', '.']);
  const staged = git(['diff', '--cached', '--no-ext-diff', '--no-renames', '--name-only', '-z', baseCommit, '--', '.']);
  const untracked = git(['ls-files', '--others', '--exclude-standard', '-z']);
  const specRelative = specDir ? relative(root, realpathSync(specDir)).split(sep).join('/') : null;
  let ownsFilter = () => true;
  if (specDir && taskId) {
    const task = readTaskPolicies(specDir).find(entry => entry.id === taskId);
    if (task && Array.isArray(task.owns)) {
      const rules = task.owns.map(value => {
        const p = String(value).replaceAll('\\', '/');
        return { path: p.replace(/\/\*\*$|\/$/, ''), dir: p.endsWith('/') || p.endsWith('/**') };
      });
      ownsFilter = rel => rules.some(r => rel === r.path || (r.dir && rel.startsWith(`${r.path}/`)));
    }
  }
  return [...new Set((tracked + staged + untracked).split('\0').filter(Boolean))]
    .filter(rel => (!specRelative || !isSpecRuntimeOutput(rel, specRelative)) && ownsFilter(rel))
    .filter(rel => isJsTs(rel) && !isTestPath(rel) && !rel.startsWith('specs/') && existsSync(resolve(root, rel)))
    .filter(rel => lstatSync(resolve(root, rel)).isFile())
    .sort();
}

function hasModifier(ts, node, kind) {
  return Boolean(node.modifiers?.some(mod => mod.kind === kind));
}

function lineOf(source, node) {
  return source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
}

function extractOptionalParams(ts, params) {
  const optional = [];
  for (let i = 0; i < params.length; i++) {
    const param = params[i];
    if (param.questionToken || param.initializer) {
      const name = ts.isIdentifier(param.name) ? param.name.text : `arg${i}`;
      optional.push({ index: i, name });
    }
  }
  return optional;
}

function collectDeclarations(ts, source, relPath) {
  const abstractions = [];
  const exportsList = [];

  for (const stmt of source.statements) {
    const exported = hasModifier(ts, stmt, ts.SyntaxKind.ExportKeyword);
    if (ts.isInterfaceDeclaration(stmt) && stmt.name) {
      abstractions.push({ name: stmt.name.text, file: relPath, line: lineOf(source, stmt), kind: 'interface' });
    } else if (ts.isClassDeclaration(stmt) && stmt.name) {
      if (hasModifier(ts, stmt, ts.SyntaxKind.AbstractKeyword)) {
        abstractions.push({ name: stmt.name.text, file: relPath, line: lineOf(source, stmt), kind: 'abstract-class' });
      }
      if (exported) {
        const ctor = stmt.members.find(m => ts.isConstructorDeclaration(m));
        const optionalParams = ctor ? extractOptionalParams(ts, ctor.parameters) : [];
        exportsList.push({ name: stmt.name.text, file: relPath, line: lineOf(source, stmt), kind: 'class', optionalParams });
      }
    } else if (ts.isFunctionDeclaration(stmt) && stmt.name && exported) {
      exportsList.push({
        name: stmt.name.text,
        file: relPath,
        line: lineOf(source, stmt),
        kind: 'function',
        optionalParams: extractOptionalParams(ts, stmt.parameters),
      });
    } else if (ts.isVariableStatement(stmt) && exported) {
      for (const decl of stmt.declarationList.declarations) {
        if (!ts.isIdentifier(decl.name)) continue;
        const init = decl.initializer;
        const optionalParams =
          init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init))
            ? extractOptionalParams(ts, init.parameters)
            : [];
        exportsList.push({ name: decl.name.text, file: relPath, line: lineOf(source, decl), kind: 'variable', optionalParams });
      }
    }
  }
  return { abstractions, exportsList };
}

function bumpMax(map, key, value) {
  const prev = map.get(key) ?? -1;
  if (value > prev) map.set(key, value);
}

function indexUsageInFile(ts, source, relPath, isTest, index) {
  const imports = new Set();
  const visit = node => {
    if (ts.isImportDeclaration(node) && node.importClause?.namedBindings && ts.isNamedImports(node.importClause.namedBindings)) {
      for (const el of node.importClause.namedBindings.elements) {
        imports.add(el.propertyName ? el.propertyName.text : el.name.text);
      }
    }
    if (!isTest && ts.isClassDeclaration(node) && node.heritageClauses) {
      for (const clause of node.heritageClauses) {
        for (const typeNode of clause.types) {
          if (ts.isIdentifier(typeNode.expression)) {
            const name = typeNode.expression.text;
            index.prodImplementors.set(name, (index.prodImplementors.get(name) || 0) + 1);
          }
        }
      }
    }
    if ((ts.isCallExpression(node) || ts.isNewExpression(node)) && ts.isIdentifier(node.expression)) {
      const name = node.expression.text;
      const argCount = node.arguments ? node.arguments.length : 0;
      if (isTest) {
        bumpMax(index.testMaxArgs, name, argCount);
      } else {
        bumpMax(index.prodMaxArgs, name, argCount);
        index.prodCallCounts.set(name, (index.prodCallCounts.get(name) || 0) + 1);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);

  const targetRefMap = isTest ? index.testImportFiles : index.prodImportFiles;
  for (const name of imports) {
    if (!targetRefMap.has(name)) targetRefMap.set(name, new Set());
    targetRefMap.get(name).add(relPath);
  }
}

function buildUsageIndex(ts, root, allFiles) {
  const index = {
    prodImplementors: new Map(),
    prodImportFiles: new Map(),
    testImportFiles: new Map(),
    prodMaxArgs: new Map(),
    testMaxArgs: new Map(),
    prodCallCounts: new Map(),
  };
  for (const relPath of allFiles) {
    try {
      const source = parseSource(ts, resolve(root, relPath), relPath);
      indexUsageInFile(ts, source, relPath, isTestPath(relPath), index);
    } catch {
      // Skip unreadable file rather than aborting advisory scan.
    }
  }
  return index;
}

function evaluateDeclarations(decls, index, findings) {
  for (const item of decls.abstractions) {
    const implCount = index.prodImplementors.get(item.name) || 0;
    if (implCount <= 1) {
      findings.push({
        rule: 'single-implementation-abstraction',
        severity: 'warning',
        file: item.file,
        line: item.line,
        symbol: item.name,
        message: `${item.kind} "${item.name}" has ${implCount} production implementation(s); confirm business need in review dimension 7`,
      });
    }
  }

  for (const exp of decls.exportsList) {
    const prodImporters = new Set([...(index.prodImportFiles.get(exp.name) || [])].filter(f => f !== exp.file));
    const testImporters = index.testImportFiles.get(exp.name) || new Set();

    if (testImporters.size > 0 && prodImporters.size === 0 && !ENTRYPOINT_RE.test(exp.file)) {
      findings.push({
        rule: 'test-only-export',
        severity: 'warning',
        file: exp.file,
        line: exp.line,
        symbol: exp.name,
        message: `Exported ${exp.kind} "${exp.name}" is imported only by test files (${[...testImporters].join(', ')}) and no production module`,
      });
    }

    const testMax = index.testMaxArgs.get(exp.name) ?? -1;
    const prodMax = index.prodMaxArgs.get(exp.name) ?? -1;
    for (const param of exp.optionalParams) {
      if (testMax > param.index && prodMax <= param.index) {
        findings.push({
          rule: 'test-only-optional-param',
          severity: 'warning',
          file: exp.file,
          line: exp.line,
          symbol: `${exp.name}(${param.name})`,
          message: `Optional/default parameter "${param.name}" (arg #${param.index + 1}) on "${exp.name}" is supplied only in tests, never in production calls`,
        });
      }
    }
  }
}

export function detectDiSmells({ projectRoot, specDir, baseCommit, taskId, files } = {}) {
  const root = realpathSync(resolve(projectRoot || process.cwd()));
  const ts = loadTypeScript(root);
  if (!ts) {
    return {
      ok: true,
      advisory: true,
      status: 'unavailable',
      language_scope: 'js-ts-ast-only',
      semantic_verification: 'not_performed',
      reason: 'TypeScript AST parser is not installed; reviewer must inspect DI smells manually',
      files_checked: [],
      findings: [],
      warnings: [],
    };
  }

  const allFiles = listProjectJsTsFiles(root);
  const targetFiles = resolveTargetFiles(root, { files, baseCommit, specDir, taskId });
  if (targetFiles.length === 0) {
    return {
      ok: true,
      advisory: true,
      status: 'not_applicable',
      language_scope: 'js-ts-ast-only',
      semantic_verification: 'not_performed',
      files_checked: [],
      findings: [],
      warnings: [],
    };
  }

  const usageIndex = buildUsageIndex(ts, root, allFiles);
  const findings = [];
  for (const relPath of targetFiles) {
    const source = parseSource(ts, resolve(root, relPath), relPath);
    const decls = collectDeclarations(ts, source, relPath);
    evaluateDeclarations(decls, usageIndex, findings);
  }

  return {
    ok: true,
    advisory: true,
    status: 'assessed',
    language_scope: 'js-ts-ast-only',
    semantic_verification: 'not_performed',
    files_checked: targetFiles,
    findings,
    warnings: findings.map(f => `[${f.rule}] ${f.file}:${f.line} ${f.message}`),
  };
}
