import assert from "node:assert/strict";
import test from "node:test";
import { DeadlineBudget } from "../../runtime/deadline-budget.js";
import type { FrameworkIndexView } from "../framework-index-view.js";
import { frameworkEvidenceOriginIds, type FrameworkAdapterContext } from "./adapter.js";
import {
  buildFrameworkCollectResult,
  buildFrameworkEvidenceSignals,
  createFrameworkPreflight,
  errorMessage,
  FRAMEWORK_BUILD_MARKER_NAMES,
  frameworkEvidenceCompleteness,
  isFrameworkAdapterActive
} from "./shared.js";

test("score-only direct contexts conservatively retain every multi-anchor origin", () => {
  const sourceFile = "/repo/src/main/java/demo/Seed.java";
  const context = {
    repoRoot: "/repo",
    anchors: [
      { id: "A1", absolutePath: "/repo/A.java", line: 1, column: 1, profile: "service", symbolName: "A", kind: "class" },
      { id: "A2", absolutePath: "/repo/B.java", line: 1, column: 1, profile: "service", symbolName: "B", kind: "class" }
    ],
    candidateFiles: [sourceFile],
    staticEvidence: [{
      file: sourceFile,
      signals: [],
      familyScores: { STATIC_STRUCTURE: 1 },
      finalScore: 1,
      confidence: "medium",
      degradation: []
    }],
    frameworkIndex: {} as FrameworkIndexView,
    generation: 1,
    budget: DeadlineBudget.fromTimeout(5_000)
  } as FrameworkAdapterContext;

  assert.deepEqual(frameworkEvidenceOriginIds(context, sourceFile), ["A1", "A2"]);
});

test("preflight shares status and marker lookups for one request", async () => {
  let statusCalls = 0;
  let markerCalls = 0;
  let factMarkerCalls = 0;
  const index = {
    frameworkStatus: async () => {
      statusCalls += 1;
      return { coverage: "complete" as const };
    },
    repositoryMarkers: async () => {
      markerCalls += 1;
      return new Map([["pom.xml", "plain"]]);
    },
    repositoryFactMarkers: async () => {
      factMarkerCalls += 1;
      return { importPrefixFound: false, annotationPrefixFound: false };
    }
  } as unknown as FrameworkIndexView;
  const preflight = createFrameworkPreflight(index);

  assert.deepEqual(await preflight.status(), { coverage: "complete" });
  assert.deepEqual(await preflight.status(), { coverage: "complete" });
  assert.equal(preflight.statusUnavailable(), false);
  assert.deepEqual([...await preflight.repositoryMarkers(["pom.xml", "module/pom.xml"])], [["pom.xml", "plain"]]);
  await preflight.repositoryMarkers(["module/pom.xml", "pom.xml"]);
  await preflight.repositoryFactMarkers({ importPrefixes: ["b", "a"], annotationPrefixes: ["c"] });
  await preflight.repositoryFactMarkers({ importPrefixes: ["a", "b"], annotationPrefixes: ["c"] });

  assert.equal(statusCalls, 1);
  assert.equal(markerCalls, 1);
  assert.equal(factMarkerCalls, 1);
});

test("failed retryable marker queries are evicted", async () => {
  let calls = 0;
  const index = {
    repositoryMarkers: async () => {
      calls += 1;
      if (calls === 1) throw new Error("transient marker failure");
      return new Map<string, string>();
    }
  } as unknown as FrameworkIndexView;
  const preflight = createFrameworkPreflight(index);

  await assert.rejects(preflight.repositoryMarkers(["pom.xml"]), /transient marker failure/);
  await preflight.repositoryMarkers(["pom.xml"]);
  assert.equal(calls, 2);
});

test("unavailable status is cached conservatively and diagnosed", async () => {
  let calls = 0;
  const index = {
    frameworkStatus: async () => {
      calls += 1;
      throw new Error("worker unavailable");
    }
  } as unknown as FrameworkIndexView;
  const preflight = createFrameworkPreflight(index);

  assert.deepEqual(await preflight.status(), { coverage: "degraded" });
  assert.deepEqual(await preflight.status(), { coverage: "degraded" });
  assert.equal(calls, 1);
  assert.equal(preflight.statusUnavailable(), true);
  assert.deepEqual(preflight.diagnostics(), ["framework preflight status unavailable: worker unavailable"]);
});

