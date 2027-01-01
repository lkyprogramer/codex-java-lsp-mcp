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
  await store.open({ sweepSlots: options.sweepSlots ?? 1 });
  return store;
}

async function countClaimedSlots(
  store: CrossProcessLeaseStore,
  kind: "sweep-slots" | "build-slots"
): Promise<number> {
  const status = await store.status();
  if (kind === "sweep-slots") return status.claimedSweepSlots;
  return status.claimedBuildSlots;
}

test("a live PID with a stale heartbeat is not stolen", async () => {
  const shared = tempLeaseRoot();
  const clock = { value: Date.now() };
  const first = await leaseStore(shared, { pid: 101, alive: new Set([101, 202]), sweepSlots: 1, now: () => clock.value });
  const id = identity("/repo-a", "a");
  const a = await first.acquireSweep(id, budget());
  assert.equal(a.kind, "SWEEP_SLOT");

  // Advance the clock far past any orphan grace window without the owner
  // ever heartbeating again. Liveness is PID-based, not heartbeat-based.
  clock.value += 10 * 60 * 1000;
  const second = await leaseStore(shared, { pid: 202, alive: new Set([101, 202]), sweepSlots: 1, now: () => clock.value });
  await assert.rejects(second.acquireSweep(id, budget(5)), /Deadline exceeded/);
  await a.release();
});

test("a directory created without metadata is reclaimed only after orphanGraceMs", async () => {
  const shared = tempLeaseRoot();
  const clock = { value: Date.now() };
  const orphanGraceMs = 1000;
  const store = await leaseStore(shared, { pid: 202, alive: new Set([202]), sweepSlots: 1, orphanGraceMs, now: () => clock.value });
  const id = identity("/repo-a", "a");

  // Simulate a crash between mkdir and the metadata rename: the directory
  // exists but metadata.json never landed.
  const orphanDir = path.join(shared, "sweep-slots", "slot-0");
  mkdirSync(orphanDir, { recursive: true });
  // inspectLeaseDir uses the directory's real ctime, not the fake clock. Align
  // after mkdir so store.open() latency cannot eat the +10ms grace slack.
  clock.value = statSync(orphanDir).ctimeMs;

  await assert.rejects(store.acquireSweep(id, budget(5)), /Deadline exceeded/);

  clock.value += orphanGraceMs + 10;
  const afterGrace = await store.acquireSweep(id, budget());
  assert.equal(afterGrace.kind, "SWEEP_SLOT");
  if (afterGrace.kind === "SWEEP_SLOT") {
    await afterGrace.release();
  }
});

test("S2 a failed mutex open leaves the runtime lease releasable by its owner", async t => {
  const root = tempLeaseRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = await leaseStore(root, { pid: 101, alive: new Set([101]) });
  const lease = await store.acquireRuntime(identity("/仓库", "retry"));
  const mutex = path.join(root, ".lease-mutex.sqlite");
  renameSync(mutex, mutex + ".saved");
  mkdirSync(mutex);
  await assert.rejects(lease.release(), /unable to open database/i);
  assert.equal(existsSync(lease.path), true);
  rmSync(mutex, { recursive: true });
  renameSync(mutex + ".saved", mutex);
  await lease.release();
  assert.equal(existsSync(lease.path), false);
  await lease.release();
});

test("release with a different ownerToken cannot delete another owner's lease", async () => {
  const shared = tempLeaseRoot();
  const store = await leaseStore(shared, { pid: 101, alive: new Set([101]), sweepSlots: 1 });
  const id = identity("/repo-a", "a");
  const a = await store.acquireSweep(id, budget());
  assert.equal(a.kind, "SWEEP_SLOT");
  if (a.kind !== "SWEEP_SLOT") throw new Error("unreachable");

  // Simulate another process having reclaimed and re-acquired the same
  // directory between our acquire and our release.
  const metaPath = path.join(a.path, "metadata.json");
  const currentOwner = JSON.parse(readFileSync(metaPath, "utf8")) as LeaseOwner;
  const otherOwner: LeaseOwner = { ...currentOwner, ownerToken: "someone-else" };
  const tmpPath = `${metaPath}.rewrite.tmp`;
  writeFileSync(tmpPath, JSON.stringify(otherOwner));
  renameSync(tmpPath, metaPath);

  await a.release();
  assert.equal(existsSync(a.path), true, "a stale-token release must not delete the new owner's lease");
});

