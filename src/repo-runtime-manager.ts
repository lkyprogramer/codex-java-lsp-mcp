// input: Resolved repo roots and per-request budgets.
// output: Per-repo runtime contexts whose index reads run on one held snapshot per request.
// pos: One runtime per canonical repoRoot. The owner manages trackers, builders,
//      sealed snapshots and query workers. Each request holds one snapshot.
import os from "node:os";
import path from "node:path";
import { setMaxListeners } from "node:events";
import { isDeepStrictEqual } from "node:util";
import { confirmedWorkspaceLayout, describeIndexPreparation, readMemoryIndexStatus, type MemoryIndexState } from "./runtime/index-readiness.js";
import { AgentRouter } from "./agent-router/index.js";
import {
  defaultLeaseClockDeps,
  FileCrossProcessLeaseStore,
  type CrossProcessLeaseStatus,
  type CrossProcessLeaseStore,
  type LeaseHandle
} from "./cross-process-lease.js";
import type { JavaIndexStatus } from "./java-index/index-types.js";
import { RouterJavaIndex } from "./agent-router/java-index-router.js";
import { IndexOwner, type IndexOwnerOptions, type PublishEvent } from "./java-index/snapshot/index-owner.js";
import { summarizeQuarantine } from "./java-index/snapshot/quarantine.js";
import {
  NotReadyJavaIndexClient,
  snapshotIndexStatus,
  SnapshotJavaIndexClient,
  withRequestDefaults,
  withRequestView,
  type RequestView
} from "./java-index/snapshot/request-view.js";
import { probeLayoutOffThread, type LayoutContext } from "./layout-probe.js";
import { faultBarrier } from "./mac-platform/fault-barrier.js";
import { assertOwnerLock, ownerCacheRoot } from "./mac-platform/owner-lock.js";
import { GenerationClock } from "./repo-generation.js";
import { repoCacheBase } from "./repo-layout.js";
import { RepoResolver, type RepoSelector, type ResolvedRepo } from "./repo-resolver.js";
import {
  DEFAULT_FREEMEM_PRESSURE_BYTES,
  positiveInteger,
  resourceDefaults,
  type ResourceDefaults
} from "./resource-defaults.js";
import { resolveRoutingPolicy } from "./routing-policy.js";
import { JavaIntelligenceError, rethrowIfTerminal, terminalErrorCode } from "./runtime/intelligence-error.js";
import { DeadlineBudget, waitForSharedOperation } from "./runtime/deadline-budget.js";
import {
  createRequestBudget,
  createRequestContext,
  type RequestContext,
  type RequestFreshnessMode,
  type RequestOptionsInput,
} from "./runtime/request-context.js";
import { RgRunner } from "./search/rg-runner.js";
import { beginRetireWait, noteTelemetryRepoHash, noteTelemetryRequest } from "./telemetry/impact-telemetry.js";
import { worktreeOwnerTelemetrySink } from "./telemetry/worktree-telemetry.js";
import type { RetireStep } from "./telemetry/request-diagnostics.js";
import type { ToolContext } from "./tools/context.js";
import { touchRepoCache } from "./worktree-cache-cleanup.js";
import type { WorktreeAdmissionRejection, WorktreePrewarmAttempt } from "./worktree-prewarm-telemetry.js";
import {
  RuntimeOwnership,
  waitForRuntimeCreation,
  type RepoOwnershipLease,
  type RepoOwnershipProvider
} from "./repo-ownership-lease.js";


/** Per pinned repo: cover one cold full build (lishuedu ~106s) plus sealing. */
const PREWARM_INDEX_MS = 300_000;
const PREWARM_POLL_MS = 250;
/** The janitor's lastRequestAt resolution: its idle TTL is minutes, so one stamp per interval is enough. */
const CACHE_TOUCH_INTERVAL_MS = 60_000;
/** Held views pin their own runtime; beyond those only the newest snapshots keep router caches. */
const RETAINED_SNAPSHOT_RUNTIMES = 2;
/** RuntimeManagerOptions.maxRuntimeEntries default (README: JAVA_LSP_MAX_RUNTIME_ENTRIES). */
const DEFAULT_MAX_RUNTIME_ENTRIES = 16;
const SHUTDOWN_CREATION_DRAIN_MS = 500;

export type ManagedToolContext = ToolContext & {
  repoHash: string;
  rootSource: NonNullable<ToolContext["rootSource"]>;
  aliases: string[];
  layoutProfile: string;
  pinned: boolean;
};

/** Index reads of one sealed snapshot. Router caches are snapshot-scoped, so a held view is never upgraded. */
type SnapshotRuntime = {
  snapshotId: string;
  workspaceId: string | undefined;
  layout: LayoutContext;
  layoutRound?: LayoutContext;
  status: JavaIndexStatus;
  javaIndexClient: SnapshotJavaIndexClient;
  javaIndex: RouterJavaIndex;
  router: AgentRouter;
  users: number;
  lastUsedAt: number;
};

/** The repo's rg runner and, when needed, the standalone context's layout. */
export type SharedRouterState = {
  layout?: LayoutContext;
  rgRunner: RgRunner;
};

type RuntimeRetirement = {
  step: RetireStep;
  completion: Promise<void>;
};

type RuntimeEntry = {
  /** The NOT_READY context: a router whose index reads refuse. */
  context: ManagedToolContext;
  generation: GenerationClock;
  shared: SharedRouterState;
  snapshots: Map<string, SnapshotRuntime>;
  refCount: number;
  lastUsedAt: number;
  idleTimer?: NodeJS.Timeout;
  /** Set once `shutdown()` has retired this entry; undefined while active. */
  stoppedAt?: number;
  retiring?: RuntimeRetirement;
  /**
   * Best-effort: a degraded/unopened lease store must never block runtime
   * creation, so a failed acquire simply leaves this undefined and the repo
   * stays invisible to `activeRuntimeCount()`/janitor protection.
   */
  runtimeLease?: LeaseHandle;
  ownership?: RepoOwnershipLease;
  /** Last cache-meta stamp (refreshResource): it does synchronous file I/O. */
  cacheTouch?: { at: number; ownerToken?: string };
};

