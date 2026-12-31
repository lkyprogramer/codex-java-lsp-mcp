// input: Process-level Java LSP dependencies and MCP tool requests.
// output: One shared application lifecycle across protocol server instances.
// pos: Transport-neutral owner of aliases, repo resolution, runtimes, drain, and shutdown.
import { AliasRegistry } from "./alias-registry.js";
import { RepoResolver, type RepoResolverOptions } from "./repo-resolver.js";
import { RepoRuntimeManager, type IndexOwnerSource } from "./repo-runtime-manager.js";
import { RepoOwnershipManager, type RepoOwnershipProvider, type RepoOwnerTransport } from "./repo-ownership-lease.js";
import { canonicalPath, repoHash } from "./path-utils.js";
import {
  cleanupStaleWorktreeCachesAsync,
  reapAbandonedWorkspaceJdtls,
  type WorktreeCacheCleanupOptions,
  type WorktreeCacheCleanupResult
} from "./worktree-cache-cleanup.js";
import { validateJdtlsTransportEnvironment } from "./jdtls-session.js";
import { warmupInstalledJdks } from "./project-jdk.js";
import { RequestDrainLifecycle, type RequestDrainState } from "./request-drain-lifecycle.js";


export type JavaLspApplicationState = RequestDrainState;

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
  /** The index owner source for the default runtime manager (false: no index, for JDT-only tests). */
  index?: IndexOwnerSource;
};

export class JavaLspApplication {
  readonly transportMode: RepoOwnerTransport;
  readonly registry: AliasRegistry;
  readonly resolver: RepoResolver;
  readonly runtimes: RepoRuntimeManager;

  private readonly cleanup: (options: WorktreeCacheCleanupOptions) => WorktreeCacheCleanupResult | Promise<WorktreeCacheCleanupResult>;
  private readonly cacheJanitorIntervalMs: number;
  private readonly lifecycle = new RequestDrainLifecycle();
  private initializePromise?: Promise<WorktreeCacheCleanupResult>;
  private closePromise?: Promise<void>;
  private forceClosePromise?: Promise<void>;
  private prewarmPromise?: Promise<void>;
  private cacheJanitorInFlight?: Promise<WorktreeCacheCleanupResult>;
  private cacheJanitorTickInFlight = false;
  private prewarmStopped = false;
  private cacheJanitorTimer?: NodeJS.Timeout;

  constructor(options: JavaLspApplicationOptions = {}) {
    this.transportMode = options.transportMode ?? "stdio";
    this.registry = options.registry ?? new AliasRegistry(options.projectsConfigPath);
    this.resolver = options.resolver ?? new RepoResolver(this.registry, options.resolverOptions ?? {
      cwdFallback: this.transportMode === "streamable_http" ? "reject" : "allow"
    });
    const idleMode = process.env.JAVA_LSP_STATIC_WORKTREE_GC;
    this.runtimes = options.runtimes ?? new RepoRuntimeManager(
      this.resolver,
      {
        transportMode: this.transportMode,
        isProtectedRepo: root => this.lspEnabledPinRoots().has(canonicalPath(root)),
        ...(idleMode === "observe" || idleMode === "enforce" ? { worktreeIdle: {
          mode: idleMode, isUnpinned: (root: string) => this.registry.isUnpinnedForReclaim(root)
        } } : {}),
        ...(options.index !== undefined ? { index: options.index } : {})
      },
      undefined,
      options.ownership ?? new RepoOwnershipManager({ transport: this.transportMode })
    );
    this.cleanup = options.cleanup ?? (cleanupOptions => cleanupStaleWorktreeCachesAsync(cleanupOptions));
    this.cacheJanitorIntervalMs = normalizeCacheJanitorIntervalMs(
      options.cacheJanitorIntervalMs ?? cacheJanitorIntervalMs()
    );
  }

  state(): { state: JavaLspApplicationState; activeRequests: number; uptimeMs: number } {
    return this.lifecycle.snapshot();
  }

  initialize(): Promise<WorktreeCacheCleanupResult> {
    if (this.closePromise || this.forceClosePromise || this.lifecycle.state === "closed") {
      return Promise.reject(new Error("codex-java-lsp application is closed"));
    }
    if (!this.initializePromise) {
      this.initializePromise = Promise.resolve().then(async () => {
        validateJdtlsTransportEnvironment(this.transportMode);
        await this.runtimes.initialize?.();
        await this.registry.reloadIfChanged();
        try {
          reapAbandonedWorkspaceJdtls();
        } catch (error) {
          console.error("[codex-java-lsp] abandoned JDT reap failed", error);
        }
        const result = await this.runCacheJanitor();
        if (!this.closePromise && !this.forceClosePromise && this.lifecycle.markReady()) {
          this.startCacheJanitor();
        }
        return result;
      });
    }
    return this.initializePromise;
  }

  /** HTTP daemon only. JDK cache first, then one pinned repo at a time, no JDT. */
  startPinnedRepoPrewarm(): Promise<void> {
    if (this.transportMode !== "streamable_http") return Promise.resolve();
    if (this.prewarmStopped || this.lifecycle.state !== "ready") return Promise.resolve();
    if (!this.prewarmPromise) {
      this.prewarmPromise = this.prewarmPinnedRepos();
    }
    return this.prewarmPromise;
  }

