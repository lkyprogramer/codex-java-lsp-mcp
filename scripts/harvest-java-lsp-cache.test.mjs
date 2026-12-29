import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import {
  parseHarvestArgs,
  resolveDefaultCacheBase,
  resolveDistRoot
} from "./harvest-java-lsp-cache.mjs";

const execFileAsync = promisify(execFile);
const scriptPath = path.join(import.meta.dirname, "harvest-java-lsp-cache.mjs");

async function writeStubDist(distDir, tag = "stub") {
  await mkdir(distDir, { recursive: true });
  await writeFile(
    path.join(distDir, "alias-registry.js"),
    `export class AliasRegistry {
  constructor(configPath) { this.configPath = configPath; }
  async reloadIfChanged() {}
  aliases() { return []; }
}
`
  );
  await writeFile(
    path.join(distDir, "worktree-cache-cleanup.js"),
    `export function cleanupStaleWorktreeCaches(options) {
  return {
    scanned: 0,
    removed: 0,
    skipped: 0,
    failures: 0,
    removedDirs: [],
    reclaimedFiles: 0,
    distTag: ${JSON.stringify(tag)},
    receivedCacheBase: options.cacheBase
  };
}
`
  );
}

test("harvest CLI defaults to dry-run and requires values for path flags", () => {
  assert.deepEqual(parseHarvestArgs([]), {
    dryRun: true,
    cacheBase: undefined,
    projectsJson: undefined,
    distRoot: undefined,
    help: false
  });
  assert.equal(parseHarvestArgs(["--apply"]).dryRun, false);
  assert.equal(parseHarvestArgs(["--apply", "--dry-run"]).dryRun, true);
  assert.equal(parseHarvestArgs(["--cache-base", "/tmp/cache"]).cacheBase, "/tmp/cache");
  assert.equal(parseHarvestArgs(["--projects-json", "/tmp/projects.json"]).projectsJson, "/tmp/projects.json");
  assert.equal(parseHarvestArgs(["--dist-root", "/tmp/runtime/current/dist"]).distRoot, "/tmp/runtime/current/dist");
  assert.throws(() => parseHarvestArgs(["--cache-base"]), /requires a value/);
  assert.throws(() => parseHarvestArgs(["--dist-root"]), /requires a value/);
  assert.throws(() => parseHarvestArgs(["--nope"]), /Unknown argument/);
});

test("resolveDefaultCacheBase defaults to ILV2 cache base and honors env overrides", () => {
  assert.equal(
    resolveDefaultCacheBase({ HOME: "/Users/dev" }),
    path.join("/Users/dev", "Library", "Caches", "codex-java-lsp-ilv2")
  );
  assert.equal(
    resolveDefaultCacheBase({ HOME: "/Users/dev", JAVA_LSP_CACHE_ROOT: "/tmp/legacy-root" }),
    path.resolve("/tmp/legacy-root")
  );
  assert.equal(
    resolveDefaultCacheBase({
      HOME: "/Users/dev",
      JAVA_LSP_CACHE_BASE: "~/custom-ilv2",
      JAVA_LSP_CACHE_ROOT: "/tmp/ignored-root"
    }),
    path.join("/Users/dev", "custom-ilv2")
  );
});

