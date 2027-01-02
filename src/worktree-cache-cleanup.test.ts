import assert from "node:assert/strict";
import fs, { existsSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { gzipSync } from "node:zlib";
import { tmpdir } from "node:os";
import test from "node:test";
import path from "node:path";
import { defaultLeaseClockDeps, FileCrossProcessLeaseStore } from "./cross-process-lease.js";
import { canonicalPath } from "./path-utils.js";
import {
  RepoOwnershipManager,
  processStartIdentityForPid,
  type RepoOwnershipLease
} from "./repo-ownership-lease.js";
import {
  cleanupStaleWorktreeCachesAsync,
  reclaimDeadRuntimeLeases,
  touchRepoCache,
  unsafeCacheBase
} from "./worktree-cache-cleanup.js";
import { repoCacheRoot } from "./repo-layout.js";
import type { WorktreeIdentity } from "./worktree-identity.js";

test("cleanupStaleWorktreeCachesAsync removes dead paths and expired non-pin roots, including non-worktrees", async () => {
  const { cleanupStaleWorktreeCachesAsync } = await import("./worktree-cache-cleanup.js");
  const cacheBase = await mkdtemp(path.join(tmpdir(), "java-lsp-worktree-cache-"));
  const pinRoot = await mkdtemp(path.join(tmpdir(), "java-lsp-pin-root-"));
  const freshRoot = await mkdtemp(path.join(tmpdir(), "java-lsp-fresh-root-"));
  const expiredRoot = await mkdtemp(path.join(tmpdir(), "java-lsp-expired-root-"));
  const now = Date.parse("2026-06-21T00:00:00.000Z");

  try {
    await writeMeta(cacheBase, "dead-worktree", {
      repoRoot: "/tmp/old-worktree-does-not-exist",
      isGitWorktree: true,
      lastRequestAt: new Date(now - 86400000).toISOString()
    });
    await writeMeta(cacheBase, "dead-main", {
      repoRoot: "/tmp/main-checkout-does-not-exist",
      isGitWorktree: false
    });
    await writeMeta(cacheBase, "pin-old", {
      repoRoot: pinRoot,
      isGitWorktree: false
    });
    await writeMeta(cacheBase, "fresh-nonpin", {
      repoRoot: freshRoot,
      isGitWorktree: true,
      lastRequestAt: new Date(now - 86400000).toISOString()
    });
    await writeMeta(cacheBase, "expired-nonpin", {
      repoRoot: expiredRoot,
      isGitWorktree: false,
      lastRequestAt: new Date(now - 3 * 86400000).toISOString()
    });
    await writeMeta(cacheBase, "active-worktree", {
      repoRoot: "/tmp/active-worktree-does-not-exist",
      isGitWorktree: true,
      jdtlsPid: process.pid
    });

    const result = await cleanupStaleWorktreeCachesAsync({
      cacheBase,
      now,
      protectedRepoRoots: new Set([pinRoot])
    });

    assert.equal(existsSync(path.join(cacheBase, "dead-worktree")), false);
    assert.equal(existsSync(path.join(cacheBase, "dead-main")), false);
    assert.equal(existsSync(path.join(cacheBase, "expired-nonpin")), false);
    assert.equal(existsSync(path.join(cacheBase, "pin-old")), true);
    assert.equal(existsSync(path.join(cacheBase, "fresh-nonpin")), true);
    assert.equal(existsSync(path.join(cacheBase, "active-worktree")), true);
    assert.equal(result.removed, 3);
  } finally {
    await Promise.all([
      rm(cacheBase, { recursive: true, force: true }),
      rm(pinRoot, { recursive: true, force: true }),
      rm(freshRoot, { recursive: true, force: true }),
      rm(expiredRoot, { recursive: true, force: true })
    ]);
  }
});

test("cleanupStaleWorktreeCachesAsync ignores legacy source-index metadata", async () => {
  const { cleanupStaleWorktreeCachesAsync } = await import("./worktree-cache-cleanup.js");
  const cacheBase = await mkdtemp(path.join(tmpdir(), "java-lsp-worktree-cache-"));
  const legacyDir = path.join(cacheBase, "legacy-index");

  try {
    await mkdir(legacyDir, { recursive: true });
    await writeFile(path.join(legacyDir, "source-index.meta.json"), JSON.stringify({
      repoRoot: "/tmp/old-worktree",
      isGitWorktree: true,
      updatedAt: "2026-06-18T00:00:00.000Z"
    }));

    const result = await cleanupStaleWorktreeCachesAsync({
      cacheBase,
      now: Date.parse("2026-06-21T00:00:00.000Z")
    });

    assert.equal(result.removed, 0);
    assert.equal(existsSync(legacyDir), true);
  } finally {
    await rm(cacheBase, { recursive: true, force: true });
  }
});

test("cleanupStaleWorktreeCachesAsync protects retained roots and live cross-process ownership", async t => {
  const cacheBase = await mkdtemp(path.join(tmpdir(), "java-lsp-worktree-protected-"));
  const ownershipBase = path.join(cacheBase, ".ownership");
  const retainedRoot = await mkdtemp(path.join(tmpdir(), "java-lsp-retained-root-"));
  const ownedRoot = await mkdtemp(path.join(tmpdir(), "java-lsp-owned-root-"));
  t.after(() => Promise.all([
    rm(cacheBase, { recursive: true, force: true }),
    rm(retainedRoot, { recursive: true, force: true }),
    rm(ownedRoot, { recursive: true, force: true })
  ]));
  const now = Date.parse("2026-06-21T00:00:00.000Z");
  await writeMeta(cacheBase, "retained", {
    repoRoot: retainedRoot,
    isGitWorktree: true,
    updatedAt: new Date(now - 3 * 86400000).toISOString()
  });
  await writeMeta(cacheBase, "owned", {
    repoRoot: ownedRoot,
    isGitWorktree: true,
    updatedAt: new Date(now - 3 * 86400000).toISOString()
  });
  const owner = new RepoOwnershipManager({
    baseDir: ownershipBase,
    transport: "streamable_http",
    buildSha: "cleanup-test"
  }).acquire(ownedRoot);

  const protectedResult = await cleanupStaleWorktreeCachesAsync({
    cacheBase,
    ownershipBase,
    now,
    protectedRepoRoots: new Set([retainedRoot])
  });
  assert.equal(protectedResult.removed, 0);
  assert.equal(existsSync(path.join(cacheBase, "retained")), true);
  assert.equal(existsSync(path.join(cacheBase, "owned")), true);

  owner.release();
  const releasedResult = await cleanupStaleWorktreeCachesAsync({ cacheBase, ownershipBase, now });
  assert.equal(releasedResult.removed, 2);
});

test("cleanupStaleWorktreeCachesAsync honors JAVA_LSP_OWNERSHIP_BASE when cacheBase is explicit", async t => {
  const cacheBase = await mkdtemp(path.join(tmpdir(), "java-lsp-worktree-env-owner-cache-"));
  const ownershipBase = await mkdtemp(path.join(tmpdir(), "java-lsp-worktree-env-owner-locks-"));
  const repoRoot = await mkdtemp(path.join(tmpdir(), "java-lsp-worktree-env-owner-root-"));
  const previous = process.env.JAVA_LSP_OWNERSHIP_BASE;
  process.env.JAVA_LSP_OWNERSHIP_BASE = ownershipBase;
  t.after(async () => {
    if (previous === undefined) delete process.env.JAVA_LSP_OWNERSHIP_BASE;
    else process.env.JAVA_LSP_OWNERSHIP_BASE = previous;
    await Promise.all([
      rm(cacheBase, { recursive: true, force: true }),
      rm(ownershipBase, { recursive: true, force: true }),
      rm(repoRoot, { recursive: true, force: true })
    ]);
  });
  const now = Date.parse("2026-06-21T00:00:00.000Z");
  await writeMeta(cacheBase, "owned", {
    repoRoot,
    isGitWorktree: true,
    updatedAt: new Date(now - 3 * 86400000).toISOString()
  });
  const owner = new RepoOwnershipManager({
    transport: "streamable_http",
    buildSha: "env-owner-test"
  }).acquire(repoRoot);

  const protectedResult = await cleanupStaleWorktreeCachesAsync({ cacheBase, now });
  assert.equal(protectedResult.removed, 0);
  assert.equal(existsSync(path.join(cacheBase, "owned")), true);

  owner.release();
  const releasedResult = await cleanupStaleWorktreeCachesAsync({ cacheBase, now });
  assert.equal(releasedResult.removed, 1);
});

test("cleanupStaleWorktreeCachesAsync does not treat a reused PID as a live JDT without matching identity", async t => {
  const cacheBase = await mkdtemp(path.join(tmpdir(), "java-lsp-worktree-pid-reuse-"));
  const repoRoot = await mkdtemp(path.join(tmpdir(), "java-lsp-pid-reuse-root-"));
  t.after(() => Promise.all([
    rm(cacheBase, { recursive: true, force: true }),
    rm(repoRoot, { recursive: true, force: true })
  ]));
  const now = Date.parse("2026-06-21T00:00:00.000Z");
  await writeMeta(cacheBase, "stale-reused-pid", {
    repoRoot,
    isGitWorktree: true,
    jdtlsPid: process.pid,
    jdtlsProcessStartIdentity: "ps:some-other-process-start",
    updatedAt: new Date(now - 3 * 86400000).toISOString()
  });
  await mkdir(path.join(cacheBase, "stale-reused-pid", "workspace", ".metadata"), { recursive: true });
  await writeFile(path.join(cacheBase, "stale-reused-pid", "workspace", ".metadata", ".lock"), "stale\n");

  const result = await cleanupStaleWorktreeCachesAsync({ cacheBase, now });
  assert.equal(result.removed, 1);
});

test("cleanupStaleWorktreeCachesAsync reports delete and ownership release failures", async t => {
  const cacheBase = await mkdtemp(path.join(tmpdir(), "java-lsp-worktree-failures-"));
  const repoRoot = await mkdtemp(path.join(tmpdir(), "java-lsp-worktree-failure-root-"));
  t.after(() => Promise.all([
    rm(cacheBase, { recursive: true, force: true }),
    rm(repoRoot, { recursive: true, force: true })
  ]));
  const now = Date.parse("2026-06-21T00:00:00.000Z");
  await writeMeta(cacheBase, "stale", {
    repoRoot,
    isGitWorktree: true,
    updatedAt: new Date(now - 3 * 86400000).toISOString()
  });
  const failures: Array<{ phase: string; repoRoot: string; cacheRoot: string; lockPath: string }> = [];
  const lease: RepoOwnershipLease = {
    metadata: {
      schemaVersion: 1,
      repoRoot,
      ownerToken: "janitor-test",
      pid: process.pid,
      processStartIdentity: processStartIdentityForPid(process.pid) || `pid-only:${process.pid}`,
      transport: "stdio",
      buildSha: "cache-janitor",
      acquiredAt: new Date().toISOString()
    },
    lockPath: path.join(cacheBase, ".ownership", "test.lock"),
    release() {
      throw new Error("release failed");
    }
  };

  const result = await cleanupStaleWorktreeCachesAsync({
    cacheBase,
    now,
    ownership: { acquire: () => lease },
    removeCacheRoot: () => { throw new Error("delete failed"); },
    reportFailure: failure => failures.push(failure)
  });

  assert.equal(result.removed, 0);
  assert.equal(result.skipped, 1);
  assert.equal(result.failures, 2);
  assert.deepEqual(failures.map(failure => failure.phase), ["delete", "release"]);
  assert.ok(failures.every(failure => failure.repoRoot === canonicalPath(repoRoot)));
  assert.ok(failures.every(failure => failure.cacheRoot === path.join(cacheBase, "stale")));
  assert.ok(failures.every(failure => failure.lockPath === lease.lockPath));
});

test("cleanupStaleWorktreeCachesAsync reclaims a dead owner but fails closed on unreadable ownership", async t => {
  const cacheBase = await mkdtemp(path.join(tmpdir(), "java-lsp-worktree-owner-state-"));
  const ownershipBase = path.join(cacheBase, ".ownership");
  const deadRoot = await mkdtemp(path.join(tmpdir(), "java-lsp-dead-owner-root-"));
  const unknownRoot = await mkdtemp(path.join(tmpdir(), "java-lsp-unknown-owner-root-"));
  t.after(async () => {
    await Promise.all([
      rm(cacheBase, { recursive: true, force: true }),
      rm(deadRoot, { recursive: true, force: true }),
      rm(unknownRoot, { recursive: true, force: true })
    ]);
  });
  const now = Date.parse("2026-06-21T00:00:00.000Z");
  await writeMeta(cacheBase, "dead-owner", {
    repoRoot: deadRoot,
    isGitWorktree: true,
    updatedAt: new Date(now - 3 * 86400000).toISOString()
  });
  await writeMeta(cacheBase, "unknown-owner", {
    repoRoot: unknownRoot,
    isGitWorktree: true,
    updatedAt: new Date(now - 3 * 86400000).toISOString()
  });
  new RepoOwnershipManager({
    baseDir: ownershipBase,
    transport: "stdio",
    buildSha: "dead-owner",
    pid: 2147483647,
    processStartIdentity: "ps:dead-owner"
  }).acquire(deadRoot);
  const unknownManager = new RepoOwnershipManager({
    baseDir: ownershipBase,
    transport: "stdio",
    buildSha: "unknown-owner"
  });
  await mkdir(unknownManager.lockPath(unknownRoot), { recursive: true });
  await writeFile(path.join(unknownManager.lockPath(unknownRoot), "owner.json"), "not-json\n");

  const result = await cleanupStaleWorktreeCachesAsync({ cacheBase, ownershipBase, now });
  assert.equal(result.removed, 1);
  assert.equal(existsSync(path.join(cacheBase, "dead-owner")), false);
  assert.equal(existsSync(path.join(cacheBase, "unknown-owner")), true);
});

test("touchRepoCache does not probe Git while stamping request metadata", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "java-lsp-touch-no-git-"));
  const bin = path.join(root, "bin");
  const marker = path.join(root, "git-called");
  const previous = {
    PATH: process.env.PATH,
    JAVA_LSP_CACHE_BASE: process.env.JAVA_LSP_CACHE_BASE,
    ILV2_TEST_GIT_MARKER: process.env.ILV2_TEST_GIT_MARKER
  };
  t.after(async () => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  });
  await mkdir(bin);
  await writeFile(path.join(bin, "git"), '#!/bin/sh\nprintf "called\\n" >> "$ILV2_TEST_GIT_MARKER"\nexit 1\n', { mode: 0o755 });
  process.env.PATH = `${bin}${path.delimiter}${previous.PATH ?? ""}`;
  process.env.JAVA_LSP_CACHE_BASE = path.join(root, "cache");
  process.env.ILV2_TEST_GIT_MARKER = marker;

  touchRepoCache(root, { ownerPid: process.pid, ownerToken: "request-owner", touchLastRequest: true });
  const meta = JSON.parse(await readFile(path.join(repoCacheRoot(root), "repo-meta.json"), "utf8"));
  assert.equal(meta.ownerPid, process.pid);
  assert.equal(meta.ownerToken, "request-owner");
  assert.equal(typeof meta.lastRequestAt, "string");
  assert.equal(existsSync(marker), false, "request metadata must not launch Git on the owner thread");
});