  async runRequest<T>(operation: () => Promise<T>): Promise<T> {
    const release = this.lifecycle.enterRequest();
    if (!release) {
      const current = this.lifecycle.state;
      throw new Error(current === "draining"
        ? "codex-java-lsp is draining"
        : `codex-java-lsp is not ready (${current})`);
    }
    try {
      return await operation();
    } finally {
      release();
    }
  }

  async drain(deadlineMs: number): Promise<void> {
    if (this.lifecycle.state === "closed") {
      return;
    }
    this.lifecycle.markDraining();
    this.prewarmStopped = true;
    this.stopCacheJanitor();
    if (this.lifecycle.activeCount === 0) {
      return;
    }
    if (!Number.isFinite(deadlineMs) || deadlineMs < 0) {
      throw new Error(`Invalid drain deadline: ${deadlineMs}`);
    }
    await this.lifecycle.waitForIdle(
      deadlineMs,
      active => `Timed out draining ${active} MCP request(s).`
    );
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
      this.lifecycle.markDraining();
      this.prewarmStopped = true;
      this.stopCacheJanitor();
      const requestedOwnershipRelease = options.releaseOwnership ?? true;
      const activeAtClose = this.lifecycle.activeCount;
      const releaseOwnership = requestedOwnershipRelease && activeAtClose === 0;
      this.closePromise = (async () => {
        try {
          await this.prewarmPromise?.catch(() => undefined);
          await this.cacheJanitorInFlight?.catch(() => undefined);
          await this.runtimes.shutdownAll({ releaseOwnership, terminal: true });
          if (requestedOwnershipRelease && !releaseOwnership) {
            throw new Error(`Refusing to release repository ownership while ${activeAtClose} MCP request(s) are active.`);
          }
        } finally {
          this.lifecycle.close();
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
      this.lifecycle.markDraining();
      this.prewarmStopped = true;
      this.stopCacheJanitor();
      this.forceClosePromise = (async () => {
        try {
          // A forced HTTP shutdown must not wait for a non-cooperative tool promise.
          // Keep ownership leases until process exit, but prove our JDT children are gone.
          await this.runtimes.forceTerminateOwnedJdtls(Math.floor(deadlineMs));
        } finally {
          this.lifecycle.close();
        }
      })();
    }
    return this.forceClosePromise;
  }

  private async prewarmPinnedRepos(): Promise<void> {
    try {
      await warmupInstalledJdks();
      if (this.prewarmStopped || this.lifecycle.state !== "ready") return;
      await this.registry.reloadIfChanged();
      const aliases = this.registry.aliases();
      const seen = new Set<string>();
      const pins: Array<{ id: string }> = [];
      for (const alias of aliases) {
        if (this.prewarmStopped || this.lifecycle.state !== "ready") return;
        if (!alias.lspEnabled) continue;
        const root = canonicalPath(alias.root);
        if (seen.has(root)) continue;
        seen.add(root);
        pins.push({ id: alias.id });
      }
      for (const pin of pins) {
        if (this.prewarmStopped || this.lifecycle.state !== "ready") return;
        try {
          console.error(`[codex-java-lsp] pinned repo prewarm begin ${pin.id}`);
          await this.runtimes.prewarmRepo({ projectId: pin.id });
          console.error(`[codex-java-lsp] pinned repo prewarm end ${pin.id}`);
        } catch (error) {
          console.error(`[codex-java-lsp] pinned repo prewarm failed (${pin.id})`, error);
        }
      }
      if (!this.prewarmStopped && this.lifecycle.state === "ready") {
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
          protectedRepoRoots: this.lspEnabledPinRoots(),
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

  private lspEnabledPinRoots(): Set<string> {
    const pins = new Set<string>();
    for (const alias of this.registry.aliases()) {
      if (alias.lspEnabled) {
        pins.add(canonicalPath(alias.root));
      }
    }
    return pins;
  }

  private activeCacheDirNames(retained: ReadonlySet<string>): Set<string> {
    return new Set([...retained].map(root => repoHash(root)));
  }

  private startCacheJanitor(): void {
    if (this.cacheJanitorIntervalMs <= 0 || this.cacheJanitorTimer) {
      return;
    }
    this.cacheJanitorTimer = setInterval(() => {
      if (this.lifecycle.state !== "ready" || this.cacheJanitorInFlight || this.cacheJanitorTickInFlight) {
        return;
      }
      this.cacheJanitorTickInFlight = true;
      void this.registry.reloadIfChanged()
        .then(() => (this.lifecycle.state === "ready" ? this.runCacheJanitor() : undefined))
        .catch(() => undefined)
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

function normalizeCacheJanitorIntervalMs(value: number): number {
  return Number.isFinite(value) && value >= 0 && value <= MAX_TIMER_DELAY_MS
    ? Math.floor(value)
    : DEFAULT_CACHE_JANITOR_INTERVAL_MS;
}
