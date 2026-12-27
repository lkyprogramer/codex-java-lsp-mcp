import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import test from "node:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  FileCrossProcessLeaseStore,
  LeaseConfigError,
  type CrossProcessLeaseStore,
  type LeaseOwner
} from "./cross-process-lease.js";
import { DeadlineBudget } from "./runtime/deadline-budget.js";
import type { WorktreeIdentity } from "./worktree-identity.js";

function tempLeaseRoot(): string {
  return mkdtempSync(path.join(tmpdir(), "lease-"));
}

function identity(repoRoot: string, repoHash: string, familyHash?: string): WorktreeIdentity {
  return { repoRoot, repoHash, familyHash, isLinkedWorktree: false };
}

function budget(ms = 500): DeadlineBudget {
  return DeadlineBudget.fromTimeout(ms);
}

type StoreOptions = {
  pid: number;
  alive: Set<number>;
  jdtSlots?: number;
  sweepSlots?: number;
  orphanGraceMs?: number;
  capacityLockTimeoutMs?: number;
  now?: () => number;
};

async function leaseStore(root: string, options: StoreOptions): Promise<FileCrossProcessLeaseStore> {
  const store = new FileCrossProcessLeaseStore(root, {
    pid: options.pid,
    isAlive: pid => options.alive.has(pid),
    now: options.now ?? (() => Date.now()),
    orphanGraceMs: options.orphanGraceMs ?? 30,
    capacityLockTimeoutMs: options.capacityLockTimeoutMs ?? 1000
  });
  await store.open({ jdtSlots: options.jdtSlots ?? 1, sweepSlots: options.sweepSlots ?? 1 });
  return store;
}

async function countClaimedSlots(
  store: CrossProcessLeaseStore,
  kind: "jdt-slots" | "sweep-slots" | "build-slots"
): Promise<number> {
  const status = await store.status();
  if (kind === "jdt-slots") return status.claimedJdtSlots;
  if (kind === "sweep-slots") return status.claimedSweepSlots;
  return status.claimedBuildSlots;
}

test("two processes cannot exceed one machine JDT slot", async () => {
  const shared = tempLeaseRoot();
  const first = await leaseStore(shared, { pid: 101, alive: new Set([101, 202]), jdtSlots: 1 });
  const second = await leaseStore(shared, { pid: 202, alive: new Set([101, 202]), jdtSlots: 1 });

  const a = await first.acquireJdt(identity("/repo-a", "a"), budget());
  assert.equal(a.kind, "ACQUIRED");
  const b = await second.tryAcquireJdt(identity("/repo-b", "b"));
  assert.equal(b.kind, "NO_GLOBAL_SLOT");

  if (a.kind !== "ACQUIRED") throw new Error("unreachable");
  await a.lease.release();
  const b2 = await second.acquireJdt(identity("/repo-b", "b"), budget());
  assert.equal(b2.kind, "ACQUIRED");
  if (b2.kind !== "ACQUIRED") throw new Error("unreachable");
  await b2.lease.release();
});

test("sibling worktrees acquire independent JDT worktree leases when slots allow", async () => {
  const shared = tempLeaseRoot();
  const first = await leaseStore(shared, { pid: 101, alive: new Set([101, 202]), jdtSlots: 2 });
  const second = await leaseStore(shared, { pid: 202, alive: new Set([101, 202]), jdtSlots: 2 });
  const primary = identity("/repo/primary", "primary-hash", "family");
  const linked = identity("/repo/linked", "linked-hash", "family");

  const a = await first.tryAcquireJdt(primary);
  const b = await second.tryAcquireJdt(linked);
  assert.equal(a.kind, "ACQUIRED");
  assert.equal(b.kind, "ACQUIRED", "a sibling worktree must not share the other worktree's JDT lease");
  if (a.kind !== "ACQUIRED" || b.kind !== "ACQUIRED") throw new Error("unreachable");
  assert.notEqual(a.lease.worktree.path, b.lease.worktree.path);
  await a.lease.release();
  await b.lease.release();
});

