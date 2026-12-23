// input: codex-java-lsp cache directories, pin roots, and cross-process ownership state.
// output: L0 retired-format GC, L1 dead-path / non-pin TTL reclaim, L2 unpinned LRU caps.
// pos: Startup and periodic cache janitor; never deletes a pin or concurrently owned runtime.
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { Worker } from "node:worker_threads";
import { writeFileAtomicSync } from "./atomic-file.js";
import { observeRuntimeLeaseLiveness } from "./cross-process-lease.js";
import { killOwnedProcessTree, listProcesses } from "./jdt-process-tree.js";
import { canonicalPath } from "./path-utils.js";
import { OWNER_STORE_DIR, repoCacheBase, repoCacheRoot } from "./repo-layout.js";
import {
  processStartIdentityForPid,
  repoOwnershipBase,
  RepoOwnershipManager,
  type RepoOwnershipProvider,
  type RepoOwnershipMetadata,
  type RepoOwnerTransport
} from "./repo-ownership-lease.js";
import type {
  CacheJanitorWorkerRequest,
  CacheJanitorWorkerResponse,
  SerializedWorktreeCacheCleanupFailure,
  SerializedWorktreeCacheCleanupOptions
} from "./worktree-cache-cleanup-worker.js";

const DAY_MS = 86400000;
const HOUR_MS = 3600000;
const META_FILE = "repo-meta.json";
const DEFAULT_UNPINNED_MAX_DIRS = 48;
const DEFAULT_UNPINNED_MAX_BYTES = 6 * 1024 * 1024 * 1024;
const RETIRED_INDEX_FILES = [
  "semantic-edges.jsonl",
  "java-index-v2.initialized"
] as const;

type RepoCacheMeta = {
  schemaVersion?: number;
  repoRoot?: string;
  jdtlsPid?: number;
  jdtlsProcessStartIdentity?: string;
  ownerToken?: string;
  ownerPid?: number;
  ownerProcessStartIdentity?: string;
  ownerTransport?: RepoOwnerTransport;
  ownerBuildSha?: string;
  lastRequestAt?: string;
  repoHash?: string;
  familyHash?: string;
  updatedAt?: string;
};

type RemovalTarget = {
  cacheRoot: string;
  repoRoot?: string;
  lastRequestAtMs: number;
  sizeBytes: number;
};

export type RepoCacheTouch = {
  jdtlsPid?: number | null;
  jdtlsProcessStartIdentity?: string | null;
  ownerPid?: number;
  ownerToken?: string;
  lastRequestAt?: string;
  /** When true, stamp lastRequestAt to now. JDT pid updates must leave this unset. */
  touchLastRequest?: boolean;
  repoHash?: string;
  familyHash?: string;
  ownership?: RepoOwnershipMetadata;
};

export type WorktreeCacheCleanupResult = {
  scanned: number;
  removed: number;
  skipped: number;
  failures: number;
  removedDirs: string[];
  reclaimedFiles?: number;
  reclaimedLeases?: number;
  /**
   * Directories under the cache base the janitor does not recognize as repo caches (no repo-meta.json
   * and not named like a repo hash): reported, never deleted, so a cache base shared with other data
   * cannot lose it.
   */
  unrecognizedDirs?: string[];
  /** Set when the cache base is a directory the janitor must never sweep (/, $HOME or an ancestor, ~/Library, ~/Library/Caches): nothing was touched. */
  refusedBase?: string;
};

export type WorktreeCacheCleanupFailure = {
  phase: "delete" | "release";
  repoRoot: string;
  cacheRoot: string;
  lockPath: string;
  error: unknown;
};

export type WorktreeCacheCleanupOptions = {
  cacheBase?: string;
  ownershipBase?: string;
  now?: number;
  ttlDays?: number;
  unpinnedMaxDirs?: number;
  unpinnedMaxBytes?: number;
  noMetaGraceMs?: number;
  dryRun?: boolean;
  protectedRepoRoots?: ReadonlySet<string>;
  protectedCacheDirNames?: ReadonlySet<string>;
  transport?: RepoOwnerTransport;
  ownership?: RepoOwnershipProvider;
  leaseBase?: string;
  /** Test seam; defaults to a real `process.kill(pid, 0)` liveness check. */
  isAlive?: (pid: number) => boolean;
  reportFailure?: (failure: WorktreeCacheCleanupFailure) => void;
  removeCacheRoot?: (cacheRoot: string) => void;
};

