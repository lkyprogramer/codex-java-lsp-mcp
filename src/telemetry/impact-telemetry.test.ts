import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync } from "node:fs";
import { mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import test from "node:test";
import { DeadlineBudget } from "../runtime/deadline-budget.js";
import { repoHash } from "../path-utils.js";
import {
  beginRetireWait,
  buildImpactDetail,
  buildToolCounter,
  createImpactTelemetry,
  noteImpactStage,
  noteTelemetryHydratePhases,
  noteTelemetryRepoHash,
  noteTelemetryRequest,
  recordToolInvocation,
  resetImpactTelemetryForTests,
  symbolBackend,
  telemetryEnabled,
  withTelemetryRequestScope
} from "./impact-telemetry.js";

test("telemetryEnabled is off only when JAVA_LSP_TELEMETRY=0", () => {
  assert.equal(telemetryEnabled({}), true);
  assert.equal(telemetryEnabled({ JAVA_LSP_TELEMETRY: "0" }), false);
  assert.equal(telemetryEnabled({ JAVA_LSP_TELEMETRY: "1" }), true);
});

test("impact detail records required fields and omits source paths and contents", () => {
  const repoRoot = "/Users/demo/exam-parent-v3";
  const value = {
    repoHash: "fc2fdfc87e0f",
    readPlan: [{ fileId: "a" }, { fileId: "b" }],
    cost: { readBytes: 4096, estimatedTokens: 120, resultBytes: 800, suppressedRawBytes: 0 },
    metrics: { phaseMs: { hydrateSnapshot: 12 } }
  };
  const row = buildImpactDetail({
    args: {
      repoRoot,
      mode: "balanced",
      verbosity: "standard",
      file: "exam-service/src/main/java/PayService.java",
      line: 10,
      column: 1
    },
    value,
    elapsedMs: 12.4,
    error: false,
    now: new Date("2026-08-24T15:00:00.000Z")
  });
  const encoded = JSON.stringify(row);
  assert.equal(row.ts, "2026-08-24T15:00:00.000Z");
  assert.equal(row.tool, "java_impact");
  assert.equal(row.repoHash, "fc2fdfc87e0f");
  assert.equal(row.mode, "balanced");
  assert.equal(row.verbosity, "standard");
  assert.equal(row.anchorsCount, 1);
  assert.equal(row.readPlanItems, 2);
  assert.equal(row.plannedSourceBytes, 4096);
  assert.equal(row.estimatedTokens, 120);
  assert.equal(row.elapsedMs, 12);
  assert.equal(row.coldPath, true);
  assert.equal(row.error, false);
  assert.equal(encoded.includes("PayService.java"), false);
  assert.equal(encoded.includes("class "), false);
  assert.equal(encoded.includes(repoRoot), false);
});

test("impact telemetry normalizes detail and legacy verbosity into the same buckets", () => {
  for (const [args, expected] of [
    [{}, "compact"],
    [{ detail: "compact" }, "compact"],
    [{ detail: "summary" }, "standard"],
    [{ verbosity: "standard" }, "standard"],
    [{ detail: "summary", verbosity: "standard" }, "standard"],
    [{ detail: "diagnostic" }, "diagnostic"],
    [{ verbosity: "diagnostic" }, "diagnostic"]
  ] as const) {
    assert.equal(buildImpactDetail({ args, value: {}, elapsedMs: 1, error: false }).verbosity, expected);
  }
});

test("failed impact calls never serialize unvalidated detail or legacy verbosity", () => {
  const source = "私有路径/Pay.java class Pay {}";
  for (const args of [{ verbosity: source }, { detail: source }, { verbosity: "" },
    { detail: "compact", verbosity: "standard" }, { detail: "summary", verbosity: source }]) {
    const row = buildImpactDetail({ args, value: undefined, elapsedMs: 1, error: true, errorCode: "INVALID_INPUT" });
    assert.equal(row.verbosity, undefined);
    assert.equal(JSON.stringify(row).includes(source), false);
  }
});

test("impact hashes repoRoot when result has no repoHash", () => {
  const repoRoot = "/tmp/java-lsp-telemetry-hash";
  const row = buildImpactDetail({
    args: { repoRoot, anchors: [{ file: "A.java", line: 1, column: 1 }] },
    value: { cost: { estimatedTokens: 3, readBytes: 12 } },
    elapsedMs: 5,
    error: false
  });
  assert.equal(row.repoHash, repoHash(repoRoot));
  assert.equal(row.anchorsCount, 1);
  assert.equal(row.coldPath, false);
  assert.equal(row.coldPathHeuristic, undefined);
});

test("impact counts compact contexts that have spans as readPlanItems", () => {
  const row = buildImpactDetail({
    args: {
      projectId: "exam-parent",
      mode: "balanced",
      verbosity: "standard",
      anchors: [{ file: "PayService.java", line: 10, column: 1 }]
    },
    value: {
      version: 1,
      target: { file: "PayService.java", symbol: "pay" },
      contexts: [
        { path: "PayService.java", role: "TGT", proof: ["def"], spans: [{ s: 8, e: 20, b: 624 }] },
        { path: "OrderMapper.java", role: "COL", proof: ["call"], spans: [{ s: 1, e: 4, b: 192 }, { s: 40, e: 48, b: 432 }] },
        { path: "Unselected.java", role: "REL", proof: [], spans: [] }
      ],
      cost: { readBytes: 1248, estimatedTokens: 40, resultBytes: 200, suppressedRawBytes: 0 }
    },
    elapsedMs: 18,
    error: false
  });
  const encoded = JSON.stringify(row);
  assert.equal(row.readPlanItems, 2);
  assert.equal(row.plannedSourceBytes, 1248);
  assert.equal(row.estimatedTokens, 40);
  assert.equal(row.anchorsCount, 1);
  assert.equal(row.repoHash, "");
  assert.equal(encoded.includes("PayService.java"), false);
  assert.equal(encoded.includes("OrderMapper"), false);
  assert.equal(encoded.includes("exam-parent"), false);
});

test("impact records context.repoHash for projectId-only calls", () => {
  const row = withTelemetryRequestScope(() => {
    noteTelemetryRepoHash("aabbccddeeff");
    return buildImpactDetail({
      args: {
        projectId: "exam-parent",
        mode: "balanced",
        anchors: [{ file: "A.java", line: 1, column: 1 }]
      },
      value: {
        version: 1,
        contexts: [{ path: "A.java", role: "TGT", proof: [], spans: [{ s: 1, e: 2, b: 96 }] }],
        cost: { readBytes: 96, estimatedTokens: 2 }
      },
      elapsedMs: 9,
      error: false
    });
  });
  assert.equal(row.repoHash, "aabbccddeeff");
  assert.equal(row.readPlanItems, 1);
  assert.equal(JSON.stringify(row).includes("exam-parent"), false);
  assert.equal(JSON.stringify(row).includes("A.java"), false);
});

test("context.repoHash survives await inside the telemetry request scope", async () => {
  const row = await withTelemetryRequestScope(async () => {
    noteTelemetryRepoHash("deadbeef1234");
    await Promise.resolve();
    return buildImpactDetail({
      args: { projectId: "exam-parent" },
      value: { version: 1, contexts: [] },
      elapsedMs: 1,
      error: true
    });
  });
  assert.equal(row.repoHash, "deadbeef1234");
});

test("siblingCopy hydrate phase is a real cold path", () => {
  const row = withTelemetryRequestScope(() => {
    noteTelemetryHydratePhases({ siblingCopy: 2700, reconcileWait: 80 });
    return buildImpactDetail({
      args: {},
      value: { metrics: { phaseMs: { query: 10 } } },
      elapsedMs: 2800,
      error: false
    });
  });
  assert.equal(row.coldPath, true);
  assert.equal(row.coldPathHeuristic, undefined);
});

test("impact errors record errorCode", () => {
  const row = buildImpactDetail({
    args: {},
    value: {},
    elapsedMs: 12,
    error: true,
    errorCode: "INDEX_PARTIAL"
  });
  assert.equal(row.error, true);
  assert.equal(row.errorCode, "INDEX_PARTIAL");
});

test("elapsedMs over 2000 without hydrate phases is a heuristic cold path", () => {
  const row = buildImpactDetail({
    args: {},
    value: { metrics: { phaseMs: { query: 10 } } },
    elapsedMs: 2500,
    error: true
  });
  assert.equal(row.coldPath, true);
  assert.equal(row.coldPathHeuristic, true);
  assert.equal(row.error, true);
});

test("non-impact tools emit only the one-line counter", () => {
  const row = buildToolCounter({ tool: "java_status", elapsedMs: 8.2, ok: true, now: new Date("2026-08-24T15:00:00.000Z") });
  assert.deepEqual(Object.keys(row).sort(), ["elapsedMs", "ok", "tool", "ts"]);
});

test("java_status counter can include start and repoHash", () => {
  const row = withTelemetryRequestScope(() => {
    noteTelemetryRepoHash("abc123abc123");
    return buildToolCounter({
      tool: "java_status",
      elapsedMs: 20,
      ok: true,
      start: true,
      repoHash: "abc123abc123"
    });
  });
  assert.equal(row.start, true);
  assert.equal(row.repoHash, "abc123abc123");
  assert.equal(row.ok, true);
  assert.equal(row.elapsedMs, 20);
});

test("record writes JSONL under an isolated dir and JAVA_LSP_TELEMETRY=0 writes nothing", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "java-lsp-telemetry-"));
  const writes: string[] = [];
  const stamp = new Date();
  const sink = createImpactTelemetry({
    dir,
    enabled: true,
    maxBuffer: 1,
    flushEveryMs: 0,
    now: () => stamp,
    appendFile: (file, data) => {
      writes.push(file);
      appendViaFs(file, data);
    }
  });
  sink.record(buildToolCounter({ tool: "java_runtime", elapsedMs: 1, ok: true, now: stamp }));
  assert.equal(writes.length, 1);
  assert.equal(path.basename(writes[0]!), `impact-${utcDayStamp(stamp)}.jsonl`);
  const text = await readFile(writes[0]!, "utf8");
  const line = JSON.parse(text.trim());
  assert.equal(line.tool, "java_runtime");
  assert.equal(line.ok, true);

  const silentDir = await mkdtemp(path.join(tmpdir(), "java-lsp-telemetry-off-"));
  const silent = createImpactTelemetry({
    dir: silentDir,
    env: { JAVA_LSP_TELEMETRY: "0" },
    maxBuffer: 1,
    flushEveryMs: 0
  });
  silent.record({ tool: "java_status", elapsedMs: 1, ok: true });
  silent.flush();
  assert.deepEqual(await readdir(silentDir), []);
});

