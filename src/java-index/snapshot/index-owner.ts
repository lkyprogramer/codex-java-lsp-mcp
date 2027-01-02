// input: canonical workspace roots, their native change signals, and read requests.
// output: one owner per daemon: a SnapshotStore, the BuildScheduler, the persistent
//         QueryPool, and one tracker-driven WorkspaceIndex per workspace.
// pos: MAC-08 production index lifecycle (contract §2.4-§2.7). A round is dispatch →
//      verify → noop-confirm or build → publish → complete; requests never build,
//      they prepare within the request budget and then hold one snapshot. MAC-09: the
//      owner's GC runs one sweep at open (recovery of a dead incarnation) and then every cycle.
import type { PrepareOutcome } from "../../telemetry/request-diagnostics.js";
import type { ChildProcess } from "node:child_process";
import { stat } from "node:fs/promises";
import path from "node:path";
import { builderJobFor, DeltaBuilder, type BuildStart } from "../../index-builder/build-process.js";
import { BuildScheduler, DELTA_INPUT_LIMIT, eligibleJavaBatch, type BuildAttempt, type BuildHint, type BuildSelection } from "../../index-builder/build-scheduler.js";
import { DeadlineBudget } from "../../runtime/deadline-budget.js";
import { JavaIntelligenceError, rethrowIfTerminal } from "../../runtime/intelligence-error.js";
import { beginPrepareObservation } from "../../telemetry/impact-telemetry.js";
import { WorktreeIdle } from "./worktree-idle.js";
import { isLinkedWorktreeRoot } from "../../worktree-identity.js";
import { computeExtractorVersion } from "../build-fingerprint.js";
import type { ContentEntry } from "../sql/snapshot-manifest.js";
import { MemberManifest } from "./member-manifest.js";
import type { WorkspaceBinding } from "./binding.js";
import { builderFullReason, type FullBuildReason } from "./publication-history.js";
import type { QueryOpName, QueryOps, QueryRequest, SnapshotIndexStatus } from "./query-ops.js";
import { QueryPool, type QueryCompletion } from "./query-pool.js";
import { queryOpTask, spawnQueryWorker } from "./query-process.js";
import { PreparationWait, RoundPreparation, waitForRequestFence } from "./request-fence.js";
import type { FaultHook } from "./seal.js";
import { InitialCapture, WorkspaceRounds } from "./workspace-rounds.js";
import { SnapshotContents, type SnapshotContent } from "./seed-content.js";
export { MAX_SEED_CANDIDATES } from "./seed-content.js";
import { SeedProbe } from "./seed-digest.js";
import { SnapshotStore, type BuildJob, type LeasePurpose, type SnapshotLease, type SweepReport } from "./snapshot-store.js";
import { logStartupQuarantine, reclaimQuarantinedWorkspaces, summarizeQuarantine, summarizeStartupRecovery, volumeFreeBytes, type StartupRecoverySummary } from "./quarantine.js";
import type { RoundDetail, OwnerEvent } from "./owner-telemetry.js";
export type { RoundDetail, OwnerEvent } from "./owner-telemetry.js";
import { SnapshotVerifier } from "./snapshot-verifier.js";
import { matchesCapture, nativeTrackerSource, rebase, TrackerRootInvalid, WorkspaceTracker, type InheritCheckout, type TrackerSourceFactory, type TrackerStatus, type TrackerVerification } from "./workspace-tracker.js";

/** The freshness label a request view freezes at its one acquire. */
export type ViewState = "FRESH" | "STALE" | "NOT_READY";

/** A publish that moved a workspace to another snapshot (never emitted for a verified noop). */
export type PublishEvent = {
  workspaceId: string;
  canonicalRoot: string;
  snapshotId: string;
  previousSnapshotId?: string;
  indexedGeneration: number;
  /** Workspace-relative members whose content changed or that were removed by this publish. */
  changed: readonly string[];
  deleted: readonly string[];
  buildKeyChanged: boolean;
};

export type PreparationPhase = "checking" | "seed" | "queued" | "full" | "delta" | "publishing";

export type IndexOwnerOptions = {
  /** The owner cache root; the store lives in `<cacheRoot>/mac1`. */
  cacheRoot: string;
  /** Before every binding write or deletion (assertOwnerLock). */
  assertOwner?: () => void;
  /** Fault seam at every store boundary (clone, checkpoint, seal, binding, reclaim). */
  faultAt?: FaultHook;
  /** Static admission for builder and query slots. */
  admitted?: () => boolean;
  /** Called once the store restored its bindings, before any cycle, build or query (opens static admission); throwing fails the open. */
  restored?: () => void;
  spawnQueryWorker?: () => ChildProcess;
  /** Test seam: the builder process for an admitted job. */
  startBuild?: (input: BuildStart) => BuildAttempt;
  /** Test seam: the change source for a workspace (default: the native FSEvents helper). */
  trackerSource?: (canonicalRoot: string) => TrackerSourceFactory;
  onEvent?: (event: OwnerEvent) => void;
  /** Signals are coalesced this long before a round is dispatched. */
  roundDelayMs?: number;
  /** Test seam: stall a query's worker this long (a stuck native step) before it answers. */
  queryTestBlockMs?: (request: QueryRequest) => number | undefined;
  /** stop() waits this long for workspace starts still in flight (default START_STOP_GRACE_MS). */
  startStopGraceMs?: number;
  /** One GC cycle (default GC_CYCLE_MS); unreferenced objects converge within two cycles. */
  gcCycleMs?: number;
  /** SnapshotStoreOptions.renumberedGraceMs (default RENUMBERED_GRACE_MS): pinned workspaces start and seed-bind in it. */
  renumberedGraceMs?: number;
  /**
   * false: no GC cycle, neither at open nor periodic. Without the owner lock nothing proves that the
   * store's other jobs and unbound snapshots belong to a dead incarnation rather than to a live
   * process (contract §2.1 opens snapshot GC only under the lock); this owner's own superseded
   * snapshots still go once nothing binds or leases them.
   */
  gc?: boolean;
  /** Test seam: the trackers' periodic full-hash interval (default FULL_HASH_INTERVAL_MS). */
  fullHashIntervalMs?: number;
  /** Quiet time before a published snapshot's background verification (default VERIFY_DELAY_MS). */
  verifyDelayMs?: number;
  /** No build starts while the cache volume has less free space than this (default MIN_FREE_BYTES; 0 disables). */
  minFreeBytes?: number;
  quarantineRetentionMs?: number; now?: () => number; freeBytes?: (directory: string) => Promise<number | undefined>;
  worktreeIdle?: {
    mode: "observe" | "enforce";
    /** A fresh, exact-path decision. Unknown config must return false. */
    isUnpinned: (canonicalRoot: string) => boolean;
    /** Test seam for the idle clock, not the request budget. */
    now?: () => number;
    wallNow?: () => number;
  };
};

/** A builder phase without real progress this long is reported for diagnosis (contract §2.6). */
export const STALL_DIAGNOSIS_MS = 30_000;
/** Ordinary freshness prepare cap (contract §2.6). */
export const PREPARE_CAP_MS = 1_000;
const FIRST_SEED_PREPARE_CAP_MS = 4_000;
/** The first retry after a failed round; each further failure without new owed work doubles it. */
export const ROUND_RETRY_MS = 1_000;
/** The retry backoff never grows past this: a persistent failure costs one round per five minutes. */
export const ROUND_RETRY_MAX_MS = 5 * 60 * 1000;
/**
 * Below this much free space on the cache volume no job is created: a full build or a clone could
 * fill the disk the user works on. Retained seed snapshots are released first. statfs's f_bavail does
 * not count APFS purgeable space, so the floor is kept low: it stops a build on a nearly full volume,
 * it is not a capacity estimate.
 */
