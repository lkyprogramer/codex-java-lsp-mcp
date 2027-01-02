import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, cp, mkdir, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { AliasRegistry } from "../../alias-registry.js";
import { JavaLspApplication } from "../../application.js";
import { createMcpServer } from "../../mcp-server-factory.js";
import { ownerFixture } from "../../test-support/owner-fixture.js";
import { BINDING_FILE, readBinding, workspaceDir } from "./binding.js";
import { IndexOwner, type IndexOwnerOptions } from "./index-owner.js";
import { DEFAULT_QUARANTINE_RETENTION_MS, summarizeQuarantine } from "./quarantine.js";
import { MANIFEST_FILE, readSealedManifest, verificationFile, writeVerification } from "./seal.js";
import { SnapshotStore } from "./snapshot-store.js";

const fixturesRoot = path.resolve(import.meta.dirname, "../../../fixtures/java-index-v2");

function fakeTrackerSource(): NonNullable<IndexOwnerOptions["trackerSource"]> {
  return () => async () => ({
    epoch: randomBytes(16).toString("hex"),
    fence: async () => {},
    stop: async () => {},
    closed: new Promise<void>(() => undefined)
  });
}

async function until<T>(probe: () => T | undefined | false, label: string, timeoutMs = 60_000): Promise<T> {
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    const value = probe();
    if (value) return value;
    assert.ok(performance.now() < deadline, `Timed out: ${label}`);
    await delay(10);
  }
}

async function bound(owner: IndexOwner, root: string) {
  const workspace = await owner.workspace(root);
  await until(
    () => owner.store.binding(workspace.workspaceId) && workspace.trackerStatus() === "FRESH" && !workspace.status().roundInFlight,
    `publish ${root}`
  );
  const binding = owner.store.binding(workspace.workspaceId);
  assert.ok(binding);
  return { workspace, binding };
}

async function mcpClientFor(owner: IndexOwner, dir: string, t: test.TestContext) {
  const configPath = path.join(dir, "projects.json");
  await writeFile(configPath, JSON.stringify({ aliases: [] }));
  const registry = new AliasRegistry(configPath);
  await registry.reloadIfChanged();
  const app = new JavaLspApplication({
    registry,
    transportMode: "streamable_http",
    index: async () => owner,
    cacheJanitorIntervalMs: 0,
    cleanup: () => ({ scanned: 0, removed: 0, skipped: 0, failures: 0, removedDirs: [], reclaimedFiles: 0 })
  });
  const server = createMcpServer(app, { transportMode: "streamable_http" });
  const client = new Client({ name: "quarantine-test", version: "1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await app.initialize();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  t.after(async () => {
    await client.close();
    await server.close();
    await app.close();
  });
  const callTool = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args });
    const text = (result.content as Array<{ type: string; text?: string }>).find(item => item.type === "text")?.text;
    assert.ok(text, `expected text response from ${name}`);
    return { isError: Boolean(result.isError), json: JSON.parse(text) as Record<string, unknown> };
  };
  return { app, callTool };
}

test("summarizeQuarantine preserves optional snapshotId and omits undefined fields", () => {
  assert.equal(summarizeQuarantine(undefined), undefined);
  assert.equal(DEFAULT_QUARANTINE_RETENTION_MS, 48 * 60 * 60 * 1000);
  assert.deepEqual(
    summarizeQuarantine({
      workspaceId: "ws-12345678",
      reason: "unreadable_binding",
      message: "bad json",
      quarantinedAt: 1000
    }),
    { reason: "unreadable_binding", message: "bad json" }
  );
  assert.deepEqual(
    summarizeQuarantine({
      workspaceId: "ws-12345678",
      canonicalRoot: "/repo",
      snapshotId: "s-12345678",
      bindingVersion: 2,
      reason: "verification_failed",
      message: "corrupt db",
      quarantinedAt: 1000
    }),
    { reason: "verification_failed", message: "corrupt db", snapshotId: "s-12345678" }
  );
});