test("append and flush failures are swallowed", () => {
  const sink = createImpactTelemetry({
    dir: "/definitely-not-writable-java-lsp-telemetry",
    enabled: true,
    maxBuffer: 1,
    flushEveryMs: 0,
    appendFile: () => {
      throw new Error("disk full");
    }
  });
  sink.record({ tool: "java_symbol", elapsedMs: 1, ok: true });
  sink.flush();
});

test("record path stays under 1ms across 1000 iterations", () => {
  const sink = createImpactTelemetry({
    dir: path.join(tmpdir(), "java-lsp-telemetry-bench"),
    enabled: true,
    maxBuffer: 10_000,
    flushEveryMs: 0,
    appendFile: () => undefined
  });
  const row = buildToolCounter({ tool: "java_diagnostics", elapsedMs: 1, ok: true });
  const started = performance.now();
  for (let index = 0; index < 1000; index += 1) {
    sink.record(row);
  }
  const perCall = (performance.now() - started) / 1000;
  assert.ok(perCall < 1, `record path ${perCall}ms per call`);
});

test("missing telemetry directory is recreated and a line appends", async () => {
  const parent = await mkdtemp(path.join(tmpdir(), "java-lsp-telemetry-parent-"));
  const dir = path.join(parent, "telemetry");
  const stamp = new Date("2026-08-30T00:00:00.000Z");
  const sink = createImpactTelemetry({
    dir,
    enabled: true,
    maxBuffer: 1,
    flushEveryMs: 0,
    now: () => stamp
  });
  sink.record(buildToolCounter({ tool: "java_status", elapsedMs: 1, ok: true, now: stamp }));
  const file = path.join(dir, `impact-${utcDayStamp(stamp)}.jsonl`);
  assert.equal(existsSync(dir), true);
  const text = await readFile(file, "utf8");
  assert.match(text, /java_status/);
});