export const MIN_FREE_BYTES = 512 * 1024 * 1024;
/** The initial GC cycle (contract §2.7). */
export const GC_CYCLE_MS = 30_000;
/**
 * Deltas a workspace's lineage takes before its next build is a full one (JAVA_LSP_MAX_DELTA_LINEAGE,
 * 0 disables). Conservative: there is no full-versus-delta comparison data yet to tune it.
 */
export const DEFAULT_MAX_DELTA_LINEAGE = 256;
function maxDeltaLineage(): number {
  const raw = process.env.JAVA_LSP_MAX_DELTA_LINEAGE?.trim() ?? "";
  return /^\d{1,9}$/.test(raw) ? Number(raw) : DEFAULT_MAX_DELTA_LINEAGE;
}
/**
 * After open, how long a binding whose root only changed device number survives the GC: long enough
 * for pinned workspaces to start (one at a time) and seed-bind their old snapshot under the new
 * workspaceId. A pin whose start falls after it (earlier pins needing real builds, each prewarm waits up
 * to 5 min) rebuilds in full, as before. Such a binding converges in this window plus one cycle, an
 * exception to the two-cycle bound (deletion safety is unchanged: tryReclaim still decides). Volume
 * UUIDs in the workspace identity would remove the need (deferred).
 */
export const RENUMBERED_GRACE_MS = 10 * 60_000;
const WORKTREE_GC_BATCH = 8;

export function idleWorktreeBatch<T>(candidates: readonly T[], cursor: number): { batch: T[]; cursor: number } {
  if (candidates.length === 0) return { batch: [], cursor: 0 };
  const start = cursor % candidates.length;
  const count = Math.min(WORKTREE_GC_BATCH, candidates.length);
  const batch = Array.from({ length: count }, (_, index) => candidates[(start + index) % candidates.length]!);
  return { batch, cursor: (start + count) % candidates.length };
}
/**
 * A native change source that never reports ready is killed by its 5 s ready timer and settles only
 * after the helper is reaped. stop() waits that long, so a pre-ready helper holding the owner lock fd
 * is not left behind by an owner that exits right after stop() (contract §2.6: no release before reap).
 */
const START_STOP_GRACE_MS = 6_000;
/** Internal reads (the verification base) are bounded too. */
const INTERNAL_QUERY_MS = 60_000;
/** A leased sibling snapshot used as a candidate base; the caller releases the lease. */
type SeedBase = { snapshotId: string; status: SnapshotIndexStatus; lease: SnapshotLease; verification: TrackerVerification };

/** Query errors only a damaged database file explains (SQLITE_CORRUPT, SQLITE_NOTADB and their messages). */
const SQLITE_DAMAGE = /SQLITE_CORRUPT|SQLITE_NOTADB|database disk image is malformed|file is not a database/i;

function queryError(completion: Exclude<QueryCompletion<unknown>, { status: "ok" }>, op: string, budget: DeadlineBudget): JavaIntelligenceError {
  if (completion.status === "deadline") return budget.deadlineError(`Deadline exceeded during ${op}`);
  if (completion.status === "cancelled") return new JavaIntelligenceError("CANCELLED", `Cancelled during ${op}`);
  return new JavaIntelligenceError("INDEX_PARTIAL", `${op} ${completion.status}${completion.error ? `: ${completion.error}` : ""}`);
}

export class IndexOwner {
  readonly store: SnapshotStore;
  readonly scheduler: BuildScheduler;
  readonly pool: QueryPool<unknown>;
  readonly verifier: SnapshotVerifier;
  private readonly startupRecovery: StartupRecoverySummary;
  private readonly workspaces = new Map<string, WorkspaceIndex>();
  private readonly starting = new Map<string, Promise<WorkspaceIndex>>();
  private readonly retiring = new Map<string, Promise<void>>();
  private readonly requests = new Map<string, number>();
  private idle?: WorktreeIdle;
  private idleCursor = 0;
  private idleResults: Array<{ workspaceId: string; outcome: string }> = [];
  private readonly byId = new Map<string, WorkspaceIndex>();
  private readonly superseded = new Set<string>();
  private readonly contents = new SnapshotContents();
  private readonly publishListeners = new Set<(event: PublishEvent) => void>();
  private sweepTimer?: NodeJS.Timeout;
  private sweeping?: Promise<SweepReport | undefined>;
  private stopped = false;

  private constructor(store: SnapshotStore, readonly options: IndexOwnerOptions, startupRecovery: StartupRecoverySummary) {
    this.store = store;
    this.startupRecovery = startupRecovery;
    this.startBuild = options.startBuild ?? this.deltaBuilder.start.bind(this.deltaBuilder);
    this.scheduler = new BuildScheduler({
      admitted: () => !this.deltaBuilder.draining && (options.admitted?.() ?? true),
      select: hint => this.selectBuild(hint),
      onEvent: event => options.onEvent?.({ type: "scheduler", event })
    });
    this.pool = new QueryPool<unknown>({
      admitted: options.admitted,
      spawn: options.spawnQueryWorker ?? (() => spawnQueryWorker()),
      // A worker keeps a connection only to a bound snapshot; older ones are closed so they can be reclaimed.
      retain: snapshotId => [...this.byId.values()].some(workspace => store.binding(workspace.workspaceId)?.snapshotId === snapshotId),
      onEvent: event => options.onEvent?.({ type: "pool", event })
    });
    this.verifier = new SnapshotVerifier(store, {
      ...(options.verifyDelayMs !== undefined ? { delayMs: options.verifyDelayMs } : {}),
      onEvent: event => options.onEvent?.(event),
      // The binding is quarantined (NOT_READY): the workspace rebuilds in full, never on that base.
      onFailed: workspaceIds => { for (const id of workspaceIds) this.byId.get(id)?.verificationFailed(); },
      // A verify lease went: a superseded snapshot may be deletable now.
      onSettled: () => void this.reclaim()
    });
  }

  static async open(options: IndexOwnerOptions): Promise<IndexOwner> {
    const { store, recovery } = await SnapshotStore.open(options.cacheRoot, { assertOwner: options.assertOwner, faultAt: options.faultAt,
      renumberedGraceMs: options.renumberedGraceMs ?? RENUMBERED_GRACE_MS, quarantineRetentionMs: options.quarantineRetentionMs, now: options.now ?? options.worktreeIdle?.wallNow });
    const startupRecovery = summarizeStartupRecovery(recovery); logStartupQuarantine(startupRecovery);
    const idle = options.gc === false ? undefined : await WorktreeIdle.open(store, options.worktreeIdle, options.assertOwner);
    options.restored?.();
    const owner = new IndexOwner(store, options, startupRecovery);
    owner.idle = idle;
    // Recovery: what a dead incarnation left (jobs, unbound snapshots, tmp) goes in the first cycle.
    if (options.gc !== false) void owner.sweep();
    // Served but never fully verified (a delta publish before a restart): checked in the background.
    for (const snapshotId of store.unverifiedBound()) owner.verifier.enqueue(snapshotId);
    return owner;
  }

  /** The workspace index if one runs for this root. Pure: never starts a tracker or a build. */
  peek(canonicalRoot: string): WorkspaceIndex | undefined {
    return this.retiring.has(canonicalRoot) ? undefined : this.workspaces.get(canonicalRoot);
  }

  list(): WorkspaceIndex[] {
    return [...this.workspaces.values()];
  }

  /** Every publish of every workspace this owner runs, including ones started later. */
  onPublished(listener: (event: PublishEvent) => void): () => void {
    this.publishListeners.add(listener);
    return () => this.publishListeners.delete(listener);
  }

  /** @internal WorkspaceIndex reports its publishes here. */
  published(event: PublishEvent): void {
    this.verifier.enqueue(event.snapshotId, event.previousSnapshotId);
    for (const listener of this.publishListeners) {
      try { listener(event); } catch { /* a consumer failure never undoes a publish */ }
    }
  }

