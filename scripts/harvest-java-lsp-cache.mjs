#!/usr/bin/env node
// input: Optional --apply, cache/projects/dist overrides, installed runtime or checkout dist/.
// output: JSON janitor report; dry-run by default. Same rules as the daemon janitor.
// pos: Offline harvest of production JAVA_LSP_CACHE_BASE; never rm -rf the cache root.
import { existsSync, writeFileSync } from "node:fs";
import path from "node:path";
import { homedir, tmpdir } from "node:os";
import { pathToFileURL } from "node:url";

const projectRoot = path.resolve(import.meta.dirname, "..");
const REQUIRED_DIST_FILES = ["alias-registry.js", "worktree-cache-cleanup.js"];

export function parseHarvestArgs(argv) {
  let dryRun = true;
  let cacheBase;
  let projectsJson;
  let distRoot;
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index];
    if (value === "--dry-run") {
      dryRun = true;
    } else if (value === "--apply") {
      dryRun = false;
    } else if (value === "--cache-base") {
      cacheBase = requiredValue(argv, ++index, value);
    } else if (value === "--projects-json") {
      projectsJson = requiredValue(argv, ++index, value);
    } else if (value === "--dist-root") {
      distRoot = requiredValue(argv, ++index, value);
    } else if (value === "--help" || value === "-h") {
      return { help: true, dryRun: true };
    } else {
      throw new Error(`Unknown argument: ${value}`);
    }
  }
  return { dryRun, cacheBase, projectsJson, distRoot, help: false };
}

function requiredValue(argv, index, option) {
  const value = argv[index];
  if (!value || value.startsWith("--")) {
    throw new Error(`${option} requires a value.`);
  }
  return value;
}

function expandHomePath(value, env = process.env) {
  const home = env.HOME || homedir();
  if (value === "~") {
    return home;
  }
  if (value.startsWith(`~${path.sep}`) || value.startsWith("~/")) {
    return path.join(home, value.slice(2));
  }
  return path.resolve(value);
}

function hasCompiledHarvestModules(distDir) {
  return REQUIRED_DIST_FILES.every(file => existsSync(path.join(distDir, file)));
}

export function resolveDefaultCacheBase(env = process.env) {
  const cacheBase = env.JAVA_LSP_CACHE_BASE?.trim();
  if (cacheBase) {
    return expandHomePath(cacheBase, env);
  }
  const cacheRoot = env.JAVA_LSP_CACHE_ROOT?.trim();
  if (cacheRoot) {
    return path.resolve(cacheRoot);
  }
  return path.join(env.HOME || homedir(), "Library", "Caches", "codex-java-lsp-ilv2");
}

export function resolveDistRoot(options = {}) {
  const env = options.env ?? process.env;
  const root = options.projectRoot ?? projectRoot;
  const explicit = options.distRoot?.trim();
  if (explicit) {
    const resolvedExplicit = expandHomePath(explicit, env);
    if (hasCompiledHarvestModules(resolvedExplicit)) {
      return resolvedExplicit;
    }
    throw new Error(
      `Compiled dist/ modules not found at --dist-root: ${resolvedExplicit}. ` +
      `Install the managed runtime (./install-runtime.sh) or run daemonctl.sh harvest-cache.`
    );
  }

  const runtimeDirRaw = env.CODEX_JAVA_LSP_RUNTIME_DIR?.trim();
  const runtimeDir = runtimeDirRaw
    ? expandHomePath(runtimeDirRaw, env)
    : path.join(env.HOME || homedir(), "Library", "Application Support", "codex-java-lsp-ilv2");
  const runtimeDist = path.join(runtimeDir, "current", "dist");
  if (hasCompiledHarvestModules(runtimeDist)) {
    return runtimeDist;
  }

  const checkoutDist = path.join(root, "dist");
  if (hasCompiledHarvestModules(checkoutDist)) {
    return checkoutDist;
  }

  throw new Error(
    `No compiled dist/ directory found for cache harvest. Checked:\n` +
    `  - ${runtimeDist}\n` +
    `  - ${checkoutDist}\n` +
    `Install the managed runtime (./install-runtime.sh) or run daemonctl.sh harvest-cache.`
  );
}

export async function loadPinRoots(projectsJson, distRoot) {
  const resolvedDistRoot = resolveDistRoot({ distRoot });
  const { AliasRegistry } = await import(pathToFileURL(path.join(resolvedDistRoot, "alias-registry.js")).href);
  const registry = new AliasRegistry(projectsJson);
  await registry.reloadIfChanged();
  return new Set(
    registry.aliases()
      .filter(alias => alias.lspEnabled)
      .map(alias => alias.root)
  );
}

export async function harvestJavaLspCache(options = {}) {
  const distRoot = resolveDistRoot({
    distRoot: options.distRoot,
    env: options.env,
    projectRoot: options.projectRoot
  });
  const { cleanupStaleWorktreeCaches } = await import(
    pathToFileURL(path.join(distRoot, "worktree-cache-cleanup.js")).href
  );
  const protectedRepoRoots = options.protectedRepoRoots
    ?? await loadPinRoots(options.projectsJson, distRoot);
  return cleanupStaleWorktreeCaches({
    cacheBase: options.cacheBase,
    dryRun: options.dryRun !== false,
    protectedRepoRoots
  });
}

function printHelp() {
  process.stdout.write(`Usage: node scripts/harvest-java-lsp-cache.mjs [--dry-run|--apply] [--cache-base <dir>] [--projects-json <file>] [--dist-root <dir>]

Default is --dry-run. --apply deletes dead-path / expired non-pin / overflow dirs
using the same janitor rules as the running daemon. Pin roots from projects.json
are never removed. Do not rm -rf the cache base.
`);
}

async function main(argv) {
  const args = parseHarvestArgs(argv);
  if (args.help) {
    printHelp();
    return;
  }
  const result = await harvestJavaLspCache({
    dryRun: args.dryRun,
    cacheBase: args.cacheBase,
    projectsJson: args.projectsJson,
    distRoot: args.distRoot
  });
  const cacheBase = args.cacheBase ?? resolveDefaultCacheBase(process.env);
  const report = {
    dryRun: args.dryRun,
    cacheBase,
    scanned: result.scanned,
    removed: result.removed,
    skipped: result.skipped,
    failures: result.failures,
    reclaimedFiles: result.reclaimedFiles ?? 0
  };
  if ((result.removedDirs?.length ?? 0) > 40) {
    const listPath = path.join(tmpdir(), `codex-java-lsp-harvest-${Date.now()}.txt`);
    writeFileSync(listPath, `${result.removedDirs.join("\n")}\n`);
    report.removedDirList = listPath;
    report.removedDirSample = result.removedDirs.slice(0, 8);
  } else {
    report.removedDirs = result.removedDirs;
  }
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  main(process.argv.slice(2)).catch(error => {
    console.error("[codex-java-lsp] cache harvest failed", error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
