import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmod, cp, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { AliasRegistry } from "../../alias-registry.js";
import { JavaLspApplication } from "../../application.js";
import { assertOwnerLock, ownerCacheRoot } from "../../mac-platform/owner-lock.js";
import { createMcpServer } from "../../mcp-server-factory.js";
import { DeadlineBudget } from "../../runtime/deadline-budget.js";
import { deferred } from "../../test-support/deferred.test.js";
import { ownerFixture } from "../../test-support/owner-fixture.js";
import { readBinding, workspaceDir } from "./binding.js";
import { IndexOwner, type IndexOwnerOptions } from "./index-owner.js";
import { PUBLICATION_HISTORY_FILE, type SnapshotPublication } from "./publication-history.js";
import { SnapshotStore } from "./snapshot-store.js";
import { MANIFEST_FILE, readSealedManifest } from "./seal.js";
import { WorktreeIdle, WORKTREE_IDLE_MS } from "./worktree-idle.js";

const fixturesRoot = path.resolve(import.meta.dirname, "../../../fixtures/java-index-v2");

async function until(probe: () => unknown): Promise<void> {
  const deadline = performance.now() + 15_000;
  while (!probe()) {
    assert.ok(performance.now() < deadline, "isolated static index did not settle");
    await delay(10);
  }
}

async function linkedWorktreeFixture(dir: string) {
  const main = path.join(dir, "main");
  await cp(fixturesRoot, main, { recursive: true });
  const worktree = path.join(dir, "linked");
  const git = (...args: string[]) => execFileSync("/usr/bin/git", ["-C", main, "-c", "core.hooksPath=/dev/null", ...args]);
  git("init", "-q");
  git("add", ".");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "fixture");
  git("worktree", "add", "-q", "--detach", worktree);
  await writeFile(path.join(worktree, "untracked.txt"), "retain this file\n");
  const assertGitWorktreeRemains = async () => {
    assert.equal(await readFile(path.join(worktree, "untracked.txt"), "utf8"), "retain this file\n");
    assert.ok(git("worktree", "list", "--porcelain").toString().includes(worktree));
  };
  return { main, worktree, assertGitWorktreeRemains };
}

async function bound(owner: IndexOwner, root: string, timeoutMs = 60_000) {
  const published = deferred<void>();
  const unsubscribe = owner.onPublished(event => {
    if (event.canonicalRoot === root) published.resolve();
  });
  try {
    const workspace = await owner.workspace(root);
    await DeadlineBudget.fromTimeout(timeoutMs).race(`fixture publication for ${root}`, published.promise);
    const binding = owner.store.binding(workspace.workspaceId);
    assert.ok(binding);
    assert.equal(workspace.trackerStatus(), "FRESH");
    return { workspace, binding };
  } finally {
    unsubscribe();
  }
}

function fakeTrackerSource(): NonNullable<IndexOwnerOptions["trackerSource"]> {
  return () => async () => ({
    epoch: randomBytes(16).toString("hex"), fence: async () => {}, stop: async () => {},
    closed: new Promise<void>(() => undefined)
  });
}

