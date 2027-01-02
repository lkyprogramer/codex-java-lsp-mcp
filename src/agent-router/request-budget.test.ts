import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import type { ImpactOptions } from "../agent-types.js";
import type { JavaIndexRequestOptions } from "../java-index/java-index-client-api.js";
import { DeadlineBudget } from "../runtime/deadline-budget.js";
import { RgRunner } from "../search/rg-runner.js";
import type { RgQuery, SearchResult } from "../search/search-types.js";
import { buildImpactDetail, withTelemetryRequestScope } from "../telemetry/impact-telemetry.js";
import { AgentRouter } from "./index.js";

class EmptyRgRunner extends RgRunner {
  constructor(private readonly completion: SearchResult["completion"] = "COMPLETE") {
    super();
  }

  override async run(_query: RgQuery, _budget: DeadlineBudget): Promise<SearchResult> {
    return { files: [], completion: this.completion, rawBytes: 0, totalMatches: 0, elapsedMs: 0 };
  }
}

async function collectImpactDetail<T>(run: () => Promise<T>) {
  return withTelemetryRequestScope(async () => {
    const result = await run();
    return { result, detail: buildImpactDetail({ args: {}, value: result, elapsedMs: 0, error: false }) };
  });
}

test("AgentRouter binds the request's absolute budget around the complete JavaIndex call chain", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "agent-router-budget-"));
  const requestBudget = DeadlineBudget.fromTimeout(500);
  let boundOptions: JavaIndexRequestOptions | undefined;
  const status = {
    entries: 0,
    hits: 0,
    misses: 0,
    typeLookupIndexHits: 0,
    typeLookupIndexMisses: 0,
    openSource: "cold",
    coverage: "partial",
    javaIndex: {
      state: "READY",
      indexedGeneration: 1,
      files: 0,
      types: 0,
      methods: 0,
      edges: 0,
      snapshotBytes: 0,
      pendingForeground: 0,
      pendingBackground: 0,
      coverage: [],
      resourceCoverage: []
    }
  };
  const javaIndex = {
    async withRequestOptions<T>(options: JavaIndexRequestOptions, _action: () => Promise<T>): Promise<T> {
      boundOptions = options;
      throw new Error("request-budget-bound");
    },
    async routerStatus() { return status; },
    async queryReadRanges() { return []; },
    async repositoryMarkers() { return new Map<string, string>(); },
    async repositoryFactMarkers() { return { importPrefixFound: false, annotationPrefixFound: false }; },
    async frameworkStatus() { return { coverage: "partial" }; }
  };
  const options: ImpactOptions = {
    anchors: [],
    mode: "balanced",
    profile: "service",
    semanticPolicy: "fast",
    testReadMode: "defer",
    focusModules: [],
    excludeModules: [],
    taskKeywords: [],
    crossModulePolicy: "auto"
  };
  const router = new AgentRouter(root, javaIndex as never, undefined, undefined, new EmptyRgRunner());

  await assert.rejects(
    () => router.impact(options, {
      requestId: "request-budget-test",
      repoRoot: root,
      repoHash: "fixture",
      budget: requestBudget,
      generation: 1,
      cacheReadAllowed: true,
      cacheWriteAllowed: true,
      negativeLookupAllowed: false,
      freshnessMode: "NORMAL",
      mode: "balanced",
      startedAtMs: 0
    }),
    /request-budget-bound/
  );

  assert.equal(boundOptions?.budget, requestBudget, "AgentRouter must not snapshot remaining milliseconds into a new budget");
});

