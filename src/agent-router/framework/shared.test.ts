import assert from "node:assert/strict";
import test from "node:test";
import { DeadlineBudget } from "../../runtime/deadline-budget.js";
import type { FrameworkIndexView } from "../framework-index-view.js";
import { frameworkEvidenceOriginIds, type FrameworkAdapterContext } from "./adapter.js";
import {
  createFrameworkPreflight,
  FRAMEWORK_BUILD_MARKER_NAMES,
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