export type CacheJanitorWorkerRunOptions = {
  signal?: AbortSignal;
  unref?: boolean;
};

const CACHE_JANITOR_ABORT_CODE = "CACHE_JANITOR_ABORTED";

export function isCacheJanitorAbortError(error: unknown): boolean {
  return typeof error === "object"
    && error !== null
    && "code" in error
    && (error as { code?: unknown }).code === CACHE_JANITOR_ABORT_CODE;
}

/**
 * Run `reapAbandonedWorkspaceJdtls()` inside an ephemeral worker thread so `ps`
 * subprocesses and `Atomics.wait` sleeps do not block the main event loop.
 */
export async function reapAbandonedWorkspaceJdtlsOffThread(
  cacheBase?: string,
  runOptions: CacheJanitorWorkerRunOptions = {}
): Promise<number> {
  const response = await runCacheJanitorWorker(
    { op: "reap", ...(cacheBase !== undefined ? { cacheBase } : {}) },
    runOptions
  );
  if (!response.ok || response.op !== "reap") {
    throw workerResponseError(response);
  }
  return response.killed;
}

/**
 * Run `cleanupStaleWorktreeCaches()` inside an ephemeral worker thread so
 * synchronous filesystem walks, `rmSync`, lease checks, and `ps` calls do not
 * stall the main event loop.
 */
export async function cleanupStaleWorktreeCachesOffThread(
  options: WorktreeCacheCleanupOptions = {},
  runOptions: CacheJanitorWorkerRunOptions = {}
): Promise<WorktreeCacheCleanupResult> {
  const response = await runCacheJanitorWorker(
    { op: "cleanup", options: serializeCleanupOptions(options) },
    runOptions
  );
  if (!response.ok || response.op !== "cleanup") {
    throw workerResponseError(response);
  }
  for (const failure of response.failures) {
    reportCleanupFailure(options, deserializeFailure(failure));
  }
  return response.result;
}

export function touchRepoCache(repoRoot: string, extra: RepoCacheTouch = {}): void {
  try {
    const root = canonicalPath(repoRoot);
    const cacheRoot = repoCacheRoot(root);
    mkdirSync(cacheRoot, { recursive: true });
    const previous = readRepoCacheMeta(cacheRoot);
    const meta: RepoCacheMeta = {
      ...(previous?.repoRoot === root ? previous : {}),
      schemaVersion: 2,
      repoRoot: root,
      updatedAt: new Date().toISOString()
    };
    if (extra.ownership) {
      meta.ownerToken = extra.ownership.ownerToken;
      meta.ownerPid = extra.ownership.pid;
      meta.ownerProcessStartIdentity = extra.ownership.processStartIdentity;
      meta.ownerTransport = extra.ownership.transport;
      meta.ownerBuildSha = extra.ownership.buildSha;
    }
    if ("ownerPid" in extra && extra.ownerPid === undefined) {
      delete meta.ownerPid;
    } else if (extra.ownerPid !== undefined) {
      meta.ownerPid = extra.ownerPid;
    }
    if ("ownerToken" in extra && extra.ownerToken === undefined) {
      delete meta.ownerToken;
    } else if (extra.ownerToken !== undefined) {
      meta.ownerToken = extra.ownerToken;
    }
    if (extra.lastRequestAt) {
      meta.lastRequestAt = extra.lastRequestAt;
    } else if (extra.touchLastRequest) {
      meta.lastRequestAt = new Date().toISOString();
    }
    if (extra.repoHash !== undefined) {
      meta.repoHash = extra.repoHash;
    }
    if (extra.familyHash !== undefined) {
      meta.familyHash = extra.familyHash;
    }
    if (extra.jdtlsPid === null || ("jdtlsPid" in extra && extra.jdtlsPid === undefined)) {
      delete meta.jdtlsPid;
      delete meta.jdtlsProcessStartIdentity;
    } else if (extra.jdtlsPid !== undefined) {
      meta.jdtlsPid = extra.jdtlsPid;
      meta.jdtlsProcessStartIdentity = extra.jdtlsProcessStartIdentity
        ?? processStartIdentityForPid(extra.jdtlsPid);
    }
    if (extra.jdtlsProcessStartIdentity === null) {
      delete meta.jdtlsProcessStartIdentity;
    }
    writeFileAtomicSync(path.join(cacheRoot, META_FILE), `${JSON.stringify(meta, null, 2)}\n`, 0o600);
  } catch {
    // Best-effort cache metadata only; Java navigation must not depend on it.
  }
}