test("initialization deletes telemetry files older than 30 days", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "java-lsp-telemetry-gc-"));
  const now = new Date();
  const staleName = `impact-${utcDayStamp(new Date(now.getTime() - 31 * 86400000))}.jsonl`;
  const freshName = `impact-${utcDayStamp(now)}.jsonl`;
  await writeFile(path.join(dir, staleName), "{}\n");
  await writeFile(path.join(dir, freshName), "{}\n");
  createImpactTelemetry({
    dir,
    enabled: true,
    flushEveryMs: 0,
    now: () => now
  });
  const names = await readdir(dir);
  assert.equal(names.includes(staleName), false);
  assert.equal(names.includes(freshName), true);
});

test("recordToolInvocation does not mutate the handler value", () => {
  const value = {
    version: 1,
    target: { file: "PayService.java", symbol: "pay" },
    contexts: [{ path: "PayService.java", role: "TGT", proof: ["def"], spans: [{ s: 1, e: 8, b: 384 }] }],
    cost: { estimatedTokens: 9, readBytes: 40, resultBytes: 10, suppressedRawBytes: 0 }
  };
  const before = JSON.stringify(value);
  recordToolInvocation({
    tool: "java_impact",
    args: { repoRoot: "/tmp/x", mode: "balanced" },
    value,
    elapsedMs: 3,
    error: false,
    sink: createImpactTelemetry({
      dir: path.join(tmpdir(), "java-lsp-telemetry-identity"),
      enabled: true,
      flushEveryMs: 0,
      appendFile: () => undefined
    })
  });
  assert.equal(JSON.stringify(value), before);
});

