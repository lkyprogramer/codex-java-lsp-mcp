// input: Serialized cache janitor cleanup or abandoned JDT reap requests from parent thread.
// output: Plain-data WorktreeCacheCleanupResult (plus relayed failures) or reaped process count.
// pos: Ephemeral worker thread entrypoint keeping sync fs walks, rmSync, ps, and Atomics.wait off the event loop.
import { parentPort } from "node:worker_threads";
import type { RepoOwnerTransport } from "./repo-ownership-lease.js";
import {
  cleanupStaleWorktreeCaches,
  reapAbandonedWorkspaceJdtls,
  type WorktreeCacheCleanupFailure,
  type WorktreeCacheCleanupOptions,
  type WorktreeCacheCleanupResult
} from "./worktree-cache-cleanup.js";

export type SerializedWorktreeCacheCleanupOptions = {
  cacheBase?: string;
  ownershipBase?: string;
  leaseBase?: string;
  now?: number;
  ttlDays?: number;
  unpinnedMaxDirs?: number;
  unpinnedMaxBytes?: number;
  noMetaGraceMs?: number;
  dryRun?: boolean;
  protectedRepoRoots?: string[];
  protectedCacheDirNames?: string[];
  transport?: RepoOwnerTransport;
};

export type SerializedWorktreeCacheCleanupFailure = {
  phase: WorktreeCacheCleanupFailure["phase"];
  repoRoot: string;
  cacheRoot: string;
  lockPath: string;
  errorMessage: string;
  errorName?: string;
  errorStack?: string;
  errorCode?: string;
};

export type CacheJanitorWorkerRequest =
  | { op: "cleanup"; options: SerializedWorktreeCacheCleanupOptions }
  | { op: "reap"; cacheBase?: string };

export type CacheJanitorWorkerResponse =
  | {
    ok: true;
    op: "cleanup";
    result: WorktreeCacheCleanupResult;
    failures: SerializedWorktreeCacheCleanupFailure[];
  }
  | {
    ok: true;
    op: "reap";
    killed: number;
  }
  | {
    ok: false;
    op: CacheJanitorWorkerRequest["op"];
    errorMessage: string;
    errorCode?: string;
  };

export function executeCacheJanitorWorkerRequest(
  request: CacheJanitorWorkerRequest
): CacheJanitorWorkerResponse {
  try {
    if (request.op === "reap") {
      return {
        ok: true,
        op: "reap",
        killed: reapAbandonedWorkspaceJdtls(request.cacheBase)
      };
    }
    const failures: SerializedWorktreeCacheCleanupFailure[] = [];
    const options = deserializeCleanupOptions(request.options, failure => {
      failures.push(serializeFailure(failure));
    });
    const result = cleanupStaleWorktreeCaches(options);
    return { ok: true, op: "cleanup", result, failures };
  } catch (error) {
    const code = errorCodeOf(error);
    return {
      ok: false,
      op: request.op,
      errorMessage: error instanceof Error ? error.message : String(error),
      ...(code !== undefined ? { errorCode: code } : {})
    };
  }
}

function deserializeCleanupOptions(
  serialized: SerializedWorktreeCacheCleanupOptions,
  reportFailure: (failure: WorktreeCacheCleanupFailure) => void
): WorktreeCacheCleanupOptions {
  return {
    ...(serialized.cacheBase !== undefined ? { cacheBase: serialized.cacheBase } : {}),
    ...(serialized.ownershipBase !== undefined ? { ownershipBase: serialized.ownershipBase } : {}),
    ...(serialized.leaseBase !== undefined ? { leaseBase: serialized.leaseBase } : {}),
    ...(serialized.now !== undefined ? { now: serialized.now } : {}),
    ...(serialized.ttlDays !== undefined ? { ttlDays: serialized.ttlDays } : {}),
    ...(serialized.unpinnedMaxDirs !== undefined ? { unpinnedMaxDirs: serialized.unpinnedMaxDirs } : {}),
    ...(serialized.unpinnedMaxBytes !== undefined ? { unpinnedMaxBytes: serialized.unpinnedMaxBytes } : {}),
    ...(serialized.noMetaGraceMs !== undefined ? { noMetaGraceMs: serialized.noMetaGraceMs } : {}),
    ...(serialized.dryRun !== undefined ? { dryRun: serialized.dryRun } : {}),
    ...(serialized.protectedRepoRoots !== undefined
      ? { protectedRepoRoots: new Set(serialized.protectedRepoRoots) }
      : {}),
    ...(serialized.protectedCacheDirNames !== undefined
      ? { protectedCacheDirNames: new Set(serialized.protectedCacheDirNames) }
      : {}),
    ...(serialized.transport !== undefined ? { transport: serialized.transport } : {}),
    reportFailure
  };
}

function serializeFailure(failure: WorktreeCacheCleanupFailure): SerializedWorktreeCacheCleanupFailure {
  const err = failure.error;
  if (err instanceof Error) {
    const code = errorCodeOf(err);
    return {
      phase: failure.phase,
      repoRoot: failure.repoRoot,
      cacheRoot: failure.cacheRoot,
      lockPath: failure.lockPath,
      errorMessage: err.message,
      errorName: err.name,
      ...(err.stack !== undefined ? { errorStack: err.stack } : {}),
      ...(code !== undefined ? { errorCode: code } : {})
    };
  }
  return {
    phase: failure.phase,
    repoRoot: failure.repoRoot,
    cacheRoot: failure.cacheRoot,
    lockPath: failure.lockPath,
    errorMessage: String(err)
  };
}

function errorCodeOf(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

if (parentPort) {
  const port = parentPort;
  port.on("message", (request: CacheJanitorWorkerRequest) => {
    const response = executeCacheJanitorWorkerRequest(request);
    port.postMessage(response);
    port.close();
  });
}