test("same worktree second process is rejected before a second JDT slot", async () => {
  const shared = tempLeaseRoot();
  const first = await leaseStore(shared, { pid: 101, alive: new Set([101, 202]), jdtSlots: 2 });
  const second = await leaseStore(shared, { pid: 202, alive: new Set([101, 202]), jdtSlots: 2 });
  const id = identity("/same-worktree", "same");

  const a = await first.acquireJdt(id, budget());
  const b = await second.tryAcquireJdt(id);
  assert.equal(a.kind, "ACQUIRED");
  assert.equal(b.kind, "BUSY_SAME_WORKTREE");
  assert.equal(await countClaimedSlots(first, "jdt-slots"), 1, "the rejected second attempt never claimed a slot");
  if (a.kind !== "ACQUIRED") throw new Error("unreachable");
  await a.lease.release();
});

test("a dead-PID worktree lease is reclaimed", async () => {
  const shared = tempLeaseRoot();
  const first = await leaseStore(shared, { pid: 101, alive: new Set([101]), jdtSlots: 1 });
  const id = identity("/repo-a", "a");
  const a = await first.acquireJdt(id, budget());
  assert.equal(a.kind, "ACQUIRED");

  // From a second store's point of view, pid 101 is no longer alive.
  const second = await leaseStore(shared, { pid: 202, alive: new Set([202]), jdtSlots: 1 });
  const b = await second.tryAcquireJdt(id);
  assert.equal(b.kind, "ACQUIRED", "the dead owner's worktree lease was reclaimed");
  if (b.kind !== "ACQUIRED") throw new Error("unreachable");
  const status = await second.status();
  assert.equal(status.staleLeaseReclaims > 0, true);
  await b.lease.release();
});

test("a dead owner with no live JDT child allows worktree and global slot reclaim", async () => {
  const shared = tempLeaseRoot();
  const first = await leaseStore(shared, { pid: 101, alive: new Set([101]), jdtSlots: 1 });
  const id = identity("/repo-a", "a");
  const a = await first.acquireJdt(id, budget());
  assert.equal(a.kind, "ACQUIRED");
  if (a.kind !== "ACQUIRED") throw new Error("unreachable");
  // No jdtlsPid was ever recorded: this owner has no known child at all.

  const second = await leaseStore(shared, { pid: 202, alive: new Set([202]), jdtSlots: 1 });
  const b = await second.acquireJdt(id, budget());
  assert.equal(b.kind, "ACQUIRED");
  if (b.kind !== "ACQUIRED") throw new Error("unreachable");
  await b.lease.release();
});

test("a dead owner whose recorded jdtlsPid is still alive is ORPHAN_JDT and is not reclaimed until the child exits", async () => {
  const shared = tempLeaseRoot();
  const alive = new Set([101, 999]);
  const first = await leaseStore(shared, { pid: 101, alive, jdtSlots: 1 });
  const id = identity("/repo-a", "a");
  const a = await first.acquireJdt(id, budget());
  assert.equal(a.kind, "ACQUIRED");
  if (a.kind !== "ACQUIRED") throw new Error("unreachable");
  const recorded = await a.lease.recordJdtlsPid(999);
  assert.equal(recorded, true);

  // Owner process 101 dies, but its spawned JDT child 999 is still running.
  alive.delete(101);
  const second = await leaseStore(shared, { pid: 202, alive, jdtSlots: 1 });
  const attempt = await second.tryAcquireJdt(id);
  assert.equal(attempt.kind, "ORPHAN_JDT");
  if (attempt.kind === "ORPHAN_JDT") {
    assert.equal(attempt.owner.jdtlsPid, 999);
  }

  // The orphaned child finally exits: now it is safe to reclaim.
  alive.delete(999);
  const afterChildExit = await second.tryAcquireJdt(id);
  assert.equal(afterChildExit.kind, "ACQUIRED");
  if (afterChildExit.kind === "ACQUIRED") {
    await afterChildExit.lease.release();
  }
});

test("a live PID with a stale heartbeat is not stolen", async () => {
  const shared = tempLeaseRoot();
  const clock = { value: Date.now() };
  const first = await leaseStore(shared, { pid: 101, alive: new Set([101, 202]), jdtSlots: 1, now: () => clock.value });
  const id = identity("/repo-a", "a");
  const a = await first.acquireJdt(id, budget());
  assert.equal(a.kind, "ACQUIRED");

  // Advance the clock far past any orphan grace window without the owner
  // ever heartbeating again. Liveness is PID-based, not heartbeat-based.
  clock.value += 10 * 60 * 1000;
  const second = await leaseStore(shared, { pid: 202, alive: new Set([101, 202]), jdtSlots: 1, now: () => clock.value });
  const b = await second.tryAcquireJdt(id);
  assert.equal(b.kind, "BUSY_SAME_WORKTREE", "a live PID is never stolen regardless of heartbeat staleness");
});

