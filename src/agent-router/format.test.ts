import assert from "node:assert/strict";
import test from "node:test";
import type { CandidateFile, ImpactOptions, ImpactResult, ResolvedAnchor } from "../agent-types.js";
import { createImportGraphMetrics, createTypeReferenceMetrics } from "./impact-metrics.js";
import { applyVerbosity, buildImpactResult, projectImpactResultV6 } from "./format.js";

const LOMBOK_GAP = "Static analysis may miss Lombok-generated members on types in scope. Verify with a build before assuming a member is absent.";

function resultWithLombokGap(): ImpactResult {
  return {
    version: 6,
    target: {
      file: "src/main/java/demo/DemoService.java",
      symbol: "DemoService#process",
      profile: "service",
      range: { start: { line: 1, column: 1 }, end: { line: 1, column: 1 } }
    },
    freshness: {
      requestGeneration: 0,
      indexedGeneration: 0,
      coverage: "COMPLETE",
      changedDuringRequest: false
    },
    semantic: {
      policy: "fast",
      used: false,
      completion: "COMPLETE"
    },
    files: [],
    readPlan: [],
    evidenceGaps: [
      "Run Gradle compile/test before claiming behavior.",
      "Some source facts used the degraded fallback because JavaIndex facts were unavailable.",
      "Review persistence/config evidence in the returned files (role=config or framework) before changing behavior.",
      LOMBOK_GAP
    ],
    cost: { resultBytes: 0, readBytes: 0, estimatedTokens: 0, suppressedRawBytes: 0 },
    metrics: {
      routingVersion: 6,
      elapsedMs: 1,
      generatedSemantics: "INCOMPLETE"
    }
  };
}

test("standard output preserves the Lombok completeness state and advisory", () => {
  const result = resultWithLombokGap();

  applyVerbosity(result, "standard");

  assert.equal(result.metrics?.generatedSemantics, "INCOMPLETE");
  assert.ok(result.evidenceGaps.some(gap => gap.includes("Lombok")));
});

test("compact output preserves a task-relevant Lombok advisory", () => {
  const result = resultWithLombokGap();

  applyVerbosity(result, "compact");

  assert.equal(result.metrics?.generatedSemantics, "INCOMPLETE");
  assert.ok(result.evidenceGaps.some(gap => gap.includes("Lombok")));
});

test("diagnostic output exposes generated semantics at the common metrics path", () => {
  const result = resultWithLombokGap();

  applyVerbosity(result, "diagnostic");

  assert.equal(result.metrics?.generatedSemantics, "INCOMPLETE");
  assert.ok(result.evidenceGaps.some(gap => gap.includes("Lombok")));
});

test("one diagnostic canonical result projects to standard/compact without diagnostic file leakage", () => {
  const canonical = resultWithLombokGap();
  canonical.files = [{
    id: "F1",
    path: "src/main/java/demo/DemoRepository.java",
    role: "collaborator",
    confidence: "high",
    evidence: ["calls anchor"],
    locations: [{ line: 2, column: 3 }],
    reasons: ["CALLS"],
    verifiedBy: ["CALLS"],
    scoreBreakdown: [{ id: "family", source: "policy", delta: 1, reason: "test" }]
  }];
  canonical.metrics = {
    ...canonical.metrics!,
    semantic: { used: false },
    cache: { hits: 1 },
    javaIndex: { rpc: { enabled: true, operations: { STATUS: { count: 1 } } } }
  };
  canonical.readPlan = [{
    priority: "P1",
    fileId: "F1",
    ranges: [{ startLine: 2, endLine: 4, reason: "AST method range", estimatedBytes: 100 }],
    reason: "main implementation candidate",
    expectedEvidence: ["CALLS"],
    estimatedBytes: 100
  }];

  const standard = projectImpactResultV6(canonical, "standard");
  const compact = projectImpactResultV6(canonical, "compact");
  const diagnostic = projectImpactResultV6(canonical, "diagnostic");

  assert.equal(Object.hasOwn(standard.files[0]!, "reasons"), false);
  assert.equal(Object.hasOwn(compact.files[0]!, "scoreBreakdown"), false);
  assert.deepEqual(diagnostic.files[0]!.reasons, ["CALLS"]);
  assert.deepEqual(canonical.files[0]!.reasons, ["CALLS"], "projection must not mutate the canonical result");
  assert.equal(Object.hasOwn(standard.readPlan[0]!.ranges[0]!, "reason"), false);
  assert.equal(Object.hasOwn(compact.readPlan[0]!.ranges[0]!, "reason"), false);
  assert.equal(diagnostic.readPlan[0]!.ranges[0]!.reason, "AST method range");
  assert.equal(canonical.readPlan[0]!.ranges[0]!.reason, "AST method range", "projection must not mutate the canonical result");
  assert.equal(Object.hasOwn(standard.metrics!, "cache"), false);
  assert.equal(Object.hasOwn(standard.metrics!, "javaIndex"), false);
  assert.equal(Object.hasOwn(compact.metrics!, "javaIndex"), false);
  assert.equal((diagnostic.metrics?.javaIndex as any)?.rpc?.operations?.STATUS?.count, 1);
  for (const payload of [standard, compact, diagnostic]) {
    assert.equal(payload.cost.resultBytes, Buffer.byteLength(JSON.stringify(payload), "utf8"));
  }
});

