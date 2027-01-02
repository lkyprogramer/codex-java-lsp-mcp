// input: Family-derived protected paths and the ranked candidate pool before V6 planning.
// output: The bounded compatibility core passed to the token-aware ReadPlan planner.
// pos: Task 30 regression coverage for the final V6 protected-core boundary.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import type { CandidateFile, ImpactOptions, ImpactVerbosity, ResolvedAnchor } from "../agent-types.js";
import type { JavaIndexRequestOptions } from "../java-index/java-index-client-api.js";
import { DeadlineBudget } from "../runtime/deadline-budget.js";
import { RgRunner } from "../search/rg-runner.js";
import type { RgQuery, SearchResult } from "../search/search-types.js";
import { genericFamilyRankPolicy } from "./family-ranker.js";
import { AgentRouter, readPlanProtectedPaths } from "./index.js";
import type { RankCandidatesContext } from "./rank-candidates.js";

const options: ImpactOptions = {
  anchors: [],
  mode: "balanced",
  profile: "controller",
  semanticPolicy: "fast",
  testReadMode: "defer",
  focusModules: [],
  excludeModules: [],
  taskKeywords: [],
  crossModulePolicy: "auto"
};

const anchor: ResolvedAnchor = {
  id: "A1",
  absolutePath: "/repo/src/main/java/demo/ClientUpdateController.java",
  path: "src/main/java/demo/ClientUpdateController.java",
  module: "demo",
  sourceSet: "main",
  line: 1,
  column: 1,
  profile: "controller",
  symbolName: "check",
  className: "ClientUpdateController",
  kind: "class"
};

function candidate(absolutePath: string, overrides: Partial<CandidateFile> = {}): CandidateFile {
  return {
    absolutePath,
    path: absolutePath.slice("/repo/".length),
    module: "demo",
    sourceSet: "main",
    score: 100,
    matchCount: 1,
    positions: [{ line: 1, column: 1 }],
    categories: ["semantic"],
    reasons: ["reference"],
    verifiedBy: ["reference"],
    ...overrides
  };
}

test("generic seed references stay outside the V6 protected core", () => {
  const target = candidate(anchor.absolutePath, {
    score: 1_000,
    reasons: ["target"],
    verifiedBy: ["anchor"]
  });
  const exactReference = candidate("/repo/src/main/java/demo/ClientResponseAssembler.java");
  const lexicalOnly = candidate("/repo/src/main/java/demo/ClientUpdateSearch.java", {
    score: 95,
    categories: ["java"],
    reasons: ["rg:java"],
    verifiedBy: ["rg"]
  });
  const context: RankCandidatesContext = {
    anchors: [anchor],
    options,
    suppressed: { deferredTests: 0, crossModuleConsumers: 0, excludedModules: 0 },
    repoRoot: "/repo",
    familyRankPolicy: genericFamilyRankPolicy
  };

  const protectedPaths = readPlanProtectedPaths(
    [target, exactReference, lexicalOnly],
    new Set<string>(),
    context
  );

  assert.equal(
    protectedPaths.has(exactReference.absolutePath),
    false,
    "a generic type reference must remain candidate evidence, not consume Task 30's protected core"
  );
  assert.equal(
    protectedPaths.has(lexicalOnly.absolutePath),
    false,
    "lexical-only evidence must not gain a compatibility protected slot"
  );
});

class StubRgRunner extends RgRunner {
  constructor(private readonly completion: SearchResult["completion"] = "COMPLETE") {
    super();
  }

  override async run(_query: RgQuery, _budget: DeadlineBudget): Promise<SearchResult> {
    return { files: [], completion: this.completion, rawBytes: 0, totalMatches: 0, elapsedMs: 0 };
  }
}