test("a directory created without metadata is reclaimed only after orphanGraceMs", async () => {
  const shared = tempLeaseRoot();
  const clock = { value: Date.now() };
  const orphanGraceMs = 1000;
  const store = await leaseStore(shared, { pid: 202, alive: new Set([202]), jdtSlots: 1, orphanGraceMs, now: () => clock.value });
  const id = identity("/repo-a", "a");

  // Simulate a crash between mkdir and the metadata rename: the directory
  // exists but metadata.json never landed.
  const orphanDir = path.join(shared, "jdt-worktree", "a");
  mkdirSync(orphanDir, { recursive: true });
  // inspectLeaseDir uses the directory's real ctime, not the fake clock. Align
  // after mkdir so store.open() latency cannot eat the +10ms grace slack.
  clock.value = statSync(orphanDir).ctimeMs;

  const tooEarly = await store.tryAcquireJdt(id);
  assert.equal(tooEarly.kind, "BUSY_SAME_WORKTREE", "not yet reclaimable within the grace window");

  clock.value += orphanGraceMs + 10;
  const afterGrace = await store.tryAcquireJdt(id);
  assert.equal(afterGrace.kind, "ACQUIRED");
  if (afterGrace.kind === "ACQUIRED") {
    await afterGrace.lease.release();
  }
});

test("release with a different ownerToken cannot delete another owner's lease", async () => {
  const shared = tempLeaseRoot();
  const store = await leaseStore(shared, { pid: 101, alive: new Set([101]), jdtSlots: 1 });
  const id = identity("/repo-a", "a");
  const a = await store.acquireJdt(id, budget());
  assert.equal(a.kind, "ACQUIRED");
  if (a.kind !== "ACQUIRED") throw new Error("unreachable");

  // Simulate another process having reclaimed and re-acquired the same
  // directory between our acquire and our release.
  const metaPath = path.join(a.lease.worktree.path, "metadata.json");
  const currentOwner = JSON.parse(readFileSync(metaPath, "utf8")) as LeaseOwner;
  const otherOwner: LeaseOwner = { ...currentOwner, ownerToken: "someone-else" };
  const tmpPath = `${metaPath}.rewrite.tmp`;
  writeFileSync(tmpPath, JSON.stringify(otherOwner));
  renameSync(tmpPath, metaPath);

  await a.lease.worktree.release();
  assert.equal(existsSync(a.lease.worktree.path), true, "a stale-token release must not delete the new owner's lease");
});

test("timeout while waiting for a JDT slot leaves no worktree lease behind", async () => {
  const shared = tempLeaseRoot();
  const store = await leaseStore(shared, { pid: 101, alive: new Set([101]), jdtSlots: 0 });
  const id = identity("/repo-a", "a");

  const result = await store.acquireJdt(id, budget(120));
  assert.equal(result.kind, "NO_GLOBAL_SLOT");
  assert.equal(existsSync(path.join(shared, "jdt-worktree", "a")), false, "no orphaned worktree lease remains");
});

test("two stores requesting different jdtSlots while one lease is live both obey the persisted capacity", async () => {
  const shared = tempLeaseRoot();
  const first = await leaseStore(shared, { pid: 101, alive: new Set([101, 202]), jdtSlots: 2 });
  const id = identity("/repo-a", "a");
  const a = await first.acquireJdt(id, budget());
  assert.equal(a.kind, "ACQUIRED");
  if (a.kind !== "ACQUIRED") throw new Error("unreachable");

  const second = await leaseStore(shared, { pid: 202, alive: new Set([101, 202]), jdtSlots: 5 });
  const secondStatus = await second.status();
  assert.equal(secondStatus.configuredJdtSlots, 2, "existing capacity is authoritative while a lease is live");
  assert.equal(secondStatus.capacityConflict, true);
  const firstStatus = await first.status();
  assert.equal(firstStatus.capacityConflict, false, "the original opener sees no conflict");

  await a.lease.release();

  const third = await leaseStore(shared, { pid: 303, alive: new Set([101, 202, 303]), jdtSlots: 5 });
  const thirdStatus = await third.status();
  assert.equal(thirdStatus.configuredJdtSlots, 5, "capacity can be replaced once no lease is live");
  assert.equal(thirdStatus.capacityConflict, false);
});

