// input: Hand-built candidate files over a fixed range index.
// output: T08 contract evidence — evidence losses are classified
//         ENTRY_ABSENT / EVICTED / RANGE_MISS in a structured ledger that
//         mirrors evidenceGaps, and the same underlying fact reaching the
//         planner through multiple providers occupies one plan slot.
// pos: M2 T08 - key evidence and the final read plan must explain what was
//      lost and why, without inflating file budgets to hide an absence.
import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import test from "node:test";
import { buildReadPlan } from "./read-plan.js";
import type { CandidateFile } from "../agent-types.js";
import type { JavaIndexRequestOptions } from "../java-index/java-index-client-api.js";
import { DeadlineBudget } from "../runtime/deadline-budget.js";
import { JavaIntelligenceError } from "../runtime/intelligence-error.js";

function candidate(overrides: Partial<CandidateFile>): CandidateFile {
  return {
    absolutePath: "/repo/src/main/java/demo/GatewayImpl.java",
    path: "src/main/java/demo/GatewayImpl.java",
    score: 100,
    matchCount: 1,
    positions: [{ line: 1, column: 1 }],
    categories: ["semantic"],
    reasons: [],
    ...overrides
  };
}

function optionsFor(anchor: CandidateFile, overrides: Partial<Parameters<typeof buildReadPlan>[0]["options"]> = {}): Parameters<typeof buildReadPlan>[0]["options"] {
  return {
    anchors: [{ file: anchor.absolutePath, line: 1, column: 1 }],
    mode: "balanced",
    profile: "service",
    semanticPolicy: "fast",
    testReadMode: "defer",
    focusModules: [],
    excludeModules: [],
    taskKeywords: [],
    crossModulePolicy: "auto",
    ...overrides
  } as Parameters<typeof buildReadPlan>[0]["options"];
}

function rangeIndex(rangesFor: (file: string) => { startLine: number; endLine: number; kind: "method"; estimatedBytes: number }[]): Parameters<typeof buildReadPlan>[0]["javaIndex"] {
  return {
    async queryReadRanges(requests: Array<{ file: string }>) {
      return requests.map(request => ({ file: request.file, ranges: rangesFor(request.file) }));
    }
  } as never;
}

type GapLedgerView = { evidenceGapLedger?: Array<{ kind: string; message: string }> };

function kinds(result: Awaited<ReturnType<typeof buildReadPlan>>, messagePart: string): string[] {
  const ledger = ledgerOf(result);
  return ledger
    .filter(gap => gap.message.includes(messagePart))
    .map(gap => gap.kind);
}

function ledgerOf(result: Awaited<ReturnType<typeof buildReadPlan>>): Array<{ kind: string; message: string }> {
  return (result as unknown as GapLedgerView).evidenceGapLedger ?? [];
}

test("T08: a candidate without any indexed range is classified ENTRY_ABSENT, not EVICTED", async () => {
  const anchor = candidate({ absolutePath: "/repo/src/main/java/demo/Anchor.java", path: "src/main/java/demo/Anchor.java", reasons: ["target"], categories: ["target"], score: 1_000 });
  const absent = candidate({ absolutePath: "/repo/src/main/java/demo/Ghost.java", path: "src/main/java/demo/Ghost.java", reasons: ["SPRING_INJECTION"], score: 900 });
  const files = [anchor, absent];
  const result = await buildReadPlan({
    files,
    ids: new Map(files.map((file, index) => [file.absolutePath, `F${index + 1}`])),
    options: optionsFor(anchor, { mode: "minimal", readPlanMaxItems: 4 }),
    javaIndex: rangeIndex(file => file.endsWith("Ghost.java") ? [] : [{ startLine: 1, endLine: 4, kind: "method", estimatedBytes: 256 }])
  });
  assert.ok(result.evidenceGaps.some(gap => gap.includes("Ghost.java") && gap.includes("unavailable")), "the absent entry is still named in evidenceGaps");
  const classified = kinds(result, "Ghost.java");
  assert.ok(classified.includes("ENTRY_ABSENT"), `no-index-range loss must be ENTRY_ABSENT, got ${JSON.stringify(ledgerOf(result))}`);
  assert.ok(!classified.includes("EVICTED"), "an absence must not be misreported as a budget eviction");
});