/** false disables the index in isolated tests. */
export type IndexOwnerSource = false | (() => Promise<IndexOwner>);

type RuntimeManagerOptions = {
  idleTtlMs: number;
  freememPressureBytes: number;
  pressureIntervalMs: number;
  freemem?: () => number;
  requestTimeoutMs: number;
  maxRetainedStoppedRepos: number;
  /**
   * Live runtime entries (each with a tracker, an FSEvents helper and its census in memory) kept at
   * most; above it the least recently used idle, unpinned entry retires (JAVA_LSP_MAX_RUNTIME_ENTRIES).
   * Pinned and in-use entries are never retired for it, so the count can exceed it while they are.
   */
  maxRuntimeEntries: number;
  /** Pin roots keep their index runtime while idle. */
  isProtectedRepo?: (repoRoot: string) => boolean;
  worktreeIdle?: IndexOwnerOptions["worktreeIdle"];
  index?: IndexOwnerSource;
};

/**
 * The daemon's one owner over `<owner cache root>/mac1`; the launcher's lock is checked before every
 * binding write. Without the launcher there is no lock, so there is no GC cycle either.
 */
export function defaultIndexOwner(overrides: Partial<IndexOwnerOptions> = {}): () => Promise<IndexOwner> {
  const faultAt = faultBarrier();
  // Isolated validation only: a short GC cycle, so convergence within two cycles is observable.
  const gcCycleMs = process.env.JAVA_LSP_ISOLATED_VALIDATION === "1" && process.env.JAVA_LSP_GC_CYCLE_MS
    ? positiveInteger(process.env.JAVA_LSP_GC_CYCLE_MS, 0) || undefined : undefined;
  const owned = ownerCacheRoot() !== undefined;
  const onEvent = worktreeOwnerTelemetrySink();
  return () => IndexOwner.open({ cacheRoot: ownerCacheRoot() ?? repoCacheBase(), assertOwner: () => assertOwnerLock(), gc: owned,
    ...(faultAt ? { faultAt } : {}), ...(gcCycleMs ? { gcCycleMs } : {}), ...(onEvent ? { onEvent } : {}), ...overrides });
}

export class RepoRuntimeManager {
  private readonly runtimes = new Map<string, RuntimeEntry>();
  private readonly creating = new Map<string, Promise<RuntimeEntry>>();
  private readonly runtimeLeaseCleanups = new Set<Promise<void>>();
  private readonly creationStop = new AbortController();
  private readonly ownership: RuntimeOwnership;
  private readonly options: RuntimeManagerOptions;
  private readonly defaults: ResourceDefaults;

  private leaseReady?: Promise<void>;
  private leaseInitError?: string;
  private pressureTimer?: NodeJS.Timeout;
  private relievingPressure = false;
  private owner?: IndexOwner;
  private ownerPromise?: Promise<IndexOwner | undefined>;
  private ownerError?: string;
  private unsubscribePublish?: () => void;

  constructor(
    private readonly resolver: Pick<RepoResolver, "resolve">,
    options: Partial<RuntimeManagerOptions> = {},
    private readonly runtimeFactory: (resolved: ResolvedRepo, shared: SharedRouterState) => ManagedToolContext = createRuntime,
    ownership?: RepoOwnershipProvider,
    private readonly leases: CrossProcessLeaseStore = createDefaultLeaseStore()
  ) {
    // Each concurrent creation can wait on this signal until its current stage settles.
    setMaxListeners(0, this.creationStop.signal);
    this.ownership = new RuntimeOwnership(ownership,
      lockPath => [...this.runtimes.values()].some(entry => entry.ownership?.lockPath === lockPath));
    this.defaults = resourceDefaults();
    this.options = {
      idleTtlMs: positiveInteger(process.env.JAVA_LSP_IDLE_TTL_MS, this.defaults.idleTtlMs),
      freememPressureBytes: positiveInteger(
        process.env.JAVA_LSP_FREEMEM_PRESSURE_BYTES,
        DEFAULT_FREEMEM_PRESSURE_BYTES
      ),
      pressureIntervalMs: positiveInteger(
        process.env.JAVA_LSP_FREEMEM_PRESSURE_INTERVAL_MS,
        process.env.JAVA_LSP_ISOLATED_VALIDATION === "1" ? 0 : 5000
      ),
      requestTimeoutMs: 120000,
      maxRetainedStoppedRepos: 2,
      maxRuntimeEntries: positiveInteger(process.env.JAVA_LSP_MAX_RUNTIME_ENTRIES, DEFAULT_MAX_RUNTIME_ENTRIES),
      ...options
    };
    this.startPressureWatch();
  }

  /** Open the shared lease store once per process. Static reads remain available if it degrades. */
  initialize(): Promise<void> {
    return this.leaseReady ??= this.leases.open({ sweepSlots: 1 }).catch(error => {
      // Runtime leases protect the janitor; failure does not make a static snapshot unreadable.
      this.leaseInitError = error instanceof Error ? error.message : String(error);
      console.error(`[codex-java-lsp] cross-process lease store degraded: ${this.leaseInitError}`);
    });
  }

  async leaseStatus(): Promise<CrossProcessLeaseStatus & { initError?: string }> {
    const status = await this.leases.status();
    return { ...status, initError: this.leaseInitError };
  }

  /** The index owner, opened once. A failed open leaves the index NOT_READY with the reason on status. */
  private indexOwner(): Promise<IndexOwner | undefined> {
    this.assertAcceptingRuntimes();
    if (this.options.index === false) return Promise.resolve(undefined);
    if (this.ownerPromise) return this.ownerPromise;
    let admitted = false;
    const source = this.options.index ?? defaultIndexOwner({
      admitted: () => admitted,
      restored: () => {
        assertOwnerLock();
        admitted = true;
      },
      worktreeIdle: this.options.worktreeIdle
    });
    return this.ownerPromise ??= source().then(owner => {
      this.owner = owner;
      if (!this.shuttingDown) this.unsubscribePublish = owner.onPublished(event => this.onPublished(event));
      return owner;
    }, error => {
      this.ownerError = error instanceof Error ? error.message : String(error);
      console.error(`[codex-java-lsp] index owner unavailable: ${this.ownerError}`);
      return undefined;
    });
  }