test("concurrent open() does not throw ENOENT when capacity.lock vanishes mid-inspect", async () => {
  const shared = tempLeaseRoot();
  const errors: unknown[] = [];
  await Promise.all(Array.from({ length: 16 }, async (_, index) => {
    const store = new FileCrossProcessLeaseStore(shared, {
      pid: 700 + index,
      isAlive: () => true,
      now: () => Date.now(),
      orphanGraceMs: 30,
      capacityLockTimeoutMs: 2000
    });
    try {
      await store.open({ jdtSlots: 1, sweepSlots: 1 });
    } catch (error) {
      errors.push(error);
    }
  }));
  assert.equal(
    errors.filter(error => (error as NodeJS.ErrnoException).code === "ENOENT").length,
    0,
    errors.map(error => error instanceof Error ? error.stack ?? error.message : String(error)).join("\n")
  );
});

test("a dead or metadata-less expired capacity.lock is reclaimed, while a live lock owner is never stolen", async () => {
  const shared = tempLeaseRoot();
  // A crash mid-negotiation: capacity.lock exists with no metadata.
  mkdirSync(path.join(shared, "capacity.lock"), { recursive: true });
  const clock = { value: Date.now() };
  // Advance the clock past the grace window before the first attempt, so
  // open() reclaims on its first inspection instead of looping on a real
  // wall-clock delay against a clock that (by design) never advances itself.
  clock.value += 1000;
  const reclaimStore = new FileCrossProcessLeaseStore(shared, {
    pid: 101,
    isAlive: pid => pid === 101,
    now: () => clock.value,
    orphanGraceMs: 50,
    capacityLockTimeoutMs: 200
  });
  await reclaimStore.open({ jdtSlots: 1, sweepSlots: 1 });
  const status = await reclaimStore.status();
  assert.equal(status.opened, true, "a metadata-less capacity.lock was reclaimed rather than blocking forever");

  // Now simulate a live (different, alive) process holding the lock: open()
  // must time out rather than steal it.
  mkdirSync(path.join(shared, "capacity.lock"), { recursive: true });
  writeFileSync(
    path.join(shared, "capacity.lock", "metadata.json"),
    JSON.stringify({ ownerToken: "live-owner", pid: 555, repoRoot: "", repoHash: "", acquiredAt: "now", heartbeatAt: "now" })
  );
  const blockedStore = new FileCrossProcessLeaseStore(shared, {
    pid: 606,
    isAlive: (pid: number) => pid === 555 || pid === 606,
    now: () => Date.now(),
    orphanGraceMs: 30,
    capacityLockTimeoutMs: 100
  });
  await assert.rejects(() => blockedStore.open({ jdtSlots: 1, sweepSlots: 1 }));
});

test("acquireSweep bounds to the configured sweep slots and rejects use before open()", async () => {
  const shared = tempLeaseRoot();
  const unopened = new FileCrossProcessLeaseStore(shared, {
    pid: 101,
    isAlive: pid => pid === 101,
    now: () => Date.now(),
    orphanGraceMs: 30,
    capacityLockTimeoutMs: 200
  });
  await assert.rejects(
    () => unopened.acquireSweep(identity("/repo-a", "a"), budget()),
    (error: unknown) => error instanceof LeaseConfigError
  );

  const store = await leaseStore(shared, { pid: 202, alive: new Set([202]), sweepSlots: 1 });
  const first = await store.acquireSweep(identity("/repo-a", "a"), budget());
  assert.equal(first.kind, "SWEEP_SLOT");
  assert.equal(await countClaimedSlots(store, "sweep-slots"), 1);

  const second = store.acquireSweep(identity("/repo-b", "b"), budget(120));
  await assert.rejects(() => second, (error: unknown) => error instanceof Error && /Deadline exceeded/i.test(error.message));

  await first.release();
  const third = await store.acquireSweep(identity("/repo-b", "b"), budget());
  assert.equal(third.kind, "SWEEP_SLOT");
  await third.release();
});