test("touchRepoCache preserves ownership metadata without adding legacy child metadata", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "java-lsp-touch-cache-root-"));
  const cacheBase = await mkdtemp(path.join(tmpdir(), "java-lsp-touch-cache-base-"));
  const previous = process.env.JAVA_LSP_CACHE_BASE;
  process.env.JAVA_LSP_CACHE_BASE = cacheBase;
  t.after(async () => {
    if (previous === undefined) delete process.env.JAVA_LSP_CACHE_BASE;
    else process.env.JAVA_LSP_CACHE_BASE = previous;
    await Promise.all([
      rm(root, { recursive: true, force: true }),
      rm(cacheBase, { recursive: true, force: true })
    ]);
  });
  const ownership = {
    schemaVersion: 1 as const,
    repoRoot: root,
    ownerToken: "owner-token",
    pid: process.pid,
    processStartIdentity: processStartIdentityForPid(process.pid) || `pid-only:${process.pid}`,
    transport: "stdio" as const,
    buildSha: "test-build",
    acquiredAt: new Date(0).toISOString()
  };

  touchRepoCache(root, { ownership });
  const meta = JSON.parse(await import("node:fs/promises").then(fs => fs.readFile(
    path.join(repoCacheRoot(root), "repo-meta.json"),
    "utf8"
  ))) as Record<string, unknown>;

  assert.equal(meta.schemaVersion, 2);
  assert.equal(meta.ownerToken, "owner-token");
  assert.equal("jdtlsPid" in meta, false);
  assert.equal("jdtlsProcessStartIdentity" in meta, false);
  assert.equal("lastRequestAt" in meta, false, "Ownership updates must not invent lastRequestAt");
});