  /**
   * Stop one workspace's tracker and forget it. Its binding stays: a later workspace() starts a new
   * tracker whose first round verifies that binding (a noop when nothing changed).
   */
  retire(canonicalRoot: string): Promise<void> {
    return this.retiring.get(canonicalRoot)
      ?? this.claimRetirement(canonicalRoot, () => this.stopWorkspace(canonicalRoot))
      ?? Promise.resolve();
  }

  /** Automatic retirement must not turn a shared index round into a foreground wait.
   * Claim on the current root mapping before yielding. The stop microtask runs before any pending kick timer. */
  tryRetireIdle(canonicalRoot: string): Promise<void> | undefined {
    const workspace = this.workspaces.get(canonicalRoot);
    if (this.stopped || workspace?.roundInFlight || (workspace && this.byId.get(workspace.workspaceId) !== workspace)) return;
    return this.claimRetirement(canonicalRoot, () => this.stopWorkspace(canonicalRoot));
  }

  /** Reserves admission synchronously, or returns a wait without reserving anything. */
  admitRequest(canonicalRoot: string): (() => void) | Promise<void> {
    const retiring = this.retiring.get(canonicalRoot);
    if (retiring) return retiring;
    this.requests.set(canonicalRoot, (this.requests.get(canonicalRoot) ?? 0) + 1);
    return () => {
      const count = this.requests.get(canonicalRoot)!;
      if (count === 1) this.requests.delete(canonicalRoot);
      else this.requests.set(canonicalRoot, count - 1);
    };
  }

  private claimRetirement(canonicalRoot: string, action: () => Promise<void>): Promise<void> | undefined {
    if (this.retiring.has(canonicalRoot) || this.starting.has(canonicalRoot) || this.requests.has(canonicalRoot)) return;
    const pending = Promise.resolve().then(action).finally(() => this.retiring.delete(canonicalRoot));
    this.retiring.set(canonicalRoot, pending);
    return pending;
  }

  private async stopWorkspace(canonicalRoot: string): Promise<void> {
    const workspace = this.workspaces.get(canonicalRoot);
    if (!workspace) return;
    // The current round may still need the store queue and the scheduler's byId entry.
    await workspace.stop();
    this.workspaces.delete(canonicalRoot);
    this.byId.delete(workspace.workspaceId);
    this.store.untrack(workspace.workspaceId, workspace.trackerEpoch);
    this.pool.trim();
  }

  /** The workspace index for this root, starting its tracker (and so its first round) once. */
  workspace(canonicalRoot: string, expectedWorkspaceId?: string, inherit?: InheritCheckout): Promise<WorkspaceIndex> {
    if (this.stopped) return Promise.reject(new JavaIntelligenceError("INDEX_PARTIAL", "index owner stopped"));
    const retiring = this.retiring.get(canonicalRoot);
    if (retiring) return retiring.then(() => this.workspace(canonicalRoot, expectedWorkspaceId));
    const pending = this.starting.get(canonicalRoot);
    if (pending) return pending.then(() => this.workspace(canonicalRoot, expectedWorkspaceId), error => {
      if (!expectedWorkspaceId && error instanceof TrackerRootInvalid) return this.workspace(canonicalRoot);
      throw error;
    });
    const running = this.workspaces.get(canonicalRoot);
    if (running && running.reusable()) return running.join(expectedWorkspaceId);
    // Serialize a same-path replacement with all other calls, including a duplicate notification.
    const released = running ? this.stopWorkspace(canonicalRoot) : Promise.resolve();
    const started = released.then(() => WorkspaceIndex.start(this, canonicalRoot, expectedWorkspaceId, inherit)).then(async workspace => {
      // A start that outlived stop() is not adopted: its tracker is stopped here instead.
      if (this.stopped) {
        await workspace.stop();
        throw new JavaIntelligenceError("INDEX_PARTIAL", "index owner stopped");
      }
      this.workspaces.set(canonicalRoot, workspace);
      this.byId.set(workspace.workspaceId, workspace);
      return workspace;
    }).finally(() => this.starting.delete(canonicalRoot));
    this.starting.set(canonicalRoot, started);
    return started;
  }

  noteStaticRead(workspaceId: string): void {
    if (!this.stopped && this.idle && this.store.binding(workspaceId)) this.idle.noteRead(workspaceId);
  }

  private async sweepIdleWorktrees(): Promise<string[]> {
    const policy = this.options.worktreeIdle, idle = this.idle;
    if (!policy || !idle) return [];
    const candidates = idle.candidates();
    const results: typeof this.idleResults = [];
    const removed: string[] = [];
    this.idleResults = results;
    const { batch, cursor } = idleWorktreeBatch(candidates, this.idleCursor);
    this.idleCursor = cursor;
    for (const binding of batch) {
      if (this.stopped) break;
      const { workspaceId, root: { canonicalRoot } } = binding;
      if (!policy.isUnpinned(canonicalRoot) || !await isLinkedWorktreeRoot(canonicalRoot)) continue;
      try {
        await idle.observe(workspaceId);
      } catch (error) {
        rethrowIfTerminal(error);
        // An observation write failure must defer reclaim until a successful sweep.
        results.push({ workspaceId, outcome: "observation-write-failed" });
        continue;
      }
      const eligible = () => !this.stopped && idle.expired(workspaceId) && policy.isUnpinned(canonicalRoot);
      if (!eligible()) continue;
      if (policy.mode === "observe") {
        results.push({ workspaceId, outcome: "eligible" });
        continue;
      }
      if (this.workspaces.get(canonicalRoot)?.roundInFlight) {
        results.push({ workspaceId, outcome: "in-flight" });
        continue;
      }
      const retired = this.claimRetirement(canonicalRoot, async () => {
        await this.stopWorkspace(canonicalRoot);
        if (!await isLinkedWorktreeRoot(canonicalRoot)) {
          results.push({ workspaceId, outcome: "root-unconfirmed" });
          return;
        }
        const result = await this.store.reclaimExpired({ binding, stillEligible: eligible });
        results.push({ workspaceId, outcome: result.reclaimed ? "unbound" : result.reason });
        if (result.reclaimed) {
          removed.push(workspaceId);
          idle.forget(workspaceId);
        }
      });
      if (!retired) results.push({ workspaceId, outcome: "active" });
      else await retired.catch(() => { results.push({ workspaceId, outcome: "cleanup-failed" }); });
    }
    return removed;
  }

  /** One read on `snapshotId` through the query pool; the task holds its own query-worker lease. */
  async query<K extends QueryOpName>(snapshotId: string, request: QueryRequest<K>, budget: DeadlineBudget, signal?: AbortSignal): Promise<QueryOps[K]["result"]> {
    const testBlockMs = this.options.queryTestBlockMs?.(request);
    const completion = await this.pool.submit(queryOpTask({
      request, budget, signal, ...(testBlockMs ? { allowTestHooks: true, testBlockMs } : {}),
      acquire: async () => {
        const lease = this.store.acquire(snapshotId, "query-worker");
        try { await this.options.faultAt?.("query-leased"); } catch (error) { lease.release(); throw error; }
        return lease;
      }
    }) as never) as QueryCompletion<QueryOps[K]["result"]>;
    if (completion.status !== "ok") {
      // A verified snapshot that reads as damaged is checked again rather than served errors until the next edit.
      if (completion.status === "error" && SQLITE_DAMAGE.test(completion.error ?? "") && this.store.doubtVerified(snapshotId)) {
        this.verifier.enqueue(snapshotId);
      }
      throw queryError(completion, request.op, budget);
    }
    return completion.value;
  }

  acquireBound(workspaceId: string, purpose: LeasePurpose = "request"): { lease: SnapshotLease; binding: WorkspaceBinding } | undefined {
    return this.store.acquireBound(workspaceId, purpose);
  }