test("acquireBuild is a single machine-wide slot independent of sweep capacity", async () => {
  const shared = tempLeaseRoot();
  const unopened = new FileCrossProcessLeaseStore(shared, {
    pid: 101,
    isAlive: pid => pid === 101,
    now: () => Date.now(),
    orphanGraceMs: 30,
    capacityLockTimeoutMs: 200
  });
  await assert.rejects(
    () => unopened.acquireBuild(identity("/repo-a", "a"), budget()),
    (error: unknown) => error instanceof LeaseConfigError
  );

  const firstStore = await leaseStore(shared, { pid: 202, alive: new Set([202, 303]), sweepSlots: 4 });
  const secondStore = await leaseStore(shared, { pid: 303, alive: new Set([202, 303]), sweepSlots: 4 });
  const first = await firstStore.acquireBuild(identity("/repo-a", "a"), budget());
  assert.equal(first.kind, "BUILD_SLOT");
  assert.equal(await countClaimedSlots(firstStore, "build-slots"), 1);

  const blocked = secondStore.acquireBuild(identity("/repo-b", "b"), budget(120));
  await assert.rejects(
    () => blocked,
    (error: unknown) => error instanceof Error && /Deadline exceeded/i.test(error.message)
  );

  await first.release();
  const second = await secondStore.acquireBuild(identity("/repo-b", "b"), budget());
  assert.equal(second.kind, "BUILD_SLOT");
  assert.equal(await countClaimedSlots(secondStore, "build-slots"), 1);
  await second.release();
});

test("release against a metadata-less directory leaves the directory untouched", async () => {
  const shared = tempLeaseRoot();
  const store = await leaseStore(shared, { pid: 101, alive: new Set([101]), jdtSlots: 1 });
  const id = identity("/repo-a", "a");
  const a = await store.acquireJdt(id, budget());
  assert.equal(a.kind, "ACQUIRED");
  if (a.kind !== "ACQUIRED") throw new Error("unreachable");

  rmSync(path.join(a.lease.worktree.path, "metadata.json"), { force: true });
  await a.lease.worktree.release();
  assert.equal(existsSync(a.lease.worktree.path), true, "release must not delete a directory when metadata.json is missing");
  await a.lease.slot.release();
});

test("stale releaseCapacityLock does not delete capacity.lock owned by another token or missing metadata", async () => {
  const shared = tempLeaseRoot();
  const seed = await leaseStore(shared, { pid: 101, alive: new Set([101]), jdtSlots: 1 });
  const live = await seed.acquireJdt(identity("/repo-a", "a"), budget());
  assert.equal(live.kind, "ACQUIRED");
  if (live.kind !== "ACQUIRED") throw new Error("unreachable");

  const lockDir = path.join(shared, "capacity.lock");
  let replaced = false;
  const storeReplaced = new FileCrossProcessLeaseStore(shared, {
    pid: 202,
    isAlive: pid => {
      if (!replaced && existsSync(path.join(lockDir, "metadata.json"))) {
        replaced = true;
        const current = JSON.parse(readFileSync(path.join(lockDir, "metadata.json"), "utf8")) as LeaseOwner;
        writeFileSync(path.join(lockDir, "metadata.json"), JSON.stringify({ ...current, ownerToken: "other-capacity-owner" }));
      }
      return pid === 101 || pid === 202;
    },
    now: () => Date.now(),
    orphanGraceMs: 30,
    capacityLockTimeoutMs: 1000
  });
  await storeReplaced.open({ jdtSlots: 1, sweepSlots: 1 });
  assert.equal(replaced, true);
  assert.equal(existsSync(lockDir), true, "releaseCapacityLock must not remove capacity.lock with another ownerToken");
  const retained = JSON.parse(readFileSync(path.join(lockDir, "metadata.json"), "utf8")) as LeaseOwner;
  assert.equal(retained.ownerToken, "other-capacity-owner");

  rmSync(lockDir, { recursive: true, force: true });
  let stripped = false;
  const storeMissingMeta = new FileCrossProcessLeaseStore(shared, {
    pid: 303,
    isAlive: pid => {
      if (!stripped && existsSync(path.join(lockDir, "metadata.json"))) {
        stripped = true;
        rmSync(path.join(lockDir, "metadata.json"), { force: true });
      }
      return pid === 101 || pid === 303;
    },
    now: () => Date.now(),
    orphanGraceMs: 30,
    capacityLockTimeoutMs: 1000
  });
  await storeMissingMeta.open({ jdtSlots: 1, sweepSlots: 1 });
  assert.equal(stripped, true);
  assert.equal(existsSync(lockDir), true, "releaseCapacityLock must not remove capacity.lock when metadata.json is missing");
  rmSync(lockDir, { recursive: true, force: true });
  await live.lease.release();
});

