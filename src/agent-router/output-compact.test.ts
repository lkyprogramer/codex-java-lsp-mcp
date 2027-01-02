import assert from "node:assert/strict";
import test from "node:test";
import { buildImpactDetail } from "../telemetry/impact-telemetry.js";
import type { ImpactResultV6 } from "../agent-types.js";
import { toCompactImpact, viewDistinctReadFiles, viewImpactFiles, viewSelectedRangesByFile } from "./output-compact.js";
import { roleOf } from "./output-v6.js";

test("priced caller fragments retain the call evidence in both compact projections", () => {
  const input = v6();
  input.readPlan.push({ fileId: "F2", reason: "indexed caller lines", estimatedBytes: 20,
    priority: "P1", expectedEvidence: ["CALLS"], ranges: [{ startLine: 10, endLine: 11, estimatedBytes: 20 }] });
  for (const mode of ["compact", "standard"] as const) {
    const item = toCompactImpact(input, mode).contexts.find(context => context.path === "src/B.java");
    assert.equal(item?.proof[0], "CALLS");
    assert.deepEqual(item?.spans, [{ s: 10, e: 12, b: 20 }, { s: 10, e: 11, b: 20 }]);
  }
});

test("file-only plans retain every selected caller in both wire projections", () => {
  const input = v6();
  const template = input.files[1];
  assert.ok(template);
  const callers = Array.from({ length: 4 }, (_, index) => ({ ...template, id: `C${index}`, path: `src/Caller${index}.java` }));
  const supplemental = Array.from({ length: 5 }, (_, index) => ({ ...template, id: `S${index}`, path: `src/Related${index}.java` }));
  input.files = [...input.files.slice(0, 1), ...supplemental, ...callers];
  input.readPlan = input.files.filter(file => !file.id.startsWith("S")).map(file => ({
    fileId: file.id,
    priority: "P1",
    reason: "file-only candidate",
    expectedEvidence: file.id.startsWith("C") ? ["CALLS"] : [],
    ranges: [],
    estimatedBytes: 0
  }));
  input.evidenceGaps = ["Optional read-range query exceeded its deadline; returning a file-only plan."];
  input.cost.readBytes = 0;

  const standard = toCompactImpact(input, "standard");
  const compact = toCompactImpact(input, "compact");
  for (const response of [standard, compact]) {
    for (const caller of callers) {
      const item = response.contexts.find(context => context.path === caller.path);
      assert.deepEqual(item?.proof, ["CALLS", "IMPLEMENTS"]);
      assert.deepEqual(item?.spans, []);
    }
    assert.equal(response.cost.readBytes, 0);
    assert.equal(response.cost.resultBytes, Buffer.byteLength(JSON.stringify(response), "utf8"));
  }
  assert.equal(standard.contexts.length, input.files.length);
  assert.equal(compact.omittedContexts, 2);
  assert.ok(compact.cost.resultBytes < standard.cost.resultBytes);
});

function v6(): ImpactResultV6 {
  return {
    version: 6,
    target: {
      file: "src/A.java",
      symbol: "A",
      type: "A",
      method: "m",
      profile: "service",
      range: { start: { line: 1, column: 1 }, end: { line: 1, column: 1 } }
    },
    freshness: {
      requestGeneration: 1,
      indexedGeneration: 1,
      coverage: "COMPLETE",
      changedDuringRequest: false
    },
    semantic: { policy: "fast", used: false, completion: "COMPLETE" },
    files: [
      {
        id: "F1",
        path: "src/A.java",
        role: "target",
        confidence: "high",
        evidence: ["calls or is called by the anchor"],
        locations: [{ line: 1, column: 1 }],
        reasons: ["target", "CALLS"]
      },
      {
        id: "F2",
        path: "src/B.java",
        role: "implementation",
        confidence: "medium",
        evidence: ["implements a type related to the anchor"],
        locations: [{ line: 10, column: 1 }],
        reasons: ["IMPLEMENTS"]
      }
    ],
    readPlan: [
      {
        fileId: "F1",
        priority: "P0",
        estimatedBytes: 40,
        reason: "anchor",
        expectedEvidence: ["signature"],
        ranges: [{ startLine: 1, endLine: 8, estimatedBytes: 40 }]
      },
      {
        fileId: "F2",
        priority: "P1",
        estimatedBytes: 20,
        reason: "implementation",
        expectedEvidence: ["body"],
        ranges: [{ startLine: 10, endLine: 12, estimatedBytes: 20 }]
      }
    ],
    evidenceGaps: [
      "Run Gradle compile/test before claiming behavior.",
      "Some source facts used the degraded fallback because JavaIndex facts were unavailable.",
      "Review persistence/config evidence in the returned files (role=config or framework) before changing behavior.",
      "Static analysis may miss Lombok-generated members on types in scope. Verify with a build before assuming a member is absent."
    ],
    cost: { resultBytes: 100, readBytes: 60, estimatedTokens: 40, suppressedRawBytes: 0 }
  };
}

