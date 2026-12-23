// input: A shared on-disk lease root plus injected PID-liveness/clock deps.
// output: Mutex-guarded, atomically staged directory leases coordinating JDT/sweep
//         capacity across every codex-java-lsp MCP process on this machine.
// pos: Directory-based mutex/semaphore primitive. Destructive transitions are
//      serialized via a node:sqlite BEGIN IMMEDIATE mutex inside the lease root,
//      and new lease directories are staged with metadata.json before rename.
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { writeFileAtomicSync } from "./atomic-file.js";
import { DeadlineBudget } from "./runtime/deadline-budget.js";
import type { WorktreeIdentity } from "./worktree-identity.js";
import { leaseFamilyKey } from "./worktree-identity.js";

export type LeaseOwner = {
  ownerToken: string;
  pid: number;
  repoRoot: string;
  repoHash: string;
  familyHash?: string;
  jdtlsPid?: number;
  acquiredAt: string;
  heartbeatAt: string;
};

export interface LeaseHandle {
  readonly kind: "RUNTIME" | "JDT_WORKTREE" | "JDT_SLOT" | "SWEEP_SLOT" | "BUILD_SLOT";
  readonly path: string;
  readonly owner: LeaseOwner;
  heartbeat(): Promise<void>;
  release(): Promise<void>;
}

export interface CompositeJdtLease {
  readonly worktree: LeaseHandle;
  readonly slot: LeaseHandle;
  heartbeat(): Promise<void>;
  release(): Promise<void>;
  /**
   * Records the spawned Eclipse JDT LS child on both the worktree and slot
   * leases (two sequential atomic renames, not one joint transaction).
   * Returns false if either update failed, in which case the caller must kill
   * the child and release this composite lease before ever reaching
   * lifecycle READY (Task 12a Step 5) — that rollback is what makes a
   * partial write safe, not atomicity across the two renames.
   */
  recordJdtlsPid(jdtlsPid: number): Promise<boolean>;
}

export type JdtLeaseAcquireResult =
  | { kind: "ACQUIRED"; lease: CompositeJdtLease }
  | { kind: "BUSY_SAME_WORKTREE"; owner?: LeaseOwner }
  | { kind: "ORPHAN_JDT"; owner: LeaseOwner }
  | { kind: "NO_GLOBAL_SLOT" };

export type CrossProcessLeaseStatus = {
  opened: boolean;
  configuredJdtSlots: number;
  configuredSweepSlots: number;
  requestedJdtSlots: number;
  requestedSweepSlots: number;
  capacityConflict: boolean;
  runtimeLeases: number;
  jdtWorktreeLeases: number;
  claimedJdtSlots: number;
  claimedSweepSlots: number;
  claimedBuildSlots: number;
  staleLeaseReclaims: number;
  lastError?: string;
};

export interface CrossProcessLeaseStore {
  open(requested: { jdtSlots: number; sweepSlots: number }): Promise<void>;
  acquireRuntime(identity: WorktreeIdentity): Promise<LeaseHandle>;
  tryAcquireJdt(identity: WorktreeIdentity): Promise<JdtLeaseAcquireResult>;
  acquireJdt(identity: WorktreeIdentity, budget: DeadlineBudget): Promise<JdtLeaseAcquireResult>;
  acquireSweep(identity: WorktreeIdentity, budget: DeadlineBudget): Promise<LeaseHandle>;
  acquireBuild(identity: WorktreeIdentity, budget: DeadlineBudget): Promise<LeaseHandle>;
  activeRuntimeCount(familyHash?: string): Promise<number>;
  status(): Promise<CrossProcessLeaseStatus>;
}

/** Thrown by `open()` when capacity.json is corrupt while a live lease exists. */
export class LeaseConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LeaseConfigError";
  }
}

/**
 * Always-succeeds store. This is the default so every JdtlsSession-based test
 * (and any production code that hasn't wired a real store) behaves exactly as
 * it did before cross-process leases existed; only `createRuntime` passes a
 * real `FileCrossProcessLeaseStore`.
 */
export class NoopCrossProcessLeaseStore implements CrossProcessLeaseStore {
  async open(): Promise<void> {}

  async acquireRuntime(): Promise<LeaseHandle> {
    return this.inertHandle("RUNTIME");
  }

