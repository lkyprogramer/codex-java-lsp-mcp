import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { AliasRegistry } from "./alias-registry.js";

function configPathFor(): { dir: string; configPath: string } {
  const dir = mkdtempSync(path.join(tmpdir(), "alias-registry-"));
  return { dir, configPath: path.join(dir, "projects.json") };
}

function validConfig(id: string): string {
  return JSON.stringify({
    aliases: [{ id, root: path.join(tmpdir(), id), lspEnabled: false }]
  });
}

test("loads a valid config and exposes its aliases", async () => {
  const { configPath } = configPathFor();
  writeFileSync(configPath, validConfig("repo-a"));
  const registry = new AliasRegistry(configPath);
  await registry.reloadIfChanged();
  assert.equal(registry.aliases()[0].id, "repo-a");
  assert.equal(registry.status().lastReloadError, undefined);
});

test("a broken first load throws: there is no last-known-good to fall back to", async () => {
  const { configPath } = configPathFor();
  writeFileSync(configPath, "{broken");
  const registry = new AliasRegistry(configPath);
  await assert.rejects(() => registry.reloadIfChanged());
});

test("AliasRegistry retains last known good config when a reload is invalid JSON", async () => {
  const { configPath } = configPathFor();
  writeFileSync(configPath, validConfig("repo-a"));
  const registry = new AliasRegistry(configPath);
  await registry.reloadIfChanged();
  assert.equal(registry.aliases()[0].id, "repo-a");

  writeFileSync(configPath, "{broken");
  await registry.reloadIfChanged();

  assert.equal(registry.aliases()[0].id, "repo-a");
  assert.match(registry.status().lastReloadError ?? "", /JSON/);
});

test("AliasRegistry retains last known good config when a reload has a schema violation", async () => {
  const { configPath } = configPathFor();
  writeFileSync(configPath, validConfig("repo-a"));
  const registry = new AliasRegistry(configPath);
  await registry.reloadIfChanged();
  assert.equal(registry.aliases()[0].id, "repo-a");

  // Valid JSON, invalid shape: `root` must be absolute.
  writeFileSync(configPath, JSON.stringify({ aliases: [{ id: "repo-b", root: "relative/path" }] }));
  await registry.reloadIfChanged();

  assert.equal(registry.aliases()[0].id, "repo-a", "the last-known-good config survives a schema violation too");
  assert.ok(registry.status().lastReloadError, "the schema error is recorded");
});

test("deleting the config file clears aliases and any prior reload error", async () => {
  const { configPath } = configPathFor();
  writeFileSync(configPath, validConfig("repo-a"));
  const registry = new AliasRegistry(configPath);
  await registry.reloadIfChanged();

  writeFileSync(configPath, "{broken");
  await registry.reloadIfChanged();
  assert.ok(registry.status().lastReloadError);

  rmSync(configPath);
  await registry.reloadIfChanged();

  assert.deepEqual(registry.aliases(), []);
  assert.equal(registry.status().lastReloadError, undefined, "deletion is a valid state, not a lingering error");
});

test("worktree reclaim keeps the binding when a fixed alias cannot be resolved", t => {
  const { dir, configPath } = configPathFor();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const target = path.join(dir, "target");
  const other = path.join(dir, "other");
  const alias = path.join(dir, "alias");
  mkdirSync(target);
  mkdirSync(other);
  symlinkSync(target, alias);
  writeFileSync(configPath, JSON.stringify({ aliases: [{ id: "fixed", root: alias, lspEnabled: true }] }));
  const registry = new AliasRegistry(configPath);
  const canonicalTarget = realpathSync.native(target);
  assert.equal(registry.isUnpinnedForReclaim(canonicalTarget), false);
  assert.equal(registry.isUnpinnedForReclaim(realpathSync.native(other)), true);

  rmSync(alias);
  symlinkSync("alias", alias);
  assert.throws(() => realpathSync.native(alias), { code: "ELOOP" });
  assert.equal(registry.isUnpinnedForReclaim(canonicalTarget), false);
});