test("resolveDistRoot prefers explicit --dist-root, then installed runtime, then checkout dist fallback", async t => {
  const fixture = await mkdtemp(path.join(tmpdir(), "codex-java-lsp-harvest-dist-"));
  t.after(() => rm(fixture, { recursive: true, force: true }));

  const fakeHome = path.join(fixture, "home");
  const defaultRuntimeDist = path.join(fakeHome, "Library", "Application Support", "codex-java-lsp-ilv2", "current", "dist");
  const customRuntimeDir = path.join(fixture, "custom-runtime");
  const customRuntimeDist = path.join(customRuntimeDir, "current", "dist");
  const explicitDist = path.join(fixture, "explicit-dist");
  const fakeProjectRoot = path.join(fixture, "checkout");
  const checkoutDist = path.join(fakeProjectRoot, "dist");

  // Neither runtime nor checkout dist exists -> actionable error.
  assert.throws(
    () => resolveDistRoot({ env: { HOME: fakeHome }, projectRoot: fakeProjectRoot }),
    error => {
      assert.match(error.message, /No compiled dist\/ directory found/);
      assert.match(error.message, /install-runtime\.sh/);
      assert.match(error.message, /daemonctl\.sh harvest-cache/);
      return true;
    }
  );

  // Checkout dist works as fallback when installed runtime is absent.
  await writeStubDist(checkoutDist, "checkout");
  assert.equal(
    resolveDistRoot({ env: { HOME: fakeHome }, projectRoot: fakeProjectRoot }),
    checkoutDist
  );

  // Default installed runtime dist takes precedence over checkout dist.
  await writeStubDist(defaultRuntimeDist, "default-runtime");
  assert.equal(
    resolveDistRoot({ env: { HOME: fakeHome }, projectRoot: fakeProjectRoot }),
    defaultRuntimeDist
  );

  // CODEX_JAVA_LSP_RUNTIME_DIR takes precedence over default home runtime.
  await writeStubDist(customRuntimeDist, "custom-runtime");
  assert.equal(
    resolveDistRoot({
      env: { HOME: fakeHome, CODEX_JAVA_LSP_RUNTIME_DIR: customRuntimeDir },
      projectRoot: fakeProjectRoot
    }),
    customRuntimeDist
  );

  // Explicit --dist-root takes highest precedence.
  await writeStubDist(explicitDist, "explicit");
  assert.equal(
    resolveDistRoot({
      distRoot: explicitDist,
      env: { HOME: fakeHome, CODEX_JAVA_LSP_RUNTIME_DIR: customRuntimeDir },
      projectRoot: fakeProjectRoot
    }),
    explicitDist
  );

  // Explicit --dist-root that is missing modules fails instead of silently falling back.
  assert.throws(
    () => resolveDistRoot({
      distRoot: path.join(fixture, "missing-dist"),
      env: { HOME: fakeHome, CODEX_JAVA_LSP_RUNTIME_DIR: customRuntimeDir },
      projectRoot: fakeProjectRoot
    }),
    /Compiled dist\/ modules not found at --dist-root/
  );
});

test("harvest CLI runs against installed runtime dist and reports ILV2 cache base by default", async t => {
  const fixture = await mkdtemp(path.join(tmpdir(), "codex-java-lsp-harvest-cli-"));
  t.after(() => rm(fixture, { recursive: true, force: true }));

  const fakeHome = path.join(fixture, "home");
  const runtimeDir = path.join(fixture, "runtime");
  await writeStubDist(path.join(runtimeDir, "current", "dist"), "runtime");

  const { stdout } = await execFileAsync(process.execPath, [scriptPath], {
    env: {
      PATH: process.env.PATH ?? "",
      HOME: fakeHome,
      CODEX_JAVA_LSP_RUNTIME_DIR: runtimeDir
    }
  });
  const report = JSON.parse(stdout);
  assert.equal(report.dryRun, true);
  assert.equal(report.cacheBase, path.join(fakeHome, "Library", "Caches", "codex-java-lsp-ilv2"));
  assert.equal(report.scanned, 0);
});

test("harvest CLI exits non-zero with clear recovery message when explicit --dist-root is missing", async t => {
  const fixture = await mkdtemp(path.join(tmpdir(), "codex-java-lsp-harvest-missing-"));
  t.after(() => rm(fixture, { recursive: true, force: true }));

  const missingDist = path.join(fixture, "no-such-dist");
  await assert.rejects(
    execFileAsync(process.execPath, [scriptPath, "--dist-root", missingDist], {
      env: { PATH: process.env.PATH ?? "", HOME: fixture }
    }),
    error => {
      assert.equal(error.code, 1);
      assert.match(error.stderr, /Compiled dist\/ modules not found at --dist-root/);
      assert.match(error.stderr, /daemonctl\.sh harvest-cache/);
      assert.doesNotMatch(error.stderr, /ERR_MODULE_NOT_FOUND/);
      return true;
    }
  );
});