test("48-hour GC uses the last static read across restart and respects pins and shared leases", { timeout: 120_000 }, async t => {
  const { dir, owners } = await ownerFixture(t, "ilv2-worktree-idle-restart-");
  const { main, worktree, assertGitWorktreeRemains } = await linkedWorktreeFixture(dir);
  const cacheRoot = path.join(dir, "cache");
  const observedAt = 1_800_000_000_000;
  let wall = observedAt;
  let monotonic = 0;
  let pinned = false;
  const options: IndexOwnerOptions = {
    cacheRoot, trackerSource: fakeTrackerSource(), roundDelayMs: 5, gcCycleMs: 3_600_000,
    worktreeIdle: { mode: "enforce", isUnpinned: root => root === worktree && !pinned, now: () => monotonic, wallNow: () => wall }
  };
  const first = await IndexOwner.open(options);
  owners.push(first);
  const { binding: mainBinding } = await bound(first, main);
  const { binding } = await bound(first, worktree);
  const { workspaceId, snapshotId } = binding;
  assert.equal(snapshotId, mainBinding.snapshotId);
  await first.sweep();
  monotonic += 60_000;
  wall += 60_000;
  const lastAccessAt = wall;
  first.noteStaticRead(workspaceId);
  await first.stop();
  const observation = JSON.parse(await readFile(path.join(workspaceDir(first.store.layout, workspaceId), "observations.json"), "utf8"));
  assert.equal(observation.observedAt, observedAt);
  assert.equal(observation.lastAccessAt, lastAccessAt);

  monotonic = 0;
  wall = lastAccessAt + WORKTREE_IDLE_MS - 1;
  const reopened = await IndexOwner.open(options);
  owners.push(reopened);
  assert.deepEqual((await reopened.sweep())?.workspaces, []);
  assert.equal(reopened.store.binding(workspaceId)?.snapshotId, snapshotId);
  assert.deepEqual(reopened.status().worktreeIdle?.lastSweep, []);

  pinned = true;
  monotonic += 1;
  wall += 1;
  assert.deepEqual((await reopened.sweep())?.workspaces, []);
  assert.equal(reopened.store.binding(workspaceId)?.snapshotId, snapshotId);

  pinned = false;
  const shared = reopened.store.acquireBound(mainBinding.workspaceId, "request");
  assert.ok(shared);
  try {
    assert.deepEqual((await reopened.sweep())?.workspaces, []);
    assert.deepEqual(reopened.status().worktreeIdle?.lastSweep, [{ workspaceId, outcome: "leased" }]);
    assert.equal(reopened.store.binding(workspaceId)?.snapshotId, snapshotId);
  } finally {
    shared.lease.release();
  }
  const report = await reopened.sweep();
  assert.deepEqual(report?.workspaces, [workspaceId]);
  assert.deepEqual(report?.snapshots, []);
  assert.equal(reopened.store.binding(workspaceId), undefined);
  assert.equal(reopened.store.binding(mainBinding.workspaceId)?.snapshotId, snapshotId);
  await assertGitWorktreeRemains();
});

test("48-hour GC reclaims a v15 binding quarantined on restart using the first observation", { timeout: 120_000 }, async t => {
  const { dir, owners } = await ownerFixture(t, "ilv2-worktree-idle-v15-");
  const { worktree, assertGitWorktreeRemains } = await linkedWorktreeFixture(dir);
  const cacheRoot = path.join(dir, "cache");
  const observedAt = 1_800_000_000_000;
  let wall = observedAt;
  let monotonic = 0;
  const ownerOptions = { cacheRoot, trackerSource: fakeTrackerSource(), roundDelayMs: 5, gcCycleMs: 3_600_000 };
  const first = await IndexOwner.open(ownerOptions);
  owners.push(first);
  const { binding } = await bound(first, worktree);
  const { workspaceId, snapshotId } = binding;
  await first.sweep();
  await first.stop();

  const layout = first.store.layout;
  const manifest = await readSealedManifest(layout, snapshotId);
  const file = path.join(layout.snapshots, snapshotId, MANIFEST_FILE);
  await chmod(file, 0o644);
  await writeFile(file, JSON.stringify({ ...manifest, schemaVersion: 15 }));
  await chmod(file, 0o444);

  const options: IndexOwnerOptions = {
    ...ownerOptions,
    worktreeIdle: { mode: "enforce", isUnpinned: root => root === worktree, now: () => monotonic, wallNow: () => wall }
  };
  const quarantine = await IndexOwner.open(options);
  owners.push(quarantine);
  assert.deepEqual((await quarantine.sweep())?.workspaces, []);
  assert.equal(quarantine.store.acquireBound(workspaceId, "request"), undefined);
  const observation = JSON.parse(await readFile(path.join(workspaceDir(layout, workspaceId), "observations.json"), "utf8"));
  assert.equal(observation.observedAt, observedAt);
  assert.equal(observation.lastAccessAt, undefined);
  await quarantine.stop();

  wall = observedAt + WORKTREE_IDLE_MS - 1;
  const reopened = await IndexOwner.open(options);
  owners.push(reopened);
  assert.deepEqual((await reopened.sweep())?.workspaces, []);
  assert.equal(reopened.store.acquireBound(workspaceId, "request"), undefined);
  assert.deepEqual(reopened.store.seedCandidates("other-workspace", binding.buildKey), []);
  assert.equal(reopened.store.bindingVersionOf(workspaceId), binding.bindingVersion);
  assert.equal((await readBinding(layout, workspaceId))?.snapshotId, snapshotId);

  monotonic += 1;
  wall += 1;
  const report = await reopened.sweep();
  assert.deepEqual(report?.workspaces, [workspaceId]);
  assert.deepEqual(report?.snapshots, [snapshotId]);
  assert.equal(await readBinding(layout, workspaceId), undefined);
  await assertGitWorktreeRemains();
});