function createRouterFixture(config: {
  rgCompletion?: SearchResult["completion"];
  lombok?: boolean;
  expireRangeQuery?: boolean;
  disableRequestOptions?: boolean;
} = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "agent-router-completion-"));
  const file = path.join(root, "OrderService.java");
  writeFileSync(file, "public class OrderService { void place() {} }\n", "utf8");
  let boundBudget: DeadlineBudget | undefined;
  let now = 0;

  const status = {
    entries: 1,
    hits: 0,
    misses: 0,
    typeLookupIndexHits: 0,
    typeLookupIndexMisses: 0,
    openSource: "cold",
    coverage: "complete",
    javaIndex: {
      state: "READY",
      indexedGeneration: 1,
      files: 1,
      types: 1,
      methods: 1,
      edges: 0,
      snapshotBytes: 0,
      pendingForeground: 0,
      pendingBackground: 0,
      coverage: [],
      resourceCoverage: []
    }
  };
  const facts = {
    absolutePath: file,
    path: "OrderService.java",
    sourceSet: "main",
    typeName: "OrderService",
    kind: "class",
    implementsTypes: [],
    referencedTypes: [],
    imports: [],
    wildcardImports: [],
    annotations: [],
    methods: [],
    factSource: "javaIndex"
  };
  const emptyFrameworkFacts = {
    types: [], methods: [], fields: [], missingIds: [], truncated: false,
    relativePath: "OrderService.java", module: "", sourceSet: "main", packageName: "", imports: [], coverage: "COMPLETE"
  };
  const lombokFacts = {
    ...emptyFrameworkFacts,
    types: [{
      id: "T1",
      name: "OrderService",
      fqn: "demo.OrderService",
      kind: "class",
      line: 1,
      column: 1,
      annotations: [{ name: "Data", resolvedFqn: "lombok.Data" }]
    }]
  };

  const javaIndex = {
    ...(config.disableRequestOptions ? {} : {
      async withRequestOptions<T>(requestOptions: JavaIndexRequestOptions, action: () => Promise<T>): Promise<T> {
        const previous = boundBudget;
        boundBudget = requestOptions.budget;
        try {
          return await action();
        } finally {
          boundBudget = previous;
        }
      }
    }),
    async ensureFresh() {},
    async queryAnchor() { return undefined; },
    async factsFor() { return facts; },
    async methodAt() { return undefined; },
    async findImplementers() { return []; },
    async findTypeReferences() { return []; },
    async findImporters() { return []; },
    async findTypeDefinitions() { return []; },
    async resolvedCallees() { return { callees: [], truncated: false }; },
    async routerStatus() { return structuredClone(status); },
    async queryReadRanges(requests: Array<{ file: string }>) {
      if (config.expireRangeQuery) {
        now = 600;
        boundBudget?.throwIfExpired("test.queryReadRanges");
      }
      return requests.map(request => ({
        file: request.file,
        ranges: [{
          startLine: 1,
          endLine: 1,
          range: { start: { line: 1, column: 1 }, end: { line: 2, column: 1 } },
          kind: "fallback",
          estimatedBytes: 48
        }]
      }));
    },
    async frameworkFactsFor() { return emptyFrameworkFacts; },
    async frameworkFactsForFiles() { return config.lombok ? [lombokFacts] : []; },
    async declarationsById() { return { types: [], methods: [], fields: [], missingIds: [], truncated: false }; },
    async typesByName(names: readonly unknown[]) { return names.map(() => undefined); },
    async resolvedCalleesFor() { return new Map(); },
    async repositoryMarkers() { return new Map<string, string>(); },
    async repositoryFactMarkers() { return { importPrefixFound: false, annotationPrefixFound: false }; },
    async methodsWithParameterTypes() { return []; },
    async myBatisResourcesByNamespaces() { return new Map(); },
    async frameworkStatus() { return { coverage: "complete" }; }
  };

  const router = new AgentRouter(root, javaIndex as never, undefined, undefined, new StubRgRunner(config.rgCompletion));
  const requestFor = (timeoutMs: number) => {
    now = 0;
    return {
      requestId: "completion-test",
      repoRoot: root,
      repoHash: "fixture",
      budget: DeadlineBudget.fromTimeout(timeoutMs, () => now),
      generation: 1,
      cacheReadAllowed: true,
      cacheWriteAllowed: true,
      negativeLookupAllowed: false,
      freshnessMode: "NORMAL" as const,
      mode: "balanced" as const,
      startedAtMs: 0
    };
  };
  const impactOptions = (verbosity: ImpactVerbosity): ImpactOptions => ({
    anchors: [{ file, line: 1, column: 14 }],
    mode: "balanced",
    profile: "service",
    semanticPolicy: "fast",
    testReadMode: "defer",
    focusModules: [],
    excludeModules: [],
    taskKeywords: [],
    crossModulePolicy: "auto",
    verbosity
  });

  return {
    router,
    requestFor,
    impactOptions,
    cleanup: () => rmSync(root, { recursive: true, force: true })
  };
}

test("clean AgentRouter.impact reports COMPLETE and planDegraded=false across detail modes", async () => {
  const fixture = createRouterFixture();
  try {
    for (const verbosity of ["compact", "standard", "diagnostic"] as const) {
      const result = await fixture.router.impact(fixture.impactOptions(verbosity), fixture.requestFor(1000));
      assert.equal(result.semantic.completion, "COMPLETE", verbosity);
      assert.equal(result.semantic.used, false, verbosity);
      assert.equal(result.planDegraded, false, verbosity);
      if ("contexts" in result) {
        assert.equal(Object.hasOwn(result, "omittedUnresolved"), false, verbosity);
        if (verbosity === "compact") assert.deepEqual(result.unresolved, []);
      }
    }
  } finally {
    fixture.cleanup();
  }
});