  /** The owner if it is already open; never opens it (status-only). */
  openedOwner(): Promise<IndexOwner | undefined> {
    return this.ownerPromise ?? Promise.resolve(undefined);
  }

  async contextFor(selector: RepoSelector): Promise<ManagedToolContext> {
    const resolved = await this.resolver.resolve(selector);
    const entry = await this.getOrCreate(resolved, undefined, true);
    this.refreshResource(entry);
    return this.standaloneContext(entry, resolved);
  }

  private async standaloneContext(entry: RuntimeEntry, resolved: ResolvedRepo, checkRequest?: () => void): Promise<ManagedToolContext> {
    if (entry.shared.layout?.layoutProfile === resolved.layoutProfile) return entry.context;
    const layout = await probeLayoutOffThread(resolved.repoRoot, resolved.layoutProfile);
    checkRequest?.();
    if (entry.shared.layout?.layoutProfile === resolved.layoutProfile) return entry.context;
    const context = this.runtimeFactory(resolved, { ...entry.shared, layout });
    context.resource = entry.context.resource;
    const previous = entry.context;
    if (previous.layoutProfile !== resolved.layoutProfile || entry.retiring || entry.stoppedAt !== undefined || this.shuttingDown) return context;
    entry.shared.layout = layout;
    entry.context = context;
    previous.router.dispose();
    return context;
  }

  /**
   * Start a pinned repo's workspace and wait until it has its own verified binding (or the per-repo
   * budget expires). The next pin waits for this prewarm, so cold
   * full builds queue in the scheduler instead of all capturing at once.
   */
  async prewarmRepo(selector: RepoSelector, expectedWorkspaceId?: string, attempt?: WorktreePrewarmAttempt): Promise<void> {
    if (expectedWorkspaceId) return this.prewarmLinkedWorktree(selector, expectedWorkspaceId, attempt);
    const resolved = await this.resolver.resolve(selector);
    if (!resolved.pinned) return;
    let entry = await this.getOrCreate(resolved);
    while (entry.retiring || entry.stoppedAt !== undefined) entry = await this.getOrCreate(resolved);
    this.refreshResource(entry);
    entry.refCount += 1;
    try {
      const owner = await this.indexOwner();
      if (!owner) return;
      const budget = DeadlineBudget.fromTimeout(PREWARM_INDEX_MS);
      const workspace = await budget.race("prewarm.create", owner.workspace(entry.context.repoRoot));
      while (!this.shuttingDown && !owner.store.binding(workspace.workspaceId) && !budget.expired()) {
        await new Promise(resolve => setTimeout(resolve, Math.min(PREWARM_POLL_MS, budget.remainingMs())));
      }
    } catch (error) {
      console.error("[codex-java-lsp] repo prewarm index wait failed", error);
    } finally {
      entry.refCount = Math.max(0, entry.refCount - 1);
      this.scheduleIdleShutdown(entry);
    }
  }

  private async prewarmLinkedWorktree(selector: RepoSelector, workspaceId: string, attempt?: WorktreePrewarmAttempt): Promise<void> {
    const skip = (reason: WorktreeAdmissionRejection) => {
      attempt?.record({ type: "worktree-admission", outcome: "skipped", reason });
    };
    let heldEntry: RuntimeEntry | undefined;
    let admitted = false;
    let trackerEpoch: string | undefined;
    try {
      const resolved = await this.resolver.resolve(selector, { refreshWorktree: true });
      const root = resolved.repoRoot;
      if (root !== selector.repoRoot || !resolved.worktree.isLinkedWorktree || resolved.pinned) return skip("ineligible-repo");
      const runtimeGate = await this.worktreeRuntimeGate(root, workspaceId, Boolean(attempt?.inherit));
      const blocked = attempt?.blocked() ?? runtimeGate;
      if (blocked) return skip(blocked);
      const entry = await this.getOrCreate(resolved);
      if (entry.retiring || entry.stoppedAt !== undefined) return skip("runtime-busy");
      entry.refCount += 1;
      heldEntry = entry;
      const owner = await this.indexOwner();
      if (!owner) return skip("owner-unavailable");
      const interrupted = this.worktreeOwnerGate(owner, entry, attempt);
      if (interrupted) return skip(interrupted);
      admitted = true;
      attempt?.record({ type: "worktree-admission", outcome: "admitted" });
      const workspace = await owner.workspace(root, workspaceId, attempt?.inherit);
      attempt?.started?.(Boolean(workspace.tracker.inheritedSnapshot));
      trackerEpoch = workspace.trackerEpoch;
      await workspace.firstRoundSettled();
      const outcome = this.worktreeOutcome(owner, workspace, attempt);
      attempt?.record({ type: "worktree-prewarm-settled", outcome, trackerEpoch });
    } catch (error) {
      const terminal = terminalErrorCode(error);
      const reason = terminal === "CANCELLED" ? "cancelled" : terminal === "DEADLINE_EXCEEDED" ? "deadline" : "failed";
      if (admitted) attempt?.record({ type: "worktree-prewarm-settled", outcome: reason, trackerEpoch });
      else skip(reason);
      rethrowIfTerminal(error);
      // A rejected speculative attempt leaves preparation to the first query.
      console.error("[codex-java-lsp] worktree prewarm failed");
    } finally {
      if (heldEntry) {
        heldEntry.refCount = Math.max(0, heldEntry.refCount - 1);
        this.scheduleIdleShutdown(heldEntry, !heldEntry.cacheTouch);
      }
    }
  }

  private worktreeOutcome(owner: IndexOwner, workspace: Awaited<ReturnType<IndexOwner["workspace"]>>, attempt?: WorktreePrewarmAttempt) {
    if (this.shuttingDown || attempt?.blocked() === "not-ready") return "cancelled";
    if (workspace.status().lastRound?.outcome === "failed") return "failed";
    return owner.store.binding(workspace.workspaceId) ? "binding-present" : "unbound";
  }