test("a missing idle checkpoint needs no startup write and a clean checkpoint is consumed before serving", async t => {
  const { dir } = await ownerFixture(t, "ilv2-idle-first-open-");
  const { store } = await SnapshotStore.open(dir);
  const checkpoint = path.join(store.layout.root, "idle-checkpoint.json");
  await chmod(store.layout.root, 0o555);
  let idle;
  try {
    idle = await WorktreeIdle.open(store, {});
    assert.ok(idle);
    await assert.rejects(readFile(checkpoint), { code: "ENOENT" });
  } finally {
    await chmod(store.layout.root, 0o755);
  }
  await idle.close();
  assert.ok(JSON.parse(await readFile(checkpoint, "utf8")).closedAt);
  await WorktreeIdle.open(store, {});
  await assert.rejects(readFile(checkpoint), { code: "ENOENT" });
});

test("a restart after disabled tracking cannot expire a worktree using an earlier checkpoint", async t => {
  const { dir, owners } = await ownerFixture(t, "ilv2-idle-disabled-");
  const { worktree } = await linkedWorktreeFixture(dir);
  const base = { cacheRoot: path.join(dir, "cache"), trackerSource: fakeTrackerSource(), roundDelayMs: 5, gcCycleMs: 3_600_000 };
  let wall = 1_800_000_000_000;
  let elapsed = 0;
  const options: IndexOwnerOptions = { ...base, worktreeIdle: {
    mode: "enforce", isUnpinned: () => true, now: () => elapsed, wallNow: () => wall
  } };
  const first = await IndexOwner.open(options);
  owners.push(first);
  const { binding } = await bound(first, worktree);
  await first.sweep();
  await first.stop();
  const disabled = await IndexOwner.open(base);
  owners.push(disabled);
  await disabled.stop();
  wall += WORKTREE_IDLE_MS;
  const restarted = await IndexOwner.open(options);
  owners.push(restarted);
  assert.deepEqual((await restarted.sweep())?.workspaces, []);
  elapsed = WORKTREE_IDLE_MS - 1;
  assert.deepEqual((await restarted.sweep())?.workspaces, []);
  elapsed++;
  assert.deepEqual((await restarted.sweep())?.workspaces, [binding.workspaceId]);
});