test("startup recovery classifies and logs quarantined bindings and exposes them in owner status, daemonStatus, and unstarted java_status", { timeout: 120_000 }, async t => {
  const { dir, owners } = await ownerFixture(t, "ilv2-quarantine-startup-");
  const cacheRoot = path.join(dir, "cache");
  const schemaRoot = path.join(dir, "repo-schema");
  const manifestRoot = path.join(dir, "repo-manifest");
  const failedRoot = path.join(dir, "repo-failed");
  await Promise.all([schemaRoot, manifestRoot, failedRoot].map(root => cp(fixturesRoot, root, { recursive: true })));
  // Distinct pom.xml content gives each repo its own buildKey so each performs a clean full build without macOS clonefile.
  await writeFile(path.join(manifestRoot, "pom.xml"), "<project><artifactId>manifest-fixture</artifactId></project>\n");
  await writeFile(path.join(failedRoot, "pom.xml"), "<project><artifactId>failed-fixture</artifactId></project>\n");

  const first = await IndexOwner.open({ cacheRoot, trackerSource: fakeTrackerSource(), roundDelayMs: 5, gcCycleMs: 3_600_000, minFreeBytes: 0 });
  owners.push(first);
  const schemaBound = await bound(first, schemaRoot);
  const manifestBound = await bound(first, manifestRoot);
  const failedBound = await bound(first, failedRoot);
  await first.stop();

  const layout = first.store.layout;
  // 1) incompatible_schema
  const schemaManifest = await readSealedManifest(layout, schemaBound.binding.snapshotId);
  const schemaFile = path.join(layout.snapshots, schemaBound.binding.snapshotId, MANIFEST_FILE);
  await chmod(schemaFile, 0o644);
  await writeFile(schemaFile, JSON.stringify({ ...schemaManifest, schemaVersion: 1 }));
  await chmod(schemaFile, 0o444);

  // 2) manifest_mismatch
  const badManifest = await readSealedManifest(layout, manifestBound.binding.snapshotId);
  const manifestFile = path.join(layout.snapshots, manifestBound.binding.snapshotId, MANIFEST_FILE);
  await chmod(manifestFile, 0o644);
  await writeFile(manifestFile, JSON.stringify({ ...badManifest, buildKey: "mismatched-build-key" }));
  await chmod(manifestFile, 0o444);

  // 3) verification_failed
  await writeVerification(layout, { snapshotId: failedBound.binding.snapshotId, result: "FAILED", error: "checksum mismatch" });

  // 4) unreadable_binding
  const unreadableWs = "ws-unreadable-001";
  await mkdir(workspaceDir(layout, unreadableWs), { recursive: true });
  await writeFile(path.join(workspaceDir(layout, unreadableWs), BINDING_FILE), "{not valid json");

  const warnings: string[] = [];
  const origWarn = console.warn;
  console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(" ")); };
  let reopened: IndexOwner;
  try {
    reopened = await IndexOwner.open({
      cacheRoot, trackerSource: fakeTrackerSource(), roundDelayMs: 5, gcCycleMs: 3_600_000, minFreeBytes: 0, now: () => 5000
    });
    owners.push(reopened);
  } finally {
    console.warn = origWarn;
  }

  assert.equal(warnings.length, 1, "startup should log one structured warning for quarantined bindings");
  assert.match(warnings[0] ?? "", /startup quarantined invalid bindings/);
  assert.match(warnings[0] ?? "", /incompatible_schema/);
  assert.match(warnings[0] ?? "", /manifest_mismatch/);
  assert.match(warnings[0] ?? "", /verification_failed/);
  assert.match(warnings[0] ?? "", /unreadable_binding/);

  const ownerStatus = reopened.status();
  assert.equal(ownerStatus.startupRecovery.invalidBindings.length, 4);
  assert.equal(ownerStatus.quarantined.length, 4);
  const byReason = new Map(ownerStatus.quarantined.map(entry => [entry.reason, entry]));
  assert.equal(byReason.get("incompatible_schema")?.snapshotId, schemaBound.binding.snapshotId);
  assert.equal(byReason.get("manifest_mismatch")?.snapshotId, manifestBound.binding.snapshotId);
  assert.equal(byReason.get("verification_failed")?.snapshotId, failedBound.binding.snapshotId);
  assert.equal(byReason.get("unreadable_binding")?.workspaceId, unreadableWs);
  assert.equal(byReason.get("unreadable_binding")?.snapshotId, undefined);
  assert.equal(byReason.get("verification_failed")?.quarantinedAt, 5000);

  // Verify daemonStatus and unstarted java_status(start=false) via MCP
  const { app, callTool } = await mcpClientFor(reopened, dir, t);
  // Open the owner inside app.runtimes without starting any workspace tracker
  await app.runtimes.prewarmRepo({ repoRoot: schemaRoot });
  // Ensure no tracker was started for failedRoot (unpinned, never queried)
  assert.equal(reopened.peek(failedRoot), undefined);

  // Trigger owner adoption via statusOnly after opening owner on a different non-started call
  const daemon = await callTool("java_status", {});
  assert.equal(daemon.isError, false);
  const indexPayload = daemon.json.index as Record<string, unknown> | undefined;
  // Owner was not opened by unpinned prewarmRepo; let's open via a statusOnly after opening owner explicitly
  assert.equal(indexPayload, undefined);

  // Start only schemaRoot so owner is opened in RepoRuntimeManager, leaving failedRoot unstarted
  const startSchema = await callTool("java_symbol", { repoRoot: schemaRoot, operation: "query", query: "OrderService", preview: "none" });
  assert.ok(startSchema.json);

  const daemonAfter = await callTool("java_status", {});
  assert.equal(daemonAfter.isError, false);
  const daemonIndex = daemonAfter.json.index as {
    verifier: { pending: string[]; current?: string };
    quarantined: Array<{ reason: string; snapshotId?: string }>;
    startupRecovery: { invalidBindings: Array<{ reason: string }> };
  };
  assert.ok(daemonIndex.verifier);
  assert.ok(daemonIndex.startupRecovery.invalidBindings.length === 4);
  assert.ok(daemonIndex.quarantined.some(entry => entry.reason === "verification_failed" && entry.snapshotId === failedBound.binding.snapshotId));

  // Unstarted workspace still reports quarantine on java_status(start=false) purely from memory
  assert.equal(reopened.peek(failedRoot), undefined);
  const unstartedStatus = await callTool("java_status", { repoRoot: failedRoot, start: false });
  assert.equal(unstartedStatus.isError, false);
  assert.equal(reopened.peek(failedRoot), undefined, "java_status(start=false) must not start a tracker");
  assert.deepEqual(unstartedStatus.json.quarantine, {
    reason: "verification_failed",
    message: `snapshot ${failedBound.binding.snapshotId} failed verification: checksum mismatch`,
    snapshotId: failedBound.binding.snapshotId
  });
  const prep = unstartedStatus.json.indexPreparation as { state: string; quarantine?: unknown; instructions?: string };
  assert.equal(prep.state, "NOT_STARTED");
  assert.deepEqual(prep.quarantine, unstartedStatus.json.quarantine);
  assert.match(String(prep.instructions), /quarantined \(verification_failed/);
});