  async tryAcquireJdt(): Promise<JdtLeaseAcquireResult> {
    return { kind: "ACQUIRED", lease: this.inertJdtLease() };
  }

  async acquireJdt(): Promise<JdtLeaseAcquireResult> {
    return { kind: "ACQUIRED", lease: this.inertJdtLease() };
  }

  async acquireSweep(): Promise<LeaseHandle> {
    return this.inertHandle("SWEEP_SLOT");
  }

  async acquireBuild(): Promise<LeaseHandle> {
    return this.inertHandle("BUILD_SLOT");
  }

  async activeRuntimeCount(): Promise<number> {
    return 0;
  }

  async status(): Promise<CrossProcessLeaseStatus> {
    return {
      opened: true,
      configuredJdtSlots: 0,
      configuredSweepSlots: 0,
      requestedJdtSlots: 0,
      requestedSweepSlots: 0,
      capacityConflict: false,
      runtimeLeases: 0,
      jdtWorktreeLeases: 0,
      claimedJdtSlots: 0,
      claimedSweepSlots: 0,
      claimedBuildSlots: 0,
      staleLeaseReclaims: 0
    };
  }

  private inertHandle(kind: LeaseHandle["kind"]): LeaseHandle {
    const owner: LeaseOwner = {
      ownerToken: "noop",
      pid: process.pid,
      repoRoot: "",
      repoHash: "",
      acquiredAt: "",
      heartbeatAt: ""
    };
    return { kind, path: "", owner, heartbeat: async () => {}, release: async () => {} };
  }

  private inertJdtLease(): CompositeJdtLease {
    const worktree = this.inertHandle("JDT_WORKTREE");
    const slot = this.inertHandle("JDT_SLOT");
    return {
      worktree,
      slot,
      heartbeat: async () => {},
      release: async () => {},
      recordJdtlsPid: async () => true
    };
  }
}

export type LeaseClockDeps = {
  pid: number;
  isAlive(pid: number): boolean;
  now(): number;
  /** How long a metadata-less (mkdir succeeded, write never landed) directory survives before reclaim. */
  orphanGraceMs: number;
  /** Bound on waiting for another process's capacity.lock during open(). */
  capacityLockTimeoutMs: number;
};

/**
 * Alive check with a fail-safe default: ESRCH means the PID is truly gone;
 * every other errno (EPERM in particular, when the PID exists but is owned by
 * another user) is treated as alive. Getting EPERM wrong here is how a lease
 * would be stolen out from under a still-running process.
 */
export function defaultIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

/** Read-only runtime-lease view for the startup cache janitor. */
export type RuntimeLeaseLiveness = {
  /** At least one still-alive runtime has this exact (familyHash, repoHash) open. */
  anyLive: boolean;
  /** The cache metadata's last-touch ownerToken still belongs to a live runtime. */
  matchingOwnerToken: boolean;
};

/**
 * Read-only, synchronous liveness check for the startup cache janitor. No
 * `open()`, no mutation, no reclaim: the janitor only observes whether a
 * runtime is live and, when supplied, whether its last-touch ownerToken is
 * still current.
 */
export function observeRuntimeLeaseLiveness(
  leaseBase: string,
  familyHash: string,
  repoHash: string,
  ownerToken: string | undefined,
  isAlive: (pid: number) => boolean = defaultIsAlive
): RuntimeLeaseLiveness {
  const repoDir = path.join(leaseBase, "runtime", familyHash, repoHash);
  if (!existsSync(repoDir)) return { anyLive: false, matchingOwnerToken: false };
  let entries: string[];
  try {
    entries = readdirSync(repoDir, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && !entry.name.startsWith("."))
      .map(entry => entry.name);
  } catch {
    return { anyLive: false, matchingOwnerToken: false };
  }
  let anyLive = false;
  let matchingOwnerToken = false;
  for (const entry of entries) {
    try {
      const owner = JSON.parse(readFileSync(path.join(repoDir, entry, "metadata.json"), "utf8")) as { pid?: unknown; ownerToken?: unknown };
      if (typeof owner.pid === "number" && isAlive(owner.pid)) {
        anyLive = true;
        matchingOwnerToken ||= typeof ownerToken === "string" && owner.ownerToken === ownerToken;
      }
    } catch {
      // A metadata-less or unreadable lease directory is not proof of life.
    }
  }
  return { anyLive, matchingOwnerToken };
}

