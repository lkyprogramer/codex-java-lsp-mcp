import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { formatSummary, parseStatsArgs, parseTelemetryRow, percentile, readTelemetryDir, runStats, summarizeTelemetry } from "./telemetry-stats.js";

const DAY = 86400000;

test("percentile uses nearest rank and is 0 for no samples", () => {
  assert.equal(percentile([], 0.95), 0);
  assert.equal(percentile([7], 0.5), 7);
  assert.equal(percentile([7], 0.95), 7);
  const twenty = Array.from({ length: 20 }, (_, index) => index + 1);
  assert.equal(percentile(twenty, 0.5), 10);
  assert.equal(percentile(twenty, 0.95), 19);
  assert.equal(percentile([...twenty, 21], 0.95), 20);
});

test("rows parse counter and impact shapes; legacy rows get an explicit unknown operation", () => {
  assert.deepEqual(parseTelemetryRow('{"ts":"2026-11-17T00:00:00.000Z","tool":"java_symbol","elapsedMs":4,"ok":true}'),
    { ts: Date.parse("2026-11-17T00:00:00.000Z"), tool: "java_symbol", elapsedMs: 4, ok: true, operation: "unknown" });
  const impact = parseTelemetryRow('{"ts":"2026-11-17T00:00:00.000Z","tool":"java_impact","repoHash":"h","elapsedMs":900,"error":true,"errorCode":"DEADLINE_EXCEEDED","coldPath":true,"estimatedTokens":1200}');
  assert.equal(impact?.ok, false);
  assert.equal(impact?.operation, "-");
  assert.equal(impact?.errorCode, "DEADLINE_EXCEEDED");
  assert.equal(impact?.coldPath, true);
  assert.equal(impact?.estimatedTokens, 1200);
  for (const bad of ["", "not json", "[]", '{"tool":"java_status","elapsedMs":1,"ok":true}', '{"ts":"x","tool":"java_status","elapsedMs":1,"ok":true}',
    '{"ts":"2026-11-17T00:00:00Z","tool":"java_status","elapsedMs":"1","ok":true}', '{"ts":"2026-11-17T00:00:00Z","tool":"java_status","elapsedMs":1}']) {
    assert.equal(parseTelemetryRow(bad), undefined, bad);
  }
});

test("summary groups by tool and operation, keeps the window, and counts errors, states, starts and cold paths", () => {
  const base = Date.parse("2026-11-17T00:00:00.000Z");
  const row = (offset: number, extra: Record<string, unknown>) => ({ ts: base + offset, tool: "java_symbol", operation: "query", elapsedMs: 10, ok: true, ...extra });
  const rows = [
    row(-1, { elapsedMs: 99999 }),
    row(0, { indexState: "FRESH" }),
    row(1, { elapsedMs: 30, ok: false, errorCode: "INDEX_PARTIAL", indexState: "NOT_READY" }),
    row(2, { operation: "references", elapsedMs: 5000 }),
    row(3, { tool: "java_status", operation: "-", start: true }),
    row(4, { tool: "java_impact", operation: "-", coldPath: true, estimatedTokens: 800 }),
    row(5, { tool: "java_impact", operation: "-", coldPath: false, estimatedTokens: 400 }),
    row(DAY + 1, { elapsedMs: 88888 })
  ];
  const summary = summarizeTelemetry(rows, { since: base, until: base + DAY }, 3);
  assert.equal(summary.rows, 6);
  assert.equal(summary.malformed, 3);
  assert.equal(summary.firstTs, "2026-11-17T00:00:00.000Z");
  const group = (tool: string, operation: string) => summary.groups.find(item => item.tool === tool && item.operation === operation);
  assert.deepEqual(group("java_symbol", "query"), {
    tool: "java_symbol", operation: "query", calls: 2, ok: 1, okRate: 0.5, p50Ms: 10, p95Ms: 30, maxMs: 30,
    okDenominator: 2, okUnknown: 0,
    errorCodes: { INDEX_PARTIAL: 1 }, indexStates: { FRESH: 1, NOT_READY: 1 }
  });
  assert.equal(group("java_symbol", "references")?.calls, 1);
  assert.equal(group("java_status", "-")?.startCalls, 1);
  assert.equal(group("java_impact", "-")?.coldPath, 1);
  assert.equal(group("java_impact", "-")?.tokensP50, 400);
  assert.deepEqual(summary.slowest.map(item => item.elapsedMs), [5000, 30, 10, 10, 10, 10]);
  const text = formatSummary(summary);
  assert.match(text, /java_symbol\treferences\t1\t100\.0\t5000\t5000\t5000/);
  assert.match(text, /java_impact\t-\t2\t100\.0\t.*cold=1 slow=0 tokensP50=400\(n=2\)/);
});