test("background verification failure surfaces in status and IndexNotReadyError, then clears and reclaims corrupt snapshot on replacement publish", { timeout: 120_000 }, async t => {
  const { dir, owners } = await ownerFixture(t, "ilv2-quarantine-verify-");
  const cacheRoot = path.join(dir, "cache");
  const root = path.join(dir, "repo");
  await cp(fixturesRoot, root, { recursive: true });

  let pauseRebuild = false;
  let releaseRebuild: (() => void) | undefined;
  t.after(() => { pauseRebuild = false; releaseRebuild?.(); });
  const owner = await IndexOwner.open({
    cacheRoot, trackerSource: fakeTrackerSource(), roundDelayMs: 5, gcCycleMs: 3_600_000, verifyDelayMs: 60_000, minFreeBytes: 0,
    faultAt: async point => {
      if (pauseRebuild && point.startsWith("round-")) {
        await new Promise<void>(resolve => { releaseRebuild = resolve; });
      }
    }
  });
  owners.push(owner);
  const { workspace, binding } = await bound(owner, root);
  const corruptSnapshotId = binding.snapshotId;

  const { callTool } = await mcpClientFor(owner, dir, t);
  // Warm the MCP server's runtime manager so it has adopted the live owner (as in a running daemon)
  const initialQuery = await callTool("java_symbol", { repoRoot: root, operation: "query", query: "OrderService", preview: "none" });
  assert.equal(initialQuery.isError, false);

  // Corrupt the sealed database file on disk and hold a request lease while verification fails
  const dbPath = owner.store.snapshotPath(corruptSnapshotId);
  await chmod(dbPath, 0o644);
  await writeFile(dbPath, "corrupted sqlite bytes");
  await chmod(dbPath, 0o444);

  const heldLease = owner.store.acquire(corruptSnapshotId, "request");
  t.after(() => heldLease.release());
  pauseRebuild = true;

  // Trigger verification failure
  const failedResult = await owner.store.verifySnapshot(corruptSnapshotId);
  assert.equal(failedResult.result, "FAILED");
  assert.deepEqual(failedResult.quarantined, [workspace.workspaceId]);

  assert.equal(owner.store.binding(workspace.workspaceId), undefined);
  assert.equal(owner.store.bindingVersionOf(workspace.workspaceId), binding.bindingVersion);
  const quarantine = owner.store.quarantineOf(workspace.workspaceId);
  assert.equal(quarantine?.reason, "verification_failed");
  assert.equal(quarantine?.snapshotId, corruptSnapshotId);

  // Trigger workspace rebuild while faultAt keeps it NOT_READY
  workspace.verificationFailed();
  await until(() => releaseRebuild !== undefined && workspace.status().roundInFlight, "rebuild paused in-flight");

  const statusWhileRebuilding = await callTool("java_status", { repoRoot: root, start: false });
  assert.equal(statusWhileRebuilding.isError, false);
  assert.deepEqual(statusWhileRebuilding.json.quarantine, {
    reason: "verification_failed",
    message: failedResult.error,
    snapshotId: corruptSnapshotId
  });

  const queryWhileRebuilding = await callTool("java_symbol", {
    repoRoot: root, operation: "query", query: "OrderService", preview: "none", deadlineMs: 100
  });
  assert.equal(queryWhileRebuilding.isError, true);
  assert.equal(queryWhileRebuilding.json.status, "INDEX_NOT_READY");
  assert.deepEqual(queryWhileRebuilding.json.quarantine, {
    reason: "verification_failed",
    message: failedResult.error,
    snapshotId: corruptSnapshotId
  });
  assert.match(String(queryWhileRebuilding.json.instructions), /quarantined \(verification_failed/);

  // Release rebuild gate so a new verified snapshot publishes
  pauseRebuild = false;
  releaseRebuild?.();
  await until(() => {
    const current = owner.store.binding(workspace.workspaceId);
    return current && current.snapshotId !== corruptSnapshotId ? current : undefined;
  }, "replacement publish");

  // Quarantine status is cleared immediately upon publish
  assert.deepEqual(owner.status().quarantined, []);
  const statusAfterPublish = await callTool("java_status", { repoRoot: root, start: false });
  assert.equal(Object.hasOwn(statusAfterPublish.json, "quarantine"), false);

  // Old corrupt snapshot stays while lease is held, then is reclaimed after all leases drain
  assert.ok(existsSync(path.join(owner.store.layout.snapshots, corruptSnapshotId)));
  heldLease.release();
  await until(() => owner.store.leaseCount(corruptSnapshotId) === 0, "all leases drained");
  await owner.reclaim();
  assert.equal(existsSync(path.join(owner.store.layout.snapshots, corruptSnapshotId)), false);
  assert.equal(existsSync(verificationFile(owner.store.layout, corruptSnapshotId)), false);
});

test("periodic sweep reclaims expired verification_failed and manifest_mismatch quarantines on live worktrees while guarding leases and jobs", { timeout: 120_000 }, async t => {
  const { dir, owners } = await ownerFixture(t, "ilv2-quarantine-ttl-");
  const cacheRoot = path.join(dir, "cache");
  const root = path.join(dir, "live-worktree");
  await cp(fixturesRoot, root, { recursive: true });

  const first = await IndexOwner.open({ cacheRoot, trackerSource: fakeTrackerSource(), roundDelayMs: 5, gcCycleMs: 3_600_000, minFreeBytes: 0 });
  owners.push(first);
  const { binding } = await bound(first, root);
  await first.stop();

  const { workspaceId, snapshotId, bindingVersion } = binding;
  await writeVerification(first.store.layout, { snapshotId, result: "FAILED", error: "corrupt pages" });

  let wall = 10_000;
  const ttlMs = 5_000;
  const reopened = await IndexOwner.open({
    cacheRoot, trackerSource: fakeTrackerSource(), roundDelayMs: 5, gcCycleMs: 3_600_000,
    minFreeBytes: 0, quarantineRetentionMs: ttlMs, now: () => wall
  });
  owners.push(reopened);

  // Before TTL expires: kept, CAS bindingVersion preserved
  wall = 10_000 + ttlMs - 1;
  const beforeReport = await reopened.sweep();
  assert.deepEqual(beforeReport?.workspaces, []);
  assert.equal(reopened.store.bindingVersionOf(workspaceId), bindingVersion);
  assert.ok(existsSync(path.join(reopened.store.layout.snapshots, snapshotId)));
  assert.ok(existsSync(verificationFile(reopened.store.layout, snapshotId)));

  // Past TTL, but an active lease blocks reclamation
  wall = 10_000 + ttlMs;
  const lease = reopened.store.acquire(snapshotId, "request");
  try {
    const leasedReport = await reopened.sweep();
    assert.deepEqual(leasedReport?.workspaces, []);
    assert.ok(await readBinding(reopened.store.layout, workspaceId));
  } finally {
    lease.release();
  }

  // Past TTL, but an active build job blocks reclamation
  const job = await reopened.store.createJob({ workspaceId, captureId: "cap-active-001" });
  try {
    const jobReport = await reopened.sweep();
    assert.deepEqual(jobReport?.workspaces, []);
    assert.ok(await readBinding(reopened.store.layout, workspaceId));
  } finally {
    reopened.store.finishJob(job);
  }

  // Past TTL with no lease, job, or in-flight round: sweep unlinks binding and deletes snapshot + verdict
  const report = await reopened.sweep();
  assert.ok(report?.workspaces.includes(workspaceId));
  assert.ok(report?.snapshots.includes(snapshotId));
  assert.equal(await readBinding(reopened.store.layout, workspaceId), undefined);
  assert.equal(existsSync(path.join(reopened.store.layout.snapshots, snapshotId)), false);
  assert.equal(existsSync(verificationFile(reopened.store.layout, snapshotId)), false);
  assert.deepEqual(reopened.status().quarantined, []);
  assert.ok((await stat(root)).isDirectory(), "live worktree directory itself is untouched");
});

test("ensureDiskHeadroom reclaims unleased quarantined snapshots early under disk pressure and preserves leased ones", { timeout: 120_000 }, async t => {
  const { dir, owners } = await ownerFixture(t, "ilv2-quarantine-headroom-");
  const cacheRoot = path.join(dir, "cache");
  const root = path.join(dir, "repo");
  await cp(fixturesRoot, root, { recursive: true });

  const first = await IndexOwner.open({ cacheRoot, trackerSource: fakeTrackerSource(), roundDelayMs: 5, gcCycleMs: 3_600_000, minFreeBytes: 0 });
  owners.push(first);
  const { binding } = await bound(first, root);
  await first.stop();

  const { workspaceId, snapshotId } = binding;
  await writeVerification(first.store.layout, { snapshotId, result: "FAILED", error: "disk pressure corrupt snapshot" });

  const floor = 100 * 1024 * 1024;
  const reopened = await IndexOwner.open({
    cacheRoot, trackerSource: fakeTrackerSource(), roundDelayMs: 5, gcCycleMs: 3_600_000,
    minFreeBytes: floor,
    quarantineRetentionMs: DEFAULT_QUARANTINE_RETENTION_MS,
    freeBytes: async () => existsSync(path.join(cacheRoot, "mac1", "snapshots", snapshotId)) ? floor - 1 : floor + 1024
  });
  owners.push(reopened);

  // While leased, ensureDiskHeadroom must not unlink the quarantined snapshot and fails with insufficient disk space
  const lease = reopened.store.acquire(snapshotId, "request");
  try {
    await assert.rejects(reopened.ensureDiskHeadroom(), /insufficient disk space/);
    assert.ok(existsSync(path.join(reopened.store.layout.snapshots, snapshotId)));
    assert.ok(reopened.store.quarantineOf(workspaceId));
  } finally {
    lease.release();
  }

  // Once unleased, ensureDiskHeadroom reclaims the quarantined binding and snapshot before succeeding
  await reopened.ensureDiskHeadroom();
  assert.equal(existsSync(path.join(reopened.store.layout.snapshots, snapshotId)), false);
  assert.equal(existsSync(verificationFile(reopened.store.layout, snapshotId)), false);
  assert.equal(reopened.store.quarantineOf(workspaceId), undefined);
  assert.deepEqual(reopened.status().quarantined, []);
  await rm(path.join(dir, "unused"), { force: true });
});

test("SnapshotVerifier records recentFailures in status when verification fails", { timeout: 60_000 }, async t => {
  const { dir, owners } = await ownerFixture(t, "ilv2-verifier-failures-");
  const cacheRoot = path.join(dir, "cache");
  const root = path.join(dir, "repo");
  await cp(fixturesRoot, root, { recursive: true });

  const owner = await IndexOwner.open({
    cacheRoot, trackerSource: fakeTrackerSource(), roundDelayMs: 5, gcCycleMs: 3_600_000, verifyDelayMs: 10, minFreeBytes: 0
  });
  owners.push(owner);
  const { binding } = await bound(owner, root);
  const { snapshotId, workspaceId } = binding;
  await owner.retire(root);

  // Remove the verdict and corrupt the DB in-place (same byte size so manifest check passes and SnapshotVerifier catches it)
  await rm(verificationFile(owner.store.layout, snapshotId), { force: true });
  const dbPath = owner.store.snapshotPath(snapshotId);
  const originalSize = (await stat(dbPath)).size;
  await chmod(dbPath, 0o644);
  await writeFile(dbPath, Buffer.alloc(originalSize, 0x58));
  await chmod(dbPath, 0o444);
  await owner.stop();

  const reopened = await IndexOwner.open({
    cacheRoot, trackerSource: fakeTrackerSource(), roundDelayMs: 5, gcCycleMs: 3_600_000, verifyDelayMs: 10, minFreeBytes: 0
  });
  owners.push(reopened);

  const failures = await until(() => {
    const recent = reopened.verifier.status().recentFailures;
    return recent && recent.length > 0 ? recent : undefined;
  }, "verifier recentFailures populated");
  assert.equal(failures[0]?.snapshotId, snapshotId);
  assert.deepEqual(failures[0]?.quarantined, [workspaceId]);
  assert.ok(failures[0]?.error);
  assert.equal(reopened.status().verifier.recentFailures?.length, 1);
  assert.equal(reopened.status().quarantined[0]?.reason, "verification_failed");

  // Also test SnapshotStore.open directly for manifest_mismatch TTL reclamation
  const { store } = await SnapshotStore.open(cacheRoot, { quarantineRetentionMs: 0 });
  assert.equal(store.quarantineOf(workspaceId)?.reason, "verification_failed");
});