test("legacy auto policy runs the static plan and keeps the finalization reserve", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "agent-router-finalization-budget-"));
  const file = path.join(root, "OrderService.java");
  writeFileSync(file, "public class OrderService { void place() {} }\n", "utf8");
  let readRangeCalls = 0;
  const rangeDeadlines: number[] = [];
  const structureDeadlines: number[] = [];
  const rgDeadlines: number[] = [];
  let boundBudget: DeadlineBudget | undefined;
  let readPlanFinished = false;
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
  const javaIndex = {
    async withRequestOptions<T>(options: JavaIndexRequestOptions, action: () => Promise<T>): Promise<T> {
      const previousBudget = boundBudget;
      boundBudget = options.budget;
      try {
        return await action();
      } finally {
        boundBudget = previousBudget;
      }
    },
    async ensureFresh() {},
    async queryAnchor() { return undefined; },
    async factsFor() { return facts; },
    async methodAt() { return undefined; },
    async findImplementers() {
      if (boundBudget) structureDeadlines.push(boundBudget.deadlineAtMs);
      return [];
    },
    async findTypeReferences() { return []; },
    async findImporters() {
      if (boundBudget) structureDeadlines.push(boundBudget.deadlineAtMs);
      return [];
    },
    async findTypeDefinitions() { return []; },
    async resolvedCallees() { return { callees: [], truncated: false }; },
    async routerStatus() { return structuredClone(status); },
    async queryReadRanges(requests: Array<{ file: string }>) {
      boundBudget?.throwIfExpired("test.queryReadRanges");
      if (boundBudget) rangeDeadlines.push(boundBudget.deadlineAtMs);
      readRangeCalls += 1;
      readPlanFinished = true;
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
    async frameworkFactsForFiles() {
      if (readPlanFinished) status.javaIndex.indexedGeneration = 2;
      return [];
    },
    async declarationsById() { return { types: [], methods: [], fields: [], missingIds: [], truncated: false }; },
    async typesByName(names: readonly unknown[]) { return names.map(() => undefined); },
    async resolvedCalleesFor() { return new Map(); },
    async repositoryMarkers() { return new Map<string, string>(); },
    async repositoryFactMarkers() { return { importPrefixFound: false, annotationPrefixFound: false }; },
    async methodsWithParameterTypes() { return []; },
    async myBatisResourcesByNamespaces() { return new Map(); },
    async frameworkStatus() { return { coverage: "complete" }; }
  };
  const runner = new EmptyRgRunner();
  const run = runner.run.bind(runner);
  runner.run = async (query, stage) => {
    rgDeadlines.push(stage.deadlineAtMs);
    return run(query, stage);
  };
  const router = new AgentRouter(root, javaIndex as never, undefined, undefined, runner);
  const requestBudget = DeadlineBudget.fromTimeout(700, () => 0);

  const options = {
    anchors: [{ file, line: 1, column: 14 }],
    mode: "balanced",
    profile: "service",
    semanticPolicy: "auto",
    testReadMode: "defer",
    focusModules: [],
    excludeModules: [],
    taskKeywords: [],
    crossModulePolicy: "auto",
    verbosity: "diagnostic"
  } satisfies ImpactOptions;
  const request = {
    requestId: "finalization-budget-test",
    repoRoot: root,
    repoHash: "fixture",
    budget: requestBudget,
    generation: 1,
    cacheReadAllowed: true,
    cacheWriteAllowed: true,
    negativeLookupAllowed: false,
    freshnessMode: "NORMAL" as const,
    mode: "balanced" as const,
    startedAtMs: 0
  };
  const { result, detail } = await collectImpactDetail(() => router.impact(options, request));

  assert.equal(readRangeCalls, 1, "the read-plan range batch must still run before the absolute deadline");
  assert.deepEqual(result.semantic, { policy: "auto", used: false, completion: "COMPLETE", readiness: "DISABLED" });
  assert.ok(result.readPlan.length > 0, "the static route must return a usable bounded read plan");
  assert.equal(detail.planDegraded, false);
  assert.equal(result.freshness.indexedGeneration, 2, "final freshness must include JavaIndex work performed by Lombok completeness");
  assert.equal(result.freshness.changedDuringRequest, true);
  assert.equal(JSON.stringify(result).includes("selectedCoordinateRangesByPath"), false, "exact benchmark coordinates must not leak into ImpactResultV6");
  assert.equal(requestBudget.expired(), false, "the router must retain a bounded finalization reserve");

  assert.deepEqual(rangeDeadlines, [600]);
  assert.ok(rgDeadlines.length > 0 && rgDeadlines.every(deadline => deadline === 200));
  assert.ok(structureDeadlines.length > 0 && structureDeadlines.every(deadline => deadline === 200));
  const priorSections = rgDeadlines.length;
  const priorStructure = structureDeadlines.length;
  const tail = DeadlineBudget.fromTimeout(450, () => 0);
  const { result: short, detail: shortDetail } = await collectImpactDetail(() => router.impact({
    anchors: [{ file, line: 1, column: 14 }], mode: "balanced", profile: "service",
    semanticPolicy: "fast", testReadMode: "defer",
    focusModules: [], excludeModules: [], taskKeywords: [], crossModulePolicy: "auto", verbosity: "compact"
  }, {
    requestId: "static-reserve-test", repoRoot: root, repoHash: "fixture", budget: tail, generation: 2,
    cacheReadAllowed: true, cacheWriteAllowed: true, negativeLookupAllowed: false,
    freshnessMode: "NORMAL", mode: "balanced", startedAtMs: 0
  }));
  assert.equal(rgDeadlines.length, priorSections);
  assert.equal(structureDeadlines.length, priorStructure);
  assert.deepEqual(rangeDeadlines, [600, 350]);
  assert.ok("contexts" in short);
  assert.deepEqual(short.semantic, { used: false, completion: "PARTIAL_TIMEOUT" });
  assert.equal(short.planDegraded, true);
  assert.ok(short.contexts.some(item => item.spans.length > 0));
  assert.ok(short.unresolved.some(gap => /framework.*partial/i.test(gap)), "optional work must leave a visible gap");
  assert.equal(shortDetail.planDegraded, true, "the deadline left framework evidence incomplete");
  assert.equal(tail.remainingMs(), 450, "reserving finalization cannot change the parent deadline");
  const summary = await router.impact({ ...options, verbosity: "standard" }, {
    ...request, budget: DeadlineBudget.fromTimeout(100, () => 0)
  });
  assert.ok("contexts" in summary);
  assert.ok(summary.contexts.length > 0 && summary.contexts.every(item => item.spans.length === 0));
  assert.ok(summary.unresolved.some(gap => gap.includes("file-only plan")), "the range gap must survive summary truncation");
  assert.deepEqual(rangeDeadlines, [600, 350]);

  const cancelled = new AbortController();
  cancelled.abort();
  await assert.rejects(router.impact(options, { ...request, signal: cancelled.signal }), { code: "CANCELLED" });
  const expired = requestBudget.forStage(1, 700);
  await assert.rejects(router.impact(options, { ...request, budget: expired }), { code: "DEADLINE_EXCEEDED" });
  const { detail: boundedDetail } = await collectImpactDetail(() => router.impact({ ...options, readPlanMaxItems: 30 }, request));
  assert.equal(boundedDetail.planDegraded, true, "the candidate-output limit bounds the requested read plan");

  const partialRgRouter = new AgentRouter(root, javaIndex as never, undefined, undefined, new EmptyRgRunner("PARTIAL_LIMIT"));
  const { result: limited, detail: limitedDetail } = await collectImpactDetail(() => partialRgRouter.impact(options, request));
  assert.ok(limited.readPlan.some(item => item.ranges.length > 0));
  assert.ok(limited.evidenceGaps.some(gap => /lexical.*PARTIAL_LIMIT/.test(gap)));
  assert.equal(limitedDetail.planDegraded, true, "truncated rg evidence leaves a usable partial plan");
  const failedRouter = new AgentRouter(root, javaIndex as never, undefined, undefined, new EmptyRgRunner("FAILED"));
  const failed = await failedRouter.impact({ ...options, verbosity: "standard" }, request);
  assert.ok("contexts" in failed && failed.unresolved.some(gap => /lexical.*FAILED/.test(gap)));

  let now = 0;
  const budget = DeadlineBudget.fromTimeout(700, () => now);
  javaIndex.queryReadRanges = async () => {
    now = 600;
    boundBudget?.throwIfExpired("test.queryReadRanges");
    return [];
  };
  const interrupted = await failedRouter.impact({ ...options, verbosity: "standard" }, { ...request, budget });
  assert.ok("contexts" in interrupted);
  assert.ok(interrupted.unresolved.some(gap => /lexical.*FAILED/.test(gap)));
  assert.ok(interrupted.unresolved.some(gap => gap.includes("file-only plan")));
});