  private async worktreeRuntimeGate(root: string, workspaceId: string, managed: boolean): Promise<WorktreeAdmissionRejection | undefined> {
    const previous = (await this.openedOwner())?.peek(root);
    if (previous && !previous.reusable() && previous.workspaceId !== workspaceId) {
      const entry = this.runtimes.get(root);
      if (entry && !entry.retiring && entry.refCount === 0) await this.retireIdleEntry(entry);
    }
    const existing = this.runtimes.get(root);
    if (this.shuttingDown) return "not-ready";
    if ((existing && existing.stoppedAt === undefined) || this.creating.has(root)) return "runtime-busy";
    if (!managed && (this.creating.size || [...this.runtimes.values()].some(entry => entry.refCount > 0))) return "runtime-busy";
    if (this.retainedRepoRoots().size >= this.options.maxRuntimeEntries) return "runtime-capacity";
  }

  private worktreeOwnerGate(owner: IndexOwner, entry: RuntimeEntry, attempt?: WorktreePrewarmAttempt): WorktreeAdmissionRejection | undefined {
    // Acquiring ownership or opening the owner can yield to a foreground request.
    const blocked = attempt?.blocked();
    if (blocked) return blocked;
    if (this.shuttingDown) return "not-ready";
    if (owner.peek(entry.context.repoRoot)) return "runtime-busy";
    if (attempt?.inherit) return;
    if (this.creating.size ||
        [...this.runtimes.values()].some(runtime => runtime.refCount > (runtime === entry ? 1 : 0))) return "runtime-busy";
    const scheduler = owner.scheduler.status();
    if (scheduler.queued || scheduler.builders) return "builder-busy";
  }

  async withContext<T>(
    selector: RepoSelector,
    handler: (context: ManagedToolContext, request: RequestContext) => Promise<T>,
    options: { observeStaticRead?: boolean; requestOptions?: RequestOptionsInput; signal?: AbortSignal } = {}
  ): Promise<T> {
    const requestOptions = options.requestOptions;
    const budget = createRequestBudget(requestOptions);
    noteTelemetryRequest({ scope: "repo", stage: "runtime.repo-resolve" });
    const resolved = await budget.race("runtime.repo-resolve", this.resolver.resolve(selector));
    noteTelemetryRepoHash(resolved.repoHash);
    noteTelemetryRequest({ stage: "runtime.context" });
    let entry = await this.getOrCreate(resolved, budget, false, options.signal);
    while (entry.retiring || entry.stoppedAt !== undefined) entry = await this.getOrCreate(resolved, budget, false, options.signal);
    this.refreshResource(entry);
    entry.refCount += 1;
    this.clearIdleTimers(entry);
    try {
      noteTelemetryRequest({ stage: "runtime.index-owner" });
      const owner = await budget.race("runtime.index-owner", this.indexOwner());
      return await this.withView(entry, owner, budget, options.signal, resolved, async (context, view) => {
        const request = this.requestContextFor(entry, view, requestOptions, budget, options.signal);
        return handler(context, request);
      }, options.observeStaticRead);
    } finally {
      entry.refCount = Math.max(0, entry.refCount - 1);
      entry.lastUsedAt = Date.now();
      this.scheduleIdleShutdown(entry);
    }
  }

  /**
   * Status without start (contract §2.6): reads memory only. An unknown repo gets no entry, no
   * workspace, no scan and no build; a known one reports its current labels without preparing.
   */
  async statusOnly<T>(
    selector: RepoSelector,
    handler: (state: MemoryIndexState) => Promise<T>,
    options: { deadlineMs?: number; signal?: AbortSignal } = {}
  ): Promise<T> {
    const budget = createRequestBudget({ mode: "balanced", semanticPolicy: "auto", deadlineMs: options.deadlineMs });
    noteTelemetryRequest({ scope: "repo", stage: "status.resolve" });
    const resolved = await budget.race("status.resolve", this.resolver.resolve(selector));
    noteTelemetryRepoHash(resolved.repoHash);
    noteTelemetryRequest({ stage: "status.view" });
    const entry = this.runtimes.get(resolved.repoRoot);
    const owner = await this.openedOwner();
    return readMemoryIndexStatus({ resolved, entry, owner, budget, signal: options.signal, resource: this.resourceStatus(),
      unavailable: this.ownerError ?? (this.options.index === false ? "Static index is disabled." : undefined) }, handler);
  }

  retainedRepoRoots(): Set<string> {
    return new Set(
      [...this.runtimes.entries()]
        .filter(([, entry]) => entry.stoppedAt === undefined)
        .map(([repoRoot]) => repoRoot)
    );
  }

  /** One view for the whole request; the handler sees the context of the snapshot it holds. */
  private async withView<T>(
    entry: RuntimeEntry,
    owner: IndexOwner | undefined,
    budget: DeadlineBudget,
    signal: AbortSignal | undefined,
    resolved: ResolvedRepo,
    handler: (context: ManagedToolContext, view: RequestView | undefined) => Promise<T>,
    observeStaticRead?: boolean
  ): Promise<T> {
    if (!owner) {
      const checkRequest = () => assertRequestOpen(budget, signal);
      checkRequest();
      const context = await budget.race("runtime.layout", this.standaloneContext(entry, resolved, checkRequest));
      checkRequest();
      noteTelemetryRequest({ stage: "request.handler", handlerRemainingMs: budget.remainingMs() });
      return handler({ ...context, indexView: { state: "NOT_READY" },
        indexPreparation: describeIndexPreparation(undefined, this.ownerError ?? "Static index is unavailable.") }, undefined);
    }
    return withRequestView({
      owner, budget, signal, resolve: async () => entry.context.repoRoot,
      handler: async view => {
        const workspace = owner.peek(entry.context.repoRoot);
        const tracker = workspace?.workspaceId === view.labels.workspaceId ? workspace?.tracker : undefined;
        const trackedLayout = tracker?.latestLayout();
        const layoutProfile = resolved.layoutProfile;
        const runtime = await this.snapshotRuntime(entry, view, layoutProfile);
        if (!runtime) {
          assertRequestOpen(budget, signal, view);
          const quarantine = summarizeQuarantine(
            (workspace ? owner.store?.quarantineOf?.(workspace.workspaceId) : undefined)
            ?? owner.store?.quarantineForRoot?.(entry.context.repoRoot)
          );
          return handler({ ...entry.context, layoutProfile, layout: entry.shared.layout, indexView: view.labels,
            ...(view.labels.state === "NOT_READY" ? { indexPreparation: describeIndexPreparation(workspace?.status(), undefined, quarantine) } : {}) }, view);
        }
        runtime.lastUsedAt = Date.now();
        try {
          assertRequestOpen(budget, signal, view);
          const context: ManagedToolContext = { ...entry.context, indexView: view.labels, javaIndexClient: runtime.javaIndexClient, javaIndex: runtime.javaIndex, router: runtime.router,
            layoutProfile, layout: trackedLayout?.layoutProfile === layoutProfile ? trackedLayout : runtime.layout };
          // Reads that carry no explicit options still run under this request's deadline and signal.
          let observed = false;
          const workspaceId = view.labels.workspaceId;
          const onStaticRead = observeStaticRead && owner.options.worktreeIdle && workspaceId ? () => {
            if (observed || view.closed || budget.expired() || signal?.aborted) return;
            observed = true;
            owner.noteStaticRead(workspaceId);
          } : undefined;
          const options = { budget, signal, onStaticRead };
          return await withRequestDefaults(options, () => runtime.javaIndex.withRequestOptions(options, () => handler(context, view)));
        } finally {
          runtime.users -= 1;
          if (runtime.users === 0 && entry.snapshots.get(runtime.snapshotId) !== runtime) runtime.router.dispose();
          this.trimSnapshotRuntimes(entry);
        }
      }
    });
  }