test("the janitor never recursively deletes the global leases/ base, even though it lives inside the same cacheBase", async () => {
  const cacheBase = await mkdtemp(path.join(tmpdir(), "java-lsp-worktree-cache-"));
  const leaseBase = path.join(cacheBase, "leases");
  try {
    const leases = new FileCrossProcessLeaseStore(leaseBase, defaultLeaseClockDeps());
    await leases.open({ sweepSlots: 1 });
    const identity: WorktreeIdentity = { repoRoot: "/tmp/x", repoHash: "rh", familyHash: "fh", isLinkedWorktree: true };
    const runtimeLease = await leases.acquireRuntime(identity);

    await writeMeta(cacheBase, "stale-worktree", {
      repoRoot: "/tmp/old-worktree",
      isGitWorktree: true,
      updatedAt: new Date(Date.now() - 30 * 86400000).toISOString()
    });

    await cleanupStaleWorktreeCachesAsync({ cacheBase, leaseBase });

    assert.equal(existsSync(path.join(cacheBase, "stale-worktree")), false, "the stale cache is still removed");
    assert.equal(existsSync(leaseBase), true, "the leases/ base itself is never touched");
    assert.equal(existsSync(path.join(leaseBase, "runtime")), true, "the live lease tree under it survives too");
    await runtimeLease.release();
  } finally {
    await rm(cacheBase, { recursive: true, force: true });
  }
});

test("the janitor never deletes the telemetry/ directory even when it has no repo-meta", async () => {
  const cacheBase = await mkdtemp(path.join(tmpdir(), "java-lsp-worktree-telemetry-"));
  const now = Date.parse("2026-06-21T00:00:00.000Z");
  try {
    const telemetry = path.join(cacheBase, "telemetry");
    await mkdir(telemetry, { recursive: true });
    await writeFile(path.join(telemetry, "impact-20260101.jsonl"), "{}\n");
    const old = new Date(now - 2 * 3600000);
    await utimes(telemetry, old, old);
    const result = await cleanupStaleWorktreeCachesAsync({ cacheBase, now, noMetaGraceMs: 3600000 });
    assert.equal(existsSync(telemetry), true, "telemetry/ must survive L1 no-meta reclaim");
    assert.equal(existsSync(path.join(telemetry, "impact-20260101.jsonl")), true);
    assert.equal(result.removedDirs.includes(telemetry), false);
  } finally {
    await rm(cacheBase, { recursive: true, force: true });
  }
});