test("open() racing with a live claim does not delete the newly claimed worktree lease", async () => {
  const shared = tempLeaseRoot();
  const alive = new Set([101, 202, 303]);
  const first = await leaseStore(shared, { pid: 101, alive, jdtSlots: 2 });
  const id = identity("/repo-a", "a");
  const initial = await first.acquireJdt(id, budget());
  assert.equal(initial.kind, "ACQUIRED");
  const claimant = await leaseStore(shared, { pid: 202, alive, jdtSlots: 2 });

  // Owner 101 crashes; its worktree and slot leases are now stale.
  alive.delete(101);

  let raced = false;
  let claimedHandle: Awaited<ReturnType<FileCrossProcessLeaseStore["tryAcquireJdt"]>> | undefined;
  const opener = new FileCrossProcessLeaseStore(shared, {
    pid: 303,
    isAlive: pid => {
      if (pid === 101 && !raced) {
        raced = true;
        // Interleave a live claim by pid 202 right after scanFlatRootForLive
        // inspects the dead owner 101 and before it attempts reclamation.
        void claimant.tryAcquireJdt(id).then(result => {
          claimedHandle = result;
        });
      }
      return alive.has(pid);
    },
    now: () => Date.now(),
    orphanGraceMs: 30,
    capacityLockTimeoutMs: 1000
  });
  await opener.open({ jdtSlots: 5, sweepSlots: 1 });
  assert.equal(raced, true);
  assert.ok(claimedHandle && claimedHandle.kind === "ACQUIRED", "concurrent claimant should acquire the dead lease");
  const worktreeDir = path.join(shared, "jdt-worktree", "a");
  assert.equal(existsSync(worktreeDir), true, "scanFlatRootForLive must not delete the newly claimed live lease");
  const ownerOnDisk = JSON.parse(readFileSync(path.join(worktreeDir, "metadata.json"), "utf8")) as LeaseOwner;
  assert.equal(ownerOnDisk.pid, 202);
  const openerStatus = await opener.status();
  assert.equal(openerStatus.configuredJdtSlots, 2, "open() must observe the newly claimed live lease and keep existing capacity");
  assert.equal(openerStatus.capacityConflict, true);
  if (claimedHandle && claimedHandle.kind === "ACQUIRED") {
    await claimedHandle.lease.release();
  }
});