test("48-hour GC unbinds one real linked worktree and its next static MCP query reuses the shared snapshot",
  { timeout: 120_000, skip: !process.env.ILV2_OWNER_CACHE_ROOT }, async t => {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), "ilv2-worktree-idle-case-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { main, worktree, assertGitWorktreeRemains } = await linkedWorktreeFixture(dir);
  const config = path.join(dir, "projects.json");
  const registry = new AliasRegistry(config);
  const mainPin = { id: "fixture-main", root: main, lspEnabled: true };
  const writePins = (...aliases: typeof mainPin[]) => writeFile(config, JSON.stringify({ aliases }));
  await writePins(mainPin);
  await registry.reloadIfChanged();
  let now = 0;
  const wallOrigin = 1_800_000_000_000;
  const wallNow = () => wallOrigin + now;
  const cache = ownerCacheRoot()!;
  const owner = await IndexOwner.open({ cacheRoot: cache, assertOwner: assertOwnerLock, gcCycleMs: 3_600_000,
    worktreeIdle: { mode: "enforce", isUnpinned: root => registry.isUnpinnedForReclaim(root), now: () => now, wallNow } });
  t.after(() => owner.stop());
  const first = await bound(owner, main, 15_000);
  await until(() => !first.workspace.roundInFlight);
  const linked = await bound(owner, worktree, 15_000);
  await until(() => !linked.workspace.roundInFlight);
  assert.equal(linked.binding.snapshotId, first.binding.snapshotId);
  const { workspaceId } = linked.workspace;
  const snapshotId = first.binding.snapshotId;
  const app = new JavaLspApplication({ registry, index: async () => owner, cacheJanitorIntervalMs: 0,
    cleanup: () => ({ scanned: 0, removed: 0, skipped: 0, failures: 0, removedDirs: [], reclaimedFiles: 0 }) });
  const server = createMcpServer(app);
  const client = new Client({ name: "worktree-gc-test", version: "1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await app.initialize();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const call = async (name: string, args: Record<string, unknown>, allowNotReady = false) => {
      const result = await client.callTool({ name, arguments: { repoRoot: worktree, ...args } });
      const content = (result.content as Array<{ type: string; text?: string }>).find(item => item.type === "text")?.text;
      assert.ok(content);
      if (allowNotReady && result.isError) {
        assert.match(content, /NOT_READY|index, which is not ready/i);
        return undefined;
      }
      assert.notEqual(result.isError, true, content);
      return JSON.parse(content);
    };
    const symbol = (allowNotReady = false) => call("java_symbol",
      { operation: "query", query: "OrderService", searchMode: "exact", preview: "none" }, allowNotReady);
    await owner.sweep(); // Enroll the existing binding.
    now = WORKTREE_IDLE_MS - 1;
    const before = await symbol();
    assert.equal(before.indexView.snapshotId, snapshotId);
    assert.ok(before.candidates.length > 0, "the static MCP query found the indexed Java declaration");
    const renewed = now;
    now = renewed + WORKTREE_IDLE_MS - 1;
    await owner.sweep();
    assert.ok(owner.store.binding(workspaceId));
    now += 1;
    assert.equal((await call("java_status", { start: false })).started, false);
    await writeFile(config, "{ invalid");
    await registry.reloadIfChanged();
    assert.ok(registry.status().lastReloadError);
    await owner.sweep();
    assert.ok(owner.store.binding(workspaceId));
    await writePins(mainPin, { id: "fixture-linked", root: worktree, lspEnabled: true });
    await owner.sweep(); // The registry's ordinary request snapshot is still the old config.
    assert.ok(owner.store.binding(workspaceId));
    await writePins(mainPin);
    const shared = owner.store.acquireBound(first.workspace.workspaceId, "request")!;
    try {
      await owner.sweep();
      assert.ok(owner.store.binding(workspaceId), "a shared lease must defer the worktree unlink");
    } finally { shared.lease.release(); }
    await owner.retire(main); // Release worker connections; the pinned binding stays on disk.
    await until(() => owner.store.leaseCount(snapshotId) === 0);
    const report = await owner.sweep();
    assert.deepEqual(report?.workspaces, [workspaceId]);
    assert.deepEqual(report?.snapshots, []);
    assert.equal(owner.store.binding(first.workspace.workspaceId)?.snapshotId, snapshotId);
    assert.equal(owner.store.binding(workspaceId), undefined);
    await assertGitWorktreeRemains();
    // Normal first request can return NOT_READY while a verified sibling seed is prepared.
    await symbol(true);
    await until(() => owner.store.binding(workspaceId));
    const after = await symbol();
    assert.equal(after.indexView.snapshotId, snapshotId);
    assert.deepEqual(after.candidates, before.candidates);
    const publications = (await readFile(path.join(owner.store.layout.root, PUBLICATION_HISTORY_FILE), "utf8"))
      .trimEnd().split("\n").map(line => JSON.parse(line) as SnapshotPublication);
    assert.deepEqual(publications.filter(row => row.workspaceId === workspaceId).map(row => row.actualBuildMode), ["none", "none"]);
    t.diagnostic(`48h: unbound=${workspaceId}; retained and rebound snapshot=${snapshotId}; worktree builds=0; JDT started=false`);
  } finally {
    await client.close();
    await server.close();
    await app.close();
    await owner.stop();
  }
  const reopenedAt = now + WORKTREE_IDLE_MS - 1;
  let reopenedNow = 0;
  const reopened = await IndexOwner.open({ cacheRoot: cache, assertOwner: assertOwnerLock, gcCycleMs: 3_600_000,
    worktreeIdle: { mode: "observe", isUnpinned: root => registry.isUnpinnedForReclaim(root),
      now: () => reopenedNow, wallNow: () => wallOrigin + reopenedAt + reopenedNow } });
  try {
    await reopened.sweep();
    assert.deepEqual(reopened.status().worktreeIdle?.lastSweep, []);
    assert.equal(reopened.store.binding(workspaceId)?.snapshotId, snapshotId);
    reopenedNow += 1;
    await reopened.sweep();
    assert.deepEqual(reopened.status().worktreeIdle?.lastSweep, [{ workspaceId, outcome: "eligible" }]);
    assert.equal(reopened.store.binding(workspaceId)?.snapshotId, snapshotId);
  } finally {
    await reopened.stop();
  }
});