/** Compatibility helper for callers that only need the authoritative any-owner signal. */
export function hasLiveRuntimeLease(
  leaseBase: string,
  familyHash: string,
  repoHash: string,
  isAlive: (pid: number) => boolean = defaultIsAlive
): boolean {
  return observeRuntimeLeaseLiveness(leaseBase, familyHash, repoHash, undefined, isAlive).anyLive;
}

export function defaultLeaseClockDeps(overrides: Partial<LeaseClockDeps> = {}): LeaseClockDeps {
  return {
    pid: process.pid,
    isAlive: defaultIsAlive,
    now: () => Date.now(),
    orphanGraceMs: 10000,
    capacityLockTimeoutMs: 2000,
    ...overrides
  };
}

type CapacityFile = {
  schemaVersion: number;
  jdtSlots: number;
  sweepSlots: number;
  updatedAt: string;
};

const CAPACITY_SCHEMA_VERSION = 1;
const LEASE_MUTEX_FILE = ".lease-mutex.sqlite";
const LEASE_MUTEX_BUSY_TIMEOUT_MS = 5000;

type LeaseInspection =
  | { state: "ABSENT" }
  | { state: "LIVE"; owner: LeaseOwner }
  | { state: "DEAD_OWNER"; owner: LeaseOwner }
  | { state: "METADATA_LESS"; createdAtMs: number };

type ReclaimOutcome =
  | { state: "ABSENT" }
  | { state: "RECLAIMED" }
  | { state: "LIVE"; owner: LeaseOwner }
  | { state: "ORPHAN_CHILD_ALIVE"; owner: LeaseOwner }
  | { state: "METADATA_LESS_GRACE" };

type ClaimAttempt =
  | { ok: true; handle: LeaseHandle }
  | { ok: false; reason: "BUSY"; owner?: LeaseOwner }
  | { ok: false; reason: "ORPHAN_CHILD_ALIVE"; owner: LeaseOwner };

export class FileCrossProcessLeaseStore implements CrossProcessLeaseStore {
  private opened = false;
  private inLeaseMutex = false;
  private jdtSlots = 0;
  private sweepSlots = 0;
  private requestedJdtSlots = 0;
  private requestedSweepSlots = 0;
  private capacityConflict = false;
  private staleLeaseReclaims = 0;
  private lastError?: string;

  constructor(private readonly root: string, private readonly deps: LeaseClockDeps) {}

  async open(requested: { jdtSlots: number; sweepSlots: number }): Promise<void> {
    mkdirSync(this.root, { recursive: true });
    this.requestedJdtSlots = requested.jdtSlots;
    this.requestedSweepSlots = requested.sweepSlots;
    const lockDir = path.join(this.root, "capacity.lock");
    const capacityLockToken = await this.acquireCapacityLock(lockDir);
    try {
      const read = this.readCapacityFile();
      const anyLive = this.anyLiveLeaseExists();
      if (read.state === "CORRUPT") {
        if (anyLive) {
          this.lastError = "capacity.json is corrupt while live leases exist";
          throw new LeaseConfigError(this.lastError);
        }
        // No live lease anywhere: safe to quarantine and rebuild.
        rmSync(path.join(this.root, "capacity.json"), { force: true });
        this.publishCapacity(requested);
        this.capacityConflict = false;
      } else if (read.state === "VALID" && anyLive) {
        this.jdtSlots = read.value.jdtSlots;
        this.sweepSlots = read.value.sweepSlots;
        this.capacityConflict = read.value.jdtSlots !== requested.jdtSlots || read.value.sweepSlots !== requested.sweepSlots;
      } else {
        // Either no capacity.json yet, or one exists but nothing live depends
        // on it: free to (re)publish the requested capacity atomically.
        this.publishCapacity(requested);
        this.capacityConflict = false;
      }
      this.opened = true;
      this.lastError = undefined;
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : String(error);
      throw error;
    } finally {
      this.releaseCapacityLock(lockDir, capacityLockToken);
    }
  }

  async acquireRuntime(identity: WorktreeIdentity): Promise<LeaseHandle> {
    this.assertOpen();
    const familyKey = leaseFamilyKey(identity);
    const dir = path.join(this.root, "runtime", familyKey, identity.repoHash, `${this.deps.pid}-${randomUUID()}`);
    const owner = this.makeOwner(identity);
    // The directory name is unique per process instance; a collision here is
    // unexpected and allowed to throw.
    if (!this.publishLeaseDir(dir, owner)) {
      throw new Error(`Runtime lease directory already exists: ${dir}`);
    }
    return this.makeHandle(dir, "RUNTIME", owner);
  }