/**
 * Kill a recorded JDT when this process is its parent, launchd has reparented
 * it, or the recorded owner is gone or reused. A child whose parent is some
 * other live process is left alone, even when `ownerPid` equals this pid.
 */
export function reapAbandonedWorkspaceJdtls(cacheBase = repoCacheBase()): number {
  if (!existsSync(cacheBase)) return 0;
  let killed = 0;
  let entries;
  try {
    entries = readdirSync(cacheBase, { withFileTypes: true });
  } catch {
    return 0;
  }
  const processes = listProcesses();
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    const cacheRoot = path.join(cacheBase, entry.name);
    const meta = readRepoCacheMeta(cacheRoot);
    if (!meta?.jdtlsPid || !meta.jdtlsProcessStartIdentity) continue;
    const workspace = path.join(cacheRoot, "workspace");
    if (!shouldReapRecordedJdt(meta, processes)) continue;
    if (killOwnedProcessTree(meta.jdtlsPid, workspace, meta.jdtlsProcessStartIdentity)) {
      killed += 1;
    }
  }
  return killed;
}

function shouldReapRecordedJdt(
  meta: RepoCacheMeta,
  processes: ReturnType<typeof listProcesses>
): boolean {
  const child = processes.find(row => row.pid === meta.jdtlsPid);
  if (!child) return false;
  if (child.ppid === process.pid || child.ppid === 1) return true;
  if (!meta.ownerPid) return false;
  const owner = processes.find(row => row.pid === meta.ownerPid);
  if (!owner) return true;
  if (!meta.ownerProcessStartIdentity) return false;
  const ownerIdentity = processStartIdentityForPid(meta.ownerPid);
  return ownerIdentity !== undefined && ownerIdentity !== meta.ownerProcessStartIdentity;
}