test("the janitor never touches the owner snapshot store (mac1/) even when it has no repo-meta and is old", async () => {
  const cacheBase = await mkdtemp(path.join(tmpdir(), "java-lsp-worktree-mac1-"));
  const now = Date.parse("2026-06-21T00:00:00.000Z");
  try {
    const store = path.join(cacheBase, "mac1");
    const binding = path.join(store, "workspaces", "w-0123456789abcdef", "binding.json");
    await mkdir(path.dirname(binding), { recursive: true });
    await mkdir(path.join(store, "jobs", "j-0123456789abcdef"), { recursive: true });
    await writeFile(binding, "{}\n");
    const old = new Date(now - 7 * 3600000);
    await utimes(store, old, old);
    const result = await cleanupStaleWorktreeCachesAsync({ cacheBase, now, noMetaGraceMs: 3600000 });
    assert.equal(existsSync(binding), true, "mac1/ must survive L1 no-meta reclaim");
    assert.equal(existsSync(path.join(store, "jobs", "j-0123456789abcdef")), true);
    assert.equal(result.removedDirs.includes(store), false);
    assert.equal(result.scanned, 0, "mac1/ is not scanned as a repo cache");
  } finally {
    await rm(cacheBase, { recursive: true, force: true });
  }
});

type JanitorFixture = {
  cacheBase: string;
  leaseBase: string;
  cacheRoot: string;
  identity: WorktreeIdentity;
  leases: FileCrossProcessLeaseStore;
  now: number;
  writeCacheMeta(extra: Record<string, unknown>): Promise<void>;
};

async function cacheJanitorFixture(updatedAtDaysAgo: number): Promise<JanitorFixture> {
  const cacheBase = await mkdtemp(path.join(tmpdir(), "java-lsp-worktree-cache-"));
  const leaseBase = await mkdtemp(path.join(tmpdir(), "java-lsp-leases-"));
  const now = Date.parse("2026-06-21T00:00:00.000Z");
  const identity: WorktreeIdentity = {
    repoRoot: "/tmp/fast-only-worktree",
    repoHash: "repohash1",
    familyHash: "familyhash1",
    isLinkedWorktree: true
  };
  const leases = new FileCrossProcessLeaseStore(leaseBase, defaultLeaseClockDeps());
  await leases.open({ sweepSlots: 1 });
  const cacheRoot = path.join(cacheBase, "fast-only");
  async function writeCacheMeta(extra: Record<string, unknown>): Promise<void> {
    await writeMeta(cacheBase, "fast-only", {
      repoRoot: identity.repoRoot,
      repoHash: identity.repoHash,
      familyHash: identity.familyHash,
      isGitWorktree: true,
      updatedAt: new Date(now - updatedAtDaysAgo * 86400000).toISOString(),
      ...extra
    });
  }
  return { cacheBase, leaseBase, cacheRoot, identity, leases, now, writeCacheMeta };
}

function cleanupFixture(fixture: JanitorFixture, isAlive?: (pid: number) => boolean) {
  return cleanupStaleWorktreeCachesAsync({
    cacheBase: fixture.cacheBase,
    leaseBase: fixture.leaseBase,
    now: fixture.now,
    ttlDays: 2,
    isAlive
  });
}

async function teardown(fixture: JanitorFixture): Promise<void> {
  await rm(fixture.cacheBase, { recursive: true, force: true });
  await rm(fixture.leaseBase, { recursive: true, force: true });
}

test("janitor does not delete a stale-looking cache whose ownerToken matches a live fast-only runtime", async () => {
  const fixture = await cacheJanitorFixture(10);
  try {
    const runtimeLease = await fixture.leases.acquireRuntime(fixture.identity);
    await fixture.writeCacheMeta({ ownerPid: process.pid, ownerToken: runtimeLease.owner.ownerToken });

    const result = await cleanupFixture(fixture);

    assert.equal(result.removed, 0);
    assert.equal(existsSync(fixture.cacheRoot), true);
    await runtimeLease.release();
  } finally {
    await teardown(fixture);
  }
});

test("janitor removes a stale cache once the runtime lease is released and the recorded owner pid is dead", async () => {
  const fixture = await cacheJanitorFixture(10);
  try {
    const runtimeLease = await fixture.leases.acquireRuntime(fixture.identity);
    await runtimeLease.release();
    await fixture.writeCacheMeta({ ownerPid: 999999, ownerToken: runtimeLease.owner.ownerToken });

    const result = await cleanupFixture(fixture, pid => pid === process.pid);

    assert.equal(result.removed, 1);
    assert.equal(existsSync(fixture.cacheRoot), false);
  } finally {
    await teardown(fixture);
  }
});

test("a stale ownerToken does not let the same live PID protect a released runtime forever", async () => {
  const fixture = await cacheJanitorFixture(10);
  try {
    const runtimeLease = await fixture.leases.acquireRuntime(fixture.identity);
    await runtimeLease.release();
    await fixture.writeCacheMeta({ ownerPid: process.pid, ownerToken: runtimeLease.owner.ownerToken });

    const result = await cleanupFixture(fixture);

    assert.equal(result.removed, 1);
    assert.equal(existsSync(fixture.cacheRoot), false);
  } finally {
    await teardown(fixture);
  }
});

test("a legacy cache with no ownerToken conservatively falls back to a live ownerPid", async () => {
  const fixture = await cacheJanitorFixture(10);
  try {
    await fixture.writeCacheMeta({ ownerPid: process.pid });

    const result = await cleanupFixture(fixture);

    assert.equal(result.removed, 0);
    assert.equal(existsSync(fixture.cacheRoot), true);
  } finally {
    await teardown(fixture);
  }
});

test("a dead ownerPid does not protect a cache once the runtime lease is also gone", async () => {
  const fixture = await cacheJanitorFixture(10);
  try {
    await fixture.writeCacheMeta({ ownerPid: 999999 });

    const result = await cleanupFixture(fixture, pid => pid === process.pid);

    assert.equal(result.removed, 1);
    assert.equal(existsSync(fixture.cacheRoot), false);
  } finally {
    await teardown(fixture);
  }
});

test("a JDT workspace lock file protects a cache regardless of lease/pid state", async () => {
  const fixture = await cacheJanitorFixture(10);
  try {
    await fixture.writeCacheMeta({});
    await mkdir(path.join(fixture.cacheRoot, "workspace", ".metadata"), { recursive: true });
    await writeFile(path.join(fixture.cacheRoot, "workspace", ".metadata", ".lock"), "");

    const result = await cleanupFixture(fixture, pid => pid === process.pid);

    assert.equal(result.removed, 0);
    assert.equal(existsSync(fixture.cacheRoot), true);
  } finally {
    await teardown(fixture);
  }
});