test("post-startup reload failures log to console.error while keeping last-known-good aliases", async t => {
  const { dir, configPath } = configPathFor();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(configPath, validConfig("repo-a"));
  const registry = new AliasRegistry(configPath);
  await registry.reloadIfChanged();

  const logged: string[] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => {
    logged.push(args.map(String).join(" "));
  };
  t.after(() => {
    console.error = originalError;
  });

  writeFileSync(configPath, "{broken");
  await registry.reloadIfChanged();
  assert.equal(registry.aliases()[0].id, "repo-a");
  assert.ok(registry.status().lastReloadError);
  assert.ok(registry.status().lastReloadErrorAt);
  assert.ok(logged.some(line => line.includes("failed to reload") && line.includes("JSON")));

  logged.length = 0;
  writeFileSync(configPath, JSON.stringify({ aliases: [{ id: "repo-b", root: "relative/path" }] }));
  await registry.reloadIfChanged();
  assert.equal(registry.aliases()[0].id, "repo-a");
  assert.ok(registry.status().lastReloadError);
  assert.ok(logged.some(line => line.includes("failed to reload") && line.includes("absolute path")));
});

test("isUnpinnedForReclaim skips ENOENT and ENOTDIR aliases while keeping valid pins and failing closed on ELOOP and malformed config", t => {
  const { dir, configPath } = configPathFor();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pinned = path.join(dir, "pinned");
  const unpinned = path.join(dir, "unpinned");
  const deleted = path.join(dir, "deleted");
  const regularFile = path.join(dir, "not-a-dir");
  const notDirChild = path.join(regularFile, "child");
  mkdirSync(pinned);
  mkdirSync(unpinned);
  writeFileSync(regularFile, "plain file");

  writeFileSync(configPath, JSON.stringify({
    aliases: [
      { id: "stale-enoent", root: deleted, lspEnabled: true },
      { id: "stale-enotdir", root: notDirChild, lspEnabled: true },
      { id: "active-pin", root: pinned, lspEnabled: true }
    ]
  }));
  const registry = new AliasRegistry(configPath);
  const canonicalPinned = realpathSync.native(pinned);
  const canonicalUnpinned = realpathSync.native(unpinned);

  assert.equal(registry.isUnpinnedForReclaim(canonicalUnpinned), true, "missing ENOENT/ENOTDIR aliases must not block reclaim of unpinned worktrees");
  assert.equal(registry.isUnpinnedForReclaim(canonicalPinned), false, "valid pinned alias after stale entries must remain protected");

  const loopAlias = path.join(dir, "loop");
  symlinkSync("loop", loopAlias);
  writeFileSync(configPath, JSON.stringify({
    aliases: [
      { id: "stale-enoent", root: deleted, lspEnabled: true },
      { id: "loop", root: loopAlias, lspEnabled: true }
    ]
  }));
  assert.equal(registry.isUnpinnedForReclaim(canonicalUnpinned), false, "ELOOP must still fail closed");

  writeFileSync(configPath, "{broken");
  assert.equal(registry.isUnpinnedForReclaim(canonicalUnpinned), false, "malformed projects.json must still fail closed");
});

test("legacy aliases and explicit pins use the same canonical protection roots", async t => {
  const { dir, configPath } = configPathFor();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pinnedRoot = path.join(dir, "工作树");
  const unpinnedRoot = path.join(dir, "unpinned");
  const link = path.join(dir, "link");
  mkdirSync(pinnedRoot);
  mkdirSync(unpinnedRoot);
  symlinkSync(pinnedRoot, link);
  writeFileSync(configPath, JSON.stringify({ aliases: [
    { id: "first", root: pinnedRoot, pinned: false, lspEnabled: true },
    { id: "legacy", root: link, lspEnabled: true },
    { id: "duplicate", root: pinnedRoot, pinned: true, lspEnabled: false },
    { id: "disabled", root: unpinnedRoot, pinned: false, lspEnabled: true }
  ] }));
  const registry = new AliasRegistry(configPath);
  await registry.reloadIfChanged();

  const canonicalPin = realpathSync.native(pinnedRoot);
  assert.deepEqual(registry.pinnedAliases().map(alias => [alias.id, alias.root]), [["legacy", canonicalPin]]);
  assert.equal(registry.isUnpinnedForReclaim(canonicalPin), false);
  assert.equal(registry.isUnpinnedForReclaim(realpathSync.native(unpinnedRoot)), true);
});
