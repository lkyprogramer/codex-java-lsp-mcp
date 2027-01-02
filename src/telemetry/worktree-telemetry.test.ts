import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import type { OwnerEvent } from "../java-index/snapshot/owner-telemetry.js";
import { createImpactTelemetry } from "./impact-telemetry.js";
import { worktreeOwnerTelemetrySink } from "./worktree-telemetry.js";

const workspaceId = "w-" + "a".repeat(40);
const notice = { workspaceId, attemptId: 1, source: "creator" } as const;
const capture = { workspaceId, trackerEpoch: "b".repeat(32), captureId: "c-1" };
const records: OwnerEvent[] = [
  { type: "worktree-notice", ...notice, receivedAt: 10, validationMs: 2, outcome: "accepted" },
  { type: "worktree-admission", ...notice, outcome: "admitted" },
  { type: "worktree-capture", ...capture, source: "prewarm", outcome: "verified", dispatchMs: 3, verifyMs: 1,
    members: 1, hashed: 1, directories: 2, sourceBytes: 24 },
  { type: "worktree-handoff", ...capture, outcome: "reused", reusedBytes: 24 },
  { type: "worktree-round", ...capture, outcome: "published", actualBuildMode: "delta", kind: "delta",
    boundAt: 30, elapsedMs: 4 },
  { type: "worktree-prewarm-settled", ...notice, outcome: "binding-present", trackerEpoch: capture.trackerEpoch }
];

test("worktree production telemetry projects six event types into the buffered daily series", async t => {
  const dir = await mkdtemp(path.join(tmpdir(), "worktree-telemetry-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const staleWorktree = "worktree-20261101.jsonl";
  const staleImpact = "impact-20261101.jsonl";
  await Promise.all([writeFile(path.join(dir, staleWorktree), "{}\n"), writeFile(path.join(dir, staleImpact), "{}\n")]);
  const env = { JAVA_LSP_TELEMETRY_DIR: dir };
  const sink = createImpactTelemetry({ env, series: "worktree", now: () => new Date("2026-12-30T00:00:00Z"), flushEveryMs: 0 });
  const record = worktreeOwnerTelemetrySink(env, sink);
  assert.ok(record);
  for (const event of records) {
    const withUnapprovedFields = { ...event, repoRoot: "/private/project", branch: "private-branch", token: "private-token" };
    record(withUnapprovedFields);
  }
  record({ type: "round", workspaceId, mode: "private/error", outcome: "failed", elapsedMs: 2, error: "private-source" });
  assert.deepEqual(await readdir(dir), [staleImpact]);
  sink.flush();

  const file = "worktree-20261230.jsonl";
  assert.deepEqual((await readdir(dir)).sort(), [staleImpact, file]);
  const text = await readFile(path.join(dir, file), "utf8");
  assert.doesNotMatch(text, /private/);
  const rows = text.trimEnd().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(rows.map(({ at, pid, ownerStartedAt, ...row }) => {
    assert.equal(pid, process.pid);
    assert.equal(ownerStartedAt, performance.timeOrigin);
    assert.ok(Number.isFinite(at));
    return row;
  }), records);
});

test("JAVA_LSP_TELEMETRY=0 disables worktree production telemetry", () => {
  const uncalled = () => assert.fail("disabled worktree telemetry must not use the sink");
  const record = worktreeOwnerTelemetrySink({ JAVA_LSP_TELEMETRY: "0" }, { record: uncalled, flush: uncalled });
  assert.equal(record, undefined);
});

test("worktree production telemetry records declined worktree-checkout events with operation, reason, and errorCode", async t => {
  const dir = await mkdtemp(path.join(tmpdir(), "worktree-checkout-telemetry-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const env = { JAVA_LSP_TELEMETRY_DIR: dir };
  const sink = createImpactTelemetry({ env, series: "worktree", now: () => new Date("2026-12-30T00:00:00Z"), flushEveryMs: 0 });
  const record = worktreeOwnerTelemetrySink(env, sink);
  assert.ok(record);

  const declinedEvents: OwnerEvent[] = [
    { type: "worktree-checkout", operation: "prepare", outcome: "declined", reason: "no-verified-base" },
    { type: "worktree-checkout", operation: "prepare", outcome: "declined", reason: "checkout-unavailable", errorCode: "EACCES" }
  ];
  for (const event of declinedEvents) {
    const withUnapprovedFields = { ...event, repoRoot: "/private/project", token: "private-token" };
    record(withUnapprovedFields);
  }
  sink.flush();

  const text = await readFile(path.join(dir, "worktree-20261230.jsonl"), "utf8");
  assert.doesNotMatch(text, /private/);
  const rows = text.trimEnd().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(rows.map(({ at, pid, ownerStartedAt, ...row }) => {
    assert.equal(pid, process.pid);
    assert.equal(ownerStartedAt, performance.timeOrigin);
    assert.ok(Number.isFinite(at));
    return row;
  }), declinedEvents);
});