test("touchRepoCache merges independent writers instead of one clobbering the other", async () => {
  const repoRoot = await mkdtemp(path.join(tmpdir(), "java-lsp-touch-"));
  try {
    touchRepoCache(repoRoot, { repoHash: "rh", familyHash: "fh", ownerPid: 111, ownerToken: "tok" });
    touchRepoCache(repoRoot, { ownerToken: "updated" });
    const meta = JSON.parse(await (await import("node:fs/promises")).readFile(
      path.join(repoCacheRoot(repoRoot), "repo-meta.json"),
      "utf8"
    ));
    assert.equal(meta.repoHash, "rh", "the request-touch fields survive the later ownership touch");
    assert.equal(meta.ownerPid, 111);
    assert.equal(meta.ownerToken, "updated");

    touchRepoCache(repoRoot, { ownerToken: undefined });
    const cleared = JSON.parse(await (await import("node:fs/promises")).readFile(
      path.join(repoCacheRoot(repoRoot), "repo-meta.json"),
      "utf8"
    ));
    assert.equal(cleared.ownerToken, undefined, "an explicit undefined clears the field");
    assert.equal(cleared.repoHash, "rh", "unrelated fields are untouched by the clear");
    assert.equal("lastRequestAt" in cleared, false);
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
    await rm(repoCacheRoot(repoRoot), { recursive: true, force: true });
  }
});

test("touchRepoCache stamps lastRequestAt only when touchLastRequest is set", async () => {
  const repoRoot = await mkdtemp(path.join(tmpdir(), "java-lsp-touch-last-"));
  try {
    touchRepoCache(repoRoot, { repoHash: "rh" });
    touchRepoCache(repoRoot, { ownerToken: "updated" });
    const before = JSON.parse(await (await import("node:fs/promises")).readFile(
      path.join(repoCacheRoot(repoRoot), "repo-meta.json"),
      "utf8"
    ));
    assert.equal("lastRequestAt" in before, false);
    touchRepoCache(repoRoot, { touchLastRequest: true });
    const after = JSON.parse(await (await import("node:fs/promises")).readFile(
      path.join(repoCacheRoot(repoRoot), "repo-meta.json"),
      "utf8"
    ));
    assert.equal(typeof after.lastRequestAt, "string");
    touchRepoCache(repoRoot, { ownerToken: "updated-again" });
    const updated = JSON.parse(await (await import("node:fs/promises")).readFile(
      path.join(repoCacheRoot(repoRoot), "repo-meta.json"),
      "utf8"
    ));
    assert.equal(updated.lastRequestAt, after.lastRequestAt);
    assert.equal(updated.ownerToken, "updated-again");
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
    await rm(repoCacheRoot(repoRoot), { recursive: true, force: true });
  }
});

test("L0 reclaims retired index files even when ttlDays is 0 and the root is pinned", async () => {
  const cacheBase = await mkdtemp(path.join(tmpdir(), "java-lsp-l0-"));
  const pinRoot = await mkdtemp(path.join(tmpdir(), "java-lsp-l0-pin-"));
  try {
    const dir = path.join(cacheBase, "pin");
    await mkdir(path.join(dir, "workspace"), { recursive: true });
    await writeFile(path.join(dir, "workspace", "keep.txt"), "jdt\n");
    await writeFile(path.join(dir, "source-index.files.jsonl"), "{}\n");
    await writeFile(path.join(dir, "semantic-edges.jsonl"), "{}\n");
    await writeFile(path.join(dir, "java-index-v2.initialized"), "1\n");
    await writeFile(path.join(dir, "java-index-snapshot.json.gz"), gzipSync(Buffer.from('{"schemaVersion":2}')));
    await writeFile(path.join(dir, "java-index-v4.bin"), Buffer.concat([Buffer.from("CJV4"), Buffer.alloc(8)]));
    await writeFile(path.join(dir, "keep-v4.json.gz"), Buffer.concat([Buffer.from("CJV4"), Buffer.from("rest")]));
    await writeMeta(cacheBase, "pin", { repoRoot: pinRoot });
    await writeFile(path.join(dir, "java-index-snapshot-v4.json.gz"), Buffer.concat([Buffer.from("CJV4"), Buffer.alloc(4)]));
    await writeFile(path.join(dir, "index.sqlite"), "sql\n");
    await writeFile(path.join(dir, "java-knowledge-graph.json.gz"), gzipSync(Buffer.from("{}")));

    const result = await cleanupStaleWorktreeCachesAsync({
      cacheBase,
      ttlDays: 0,
      protectedRepoRoots: new Set([pinRoot])
    });

    assert.equal(existsSync(dir), true);
    assert.equal(existsSync(path.join(dir, "source-index.files.jsonl")), false);
    assert.equal(existsSync(path.join(dir, "semantic-edges.jsonl")), false);
    assert.equal(existsSync(path.join(dir, "java-index-v2.initialized")), false);
    assert.equal(existsSync(path.join(dir, "java-index-snapshot.json.gz")), false);
    assert.equal(existsSync(path.join(dir, "java-knowledge-graph.json.gz")), false);
    assert.equal(existsSync(path.join(dir, "index.sqlite")), true);
    assert.equal(existsSync(path.join(dir, "workspace", "keep.txt")), true);
    assert.equal(result.removed, 0);
    assert.ok((result.reclaimedFiles ?? 0) >= 4);
  } finally {
    await Promise.all([
      rm(cacheBase, { recursive: true, force: true }),
      rm(pinRoot, { recursive: true, force: true })
    ]);
  }
});

test("mtime and updatedAt cannot keep an unpinned cache whose lastRequestAt is missing", async () => {
  const cacheBase = await mkdtemp(path.join(tmpdir(), "java-lsp-mtime-"));
  const repoRoot = await mkdtemp(path.join(tmpdir(), "java-lsp-mtime-root-"));
  const now = Date.parse("2026-06-21T00:00:00.000Z");
  try {
    await writeMeta(cacheBase, "stale", {
      repoRoot,
      isGitWorktree: true,
      updatedAt: new Date(now).toISOString()
    });
    const cacheRoot = path.join(cacheBase, "stale");
    await mkdir(path.join(cacheRoot, "workspace"), { recursive: true });
    await writeFile(path.join(cacheRoot, "workspace", "log.txt"), "hot\n");
    const fresh = new Date(now);
    await utimes(cacheRoot, fresh, fresh);
    await utimes(path.join(cacheRoot, "workspace", "log.txt"), fresh, fresh);

    const result = await cleanupStaleWorktreeCachesAsync({ cacheBase, now });
    assert.equal(result.removed, 1);
    assert.equal(existsSync(cacheRoot), false);
  } finally {
    await Promise.all([
      rm(cacheBase, { recursive: true, force: true }),
      rm(repoRoot, { recursive: true, force: true })
    ]);
  }
});