  async tryAcquireJdt(identity: WorktreeIdentity): Promise<JdtLeaseAcquireResult> {
    this.assertOpen();
    const worktreeDir = path.join(this.root, "jdt-worktree", identity.repoHash);
    const worktreeAttempt = this.claimLeaseDir(worktreeDir, "JDT_WORKTREE", identity, true);
    if (!worktreeAttempt.ok) {
      return worktreeAttempt.reason === "ORPHAN_CHILD_ALIVE"
        ? { kind: "ORPHAN_JDT", owner: worktreeAttempt.owner }
        : { kind: "BUSY_SAME_WORKTREE", owner: worktreeAttempt.owner };
    }
    let slotHandle: LeaseHandle | undefined;
    try {
      slotHandle = this.claimFixedSlot("jdt-slots", this.jdtSlots, "JDT_SLOT", identity);
    } catch (error) {
      await worktreeAttempt.handle.release();
      throw error;
    }
    if (!slotHandle) {
      await worktreeAttempt.handle.release();
      return { kind: "NO_GLOBAL_SLOT" };
    }
    return { kind: "ACQUIRED", lease: this.composeJdtLease(worktreeAttempt.handle, slotHandle) };
  }

  async acquireJdt(identity: WorktreeIdentity, budget: DeadlineBudget): Promise<JdtLeaseAcquireResult> {
    for (;;) {
      const attempt = await this.tryAcquireJdt(identity);
      if (attempt.kind !== "NO_GLOBAL_SLOT") return attempt;
      if (budget.expired()) return attempt;
      await delay(Math.min(50, budget.remainingMs(50)));
    }
  }

  async acquireSweep(identity: WorktreeIdentity, budget: DeadlineBudget): Promise<LeaseHandle> {
    this.assertOpen();
    for (;;) {
      const handle = this.claimFixedSlot("sweep-slots", this.sweepSlots, "SWEEP_SLOT", identity);
      if (handle) return handle;
      budget.throwIfExpired("cross-process-lease.acquireSweep");
      await delay(Math.min(50, budget.remainingMs(50)));
    }
  }

  /**
   * Machine-wide cold-build semaphore (M4 S3): exactly one BUILD_SLOT, independent
   * of capacity.json so a live JDT/sweep config cannot oversubscribe child builds.
   */
  async acquireBuild(identity: WorktreeIdentity, budget: DeadlineBudget): Promise<LeaseHandle> {
    this.assertOpen();
    for (;;) {
      const handle = this.claimFixedSlot("build-slots", 1, "BUILD_SLOT", identity);
      if (handle) return handle;
      budget.throwIfExpired("cross-process-lease.acquireBuild");
      await delay(Math.min(50, budget.remainingMs(50)));
    }
  }

  async activeRuntimeCount(familyHash?: string): Promise<number> {
    const runtimeRoot = path.join(this.root, "runtime");
    if (!existsSync(runtimeRoot)) return 0;
    const families = familyHash ? [familyHash] : this.listDirs(runtimeRoot);
    let count = 0;
    for (const family of families) {
      const familyDir = path.join(runtimeRoot, family);
      for (const repoHash of this.listDirs(familyDir)) {
        const repoDir = path.join(familyDir, repoHash);
        for (const entry of this.listDirs(repoDir)) {
          if (this.inspectLeaseDir(path.join(repoDir, entry)).state === "LIVE") count += 1;
        }
      }
    }
    return count;
  }

  async status(): Promise<CrossProcessLeaseStatus> {
    return {
      opened: this.opened,
      configuredJdtSlots: this.jdtSlots,
      configuredSweepSlots: this.sweepSlots,
      requestedJdtSlots: this.requestedJdtSlots,
      requestedSweepSlots: this.requestedSweepSlots,
      capacityConflict: this.capacityConflict,
      runtimeLeases: await this.activeRuntimeCount(),
      jdtWorktreeLeases: this.countLiveIn(path.join(this.root, "jdt-worktree")),
      claimedJdtSlots: this.countLiveIn(path.join(this.root, "jdt-slots")),
      claimedSweepSlots: this.countLiveIn(path.join(this.root, "sweep-slots")),
      claimedBuildSlots: this.countLiveIn(path.join(this.root, "build-slots")),
      staleLeaseReclaims: this.staleLeaseReclaims,
      lastError: this.lastError
    };
  }