function activationContext(overrides: {
  markers?: (paths: readonly string[]) => Promise<Map<string, string>>;
  status?: () => Promise<{ coverage: "complete" | "partial" | "degraded" }>;
  budget?: DeadlineBudget;
}): FrameworkAdapterContext {
  const index: Pick<FrameworkIndexView, "repositoryMarkers" | "frameworkStatus"> = {
    repositoryMarkers: overrides.markers ?? (async () => new Map()),
    frameworkStatus: overrides.status ?? (async () => ({ coverage: "complete" }))
  };
  return {
    repoRoot: "/repo",
    anchors: [{ id: "A1", absolutePath: "/repo/mod-a/src/main/java/demo/A.java", line: 1, column: 1, profile: "service", symbolName: "A", kind: "class" }],
    candidateFiles: [],
    staticEvidence: [],
    frameworkIndex: index as FrameworkIndexView,
    generation: 1,
    budget: overrides.budget ?? DeadlineBudget.fromTimeout(5_000)
  };
}

test("isFrameworkAdapterActive returns false immediately when budget is already expired", async () => {
  let now = 0;
  const budget = DeadlineBudget.fromTimeout(10, () => now);
  now = 10;
  let markerCalls = 0;
  let factCalls = 0;
  let statusCalls = 0;
  const context = activationContext({
    budget,
    markers: async () => {
      markerCalls += 1;
      return new Map([["pom.xml", "org.example"]]);
    },
    status: async () => {
      statusCalls += 1;
      return { coverage: "partial" };
    }
  });

  const active = await isFrameworkAdapterActive(context, {
    dependencyPattern: /org\.example/,
    hasFrameworkFacts: async () => {
      factCalls += 1;
      return true;
    }
  });

  assert.equal(active, false);
  assert.equal(markerCalls, 0);
  assert.equal(factCalls, 0);
  assert.equal(statusCalls, 0);
});

test("isFrameworkAdapterActive short-circuits on matching build markers", async () => {
  assert.deepEqual(FRAMEWORK_BUILD_MARKER_NAMES, ["pom.xml", "build.gradle", "build.gradle.kts"]);
  let queriedPaths: readonly string[] = [];
  let factCalls = 0;
  let statusCalls = 0;
  const context = activationContext({
    markers: async paths => {
      queriedPaths = paths;
      return new Map([["mod-a/build.gradle.kts", "implementation(\"org.example:demo\")"]]);
    },
    status: async () => {
      statusCalls += 1;
      return { coverage: "complete" };
    }
  });

  const active = await isFrameworkAdapterActive(context, {
    dependencyPattern: /org\.example/,
    hasFrameworkFacts: async () => {
      factCalls += 1;
      return false;
    }
  });

  assert.equal(active, true);
  assert.deepEqual(queriedPaths, [
    "pom.xml",
    "build.gradle",
    "build.gradle.kts",
    "mod-a/pom.xml",
    "mod-a/build.gradle",
    "mod-a/build.gradle.kts"
  ]);
  assert.equal(factCalls, 0);
  assert.equal(statusCalls, 0);
});

test("isFrameworkAdapterActive stops when budget expires after build-marker check", async () => {
  let now = 0;
  const budget = DeadlineBudget.fromTimeout(10, () => now);
  let factCalls = 0;
  let statusCalls = 0;
  const context = activationContext({
    budget,
    markers: async () => {
      now = 10;
      return new Map();
    },
    status: async () => {
      statusCalls += 1;
      return { coverage: "partial" };
    }
  });

  const active = await isFrameworkAdapterActive(context, {
    dependencyPattern: /org\.example/,
    hasFrameworkFacts: async () => {
      factCalls += 1;
      return true;
    }
  });

  assert.equal(active, false);
  assert.equal(factCalls, 0);
  assert.equal(statusCalls, 0);
});

