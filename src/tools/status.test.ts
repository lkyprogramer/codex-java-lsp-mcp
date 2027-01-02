import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";
import { javaStatusFromMemory, statusSchema } from "./status.js";
import type { ResolvedRepo } from "../repo-resolver.js";

test("status summary and diagnostics expose cold-index preparation without probing the repo", () => {
  const repoRoot = "/repos/试卷 cold workspace";
  const resolved: ResolvedRepo = {
    repoRoot, repoHash: "cold", rootSource: "explicit", aliases: [], layoutProfile: "generic-java",
    pinned: true,
    worktree: { repoRoot, repoHash: "cold", isLinkedWorktree: false }
  };
  const preparation = { state: "RETRYING" as const, lastError: "capture failed", retryInMs: 5000 };
  for (const detail of [undefined, "diagnostic"] as const) {
    const result = javaStatusFromMemory({ resolved, labels: { state: "NOT_READY" }, indexPreparation: preparation }, { start: false, detail });
    const guidance = result.indexPreparation;
    assert.ok(guidance && typeof guidance === "object" && "instructions" in guidance);
    const { instructions, ...metadata } = guidance;
    assert.match(String(instructions), /original tool call/);
    assert.deepEqual(metadata, {
      ...preparation, retryAfterMs: 5000,
      nextAction: { tool: "java_status", arguments: { repoRoot, start: false } }
    });
    for (const phase of ["NOT_STARTED", "BUILDING", "SCHEDULED", "UNAVAILABLE"] as const) {
      const status = javaStatusFromMemory({ resolved, labels: { state: "NOT_READY" }, indexPreparation: { state: phase } }, { start: false, detail });
      const advice = status.indexPreparation;
      assert.ok(advice && typeof advice === "object" && "instructions" in advice, phase);
      if (phase === "BUILDING" || phase === "SCHEDULED") {
        assert.deepEqual("nextAction" in advice && advice.nextAction, { tool: "java_status", arguments: { repoRoot, start: false } });
        assert.equal("retryAfterMs" in advice && advice.retryAfterMs, 1000);
      } else {
        assert.equal("nextAction" in advice, false);
        assert.equal("retryAfterMs" in advice, false);
        assert.match(String(advice.instructions), phase === "NOT_STARTED" ? /java_symbol.*java_impact/ : /unavailable/);
      }
    }
    assert.equal(result.repoRoot, repoRoot);
    assert.equal(result.runtime, "NONE");
    assert.deepEqual(result.indexView, { state: "NOT_READY" });
  }
  const ready = javaStatusFromMemory({ resolved, labels: { state: "FRESH", snapshotId: "snapshot-held" } }, { start: false });
  assert.equal(Object.hasOwn(ready, "indexPreparation"), false);
  const explicitCompact = javaStatusFromMemory(
    { resolved, labels: { state: "FRESH", snapshotId: "snapshot-held" } },
    z.object(statusSchema).parse({ start: false, detail: "compact" })
  );
  assert.deepEqual(explicitCompact, ready);
  assert.equal(explicitCompact.version, 2);
  const explicitSummary = javaStatusFromMemory(
    { resolved, labels: { state: "FRESH", snapshotId: "snapshot-held" } },
    z.object(statusSchema).parse({ start: false, detail: "summary" })
  );
  assert.equal(Object.hasOwn(explicitSummary, "version"), false);
  assert.equal(explicitSummary.rootSource, "explicit");
});

test("start=true reports permanent retirement and the same in-memory index state", () => {
  const repoRoot = "/repos/试卷";
  const resolved: ResolvedRepo = {
    repoRoot, repoHash: "cold", rootSource: "explicit", aliases: ["demo"], layoutProfile: "generic-java",
    pinned: true, worktree: { repoRoot, repoHash: "cold", isLinkedWorktree: false }
  };
  const labels = { state: "FRESH", workspaceId: "ws-1", snapshotId: "snap-1", bindingVersion: 2 } as const;
  for (const detail of [undefined, "compact", "summary", "diagnostic"] as const) {
    const state = { resolved, labels };
    const result = javaStatusFromMemory(state, { start: true, detail });
    const regular = javaStatusFromMemory(state, { start: false, detail });
    assert.deepEqual(result.indexView, regular.indexView);
    assert.equal(result.started, false);
    assert.deepEqual(result.lsp, { enabled: false, reason: "JDT_REMOVED" });
    assert.match(String(result.note), /permanently retired/);
    assert.doesNotMatch(JSON.stringify(result), /enableHint|register-alias/);
  }
});

test("javaStatusFromMemory surfaces optional quarantine summary across all detail levels", () => {
  const repoRoot = "/repos/试卷 quarantine";
  const resolved: ResolvedRepo = {
    repoRoot, repoHash: "q1", rootSource: "explicit", aliases: [], layoutProfile: "generic-java",
    pinned: true, worktree: { repoRoot, repoHash: "q1", isLinkedWorktree: false }
  };
  const quarantine = { reason: "verification_failed" as const, message: "checksum mismatch", snapshotId: "s-bad-123" };
  for (const detail of [undefined, "compact", "summary", "diagnostic"] as const) {
    const result = javaStatusFromMemory(
      { resolved, labels: { state: "NOT_READY" }, indexPreparation: { state: "BUILDING", phase: "full", quarantine } },
      { start: false, detail }
    );
    assert.deepEqual(result.quarantine, quarantine);
    const prep = result.indexPreparation as { quarantine?: unknown; instructions?: string };
    assert.deepEqual(prep.quarantine, quarantine);
    assert.match(String(prep.instructions), /quarantined \(verification_failed: checksum mismatch\)/);
  }
});