test("recordToolInvocation no-ops when JAVA_LSP_TELEMETRY=0", async () => {
  resetImpactTelemetryForTests();
  const dir = await mkdtemp(path.join(tmpdir(), "java-lsp-telemetry-env-off-"));
  recordToolInvocation({
    tool: "java_status",
    args: {},
    value: { ok: true },
    elapsedMs: 1,
    error: false,
    env: { JAVA_LSP_TELEMETRY: "0", JAVA_LSP_TELEMETRY_DIR: dir }
  });
  assert.deepEqual(await readdir(dir).catch(() => []), []);
});

function utcDayStamp(date: Date): string {
  return `${date.getUTCFullYear()}${String(date.getUTCMonth() + 1).padStart(2, "0")}${String(date.getUTCDate()).padStart(2, "0")}`;
}

function appendViaFs(file: string, data: string): void {
  mkdirSync(path.dirname(file), { recursive: true });
  appendFileSync(file, data);
}

test("tool counters record the resolved java_symbol operation and the answer's index state", () => {
  const rows: Array<Record<string, unknown>> = [];
  const sink = { record: (row: Record<string, unknown>) => { rows.push(row); }, flush: () => undefined };
  const call = (tool: string, args: Record<string, unknown>, value: unknown) =>
    recordToolInvocation({ tool, args, value, elapsedMs: 1, error: false, sink });
  call("java_symbol", { operation: "references" }, { indexView: { state: "STALE" } });
  call("java_symbol", { query: "PayService" }, { indexView: { state: "FRESH" } });
  call("java_symbol", { file: "A.java", line: 1, column: 1 }, {});
  call("java_status", {}, { indexView: { state: "NOT_READY" } });
  call("java_impact", { repoRoot: "/tmp/x" }, { repoHash: "h", indexView: { state: "FRESH" } });
  assert.deepEqual(rows.map(row => [row.tool, row.operation, row.indexState]), [
    ["java_symbol", "references", "STALE"],
    ["java_symbol", "query", "FRESH"],
    ["java_symbol", "position", undefined],
    ["java_status", undefined, "NOT_READY"],
    ["java_impact", undefined, "FRESH"]
  ]);
  assert.ok(rows.every(row => !("operation" in row) || row.tool === "java_symbol"));
  assert.ok(!("indexState" in (rows[2] ?? {})), "absent state is omitted, not written as undefined");
});