test("isFrameworkAdapterActive short-circuits when hasFrameworkFacts matches", async () => {
  let factCalls = 0;
  let statusCalls = 0;
  const context = activationContext({
    markers: async () => new Map([["pom.xml", "unrelated"]]),
    status: async () => {
      statusCalls += 1;
      return { coverage: "complete" };
    }
  });

  const active = await isFrameworkAdapterActive(context, {
    dependencyPattern: /org\.example/,
    hasFrameworkFacts: async () => {
      factCalls += 1;
      return true;
    }
  });

  assert.equal(active, true);
  assert.equal(factCalls, 1);
  assert.equal(statusCalls, 0);
});

test("isFrameworkAdapterActive stops when budget expires after fact check", async () => {
  let now = 0;
  const budget = DeadlineBudget.fromTimeout(10, () => now);
  let statusCalls = 0;
  const context = activationContext({
    budget,
    markers: async () => new Map(),
    status: async () => {
      statusCalls += 1;
      return { coverage: "partial" };
    }
  });

  const active = await isFrameworkAdapterActive(context, {
    dependencyPattern: /org\.example/,
    hasFrameworkFacts: async () => {
      now = 10;
      return false;
    }
  });

  assert.equal(active, false);
  assert.equal(statusCalls, 0);
});

test("isFrameworkAdapterActive falls back to partial-coverage index status", async () => {
  const completeContext = activationContext({
    status: async () => ({ coverage: "complete" })
  });
  const partialContext = activationContext({
    status: async () => ({ coverage: "partial" })
  });
  const degradedContext = activationContext({
    status: async () => ({ coverage: "degraded" })
  });

  const options = {
    dependencyPattern: /org\.example/,
    hasFrameworkFacts: async () => false
  };

  assert.equal(await isFrameworkAdapterActive(completeContext, options), false);
  assert.equal(await isFrameworkAdapterActive(partialContext, options), true);
  assert.equal(await isFrameworkAdapterActive(degradedContext, options), true);
});

test("errorMessage formats Error instances and non-Error values", () => {
  assert.equal(errorMessage(new Error("boom")), "boom");
  assert.equal(errorMessage("plain failure"), "plain failure");
  assert.equal(errorMessage(42), "42");
});

test("frameworkEvidenceCompleteness maps index coverage values", () => {
  assert.equal(frameworkEvidenceCompleteness("complete"), "COMPLETE");
  assert.equal(frameworkEvidenceCompleteness("partial"), "PARTIAL");
  assert.equal(frameworkEvidenceCompleteness("degraded"), "UNKNOWN");
});