  private assertOpen(): void {
    if (!this.opened) {
      throw new LeaseConfigError("CrossProcessLeaseStore used before open() completed");
    }
  }

  private composeJdtLease(worktree: LeaseHandle, slot: LeaseHandle): CompositeJdtLease {
    return {
      worktree,
      slot,
      heartbeat: async () => {
        await worktree.heartbeat();
        await slot.heartbeat();
      },
      release: async () => {
        // Release order does not matter for correctness (each handle guards
        // its own directory by ownerToken), but slot-then-worktree frees the
        // machine-wide resource first.
        await slot.release();
        await worktree.release();
      },
      recordJdtlsPid: async (jdtlsPid: number) => {
        const worktreeOk = this.updateOwnerField(worktree, owner => ({ ...owner, jdtlsPid }));
        const slotOk = this.updateOwnerField(slot, owner => ({ ...owner, jdtlsPid }));
        return worktreeOk && slotOk;
      }
    };
  }

  /** Reread-then-write-if-still-ours; returns false if the lease was lost underneath us. */
  private updateOwnerField(handle: LeaseHandle, update: (owner: LeaseOwner) => LeaseOwner): boolean {
    const current = this.readOwner(handle.path);
    if (!current || current.ownerToken !== handle.owner.ownerToken) return false;
    const next = update(current);
    (handle.owner as LeaseOwner).jdtlsPid = next.jdtlsPid;
    this.writeMetadataAtomic(handle.path, next);
    return true;
  }

  private claimFixedSlot(
    prefix: "jdt-slots" | "sweep-slots" | "build-slots",
    count: number,
    kind: "JDT_SLOT" | "SWEEP_SLOT" | "BUILD_SLOT",
    identity: WorktreeIdentity
  ): LeaseHandle | undefined {
    for (let index = 0; index < count; index += 1) {
      const dir = path.join(this.root, prefix, `slot-${index}`);
      const attempt = this.claimLeaseDir(dir, kind, identity, false);
      if (attempt.ok) return attempt.handle;
    }
    return undefined;
  }

  /**
   * Serializes destructive lease transitions across processes using a short,
   * synchronous SQLite BEGIN IMMEDIATE transaction inside the lease root.
   */
  private withLeaseMutex<T>(fn: () => T): T {
    if (this.inLeaseMutex) return fn();
    mkdirSync(this.root, { recursive: true });
    const db = new DatabaseSync(path.join(this.root, LEASE_MUTEX_FILE));
    try {
      db.exec(`PRAGMA busy_timeout=${LEASE_MUTEX_BUSY_TIMEOUT_MS}`);
      db.exec("BEGIN IMMEDIATE");
      this.inLeaseMutex = true;
      try {
        const result = fn();
        db.exec("COMMIT");
        return result;
      } catch (error) {
        try {
          db.exec("ROLLBACK");
        } catch {
          // The connection may already have aborted the transaction.
        }
        throw error;
      } finally {
        this.inLeaseMutex = false;
      }
    } finally {
      db.close();
    }
  }

  /**
   * The single mutex-guarded, atomically staged claim primitive shared by
   * every exclusive lease kind. `checkOrphanChild` gates the JDT-worktree-only
   * fail-closed rule: a dead owner whose recorded `jdtlsPid` is still alive
   * must never be reclaimed automatically, or two Eclipse processes could
   * attach to one workspace.
   */
  private claimLeaseDir(
    dir: string,
    kind: LeaseHandle["kind"],
    identity: WorktreeIdentity,
    checkOrphanChild: boolean
  ): ClaimAttempt {
    mkdirSync(path.dirname(dir), { recursive: true });
    return this.withLeaseMutex(() => {
      const outcome = this.inspectAndReclaimInMutex(dir, checkOrphanChild);
      if (outcome.state === "LIVE") {
        return { ok: false, reason: "BUSY", owner: outcome.owner };
      }
      if (outcome.state === "ORPHAN_CHILD_ALIVE") {
        return { ok: false, reason: "ORPHAN_CHILD_ALIVE", owner: outcome.owner };
      }
      if (outcome.state === "METADATA_LESS_GRACE") {
        return { ok: false, reason: "BUSY" };
      }
      if (outcome.state === "RECLAIMED") {
        this.staleLeaseReclaims += 1;
      }
      const owner = this.makeOwner(identity);
      if (!this.publishLeaseDir(dir, owner)) {
        const reinspect = this.inspectLeaseDir(dir);
        return reinspect.state === "LIVE"
          ? { ok: false, reason: "BUSY", owner: reinspect.owner }
          : { ok: false, reason: "BUSY" };
      }
      return { ok: true, handle: this.makeHandle(dir, kind, owner) };
    });
  }