  /** A sealed snapshot's captured content and status, read once through the pool. The caller holds a lease on it. */
  content(snapshotId: string, published?: ReadonlyMap<string, ContentEntry>): Promise<SnapshotContent> {
    return this.contents.read(snapshotId, async () => {
      const budget = DeadlineBudget.fromTimeout(INTERNAL_QUERY_MS);
      const [entries, status] = await Promise.all([
        published ?? this.query(snapshotId, { op: "contentEntries", args: {} }, budget).then(MemberManifest.from),
        this.query(snapshotId, { op: "status", args: {} }, budget)
      ]);
      return { entries, status };
    });
  }

  /**
   * Seed (contract §2.7): for a workspace without a compatible binding, the sibling snapshot under the
   * same buildKey whose content differs least from this capture, judged by hash. It is returned under a
   * candidate-scan lease, so no publish or GC can reclaim it before it is bound or cloned.
   */
  async seedFor(workspaceId: string, verification: TrackerVerification, maxDiffExclusive = Infinity, observeCandidates?: (count: number) => void, probe?: SeedProbe): Promise<SeedBase | undefined> {
    const buildKey = verification.round.buildKey;
    const candidates = this.store.seedCandidates(workspaceId, buildKey, verification.round.root, verification.contentManifestId,
      (first, count) => { if (count === 1 || !this.contents.has(first)) probe?.start(first); }, verification.inheritedSnapshot);
    probe?.select(candidates[0]);
    observeCandidates?.(candidates.length);
    let best: (SeedBase & { size: number }) | undefined;
    for (const snapshotId of this.contents.scanWindow(candidates)) {
      probe?.select(snapshotId);
      let lease: SnapshotLease | undefined;
      try { lease = this.store.acquire(snapshotId, "candidate-scan"); } catch { continue; } // being reclaimed: not a base
      try {
        const content = await this.content(snapshotId);
        const judged = verification.inheritedSnapshot === snapshotId && content.entries === verification.entries
          ? { ...verification, noop: true } : rebase(verification, { entries: content.entries, buildKey });
        const size = judged.changed.length + judged.deleted.length;
        if (size < maxDiffExclusive && (!best || size < best.size)) {
          best?.lease.release();
          best = { status: content.status, snapshotId, lease, size, verification: judged };
          lease = undefined;
        }
      } catch { /* unreadable: not a base */ } finally { lease?.release(); }
      if (best?.size === 0) break;
    }
    probe?.select(best?.verification.noop ? best.snapshotId : undefined);
    return best;
  }

  /**
   * A superseded snapshot is deleted once nothing binds or leases it: now if it can be, else by the sweep.
   * With `retainFor` (the workspace left it on a checkout-sized switch) it is first kept as that
   * workspace's retained seed; the retained seed it displaces is deleted instead.
   */
  supersede(snapshotId: string, retainFor?: { workspaceId: string; buildKey: string }): void {
    if (retainFor) for (const evicted of this.store.retainSeed(snapshotId, retainFor.workspaceId, retainFor.buildKey)) this.superseded.add(evicted);
    this.superseded.add(snapshotId);
    this.pool.trim();
    void this.reclaim();
  }

  /**
   * Fails when the cache volume is below its free-space floor, or below `expectedBytes` (the build's
   * estimated peak) when that is larger, even after every retained seed went.
   * An unreadable volume is not judged: the build goes ahead as before.
   */
  /** Whether the cache volume has `bytes` free (and the floor) now, releasing nothing; unknown counts as yes. */
  async hasDiskHeadroom(bytes: number): Promise<boolean> {
    const configured = this.options.minFreeBytes ?? MIN_FREE_BYTES;
    if (configured <= 0) return true;
    return (await (this.options.freeBytes ?? volumeFreeBytes)(this.store.cacheRoot) ?? Infinity) >= Math.max(configured, bytes);
  }

  async ensureDiskHeadroom(expectedBytes = 0): Promise<void> {
    const configured = this.options.minFreeBytes ?? MIN_FREE_BYTES;
    if (configured <= 0) return;
    const floor = Math.max(configured, expectedBytes);
    const probe = () => (this.options.freeBytes ?? volumeFreeBytes)(this.store.cacheRoot);
    if ((await probe() ?? Infinity) >= floor) return;
    for (const snapshotId of this.store.releaseRetained()) this.superseded.add(snapshotId);
    await this.reclaim();
    if ((await probe() ?? Infinity) < floor) { await this.reclaimQuarantines(true); await this.reclaim(); }
    const free = await probe() ?? Infinity;
    if (free < floor) throw new Error(`insufficient disk space: ${free} bytes free on the index cache volume, ${floor} required`);
  }

  private reclaimQuarantines(force: boolean): Promise<string[]> {
    return reclaimQuarantinedWorkspaces({ candidates: this.store.reclaimableQuarantines({ ignoreTtl: force }), stopped: () => this.stopped,
      roundInFlight: root => Boolean(this.workspaces.get(root)?.roundInFlight), hasTracker: root => this.workspaces.has(root),
      retireAndReclaim: (root, action) => this.claimRetirement(root, async () => { await this.stopWorkspace(root); await action(); }),
      reclaim: workspaceId => this.store.reclaimQuarantined(workspaceId, { force }),
      onReclaimed: record => { this.idle?.forget(record.workspaceId); if (record.snapshotId) this.superseded.add(record.snapshotId); } });
  }

  /** Fast path for superseded snapshots (a lease just went); the periodic sweep covers every other object. */
  async reclaim(): Promise<void> {
    for (const snapshotId of [...this.superseded]) {
      const result = await this.store.tryReclaim({ snapshotId }).catch(() => ({ reclaimed: false as const, reason: "leased" as const }));
      // A retained seed leaves this set; if it is displaced later, supersede() or the sweep takes it.
      if (result.reclaimed || result.reason === "missing" || result.reason === "bound" || result.reason === "retained") {
        this.superseded.delete(snapshotId);
        if (result.reclaimed || result.reason === "missing") this.contents.forget(snapshotId);
        if (result.reclaimed) this.options.onEvent?.({ type: "reclaimed", snapshotId });
      }
    }
  }

  /**
   * One GC cycle, then the next one is armed. Cycles never overlap; none runs before static
   * admission opens or after stop(). Every deletion is the store's own tryReclaim decision.
   */
  sweep(): Promise<SweepReport | undefined> {
    if (this.options.gc === false) return Promise.resolve(undefined);
    if (this.sweeping) return this.sweeping;
    if (this.sweepTimer) clearTimeout(this.sweepTimer);
    this.sweepTimer = undefined;
    const started = performance.now();
    const run = (async () => {
      if (this.stopped || (this.options.admitted && !this.options.admitted())) return undefined;
      try {
        const expired = await this.sweepIdleWorktrees();
        const expiredQuarantines = await this.reclaimQuarantines(false);
        const report = await this.store.sweep();
        report.workspaces.unshift(...expired, ...expiredQuarantines);
        for (const snapshotId of report.snapshots) {
          this.superseded.delete(snapshotId);
          this.contents.forget(snapshotId);
        }
        this.options.onEvent?.({ type: "sweep", report, elapsedMs: performance.now() - started });
        return report;
      } catch (error) {
        this.options.onEvent?.({ type: "sweep", elapsedMs: performance.now() - started, error: error instanceof Error ? error.message : String(error) });
        return undefined;
      }
    })().finally(() => {
      this.sweeping = undefined;
      if (this.stopped) return;
      this.sweepTimer = setTimeout(() => void this.sweep(), this.options.gcCycleMs ?? GC_CYCLE_MS);
      this.sweepTimer.unref();
    });
    this.sweeping = run;
    return run;
  }

  private selectBuild(hint: Readonly<BuildHint>): BuildSelection {
    const workspace = this.byId.get(hint.workspaceId);
    if (!workspace) throw new Error(`unknown workspace ${hint.workspaceId}`);
    return workspace.selection(hint);
  }

  private readonly deltaBuilder = new DeltaBuilder(() => this.scheduler.wake());
  readonly startBuild: (input: BuildStart) => BuildAttempt;