test("a missing impact cost stays unknown instead of zero; semantic policy and use are recorded", () => {
  const failed = buildImpactDetail({ args: { repoRoot: "/tmp/x" }, value: undefined, elapsedMs: 40, error: true, errorCode: "INDEX_PARTIAL" });
  assert.equal("estimatedTokens" in failed, false);
  assert.equal("plannedSourceBytes" in failed, false);
  assert.equal(failed.semanticPolicy, "auto");
  assert.equal("semanticUsed" in failed, false);
  const zero = buildImpactDetail({ args: { semanticPolicy: "fast" }, value: { cost: { estimatedTokens: 0, readBytes: 0 }, semantic: { used: false } }, elapsedMs: 5, error: false });
  assert.equal(zero.estimatedTokens, 0, "a measured zero is kept");
  assert.equal(zero.plannedSourceBytes, 0);
  assert.equal(zero.semanticPolicy, "fast");
  assert.equal(zero.semanticUsed, false);
  const used = buildImpactDetail({ args: { semanticPolicy: "required" }, value: { semantic: { used: true } }, elapsedMs: 5, error: false });
  assert.equal(used.semanticUsed, true);
  assert.equal("estimatedTokens" in used, false);
});

test("java_symbol counters record requests for the static and legacy routes", () => {
  const operations = [undefined, "query", "position", "references", "evidence", "outline"];
  for (const operation of operations) for (const backend of [undefined, "static", "jdt"]) for (const query of [undefined, "Pay"]) {
    const args = { ...(operation ? { operation } : {}), ...(backend ? { backend } : {}), ...(query ? { query } : {}) };
    const impliedOperation = operation ?? (query ? "query" : "position");
    const expected = backend === "jdt" || ["position", "references"].includes(impliedOperation) ? "jdt" : "static";
    assert.equal(symbolBackend(args), expected, JSON.stringify(args));
  }
  const rows: Array<Record<string, unknown>> = [];
  const sink = { record: (row: Record<string, unknown>) => { rows.push(row); }, flush: () => undefined };
  recordToolInvocation({ tool: "java_symbol", args: { query: "Pay" }, value: {}, elapsedMs: 1, error: false, sink });
  recordToolInvocation({ tool: "java_symbol", args: { query: "Pay", backend: "jdt" }, value: undefined, elapsedMs: 1, error: true, sink, failure: new Error("x") });
  recordToolInvocation({ tool: "java_status", args: {}, value: {}, elapsedMs: 1, error: false, sink });
  assert.deepEqual(rows.map(row => row.backend), ["static", "jdt", undefined]);
});

test("concurrent request telemetry snapshots failures and distinguishes impact plans from early returns", async () => {
  const rows: Array<Record<string, unknown>> = [];
  const sink = { record: (row: Record<string, unknown>) => { rows.push(row); }, flush: () => undefined };
  await Promise.all([
    withTelemetryRequestScope(async () => {
      noteTelemetryRepoHash("111111111111");
      noteTelemetryRequest({ scope: "repo", indexState: "STALE", bindingVersion: 4, stage: "request.handler" });
      await Promise.resolve();
      recordToolInvocation({ tool: "java_symbol", args: { query: "私有符号" }, value: undefined, elapsedMs: 1,
        error: true, failure: new Error("deadline exceeded in /private/path"), sink });
      noteTelemetryRequest({ indexState: "FRESH", bindingVersion: 5 });
    }),
    withTelemetryRequestScope(async () => {
      noteTelemetryRepoHash("222222222222");
      noteTelemetryRequest({ scope: "repo", indexState: "FRESH", bindingVersion: 1 });
      await Promise.resolve();
      recordToolInvocation({ tool: "java_impact", args: { repoRoot: "/wrong/repo/selector" },
        value: { status: "NOT_FOUND", symbol: "私有符号" }, elapsedMs: 1, error: false, sink });
    })
  ]);
  assert.deepEqual(rows.map(row => [row.repoHash, row.indexState, row.bindingVersion, row.failureStage, row.resultKind]),
    [["111111111111", "STALE", 4, "request.handler", undefined], ["222222222222", "FRESH", 1, undefined, "NOT_FOUND"]]);
  assert.equal(rows[0]?.errorCode, "DEADLINE_EXCEEDED");
  assert.equal(rows[1]?.estimatedTokens, undefined);
  assert.doesNotMatch(JSON.stringify(rows), /私有符号|private\/path|wrong\/repo/);
  assert.equal(buildImpactDetail({ args: {}, value: { version: 6, cost: { estimatedTokens: 15 } },
    elapsedMs: 1, error: false }).resultKind, "PLAN");
});