test("T08: an anchor line dropped by budget trimming is RANGE_MISS and names the plan partial", async () => {
  const anchor = candidate({
    absolutePath: "/repo/src/main/java/demo/LongService.java",
    path: "src/main/java/demo/LongService.java",
    reasons: ["target"],
    categories: ["target"],
    score: 1_000,
    positions: [{ line: 1, column: 1 }, { line: 50, column: 3 }]
  });
  // Only the head window exists; anchor line 50 is a range miss.
  const result = await buildReadPlan({
    files: [anchor],
    ids: new Map([[anchor.absolutePath, "F1"]]),
    options: optionsFor(anchor, { mode: "minimal", readPlanMaxItems: 2 }),
    javaIndex: rangeIndex(() => [{ startLine: 1, endLine: 4, kind: "method", estimatedBytes: 256 }])
  });
  const classified = kinds(result, "50");
  assert.ok(classified.includes("RANGE_MISS"), `an uncovered anchor line is a range miss, got ${JSON.stringify(ledgerOf(result))}`);
  assert.ok(ledgerOf(result).some(gap => gap.kind === "RANGE_MISS" && gap.message.includes(`50 in ${anchor.path}`) && gap.message.includes("partial")));
  assert.ok(result.evidenceGaps.every(gap => !gap.includes(anchor.absolutePath)));
});

test("T08: protected coverage gaps use repository-relative anchor paths for absolute input", async () => {
  const anchors = ["First", "Second"].map(name => candidate({
    absolutePath: `/repo/src/main/java/demo/${name}.java`,
    path: `src/main/java/demo/${name}.java`,
    reasons: ["target"],
    categories: ["target"],
    score: 1_000
  }));
  const files = [...anchors, candidate({
    plannerEvidence: [{ family: "STATIC_STRUCTURE", kind: "TYPE_SYMMETRIC", sourceTarget: `A2:${anchors[1]!.absolutePath}->definition` }]
  })];
  const result = await buildReadPlan({
    files,
    ids: new Map(files.map((file, index) => [file.absolutePath, `F${index + 1}`])),
    options: optionsFor(anchors[0]!, {
      anchors: anchors.map(file => ({ file: file.absolutePath, line: 1, column: 1 })),
      readPlanMaxItems: 2
    }),
    javaIndex: rangeIndex(() => [{ startLine: 1, endLine: 4, kind: "method", estimatedBytes: 256 }])
  });
  assert.ok(result.evidenceGaps.includes("Protected core coverage omitted for anchor src/main/java/demo/Second.java: read-plan limits."));
  assert.ok(result.evidenceGaps.every(gap => !gap.includes("/repo/")));
});

test("T08: only ordinary unselected position gaps are marked for compact summary", async () => {
  const file = (name: string, overrides: Partial<CandidateFile>) => candidate({
    absolutePath: `/repo/src/main/java/demo/${name}.java`,
    path: `src/main/java/demo/${name}.java`,
    ...overrides
  });
  const anchor = file("Anchor", { reasons: ["target"], positions: [{ line: 50, column: 1 }] });
  const selected = file("Selected", {
    reasons: ["TYPE_SYMMETRIC"], score: 900,
    positions: [{ line: 1, column: 1 }, { line: 42, column: 1 }]
  });
  const protectedCore = file("ProtectedCore", { reasons: ["TYPE_SYMMETRIC"], score: 80 });
  const protectedPath = file("ProtectedPath", { reasons: ["rg:java"], score: 60 });
  const ordinary = file("Ordinary", { reasons: ["rg:java"], score: 40 });
  const files = [anchor, selected, protectedCore, protectedPath, ordinary];
  const result = await buildReadPlan({
    files,
    ids: new Map(files.map((file, index) => [file.absolutePath, `F${index + 1}`])),
    options: optionsFor(anchor, {
      anchors: [{ file: anchor.absolutePath, line: 50, column: 1 }],
      verbosity: "compact", readPlanMaxItems: 2
    }),
    protectedPaths: new Set([protectedPath.absolutePath]),
    javaIndex: rangeIndex(() => [{ startLine: 1, endLine: 4, kind: "method", estimatedBytes: 256 }])
  });
  assert.deepEqual(result.selectedPaths, [anchor.absolutePath, selected.absolutePath]);
  const ordinaryGap = result.evidenceGaps.find(gap => gap.includes(ordinary.path!));
  assert.ok(ordinaryGap);
  assert.deepEqual([...result.compactPositionGaps].filter(([, value]) => value === null).map(([gap]) => gap), [ordinaryGap]);
  for (const [expectedFile, line] of [[anchor, 50], [selected, 42], [protectedCore, 1], [protectedPath, 1]] as const) {
    const gap = result.evidenceGapLedger.find(gap => gap.kind === "RANGE_MISS" && gap.message.includes(`${line} in ${expectedFile.path}`));
    assert.ok(gap);
    assert.equal(result.compactPositionGaps.get(gap.message), `Uncovered lines ${line} in ${expectedFile.path}; read plan partial.`);
  }
  const extra = Array.from({ length: 3 }, (_, i) => file(`Excess${i}`, { reasons: ["TYPE_SYMMETRIC"], score: 1 }));
  const pool = [...files, ...extra];
  const crowded = await buildReadPlan({
    files: pool,
    ids: new Map(pool.map((f, index) => [f.absolutePath, `F${index + 1}`])),
    options: optionsFor(anchor, { anchors: [{ file: anchor.absolutePath, line: 50, column: 1 }],
      verbosity: "compact", readPlanMaxItems: 2 }),
    protectedPaths: new Set([protectedPath.absolutePath, ...extra.map(f => f.absolutePath)]),
    javaIndex: rangeIndex(() => [{ startLine: 1, endLine: 4, kind: "method", estimatedBytes: 256 }])
  });
  assert.deepEqual(crowded.selectedPaths, result.selectedPaths);
  assert.equal(crowded.compactPositionGaps.size, pool.length);
  const visible = [...crowded.compactPositionGaps.values()].filter(Boolean);
  assert.ok(visible.some(value => value?.includes("50 in src/main/java/demo/Anchor.java")));
  assert.ok(visible.some(value => value?.includes("42 in src/main/java/demo/Selected.java")));
  assert.equal(visible.length, 5, "selected paths plus at most three unselected protected hints");
  assert.ok(crowded.evidenceGaps.some(gap => gap.includes("Excess2.java")), "full ledger keeps every gap");
});

