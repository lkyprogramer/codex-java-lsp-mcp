#!/usr/bin/env node
// input: the repository worktree and scripts/repo-hygiene-baseline.json.
// output: a JSON summary; exit 1 when the tree adds a hygiene violation that the baseline does not hold.
// pos: docs/code-quality-audit-2026-11-16.md §7.3 (step 1, baseline mode). Existing debt is frozen, never admitted:
//   1. no new tracked file that .gitignore ignores, and no new tracked file under artifacts/ (frozen evidence, E1);
//   2. a new production .ts file stays within 600 lines; a file already over 800 lines does not grow;
//   3. a new production module is imported directly by at least one src test;
//   4. a new script is referenced by package.json, scripts/README.md or another script (E4);
//   5. a test file does not add `setTimeout(` calls (E7) unless the line says `hygiene: allow-timer`;
//   6. a non-entrypoint production module does not add unreferenced exports.
// `--write-baseline` rewrites the baseline from the current tree: only for an intentional, reviewed reset.
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import ts from "typescript";
import { countProductionTs } from "./count-production-ts.mjs";

const exec = promisify(execFile);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const BASELINE_FILE = "scripts/repo-hygiene-baseline.json";
export const SCHEMA = "repo-hygiene-baseline/v1";
export const LIMITS = Object.freeze({ newProductionLoc: 600, frozenProductionLoc: 800 });
export const ENTRYPOINT_PRODUCTION_FILES = new Set([
  "src/server.ts",
  "src/http-server.ts",
  "src/smoke.ts",
  "src/smoke-http.ts",
  "src/benchmark/verify-determinism.ts",
  "src/benchmark/task36-mutation-matrix.ts"
]);
const TIMER_ALLOW = "hygiene: allow-timer";

async function walk(root, dir, keep, out = []) {
  for (const entry of await readdir(path.join(root, dir), { withFileTypes: true })) {
    const rel = path.posix.join(dir, entry.name);
    if (entry.isDirectory()) await walk(root, rel, keep, out);
    else if (entry.isFile() && keep(rel)) out.push(rel);
  }
  return out;
}

/** Relative specifiers a TypeScript test imports (static, re-export, dynamic), resolved to src .ts paths. */
export function importedModules(testPath, text) {
  const out = new Set();
  for (const match of text.matchAll(/(?:from\s+|import\s*\(\s*|import\s+)["'](\.{1,2}\/[^"']+)["']/g)) {
    const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(testPath), match[1]));
    out.add(resolved.replace(/\.(?:js|mjs)$/, ".ts"));
  }
  return out;
}

/** Lines that call setTimeout, minus explicitly allowed ones. */
export const timerCount = text => text.split("\n").filter(line => line.includes("setTimeout(") && !line.includes(TIMER_ALLOW)).length;

/** Scripts (non-test .mjs/.sh under scripts/) whose file name no other script, package.json or scripts/README.md mentions. */
export function unreferencedScripts(scripts, texts) {
  return scripts.filter(file => {
    const name = path.posix.basename(file);
    const ownTest = file.replace(/\.mjs$/, ".test.mjs");
    return !Object.entries(texts).some(([other, text]) => other !== file && other !== ownTest && text.includes(name));
  }).sort();
}

function resolveProductionTarget(fromRelPath, specifier, productionSet) {
  if (!specifier.startsWith("./") && !specifier.startsWith("../")) return undefined;
  let normalized = path.posix.normalize(path.posix.join(path.posix.dirname(fromRelPath), specifier));
  if (fromRelPath.startsWith("scripts/") && normalized.startsWith("dist/")) {
    normalized = `src/${normalized.slice("dist/".length)}`;
  }
  const base = normalized.replace(/\.(?:[cm]?js|[cm]?ts)$/, "");
  if (productionSet.has(`${base}.ts`)) return `${base}.ts`;
  if (productionSet.has(`${base}/index.ts`)) return `${base}/index.ts`;
  return undefined;
}