test("concurrent processes reclaiming a dead worktree lease grant exclusive ownership to exactly one winner", async () => {
  const shared = tempLeaseRoot();
  const deadPid = 999_999;
  const deadOwner: LeaseOwner = {
    ownerToken: "dead-owner-token",
    pid: deadPid,
    repoRoot: "/repo-race",
    repoHash: "race-hash",
    acquiredAt: new Date(0).toISOString(),
    heartbeatAt: new Date(0).toISOString()
  };
  const worktreeDir = path.join(shared, "jdt-worktree", "race-hash");
  const slotDir = path.join(shared, "jdt-slots", "slot-0");

  const leaseModuleUrl = pathToFileURL(path.join(import.meta.dirname, "cross-process-lease.js")).href;
  const workerCode = `
    import { createInterface } from "node:readline";
    import { FileCrossProcessLeaseStore, defaultLeaseClockDeps } from ${JSON.stringify(leaseModuleUrl)};
    const store = new FileCrossProcessLeaseStore(process.env.LEASE_ROOT, defaultLeaseClockDeps());
    await store.open({ jdtSlots: 1, sweepSlots: 1 });
    const rl = createInterface({ input: process.stdin });
    const nextLine = () => new Promise(resolve => rl.once("line", resolve));
    process.stdout.write(JSON.stringify({ phase: "READY", pid: process.pid }) + "\\n");
    await nextLine();
    const res = await store.tryAcquireJdt({ repoRoot: "/repo-race", repoHash: "race-hash", isLinkedWorktree: false });
    process.stdout.write(JSON.stringify({
      phase: "RESULT",
      pid: process.pid,
      kind: res.kind,
      ownerToken: res.kind === "ACQUIRED" ? res.lease.worktree.owner.ownerToken : undefined
    }) + "\\n");
    // Every contender must keep stdin open until the parent checks the winner.
    await nextLine();
    if (res.kind === "ACQUIRED") await res.lease.release();
    rl.close();
  `;

  type WorkerResult = { phase: string; pid: number; kind?: string; ownerToken?: string };
  const spawnWorker = (): {
    ready: Promise<void>;
    result: Promise<WorkerResult>;
    done: Promise<void>;
    send: (line: string) => void;
    closeInput: () => void;
  } => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", workerCode], {
      env: { ...process.env, LEASE_ROOT: shared },
      stdio: ["pipe", "pipe", "pipe"]
    });
    let stderr = "";
    child.stderr.on("data", chunk => {
      stderr += String(chunk);
    });
    let resolveReady: () => void = () => {};
    let rejectReady: (error: Error) => void = () => {};
    const ready = new Promise<void>((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });
    let resolveResult: (value: WorkerResult) => void = () => {};
    let rejectResult: (error: Error) => void = () => {};
    const result = new Promise<WorkerResult>((resolve, reject) => {
      resolveResult = resolve;
      rejectResult = reject;
    });
    let stdout = "";
    let readyDone = false;
    let resultDone = false;
    child.stdout.on("data", chunk => {
      stdout += String(chunk);
      for (;;) {
        const newlineIndex = stdout.indexOf("\n");
        if (newlineIndex === -1) break;
        const line = stdout.slice(0, newlineIndex);
        stdout = stdout.slice(newlineIndex + 1);
        const msg = JSON.parse(line) as WorkerResult;
        if (msg.phase === "READY" && !readyDone) {
          readyDone = true;
          resolveReady();
        } else if (msg.phase === "RESULT" && !resultDone) {
          resultDone = true;
          resolveResult(msg);
        }
      }
    });
    const done = new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => {
        if (!readyDone) rejectReady(error);
        if (!resultDone) rejectResult(error);
        reject(error);
      };
      child.on("error", onError);
      child.stdin.on("error", onError);
      child.stdout.on("error", onError);
      child.stderr.on("error", onError);
      child.on("close", code => {
        if (code !== 0) {
          const err = new Error(`worker exited with code ${String(code)}: ${stderr}`);
          if (!readyDone) rejectReady(err);
          if (!resultDone) rejectResult(err);
          reject(err);
          return;
        }
        if (!readyDone) rejectReady(new Error(`worker exited before READY: ${stderr}`));
        if (!resultDone) rejectResult(new Error(`worker exited before RESULT: ${stderr}`));
        resolve();
      });
    });
    return {
      ready,
      result,
      done,
      send: (line: string) => {
        child.stdin.write(`${line}\n`);
      },
      closeInput: () => {
        child.stdin.end();
      }
    };
  };

  const workers = Array.from({ length: 4 }, () => spawnWorker());
  try {
    await Promise.all(workers.map(worker => worker.ready));
    // Seed the dead worktree and slot leases AFTER all workers have opened,
    // so they race directly inside claimLeaseDir rather than open().
    mkdirSync(worktreeDir, { recursive: true });
    mkdirSync(slotDir, { recursive: true });
    writeFileSync(path.join(worktreeDir, "metadata.json"), JSON.stringify(deadOwner));
    writeFileSync(path.join(slotDir, "metadata.json"), JSON.stringify(deadOwner));

    for (const worker of workers) {
      worker.send("GO");
    }
    const results = await Promise.all(workers.map(worker => worker.result));
    const winners = results.filter(entry => entry.kind === "ACQUIRED");
    const busy = results.filter(entry => entry.kind === "BUSY_SAME_WORKTREE");
    assert.equal(winners.length, 1, `expected exactly 1 winner, got ${JSON.stringify(results)}`);
    assert.equal(busy.length, workers.length - 1, `expected all losers to see BUSY_SAME_WORKTREE, got ${JSON.stringify(results)}`);
    const ownerOnDisk = JSON.parse(readFileSync(path.join(worktreeDir, "metadata.json"), "utf8")) as LeaseOwner;
    assert.equal(ownerOnDisk.ownerToken, winners[0]?.ownerToken);
    assert.equal(ownerOnDisk.pid, winners[0]?.pid);
  } finally {
    for (const worker of workers) {
      worker.send("RELEASE");
      worker.closeInput();
    }
    await Promise.all(workers.map(worker => worker.done));
  }
});