  private async snapshotRuntime(entry: RuntimeEntry, view: RequestView, layoutProfile: string): Promise<SnapshotRuntime | undefined> {
    const snapshotId = view.snapshotId;
    if (!snapshotId) return undefined;
    const workspaceId = view.labels.workspaceId;
    const currentLayout = () => confirmedWorkspaceLayout(view, view.owner.peek(view.canonicalRoot));
    const roundLayout = currentLayout();
    const verifiedLayout = roundLayout?.layoutProfile === layoutProfile ? roundLayout : undefined;
    const matches = (runtime: SnapshotRuntime): boolean =>
      runtime.workspaceId === workspaceId && runtime.layout.layoutProfile === layoutProfile &&
      (verifiedLayout ? verifiedLayout === runtime.layout || isDeepStrictEqual(verifiedLayout, runtime.layout)
        : view.labels.state !== "FRESH" || (roundLayout !== undefined && runtime.layoutRound === roundLayout));
    const existing = entry.snapshots.get(snapshotId);
    if (existing && matches(existing)) {
      existing.users += 1;
      return existing;
    }
    const status = snapshotIndexStatus(await view.snapshotStatus(), snapshotId);
    assertRequestOpen(view.budget, view.signal, view);
    const shared = entry.shared;
    const layout = verifiedLayout ?? await probeLayoutOffThread(entry.context.repoRoot, layoutProfile);
    const javaIndexClient = new SnapshotJavaIndexClient(view.owner, snapshotId, entry.context.repoRoot, status, layout);
    const javaIndex = new RouterJavaIndex(entry.context.repoRoot, javaIndexClient, {}, layout);
    await javaIndex.open(status.indexedGeneration);
    assertRequestOpen(view.budget, view.signal, view);
    const layoutRound = currentLayout() === roundLayout ? roundLayout : undefined;
    const raced = entry.snapshots.get(snapshotId);
    if (raced && matches(raced)) {
      raced.users += 1;
      return raced;
    }
    const router = new AgentRouter(entry.context.repoRoot, javaIndex, layout,
      resolveRoutingPolicy(entry.context.repoRoot), shared.rgRunner);
    const runtime: SnapshotRuntime = { snapshotId, workspaceId, layout, layoutRound, status, javaIndexClient, javaIndex, router, users: 1, lastUsedAt: Date.now() };
    entry.snapshots.set(snapshotId, runtime);
    if (raced?.users === 0) raced.router.dispose();
    return runtime;
  }

  /** Keep runtimes in use plus the newest few; a dropped one only loses its caches. */
  private trimSnapshotRuntimes(entry: RuntimeEntry): void {
    const idle = [...entry.snapshots.values()].filter(runtime => runtime.users === 0)
      .sort((left, right) => right.status.indexedGeneration - left.status.indexedGeneration);
    for (const runtime of idle.slice(RETAINED_SNAPSHOT_RUNTIMES)) {
      entry.snapshots.delete(runtime.snapshotId);
      runtime.router.dispose();
    }
  }

  /**
   * The request's freshness comes from its one acquire: FRESH serves caches and confident
   * negatives (with complete coverage); STALE and NOT_READY answer from what they hold, uncached.
   */
  private requestContextFor(
    entry: RuntimeEntry,
    view: RequestView | undefined,
    requestOptions: RequestOptionsInput | undefined,
    budget: DeadlineBudget,
    signal?: AbortSignal
  ): RequestContext {
    const mode = requestOptions?.mode ?? "balanced";
    const semanticPolicy = requestOptions?.semanticPolicy ?? "auto";
    const state = view?.labels.state ?? "NOT_READY";
    const status = view?.snapshotId ? entry.snapshots.get(view.snapshotId)?.status : undefined;
    const fresh = state === "FRESH" && status !== undefined;
    const freshnessMode: RequestFreshnessMode = state === "FRESH" ? "NORMAL" : state === "STALE" ? "WATCHER_DEGRADED" : "WATCHER_NOT_READY";
    return createRequestContext({
      repoRoot: entry.context.repoRoot,
      repoHash: entry.context.repoHash,
      familyHash: entry.context.worktree?.familyHash,
      generation: status?.indexedGeneration ?? entry.generation.current(),
      freshnessMode,
      cacheReadAllowed: fresh,
      cacheWriteAllowed: fresh,
      negativeLookupAllowed: fresh && negativeLookupAllowed(status),
      indexOpenSource: status ? "own-snapshot" : undefined,
      mode,
      semanticPolicy,
      signal,
      budget
    });
  }

  /** A publish invalidates cached reads taken before the new workspace generation. */
  private onPublished(event: PublishEvent): void {
    const entry = this.runtimes.get(event.canonicalRoot);
    if (!entry || entry.stoppedAt !== undefined) return;
    const generation = entry.generation.rebaseAtLeast(Math.max(entry.generation.current() + 1, event.indexedGeneration));
    for (const runtime of entry.snapshots.values()) runtime.router.invalidateGeneration(generation);
    entry.context.router.invalidateGeneration(generation);
  }

