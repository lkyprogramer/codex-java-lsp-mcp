#!/usr/bin/env node
// input: Optional --apply, cache/projects overrides, built dist/.
// output: JSON janitor report; dry-run by default. Same rules as the daemon janitor.
// pos: Offline harvest of production JAVA_LSP_CACHE_BASE; never rm -rf the cache root.
import { statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const projectRoot = path.resolve(import.meta.dirname, "..");

export function parseHarvestArgs(argv) {
  let tokens;
  try {
    ({ tokens } = parseArgs({
      args: argv,
      options: {
        "dry-run": { type: "boolean" }, apply: { type: "boolean" },
        "cache-base": { type: "string" }, "projects-json": { type: "string" },
        help: { type: "boolean", short: "h" }
      },
      strict: true,
      allowPositionals: false,
      tokens: true
    }));
  } catch (error) {
    if (error.code === "ERR_PARSE_ARGS_INVALID_OPTION_VALUE") throw new Error(`${error.message} (requires a value).`, { cause: error });
    throw new Error(`Unknown argument: ${error.message}`, { cause: error });
  }
  let dryRun = true;
  let cacheBase;
  let projectsJson;
  for (const token of tokens) {
    if (token.kind !== "option") throw new Error(`Unknown argument: ${token.value ?? "--"}`);
    if (token.name === "help") return { help: true, dryRun: true };
    if (token.name === "dry-run") dryRun = true;
    else if (token.name === "apply") dryRun = false;
    else {
      if (!token.value || token.value === "-h" || token.value.startsWith("--")) throw new Error(`${token.rawName} requires a value.`);
      if (token.name === "cache-base") cacheBase = token.value;
      else if (token.name === "projects-json") projectsJson = token.value;
    }
  }
  return { dryRun, cacheBase, projectsJson, help: false };
}

export async function loadPinRoots(projectsJson, distRoot = path.join(projectRoot, "dist")) {
  const { AliasRegistry } = await import(pathToFileURL(path.join(distRoot, "alias-registry.js")).href);
  const registry = new AliasRegistry(projectsJson);
  await registry.reloadIfChanged();
  return new Set(
    registry.aliases()
      .filter(alias => alias.pinned ?? alias.lspEnabled ?? false)
      .map(alias => alias.root)
  );
}

export async function harvestJavaLspCache(options = {}) {
  const distRoot = options.distRoot ?? path.join(projectRoot, "dist");
  const [{ cleanupStaleWorktreeCaches }, { repoCacheBase }] = await Promise.all([
    import(pathToFileURL(path.join(distRoot, "worktree-cache-cleanup.js")).href),
    import(pathToFileURL(path.join(distRoot, "repo-layout.js")).href)
  ]);
  const cacheBase = options.cacheBase ?? repoCacheBase();
  const projects = options.projectsJson ?? process.env.JAVA_LSP_PROJECTS_JSON;
  if (options.dryRun === false && !options.protectedRepoRoots && projects && !statSync(projects).isFile()) {
    throw new Error(`Expected a projects file: ${projects}`);
  }
  const protectedRepoRoots = options.protectedRepoRoots
    ?? await loadPinRoots(options.projectsJson, distRoot);
  const result = cleanupStaleWorktreeCaches({
    cacheBase,
    dryRun: options.dryRun !== false,
    protectedRepoRoots
  });
  return { ...result, cacheBase };
}

function printHelp() {
  process.stdout.write(`Usage: node scripts/harvest-java-lsp-cache.mjs [--dry-run|--apply] [--cache-base <dir>] [--projects-json <file>]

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
    projectsJson: args.projectsJson
  });
  const report = {
    dryRun: args.dryRun,
    cacheBase: result.cacheBase,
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