test("impact failures retain the stage that exhausted the shared deadline", () => {
  withTelemetryRequestScope(() => {
    let now = 0;
    const budget = DeadlineBudget.fromTimeout(10, () => now);
    noteTelemetryRequest({ stage: "request.handler" });
    noteImpactStage("impact.type-reference", budget);
    now = 10;
    noteImpactStage("impact.framework", budget);

    const invocation = { args: {}, value: {}, elapsedMs: 10 };
    assert.equal(buildImpactDetail({ ...invocation, error: true }).failureStage, "impact.type-reference");
    assert.equal(buildImpactDetail({ ...invocation, error: false }).failureStage, undefined);
  });
});

test("interleaved deadlines and cancellations freeze unfinished impact stages exactly once", async () => {
  for (const code of ["CANCELLED", "DEADLINE_EXCEEDED"]) {
    const rows: Record<string, unknown>[] = [];
    const sink = { record: (row: Record<string, unknown>) => rows.push(row), flush: () => undefined };
    await Promise.all((["impact.lexical", "impact.read-plan"] as const).map((stage, index) => {
      let now = 0;
      const budget = DeadlineBudget.fromTimeout(100, () => now);
      return withTelemetryRequestScope(async () => {
        noteImpactStage("impact.anchor", budget);
        now = 5;
        noteImpactStage(stage, budget);
        await Promise.resolve();
        now = 10;
        noteImpactStage("impact.anchor", budget);
        now = 12;
        noteImpactStage(stage, budget);
        now = code === "CANCELLED" ? 14 + index : 100;
        const invocation = { tool: "java_impact", args: { symbol: "中文路径/私有符号" }, elapsedMs: now, sink };
        recordToolInvocation({ ...invocation, value: undefined, error: true, failure: { code, cause: "class Secret {}" } });
        await Promise.resolve();
        noteTelemetryRequest({ stage: "impact.finalize", planDegraded: true });
        recordToolInvocation({ ...invocation, value: { status: "PLAN" }, error: false });
      }, () => now);
    }));
    assert.equal(rows.length, 2);
    for (const [index, stage] of (["impact.lexical", "impact.read-plan"] as const).entries()) {
      const row = rows.find(item => item.failureStage === stage);
      assert.ok(row);
      assert.equal(row.errorCode, code);
      assert.equal(row.stageEntryRemainingMs, 88);
      assert.deepEqual(row.impactStageMs, { "impact.anchor": 7, [stage]: code === "CANCELLED" ? 7 + index : 93 });
      assert.equal(row.phaseMs, undefined);
      assert.equal(row.planDegraded, undefined);
    }
    assert.doesNotMatch(JSON.stringify(rows), /私有符号|中文路径|Secret|finalize|startedAt|clock/);
  }
});

test("sealing uses the request end instant before serialization and sink initialization", () => {
  const rows: Record<string, unknown>[] = [];
  const sink = { record: (row: Record<string, unknown>) => rows.push(row), flush: () => undefined };
  for (const tool of ["java_impact", "java_symbol"]) {
    let now = 8;
    withTelemetryRequestScope(() => {
      if (tool === "java_impact") noteImpactStage("impact.finalize", DeadlineBudget.fromTimeout(100));
      else beginRetireWait(() => "workspace-stop");
      now = 200;
      recordToolInvocation({ tool, args: {}, value: undefined, elapsedMs: 10, endedAt: 10, error: true, sink });
    }, () => now);
  }
  assert.deepEqual(rows[0]?.impactStageMs, { "impact.finalize": 2 });
  assert.equal(rows[1]?.retireWaitMs, 2);
  assert.doesNotMatch(JSON.stringify(rows), /endedAt|started/);
});