  status() {
    return { workspaces: this.list().map(workspace => workspace.status()), scheduler: this.scheduler.status(), pool: this.pool.status(), poolCounters: this.pool.counters(),
      verifier: this.verifier.status(), quarantined: this.store.quarantinedWorkspaces(), startupRecovery: this.startupRecovery,
      superseded: this.superseded.size, gcCycleMs: this.options.gcCycleMs ?? GC_CYCLE_MS,
      ...(this.options.worktreeIdle ? { worktreeIdle: { mode: this.options.worktreeIdle.mode, lastSweep: [...this.idleResults] } } : {}) };
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    if (this.sweepTimer) clearTimeout(this.sweepTimer);
    // Bounded: a start that lands stops its own tracker; one that never comes up cannot hold stop past the grace.
    const starts = [...this.starting.values()].map(pending => pending.then(() => undefined, () => undefined));
    let graceTimer: NodeJS.Timeout | undefined;
    const grace = new Promise<void>(resolve => { graceTimer = setTimeout(resolve, this.options.startStopGraceMs ?? START_STOP_GRACE_MS); });
    // Together: a round waiting on a builder or a query ends when the scheduler and pool stop.
    await Promise.all([...this.list().filter(workspace => !this.retiring.has(workspace.canonicalRoot)).map(workspace => workspace.stop()),
      this.scheduler.stop(), this.deltaBuilder.stop(), this.pool.stop(), this.verifier.stop(),
      Promise.race([Promise.all(starts), grace]).finally(() => clearTimeout(graceTimer)), this.sweeping, ...this.retiring.values()]);
    if (this.idle) {
      this.options.assertOwner?.();
      try {
        await this.idle.close();
      } catch (error) {
        rethrowIfTerminal(error);
        // No clean checkpoint: recovery grants a full grace period. Still release shutdown leases.
        console.error("[codex-java-lsp] unable to checkpoint worktree idle time", error);
      }
    }
  }
}

/** `buildKey`: what the round captured; the builder refuses to spend a build on other inputs. */
/** The bound snapshot as a round reads it: its census, status and recorded build inputs. */
type BaseView = SnapshotContent & { snapshotId: string; inputs: QueryOps["buildInputs"]["result"] };

type PreparedJob = { job: BuildJob; baseId?: string; buildKey: string; buildInputsMoved?: boolean };

export class WorkspaceIndex {
  readonly workspaceId: string;
  private readonly schedule: WorkspaceRounds;
  /** The first round can still bind a compatible seed without a builder. */
  private firstBindingCanReuse = false;
  private readonly initial: InitialCapture;
  /** Shared progress follows the scheduled round from first wait through settlement. */
  private roundPreparation = new RoundPreparation();
  private publishing = false;
  private prepared?: PreparedJob;
  private base?: BaseView;
  /** The census of the snapshot this workspace last published, when it equals the verified one (F11). */
  private publishedEntries?: { snapshotId: string; entries: ReadonlyMap<string, ContentEntry> };
  private readonly listeners = new Set<(event: PublishEvent) => void>();
  private readonly settled = new Set<() => void>();
  private lastError?: string;
  /** The last delta ran out its job deadline: the next round is a full. */
  private fullNext?: "delta-deadline" | "verification-failed";
  private rounds = 0;
  private lastRound?: { outcome: string; at: number; elapsedMs: number };
  /** Consecutive rounds that failed or published a census the tracker did not verify; 0 after a clean round. */
  private setbacks = 0;
  /** The tracker's workMark the current setback already saw: only work owed after it cuts a backoff short. */
  private setbackWorkMark = 0;

  private constructor(private readonly owner: IndexOwner, readonly canonicalRoot: string, readonly tracker: WorkspaceTracker, speculative: boolean) {
    this.workspaceId = tracker.workspaceId;
    this.initial = new InitialCapture(tracker, owner.store, owner.options.onEvent);
    this.schedule = new WorkspaceRounds(tracker, speculative, () => this.runRound(), () => {
      this.firstBindingCanReuse = false;
      this.publishing = false;
      this.roundPreparation = new RoundPreparation();
      this.wakePrepareWaiters();
      if (this.lastError || this.tracker.hasWork()) this.kick(this.retryDelay());
    });
  }

  get trackerEpoch(): string { return this.tracker.trackedState().trackerEpoch; }
  get roundInFlight(): boolean { return this.schedule.running; }
  get waitingForDemand(): boolean { return this.schedule.waitingForDemand; }

  static async start(owner: IndexOwner, canonicalRoot: string, expectedWorkspaceId?: string, inherit?: InheritCheckout): Promise<WorkspaceIndex> {
    let index: WorkspaceIndex | undefined;
    const source = owner.options.trackerSource?.(canonicalRoot) ?? nativeTrackerSource(canonicalRoot, Boolean(inherit));
    const tracker = await WorkspaceTracker.start({
      canonicalRoot,
      expectedWorkspaceId, inherit,
      // A signal is only a hint: it schedules the next round.
      source: (onSignal, onResume) => source((flags, file) => { onSignal(flags, file); index?.signalled(); }, () => { onResume(); index?.signalled(); }),
      onInvalidRoot: () => { if (index) owner.store.track(index.workspaceId, tracker.trackedState()); },
      // A new tracker (idle reopen, daemon restart) continues its binding's generation: the store refuses any plan below
      // it, so starting at 1 after a build-input change would reject every round of this workspace for good.
      workspaceGeneration: workspaceId => owner.store.binding(workspaceId)?.workspaceGeneration,
      ...(owner.options.fullHashIntervalMs ? { fullHashIntervalMs: owner.options.fullHashIntervalMs } : {})
    });
    index = new WorkspaceIndex(owner, canonicalRoot, tracker, expectedWorkspaceId !== undefined);
    owner.store.track(index.workspaceId, tracker.trackedState());
    index.kick(0);
    return index;
  }

  reusable(): boolean {
    if (this.schedule.speculative) this.tracker.recheckRootSync();
    return this.tracker.status() !== "INVALID_ROOT";
  }

  async join(expectedWorkspaceId?: string): Promise<WorkspaceIndex> {
    if (expectedWorkspaceId && this.workspaceId !== expectedWorkspaceId) throw new Error("worktree workspace identity changed");
    if (!expectedWorkspaceId && this.schedule.speculative) {
      this.schedule.adopt();
      this.initial.adopted();
    }
    return this;
  }

  firstRoundSettled(): Promise<void> { return this.schedule.firstRoundSettled(); }