export function cleanupStaleWorktreeCaches(options: WorktreeCacheCleanupOptions = {}): WorktreeCacheCleanupResult {
  const result: WorktreeCacheCleanupResult = {
    scanned: 0,
    removed: 0,
    skipped: 0,
    failures: 0,
    removedDirs: [],
    reclaimedFiles: 0,
    reclaimedLeases: 0
  };
  const base = options.cacheBase ?? repoCacheBase();
  if (!existsSync(base)) {
    return result;
  }
  const now = options.now ?? Date.now();
  const ttlDays = options.ttlDays ?? worktreeCacheTtlDays();
  const cutoff = ttlDays > 0 ? now - ttlDays * DAY_MS : undefined;
  const noMetaGraceMs = options.noMetaGraceMs ?? HOUR_MS;
  const unpinnedMaxDirs = options.unpinnedMaxDirs ?? unpinnedMaxDirsFromEnv();
  const unpinnedMaxBytes = options.unpinnedMaxBytes ?? unpinnedMaxBytesFromEnv();
  const leaseBase = options.leaseBase ?? path.join(repoCacheBase(), "leases");
  const isAlive = options.isAlive ?? isProcessAlive;
  const protectedRoots = new Set(
    [...(options.protectedRepoRoots ?? [])].map(root => canonicalPath(root))
  );
  const protectedDirNames = new Set(options.protectedCacheDirNames ?? []);
  const dryRun = options.dryRun === true;
  const janitorOwnership = options.ownership ?? new RepoOwnershipManager({
    baseDir: repoOwnershipBase(options.ownershipBase, options.cacheBase),
    cacheBase: options.cacheBase,
    transport: options.transport ?? "stdio",
    buildSha: "cache-janitor"
  });

  result.reclaimedLeases = reclaimDeadRuntimeLeases(leaseBase, isAlive, dryRun);

  // JAVA_LSP_CACHE_BASE accepts ~ and any absolute path. A base that is a shared directory would put
  // unrelated data in the sweep below; refuse the repo-cache sweep outright rather than rely on the
  // per-entry checks (dead leases above live only under leases/ and are still reclaimed).
  const refusal = unsafeCacheBase(base);
  if (refusal) {
    result.refusedBase = refusal;
    console.error(`[codex-java-lsp] cache janitor refused cache base ${base}: ${refusal}`);
    return result;
  }

  const l1Removes: RemovalTarget[] = [];
  const unpinnedKeep: RemovalTarget[] = [];

  for (const entry of readdirSync(base, { withFileTypes: true })) {
    if (
      !entry.isDirectory()
      || entry.name.startsWith(".")
      || entry.name === "leases"
      || entry.name === "ownership"
      || entry.name === "telemetry"
      // The owner store has no repo-meta and its mtime stays at creation: it is the owner GC's, not ours.
      || entry.name === OWNER_STORE_DIR
    ) {
      continue;
    }
    const cacheRoot = path.join(base, entry.name);
    const metaBeforeL0 = readRepoCacheMeta(cacheRoot);
    // Allow-list, not deny-list: only a directory this product wrote (repo-meta.json) or one named as
    // repoCacheRoot names them (repoHash) is a repo cache. Anything else, including a top-level
    // directory a later version adds, is reported and left alone.
    if (!REPO_CACHE_DIR_NAME.test(entry.name) && typeof metaBeforeL0?.repoRoot !== "string") {
      (result.unrecognizedDirs ??= []).push(cacheRoot);
      continue;
    }
    result.scanned += 1;
    const noMetaAgeMs = metaBeforeL0 ? undefined : directoryAgeMs(cacheRoot, now);
    result.reclaimedFiles = (result.reclaimedFiles ?? 0) + reclaimRetiredIndexFiles(cacheRoot, dryRun);

    if (protectedDirNames.has(entry.name)) {
      result.skipped += 1;
      continue;
    }

    const meta = readRepoCacheMeta(cacheRoot) ?? metaBeforeL0;
    const repoRoot = meta?.repoRoot ? canonicalPath(meta.repoRoot) : undefined;
    if (!meta || !repoRoot) {
      if ((noMetaAgeMs ?? directoryAgeMs(cacheRoot, now)) >= noMetaGraceMs) {
        l1Removes.push({ cacheRoot, lastRequestAtMs: 0, sizeBytes: 0 });
      } else {
        result.skipped += 1;
      }
      continue;
    }
    if (protectedRoots.has(repoRoot)) {
      result.skipped += 1;
      continue;
    }
    if (hasActiveJdtls(cacheRoot, meta) || hasActiveRuntimeOwner(meta, leaseBase, isAlive)) {
      result.skipped += 1;
      continue;
    }
    const lastRequestAtMs = lastRequestAtMillis(meta);
    if (!existsSync(repoRoot)) {
      l1Removes.push({ cacheRoot, repoRoot, lastRequestAtMs, sizeBytes: 0 });
      continue;
    }
    if (cutoff !== undefined && lastRequestAtMs <= cutoff) {
      l1Removes.push({ cacheRoot, repoRoot, lastRequestAtMs, sizeBytes: 0 });
      continue;
    }
    unpinnedKeep.push({ cacheRoot, repoRoot, lastRequestAtMs, sizeBytes: 0 });
  }

  const l2Removes = selectUnpinnedOverflow(unpinnedKeep, unpinnedMaxDirs, unpinnedMaxBytes);
  for (const target of [...l1Removes, ...l2Removes]) {
    removeTarget(target, result, options, janitorOwnership, dryRun);
  }

  return result;
}