test("buildImpactResult forwards completion and planDegraded across compact, standard, and diagnostic and prioritizes operational warnings", () => {
  const anchor: ResolvedAnchor = {
    id: "A1",
    absolutePath: "/repo/src/main/java/demo/OrderService.java",
    path: "src/main/java/demo/OrderService.java",
    module: "demo",
    sourceSet: "main",
    line: 1,
    column: 1,
    profile: "service",
    symbolName: "place",
    className: "OrderService",
    kind: "class"
  };
  const target: CandidateFile = {
    absolutePath: anchor.absolutePath,
    path: anchor.path,
    module: "demo",
    sourceSet: "main",
    score: 1000,
    matchCount: 1,
    positions: [{ line: 1, column: 1 }],
    categories: ["anchor"],
    reasons: ["target"],
    verifiedBy: ["anchor"]
  };
  const baseOptions: ImpactOptions = {
    anchors: [{ file: "src/main/java/demo/OrderService.java", line: 1, column: 1 }],
    mode: "balanced",
    profile: "service",
    semanticPolicy: "fast",
    testReadMode: "defer",
    focusModules: [],
    excludeModules: [],
    taskKeywords: [],
    crossModulePolicy: "auto"
  };
  const gaps = [
    "Run Gradle compile/test before claiming behavior.",
    "Framework wiring (e.g. Spring injection/call paths) is covered by JavaIndex facts where resolvable; use rg/runtime evidence for SQL/XML/YAML, logs, external config, and DB state.",
    "Tests are returned as lower-priority candidates; use testReadMode=priority when verification planning is the main task.",
    LOMBOK_GAP,
    "Optional read-range query exceeded its deadline; returning a file-only plan.",
    "framework evidence partial; time reserved for the read plan."
  ];
  const baseInput: Omit<Parameters<typeof buildImpactResult>[0], "options"> = {
    startedAt: Date.now(),
    phaseMs: {},
    anchors: [anchor],
    ranked: [target],
    readPlan: {
      selectedPaths: [anchor.absolutePath],
      items: [{
        fileId: "P1",
        priority: "P0",
        reason: "anchor",
        expectedEvidence: [],
        estimatedBytes: 0,
        ranges: []
      }]
    },
    rgExecution: { files: [], evidenceMatches: [], sections: [], rawBytes: 0, totalMatches: 0, commandCount: 0, completion: "COMPLETE", suppressed: {} },
    suppressed: {},
    completion: "PARTIAL_TIMEOUT",
    planDegraded: true,
    evidenceGaps: gaps,
    compactPositionGaps: new Map(),
    freshness: { requestGeneration: 1, indexedGeneration: 1, coverage: "COMPLETE", changedDuringRequest: false },
    metrics: {
      typeReference: createTypeReferenceMetrics(),
      importGraph: createImportGraphMetrics(),
      rgCache: {},
      sourceFacts: {},
      javaIndex: {}
    }
  };

  const summary = buildImpactResult({ ...baseInput, options: { ...baseOptions, verbosity: "standard" } });
  const compact = buildImpactResult({ ...baseInput, options: { ...baseOptions, verbosity: "compact" } });
  const diagnostic = buildImpactResult({ ...baseInput, options: { ...baseOptions, verbosity: "diagnostic" } });

  assert.ok("contexts" in summary);
  assert.ok("contexts" in compact);
  assert.ok("readPlan" in diagnostic);

  assert.equal(summary.semantic.completion, "PARTIAL_TIMEOUT");
  assert.equal(summary.semantic.used, false);
  assert.equal(summary.planDegraded, true);
  assert.deepEqual(summary.unresolved, [
    "framework evidence partial; time reserved for the read plan.",
    "Optional read-range query exceeded its deadline; returning a file-only plan.",
    "Static analysis may miss Lombok-generated members."
  ]);
  assert.equal(summary.omittedUnresolved, 3);
  assert.equal(summary.cost.resultBytes, Buffer.byteLength(JSON.stringify(summary), "utf8"));

  assert.equal(compact.semantic.completion, "PARTIAL_TIMEOUT");
  assert.equal(compact.semantic.used, false);
  assert.equal(compact.planDegraded, true);
  assert.equal(Object.hasOwn(compact, "omittedUnresolved"), false);
  assert.equal(compact.cost.resultBytes, Buffer.byteLength(JSON.stringify(compact), "utf8"));

  assert.equal(diagnostic.semantic.completion, "PARTIAL_TIMEOUT");
  assert.equal(diagnostic.semantic.used, false);
  assert.equal(diagnostic.planDegraded, true);
  assert.equal(diagnostic.cost.resultBytes, Buffer.byteLength(JSON.stringify(diagnostic), "utf8"));
});