test("empty window summarizes to zero without first/last timestamps", () => {
  const summary = summarizeTelemetry([], { since: 0, until: DAY });
  assert.deepEqual([summary.rows, summary.groups.length, summary.slowest.length, "firstTs" in summary], [0, 0, 0, false]);
  assert.match(formatSummary(summary), /0 calls; malformed lines 0/);
});

test("directory reading skips day files before the window and counts malformed lines", async t => {
  const dir = await mkdtemp(path.join(tmpdir(), "telemetry-stats-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(path.join(dir, "impact-20261101.jsonl"), '{"ts":"2026-11-01T10:00:00Z","tool":"java_status","elapsedMs":1,"ok":true}\n');
  await writeFile(path.join(dir, "impact-20261116.jsonl"), '{"ts":"2026-11-16T05:00:00Z","tool":"java_status","elapsedMs":1,"ok":true}\n{"ts":"2026-11-16T05:00:01Z","tool":"java_st\n\n');
  await writeFile(path.join(dir, "impact-20261117.jsonl"), '{"ts":"2026-11-17T01:00:00Z","tool":"java_symbol","operation":"query","elapsedMs":2,"ok":true}\n');
  await writeFile(path.join(dir, "notes.txt"), "ignored\n");
  const read = await readTelemetryDir(dir, Date.parse("2026-11-16T12:00:00Z"));
  assert.deepEqual([read.files, read.rows.length, read.malformed], [2, 2, 1]);
  const json = JSON.parse(await runStats(["--dir", dir, "--since", "1d", "--json"], Date.parse("2026-11-17T12:00:00Z")));
  assert.equal(json.rows, 1, "the row before since is outside the window though its file was read");
  assert.equal(json.groups[0].operation, "query");
});

test("stats separates the impact plan return rate from protocol success and legacy unknowns", async t => {
  const dir = await mkdtemp(path.join(tmpdir(), "telemetry-stats-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const detail = { tool: "java_impact", elapsedMs: 10, error: false };
  const rows = [
    { ...detail, resultKind: "PLAN" },
    { ...detail, resultKind: "NOT_READY" },
    { ...detail, resultKind: "AMBIGUOUS" },
    { ...detail, resultKind: "NOT_FOUND" },
    { ...detail, resultKind: "REJECTED" },
    { ...detail, error: true, errorCode: "DEADLINE_EXCEEDED" },
    detail,
    { tool: "java_symbol", operation: "query", elapsedMs: 10, ok: true }
  ];
  const jsonl = rows.map(row => JSON.stringify({ ts: "2026-11-17T01:00:00Z", ...row })).join("\n");
  await writeFile(path.join(dir, "impact-20261117.jsonl"), `${jsonl}\n`);
  await writeFile(path.join(dir, "impact-20261116.jsonl"), `${JSON.stringify({ ts: "2026-11-16T01:00:00Z", ...detail })}\n`);
  const args = ["--dir", dir, "--since", "1d"];
  const now = Date.parse("2026-11-17T12:00:00Z");
  const json = JSON.parse(await runStats([...args, "--json"], now));
  assert.equal(json.groups[0].okRate, 6 / 7);
  assert.deepEqual(json.groups[0].planOutcome, { returned: 1, noPlan: 4, errors: 1, unknown: 1, denominator: 6, rate: 1 / 6 });
  assert.deepEqual(json.groups[0].requestDiagnostics.resultKinds, { PLAN: 1, NOT_READY: 1, AMBIGUOUS: 1, NOT_FOUND: 1, REJECTED: 1 });
  assert.equal(json.groups[1].planOutcome, undefined);
  const text = await runStats(args, now);
  assert.match(text, /java_impact\t-\t7\t85\.7\t.*plan%=16\.7\(1\/6\) noPlan=4 errors=1 unknown=1/);
  const legacy = JSON.parse(await runStats([...args, "--json"], now - DAY));
  assert.deepEqual(legacy.groups[0].planOutcome, { returned: 0, noPlan: 0, errors: 0, unknown: 1, denominator: 0 });
  assert.match(await runStats(args, now - DAY), /java_impact\t-\t1\t100\.0\t.*plan%=n\/a\(0\/0\) noPlan=0 errors=0 unknown=1/);
});

test("stats locates failed requests and reports observed stage durations without filling gaps", async t => {
  const dir = await mkdtemp(path.join(tmpdir(), "telemetry-stats-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const ts = "2026-12-29T01:00:00Z";
  const base = { ts, tool: "java_impact", elapsedMs: 20, error: false };
  const rows = [
    { ...base, error: true, errorCode: "DEADLINE_EXCEEDED", failureStage: "runtime.retire",
      retireWaitMs: 20, retireStep: "workspace-stop" },
    { ...base, error: true, errorCode: "CANCELLED", failureStage: "impact.lexical",
      impactStageMs: { "impact.symbol": 0, "impact.lexical": 17 }, stageEntryRemainingMs: 0 },
    { ...base, resultKind: "PLAN", planDegraded: true, rgSectionsSkipped: 1, rangeRequests: 0,
      requestedPolicy: "auto", effectivePolicy: "fast", detail: "summary",
      impactStageMs: { "impact.symbol": 3 }, stageEntryRemainingMs: 10 },
    { ...base, resultKind: "PLAN", planDegraded: false, rgSectionsSkipped: 0, rangeRequests: Number.MAX_SAFE_INTEGER },
    { ...base, resultKind: "PLAN", rangeRequests: Number.MAX_SAFE_INTEGER + 1 },
    { ...base, resultKind: "NOT_READY", planDegraded: true, prepareMs: 20, hadBinding: false, sameRoundRepeat: false,
      prepareReason: "first-seed-cap", seedState: "checking" },
    { ...base, failureStage: "private/日本語", impactStageMs: { "private/日本語": 42, "impact.lexical": -1 },
      stageEntryRemainingMs: -1, planDegraded: "true" }
  ];
  const lines = rows.map(row => JSON.stringify(row)).join("\n");
  await writeFile(path.join(dir, "impact-20261229.jsonl"), `${lines}\n{"ts":\n`);
  const args = ["--dir", dir, "--since", "1d"];
  const now = Date.parse(ts);
  const output = await runStats([...args, "--json"], now);
  const json = JSON.parse(output);
  const group = json.groups[0];
  assert.equal(json.malformed, 1);
  assert.deepEqual(group.errorCodes, { DEADLINE_EXCEEDED: 1, CANCELLED: 1 });
  assert.equal(group.okRate, 5 / 7);
  assert.equal(group.okDenominator, 7);
  assert.equal(group.okUnknown, 0);
  assert.deepEqual(group.planOutcome, { returned: 3, noPlan: 1, errors: 2, unknown: 1, denominator: 6, rate: 0.5 });
  assert.deepEqual(group.planDegradation, { degraded: 1, full: 1, unknown: 1, denominator: 2, rate: 0.5 });
  const diagnostics = group.requestDiagnostics;
  assert.deepEqual(diagnostics.failureStages, { "runtime.retire": 1, "impact.lexical": 1 });
  assert.deepEqual(diagnostics.retireSteps, { "workspace-stop": 1 });
  assert.deepEqual(diagnostics.prepareReasons, { "first-seed-cap": 1 });
  assert.deepEqual(diagnostics.seedStates, { checking: 1 });
  assert.deepEqual(diagnostics.requestedPolicies, { auto: 1 });
  assert.deepEqual(diagnostics.effectivePolicies, { fast: 1 });
  assert.deepEqual(diagnostics.details, { summary: 1 });
  assert.deepEqual(diagnostics.impactStages, {
    "impact.symbol": { known: 2, missing: 5, p50: 0, p95: 3 },
    "impact.lexical": { known: 1, missing: 6, p50: 17, p95: 17 }
  });
  assert.deepEqual(diagnostics.metrics.prepareMs, { known: 1, missing: 6, p50: 20, p95: 20 });
  assert.deepEqual(diagnostics.metrics.retireWaitMs, { known: 1, missing: 6, p50: 20, p95: 20 });
  assert.deepEqual(diagnostics.metrics.stageEntryRemainingMs, { known: 2, missing: 5, p50: 0, p95: 10 });
  assert.deepEqual(diagnostics.metrics.seedCandidateCount, { known: 0, missing: 7 });
  assert.deepEqual(diagnostics.metrics.rgSectionsSkipped, { known: 2, missing: 5, p50: 0, p95: 1 });
  assert.deepEqual(diagnostics.metrics.rangeRequests, { known: 2, missing: 5, p50: 0, p95: Number.MAX_SAFE_INTEGER });
  assert.deepEqual(diagnostics.hadBinding, { false: 1 });
  assert.deepEqual(diagnostics.sameRoundRepeat, { false: 1 });
  assert.doesNotMatch(output, /private\/日本語/);
  const text = await runStats(args, now);
  assert.match(text, /ok=5\/7 okUnknown=0/);
  assert.match(text, /degraded%=50\.0\(1\/2\) full=1 unknown=1/);
  assert.match(text, /impact\.lexical\(n=1,missing=6,p50=17,p95=17\)/);
  assert.match(text, /seedCandidateCount\(n=0,missing=7\)/);
});

test("arguments require an absolute directory and a bounded day window", () => {
  assert.deepEqual(parseStatsArgs(["--dir", "/x"]), { dir: "/x", sinceDays: 7, json: false });
  assert.deepEqual(parseStatsArgs(["--dir", "/x", "--since", "365d", "--json"]), { dir: "/x", sinceDays: 365, json: true });
  assert.throws(() => parseStatsArgs([]), /--dir/);
  assert.throws(() => parseStatsArgs(["--dir", "relative"]), /--dir/);
  for (const since of ["0d", "366d", "7", "7h", ""]) assert.throws(() => parseStatsArgs(["--dir", "/x", "--since", since]), /--since/, since);
  assert.throws(() => parseStatsArgs(["--dir", "/x", "--bogus"]), /unknown argument/);
});

test("slow calls are not cold, an unknown cost is not zero, and query rows split by backend", () => {
  const line = (extra: Record<string, unknown>) => JSON.stringify({ ts: "2026-11-19T00:00:00.000Z", elapsedMs: 3000, ...extra });
  const legacySlow = parseTelemetryRow(line({ tool: "java_impact", error: false, coldPath: true, coldPathHeuristic: true, estimatedTokens: 50 }));
  assert.equal(legacySlow?.coldPath, false);
  assert.equal(legacySlow?.slow, true);
  const legacyFailed = parseTelemetryRow(line({ tool: "java_impact", error: true, coldPath: false, estimatedTokens: 0 }));
  assert.equal(legacyFailed?.estimatedTokens, undefined, "a failed impact's 0 was a missing cost");
  const measuredZero = parseTelemetryRow(line({ tool: "java_impact", error: false, coldPath: false, estimatedTokens: 0, semanticUsed: true }));
  assert.equal(measuredZero?.estimatedTokens, 0);
  const rows = [
    legacySlow, legacyFailed, measuredZero,
    parseTelemetryRow(line({ tool: "java_impact", error: false, coldPath: true, estimatedTokens: 90 })),
    parseTelemetryRow(line({ tool: "java_symbol", operation: "query", backend: "static", ok: true })),
    parseTelemetryRow(line({ tool: "java_symbol", operation: "query", backend: "jdt", ok: false, errorCode: "DEADLINE_EXCEEDED" })),
    parseTelemetryRow(line({ tool: "java_symbol", operation: "query", ok: true }))
  ].flatMap(row => row ? [row] : []);
  assert.equal(rows.length, 7);
  const summary = summarizeTelemetry(rows, { since: 0, until: Date.parse("2026-11-20T00:00:00.000Z") });
  const impact = summary.groups.find(group => group.tool === "java_impact");
  assert.deepEqual([impact?.calls, impact?.coldPath, impact?.slow, impact?.semanticUsed, impact?.tokensKnown, impact?.tokensP50], [4, 1, 1, 1, 3, 50]);
  const query = summary.groups.filter(group => group.tool === "java_symbol").map(group => [group.backend ?? "-", group.calls, group.ok]);
  assert.deepEqual(query.sort(), [["-", 1, 1], ["jdt", 1, 0], ["static", 1, 1]]);
  const text = formatSummary(summary);
  assert.match(text, /java_symbol\tquery\/jdt\t1\t0\.0/);
  assert.match(text, /cold=1 slow=1 jdtUsed=1 tokensP50=50\(n=3\)/);
});

test("static query stats exclude legacy rows and preserve observed zero counts", () => {
  const iso = "2026-12-10T00:00:00Z";
  const base = { tool: "java_symbol", ts: iso, elapsedMs: 12, ok: true, operation: "query", backend: "static" };
  const parse = (symbolQuery?: unknown, extra?: Record<string, unknown>) =>
    parseTelemetryRow(JSON.stringify({ ...base, symbolQuery, ...extra }));
  const rows = [
    parse({ exact: "match", candidates: 1, sourcePreviews: 1 }),
    parse({ exact: "ambiguous", candidates: 2, sourcePreviews: 1 }),
    parse({ exact: "miss", candidates: 0, sourcePreviews: 0 }),
    parse({ candidates: 8, sourcePreviews: 1 }),
    parse(),
    parse({ exact: "miss", candidates: 0, sourcePreviews: 1 }),
    parse({ exact: "miss", candidates: 0, sourcePreviews: 0 }, { ok: false }),
    parse({ exact: "match", candidates: 1, sourcePreviews: 1 }, { backend: "jdt" })
  ].filter(row => row !== undefined);
  assert.equal(rows.length, 8);
  const since = Date.parse(iso);
  const summary = summarizeTelemetry(rows, { since, until: since });
  const group = summary.groups.find(group => group.backend === "static");
  assert.deepEqual(group?.symbolQuery, {
    sampled: 4, exact: { match: 1, ambiguous: 1, miss: 1 }, candidatesP50: 1, sourcePreviewsP50: 1
  });
  assert.equal(summary.groups.find(group => group.backend === "jdt")?.symbolQuery, undefined);
  assert.match(formatSummary(summary), /symbolQuery=4 exact=ambiguous=1,match=1,miss=1 candidatesP50=1 sourcePreviewsP50=1/);
});