test("compact serializer keeps file set and ranges and shrinks the wire", () => {
  const source = v6();
  const oldBytes = Buffer.byteLength(JSON.stringify(source), "utf8");
  const compact = toCompactImpact(source);
  assert.equal(compact.version, 1);
  assert.equal(Object.hasOwn(compact, "files"), false);
  assert.equal(Object.hasOwn(compact, "readPlan"), false);
  assert.deepEqual(viewImpactFiles(compact), ["src/A.java", "src/B.java"]);
  assert.deepEqual(viewDistinctReadFiles(compact), ["src/A.java", "src/B.java"]);
  assert.deepEqual(viewSelectedRangesByFile(compact).get("src/A.java"), [{ startLine: 1, endLine: 8 }]);
  assert.deepEqual(viewSelectedRangesByFile(compact).get("src/B.java"), [{ startLine: 10, endLine: 12 }]);
  const newBytes = Buffer.byteLength(JSON.stringify(compact), "utf8");
  assert.ok(newBytes < oldBytes * 0.6, `new ${newBytes} should be < 60% of old ${oldBytes}`);
  assert.equal(compact.semantic.completion, "COMPLETE");
  assert.equal(compact.semantic.used, false);
  assert.equal(compact.freshness.coverage, "COMPLETE");
  assert.equal(compact.contexts[0]?.role, "TGT");
  assert.deepEqual(compact.contexts[0]?.proof, ["CALLS"]);
  assert.ok(compact.unresolved.some(gap => gap.includes("Lombok")));
  assert.ok(!JSON.stringify(compact).includes("calls or is called by the anchor"));
});

test("explicit compact preserves ranges, unreadable anchors and request gaps with bounded supplemental context", () => {
  const source = v6();
  const anchorReasons = ["target", "SPRING_INJECTION"];
  const unreadableAnchors = Array.from({ length: 4 }, (_, index) => ({
    ...source.files[0]!,
    id: `F${index + 7}`,
    path: `src/Anchor${index}.java`,
    role: roleOf(anchorReasons),
    reasons: anchorReasons
  }));
  source.files.push(
    ...["C", "D", "E", "F"].map((name, i) => ({
      ...source.files[1]!,
      id: `F${i + 3}`,
      path: `src/${name}.java`
    })),
    ...unreadableAnchors,
    { ...source.files[1]!, id: "F11", path: "mapper.xml", role: "framework", reasons: ["MYBATIS_STATEMENT_METHOD"] }
  );
  source.readPlan.push(...unreadableAnchors.map(file => ({
    ...source.readPlan[0]!,
    fileId: file.id,
    ranges: [],
    estimatedBytes: 0
  })));
  source.evidenceGaps = [
    "Semantic timed out; using JavaIndex plus rg.",
    "Some source facts used fallback evidence.",
    "Read range unavailable for anchor src/Anchor3.java.",
    "Lombok agent missing; generated members may not resolve."
  ];
  source.metrics = { routingVersion: 6, elapsedMs: 10, generatedSemantics: "INCOMPLETE" };

  const standard = toCompactImpact(source);
  const compact = toCompactImpact(source, "compact");
  assert.equal(standard.contexts.length, 11);
  assert.equal(Object.hasOwn(standard, "omittedContexts"), false);
  assert.deepEqual(viewImpactFiles(compact), [
    "src/A.java", "src/B.java", "src/C.java", "src/D.java", ...unreadableAnchors.map(file => file.path), "mapper.xml"
  ]);
  for (const anchor of unreadableAnchors) {
    const context = compact.contexts.find(item => item.path === anchor.path);
    assert.equal(context?.role, "FW");
    assert.deepEqual(context?.spans, []);
  }
  assert.equal(compact.omittedContexts, 2);
  assert.deepEqual(viewSelectedRangesByFile(compact), viewSelectedRangesByFile(standard));
  assert.deepEqual(compact.contexts.at(-1)?.proof, ["MYBATIS_STATEMENT_METHOD"]);
  assert.deepEqual(compact.unresolved, source.evidenceGaps);
  assert.equal(compact.metrics?.generatedSemantics, "INCOMPLETE");
  assert.equal(compact.cost.resultBytes, Buffer.byteLength(JSON.stringify(compact), "utf8"));
});