  hasRuntime(repoRoot: string): boolean {
    return this.runtimes.has(repoRoot);
  }

  /** Memory-only owner state for status and tests. */
  async indexStatus(): Promise<ReturnType<IndexOwner["status"]> | { unavailable: string } | undefined> {
    const owner = await this.openedOwner();
    if (owner) return owner.status();
    return this.ownerError ? { unavailable: this.ownerError } : undefined;
  }

  activeRepos() {
    return [...this.runtimes.values()].map(entry => ({
      repoRoot: entry.context.repoRoot,
      repoHash: entry.context.repoHash,
      aliases: entry.context.aliases,
      refCount: entry.refCount,
      lastUsedAt: new Date(entry.lastUsedAt).toISOString()
    }));
  }

  resourceStatus(): NonNullable<ToolContext["resource"]> {
    return {
      machineMemoryGb: this.defaults.machineMemoryGb,
      logicalCpu: this.defaults.logicalCpu,
      idleTtlMs: this.options.idleTtlMs,
      maxRuntimeEntries: this.options.maxRuntimeEntries,
      activeRepos: this.runtimes.size,
      workspaceRetainedOnShutdown: true
    };
  }

  /** Retire a repo's tracker and caches. Its binding remains available for the next tracker to verify. */
  async shutdown(repoRoot: string): Promise<void> {
    const entry = this.runtimes.get(repoRoot);
    if (!entry) return;
    while (entry.retiring) await entry.retiring.completion;
    if (entry.stoppedAt !== undefined) return;
    return this.beginRetirement(entry, retirement => this.shutdownEntry(entry, retirement));
  }

  private beginRetirement(entry: RuntimeEntry, operation: (retirement: RuntimeRetirement) => Promise<void>): Promise<void> {
    if (entry.retiring) return entry.retiring.completion;
    // Publish one completion promise and its progress before the operation can run.
    const retirement: RuntimeRetirement = {
      step: "router-dispose",
      completion: Promise.resolve().then(() => operation(retirement)).finally(() => { entry.retiring = undefined; })
    };
    entry.retiring = retirement;
    return retirement.completion;
  }

  private async shutdownEntry(entry: RuntimeEntry, retirement: RuntimeRetirement, claimed?: Promise<void>): Promise<void> {
    this.clearIdleTimers(entry);
    if (claimed) {
      retirement.step = "workspace-stop";
      await claimed;
      retirement.step = "router-dispose";
    }
    entry.context.router.dispose();
    for (const runtime of entry.snapshots.values()) runtime.router.dispose();
    entry.snapshots.clear();
    if (!claimed) {
      retirement.step = "workspace-stop";
      const owner = await this.openedOwner();
      await owner?.retire(entry.context.repoRoot);
    }
    retirement.step = "lease-release";
    await entry.runtimeLease?.release();
    entry.runtimeLease = undefined;
    retirement.step = "cache-flush";
    if (entry.cacheTouch) {
      // Clear the PID fallback on a cache stamped by this runtime.
      touchRepoCache(entry.context.repoRoot, { ownerPid: undefined, ownerToken: undefined });
    } else if (!this.shuttingDown) {
      // An unused checkout has no request stamp. Do not create one or keep the janitor out.
      this.ownership.releaseEntry(entry);
    }
    entry.stoppedAt = Date.now();
    this.evictStoppedBeyondLimit();
  }

  private evictStoppedBeyondLimit(): void {
    if (this.shuttingDown) return; // shutdownAll owns the decision to release these handles.
    const stopped = [...this.runtimes.entries()]
      .filter((pair): pair is [string, RuntimeEntry & { stoppedAt: number }] => pair[1].stoppedAt !== undefined)
      .sort((left, right) => left[1].stoppedAt - right[1].stoppedAt);
    const excess = stopped.length - this.options.maxRetainedStoppedRepos;
    for (let index = 0; index < excess; index += 1) {
      const [repoRoot, entry] = stopped[index];
      this.removeStopped(repoRoot, entry);
    }
  }

  private removeStopped(repoRoot: string, entry: RuntimeEntry): void {
    this.runtimes.delete(repoRoot);
    this.ownership.releaseEntry(entry);
  }

  private stoppingOwner?: Promise<void>;

  /** Stop owner work even if a forced HTTP close cannot wait for tool handlers to return. */
  stopIndexOwner(): Promise<void> {
    this.shuttingDown = true;
    this.creationStop.abort(new JavaIntelligenceError("CANCELLED", "Runtime manager is shutting down"));
    this.stopPressureWatch();
    for (const entry of this.runtimes.values()) this.clearIdleTimers(entry);
    this.unsubscribePublish?.();
    this.unsubscribePublish = undefined;
    return this.stoppingOwner ??= this.openedOwner().then(owner => owner?.stop());
  }

  async shutdownAll(options: { releaseOwnership?: boolean } = {}): Promise<void> {
    await this.stopIndexOwner();
    await this.drainCreations();
    const results = await Promise.allSettled([...this.runtimes.values()].map(async entry => {
      await entry.retiring?.completion;
      entry.context.router.dispose();
      for (const runtime of entry.snapshots.values()) runtime.router.dispose();
      entry.snapshots.clear();
      try {
        await entry.runtimeLease?.release();
        entry.runtimeLease = undefined;
        if (entry.cacheTouch) touchRepoCache(entry.context.repoRoot, { ownerPid: undefined, ownerToken: undefined });
      } finally {
        if (options.releaseOwnership !== false) this.ownership.releaseEntry(entry);
      }
    }));
    const errors = results.flatMap(result => result.status === "rejected" ? [result.reason] : []);
    if (errors.length > 0) throw new AggregateError(errors, "Failed to close repository runtimes.");
  }

