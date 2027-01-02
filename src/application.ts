// input: Process-level Java LSP dependencies and MCP tool requests.
// output: One shared application lifecycle across protocol server instances.
// pos: Transport-neutral owner of aliases, repo resolution, runtimes, drain, and shutdown.
import { CheckoutAuthority } from "./worktree-inheritance.js";
import { AliasRegistry } from "./alias-registry.js";
import { worktreeOwnerTelemetrySink } from "./telemetry/worktree-telemetry.js";
import { registeredWorktree, type WorktreeNotice } from "./worktree-prewarm.js";
import type { WorktreeCheckoutEvent, WorktreeNoticeRejection, WorktreePrewarmEvent, WorktreePrewarmRecord } from "./worktree-prewarm-telemetry.js";
import { RepoResolver, type RepoResolverOptions } from "./repo-resolver.js";
import { RepoRuntimeManager, type IndexOwnerSource } from "./repo-runtime-manager.js";
import { RepoOwnershipManager, type RepoOwnershipProvider, type RepoOwnerTransport } from "./repo-ownership-lease.js";
import { canonicalPath, repoHash } from "./path-utils.js";
import {
  cleanupStaleWorktreeCachesAsync,
  type WorktreeCacheCleanupOptions,
  type WorktreeCacheCleanupResult
} from "./worktree-cache-cleanup.js";
import { DeadlineBudget } from "./runtime/deadline-budget.js";
import { WORKTREE_IDLE_MS } from "./java-index/snapshot/worktree-idle.js";


export type JavaLspApplicationState = "created" | "ready" | "draining" | "closed";

export type JavaLspApplicationCloseOptions = {
  releaseOwnership?: boolean;
};

export type JavaLspApplicationOptions = {
  transportMode?: RepoOwnerTransport;
  registry?: AliasRegistry;
  resolver?: RepoResolver;
  runtimes?: RepoRuntimeManager;
  projectsConfigPath?: string;
  resolverOptions?: RepoResolverOptions;
  ownership?: RepoOwnershipProvider;
  cleanup?: (options: WorktreeCacheCleanupOptions) => WorktreeCacheCleanupResult | Promise<WorktreeCacheCleanupResult>;
  cacheJanitorIntervalMs?: number;
  /** The index owner source for the default runtime manager (false disables the index for isolated tests). */
  index?: IndexOwnerSource;
  onWorktreePrewarmEvent?: (event: WorktreePrewarmEvent) => void;
  onWorktreeCheckoutEvent?: (event: WorktreeCheckoutEvent) => void;
};

const RECENT_WORKTREE_NOTICES = 4096;

export class JavaLspApplication {
  readonly transportMode: RepoOwnerTransport;
  readonly registry: AliasRegistry;
  readonly resolver: RepoResolver;
  readonly runtimes: RepoRuntimeManager;
  readonly checkouts: CheckoutAuthority;

  private readonly cleanup: (options: WorktreeCacheCleanupOptions) => WorktreeCacheCleanupResult | Promise<WorktreeCacheCleanupResult>;
  private readonly cacheJanitorIntervalMs: number;
  private readonly onWorktreePrewarmEvent?: (event: WorktreePrewarmEvent) => void;
  private readonly recentWorktreeNotices = new Set<string>();
  private worktreeNoticeSequence = 0;
  private readonly createdAt = Date.now();
  private readonly idleWaiters = new Set<() => void>();
  private initializePromise?: Promise<WorktreeCacheCleanupResult>;
  private closePromise?: Promise<void>;
  private forceClosePromise?: Promise<void>;
  private prewarmPromise?: Promise<void>;
  private cacheJanitorInFlight?: Promise<WorktreeCacheCleanupResult>;
  private cacheJanitorTickInFlight = false;
  private prewarmStopped = false;
  private preparingWorktree = false;
  private activeRequests = 0;
  private currentState: JavaLspApplicationState = "created";
  private cacheJanitorTimer?: NodeJS.Timeout;