test("buildFrameworkEvidenceSignals numbers signals sequentially and applies optional read-target overrides", () => {
  const signals = buildFrameworkEvidenceSignals(
    [
      {
        candidateFile: "/repo/src/main/java/demo/TargetA.java",
        anchorIds: ["A1", "A2"],
        kind: "SPRING_INJECTION",
        confidence: 0.95,
        weight: 90,
        sourceFile: "/repo/src/main/java/demo/Source.java",
        detail: "Source constructor parameter"
      },
      {
        candidateFile: "/repo/src/main/resources/mapper/OrderMapper.xml",
        anchorIds: ["A1"],
        kind: "MYBATIS_STATEMENT_METHOD",
        confidence: 0.98,
        weight: 110,
        sourceFile: "/repo/src/main/java/demo/OrderMapper.java",
        detail: "OrderMapper.findById() statement",
        candidateNodeId: "stmt:findById",
        positions: [{ line: 12, column: 3 }]
      },
      {
        candidateFile: "/repo/src/main/java/demo/Skipped.java",
        anchorIds: [],
        kind: "MAPSTRUCT_SOURCE",
        confidence: 0.95,
        weight: 75,
        sourceFile: "/repo/src/main/java/demo/OrderMapper.java",
        detail: "no anchors"
      }
    ],
    {
      providerId: "mybatis",
      providerVersion: "1",
      generation: 7,
      completeness: "PARTIAL"
    }
  );

  assert.equal(signals.length, 3);
  assert.deepEqual(signals[0], {
    signalId: "mybatis:1",
    candidateFile: "/repo/src/main/java/demo/TargetA.java",
    anchorId: "A1",
    kind: "SPRING_INJECTION",
    family: "FRAMEWORK",
    provenance: "FRAMEWORK_INFERRED",
    confidence: 0.95,
    completeness: "PARTIAL",
    weight: 90,
    sourceFile: "/repo/src/main/java/demo/Source.java",
    positions: [],
    providerId: "mybatis",
    providerVersion: "1",
    generation: 7,
    detail: "Source constructor parameter",
    candidateMetadata: {
      categories: ["framework"],
      reasons: ["SPRING_INJECTION"],
      verifiedBy: ["SPRING_INJECTION"],
      matchCount: 0
    }
  });
  assert.equal("candidateNodeId" in signals[0], false);
  assert.equal(signals[1]?.signalId, "mybatis:2");
  assert.equal(signals[1]?.anchorId, "A2");
  assert.deepEqual(signals[2], {
    signalId: "mybatis:3",
    candidateFile: "/repo/src/main/resources/mapper/OrderMapper.xml",
    candidateNodeId: "stmt:findById",
    anchorId: "A1",
    kind: "MYBATIS_STATEMENT_METHOD",
    family: "FRAMEWORK",
    provenance: "FRAMEWORK_INFERRED",
    confidence: 0.98,
    completeness: "PARTIAL",
    weight: 110,
    sourceFile: "/repo/src/main/java/demo/OrderMapper.java",
    positions: [{ line: 12, column: 3 }],
    providerId: "mybatis",
    providerVersion: "1",
    generation: 7,
    detail: "OrderMapper.findById() statement",
    candidateMetadata: {
      categories: ["framework"],
      reasons: ["MYBATIS_STATEMENT_METHOD"],
      verifiedBy: ["MYBATIS_STATEMENT_METHOD"],
      matchCount: 0
    }
  });
});

test("buildFrameworkCollectResult computes completion and appends timeout diagnostic after existing diagnostics", () => {
  const inputDiagnostics = ["spring adapter: resolvedCallees truncated for at least one Spring-managed method"];
  const timedOutResult = buildFrameworkCollectResult({
    providerId: "spring",
    providerVersion: "3",
    evidence: [],
    elapsedMs: 12,
    timedOut: true,
    limited: true,
    metadata: { endpoints: [], transactionalMethodIds: [] },
    diagnostics: inputDiagnostics
  });
  assert.equal(timedOutResult.outcome.completion, "PARTIAL_TIMEOUT");
  assert.equal(timedOutResult.outcome.elapsedMs, 12);
  assert.deepEqual(timedOutResult.metadata, { endpoints: [], transactionalMethodIds: [] });
  assert.deepEqual(timedOutResult.diagnostics, [
    "spring adapter: resolvedCallees truncated for at least one Spring-managed method",
    "spring adapter: deadline exhausted before all bounded framework work completed"
  ]);
  assert.deepEqual(inputDiagnostics, [
    "spring adapter: resolvedCallees truncated for at least one Spring-managed method"
  ]);

  const limitedResult = buildFrameworkCollectResult({
    providerId: "mybatis",
    providerVersion: "1",
    evidence: [],
    elapsedMs: 5,
    timedOut: false,
    limited: true,
    diagnostics: []
  });
  assert.equal(limitedResult.outcome.completion, "PARTIAL_LIMIT");
  assert.deepEqual(limitedResult.metadata, {});
  assert.deepEqual(limitedResult.diagnostics, []);

  const completeResult = buildFrameworkCollectResult({
    providerId: "mapstruct",
    providerVersion: "1",
    evidence: [],
    elapsedMs: 3,
    timedOut: false,
    diagnostics: []
  });
  assert.equal(completeResult.outcome.completion, "COMPLETE");
  assert.deepEqual(completeResult.metadata, {});
  assert.deepEqual(completeResult.diagnostics, []);
});