test("T08: a candidate dropped by shortlist capacity is EVICTED and ENTRY_ABSENT stays off-limits", async () => {
  const anchor = candidate({ absolutePath: "/repo/src/main/java/demo/Anchor.java", path: "src/main/java/demo/Anchor.java", reasons: ["target"], categories: ["target"], score: 1_000 });
  const core = Array.from({ length: 6 }, (_, index) => candidate({
    absolutePath: `/repo/src/main/java/demo/Call${index}.java`,
    path: `src/main/java/demo/Call${index}.java`,
    reasons: ["SPRING_CALL_PATH"],
    verifiedBy: ["SPRING_CALL_PATH"],
    score: 900 - index,
    plannerEvidence: [{ family: "FRAMEWORK", kind: "SPRING_CALL_PATH", sourceTarget: `A1:${anchor.absolutePath}->call:${index}` }]
  }));
  const files = [anchor, ...core];
  const result = await buildReadPlan({
    files,
    ids: new Map(files.map((file, index) => [file.absolutePath, `F${index + 1}`])),
    options: optionsFor(anchor, { mode: "minimal", readPlanMaxItems: 1 }),
    javaIndex: rangeIndex(() => [{ startLine: 1, endLine: 4, kind: "method", estimatedBytes: 256 }])
  });
  const classified = kinds(result, "shortlist capacity");
  assert.ok(classified.includes("EVICTED"), `shortlist overflow is a budget eviction, got ${JSON.stringify(ledgerOf(result))}`);
});

test("T08: the ledger and evidenceGaps are two views of the same loss set", async () => {
  const anchor = candidate({ absolutePath: "/repo/src/main/java/demo/Anchor.java", path: "src/main/java/demo/Anchor.java", reasons: ["target"], categories: ["target"], score: 1_000, positions: [{ line: 1, column: 1 }, { line: 50, column: 3 }] });
  const ghost = candidate({ absolutePath: "/repo/src/main/java/demo/Ghost.java", path: "src/main/java/demo/Ghost.java", reasons: ["SPRING_INJECTION"], score: 900 });
  const files = [anchor, ghost];
  const result = await buildReadPlan({
    files,
    ids: new Map(files.map((file, index) => [file.absolutePath, `F${index + 1}`])),
    options: optionsFor(anchor, { mode: "minimal", readPlanMaxItems: 2 }),
    javaIndex: rangeIndex(file => file.endsWith("Ghost.java") ? [] : [{ startLine: 1, endLine: 4, kind: "method" as const, estimatedBytes: 256 }])
  });
  const ledger = ledgerOf(result);
  const gapMessages = new Set(result.evidenceGaps);
  const ledgerMessages = new Set(ledger.map(gap => gap.message));
  for (const gap of ledger) assert.ok(gapMessages.has(gap.message), `ledger gap missing from evidenceGaps: ${gap.message}`);
  for (const message of result.evidenceGaps) assert.ok(ledgerMessages.has(message), `evidence gap missing from ledger: ${message}`);
  assert.ok(ledger.length > 0, "a plan that loses evidence must carry a non-empty ledger");
});