test("no-meta repo-hash directories are removed after the grace window and skipped before it", async () => {
  const cacheBase = await mkdtemp(path.join(tmpdir(), "java-lsp-nometa-"));
  const now = Date.parse("2026-06-21T00:00:00.000Z");
  try {
    const fresh = path.join(cacheBase, "0123456789ab");
    const stale = path.join(cacheBase, "abcdef012345");
    await mkdir(fresh, { recursive: true });
    await mkdir(stale, { recursive: true });
    await writeFile(path.join(stale, "source-index.meta.json"), "{}\n");
    const old = new Date(now - 2 * 3600000);
    await utimes(stale, old, old);
    const duringGrace = await cleanupStaleWorktreeCachesAsync({ cacheBase, now, noMetaGraceMs: 3600000 });
    assert.equal(existsSync(fresh), true);
    assert.equal(existsSync(stale), false, "L0 file deletes must not refresh mtime enough to skip a already-stale no-meta dir");
    assert.equal(duringGrace.removed, 1);
  } finally {
    await rm(cacheBase, { recursive: true, force: true });
  }
});

test("a directory that is neither a repo hash nor carries repo-meta is reported and never touched, however old", async () => {
  const cacheBase = await mkdtemp(path.join(tmpdir(), "java-lsp-foreign-"));
  const now = Date.parse("2026-06-21T00:00:00.000Z");
  try {
    // What a cache base shared with other data holds: a user's directory, with a file whose name the L0 sweep reclaims.
    const foreign = path.join(cacheBase, "Projects");
    await mkdir(foreign, { recursive: true });
    await writeFile(path.join(foreign, "source-index.notes"), "mine\n");
    const old = new Date(now - 30 * 86400000);
    await utimes(foreign, old, old);
    const result = await cleanupStaleWorktreeCachesAsync({ cacheBase, now, noMetaGraceMs: 3600000, ttlDays: 1 });
    assert.equal(existsSync(path.join(foreign, "source-index.notes")), true, "not even the L0 retired-file sweep touches it");
    assert.deepEqual(result.unrecognizedDirs, [foreign]);
    assert.equal(result.removed, 0);
    assert.equal(result.scanned, 0);
  } finally {
    await rm(cacheBase, { recursive: true, force: true });
  }
});

test("the janitor refuses a cache base that is the home directory, an ancestor of it or a shared Library directory", () => {
  const home = "/Users/someone";
  assert.match(unsafeCacheBase("/", home) ?? "", /root/);
  assert.match(unsafeCacheBase(home, home) ?? "", /home/);
  assert.match(unsafeCacheBase("/Users", home) ?? "", /home/);
  assert.match(unsafeCacheBase(`${home}/Library/Caches`, home) ?? "", /shared/);
  assert.equal(unsafeCacheBase(`${home}/Library/Caches/codex-java-lsp-ilv2`, home), undefined);
  assert.equal(unsafeCacheBase("/Users/someone-else", home), undefined);
});

test("L2 evicts oldest unpinned dirs over the directory cap and never evicts pins", async () => {
  const cacheBase = await mkdtemp(path.join(tmpdir(), "java-lsp-l2-dirs-"));
  const pinRoot = await mkdtemp(path.join(tmpdir(), "java-lsp-l2-pin-"));
  const a = await mkdtemp(path.join(tmpdir(), "java-lsp-l2-a-"));
  const b = await mkdtemp(path.join(tmpdir(), "java-lsp-l2-b-"));
  const now = Date.parse("2026-06-21T00:00:00.000Z");
  try {
    await writeMeta(cacheBase, "pin", {
      repoRoot: pinRoot,
      lastRequestAt: new Date(now - 10 * 86400000).toISOString()
    });
    await writeMeta(cacheBase, "older", {
      repoRoot: a,
      lastRequestAt: new Date(now - 3600000).toISOString()
    });
    await writeMeta(cacheBase, "newer", {
      repoRoot: b,
      lastRequestAt: new Date(now - 60000).toISOString()
    });

    const result = await cleanupStaleWorktreeCachesAsync({
      cacheBase,
      now,
      protectedRepoRoots: new Set([pinRoot]),
      unpinnedMaxDirs: 1,
      unpinnedMaxBytes: 0
    });

    assert.equal(existsSync(path.join(cacheBase, "pin")), true);
    assert.equal(existsSync(path.join(cacheBase, "older")), false);
    assert.equal(existsSync(path.join(cacheBase, "newer")), true);
    assert.equal(result.removed, 1);
  } finally {
    await Promise.all([
      rm(cacheBase, { recursive: true, force: true }),
      rm(pinRoot, { recursive: true, force: true }),
      rm(a, { recursive: true, force: true }),
      rm(b, { recursive: true, force: true })
    ]);
  }
});

test("L2 byte cap evicts a large unpinned workspace before a small recent one", async () => {
  const cacheBase = await mkdtemp(path.join(tmpdir(), "java-lsp-l2-bytes-"));
  const largeRoot = await mkdtemp(path.join(tmpdir(), "java-lsp-l2-large-"));
  const smallRoot = await mkdtemp(path.join(tmpdir(), "java-lsp-l2-small-"));
  const now = Date.parse("2026-06-21T00:00:00.000Z");
  try {
    await writeMeta(cacheBase, "large", {
      repoRoot: largeRoot,
      lastRequestAt: new Date(now - 120000).toISOString()
    });
    await writeMeta(cacheBase, "small", {
      repoRoot: smallRoot,
      lastRequestAt: new Date(now - 60000).toISOString()
    });
    await mkdir(path.join(cacheBase, "large", "workspace"), { recursive: true });
    await writeFile(path.join(cacheBase, "large", "workspace", "blob.bin"), Buffer.alloc(256 * 1024, 1));
    await writeFile(path.join(cacheBase, "small", "tiny.txt"), "x\n");

    const result = await cleanupStaleWorktreeCachesAsync({
      cacheBase,
      now,
      unpinnedMaxDirs: 0,
      unpinnedMaxBytes: 64 * 1024
    });

    assert.equal(existsSync(path.join(cacheBase, "large")), false);
    assert.equal(existsSync(path.join(cacheBase, "small")), true);
    assert.equal(result.removed, 1);
  } finally {
    await Promise.all([
      rm(cacheBase, { recursive: true, force: true }),
      rm(largeRoot, { recursive: true, force: true }),
      rm(smallRoot, { recursive: true, force: true })
    ]);
  }
});