  /**
   * Must be called inside `withLeaseMutex`. Inspects `dir` and, if stale,
   * re-reads metadata.json (or re-confirms expired METADATA_LESS state) and
   * jdtlsPid liveness before quarantine-rename + rmSync.
   */
  private inspectAndReclaimInMutex(dir: string, checkOrphanChild: boolean): ReclaimOutcome {
    const inspection = this.inspectLeaseDir(dir);
    if (inspection.state === "ABSENT") return { state: "ABSENT" };
    if (inspection.state === "LIVE") return { state: "LIVE", owner: inspection.owner };
    if (inspection.state === "DEAD_OWNER") {
      return this.confirmAndReclaimDeadOwner(dir, inspection.owner, checkOrphanChild);
    }
    if (this.deps.now() - inspection.createdAtMs < this.deps.orphanGraceMs) {
      return { state: "METADATA_LESS_GRACE" };
    }
    const reinspect = this.inspectLeaseDir(dir);
    if (reinspect.state === "ABSENT") return { state: "ABSENT" };
    if (reinspect.state === "LIVE") return { state: "LIVE", owner: reinspect.owner };
    if (reinspect.state === "DEAD_OWNER") {
      return this.confirmAndReclaimDeadOwner(dir, reinspect.owner, checkOrphanChild);
    }
    if (this.deps.now() - reinspect.createdAtMs < this.deps.orphanGraceMs) {
      return { state: "METADATA_LESS_GRACE" };
    }
    return this.quarantineAndRemove(dir, "stale") ? { state: "RECLAIMED" } : { state: "ABSENT" };
  }

  private confirmAndReclaimDeadOwner(
    dir: string,
    observed: LeaseOwner,
    checkOrphanChild: boolean
  ): ReclaimOutcome {
    if (checkOrphanChild && observed.jdtlsPid !== undefined && this.deps.isAlive(observed.jdtlsPid)) {
      return { state: "ORPHAN_CHILD_ALIVE", owner: observed };
    }
    const confirmed = this.readOwner(dir);
    if (!confirmed) {
      return existsSync(dir) ? { state: "METADATA_LESS_GRACE" } : { state: "ABSENT" };
    }
    if (this.deps.isAlive(confirmed.pid)) {
      return { state: "LIVE", owner: confirmed };
    }
    if (confirmed.ownerToken !== observed.ownerToken) {
      return { state: "METADATA_LESS_GRACE" };
    }
    if (checkOrphanChild && confirmed.jdtlsPid !== undefined && this.deps.isAlive(confirmed.jdtlsPid)) {
      return { state: "ORPHAN_CHILD_ALIVE", owner: confirmed };
    }
    return this.quarantineAndRemove(dir, "stale") ? { state: "RECLAIMED" } : { state: "ABSENT" };
  }

  /** Publishes a new lease directory atomically by staging metadata.json in a sibling temp dir before rename. */
  private publishLeaseDir(dir: string, owner: LeaseOwner): boolean {
    const parentDir = path.dirname(dir);
    mkdirSync(parentDir, { recursive: true });
    const candidate = mkdtempSync(path.join(parentDir, `.${path.basename(dir)}.candidate-`));
    try {
      writeFileSync(path.join(candidate, "metadata.json"), JSON.stringify(owner), {
        encoding: "utf8",
        flag: "wx"
      });
      try {
        renameSync(candidate, dir);
        return true;
      } catch (error) {
        if (isExistingDestination(error)) return false;
        throw error;
      }
    } finally {
      if (existsSync(candidate)) {
        rmSync(candidate, { recursive: true, force: true });
      }
    }
  }