test("no observed impact stage or validated input leaves no false measurement", () => {
  const rows: Record<string, unknown>[] = [];
  withTelemetryRequestScope(() => {
    recordToolInvocation({ tool: "java_impact", args: { detail: "私有", mode: "/raw/path", symbol: "secret" },
      elapsedMs: 2, error: true, failure: { code: "/private/class.java" }, value: undefined,
      sink: { record: row => rows.push(row), flush: () => undefined } });
  });
  assert.equal(rows.length, 1);
  assert.doesNotMatch(JSON.stringify(rows), /私有|secret|private|raw|impactStageMs|stageEntryRemainingMs|rangeRequests/);
});

test("arbitrary uppercase failure fields cannot become recorded error codes or symbol operations", () => {
  const rows: Record<string, unknown>[] = [];
  const sink = { record: (row: Record<string, unknown>) => rows.push(row), flush: () => undefined };
  for (const code of ["PRIVATE_KEYWORD", "EACCES", "INDEX_PARTIAL"]) {
    recordToolInvocation({
      tool: "java_symbol", args: { operation: "PRIVATE_SYMBOL" }, error: true, elapsedMs: 1, sink,
      value: { errorCode: "PRIVATE_RESULT", indexView: { state: "PRIVATE_STATE" } }, failure: { code }
    });
  }
  assert.deepEqual(rows.map(row => row.errorCode), [undefined, "EACCES", "INDEX_PARTIAL"]);
  assert.doesNotMatch(JSON.stringify(rows), /PRIVATE/);
});

test("static discovery telemetry records only exact outcome and usable source counts", () => {
  const rows: Record<string, unknown>[] = [];
  const sink = { record: (row: Record<string, unknown>) => rows.push(row), flush: () => undefined };
  const result = {
    schemaVersion: "java-discovery/v1",
    exact: "ambiguous",
    candidates: [
      { declaration: { name: "私有符号" }, previewKind: "source", preview: "source text", evidenceRange: { relativePath: "A.java" } },
      { declaration: { name: "私有符号" }, previewKind: "redacted-preview", preview: "redacted text" },
      { declaration: { name: "私有符号" }, previewKind: "source", preview: "" },
      { declaration: { name: "私有符号" } }
    ]
  };
  const record = (args: unknown, value: unknown, error = false) =>
    recordToolInvocation({ tool: "java_symbol", args, value, elapsedMs: 1, error, sink });
  record({ query: "私有符号" }, result);
  record({ query: "私有符号" }, { ...result, exact: "miss", candidates: [] });
  record({ query: "私有符号", searchMode: "text" }, { ...result, exact: undefined });
  record({ query: "私有符号", backend: "jdt" }, result);
  record({ operation: "outline" }, result);
  record({ query: "私有符号" }, result, true);
  assert.deepEqual(rows.map(row => row.symbolQuery), [
    { exact: "ambiguous", candidates: 4, sourcePreviews: 1 },
    { exact: "miss", candidates: 0, sourcePreviews: 0 },
    { candidates: 4, sourcePreviews: 1 },
    undefined, undefined, undefined
  ]);
  assert.doesNotMatch(JSON.stringify(rows), /私有符号|A\.java|source text|redacted text/);
});

test("impact records a symbol anchor and allowed phase costs without query text or arbitrary phase names", () => {
  const row = buildImpactDetail({
    args: { symbol: "PrivateController#秘密" },
    value: { metrics: { phaseMs: { frameworkEvidence: 22.8, privateText: 99, buildReadPlan: -1 } } },
    elapsedMs: 58, error: false
  });
  assert.equal(row.anchorsCount, 1);
  assert.deepEqual(Reflect.get(row, "phaseMs"), { frameworkEvidence: 23 });
  assert.doesNotMatch(JSON.stringify(row), /privateText|PrivateController|秘密/);
});
