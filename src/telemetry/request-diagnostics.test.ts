import assert from "node:assert/strict";
import test from "node:test";
import { parseRequestDiagnostics } from "./request-diagnostics.js";
import { formatSummary, parseTelemetryRow, summarizeTelemetry } from "./telemetry-stats.js";

test("stage observations allow only bounded metrics and known state, including zero and false", () => {
  const max = Number.MAX_SAFE_INTEGER;
  const valid = {
    failureStage: "runtime.retire", retireStep: "workspace-stop", retireWaitMs: 0,
    impactStageMs: { "impact.lexical": 0, "impact.read-plan": max }, stageEntryRemainingMs: 15000,
    hadBinding: false, sameRoundRepeat: true, prepareReason: "not-dispatched", seedState: "checking",
    seedCandidateCount: 0, detail: "summary", rgSectionsSkipped: max, rangeRequests: 0, planDegraded: false
  };
  assert.deepEqual(parseRequestDiagnostics(valid), valid);
  assert.deepEqual(parseRequestDiagnostics({
    failureStage: "runtime.秘密", retireStep: "/raw/path", retireWaitMs: -1,
    impactStageMs: { "impact.lexical": -1, "impact.read-plan": max + 1, "impact.bad": 0, "request.handler": 2 },
    stageEntryRemainingMs: 15001, hadBinding: "false", sameRoundRepeat: 0, prepareReason: "random", seedState: [],
    seedCandidateCount: 1.5, detail: "raw", rgSectionsSkipped: Infinity, rangeRequests: max + 1, planDegraded: null
  }), {});
  assert.deepEqual(parseRequestDiagnostics({ impactStageMs: ["path"] }), {});
  assert.deepEqual(parseRequestDiagnostics({ impactStageMs: { "impact.anchor": 0, unexpected: 1 } }),
    { impactStageMs: { "impact.anchor": 0 } });
});

test("request diagnostics retain measured zero and keep optional legacy data unknown", () => {
  const base = { ts: "2026-11-20T00:00:00Z", tool: "java_impact", elapsedMs: 4, error: false };
  assert.deepEqual(parseRequestDiagnostics({}), {});
  assert.deepEqual(parseRequestDiagnostics({
    indexState: "STALE", scope: "daemon", prepareMs: 0, repoHash: "/raw/path", bindingVersion: 1
  }), { scope: "daemon", prepareMs: 0, bindingVersion: 1 });
  const rows = [
    base,
    { ...base, scope: "repo", prepareMs: 0, prepareCapMs: 1000, effectiveDeadlineMs: 15000, handlerRemainingMs: 0, prepareOutcome: "none", resultKind: "AMBIGUOUS", deadlineSource: "explicit" },
    { ...base, scope: "repo", error: true, prepareMs: 1000, prepareOutcome: "capped", failureStage: "request.handler" },
    { ...base, prepareMs: -1, prepareCapMs: 15001, effectiveDeadlineMs: 15001, handlerRemainingMs: -1, prepareOutcome: "任意字段", resultKind: "arbitrary", failureStage: "/private/path" }
  ].map(row => parseTelemetryRow(JSON.stringify(row))).filter(row => row !== undefined);
  const summary = summarizeTelemetry(rows, { since: 0, until: Date.parse(base.ts) });
  assert.equal(summary.rows, 4);
  assert.deepEqual([rows[1]?.prepareCapMs, rows[1]?.effectiveDeadlineMs, rows[1]?.handlerRemainingMs], [1000, 15000, 0]);
  assert.deepEqual([rows[3]?.prepareCapMs, rows[3]?.effectiveDeadlineMs, rows[3]?.handlerRemainingMs], [undefined, undefined, undefined]);
  assert.equal(parseRequestDiagnostics({ prepareCapMs: 4000 }).prepareCapMs, 4000);
  assert.match(formatSummary(summary), /prepareP95ms=1000\(n=2\)/);
  assert.match(formatSummary(summary), /prepare=none=1,capped=1|prepare=capped=1,none=1/);
  assert.match(formatSummary(summary), /failureStage=request\.handler=1/);
  assert.match(formatSummary(summary), /result=AMBIGUOUS=1/);
  assert.doesNotMatch(JSON.stringify(summary), /任意字段|arbitrary|private\/path/);
});

test("policy telemetry keeps the requested policy and allowlists the static effective policy", () => {
  assert.deepEqual(parseRequestDiagnostics({ requestedPolicy: "auto", effectivePolicy: "fast" }),
    { requestedPolicy: "auto", effectivePolicy: "fast" });
  assert.deepEqual(parseRequestDiagnostics({ requestedPolicy: "required" }), { requestedPolicy: "required" });
  assert.deepEqual(parseRequestDiagnostics({ requestedPolicy: "private symbol", effectivePolicy: "required" }), {});
});