export function reclaimRetiredIndexFiles(cacheRoot: string, dryRun = false): number {
  if (!existsSync(cacheRoot)) {
    return 0;
  }
  let removed = 0;
  let entries: string[];
  try {
    entries = readdirSync(cacheRoot);
  } catch {
    return 0;
  }
  for (const name of entries) {
    const filePath = path.join(cacheRoot, name);
    if (!isRetiredIndexFileName(name, filePath)) {
      continue;
    }
    removed += 1;
    if (!dryRun) {
      try {
        rmSync(filePath, { force: true });
      } catch {
        // Best-effort format GC; directory reclaim still proceeds.
      }
    }
  }
  return removed;
}

/** repoCacheRoot's directory name: repoHash (path-utils.ts), the first 12 hex digits of a SHA-1. */
const REPO_CACHE_DIR_NAME = /^[0-9a-f]{12}$/;

/** Why `base` must never be swept, or undefined when it may be. */
export function unsafeCacheBase(base: string, home = homedir()): string | undefined {
  // Through symlinks and firmlinks, and case-folded: APFS is case-insensitive by default.
  const canonical = (value: string) => {
    let resolved = path.resolve(value);
    try { resolved = realpathSync.native(resolved); } catch { /* not there (yet): its spelling decides */ }
    return resolved.toLowerCase();
  };
  const resolved = canonical(base);
  const homeDir = canonical(home);
  if (resolved === path.parse(resolved).root) return "it is a filesystem root";
  if (resolved === homeDir || homeDir.startsWith(`${resolved}${path.sep}`)) return "it is the home directory or one of its ancestors";
  if (resolved === path.join(homeDir, "library") || resolved === path.join(homeDir, "library", "caches")) return "it is a shared system directory";
  return undefined;
}

function isRetiredIndexFileName(name: string, _filePath: string): boolean {
  if (name.startsWith("source-index.") || (RETIRED_INDEX_FILES as readonly string[]).includes(name)) {
    return true;
  }
  return /^(java-index-snapshot.*\.json\.gz.*|java-knowledge-graph\.json\.gz)$/.test(name);
}

function selectUnpinnedOverflow(
  keepers: RemovalTarget[],
  maxDirs: number,
  maxBytes: number
): RemovalTarget[] {
  if ((maxDirs <= 0 && maxBytes <= 0) || keepers.length === 0) {
    return [];
  }
  const sized = keepers.map(entry => ({
    ...entry,
    sizeBytes: maxBytes > 0 ? directorySizeBytes(entry.cacheRoot) : 0
  }));
  sized.sort((left, right) => left.lastRequestAtMs - right.lastRequestAtMs || right.sizeBytes - left.sizeBytes);
  let dirs = sized.length;
  let bytes = sized.reduce((sum, entry) => sum + entry.sizeBytes, 0);
  const evicted: RemovalTarget[] = [];
  while (sized.length > 0) {
    const overDirs = maxDirs > 0 && dirs > maxDirs;
    const overBytes = maxBytes > 0 && bytes > maxBytes;
    if (!overDirs && !overBytes) {
      break;
    }
    const victim = sized.shift();
    if (!victim) {
      break;
    }
    evicted.push(victim);
    dirs -= 1;
    bytes -= victim.sizeBytes;
  }
  return evicted;
}