test("two stores requesting different sweepSlots while one lease is live both obey the persisted capacity", async () => {
  const shared = tempLeaseRoot();
  const first = await leaseStore(shared, { pid: 101, alive: new Set([101, 202]), sweepSlots: 2 });
  const id = identity("/repo-a", "a");
  const a = await first.acquireSweep(id, budget());
  assert.equal(a.kind, "SWEEP_SLOT");
  if (a.kind !== "SWEEP_SLOT") throw new Error("unreachable");

  const second = await leaseStore(shared, { pid: 202, alive: new Set([101, 202]), sweepSlots: 5 });
  const secondStatus = await second.status();
  assert.equal(secondStatus.configuredSweepSlots, 2, "existing capacity is authoritative while a lease is live");
  assert.equal(secondStatus.capacityConflict, true);
  const firstStatus = await first.status();
  assert.equal(firstStatus.capacityConflict, false, "the original opener sees no conflict");

  await a.release();

  const third = await leaseStore(shared, { pid: 303, alive: new Set([101, 202, 303]), sweepSlots: 5 });
  const thirdStatus = await third.status();
  assert.equal(thirdStatus.configuredSweepSlots, 5, "capacity can be replaced once no lease is live");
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
      await store.open({ sweepSlots: 1 });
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
  await reclaimStore.open({ sweepSlots: 1 });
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
  await assert.rejects(() => blockedStore.open({ sweepSlots: 1 }));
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
  const store = await leaseStore(shared, { pid: 101, alive: new Set([101]), sweepSlots: 1 });
  const id = identity("/repo-a", "a");
  const a = await store.acquireSweep(id, budget());
  assert.equal(a.kind, "SWEEP_SLOT");
  if (a.kind !== "SWEEP_SLOT") throw new Error("unreachable");

  rmSync(path.join(a.path, "metadata.json"), { force: true });
  await a.release();
  assert.equal(existsSync(a.path), true, "release must not delete a directory when metadata.json is missing");
});

test("stale releaseCapacityLock does not delete capacity.lock owned by another token or missing metadata", async () => {
  const shared = tempLeaseRoot();
  const seed = await leaseStore(shared, { pid: 101, alive: new Set([101]), sweepSlots: 1 });
  const live = await seed.acquireSweep(identity("/repo-a", "a"), budget());
  assert.equal(live.kind, "SWEEP_SLOT");
  if (live.kind !== "SWEEP_SLOT") throw new Error("unreachable");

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
  await storeReplaced.open({ sweepSlots: 1 });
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
  await storeMissingMeta.open({ sweepSlots: 1 });
  assert.equal(stripped, true);
  assert.equal(existsSync(lockDir), true, "releaseCapacityLock must not remove capacity.lock when metadata.json is missing");
  rmSync(lockDir, { recursive: true, force: true });
  await live.release();
});