test("provider timeout reports PARTIAL_TIMEOUT and planDegraded=true across compact, summary, and diagnostic", async () => {
  const fixture = createRouterFixture();
  try {
    for (const verbosity of ["compact", "standard", "diagnostic"] as const) {
      const result = await fixture.router.impact(fixture.impactOptions(verbosity), fixture.requestFor(450));
      assert.equal(result.semantic.completion, "PARTIAL_TIMEOUT", verbosity);
      assert.equal(result.semantic.used, false, verbosity);
      assert.equal(result.planDegraded, true, verbosity);
      if ("contexts" in result && verbosity === "standard") {
        assert.match(result.unresolved[0] ?? "", /evidence partial/i);
        assert.equal(result.omittedUnresolved, 1);
      }
    }
  } finally {
    fixture.cleanup();
  }
});

test("expired read-range query reports PARTIAL_TIMEOUT and file-only fallback appears ahead of Lombok and boilerplate", async () => {
  const timeoutFixture = createRouterFixture({ expireRangeQuery: true });
  const fileOnlyWithLombok = createRouterFixture({ disableRequestOptions: true, lombok: true });
  try {
    for (const verbosity of ["compact", "standard", "diagnostic"] as const) {
      const result = await timeoutFixture.router.impact(timeoutFixture.impactOptions(verbosity), timeoutFixture.requestFor(700));
      assert.equal(result.semantic.completion, "PARTIAL_TIMEOUT", verbosity);
      assert.equal(result.planDegraded, true, verbosity);
    }
    const timeoutSummary = await timeoutFixture.router.impact(timeoutFixture.impactOptions("standard"), timeoutFixture.requestFor(700));
    assert.ok("contexts" in timeoutSummary);
    assert.ok(timeoutSummary.unresolved.some(gap => gap.includes("file-only plan")));
    assert.ok((timeoutSummary.omittedUnresolved ?? 0) > 0, "clipped boilerplate reminders must be counted");

    const fileOnlySummary = await fileOnlyWithLombok.router.impact(
      fileOnlyWithLombok.impactOptions("standard"),
      fileOnlyWithLombok.requestFor(1000)
    );
    assert.ok("contexts" in fileOnlySummary);
    assert.equal(fileOnlySummary.semantic.completion, "PARTIAL_LIMIT");
    assert.equal(fileOnlySummary.planDegraded, true);
    const fileOnlyIndex = fileOnlySummary.unresolved.findIndex(gap => gap.includes("file-only plan"));
    const lombokIndex = fileOnlySummary.unresolved.findIndex(gap => gap.includes("Lombok"));
    assert.equal(fileOnlyIndex, 0, "file-only warning must appear before Lombok and boilerplate");
    assert.ok(lombokIndex > fileOnlyIndex, "Lombok warning must follow file-only warning");
    assert.ok((fileOnlySummary.omittedUnresolved ?? 0) > 0);
  } finally {
    timeoutFixture.cleanup();
    fileOnlyWithLombok.cleanup();
  }
});

test("lexical limit reports PARTIAL_LIMIT and lexical failure reports FAILED with planDegraded=true", async () => {
  const limitedFixture = createRouterFixture({ rgCompletion: "PARTIAL_LIMIT" });
  const failedFixture = createRouterFixture({ rgCompletion: "FAILED" });
  try {
    const limited = await limitedFixture.router.impact(limitedFixture.impactOptions("standard"), limitedFixture.requestFor(1000));
    assert.ok("contexts" in limited);
    assert.equal(limited.semantic.completion, "PARTIAL_LIMIT");
    assert.equal(limited.planDegraded, true);
    assert.match(limited.unresolved[0] ?? "", /lexical search incomplete \(PARTIAL_LIMIT\)/);
    assert.equal(limited.omittedUnresolved, 1);

    const failed = await failedFixture.router.impact(failedFixture.impactOptions("standard"), failedFixture.requestFor(1000));
    assert.ok("contexts" in failed);
    assert.equal(failed.semantic.completion, "FAILED");
    assert.equal(failed.planDegraded, true);
    assert.match(failed.unresolved[0] ?? "", /lexical search incomplete \(FAILED\)/);
    assert.equal(failed.omittedUnresolved, 1);
  } finally {
    limitedFixture.cleanup();
    failedFixture.cleanup();
  }
});

test("Lombok plus provider timeout places timeout ahead of Lombok and boilerplate in summary mode", async () => {
  const fixture = createRouterFixture({ lombok: true, rgCompletion: "PARTIAL_TIMEOUT" });
  try {
    const summary = await fixture.router.impact(fixture.impactOptions("standard"), fixture.requestFor(700));
    assert.ok("contexts" in summary);
    assert.equal(summary.semantic.completion, "PARTIAL_TIMEOUT");
    assert.equal(summary.planDegraded, true);
    const timeoutIndex = summary.unresolved.findIndex(gap => /evidence partial/i.test(gap));
    const lombokIndex = summary.unresolved.findIndex(gap => gap.includes("Lombok"));
    assert.equal(timeoutIndex, 0);
    assert.equal(lombokIndex, 1);
    assert.equal(summary.omittedUnresolved, 2);
  } finally {
    fixture.cleanup();
  }
});