test("complete compact and standard wire responses are counted as impact plans", () => {
  for (const verbosity of ["compact", "standard"] as const) {
    const value = toCompactImpact(v6(), verbosity);
    const row = buildImpactDetail({ args: { verbosity }, value, elapsedMs: 1, error: false });
    assert.equal(row.resultKind, "PLAN", verbosity);
    assert.equal(row.estimatedTokens, value.cost.estimatedTokens);
    assert.ok(row.readPlanItems > 0);
  }
  const unrelated = buildImpactDetail({ args: {}, value: { version: 1 }, elapsedMs: 1, error: false });
  assert.equal(unrelated.resultKind, undefined);
});

test("summary prioritizes timeout and file-only warnings ahead of Lombok and boilerplate and reports omittedUnresolved", () => {
  const input = v6();
  input.semantic.completion = "PARTIAL_TIMEOUT";
  input.planDegraded = true;
  input.evidenceGaps = [
    "Run Gradle compile/test before claiming behavior.",
    "Framework wiring (e.g. Spring injection/call paths) is covered by JavaIndex facts where resolvable; use rg/runtime evidence for SQL/XML/YAML, logs, external config, and DB state.",
    "Review persistence/config evidence in the returned files (role=config or framework) before changing behavior.",
    "Tests are returned as lower-priority candidates; use testReadMode=priority when verification planning is the main task.",
    "Static analysis may miss Lombok-generated members on types in scope. Verify with a build before assuming a member is absent.",
    "Optional read-range query exceeded its deadline; returning a file-only plan.",
    "framework evidence partial; time reserved for the read plan."
  ];

  const summary = toCompactImpact(input, "standard");

  assert.equal(summary.semantic.completion, "PARTIAL_TIMEOUT");
  assert.equal(summary.semantic.used, false);
  assert.equal(summary.planDegraded, true);
  assert.deepEqual(summary.unresolved, [
    "framework evidence partial; time reserved for the read plan.",
    "Optional read-range query exceeded its deadline; returning a file-only plan.",
    "Static analysis may miss Lombok-generated members."
  ]);
  assert.equal(summary.omittedUnresolved, 4);
  assert.equal(summary.cost.resultBytes, Buffer.byteLength(JSON.stringify(summary), "utf8"));
});

test("summary preserves all operational warnings without silent drops and omits omittedUnresolved when nothing is clipped", () => {
  const clean = v6();
  clean.evidenceGaps = [
    "Run Gradle compile/test before claiming behavior.",
    "Framework wiring (e.g. Spring injection/call paths) is covered by JavaIndex facts where resolvable; use rg/runtime evidence for SQL/XML/YAML, logs, external config, and DB state."
  ];
  const cleanSummary = toCompactImpact(clean, "standard");
  assert.equal(cleanSummary.semantic.completion, "COMPLETE");
  assert.equal(cleanSummary.planDegraded, false);
  assert.equal(Object.hasOwn(cleanSummary, "omittedUnresolved"), false);
  assert.equal(cleanSummary.unresolved.length, 2);

  const cleanCompact = toCompactImpact({ ...clean, evidenceGaps: [] }, "compact");
  assert.deepEqual(cleanCompact.unresolved, []);
  assert.equal(Object.hasOwn(cleanCompact, "omittedUnresolved"), false);
  assert.equal(cleanCompact.planDegraded, false);

  const overloaded = v6();
  overloaded.semantic.completion = "FAILED";
  overloaded.planDegraded = true;
  overloaded.evidenceGaps = [
    "Run Gradle compile/test before claiming behavior.",
    "Static analysis may miss Lombok-generated members on types in scope. Verify with a build before assuming a member is absent.",
    "Some source facts used the degraded fallback because JavaIndex facts were unavailable.",
    "Optional read-range query skipped to preserve the request time reserve; returning a file-only plan.",
    "lexical search incomplete (FAILED). Verify matches in source.",
    "framework evidence partial; time reserved for the read plan."
  ];
  const summary = toCompactImpact(overloaded, "standard");
  assert.equal(summary.semantic.completion, "FAILED");
  assert.equal(summary.planDegraded, true);
  assert.deepEqual(summary.unresolved, [
    "lexical search incomplete (FAILED). Verify matches in source.",
    "framework evidence partial; time reserved for the read plan.",
    "Optional read-range query skipped to preserve the request time reserve; returning a file-only plan.",
    "Static analysis may miss Lombok-generated members.",
    "Some source facts used fallback evidence."
  ]);
  assert.equal(summary.omittedUnresolved, 1);
  assert.equal(summary.cost.resultBytes, Buffer.byteLength(JSON.stringify(summary), "utf8"));
});