  onPublished(listener: (event: PublishEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  trackerStatus(): TrackerStatus {
    return this.tracker.status();
  }

  /** The label a view acquired now would freeze: no verified binding is NOT_READY, never a sibling. */
  viewState(binding: WorkspaceBinding | undefined): ViewState {
    if (!binding) return "NOT_READY";
    return this.tracker.status() === "FRESH" && !this.schedule.running ? "FRESH" : "STALE";
  }

  private preparationPhase(): PreparationPhase {
    if (this.publishing) return "publishing";
    if (this.prepared) {
      const active = this.owner.scheduler.status().jobs.find(job => job.workspaceId === this.workspaceId);
      return active?.kind ?? "queued";
    }
    return this.firstBindingCanReuse ? "seed" : "checking";
  }

  status() {
    const binding = this.owner.store.binding(this.workspaceId);
    const quarantine = binding ? undefined : summarizeQuarantine(this.owner.store.quarantineOf(this.workspaceId));
    return { workspaceId: this.workspaceId, canonicalRoot: this.canonicalRoot, tracker: this.tracker.status(), view: this.viewState(binding),
      snapshotId: binding?.snapshotId, bindingVersion: binding?.bindingVersion, coveredThroughSeq: binding?.coveredThroughSeq,
      ...(binding ? { verified: this.owner.store.isVerified(binding.snapshotId) } : {}),
      ...(quarantine ? { quarantine } : {}),
      roundInFlight: this.schedule.running, ...(this.schedule.running ? { phase: this.preparationPhase() } : {}), rounds: this.rounds, lastRound: this.lastRound, ...(this.lastError ? { lastError: this.lastError } : {}),
      ...(this.setbacks ? { setbacks: this.setbacks, retryInMs: this.schedule.retryInMs } : {}) };
  }

  /** Before the one acquire, wait for hints known at entry without cancelling the shared round. */
  async prepare(budget: DeadlineBudget, signal?: AbortSignal): Promise<{ outcome: PrepareOutcome; capMs: number }> {
    const started = performance.now();
    const halfBudgetMs = Math.max(1, Math.floor(budget.remainingMs() / 2));
    let capMs = Math.min(PREPARE_CAP_MS, halfBudgetMs);
    let cap = budget.forStage(capMs);
    const seedCapMs = Math.min(FIRST_SEED_PREPARE_CAP_MS, halfBudgetMs);
    const seedCap = budget.forStage(seedCapMs);
    const wait = new PreparationWait({
      hadBinding: this.owner.store.binding(this.workspaceId) !== undefined,
      stopped: () => this.schedule.stopped,
      current: () => this.roundPreparation,
      running: () => this.schedule.running,
      identity: () => {
        const binding = this.owner.store.binding(this.workspaceId);
        if (!binding || budget.expired()) return;
        return { snapshotId: binding.snapshotId, bindingVersion: binding.bindingVersion,
          workMark: this.tracker.workMark, epoch: this.tracker.trackerEpoch };
      },
      schedule: () => {
        if (this.schedule.running) return true;
        // A request must not force a retry while a failed or diverging round backs off.
        if (this.retryDelay() !== undefined && this.schedule.retryInMs !== undefined) return false;
        this.kick(0);
        return true;
      },
      settled: this.settled, signal
    });
    const finishObservation = beginPrepareObservation(() => wait.diagnostics());
    try {
      // Flush changes in the FSEvents latency window before freezing a FRESH label.
      if (this.tracker.status() === "FRESH" && !this.schedule.running) await waitForRequestFence(() => this.tracker.flush(), cap, signal);
      // Only the hints known at entry: one that lands while this request waits never extends its wait.
      // A due periodic full hash advances the seq and is owed like any other hint.
      const epoch = this.tracker.trackerEpoch;
      const known = this.tracker.currentSeq;
      const workMark = this.tracker.workMark;
      const owedAtEntry = this.tracker.status() === "STALE";
      const owed = () => this.tracker.status() === "STALE" && !this.tracker.confirmedThrough(epoch, known);
      let outcome: PrepareOutcome = owedAtEntry ? await wait.ordinary(owed, cap, workMark, capMs === PREPARE_CAP_MS) : "none";
      if (outcome === "repeat_capped") capMs = 0;
      // Seed reuse extends the cap from prepare entry, still reserving half the request budget.
      if (outcome === "capped" && this.firstBindingCanReuse && seedCapMs > capMs && !seedCap.expired()) {
        capMs = seedCapMs;
        cap = seedCap;
        outcome = await wait.untilCovered(owed, cap, workMark, () => this.firstBindingCanReuse);
      }
      // The round that covered the entry hints fenced at its dispatch; a save after that fence and before
      // this request may still be in the latency window. A signal it delivers makes the view STALE.
      if (outcome === "covered" && this.tracker.status() === "FRESH" && !this.schedule.running) await waitForRequestFence(() => this.tracker.flush(), cap, signal);
      this.owner.options.onEvent?.({ type: "prepare", workspaceId: this.workspaceId, waitedMs: performance.now() - started, outcome });
      return { outcome, capMs };
    } finally {
      finishObservation();
    }
  }

  /**
   * The delay before the next round while a setback stands, undefined when none does. A failure backs
   * off exponentially (ROUND_RETRY_MS doubling up to ROUND_RETRY_MAX_MS); a first census divergence
   * reconciles at once and only a repeated one backs off. Work owed since the setback (an edit that
   * may be the fix) retries after ROUND_RETRY_MS at most.
   */
  private retryDelay(): number | undefined {
    const failures = this.lastError ? this.setbacks : this.setbacks - 1;
    if (failures <= 0) return undefined;
    const backoff = Math.min(ROUND_RETRY_MAX_MS, ROUND_RETRY_MS * 2 ** Math.min(failures - 1, 20));
    return this.tracker.workMark > this.setbackWorkMark ? Math.min(backoff, ROUND_RETRY_MS) : backoff;
  }

  /**
   * A native signal or wake. Without a setback it schedules a round as before; during one only newly
   * owed work may cut the backoff short, and never to less than ROUND_RETRY_MS, so writes the index
   * does not track (target/, IDE files) cannot drive a failing workspace into a retry loop.
   */
  signalled(): void {
    if (this.retryDelay() === undefined) return this.schedule.signal(this.owner.options.roundDelayMs);
    if (this.tracker.workMark <= this.setbackWorkMark) return;
    this.kick(Math.max(ROUND_RETRY_MS, this.owner.options.roundDelayMs ?? this.schedule.delayMs));
  }

  kick(delayMs = this.owner.options.roundDelayMs ?? this.schedule.delayMs): void {
    this.schedule.kick(delayMs);
  }

  private wakePrepareWaiters(): void {
    for (const done of [...this.settled]) done();
  }

  private endFirstBindingReuse(): void {
    if (!this.firstBindingCanReuse) return;
    this.firstBindingCanReuse = false;
    this.wakePrepareWaiters();
  }

  private async runRound(): Promise<void> {
    const started = performance.now();
    const store = this.owner.store;
    let mode = "dispatch";
    let round;
    let resumed: TrackerVerification | undefined;
    try {
      if (this.tracker.deferredRound) resumed = await this.initial.takeDeferred();
      round = resumed?.round ?? await this.tracker.dispatch({ bindingVersion: store.bindingVersionOf(this.workspaceId) });
    } catch (error) {
      store.track(this.workspaceId, this.tracker.trackedState());
      if (error instanceof Error && /event stream lost/.test(error.message)) await this.tracker.restartStream().catch(e => console.error("[codex-java-lsp] tracker stream restart failed", e));
      this.finish("failed", mode, started, error);
      return;
    }
    mode = round.mode;
    store.track(this.workspaceId, this.tracker.trackedState());
    let seed: SeedBase | undefined;
    const probe = new SeedProbe(store);
    let hint: BuildHint | undefined;
    const detail: RoundDetail = {};
    const timings: NonNullable<RoundDetail["timings"]> = {};
    const timed = async <T>(name: Exclude<keyof typeof timings, "seal">, work: () => Promise<T>): Promise<T> => {
      const at = performance.now();
      try { return await work(); } finally { timings[name] = performance.now() - at; detail.timings = timings; }
    };
    const bound = store.binding(this.workspaceId);
    const quarantinedBefore = bound ? undefined : store.quarantineOf(this.workspaceId)?.snapshotId;
    try {
      this.roundPreparation.dispatched = true;
      if (!bound) this.firstBindingCanReuse = this.initial.probe(round, probe, this.roundPreparation, Boolean(resumed));
      // Fault seam: a dispatched round of a known mode, not yet confirmed (the workspace is not FRESH).
      await this.owner.options.faultAt?.(`round-${mode}`);
      const own = bound ? await this.baseOf(bound.snapshotId) : undefined;
      const againstOwn = resumed ?? await timed("verifyMs", () => own && bound
        ? this.tracker.verify(round, { entries: own.entries, buildKey: bound.buildKey, contentManifestId: bound.contentManifestId }) : this.initial.verify(round, started, this.schedule.speculative, this.roundPreparation));
      if (!againstOwn) return;
      const keyChanged = bound !== undefined && bound.buildKey !== round.buildKey;
      const ownDiff = againstOwn.changed.length + againstOwn.deleted.length;
      // A difference the own base cannot take as a delta (a branch switch) may be small against a
      // sibling's or a retained snapshot: judged by hash like any seed, used only if it is smaller.
      const wide = !keyChanged && round.mode === "paths" && againstOwn.hashed >= ownDiff
        && eligibleJavaBatch(againstOwn.changed, againstOwn.deleted, againstOwn.sourceBytes);
      const tooFar = Boolean(bound) && !keyChanged && !this.fullNext && ownDiff > DELTA_INPUT_LIMIT;
      // A switch of that size (a checkout, whose branches often differ in build files too): the snapshot
      // left behind is retained as a seed under its own buildKey, so switching back binds or deltas from
      // it. An ordinary edit's superseded snapshot is deleted as before.
      const switched = Boolean(bound) && ownDiff > DELTA_INPUT_LIMIT;
      if (!bound || keyChanged || tooFar) seed = await timed("seedMs", () => this.owner.seedFor(this.workspaceId, againstOwn, tooFar ? (wide ? DELTA_INPUT_LIMIT + 1 : ownDiff) : Infinity,
        count => this.roundPreparation.noteCandidates(count), probe));
      const verification = seed?.verification ?? againstOwn;
      Object.assign(detail, { changed: verification.changed.length, deleted: verification.deleted.length, hashed: resumed ? 0 : verification.hashed,
        statted: resumed ? 0 : verification.statted, ...(seed ? { seedFrom: seed.snapshotId } : {}) });
      if (verification.noop) {
        this.roundPreparation.seedState = seed ? "binding" : undefined;
        // Zero diff: the own binding only moves its watermark; a seed binds the sibling's snapshot after a full manifest/file check.
        detail.actualBuildMode = "none";
        const plan = this.tracker.planFor(verification, verification.contentManifestId, this.schedule.speculative);
        const selected = seed;
        const binding = selected ? await timed("publishMs", async () => store.bindVerified(plan, selected.snapshotId, {
          indexedGeneration: selected.status.indexedGeneration, plannedMode: "seed-bind",
          actualBuildMode: "none", comparisonBaseSnapshotId: selected.snapshotId
        }, await probe.result(selected.snapshotId))) : await store.confirmNoop(plan);
        this.tracker.completeNoop(verification, binding);
        this.publishedEntries = { snapshotId: binding.snapshotId, entries: verification.entries };
        Object.assign(detail, { kind: seed ? "seed-bind" : "noop", snapshotId: binding.snapshotId, bindingVersion: binding.bindingVersion, boundAt: Date.now() });
        this.finish("noop", mode, started, undefined, detail);
        if (seed) {
          this.base = undefined;
          this.announce({ workspaceId: this.workspaceId, canonicalRoot: this.canonicalRoot, snapshotId: binding.snapshotId,
            ...(bound ? { previousSnapshotId: bound.snapshotId } : {}), indexedGeneration: seed.status.indexedGeneration,
            changed: bound ? againstOwn.changed : [], deleted: bound ? againstOwn.deleted : [], buildKeyChanged: keyChanged });
          if (bound) this.owner.supersede(bound.snapshotId, switched ? { workspaceId: this.workspaceId, buildKey: bound.buildKey } : undefined);
          else if (quarantinedBefore && quarantinedBefore !== binding.snapshotId) this.owner.supersede(quarantinedBefore);
        }
        return;
      }
      // A full job monopolizes the full slot, and a delta can escalate to full. An unused
      // checkout never competes for either. All hints remain owed for the first real query.
      if (this.schedule.speculative) {
        this.initial.pause(againstOwn, !bound && Boolean(seed));
        return;
      }
      this.roundPreparation.seedState = "building";
      probe.cancel();
      this.endFirstBindingReuse();
      const baseId = seed?.snapshotId ?? bound?.snapshotId;
      // Census members only (Java sources, resource XML): a path delta reads exactly these; anything else rescans.
      const pathsOnly = [...verification.changed, ...verification.deleted].every(file => file.endsWith(".java") || file.endsWith(".xml"));
      const generation = Math.max(own?.status.indexedGeneration ?? 0, seed?.status.indexedGeneration ?? 0) + 1;
      const files = verification.changed.length + verification.deleted.length;
      // Changed build inputs on the own base (a seed is already under this round's key): a rescan delta
      // marked buildInputsMoved when the base recorded this round's layout and this extractor (a pom
      // dependency bump, a comment), decided here so a full is not first cloned, warmed and escalated.
      // The builder re-checks the same record and escalates if it no longer holds.
      let inputsRebuilt = false;
      if (keyChanged && !seed && baseId && !this.fullNext && files <= DELTA_INPUT_LIMIT) {
        const recorded = own!.inputs;
        inputsRebuilt = !recorded.schemaCompatible || recorded.layoutFingerprint !== round.layoutFingerprint
          || recorded.extractorVersion !== computeExtractorVersion();
      }
      // An explicit full on an empty job: no base; an input diff above the delta input limit (a seed's or the
      // workspace's own); build inputs the base's facts depend
      // on changed (above); or the previous delta ran out its job deadline (a misjudged small job goes to the
      // full queue, never back into a delta slot).
      // A long delta lineage on the own base is rebuilt in full: no runtime check proves a delta equals a
      // full build (docs/review-2026-11-11-architecture.md F2), so drift is bounded by this many deltas.
      // A seed's depth is not read (seeds are rare; the next round on the own base counts it).
      // The base's size: the disk estimate below (F12). A lineage full is optional: it waits for room
      // rather than refusing every round (a delta clones the base and needs only its size).
      const baseBytes = baseId ? await stat(this.owner.store.snapshotPath(baseId)).then(info => info.size, () => 0) : 0;
      const lineageCapped = !seed && Boolean(own) && maxDeltaLineage() > 0 && own!.inputs.deltaDepth >= maxDeltaLineage()
        && await this.owner.hasDiskHeadroom(2 * baseBytes);
      const fullReason: FullBuildReason | undefined = this.fullNext ?? (!baseId ? "no-base"
        : files > DELTA_INPUT_LIMIT && (seed || !wide) ? "input-limit" : inputsRebuilt ? "build-key-changed" : lineageCapped ? "lineage-limit" : undefined);
      const chosen: BuildHint = fullReason ? { workspaceId: this.workspaceId, kind: "full", generation }
        : (seed || round.mode === "paths") && pathsOnly
          ? { workspaceId: this.workspaceId, kind: "delta", generation, changed: verification.changed, deleted: verification.deleted }
          : { workspaceId: this.workspaceId, kind: "delta", generation, rescan: true };
      hint = chosen;
      const plannedMode = chosen.kind === "full" ? "full" : chosen.rescan ? "rescan" : "delta";
      detail.kind = plannedMode;
      // Before anything is spent or forgotten: a refused build keeps fullNext owed for its retry.
      // A full build holds its uncommitted pages in the WAL (one job transaction): about twice the base's
      // size at peak; a delta clones the base. The base's size is the estimate (F12); unknown means the floor.
      await this.owner.ensureDiskHeadroom(chosen.kind === "full" ? 2 * baseBytes : baseBytes);
      if (chosen.kind === "full") this.fullNext = undefined;
      const cloned = chosen.kind === "full" ? undefined : baseId;
      // The own base under the previous buildKey (a seed is already under this round's key).
      const buildInputsMoved = keyChanged && Boolean(cloned) && !seed;
      const job = await store.createJob({ workspaceId: this.workspaceId, captureId: round.captureId });
      try {
        if (cloned && !seed) {
          const baseLease = store.acquire(cloned, "base");
          try { await timed("cloneMs", () => store.cloneBase(baseLease, job)); } finally { baseLease.release(); }
        } else if (cloned) await timed("cloneMs", () => store.cloneBase(seed!.lease, job));
        seed?.lease.release();
        seed = undefined;
        this.prepared = { job, baseId: cloned, buildKey: round.buildKey, ...(buildInputsMoved ? { buildInputsMoved: true } : {}) };
        const completion = await timed("buildMs", () => this.owner.scheduler.submit(chosen));
        const built = completion.result?.contentManifestId;
        if (!completion.ok || !built) throw new Error(completion.error ?? "builder reported no content identity");
        if (!matchesCapture(verification, built, completion.result?.merkleRoot)) detail.censusDiverged = true;
        this.publishing = true;
        detail.actualBuildMode = completion.result?.stages?.mode ?? completion.buildKind ?? chosen.kind;
        detail.fullReason = completion.escalationReason === undefined ? fullReason : builderFullReason(completion.escalationReason);
        const binding = await timed("publishMs", () => store.publish(this.tracker.planFor(verification, built), job, {
          indexedGeneration: completion.result?.indexedGeneration ?? generation,
          plannedMode, actualBuildMode: detail.actualBuildMode ?? chosen.kind,
          comparisonBaseSnapshotId: baseId,
          fullReason: detail.fullReason
        })).finally(() => {
          if (job.sealTimings) timings.seal = job.sealTimings;
        });
        let seenThrough: number | undefined;
        if (detail.censusDiverged) {
          // The self-consistent builder capture is usable, but it did not verify this round's
          // census. Keep its hints and watermark owed, including changes with no native signal.
          // Work owed before this round settled is seen; the full hash owed here is not new work, so
          // a census that keeps diverging backs off (retryDelay) instead of rehashing in a loop.
          const workBefore = this.tracker.workMark;
          this.tracker.abandon(round);
          this.tracker.resume();
          seenThrough = workBefore > round.workMark ? round.workMark : this.tracker.workMark;
        } else this.tracker.complete(round, binding);
        this.base = undefined;
        // The census the builder published is the one this round verified (same content identity):
        // the next round's base takes it from here instead of reading every row back through the pool.
        this.schedule.published();
        this.publishedEntries = detail.censusDiverged ? undefined : { snapshotId: binding.snapshotId, entries: verification.entries };
        Object.assign(detail, { snapshotId: binding.snapshotId, bindingVersion: binding.bindingVersion, boundAt: Date.now() });
        this.finish("published", mode, started, undefined, detail, seenThrough);
        this.announce({ workspaceId: this.workspaceId, canonicalRoot: this.canonicalRoot, snapshotId: binding.snapshotId,
          ...(bound ? { previousSnapshotId: bound.snapshotId } : {}), indexedGeneration: completion.result?.indexedGeneration ?? generation,
          changed: bound ? againstOwn.changed : verification.changed, deleted: bound ? againstOwn.deleted : verification.deleted,
          buildKeyChanged: keyChanged });
        if (bound && bound.snapshotId !== binding.snapshotId) {
          this.owner.supersede(bound.snapshotId, switched ? { workspaceId: this.workspaceId, buildKey: bound.buildKey } : undefined);
        } else if (quarantinedBefore && quarantinedBefore !== binding.snapshotId) this.owner.supersede(quarantinedBefore);
      } finally {
        this.prepared = undefined;
        if (job.state !== "FINISHED") store.finishJob(job);
        void store.tryReclaim({ jobId: job.jobId }).catch(e => console.error(`[codex-java-lsp] job ${job.jobId} cleanup failed (sweep retries)`, e));
      }
    } catch (error) {
      // Nothing is cleared: the old binding keeps serving, every hint stays owed.
      if (hint?.kind === "delta" && error instanceof Error && /deadline exceeded/.test(error.message)) this.fullNext = "delta-deadline";
      this.tracker.abandon(round);
      store.track(this.workspaceId, this.tracker.trackedState());
      this.finish("failed", mode, started, error, detail, round.workMark);
    } finally {
      seed?.lease.release();
      await probe.close();
      if (!bound) this.initial.settled(round, started, detail, this.lastError !== undefined);
    }
  }

  private announce(event: PublishEvent): void {
    for (const listener of this.listeners) {
      try { listener(event); } catch { /* a consumer failure never undoes a publish */ }
    }
    this.owner.published(event);
  }

  /** `seenThrough`: the tracker workMark this round already accounted for (a setback is cut short only by work owed after it). */
  private finish(outcome: "noop" | "published" | "failed", mode: string, started: number, error?: unknown, detail: RoundDetail = {},
    seenThrough = this.tracker.workMark): void {
    const elapsedMs = performance.now() - started;
    this.rounds += 1;
    this.lastRound = { outcome, at: Date.now(), elapsedMs };
    this.lastError = error === undefined ? undefined : error instanceof Error ? error.message : String(error);
    if (outcome === "failed" || detail.censusDiverged) {
      this.setbacks += 1;
      this.setbackWorkMark = seenThrough;
    } else this.setbacks = 0;
    this.owner.options.onEvent?.({ type: "round", workspaceId: this.workspaceId, mode, outcome, elapsedMs, ...detail,
      ...(this.lastError ? { error: this.lastError } : {}) });
  }

  /** The bound snapshot's captured content and status, read once per snapshot through the pool. */
  private async baseOf(snapshotId: string): Promise<BaseView> {
    if (this.base?.snapshotId === snapshotId) return this.base;
    const budget = DeadlineBudget.fromTimeout(INTERNAL_QUERY_MS);
    const published = this.publishedEntries?.snapshotId === snapshotId ? this.publishedEntries.entries : undefined;
    const [content, inputs] = await Promise.all([
      this.owner.content(snapshotId, published),
      this.owner.query(snapshotId, { op: "buildInputs", args: {} }, budget)
    ]);
    this.base = { snapshotId, ...content, inputs };
    return this.base;
  }

  /** BuildScheduler admission: the job prepared for this round, on its cloned base (or empty for a full). */
  selection(hint: Readonly<BuildHint>): BuildSelection {
    const prepared = this.prepared;
    if (!prepared) throw new Error(`no prepared job for ${this.workspaceId}`);
    return {
      kind: hint.kind,
      ...(prepared.baseId ? { baseId: prepared.baseId } : {}),
      start: grant => {
        let pid: number | undefined;
        let work = -1;
        let movedAt = performance.now();
        let reported = false;
        const onEvent = this.owner.options.onEvent;
        const attempt = this.owner.startBuild({ repoRoot: this.canonicalRoot, dbPath: prepared.job.dbPath, job: { ...builderJobFor(hint, hint.kind), buildKey: prepared.buildKey,
          ...(prepared.buildInputsMoved ? { buildInputsMoved: true } : {}) }, grant,
          onHeartbeat: beat => {
            const now = performance.now();
            if (beat.work !== work) { work = beat.work; movedAt = now; reported = false; }
            else if (!reported && now - movedAt >= STALL_DIAGNOSIS_MS) {
              reported = true;
              onEvent?.({ type: "stall", workspaceId: this.workspaceId, pid, stage: beat.stage, work: beat.work, sinceMs: now - movedAt });
            }
            onEvent?.({ type: "builder", workspaceId: this.workspaceId, pid, beat });
          } });
        pid = attempt.child.pid;
        return attempt;
      }
    };
  }

  /**
   * The background verifier failed this workspace's snapshot and quarantined its binding (NOT_READY).
   * The next round is a full build: no base, so nothing of the failed snapshot is carried forward.
   */
  verificationFailed(): void {
    this.fullNext = "verification-failed";
    this.base = undefined;
    this.tracker.resume();
    this.owner.store.track(this.workspaceId, this.tracker.trackedState());
    this.kick(0);
  }

  /** Absolute path of a workspace member. */
  absolute(relativePath: string): string {
    return path.join(this.canonicalRoot, relativePath);
  }

  async stop(): Promise<void> {
    const stopping = this.schedule.stop();
    this.wakePrepareWaiters();
    await stopping;
    await this.tracker.stop(5000).catch(e => console.error("[codex-java-lsp] index tracker stop failed during shutdown", e));
  }
}