test("T08: the same file reached through two providers occupies one plan slot with merged evidence", async () => {
  const anchor = candidate({ absolutePath: "/repo/src/main/java/demo/Anchor.java", path: "src/main/java/demo/Anchor.java", reasons: ["target"], categories: ["target"], score: 1_000 });
  // One file, two independent discovery providers: a MyBatis statement edge
  // and a lexical hit must collapse into a single candidate (dedup by path in
  // the router) and therefore a single plan item.
  const deduped = [
    candidate({
      absolutePath: "/repo/src/main/java/demo/LedgerDao.java",
      path: "src/main/java/demo/LedgerDao.java",
      score: 950,
      reasons: ["MYBATIS_STATEMENT_METHOD"],
      plannerEvidence: [{ family: "FRAMEWORK", kind: "MYBATIS_STATEMENT_METHOD", sourceTarget: `A1:${anchor.absolutePath}->namespace:ledger` }]
    }),
    candidate({
      absolutePath: "/repo/src/main/java/demo/LedgerDao.java",
      path: "src/main/java/demo/LedgerDao.java",
      score: 850,
      reasons: ["BM25"],
      categories: ["lexical"]
    })
  ];
  const merged: CandidateFile = {
    ...deduped[0]!,
    score: Math.max(deduped[0]!.score, deduped[1]!.score),
    reasons: [...new Set([...deduped[0]!.reasons, ...deduped[1]!.reasons])],
    categories: [...new Set([...deduped[0]!.categories, ...deduped[1]!.categories])]
  };
  const files = [anchor, merged];
  const result = await buildReadPlan({
    files,
    ids: new Map(files.map((file, index) => [file.absolutePath, `F${index + 1}`])),
    options: optionsFor(anchor, { mode: "minimal", readPlanMaxItems: 4 }),
    javaIndex: rangeIndex(() => [{ startLine: 1, endLine: 4, kind: "method", estimatedBytes: 256 }])
  });
  const items = result.items.filter(item => item.fileId === "F2");
  assert.equal(items.length, 1, "two providers over one file must not double-book a plan slot");
  assert.ok(items[0]!.expectedEvidence.some(evidence => evidence.includes("MYBATIS_STATEMENT_METHOD")), "the merged candidate keeps both provider facts");
});

type S4RangeHook = (budget: DeadlineBudget, tick: (timeMs: number) => void, controller: AbortController) => void;

function s4Fixture(initialTimeMs: number, beforeRangeReturn?: S4RangeHook) {
  const anchor = candidate({ reasons: ["target"], categories: ["target"], score: 1_000 });
  const caller = candidate({
    path: "src/main/java/demo/调用方.java",
    absolutePath: "/repo/src/main/java/demo/调用方.java",
    sourceSet: "main"
  });
  const methodId = "method:demo.GatewayImpl#send()";
  const call = { start: { line: 12, column: 9 }, end: { line: 12, column: 15 } };
  const requestOptions = new AsyncLocalStorage<JavaIndexRequestOptions>();
  const controller = new AbortController();
  let timeMs = 0;
  const tick = (nextMs: number) => { timeMs = nextMs; };
  const budget = DeadlineBudget.fromTimeout(2_000, () => timeMs);
  tick(initialTimeMs);
  const observedRangeBudgets: number[] = [];
  let callerQueries = 0;

  const javaIndex: Parameters<typeof buildReadPlan>[0]["javaIndex"] = {
    ...rangeIndex(() => []),
    withRequestOptions(options, action) {
      return requestOptions.run({ ...requestOptions.getStore(), ...options }, action);
    },
    async queryCallers() {
      callerQueries++;
      return [{
        sourceId: "method:demo.Caller#run()",
        targetId: methodId,
        sourceFile: caller.path ?? "",
        sourceModule: "",
        sourceSet: "main",
        kind: "CALLS",
        confidence: 1,
        range: call,
        generation: 1
      }];
    },
    async queryReadRanges(requests) {
      const scope = requestOptions.getStore();
      assert.ok(scope?.budget, "range query receives its own budget");
      assert.equal(scope.signal, controller.signal);
      observedRangeBudgets.push(scope.budget.remainingMs());
      beforeRangeReturn?.(scope.budget, tick, controller);
      const callerRequest = requests.find(request => request.file === caller.absolutePath);
      assert.deepEqual(callerRequest?.callerRanges, [call]);
      return requests.map(({ file }) => ({
        file,
        ranges: [{
          kind: "method",
          startLine: 1,
          endLine: 20,
          range: { start: { line: 1, column: 1 }, end: { line: 21, column: 1 } },
          estimatedBytes: 256
        }]
      }));
    }
  };
  const input = {
    files: [anchor, caller],
    ids: new Map([[anchor.absolutePath, "F1"], [caller.absolutePath, "F2"]]),
    options: optionsFor(anchor, { readPlanMaxItems: 2 }),
    callerMethodIds: [methodId],
    javaIndex,
    budget,
    signal: controller.signal
  };
  return { input, controller, observedRangeBudgets, callerQueries: () => callerQueries };
}