  constructor(options: JavaLspApplicationOptions = {}) {
    this.transportMode = options.transportMode ?? "stdio";
    const telemetrySink = this.transportMode === "streamable_http" ? worktreeOwnerTelemetrySink() : undefined;
    this.onWorktreePrewarmEvent = options.onWorktreePrewarmEvent ?? telemetrySink;
    this.registry = options.registry ?? new AliasRegistry(options.projectsConfigPath);
    this.resolver = options.resolver ?? new RepoResolver(this.registry, options.resolverOptions ?? {
      cwdFallback: this.transportMode === "streamable_http" ? "reject" : "allow"
    });
    const idleMode = parseStaticWorktreeGcMode();
    const worktreeIdle = idleMode
      ? {
        mode: idleMode,
        idleMs: resolveStaticWorktreeIdleMs(),
        isUnpinned: (root: string) => this.registry.isUnpinnedForReclaim(root)
      }
      : undefined;
    this.runtimes = options.runtimes ?? new RepoRuntimeManager(
      this.resolver,
      {
        isProtectedRepo: root => this.pinnedRepoRoots().has(canonicalPath(root)),
        ...(worktreeIdle ? { worktreeIdle } : {}),
        ...(options.index !== undefined ? { index: options.index } : {})
      },
      undefined,
      options.ownership ?? new RepoOwnershipManager({ transport: this.transportMode })
    );
    this.checkouts = new CheckoutAuthority(this.registry, this.runtimes, {
      onEvent: options.onWorktreeCheckoutEvent ?? telemetrySink
    });
    this.cleanup = options.cleanup ?? (cleanupOptions => cleanupStaleWorktreeCachesAsync(cleanupOptions));
    this.cacheJanitorIntervalMs = normalizeCacheJanitorIntervalMs(
      options.cacheJanitorIntervalMs ?? cacheJanitorIntervalMs()
    );
  }

  state(): { state: JavaLspApplicationState; activeRequests: number; uptimeMs: number } {
    return {
      state: this.currentState,
      activeRequests: this.activeRequests,
      uptimeMs: Math.max(0, Date.now() - this.createdAt)
    };
  }

  initialize(): Promise<WorktreeCacheCleanupResult> {
    if (this.closePromise || this.forceClosePromise || this.currentState === "closed") {
      return Promise.reject(new Error("codex-java-lsp application is closed"));
    }
    if (!this.initializePromise) {
      this.initializePromise = Promise.resolve().then(async () => {
        await this.runtimes.initialize?.();
        await this.registry.reloadIfChanged();
        const result = await this.runCacheJanitor();
        if (this.currentState === "created" && !this.closePromise && !this.forceClosePromise) {
          this.currentState = "ready";
          this.startCacheJanitor();
        }
        return result;
      });
    }
    return this.initializePromise;
  }

  /** HTTP daemon only. Start static prewarm of one pinned repo at a time. */
  startPinnedRepoPrewarm(): Promise<void> {
    if (this.transportMode !== "streamable_http") return Promise.resolve();
    if (this.prewarmStopped || this.currentState !== "ready") return Promise.resolve();
    if (!this.prewarmPromise) {
      this.prewarmPromise = this.prewarmPinnedRepos();
    }
    return this.prewarmPromise;
  }

  /** A single speculative first round, never a waiting list or a pin. */
  async prewarmWorktree(notice: WorktreeNotice): Promise<boolean> {
    const receivedAt = Date.now();
    const attemptId = ++this.worktreeNoticeSequence;
    const record = (event: WorktreePrewarmRecord) => {
      try {
        this.onWorktreePrewarmEvent?.({ source: "creator", workspaceId: notice.workspaceId, attemptId, ...event });
      } catch {
        // Telemetry must not change HTTP or admission outcomes.
      }
    };
    const reject = (reason: WorktreeNoticeRejection, validationMs?: number): false => {
      record({ type: "worktree-notice", outcome: "rejected", reason, receivedAt, validationMs });
      return false;
    };
    const blocked = () => this.worktreePrewarmBlocked();
    const gate = blocked();
    if (gate) return reject(gate);
    if (this.preparingWorktree) return reject("prewarm-busy");
    const identity = JSON.stringify([notice.familyHash, notice.slot, notice.workspaceId]);
    if (this.recentWorktreeNotices.has(identity)) return reject("duplicate");
    this.preparingWorktree = true;
    let started = false;
    try {
      const validating = performance.now();
      const repoRoot = await registeredWorktree(this.registry, notice);
      const validationMs = performance.now() - validating;
      if (!repoRoot) return reject("ineligible-checkout", validationMs);
      const interrupted = blocked();
      if (interrupted) return reject(interrupted, validationMs);
      this.rememberWorktreeNotice(identity);
      record({ type: "worktree-notice", outcome: "accepted", receivedAt, validationMs });
      const pending = this.runtimes.prewarmRepo({ repoRoot }, notice.workspaceId, { blocked, record });
      started = true;
      void pending.catch(() => console.error("[codex-java-lsp] worktree prewarm failed"))
        .finally(() => { this.preparingWorktree = false; });
      return true;
    } finally {
      if (!started) this.preparingWorktree = false;
    }
  }