  private async drainCreations(): Promise<void> {
    // A cancelled creation can enqueue cleanup for an acquisition still running underneath.
    const drained = Promise.allSettled(this.creating.values()).then(() =>
      Promise.allSettled([...this.runtimeLeaseCleanups, this.ownership.drain()]));
    try {
      await DeadlineBudget.fromTimeout(SHUTDOWN_CREATION_DRAIN_MS).race("runtime.shutdown.creation", drained);
    } catch (error) {
      // A silent provider must not hold shutdown open. Its late result still has cleanup attached.
      if (terminalErrorCode(error) !== "DEADLINE_EXCEEDED") throw error;
    }
  }

  private releaseLateRuntimeLease(acquiring: Promise<LeaseHandle | undefined>): void {
    const cleanup = acquiring.then(handle => handle?.release()).catch(() => {
      // Best-effort release after the creation wait has already failed.
    }).finally(() => { this.runtimeLeaseCleanups.delete(cleanup); });
    this.runtimeLeaseCleanups.add(cleanup);
  }

  /** Singleflight so two concurrent requests share one runtime entry. */
  private async getOrCreate(resolved: ResolvedRepo, budget?: DeadlineBudget, standalone = false, signal?: AbortSignal): Promise<RuntimeEntry> {
    this.assertAcceptingRuntimes();
    const existing = this.runtimes.get(resolved.repoRoot);
    if (existing) {
      const retirement = existing.retiring;
      if (retirement) {
        const endWait = beginRetireWait(() => retirement.step);
        let succeeded = false;
        try {
          const pending = retirement.completion.catch(() => undefined);
          if (budget) await waitForSharedOperation(pending, budget, signal, "runtime.retire");
          else await pending;
          succeeded = true;
        } finally {
          endWait(succeeded);
        }
        return this.getOrCreate(resolved, budget, standalone, signal);
      }
      if (existing.stoppedAt === undefined) {
        existing.context.aliases = resolved.aliases;
        existing.context.rootSource = resolved.rootSource;
        if (existing.context.layoutProfile !== resolved.layoutProfile) {
          existing.shared.layout = undefined;
          existing.context.layoutProfile = resolved.layoutProfile;
        }
        existing.context.worktree = resolved.worktree;
        existing.context.pinned = resolved.pinned;
        return existing;
      }
      // A retired placeholder's index runtimes are gone; a new entry starts a new tracker.
      this.removeStopped(resolved.repoRoot, existing);
    }
    const pending = this.creating.get(resolved.repoRoot);
    if (pending) return budget ? budget.race("runtime.create", pending) : pending;
    const started = this.createEntry(resolved, DeadlineBudget.fromTimeout(this.options.requestTimeoutMs), standalone);
    this.creating.set(resolved.repoRoot, started);
    started.finally(() => {
      if (this.creating.get(resolved.repoRoot) === started) this.creating.delete(resolved.repoRoot);
    }).catch(() => undefined);
    return budget ? budget.race("runtime.create", started) : started;
  }

  private assertAcceptingRuntimes(): void {
    if (this.shuttingDown) {
      throw new JavaIntelligenceError("CANCELLED", "Runtime manager is shutting down");
    }
  }

  private async createEntry(resolved: ResolvedRepo, budget: DeadlineBudget, standalone: boolean): Promise<RuntimeEntry> {
    const signal = this.creationStop.signal;
    const ownership = await this.ownership.acquire(resolved.repoRoot, budget, signal);
    let context: ManagedToolContext | undefined;
    let acquiringRuntimeLease: Promise<LeaseHandle | undefined> | undefined;
    let runtimeLease: LeaseHandle | undefined;
    let entry: RuntimeEntry;
    try {
      this.assertAcceptingRuntimes();
      const shared: SharedRouterState = {
        // The default owner workspace will fence and probe before serving a fresh snapshot.
        layout: standalone || this.options.index === false
          ? await waitForRuntimeCreation(probeLayoutOffThread(resolved.repoRoot, resolved.layoutProfile), budget, "runtime.layout", signal)
          : undefined,
        rgRunner: new RgRunner()
      };
      this.assertAcceptingRuntimes();
      context = this.runtimeFactory(resolved, shared);
      acquiringRuntimeLease = this.leases.acquireRuntime(resolved.worktree).catch(error => {
        rethrowIfTerminal(error);
        // A degraded lease store can leave this runtime without janitor protection.
        return undefined;
      });
      runtimeLease = await waitForRuntimeCreation(acquiringRuntimeLease, budget, "runtime.lease", signal);
      this.assertAcceptingRuntimes();
      entry = {
        context, generation: new GenerationClock(), shared, snapshots: new Map(), refCount: 0,
        lastUsedAt: Date.now(), runtimeLease, ownership
      };
      this.runtimes.set(resolved.repoRoot, entry);
    } catch (error) {
      // Not registered yet, so shutdownAll cannot reach what was taken here.
      try {
        if (!runtimeLease && acquiringRuntimeLease) {
          this.releaseLateRuntimeLease(acquiringRuntimeLease);
        }
        context?.router.dispose();
      } finally {
        this.ownership.releaseUnregistered(ownership);
        await runtimeLease?.release().catch(() => undefined);
      }
      throw error;
    }
    this.retireOverflow(entry);
    return entry;
  }

  /** Above maxRuntimeEntries live entries: retire the least recently used idle, unpinned one (never `created`). */
  private retireOverflow(created: RuntimeEntry): void {
    if (this.shuttingDown) return;
    const live = [...this.runtimes.values()].filter(entry => entry.stoppedAt === undefined && !entry.retiring).length;
    if (live <= this.options.maxRuntimeEntries) return;
    void this.retireOldestIdle(created);
  }

  private retireOldestIdle(exclude?: RuntimeEntry): Promise<void> | undefined {
    const entries = [...this.runtimes.values()].sort((left, right) => left.lastUsedAt - right.lastUsedAt);
    for (const entry of entries) {
      if (entry === exclude) continue;
      const claimed = this.retireIdleEntry(entry);
      if (claimed) return claimed;
    }
    return undefined;
  }

