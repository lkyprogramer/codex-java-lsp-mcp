import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parseHarvestArgs } from "./harvest-java-lsp-cache.mjs";

test("harvest CLI defaults to dry-run and requires values for path flags", () => {
  assert.deepEqual(parseHarvestArgs([]), { dryRun: true, cacheBase: undefined, projectsJson: undefined, help: false });
  assert.equal(parseHarvestArgs(["--apply"]).dryRun, false);
  assert.equal(parseHarvestArgs(["--apply", "--dry-run"]).dryRun, true);
  assert.equal(parseHarvestArgs(["--cache-base", "/tmp/cache"]).cacheBase, "/tmp/cache");
  assert.throws(() => parseHarvestArgs(["--cache-base"]), /requires a value/);
  assert.throws(() => parseHarvestArgs(["--apply", "--projects-json", "-h"]), /requires a value/);
  assert.throws(() => parseHarvestArgs(["--nope"]), /Unknown argument/);
});

test("harvest CLI reports the cache root actually scanned", async t => {
  const cache = await mkdtemp(path.join(tmpdir(), "java-harvest-cache-"));
  t.after(() => rm(cache, { recursive: true, force: true }));
  const script = fileURLToPath(new URL("./harvest-java-lsp-cache.mjs", import.meta.url));
  const result = spawnSync(process.execPath, [script, "--projects-json", path.join(cache, "projects.json")], {
    encoding: "utf8",
    env: { ...process.env, JAVA_LSP_CACHE_BASE: "", JAVA_LSP_CACHE_ROOT: cache },
    timeout: 5000
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).cacheBase, cache);
});


test("harvest CLI refuses to apply with a missing explicit pin registry", async t => {
  const cache = await mkdtemp(path.join(tmpdir(), "java-harvest-missing-"));
  t.after(() => rm(cache, { recursive: true, force: true }));
  const script = fileURLToPath(new URL("./harvest-java-lsp-cache.mjs", import.meta.url));
  const result = spawnSync(process.execPath, [script, "--apply", "--cache-base", cache,
    "--projects-json", path.join(cache, "missing.json")], { encoding: "utf8" });
  assert.ifError(result.error);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /missing.json/);
});