test("dry-run reports removals without deleting directories or retired files", async () => {
  const cacheBase = await mkdtemp(path.join(tmpdir(), "java-lsp-dry-"));
  try {
    await writeMeta(cacheBase, "dead", { repoRoot: "/tmp/java-lsp-dry-missing" });
    await writeFile(path.join(cacheBase, "dead", "source-index.meta.json"), "{}\n");
    const result = await cleanupStaleWorktreeCachesAsync({ cacheBase, dryRun: true });
    assert.equal(result.removed, 1);
    assert.equal(existsSync(path.join(cacheBase, "dead")), true);
    assert.equal(existsSync(path.join(cacheBase, "dead", "source-index.meta.json")), true);
    assert.ok((result.reclaimedFiles ?? 0) >= 1);
  } finally {
    await rm(cacheBase, { recursive: true, force: true });
  }
});

test("lease pruning preserves a new runtime published between listing and deletion", async t => {
  const base = await mkdtemp(path.join(tmpdir(), "java-lsp-lease-race-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const repo = path.join(base, "runtime", "family", "repo");
  const token = path.join(repo, "new-owner");
  await mkdir(repo, { recursive: true });
  const metadata = JSON.stringify({ pid: process.pid, ownerToken: "new-owner" });

  // Publish at the deletion syscall boundary, after any emptiness check has returned.
  let published = false;
  function publish(dir: fs.PathLike) {
    if (dir !== repo || published) return;
    published = true;
    fs.mkdirSync(token);
    fs.writeFileSync(path.join(token, "metadata.json"), metadata);
  }
  const { rmSync, rmdirSync } = fs;
  t.mock.method(fs, "rmSync", (dir: fs.PathLike, options?: fs.RmOptions) => {
    publish(dir);
    rmSync(dir, options);
  });
  t.mock.method(fs, "rmdirSync", (dir: fs.PathLike, options?: fs.RmDirOptions) => {
    publish(dir);
    rmdirSync(dir, options);
  });
  syncBuiltinESMExports();
  try {
    assert.equal(reclaimDeadRuntimeLeases(base), 0);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
  assert.equal(published, true);
  assert.equal(await readFile(path.join(token, "metadata.json"), "utf8"), metadata);
});

test("lease pruning removes only empty parents and leaves dry runs and hidden files intact", async t => {
  const base = await mkdtemp(path.join(tmpdir(), "java-lsp-lease-prune-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const empty = path.join(base, "runtime", "empty", "repo");
  const hidden = path.join(base, "runtime", "busy", "repo", ".staging");
  await mkdir(empty, { recursive: true });
  await mkdir(path.dirname(hidden), { recursive: true });
  await writeFile(hidden, "pending");
  assert.equal(reclaimDeadRuntimeLeases(base, undefined, true), 0);
  assert.ok(existsSync(empty));
  assert.equal(reclaimDeadRuntimeLeases(base), 0);
  assert.equal(existsSync(path.dirname(empty)), false);
  assert.equal(await readFile(hidden, "utf8"), "pending");
});

for (const explicit of [false, true]) {
  test(`cache cleanup uses ${explicit ? "the explicit leaseBase" : "leases under the selected cacheBase"} for liveness and reclamation`, async t => {
    const root = await mkdtemp(path.join(tmpdir(), "java-lsp-lease-selection-"));
    const cacheBase = path.join(root, "缓存");
    const other = path.join(root, "other");
    const previous = process.env.JAVA_LSP_CACHE_BASE;
    process.env.JAVA_LSP_CACHE_BASE = other;
    t.after(() => {
      if (previous === undefined) delete process.env.JAVA_LSP_CACHE_BASE;
      else process.env.JAVA_LSP_CACHE_BASE = previous;
    });
    const leaseBase = path.join(explicit ? other : cacheBase, "leases");
    const untouched = path.join(explicit ? cacheBase : other, "leases");
    const identity = { repoRoot: path.join(root, "work"), repoHash: "repo", familyHash: "family", isLinkedWorktree: true };
    const store = new FileCrossProcessLeaseStore(leaseBase, defaultLeaseClockDeps());
    await store.open({ sweepSlots: 1 });
    const live = await store.acquireRuntime(identity);
    t.after(async () => {
      try { await live.release(); } finally { await rm(root, { recursive: true, force: true }); }
    });
    await writeMeta(cacheBase, "active", { ...identity, ownerToken: live.owner.ownerToken, ownerPid: process.pid });
    const pinned = path.join(root, "pin");
    await writeMeta(cacheBase, "pin", { repoRoot: pinned });
    await writeMeta(cacheBase, "stale", { repoRoot: path.join(root, "gone"), repoHash: "stale", familyHash: "family" });
    const dead = path.join("runtime", "family", "stale", "dead");
    for (const base of [leaseBase, untouched]) {
      await mkdir(path.join(base, dead), { recursive: true });
      await writeFile(path.join(base, dead, "metadata.json"), JSON.stringify({ pid: -1, ownerToken: "dead" }));
    }
    const options = {
      cacheBase, ...(explicit ? { leaseBase } : {}),
      protectedRepoRoots: new Set([pinned]), isAlive: (pid: number) => pid === process.pid
    };
    const preview = await cleanupStaleWorktreeCachesAsync({ ...options, dryRun: true });
    assert.deepEqual(preview.removedDirs, [path.join(cacheBase, "stale")]);
    assert.equal(preview.reclaimedLeases, 1);
    assert.ok(existsSync(path.join(leaseBase, dead)));
    assert.ok(existsSync(path.join(cacheBase, "stale")));
    const result = await cleanupStaleWorktreeCachesAsync(options);
    assert.deepEqual(result.removedDirs, preview.removedDirs);
    assert.equal(result.reclaimedLeases, preview.reclaimedLeases);
    assert.equal(existsSync(path.join(cacheBase, "stale")), false);
    assert.equal(existsSync(path.join(leaseBase, dead)), false);
    assert.ok(existsSync(path.join(untouched, dead, "metadata.json")));
    assert.ok(existsSync(path.join(live.path, "metadata.json")));
    assert.ok(existsSync(path.join(cacheBase, "active")));
    assert.ok(existsSync(path.join(cacheBase, "pin")));
  });
}

test("cleanupStaleWorktreeCachesAsync removes dead runtime lease directories", async () => {
  const cacheBase = await mkdtemp(path.join(tmpdir(), "java-lsp-lease-gc-"));
  const leaseBase = path.join(cacheBase, "leases");
  const deadDir = path.join(leaseBase, "runtime", "familydead", "repodead", "token-dead");
  const liveDir = path.join(leaseBase, "runtime", "familylive", "repolive", "token-live");
  const candidateDir = path.join(leaseBase, "runtime", "familylive", "repolive", ".candidate-in-flight");
  try {
    await mkdir(deadDir, { recursive: true });
    await mkdir(liveDir, { recursive: true });
    await mkdir(candidateDir, { recursive: true });
    await writeFile(path.join(deadDir, "metadata.json"), JSON.stringify({ pid: 1, ownerToken: "dead" }));
    await writeFile(path.join(liveDir, "metadata.json"), JSON.stringify({ pid: process.pid, ownerToken: "live" }));
    const result = await cleanupStaleWorktreeCachesAsync({
      cacheBase,
      leaseBase,
      isAlive: pid => pid === process.pid
    });
    assert.equal(existsSync(deadDir), false);
    assert.equal(existsSync(liveDir), true);
    assert.equal(existsSync(candidateDir), true, "hidden staging directories must not be deleted");
    assert.ok((result.reclaimedLeases ?? 0) >= 1);
  } finally {
    await rm(cacheBase, { recursive: true, force: true });
  }
});

test("cleanupStaleWorktreeCachesAsync uses acquireAsync and async rm while preserving ownership safety", async t => {
  const cacheBase = await mkdtemp(path.join(tmpdir(), "java-lsp-async-cleanup-cache-"));
  const ownershipBase = await mkdtemp(path.join(tmpdir(), "java-lsp-async-cleanup-own-"));
  const liveRoot = await mkdtemp(path.join(tmpdir(), "java-lsp-async-cleanup-live-"));
  const staleRoot = await mkdtemp(path.join(tmpdir(), "java-lsp-async-cleanup-stale-"));
  const corruptRoot = await mkdtemp(path.join(tmpdir(), "java-lsp-async-cleanup-corrupt-"));
  t.after(async () => {
    await Promise.all([cacheBase, ownershipBase, liveRoot, staleRoot, corruptRoot].map(dir => rm(dir, { recursive: true, force: true })));
  });

  const now = Date.parse("2026-04-15T00:00:00Z");
  const expired = "2026-04-01T00:00:00Z";
  await writeMeta(cacheBase, "live-owned", { repoRoot: liveRoot, lastRequestAt: expired });
  await writeMeta(cacheBase, "stale-reclaimable", { repoRoot: staleRoot, lastRequestAt: expired });
  await writeMeta(cacheBase, "corrupt-lock", { repoRoot: corruptRoot, lastRequestAt: expired });

  const liveOwner = new RepoOwnershipManager({
    baseDir: ownershipBase,
    cacheBase,
    transport: "streamable_http",
    buildSha: "live-build",
    ownerToken: "live-owner",
    pid: process.pid,
    processStartIdentity: processStartIdentityForPid(process.pid) || `pid-only:${process.pid}`
  });
  const liveLease = await liveOwner.acquireAsync(liveRoot);
  t.after(() => liveLease.release());

  const corruptLockPath = liveOwner.lockPath(corruptRoot);
  await mkdir(corruptLockPath, { recursive: true });
  await writeFile(path.join(corruptLockPath, "owner.json"), "not-json\n");

  const result = await cleanupStaleWorktreeCachesAsync({ cacheBase, ownershipBase, now });
  assert.equal(result.removed, 1);
  assert.equal(existsSync(path.join(cacheBase, "stale-reclaimable")), false);
  assert.equal(existsSync(path.join(cacheBase, "live-owned")), true);
  assert.equal(existsSync(path.join(cacheBase, "corrupt-lock")), true);

  const janitorOwner = new RepoOwnershipManager({
    baseDir: ownershipBase,
    cacheBase,
    transport: "streamable_http",
    buildSha: "janitor-build",
    ownerToken: "janitor-owner"
  });
  let asyncAcquireCalls = 0;
  let asyncRemoveCalls = 0;
  await writeMeta(cacheBase, "custom-async", { repoRoot: staleRoot, lastRequestAt: expired });
  const customResult = await cleanupStaleWorktreeCachesAsync({
    cacheBase,
    ownershipBase,
    now,
    ownership: {
      acquire() { throw new Error("sync acquire must not be used by cleanupStaleWorktreeCachesAsync"); },
      async acquireAsync(repoRoot) {
        asyncAcquireCalls += 1;
        return janitorOwner.acquireAsync(repoRoot);
      }
    },
    removeCacheRoot: async dir => {
      asyncRemoveCalls += 1;
      await rm(dir, { recursive: true, force: true });
    }
  });
  assert.equal(asyncAcquireCalls, 3);
  assert.equal(asyncRemoveCalls, 1);
  assert.equal(customResult.removed, 1);
  assert.equal(existsSync(path.join(cacheBase, "live-owned")), true);
  assert.equal(existsSync(path.join(cacheBase, "corrupt-lock")), true);
});

async function writeMeta(cacheBase: string, name: string, meta: Record<string, unknown>): Promise<void> {
  const dir = path.join(cacheBase, name);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, "repo-meta.json"), `${JSON.stringify({ schemaVersion: 1, ...meta }, null, 2)}\n`);
}

test("legacy semantic files survive expiration, quota pressure and missing metadata", async t => {
  const cacheBase = await mkdtemp(path.join(tmpdir(), "legacy-cache-"));
  t.after(() => rm(cacheBase, { recursive: true, force: true }));
  const now = Date.now();
  const entries = ["expired", "quota", "abcdef012345"];
  for (const name of entries) {
    const directory = path.join(cacheBase, name);
    await mkdir(directory);
    if (name !== entries[2]) {
      await writeMeta(cacheBase, name, { repoRoot: tmpdir(), lastRequestAt: new Date(name === "expired" ? 0 : now).toISOString() });
    }
    await writeFile(path.join(directory, "semantic-edges-v2.json.gz"), "rollback data");
  }
  const result = await cleanupStaleWorktreeCachesAsync({ cacheBase, now, noMetaGraceMs: 0, unpinnedMaxBytes: 1 });
  assert.equal(result.removed, 0);
  for (const name of entries) {
    assert.equal(await readFile(path.join(cacheBase, name, "semantic-edges-v2.json.gz"), "utf8"), "rollback data");
  }
});
