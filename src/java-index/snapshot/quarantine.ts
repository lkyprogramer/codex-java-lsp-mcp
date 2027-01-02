// input: SnapshotStore quarantine records, startup recovery reports, and owner reclaim callbacks.
// output: Structured quarantine diagnostics, startup recovery logging, and bounded quarantine reclamation.
// pos: Shared quarantine contract across SnapshotStore, IndexOwner, readiness, and status surfaces.
import { statfs } from "node:fs/promises";

export const DEFAULT_QUARANTINE_RETENTION_MS = 48 * 60 * 60 * 1000;

/** Bytes an unprivileged writer may still use on the volume holding `directory`; undefined if unknown. */
export async function volumeFreeBytes(directory: string): Promise<number | undefined> {
  try {
    const info = await statfs(directory);
    return Number(info.bavail) * Number(info.bsize);
  } catch { return undefined; }
}

export type QuarantineReason = "incompatible_schema" | "verification_failed" | "manifest_mismatch" | "unreadable_binding";

export type QuarantineRecord = {
  workspaceId: string;
  canonicalRoot?: string;
  snapshotId?: string;
  bindingVersion?: number;
  reason: QuarantineReason;
  message: string;
  quarantinedAt: number;
};

export type QuarantineSummary = {
  reason: QuarantineReason;
  message: string;
  snapshotId?: string;
};

export type InvalidBindingEntry = {
  workspaceId: string;
  reason: QuarantineReason;
  error: string;
  snapshotId?: string;
  bindingVersion?: number;
};

export type StartupRecoverySummary = {
  invalidBindings: InvalidBindingEntry[];
  unboundSnapshots: string[];
  staleJobs: string[];
};

export function summarizeQuarantine(record: QuarantineRecord | undefined): QuarantineSummary | undefined {
  if (!record) return undefined;
  return {
    reason: record.reason,
    message: record.message,
    ...(record.snapshotId !== undefined ? { snapshotId: record.snapshotId } : {})
  };
}

export function summarizeStartupRecovery(recovery: {
  invalidBindings: InvalidBindingEntry[];
  unboundSnapshots: string[];
  staleJobs: string[];
}): StartupRecoverySummary {
  return {
    invalidBindings: recovery.invalidBindings.map(entry => ({ ...entry })),
    unboundSnapshots: [...recovery.unboundSnapshots],
    staleJobs: [...recovery.staleJobs]
  };
}

export function logStartupQuarantine(summary: StartupRecoverySummary): void {
  if (summary.invalidBindings.length === 0) return;
  console.warn(
    "[codex-java-lsp] startup quarantined invalid bindings",
    JSON.stringify({
      invalidBindings: summary.invalidBindings,
      unboundSnapshots: summary.unboundSnapshots.length,
      staleJobs: summary.staleJobs.length
    })
  );
}

/**
 * Reclaim expired or disk-pressured quarantined bindings without disrupting in-flight rounds.
 * Retires an idle tracker for the workspace before unlinking its binding.
 */
export async function reclaimQuarantinedWorkspaces(input: {
  candidates: readonly QuarantineRecord[];
  stopped: () => boolean;
  roundInFlight: (canonicalRoot: string) => boolean;
  hasTracker: (canonicalRoot: string) => boolean;
  retireAndReclaim: (canonicalRoot: string, action: () => Promise<void>) => Promise<void> | undefined;
  reclaim: (workspaceId: string) => Promise<{ reclaimed: boolean }>;
  onReclaimed?: (record: QuarantineRecord) => void;
}): Promise<string[]> {
  const removed: string[] = [];
  for (const record of input.candidates) {
    if (input.stopped()) break;
    const root = record.canonicalRoot;
    if (root && input.roundInFlight(root)) continue;
    const finish = async () => {
      const result = await input.reclaim(record.workspaceId);
      if (result.reclaimed) {
        removed.push(record.workspaceId);
        input.onReclaimed?.(record);
      }
    };
    if (root && input.hasTracker(root)) {
      const retired = input.retireAndReclaim(root, finish);
      if (retired) await retired.catch(() => undefined);
    } else {
      await finish().catch(() => undefined);
    }
  }
  return removed;
}