function dynamicImportSpecifier(node) {
  const arg = node.arguments[0];
  if (!arg) return undefined;
  if (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)) return arg.text;
  if (
    ts.isNewExpression(arg) &&
    ts.isIdentifier(arg.expression) &&
    arg.expression.text === "URL" &&
    arg.arguments?.[0] &&
    (ts.isStringLiteral(arg.arguments[0]) || ts.isNoSubstitutionTemplateLiteral(arg.arguments[0]))
  ) {
    return arg.arguments[0].text;
  }
  return undefined;
}

function collectUsedExportsFromAst(sourceFile, fromRelPath, productionSet, usedByFile) {
  const markUsed = (target, name) => {
    if (!target || target === fromRelPath) return;
    let names = usedByFile.get(target);
    if (!names) {
      names = new Set();
      usedByFile.set(target, names);
    }
    names.add(name);
  };
  const nsBindings = new Map();
  const visit = node => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const target = resolveProductionTarget(fromRelPath, node.moduleSpecifier.text, productionSet);
      if (target && target !== fromRelPath && node.importClause) {
        if (node.importClause.name) markUsed(target, "default");
        const nb = node.importClause.namedBindings;
        if (nb && ts.isNamedImports(nb)) {
          for (const el of nb.elements) markUsed(target, (el.propertyName ?? el.name).text);
        } else if (nb && ts.isNamespaceImport(nb)) {
          nsBindings.set(nb.name.text, target);
        }
      }
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      const target = resolveProductionTarget(fromRelPath, node.moduleSpecifier.text, productionSet);
      if (target && target !== fromRelPath) {
        if (!node.exportClause || ts.isNamespaceExport(node.exportClause)) {
          markUsed(target, "*");
        } else if (ts.isNamedExports(node.exportClause)) {
          for (const el of node.exportClause.elements) markUsed(target, (el.propertyName ?? el.name).text);
        }
      }
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteral(node.argument.literal)) {
      const target = resolveProductionTarget(fromRelPath, node.argument.literal.text, productionSet);
      if (target && target !== fromRelPath) {
        if (!node.qualifier) {
          markUsed(target, "*");
        } else {
          let q = node.qualifier;
          while (ts.isQualifiedName(q)) q = q.left;
          markUsed(target, q.text);
        }
      }
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const spec = dynamicImportSpecifier(node);
      const target = spec ? resolveProductionTarget(fromRelPath, spec, productionSet) : undefined;
      if (target && target !== fromRelPath) {
        let unwrapped = node;
        while (unwrapped.parent && (ts.isParenthesizedExpression(unwrapped.parent) || ts.isAwaitExpression(unwrapped.parent))) {
          unwrapped = unwrapped.parent;
        }
        const parent = unwrapped.parent;
        if (parent && ts.isVariableDeclaration(parent) && ts.isObjectBindingPattern(parent.name)) {
          for (const el of parent.name.elements) {
            if (el.dotDotDotToken) markUsed(target, "*");
            else if (el.propertyName && (ts.isIdentifier(el.propertyName) || ts.isStringLiteral(el.propertyName))) {
              markUsed(target, el.propertyName.text);
            } else if (ts.isIdentifier(el.name)) {
              markUsed(target, el.name.text);
            } else {
              markUsed(target, "*");
            }
          }
        } else if (parent && ts.isPropertyAccessExpression(parent) && parent.expression === unwrapped) {
          markUsed(target, parent.name.text);
        } else {
          markUsed(target, "*");
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  if (nsBindings.size === 0) return;
  const visitNs = node => {
    if (ts.isIdentifier(node) && nsBindings.has(node.text)) {
      const parent = node.parent;
      const isDecl = parent && ts.isNamespaceImport(parent) && parent.name === node;
      const isPropName = parent && ts.isPropertyAccessExpression(parent) && parent.name === node;
      if (!isDecl && !isPropName) {
        const target = nsBindings.get(node.text);
        if (parent && ts.isPropertyAccessExpression(parent) && parent.expression === node) {
          markUsed(target, parent.name.text);
        } else if (parent && ts.isQualifiedName(parent) && parent.left === node) {
          markUsed(target, parent.right.text);
        } else {
          markUsed(target, "*");
        }
      }
    }
    ts.forEachChild(node, visitNs);
  };
  visitNs(sourceFile);
}

/** Exported symbols of non-entrypoint production files that no other src/ file or scripts/ .mjs file imports. */
export async function unusedProductionExports(root, productionFiles, scriptFiles = [], entrypoints = ENTRYPOINT_PRODUCTION_FILES) {
  const configPath = path.join(root, "tsconfig.json");
  const configFile = ts.readConfigFile(configPath, ts.sys.readFile);
  if (configFile.error) throw new Error(ts.flattenDiagnosticMessageText(configFile.error.messageText, "\n"));
  const parsed = ts.parseJsonConfigFileContent(configFile.config, ts.sys, root);
  const program = ts.createProgram({ rootNames: parsed.fileNames, options: parsed.options });
  const checker = program.getTypeChecker();
  const productionSet = new Set(productionFiles);
  const usedByFile = new Map();
  for (const sf of program.getSourceFiles()) {
    if (sf.isDeclarationFile) continue;
    const relPath = path.relative(root, sf.fileName).split(path.sep).join("/");
    if (!relPath.startsWith("src/")) continue;
    collectUsedExportsFromAst(sf, relPath, productionSet, usedByFile);
  }
  for (const scriptFile of scriptFiles) {
    if (!scriptFile.endsWith(".mjs")) continue;
    const text = await readFile(path.join(root, scriptFile), "utf8");
    const sf = ts.createSourceFile(path.join(root, scriptFile), text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
    collectUsedExportsFromAst(sf, scriptFile, productionSet, usedByFile);
  }
  const unused = [];
  for (const relPath of productionFiles) {
    if (entrypoints.has(relPath)) continue;
    const sf = program.getSourceFile(path.join(root, relPath));
    if (!sf) continue;
    const moduleSymbol = checker.getSymbolAtLocation(sf);
    if (!moduleSymbol) continue;
    const used = usedByFile.get(relPath);
    if (used?.has("*")) continue;
    for (const sym of checker.getExportsOfModule(moduleSymbol)) {
      const name = sym.getName();
      if (!used?.has(name)) unused.push(`${relPath}:${name}`);
    }
  }
  return unused.sort();
}

/** The facts the checks compare, from the current worktree. */
export async function collect(root = repoRoot) {
  const { stdout } = await exec("git", ["ls-files", "-ci", "--exclude-standard"], { cwd: root, maxBuffer: 64 * 1024 * 1024 });
  const ignoredTracked = stdout.split("\n").filter(Boolean).sort();
  const { stdout: artifacts } = await exec("git", ["ls-files", "--", "artifacts"], { cwd: root, maxBuffer: 64 * 1024 * 1024 });
  const trackedArtifacts = artifacts.split("\n").filter(Boolean).sort();
  const production = await countProductionTs({ root });
  const productionLoc = Object.fromEntries(production.files.map(file => [file.path, file.loc]).sort(([a], [b]) => a.localeCompare(b)));
  const srcTests = await walk(root, "src", rel => rel.endsWith(".test.ts"));
  const imported = new Set();
  const testTimers = {};
  for (const test of srcTests) {
    const text = await readFile(path.join(root, test), "utf8");
    for (const module of importedModules(test, text)) imported.add(module);
    const timers = timerCount(text);
    if (timers > 0) testTimers[test] = timers;
  }
  const scriptFiles = (await walk(root, "scripts", rel => /\.(?:mjs|sh)$/.test(rel))).sort();
  for (const test of scriptFiles.filter(file => file.endsWith(".test.mjs"))) {
    const timers = timerCount(await readFile(path.join(root, test), "utf8"));
    if (timers > 0) testTimers[test] = timers;
  }
  const texts = {};
  for (const file of scriptFiles) texts[file] = await readFile(path.join(root, file), "utf8");
  texts["package.json"] = await readFile(path.join(root, "package.json"), "utf8");
  if (existsSync(path.join(root, "scripts/README.md"))) texts["scripts/README.md"] = await readFile(path.join(root, "scripts/README.md"), "utf8");
  const unusedExports = await unusedProductionExports(root, Object.keys(productionLoc), scriptFiles);
  return {
    ignoredTracked,
    trackedArtifacts,
    productionLoc,
    untestedProduction: Object.keys(productionLoc).filter(file => !imported.has(file)).sort(),
    unreferencedScripts: unreferencedScripts(scriptFiles.filter(file => !file.endsWith(".test.mjs")), texts),
    testTimers: Object.fromEntries(Object.entries(testTimers).sort(([a], [b]) => a.localeCompare(b))),
    unusedExports
  };
}

/** Violations of the current facts against the baseline: only what is new relative to it. */
export function check(baseline, current) {
  const violations = [];
  const known = new Set(baseline.ignoredTracked);
  for (const file of current.ignoredTracked) if (!known.has(file)) violations.push({ rule: "ignored-tracked", file });
  const frozen = new Set(baseline.trackedArtifacts ?? []);
  for (const file of current.trackedArtifacts ?? []) if (!frozen.has(file)) violations.push({ rule: "new-tracked-artifact", file });
  for (const [file, loc] of Object.entries(current.productionLoc)) {
    const before = baseline.productionLoc[file];
    if (before === undefined && loc > LIMITS.newProductionLoc) violations.push({ rule: "new-production-size", file, loc, limit: LIMITS.newProductionLoc });
    if (before !== undefined && before > LIMITS.frozenProductionLoc && loc > before) violations.push({ rule: "frozen-production-growth", file, loc, limit: before });
  }
  for (const file of current.untestedProduction) {
    if (baseline.productionLoc[file] === undefined) violations.push({ rule: "new-production-untested", file });
  }
  const unreferenced = new Set(baseline.unreferencedScripts);
  for (const file of current.unreferencedScripts) if (!unreferenced.has(file)) violations.push({ rule: "unreferenced-script", file });
  for (const [file, count] of Object.entries(current.testTimers)) {
    const limit = baseline.testTimers[file] ?? 0;
    if (count > limit) violations.push({ rule: "test-timer", file, count, limit });
  }
  const knownUnusedExports = new Set(baseline.unusedExports ?? []);
  for (const entry of current.unusedExports ?? []) {
    if (!knownUnusedExports.has(entry)) violations.push({ rule: "unused-export", export: entry });
  }
  return violations;
}

export const toBaseline = current => ({ schema: SCHEMA, limits: LIMITS, ...current });

async function main(args) {
  const write = args.includes("--write-baseline");
  for (const arg of args) if (arg !== "--write-baseline") throw new Error(`unknown argument: ${arg}`);
  const current = await collect();
  const file = path.join(repoRoot, BASELINE_FILE);
  if (write) {
    await writeFile(file, `${JSON.stringify(toBaseline(current), null, 1)}\n`);
    console.log(JSON.stringify({ wrote: BASELINE_FILE }));
    return;
  }
  const baseline = JSON.parse(await readFile(file, "utf8"));
  if (baseline.schema !== SCHEMA) throw new Error(`${BASELINE_FILE} is not ${SCHEMA}`);
  const violations = check(baseline, current);
  console.log(JSON.stringify({ status: violations.length === 0 ? "PASS" : "FAIL", violations,
    debt: { ignoredTracked: current.ignoredTracked.length, trackedArtifacts: current.trackedArtifacts.length, untestedProduction: current.untestedProduction.length,
      unreferencedScripts: current.unreferencedScripts.length, testTimerFiles: Object.keys(current.testTimers).length, unusedExports: (current.unusedExports ?? []).length } }, null, 2));
  if (violations.length > 0) process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch(error => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