  private worktreePrewarmBlocked(): "not-ready" | "foreground-busy" | undefined {
    if (this.transportMode !== "streamable_http" || this.currentState !== "ready") return "not-ready";
    return this.activeRequests ? "foreground-busy" : undefined;
  }

  private rememberWorktreeNotice(identity: string): void {
    this.recentWorktreeNotices.add(identity);
    if (this.recentWorktreeNotices.size <= RECENT_WORKTREE_NOTICES) return;
    const oldest = this.recentWorktreeNotices.values().next();
    if (!oldest.done) this.recentWorktreeNotices.delete(oldest.value);
  }

  async runRequest<T>(operation: () => Promise<T>): Promise<T> {
    if (this.currentState !== "ready") {
      throw new Error(this.currentState === "draining"
        ? "codex-java-lsp is draining"
        : `codex-java-lsp is not ready (${this.currentState})`);
    }
    this.activeRequests += 1;
    try {
      return await operation();
    } finally {
      this.activeRequests = Math.max(0, this.activeRequests - 1);
      if (this.activeRequests === 0) {
        for (const resolve of this.idleWaiters) {
          resolve();
        }
        this.idleWaiters.clear();
      }
    }
  }

  async drain(deadlineMs: number): Promise<void> {
    if (this.currentState === "closed") {
      return;
    }
    this.currentState = "draining";
    this.prewarmStopped = true;
    this.stopCacheJanitor();
    if (this.activeRequests === 0) {
      return;
    }
    if (!Number.isFinite(deadlineMs) || deadlineMs < 0) {
      throw new Error(`Invalid drain deadline: ${deadlineMs}`);
    }
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.idleWaiters.delete(onIdle);
        error ? reject(error) : resolve();
      };
      const onIdle = () => finish();
      const timer = setTimeout(() => finish(new Error(`Timed out draining ${this.activeRequests} MCP request(s).`)), deadlineMs);
      this.idleWaiters.add(onIdle);
    });
  }

  async shutdown(deadlineMs: number): Promise<void> {
    let drainFailure: unknown;
    try {
      await this.drain(deadlineMs);
    } catch (error) {
      drainFailure = error;
    }

    let closeFailure: unknown;
    try {
      await this.close({ releaseOwnership: drainFailure === undefined });
    } catch (error) {
      closeFailure = error;
    }

    if (drainFailure !== undefined && closeFailure !== undefined) {
      throw new AggregateError([drainFailure, closeFailure], "Failed to drain and close codex-java-lsp safely.");
    }
    if (drainFailure !== undefined) {
      throw drainFailure;
    }
    if (closeFailure !== undefined) {
      throw closeFailure;
    }
  }

  close(options: JavaLspApplicationCloseOptions = {}): Promise<void> {
    if (this.forceClosePromise) {
      return this.forceClosePromise;
    }
    if (!this.closePromise) {
      this.currentState = "draining";
      this.prewarmStopped = true;
      this.stopCacheJanitor();
      const requestedOwnershipRelease = options.releaseOwnership ?? true;
      const activeAtClose = this.activeRequests;
      const releaseOwnership = requestedOwnershipRelease && activeAtClose === 0;
      this.closePromise = (async () => {
        try {
          await this.cacheJanitorInFlight?.catch(() => undefined);
          await this.checkouts.close();
          await this.runtimes.shutdownAll({ releaseOwnership });
          if (requestedOwnershipRelease && !releaseOwnership) {
            throw new Error(`Refusing to release repository ownership while ${activeAtClose} MCP request(s) are active.`);
          }
        } finally {
          this.currentState = "closed";
          for (const resolve of this.idleWaiters) {
            resolve();
          }
          this.idleWaiters.clear();
        }
      })();
    }
    return this.closePromise;
  }

  forceClose(deadlineMs = 1000): Promise<void> {
    if (!Number.isFinite(deadlineMs) || deadlineMs < 0) {
      return Promise.reject(new Error(`Invalid forced application shutdown deadline: ${deadlineMs}`));
    }
    if (!this.forceClosePromise) {
      this.currentState = "draining";
      this.prewarmStopped = true;
      this.stopCacheJanitor();
      this.forceClosePromise = (async () => {
        try {
          // A forced HTTP shutdown must not wait for a non-cooperative tool promise.
          // Keep ownership leases until process exit and stop the static owner's children.
          await DeadlineBudget.fromTimeout(Math.max(1, Math.floor(deadlineMs)))
            .race("application.force-close", this.runtimes.stopIndexOwner());
        } finally {
          this.currentState = "closed";
          for (const resolve of this.idleWaiters) {
            resolve();
          }
          this.idleWaiters.clear();
        }
      })();
    }
    return this.forceClosePromise;
  }

  private async prewarmPinnedRepos(): Promise<void> {
    try {
      if (this.prewarmStopped || this.currentState !== "ready") return;
      await this.registry.reloadIfChanged();
      const pins = this.registry.pinnedAliases();
      for (const pin of pins) {
        if (this.prewarmStopped || this.currentState !== "ready") return;
        try {
          console.error(`[codex-java-lsp] pinned repo prewarm begin ${pin.id}`);
          await this.runtimes.prewarmRepo({ projectId: pin.id });
          console.error(`[codex-java-lsp] pinned repo prewarm end ${pin.id}`);
        } catch (error) {
          console.error(`[codex-java-lsp] pinned repo prewarm failed (${pin.id})`, error);
        }
      }
      if (!this.prewarmStopped && this.currentState === "ready") {
        console.error(`[codex-java-lsp] pinned repo prewarm finished pins=${pins.length}`);
      }
    } catch (error) {
      console.error("[codex-java-lsp] pinned repo prewarm failed", error);
    }
  }

  private runCacheJanitor(): Promise<WorktreeCacheCleanupResult> {
    if (this.cacheJanitorInFlight) {
      return this.cacheJanitorInFlight;
    }
    const run = (async () => {
      try {
        const retained = this.retainedRepoRoots();
        return await this.cleanup({
          protectedRepoRoots: this.pinnedRepoRoots(),
          protectedCacheDirNames: this.activeCacheDirNames(retained),
          transport: this.transportMode
        });
      } catch (error) {
        console.error("[codex-java-lsp] cache janitor failed", error);
        return { scanned: 0, removed: 0, skipped: 0, failures: 1, removedDirs: [], reclaimedFiles: 0 };
      }
    })();
    this.cacheJanitorInFlight = run;
    void run.finally(() => {
      if (this.cacheJanitorInFlight === run) {
        this.cacheJanitorInFlight = undefined;
      }
    });
    return run;
  }

  private retainedRepoRoots(): Set<string> {
    const runtimes = this.runtimes as RepoRuntimeManager & { retainedRepoRoots?: () => Set<string> };
    return typeof runtimes.retainedRepoRoots === "function" ? runtimes.retainedRepoRoots() : new Set();
  }

  private pinnedRepoRoots(): Set<string> {
    return new Set(this.registry.pinnedAliases().map(alias => alias.root));
  }

  private activeCacheDirNames(retained: ReadonlySet<string>): Set<string> {
    return new Set([...retained].map(root => repoHash(root)));
  }

  private startCacheJanitor(): void {
    if (this.cacheJanitorIntervalMs <= 0 || this.cacheJanitorTimer) {
      return;
    }
    this.cacheJanitorTimer = setInterval(() => {
      if (this.currentState !== "ready" || this.cacheJanitorInFlight || this.cacheJanitorTickInFlight) {
        return;
      }
      this.cacheJanitorTickInFlight = true;
      void this.registry.reloadIfChanged()
        .then(() => (this.currentState === "ready" ? this.runCacheJanitor() : undefined))
        .catch(error => {
          console.error("[codex-java-lsp] cache janitor tick failed", error);
        })
        .finally(() => {
          this.cacheJanitorTickInFlight = false;
        });
    }, this.cacheJanitorIntervalMs);
    this.cacheJanitorTimer.unref?.();
  }

  private stopCacheJanitor(): void {
    if (!this.cacheJanitorTimer) {
      return;
    }
    clearInterval(this.cacheJanitorTimer);
    this.cacheJanitorTimer = undefined;
  }
}