function removeTarget(
  target: RemovalTarget,
  result: WorktreeCacheCleanupResult,
  options: WorktreeCacheCleanupOptions,
  janitorOwnership: RepoOwnershipProvider,
  dryRun: boolean
): void {
  if (!target.repoRoot) {
    // Scanned without repo-meta; a runtime may have adopted the directory since (writing its meta).
    if (readRepoCacheMeta(target.cacheRoot)) {
      result.skipped += 1;
      return;
    }
    if (!dryRun) {
      try {
        (options.removeCacheRoot ?? removeCacheRoot)(target.cacheRoot);
      } catch (error) {
        result.skipped += 1;
        result.failures += 1;
        reportCleanupFailure(options, {
          phase: "delete",
          repoRoot: target.cacheRoot,
          cacheRoot: target.cacheRoot,
          lockPath: "",
          error
        });
        return;
      }
    }
    result.removed += 1;
    result.removedDirs.push(target.cacheRoot);
    return;
  }

  let lease;
  try {
    lease = janitorOwnership.acquire(target.repoRoot);
  } catch {
    result.skipped += 1;
    return;
  }
  try {
    const current = readRepoCacheMeta(target.cacheRoot);
    const currentRoot = current?.repoRoot ? canonicalPath(current.repoRoot) : undefined;
    if (currentRoot !== target.repoRoot) {
      result.skipped += 1;
      return;
    }
    if (!dryRun) {
      (options.removeCacheRoot ?? removeCacheRoot)(target.cacheRoot);
    }
    result.removed += 1;
    result.removedDirs.push(target.cacheRoot);
  } catch (error) {
    result.skipped += 1;
    result.failures += 1;
    reportCleanupFailure(options, {
      phase: "delete",
      repoRoot: target.repoRoot,
      cacheRoot: target.cacheRoot,
      lockPath: lease.lockPath,
      error
    });
  } finally {
    try {
      lease.release();
    } catch (error) {
      result.failures += 1;
      reportCleanupFailure(options, {
        phase: "release",
        repoRoot: target.repoRoot,
        cacheRoot: target.cacheRoot,
        lockPath: lease.lockPath,
        error
      });
    }
  }
}

function removeCacheRoot(cacheRoot: string): void {
  rmSync(cacheRoot, { recursive: true, force: true });
}

/**
 * Decision order: a live runtime lease is the authoritative, multi-process
 * signal that some MCP server still has this exact repo open, even for
 * fast-only (never-started-JDT) use. `ownerPid` is a last-touch fallback
 * only for legacy metadata that lacks an ownerToken.
 */
function hasActiveRuntimeOwner(
  meta: RepoCacheMeta,
  leaseBase: string,
  isAlive: (pid: number) => boolean
): boolean {
  const familyKey = meta.familyHash ?? meta.repoHash;
  if (familyKey && meta.repoHash) {
    const runtime = observeRuntimeLeaseLiveness(leaseBase, familyKey, meta.repoHash, meta.ownerToken, isAlive);
    if (runtime.matchingOwnerToken || runtime.anyLive) {
      return true;
    }
  }
  return meta.ownerToken === undefined && Boolean(meta.ownerPid && isAlive(meta.ownerPid));
}

export function reclaimDeadRuntimeLeases(
  leaseBase: string,
  isAlive: (pid: number) => boolean = isProcessAlive,
  dryRun = false
): number {
  const runtimeRoot = path.join(leaseBase, "runtime");
  if (!existsSync(runtimeRoot)) return 0;
  let removed = 0;
  let families: string[];
  try {
    families = readdirSync(runtimeRoot, { withFileTypes: true })
      .filter(entry => entry.isDirectory())
      .map(entry => entry.name);
  } catch {
    return 0;
  }
  for (const family of families) {
    const familyDir = path.join(runtimeRoot, family);
    let repos: string[];
    try {
      repos = readdirSync(familyDir, { withFileTypes: true })
        .filter(entry => entry.isDirectory())
        .map(entry => entry.name);
    } catch {
      continue;
    }
    for (const repo of repos) {
      const repoDir = path.join(familyDir, repo);
      let tokens: string[];
      try {
        tokens = readdirSync(repoDir, { withFileTypes: true })
          .filter(entry => entry.isDirectory())
          .map(entry => entry.name);
      } catch {
        continue;
      }
      for (const token of tokens) {
        const tokenDir = path.join(repoDir, token);
        let pid: number | undefined;
        try {
          const owner = JSON.parse(readFileSync(path.join(tokenDir, "metadata.json"), "utf8")) as { pid?: unknown };
          pid = typeof owner.pid === "number" ? owner.pid : undefined;
        } catch {
          pid = undefined;
        }
        const live = pid !== undefined && isAlive(pid);
        if (live) continue;
        removed += 1;
        if (!dryRun) {
          try {
            rmSync(tokenDir, { recursive: true, force: true });
          } catch {
            // Best-effort lease GC.
          }
        }
      }
      pruneEmptyDir(repoDir, dryRun);
    }
    pruneEmptyDir(familyDir, dryRun);
  }
  return removed;
}

