// input: Owner lifecycle events from creation notices and index preparation.
// output: Buffered worktree-YYYYMMDD.jsonl records alongside tool telemetry.
// pos: The production field whitelist. Isolated owner traces keep their existing event stream.
import { ownerTelemetrySink, type OwnerEvent } from "../java-index/snapshot/owner-telemetry.js";
import { createImpactTelemetry, telemetryEnabled, type TelemetrySink } from "./impact-telemetry.js";

let worktreeSink: TelemetrySink | undefined;

function defaultWorktreeSink(env: NodeJS.ProcessEnv): TelemetrySink {
  if (!worktreeSink) {
    const sink = createImpactTelemetry({ env, series: "worktree" });
    process.once("exit", sink.flush);
    worktreeSink = sink;
  }
  return worktreeSink;
}

export function worktreeOwnerTelemetrySink(
  env: NodeJS.ProcessEnv = process.env, sink?: TelemetrySink
): ((event: OwnerEvent) => void) | undefined {
  const isolated = ownerTelemetrySink(env);
  if (!telemetryEnabled(env)) return isolated;
  return event => {
    isolated?.(event);
    const row = worktreeTelemetryRow(event);
    if (!row) return;
    try {
      (sink ?? defaultWorktreeSink(env)).record({
        at: Date.now(), pid: process.pid, ownerStartedAt: performance.timeOrigin, ...row
      });
    } catch {
      // Telemetry setup and writes must not affect index preparation or notification decisions.
    }
  };
}

function worktreeTelemetryRow(event: OwnerEvent): Record<string, unknown> | undefined {
  switch (event.type) {
    case "worktree-notice": {
      const { type, source, workspaceId, attemptId, receivedAt, validationMs, outcome } = event;
      return { type, source, workspaceId, attemptId, receivedAt, validationMs, outcome,
        reason: event.outcome === "rejected" ? event.reason : undefined };
    }
    case "worktree-admission": {
      const { type, source, workspaceId, attemptId, outcome } = event;
      return { type, source, workspaceId, attemptId, outcome, reason: event.outcome === "skipped" ? event.reason : undefined };
    }
    case "worktree-prewarm-settled": {
      const { type, source, workspaceId, attemptId, outcome, trackerEpoch } = event;
      return { type, source, workspaceId, attemptId, outcome, trackerEpoch };
    }
    case "worktree-capture": {
      const { type, workspaceId, trackerEpoch, captureId, source, outcome, dispatchMs, verifyMs,
        members, hashed, directories, sourceBytes, countsComplete } = event;
      return { type, workspaceId, trackerEpoch, captureId, source, outcome, dispatchMs, verifyMs,
        members, hashed, directories, sourceBytes, countsComplete };
    }
    case "worktree-handoff": {
      const { type, workspaceId, trackerEpoch, captureId, outcome, reusedBytes, adoptedAt } = event;
      return { type, workspaceId, trackerEpoch, captureId, outcome, reusedBytes, adoptedAt };
    }
    case "worktree-round": {
      const { type, workspaceId, trackerEpoch, captureId, outcome, actualBuildMode, kind, boundAt, elapsedMs } = event;
      return { type, workspaceId, trackerEpoch, captureId, outcome, actualBuildMode, kind, boundAt, elapsedMs };
    }
    case "worktree-checkout": {
      const { type, operation, outcome, reason, errorCode } = event;
      return { type, operation, outcome, reason, errorCode };
    }
    default:
      return undefined;
  }
}