  private refreshResource(entry: RuntimeEntry): void {
    entry.context.resource = this.resourceStatus();
    // The metadata read/write runs synchronously on the owner's event loop:
    // once per interval per runtime, not once per request.
    const ownerToken = entry.runtimeLease?.owner.ownerToken;
    const now = Date.now();
    if (entry.cacheTouch && entry.cacheTouch.ownerToken === ownerToken && now - entry.cacheTouch.at < CACHE_TOUCH_INTERVAL_MS) return;
    entry.cacheTouch = { at: now, ownerToken };
    // The multi-process janitor's authoritative signal (Task 12c) is the
    // runtime lease itself. Stamp lastRequestAt only while using this runtime.
    touchRepoCache(entry.context.repoRoot, {
      repoHash: entry.context.repoHash,
      familyHash: entry.context.worktree?.familyHash,
      ownerPid: process.pid,
      ownerToken,
      touchLastRequest: true
    });
  }

  private clearIdleTimers(entry: RuntimeEntry): void {
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = undefined;
    }
  }

  private scheduleIdleShutdown(entry: RuntimeEntry, speculative = false): void {
    this.clearIdleTimers(entry);
    if (this.shuttingDown || entry.refCount !== 0 || entry.stoppedAt !== undefined) return;
    // An overflow left while every entry was in use is settled when one goes idle.
    this.retireOverflow(entry);
    // An unused checkout gets a short handoff window, never a periodic ten-minute rehash.
    const ttl = speculative ? Math.min(this.options.idleTtlMs || 60_000, 60_000) : this.options.idleTtlMs;
    if (ttl > 0) this.armIdleTimer(entry, ttl);
  }

  private armIdleTimer(entry: RuntimeEntry, ttl: number): void {
    entry.idleTimer = setTimeout(() => {
      entry.idleTimer = undefined;
      if (!this.canRetire(entry)) return;
      if (!this.retireIdleEntry(entry, ttl)) this.armIdleTimer(entry, ttl);
    }, ttl);
    entry.idleTimer.unref?.();
  }

  /** Set by shutdownAll: no overflow retirement races the shutdown's own stops. */
  private shuttingDown = false;

  private canRetire(entry: RuntimeEntry): boolean {
    return !this.shuttingDown && !entry.retiring && entry.refCount === 0 && entry.stoppedAt === undefined
      && this.runtimes.get(entry.context.repoRoot) === entry && !this.options.isProtectedRepo?.(entry.context.repoRoot);
  }

  private retireIdleEntry(entry: RuntimeEntry, ttl = this.options.idleTtlMs): Promise<void> | undefined {
    if (!this.canRetire(entry)) return;
    // An unresolved open can still install a tracker. Never wait for it on an automatic path.
    if (this.ownerPromise && !this.owner && this.ownerError === undefined) return;
    const claimed = this.owner?.tryRetireIdle(entry.context.repoRoot);
    if (this.owner && !claimed) return;
    this.clearIdleTimers(entry);
    return this.beginRetirement(entry, async retirement => {
      try {
        await this.shutdownEntry(entry, retirement, claimed);
      } catch (error) { // Timer-triggered retirement logs failures without rejecting the event loop.
        console.error(`[codex-java-lsp] idle runtime retirement failed for ${entry.context.repoRoot}`, error);
        if (!this.shuttingDown && ttl > 0) this.armIdleTimer(entry, ttl);
      }
    });
  }

  private startPressureWatch(): void {
    if (this.pressureTimer || this.options.pressureIntervalMs <= 0) return;
    this.pressureTimer = setInterval(() => {
      void this.maybeRelieveMemoryPressure();
    }, this.options.pressureIntervalMs);
    this.pressureTimer.unref?.();
  }

  private stopPressureWatch(): void {
    if (!this.pressureTimer) return;
    clearInterval(this.pressureTimer);
    this.pressureTimer = undefined;
  }

  private async maybeRelieveMemoryPressure(): Promise<void> {
    if (this.relievingPressure) return;
    const freemem = this.options.freemem ?? os.freemem;
    if (freemem() >= this.options.freememPressureBytes) return;
    this.relievingPressure = true;
    try {
      await this.retireOldestIdle();
    } finally {
      this.relievingPressure = false;
    }
  }
}

function assertRequestOpen(budget: DeadlineBudget, signal?: AbortSignal, view?: RequestView): void {
  budget.throwIfExpired("runtime.layout");
  if (signal?.aborted || view?.closed) throw new JavaIntelligenceError("CANCELLED", "Request closed during runtime.layout");
}

/** Confident negatives need a complete snapshot: every source and resource root COMPLETE with no failed or recovered files. */
function negativeLookupAllowed(status: JavaIndexStatus): boolean {
  if (status.state !== "READY" || status.lastError !== undefined || status.coverage.length === 0) return false;
  const generation = status.indexedGeneration;
  return status.coverage.every(entry => entry.generation === generation && entry.state === "COMPLETE"
      && entry.failedFiles === 0 && entry.recoveredFiles === 0)
    && (status.resourceCoverage ?? []).every(entry => entry.generation === generation && entry.state === "COMPLETE" && entry.failedFiles === 0);
}

function createRuntime(
  resolved: ResolvedRepo,
  shared: SharedRouterState
): ManagedToolContext {
  // Until a request holds a verified snapshot, every index read refuses (NOT_READY, never a sibling).
  const layout: LayoutContext = shared.layout ?? {
    layout: "flat-layers", layoutProfile: resolved.layoutProfile, sourceRoots: [], resourceRoots: [], broadRoots: [], moduleBases: []
  };
  const javaIndexClient = new NotReadyJavaIndexClient();
  const javaIndex = new RouterJavaIndex(resolved.repoRoot, javaIndexClient, {}, layout);
  const router = new AgentRouter(resolved.repoRoot, javaIndex, layout,
    resolveRoutingPolicy(resolved.repoRoot), shared.rgRunner);
  return {
    repoRoot: resolved.repoRoot,
    rootSource: resolved.rootSource,
    repoHash: resolved.repoHash,
    aliases: resolved.aliases,
    layoutProfile: resolved.layoutProfile,
    layout: shared.layout,
    pinned: resolved.pinned,
    worktree: resolved.worktree,
    router,
    javaIndex,
    javaIndexClient
  };
}

function createDefaultLeaseStore(): CrossProcessLeaseStore {
  return new FileCrossProcessLeaseStore(path.join(repoCacheBase(), "leases"), defaultLeaseClockDeps());
}
