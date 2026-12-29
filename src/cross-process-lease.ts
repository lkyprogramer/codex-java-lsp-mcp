// input: A shared on-disk lease root plus injected PID-liveness/clock deps.
// output: Mutex-guarded, atomically staged directory leases coordinating runtime/sweep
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
  acquiredAt: string;
  heartbeatAt: string;
};

export interface LeaseHandle {
  readonly kind: "RUNTIME" | "SWEEP_SLOT" | "BUILD_SLOT";
  readonly path: string;
  readonly owner: LeaseOwner;
  heartbeat(): Promise<void>;
  release(): Promise<void>;
}

export type CrossProcessLeaseStatus = {
  opened: boolean;
  configuredSweepSlots: number;
  requestedSweepSlots: number;
  capacityConflict: boolean;
  runtimeLeases: number;
  claimedSweepSlots: number;
  claimedBuildSlots: number;
  staleLeaseReclaims: number;
  lastError?: string;
};

export interface CrossProcessLeaseStore {
  open(requested: { sweepSlots: number }): Promise<void>;
  acquireRuntime(identity: WorktreeIdentity): Promise<LeaseHandle>;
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

export class NoopCrossProcessLeaseStore implements CrossProcessLeaseStore {
  async open(): Promise<void> {}

  async acquireRuntime(): Promise<LeaseHandle> {
    return this.inertHandle("RUNTIME");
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
      configuredSweepSlots: 0,
      requestedSweepSlots: 0,
      capacityConflict: false,
      runtimeLeases: 0,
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
  | { state: "METADATA_LESS_GRACE" };

type ClaimAttempt =
  | { ok: true; handle: LeaseHandle }
  | { ok: false; reason: "BUSY"; owner?: LeaseOwner };

export class FileCrossProcessLeaseStore implements CrossProcessLeaseStore {
  private opened = false;
  private inLeaseMutex = false;
  private sweepSlots = 0;
  private requestedSweepSlots = 0;
  private capacityConflict = false;
  private staleLeaseReclaims = 0;
  private lastError?: string;

  constructor(private readonly root: string, private readonly deps: LeaseClockDeps) {}

  async open(requested: { sweepSlots: number }): Promise<void> {
    mkdirSync(this.root, { recursive: true });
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
        this.sweepSlots = read.value.sweepSlots;
        this.capacityConflict = read.value.sweepSlots !== requested.sweepSlots;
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
   * of capacity.json so a live runtime/sweep config cannot oversubscribe child builds.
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
      configuredSweepSlots: this.sweepSlots,
      requestedSweepSlots: this.requestedSweepSlots,
      capacityConflict: this.capacityConflict,
      runtimeLeases: await this.activeRuntimeCount(),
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

  private claimFixedSlot(
    prefix: "sweep-slots" | "build-slots",
    count: number,
    kind: "SWEEP_SLOT" | "BUILD_SLOT",
    identity: WorktreeIdentity
  ): LeaseHandle | undefined {
    for (let index = 0; index < count; index += 1) {
      const dir = path.join(this.root, prefix, `slot-${index}`);
      const attempt = this.claimLeaseDir(dir, kind, identity);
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
   * The single mutex-guarded, atomically staged claim primitive for all exclusive slots.
   */
  private claimLeaseDir(
    dir: string,
    kind: LeaseHandle["kind"],
    identity: WorktreeIdentity,
  ): ClaimAttempt {
    mkdirSync(path.dirname(dir), { recursive: true });
    return this.withLeaseMutex(() => {
      const outcome = this.inspectAndReclaimInMutex(dir);
      if (outcome.state === "LIVE") {
        return { ok: false, reason: "BUSY", owner: outcome.owner };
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
   * owner identity before quarantine-rename + rmSync.
   */
  private inspectAndReclaimInMutex(dir: string): ReclaimOutcome {
    const inspection = this.inspectLeaseDir(dir);
    if (inspection.state === "ABSENT") return { state: "ABSENT" };
    if (inspection.state === "LIVE") return { state: "LIVE", owner: inspection.owner };
    if (inspection.state === "DEAD_OWNER") {
      return this.confirmAndReclaimDeadOwner(dir, inspection.owner);
    }
    if (this.deps.now() - inspection.createdAtMs < this.deps.orphanGraceMs) {
      return { state: "METADATA_LESS_GRACE" };
    }
    const reinspect = this.inspectLeaseDir(dir);
    if (reinspect.state === "ABSENT") return { state: "ABSENT" };
    if (reinspect.state === "LIVE") return { state: "LIVE", owner: reinspect.owner };
    if (reinspect.state === "DEAD_OWNER") {
      return this.confirmAndReclaimDeadOwner(dir, reinspect.owner);
    }
    if (this.deps.now() - reinspect.createdAtMs < this.deps.orphanGraceMs) {
      return { state: "METADATA_LESS_GRACE" };
    }
    return this.quarantineAndRemove(dir, "stale") ? { state: "RECLAIMED" } : { state: "ABSENT" };
  }

  private confirmAndReclaimDeadOwner(
    dir: string,
    observed: LeaseOwner,
  ): ReclaimOutcome {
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
        // Reread-and-confirm inside the mutex: never delete a directory when
        // metadata is missing or owned by another ownerToken.
        this.releaseOwnedDir(dir, owner.ownerToken);
        released = true;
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
      const outcome = this.inspectAndReclaimInMutex(lockDir);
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
      if (typeof parsed?.sweepSlots !== "number") {
        return { state: "CORRUPT" };
      }
      return { state: "VALID", value: parsed as CapacityFile };
    } catch {
      return { state: "CORRUPT" };
    }
  }

  private publishCapacity(requested: { sweepSlots: number }): void {
    const file: CapacityFile = {
      schemaVersion: CAPACITY_SCHEMA_VERSION,
      sweepSlots: requested.sweepSlots,
      updatedAt: new Date(this.deps.now()).toISOString()
    };
    writeFileAtomicSync(path.join(this.root, "capacity.json"), JSON.stringify(file));
    this.sweepSlots = requested.sweepSlots;
  }

  /** Scans a flat (one-level) lease root, reclaiming dead/stale entries. */
  private anyLiveLeaseExists(): boolean {
    if (this.scanFlatRootForLive(path.join(this.root, "sweep-slots"))) return true;
    if (this.scanFlatRootForLive(path.join(this.root, "build-slots"))) return true;
    return this.hasAnyRuntimeLease();
  }

  private scanFlatRootForLive(root: string): boolean {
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
      const outcome = this.withLeaseMutex(() => this.inspectAndReclaimInMutex(dir));
      if (outcome.state === "LIVE") {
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