  /** Atomically moves a lease directory out of the live path before deleting it. */
  private quarantineAndRemove(dir: string, reason: "stale" | "released"): boolean {
    const quarantineDir = path.join(path.dirname(dir), `.${path.basename(dir)}.${reason}-${randomUUID()}`);
    try {
      renameSync(dir, quarantineDir);
    } catch (error) {
      if (isMissingPath(error)) return false;
      throw error;
    }
    rmSync(quarantineDir, { recursive: true, force: true });
    return true;
  }

  /** Removes a lease directory only when holding the mutex and metadata.json confirms expectedOwnerToken. */
  private releaseOwnedDir(dir: string, expectedOwnerToken: string): void {
    this.withLeaseMutex(() => {
      const current = this.readOwner(dir);
      if (!current || current.ownerToken !== expectedOwnerToken) return;
      this.quarantineAndRemove(dir, "released");
    });
  }

  private inspectLeaseDir(dir: string): LeaseInspection {
    try {
      if (!existsSync(dir)) return { state: "ABSENT" };
      const owner = this.readOwner(dir);
      if (owner) {
        return this.deps.isAlive(owner.pid) ? { state: "LIVE", owner } : { state: "DEAD_OWNER", owner };
      }
      return { state: "METADATA_LESS", createdAtMs: statSync(dir).ctimeMs };
    } catch (error) {
      // existsSync/readOwner/statSync is not atomic. A concurrent reclaim or
      // capacity.lock release can delete the directory between checks; treat
      // that the same as never having seen it.
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { state: "ABSENT" };
      throw error;
    }
  }

  private readOwner(dir: string): LeaseOwner | undefined {
    try {
      const parsed = JSON.parse(readFileSync(path.join(dir, "metadata.json"), "utf8"));
      if (typeof parsed?.ownerToken !== "string" || typeof parsed?.pid !== "number") return undefined;
      return parsed as LeaseOwner;
    } catch {
      return undefined;
    }
  }

  private writeMetadataAtomic(dir: string, owner: LeaseOwner): void {
    writeFileAtomicSync(path.join(dir, "metadata.json"), JSON.stringify(owner));
  }

  private makeOwner(identity?: WorktreeIdentity): LeaseOwner {
    const now = new Date(this.deps.now()).toISOString();
    return {
      ownerToken: randomUUID(),
      pid: this.deps.pid,
      repoRoot: identity?.repoRoot ?? "",
      repoHash: identity?.repoHash ?? "",
      familyHash: identity?.familyHash,
      acquiredAt: now,
      heartbeatAt: now
    };
  }

  private makeHandle(dir: string, kind: LeaseHandle["kind"], owner: LeaseOwner): LeaseHandle {
    let released = false;
    const handle: LeaseHandle = {
      kind,
      path: dir,
      owner,
      heartbeat: async () => {
        if (released) return;
        const current = this.readOwner(dir);
        if (!current || current.ownerToken !== owner.ownerToken) return;
        this.writeMetadataAtomic(dir, { ...current, heartbeatAt: new Date(this.deps.now()).toISOString() });
      },
      release: async () => {
        if (released) return;
        released = true;
        // Reread-and-confirm inside the mutex: never delete a directory when
        // metadata is missing or owned by another ownerToken.
        this.releaseOwnedDir(dir, owner.ownerToken);
      }
    };
    return handle;
  }

  private async acquireCapacityLock(lockDir: string): Promise<string> {
    const deadline = this.deps.now() + this.deps.capacityLockTimeoutMs;
    for (;;) {
      const ownerToken = this.tryAcquireCapacityLockOnce(lockDir);
      if (ownerToken !== undefined) return ownerToken;
      if (this.deps.now() >= deadline) {
        throw new Error("timed out waiting for capacity.lock");
      }
      await delay(10);
    }
  }

  private tryAcquireCapacityLockOnce(lockDir: string): string | undefined {
    return this.withLeaseMutex(() => {
      const outcome = this.inspectAndReclaimInMutex(lockDir, false);
      if (outcome.state === "LIVE" || outcome.state === "METADATA_LESS_GRACE") {
        return undefined;
      }
      const owner = this.makeOwner();
      return this.publishLeaseDir(lockDir, owner) ? owner.ownerToken : undefined;
    });
  }

  private releaseCapacityLock(lockDir: string, ownerToken: string): void {
    this.releaseOwnedDir(lockDir, ownerToken);
  }