test("open() racing with a live claim does not delete the newly claimed sweep lease", async () => {
  const shared = tempLeaseRoot();
  const alive = new Set([101, 202, 303]);
  const first = await leaseStore(shared, { pid: 101, alive, sweepSlots: 2 });
  const id = identity("/repo-a", "a");
  const initial = await first.acquireSweep(id, budget());
  assert.equal(initial.kind, "SWEEP_SLOT");
  const claimant = await leaseStore(shared, { pid: 202, alive, sweepSlots: 2 });

  // Owner 101 crashes; its sweep slots are now stale.
  alive.delete(101);

  let raced = false;
  let claimedHandle: Awaited<ReturnType<FileCrossProcessLeaseStore["acquireSweep"]>> | undefined;
  const opener = new FileCrossProcessLeaseStore(shared, {
    pid: 303,
    isAlive: pid => {
      if (pid === 101 && !raced) {
        raced = true;
        // Interleave a live claim by pid 202 right after scanFlatRootForLive
        // inspects the dead owner 101 and before it attempts reclamation.
        void claimant.acquireSweep(id, budget()).then(result => {
          claimedHandle = result;
        });
      }
      return alive.has(pid);
    },
    now: () => Date.now(),
    orphanGraceMs: 30,
    capacityLockTimeoutMs: 1000
  });
  await opener.open({ sweepSlots: 5 });
  assert.equal(raced, true);
  assert.ok(claimedHandle && claimedHandle.kind === "SWEEP_SLOT", "concurrent claimant should acquire the dead lease");
  const slotPath = path.join(shared, "sweep-slots", "slot-0");
  assert.equal(existsSync(slotPath), true, "scanFlatRootForLive must not delete the newly claimed live lease");
  const ownerOnDisk = JSON.parse(readFileSync(path.join(slotPath, "metadata.json"), "utf8")) as LeaseOwner;
  assert.equal(ownerOnDisk.pid, 202);
  const openerStatus = await opener.status();
  assert.equal(openerStatus.configuredSweepSlots, 2, "open() must observe the newly claimed live lease and keep existing capacity");
  assert.equal(openerStatus.capacityConflict, true);
  if (claimedHandle && claimedHandle.kind === "SWEEP_SLOT") {
    await claimedHandle.release();
  }
});

test("concurrent processes reclaiming a dead sweep lease grant exclusive ownership to exactly one winner", async () => {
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
  const slotPath = path.join(shared, "sweep-slots", "slot-0");

  const budgetUrl = pathToFileURL(path.join(import.meta.dirname, "runtime/deadline-budget.js")).href;
  const leaseModuleUrl = pathToFileURL(path.join(import.meta.dirname, "cross-process-lease.js")).href;
  const workerCode = `
    import { createInterface } from "node:readline";
    import { DeadlineBudget } from ${JSON.stringify(budgetUrl)};
    import { FileCrossProcessLeaseStore, defaultLeaseClockDeps } from ${JSON.stringify(leaseModuleUrl)};
    const store = new FileCrossProcessLeaseStore(process.env.LEASE_ROOT, defaultLeaseClockDeps());
    await store.open({ sweepSlots: 1 });
    const rl = createInterface({ input: process.stdin });
    const nextLine = () => new Promise(resolve => rl.once("line", resolve));
    process.stdout.write(JSON.stringify({ phase: "READY", pid: process.pid }) + "\\n");
    await nextLine();
    const res = await store.acquireSweep({ repoRoot: "/repo-race", repoHash: "race-hash", isLinkedWorktree: false },
      DeadlineBudget.fromTimeout(50)).catch(error => {
        if (error.code !== "DEADLINE_EXCEEDED") throw error;
        return undefined;
      });
    process.stdout.write(JSON.stringify({
      phase: "RESULT",
      pid: process.pid,
      kind: res ? "ACQUIRED" : "BUSY",
      ownerToken: res?.owner.ownerToken
    }) + "\\n");
    // Every contender must keep stdin open until the parent checks the winner.
    await nextLine();
    await res?.release();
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
    // Seed the dead sweep slots AFTER all workers have opened,
    // so they race directly inside claimLeaseDir rather than open().
    mkdirSync(slotPath, { recursive: true });
    writeFileSync(path.join(slotPath, "metadata.json"), JSON.stringify(deadOwner));

    for (const worker of workers) {
      worker.send("GO");
    }
    const results = await Promise.all(workers.map(worker => worker.result));
    const winners = results.filter(entry => entry.kind === "ACQUIRED");
    const busy = results.filter(entry => entry.kind === "BUSY");
    assert.equal(winners.length, 1, `expected exactly 1 winner, got ${JSON.stringify(results)}`);
    assert.equal(busy.length, workers.length - 1, `expected all losers to see BUSY, got ${JSON.stringify(results)}`);
    const ownerOnDisk = JSON.parse(readFileSync(path.join(slotPath, "metadata.json"), "utf8")) as LeaseOwner;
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