function pruneEmptyDir(dir: string, dryRun: boolean): void {
  if (dryRun) return;
  try {
    if (readdirSync(dir).length === 0) rmSync(dir, { recursive: true, force: true });
  } catch {
    // Best-effort.
  }
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function worktreeCacheTtlDays(): number {
  const raw = process.env.JAVA_LSP_WORKTREE_CACHE_TTL_DAYS;
  if (raw === undefined) {
    return 2;
  }
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 2;
}

function unpinnedMaxDirsFromEnv(): number {
  return nonNegativeIntegerEnv("JAVA_LSP_CACHE_UNPINNED_MAX_DIRS", DEFAULT_UNPINNED_MAX_DIRS);
}

function unpinnedMaxBytesFromEnv(): number {
  return nonNegativeIntegerEnv("JAVA_LSP_CACHE_UNPINNED_MAX_BYTES", DEFAULT_UNPINNED_MAX_BYTES);
}

function nonNegativeIntegerEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined) {
    return fallback;
  }
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : fallback;
}

function readRepoCacheMeta(cacheRoot: string): RepoCacheMeta | undefined {
  try {
    return JSON.parse(readFileSync(path.join(cacheRoot, META_FILE), "utf8")) as RepoCacheMeta;
  } catch {
    return undefined;
  }
}

function lastRequestAtMillis(meta: RepoCacheMeta): number {
  const parsed = meta.lastRequestAt ? Date.parse(meta.lastRequestAt) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : 0;
}

function directoryAgeMs(cacheRoot: string, now: number): number {
  try {
    // mtime only: birthtime/ctime cannot be backdated in tests and would let a
    // freshly copied empty hash directory look "new" forever if we took max().
    return Math.max(0, now - statSync(cacheRoot).mtimeMs);
  } catch {
    return 0;
  }
}

function directorySizeBytes(root: string): number {
  let total = 0;
  const stack = [root];
  while (stack.length > 0) {
    const dir = stack.pop();
    if (!dir) {
      continue;
    }
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const next = path.join(dir, entry.name);
      try {
        if (entry.isDirectory()) {
          stack.push(next);
        } else {
          total += statSync(next).size;
        }
      } catch {
        // Skip unreadable entries; size caps are best-effort.
      }
    }
  }
  return total;
}

function hasActiveJdtls(cacheRoot: string, meta: RepoCacheMeta): boolean {
  if (meta.jdtlsPid) {
    const liveness = processLiveness(meta.jdtlsPid, meta.jdtlsProcessStartIdentity);
    return liveness !== "dead";
  }
  return existsSync(path.join(cacheRoot, "workspace", ".metadata", ".lock"));
}

function reportCleanupFailure(
  options: WorktreeCacheCleanupOptions,
  failure: WorktreeCacheCleanupFailure
): void {
  try {
    if (options.reportFailure) {
      options.reportFailure(failure);
      return;
    }
    console.error(
      `[codex-java-lsp] cache janitor ${failure.phase} failed `
        + `(repoRoot=${failure.repoRoot}, cacheRoot=${failure.cacheRoot}, lockPath=${failure.lockPath})`,
      failure.error
    );
  } catch {
    // Diagnostics are best-effort; cleanup must continue scanning other entries.
  }
}

function processLiveness(pid: number, expectedIdentity?: string): "alive" | "dead" | "unknown" {
  try {
    process.kill(pid, 0);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH" ? "dead" : "unknown";
  }
  if (!expectedIdentity) {
    return "unknown";
  }
  const currentIdentity = processStartIdentityForPid(pid);
  if (!currentIdentity) {
    return "unknown";
  }
  return currentIdentity === expectedIdentity ? "alive" : "dead";
}