  private readCapacityFile(): { state: "ABSENT" } | { state: "VALID"; value: CapacityFile } | { state: "CORRUPT" } {
    const file = path.join(this.root, "capacity.json");
    if (!existsSync(file)) return { state: "ABSENT" };
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8"));
      if (typeof parsed?.jdtSlots !== "number" || typeof parsed?.sweepSlots !== "number") {
        return { state: "CORRUPT" };
      }
      return { state: "VALID", value: parsed as CapacityFile };
    } catch {
      return { state: "CORRUPT" };
    }
  }

  private publishCapacity(requested: { jdtSlots: number; sweepSlots: number }): void {
    const file: CapacityFile = {
      schemaVersion: CAPACITY_SCHEMA_VERSION,
      jdtSlots: requested.jdtSlots,
      sweepSlots: requested.sweepSlots,
      updatedAt: new Date(this.deps.now()).toISOString()
    };
    writeFileAtomicSync(path.join(this.root, "capacity.json"), JSON.stringify(file));
    this.jdtSlots = requested.jdtSlots;
    this.sweepSlots = requested.sweepSlots;
  }

  /** Scans a flat (one-level) lease root, reclaiming dead/stale entries. */
  private anyLiveLeaseExists(): boolean {
    // jdt-worktree is the only root that can hold an ORPHAN_JDT entry (a dead
    // owner whose recorded jdtlsPid is still alive); that fail-closed rule
    // must apply here too, or capacity negotiation would reclaim the very
    // lease tryAcquireJdt refuses to touch.
    if (this.scanFlatRootForLive(path.join(this.root, "jdt-worktree"), true)) return true;
    if (this.scanFlatRootForLive(path.join(this.root, "jdt-slots"), false)) return true;
    if (this.scanFlatRootForLive(path.join(this.root, "sweep-slots"), false)) return true;
    if (this.scanFlatRootForLive(path.join(this.root, "build-slots"), false)) return true;
    return this.hasAnyRuntimeLease();
  }

  private scanFlatRootForLive(root: string, checkOrphanChild: boolean): boolean {
    if (!existsSync(root)) return false;
    let anyLive = false;
    for (const name of this.listDirs(root)) {
      const dir = path.join(root, name);
      const inspection = this.inspectLeaseDir(dir);
      if (inspection.state === "LIVE") {
        anyLive = true;
        continue;
      }
      if (inspection.state === "ABSENT") continue;
      if (inspection.state === "METADATA_LESS" && this.deps.now() - inspection.createdAtMs < this.deps.orphanGraceMs) {
        continue;
      }
      if (inspection.state === "DEAD_OWNER"
        && checkOrphanChild
        && inspection.owner.jdtlsPid !== undefined
        && this.deps.isAlive(inspection.owner.jdtlsPid)) {
        anyLive = true;
        continue;
      }
      const outcome = this.withLeaseMutex(() => this.inspectAndReclaimInMutex(dir, checkOrphanChild));
      if (outcome.state === "LIVE" || outcome.state === "ORPHAN_CHILD_ALIVE") {
        anyLive = true;
      } else if (outcome.state === "RECLAIMED") {
        this.staleLeaseReclaims += 1;
      }
    }
    return anyLive;
  }

  private hasAnyRuntimeLease(): boolean {
    const runtimeRoot = path.join(this.root, "runtime");
    if (!existsSync(runtimeRoot)) return false;
    for (const family of this.listDirs(runtimeRoot)) {
      const familyDir = path.join(runtimeRoot, family);
      for (const repoHash of this.listDirs(familyDir)) {
        const repoDir = path.join(familyDir, repoHash);
        for (const entry of this.listDirs(repoDir)) {
          if (this.inspectLeaseDir(path.join(repoDir, entry)).state === "LIVE") return true;
        }
      }
    }
    return false;
  }

  private countLiveIn(root: string): number {
    if (!existsSync(root)) return 0;
    return this.listDirs(root).filter(name => this.inspectLeaseDir(path.join(root, name)).state === "LIVE").length;
  }

  private listDirs(dir: string): string[] {
    try {
      return readdirSync(dir, { withFileTypes: true })
        .filter(entry => entry.isDirectory() && !entry.name.startsWith("."))
        .map(entry => entry.name);
    } catch {
      return [];
    }
  }
}

function isExistingDestination(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "EEXIST" || code === "ENOTEMPTY";
}

function isMissingPath(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, Math.max(0, ms)));
}