test("WorktreeIdle respects custom idleMs and IndexOwner.status reports it", async t => {
  const { dir, owners } = await ownerFixture(t, "ilv2-worktree-custom-idle-");
  const { store } = await SnapshotStore.open(path.join(dir, "store"));
  let monotonic = 1_000;
  let wall = 1_800_000_000_000;
  const customIdleMs = 60_000;
  const idle = await WorktreeIdle.open(store, { idleMs: customIdleMs, now: () => monotonic, wallNow: () => wall });
  assert.ok(idle);
  assert.equal(idle.idleMs, customIdleMs);
  await idle.observe("ws-custom");
  assert.equal(idle.expired("ws-custom"), false);
  monotonic += customIdleMs - 1;
  wall += customIdleMs - 1;
  assert.equal(idle.expired("ws-custom"), false);
  monotonic += 1;
  wall += 1;
  assert.equal(idle.expired("ws-custom"), true);
  await idle.close();

  const owner = await IndexOwner.open({
    cacheRoot: path.join(dir, "owner-cache"),
    gc: false,
    worktreeIdle: { mode: "observe", idleMs: customIdleMs, isUnpinned: () => true }
  });
  owners.push(owner);
  assert.deepEqual(owner.status().worktreeIdle, { mode: "observe", idleMs: customIdleMs, lastSweep: [] });

  const defaultOwner = await IndexOwner.open({
    cacheRoot: path.join(dir, "owner-default-cache"),
    gc: false,
    worktreeIdle: { mode: "enforce", isUnpinned: () => true }
  });
  owners.push(defaultOwner);
  assert.deepEqual(defaultOwner.status().worktreeIdle, { mode: "enforce", idleMs: WORKTREE_IDLE_MS, lastSweep: [] });
});