function assertS4FileOnlyPlan(result: Awaited<ReturnType<typeof buildReadPlan>>) {
  assert.deepEqual(result.items.map(item => item.fileId), ["F1", "F2"]);
  assert.ok(result.items.every(item => item.ranges.length === 0));
  const rangeBudgetGap = result.evidenceGapLedger.find(gap =>
    gap.kind === "RANGE_MISS"
    && /range/i.test(gap.message)
    && /budget|deadline|reserve|time/i.test(gap.message)
  );
  assert.ok(rangeBudgetGap, "explain why optional range evidence is missing");
  assert.ok(result.evidenceGaps.includes(rangeBudgetGap.message));
  assert.ok(!result.evidenceGapLedger.some(gap => gap.kind === "ENTRY_ABSENT"), "an uncompleted query cannot establish absence");
}

for (const [remainingMs, launches] of [[101, true], [100, false], [99, false]] as const) {
  test(`S4 range admission with ${remainingMs} ms remaining`, async () => {
    const fixture = s4Fixture(2_000 - remainingMs);
    const result = await buildReadPlan(fixture.input);
    assert.equal(fixture.callerQueries(), 1, "direct caller lookup precedes optional range work");
    assert.deepEqual(fixture.observedRangeBudgets, launches ? [1] : []);
    if (launches) {
      assert.deepEqual(result.items.map(item => item.fileId), ["F1", "F2"]);
      assert.ok(result.items.every(item => item.ranges.length > 0));
      assert.deepEqual(result.evidenceGaps, []);
    } else {
      assertS4FileOnlyPlan(result);
    }
  });
}

test("S4 a scoped range deadline returns an explicit partial plan while the parent is valid", async () => {
  const fixture = s4Fixture(1_899, (budget, tick) => {
    tick(1_900);
    budget.throwIfExpired("read ranges");
  });

  assertS4FileOnlyPlan(await buildReadPlan(fixture.input));
  assert.deepEqual(fixture.observedRangeBudgets, [1]);
  assert.equal(fixture.input.budget.remainingMs(), 100);
});

test("S4 an unknown range deadline propagates even if the range budget has elapsed", async () => {
  const unknownDeadline = new JavaIntelligenceError("DEADLINE_EXCEEDED", "read ranges");
  const fixture = s4Fixture(1_899, (budget, tick) => {
    tick(1_900);
    assert.equal(budget.remainingMs(), 0);
    throw unknownDeadline;
  });

  await assert.rejects(buildReadPlan(fixture.input), error => error === unknownDeadline);
  assert.deepEqual(fixture.observedRangeBudgets, [1]);
  assert.equal(fixture.input.budget.remainingMs(), 100);
});

test("S4 an expired parent deadline propagates when a range query reaches it", async () => {
  const fixture = s4Fixture(1_899, (budget, tick) => {
    tick(2_000);
    budget.throwIfExpired("read ranges");
  });

  await assert.rejects(buildReadPlan(fixture.input),
    (error: unknown) => error instanceof JavaIntelligenceError && error.code === "DEADLINE_EXCEEDED");
  assert.deepEqual(fixture.observedRangeBudgets, [1]);
});

test("S4 cancellation propagates when the optional range deadline has also elapsed", async () => {
  const fixture = s4Fixture(1_899, (budget, tick, controller) => {
    tick(1_900);
    controller.abort();
    budget.throwIfExpired("read ranges");
  });

  await assert.rejects(buildReadPlan(fixture.input),
    (error: unknown) => error instanceof JavaIntelligenceError && error.code === "CANCELLED");
  assert.deepEqual(fixture.observedRangeBudgets, [1]);
  assert.equal(fixture.input.budget.remainingMs(), 100);
});