function serializeCleanupOptions(
  options: WorktreeCacheCleanupOptions
): SerializedWorktreeCacheCleanupOptions {
  return {
    ...(options.cacheBase !== undefined ? { cacheBase: options.cacheBase } : {}),
    ...(options.ownershipBase !== undefined ? { ownershipBase: options.ownershipBase } : {}),
    ...(options.leaseBase !== undefined ? { leaseBase: options.leaseBase } : {}),
    ...(options.now !== undefined ? { now: options.now } : {}),
    ...(options.ttlDays !== undefined ? { ttlDays: options.ttlDays } : {}),
    ...(options.unpinnedMaxDirs !== undefined ? { unpinnedMaxDirs: options.unpinnedMaxDirs } : {}),
    ...(options.unpinnedMaxBytes !== undefined ? { unpinnedMaxBytes: options.unpinnedMaxBytes } : {}),
    ...(options.noMetaGraceMs !== undefined ? { noMetaGraceMs: options.noMetaGraceMs } : {}),
    ...(options.dryRun !== undefined ? { dryRun: options.dryRun } : {}),
    ...(options.protectedRepoRoots !== undefined
      ? { protectedRepoRoots: [...options.protectedRepoRoots] }
      : {}),
    ...(options.protectedCacheDirNames !== undefined
      ? { protectedCacheDirNames: [...options.protectedCacheDirNames] }
      : {}),
    ...(options.transport !== undefined ? { transport: options.transport } : {})
  };
}

function deserializeFailure(
  failure: SerializedWorktreeCacheCleanupFailure
): WorktreeCacheCleanupFailure {
  const err = new Error(failure.errorMessage);
  if (failure.errorName) err.name = failure.errorName;
  if (failure.errorStack) err.stack = failure.errorStack;
  if (failure.errorCode) {
    Object.assign(err, { code: failure.errorCode });
  }
  return {
    phase: failure.phase,
    repoRoot: failure.repoRoot,
    cacheRoot: failure.cacheRoot,
    lockPath: failure.lockPath,
    error: err
  };
}

function createJanitorAbortError(): Error {
  return Object.assign(new Error("cache janitor worker aborted"), { code: CACHE_JANITOR_ABORT_CODE });
}

function workerResponseError(response: CacheJanitorWorkerResponse): Error {
  if (!response.ok) {
    return Object.assign(
      new Error(response.errorMessage),
      response.errorCode ? { code: response.errorCode } : {}
    );
  }
  return new Error(`unexpected cache janitor worker response op=${response.op}`);
}

function runCacheJanitorWorker(
  request: CacheJanitorWorkerRequest,
  runOptions: CacheJanitorWorkerRunOptions
): Promise<CacheJanitorWorkerResponse> {
  if (runOptions.signal?.aborted) {
    return Promise.reject(createJanitorAbortError());
  }
  const worker = new Worker(
    new URL("./worktree-cache-cleanup-worker.js", import.meta.url),
    { execArgv: ["--disable-warning=ExperimentalWarning"] }
  );
  if (runOptions.unref) {
    worker.unref();
  }
  return new Promise<CacheJanitorWorkerResponse>((resolve, reject) => {
    let settled = false;
    const finish = (outcome: { ok: true; value: CacheJanitorWorkerResponse } | { ok: false; error: Error }) => {
      if (settled) return;
      settled = true;
      runOptions.signal?.removeEventListener("abort", onAbort);
      void worker.terminate();
      if (outcome.ok) resolve(outcome.value);
      else reject(outcome.error);
    };
    const onAbort = () => finish({ ok: false, error: createJanitorAbortError() });
    runOptions.signal?.addEventListener("abort", onAbort, { once: true });
    worker.on("message", (reply: CacheJanitorWorkerResponse) => {
      finish({ ok: true, value: reply });
    });
    worker.on("error", error => {
      finish({ ok: false, error: error instanceof Error ? error : new Error(String(error)) });
    });
    worker.on("exit", code => {
      finish({ ok: false, error: new Error(`cache janitor worker exited with code ${code}`) });
    });
    worker.postMessage(request);
  });
}