function cacheJanitorIntervalMs(): number {
  const value = process.env.JAVA_LSP_CACHE_JANITOR_INTERVAL_MS;
  if (value === undefined) {
    return 6 * 60 * 60 * 1000;
  }
  return normalizeCacheJanitorIntervalMs(Number(value));
}

const DEFAULT_CACHE_JANITOR_INTERVAL_MS = 6 * 60 * 60 * 1000;
const MAX_TIMER_DELAY_MS = 2_147_483_647;
const DAY_MS = 24 * 60 * 60 * 1000;

function parseStaticWorktreeGcMode(raw = process.env.JAVA_LSP_STATIC_WORKTREE_GC): "observe" | "enforce" | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized === "" || normalized === "off") {
    return undefined;
  }
  if (normalized === "observe" || normalized === "enforce") {
    return normalized;
  }
  console.error(
    `[codex-java-lsp] ignoring invalid JAVA_LSP_STATIC_WORKTREE_GC=${JSON.stringify(raw)}; expected "observe", "enforce", or "off"`
  );
  return undefined;
}

function resolveStaticWorktreeIdleMs(
  rawIdleMs = process.env.JAVA_LSP_STATIC_WORKTREE_IDLE_MS,
  rawTtlDays = process.env.JAVA_LSP_WORKTREE_CACHE_TTL_DAYS
): number {
  const trimmedIdleMs = rawIdleMs?.trim();
  if (trimmedIdleMs !== undefined && trimmedIdleMs !== "") {
    const parsed = Number(trimmedIdleMs);
    const rounded = Math.floor(parsed);
    if (Number.isFinite(parsed) && parsed > 0 && Number.isSafeInteger(rounded) && rounded > 0) {
      return rounded;
    }
    console.error(
      `[codex-java-lsp] ignoring invalid JAVA_LSP_STATIC_WORKTREE_IDLE_MS=${JSON.stringify(rawIdleMs)}; expected positive milliseconds`
    );
  }
  const trimmedTtlDays = rawTtlDays?.trim();
  if (trimmedTtlDays !== undefined && trimmedTtlDays !== "") {
    const parsed = Number(trimmedTtlDays);
    if (parsed === 0) {
      return WORKTREE_IDLE_MS;
    }
    const ms = Math.round(parsed * DAY_MS);
    if (Number.isFinite(parsed) && parsed > 0 && Number.isSafeInteger(ms) && ms > 0) {
      return ms;
    }
    console.error(
      `[codex-java-lsp] ignoring invalid JAVA_LSP_WORKTREE_CACHE_TTL_DAYS=${JSON.stringify(rawTtlDays)} for static worktree GC; falling back to ${WORKTREE_IDLE_MS}ms`
    );
  }
  return WORKTREE_IDLE_MS;
}

function normalizeCacheJanitorIntervalMs(value: number): number {
  return Number.isFinite(value) && value >= 0 && value <= MAX_TIMER_DELAY_MS
    ? Math.floor(value)
    : DEFAULT_CACHE_JANITOR_INTERVAL_MS;
}
