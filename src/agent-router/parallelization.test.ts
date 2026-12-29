// input: Barrier-synchronized mock javaIndex, rgRunner, frameworkAdapters, and JdtlsSession stubs.
// output: Regression coverage proving parallel execution, bounded concurrency caps, and order-independent determinism.
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { CandidateFile, ImpactOptions, ResolvedAnchor } from "../agent-types.js";
import { JdtlsSession } from "../jdtls-session.js";
import { MAX_QUERY_WORKERS } from "../java-index/snapshot/query-pool.js";
import type { LayoutContext } from "../layout-probe.js";
import { toFileUri } from "../repo-layout.js";
import { resolveRoutingPolicy } from "../routing-policy.js";
import { DeadlineBudget } from "../runtime/deadline-budget.js";
import { JavaIntelligenceError } from "../runtime/intelligence-error.js";
import { RgRunner } from "../search/rg-runner.js";
import type { SearchResult } from "../search/search-types.js";
import type { PersistedSemanticEdge, SemanticEdgeStoreV2 } from "../semantic-edge-store.js";
import { AgentRouter } from "./index.js";
import {
  collectImportGraphCandidates,
  collectPersistedSemanticCandidates,
  collectTypeGraphCandidates
} from "./candidate-collectors.js";
import type { FrameworkAdapter, FrameworkAdapterContext, FrameworkCollectResult } from "./framework/adapter.js";
import { runFrameworkAdapters } from "./framework/runner.js";
import type { FrameworkFileFacts, FrameworkIndexView } from "./framework-index-view.js";
import {
  createImportGraphMetrics,
  createPersistedSemanticMetrics,
  createSemanticMetrics,
  createTypeReferenceMetrics
} from "./impact-metrics.js";
import type { RouterIndex, RouterIndexStatus } from "./java-index-router.js";
import { collectRelationshipEvidence, type RelationshipProviderInput } from "./providers/relationship-provider.js";
import { collectStaticStructureEvidence } from "./providers/static-provider.js";
import type { ProviderInput } from "./evidence.js";
import type { FactsForFilesResult, JavaSourceFacts } from "./router-facts.js";
import { collectSemanticSeed, semanticVerify } from "./semantic.js";

type Deferred<T = void> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
};

function deferred<T = void>(): Deferred<T> {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>(res => { resolve = res; });
  return { promise, resolve };
}

async function flushMicrotasks(turns = 6): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

/**
 * Releases waiters once `expected` concurrent callers arrive, or after microtask
 * draining so a sequential regression fails an assertion instead of hanging.
 */
function createConcurrencyGate(expected: number): {
  enter: () => Promise<void>;
  maxInFlight: () => number;
} {
  let inFlight = 0;
  let peak = 0;
  let waiters: Array<() => void> = [];
  let drainScheduled = false;

  const releaseAll = (): void => {
    const batch = waiters;
    waiters = [];
    drainScheduled = false;
    for (const release of batch) release();
  };

  return {
    async enter(): Promise<void> {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      const gate = deferred<void>();
      waiters.push(() => gate.resolve());
      if (waiters.length >= expected) {
        queueMicrotask(releaseAll);
      } else if (!drainScheduled) {
        drainScheduled = true;
        void flushMicrotasks(32).then(releaseAll);
      }
      await gate.promise;
      inFlight -= 1;
    },
    maxInFlight: () => peak
  };
}

function makeAnchor(
  id: string,
  className: string,
  options: Partial<ResolvedAnchor> = {}
): ResolvedAnchor {
  const rel = `src/main/java/demo/${className}.java`;
  return {
    id,
    absolutePath: `/repo/${rel}`,
    path: rel,
    module: "root",
    layer: "service",
    sourceSet: "main",
    line: 10,
    column: 5,
    symbolName: className,
    className,
    kind: "interface",
    profile: "port",
    ...options
  };
}

function makeFacts(absolutePath: string, overrides: Partial<JavaSourceFacts> = {}): JavaSourceFacts {
  const base = path.basename(absolutePath, ".java");
  return {
    absolutePath,
    path: absolutePath.replace(/^\/repo\//, ""),
    module: "root",
    layer: "service",
    sourceSet: "main",
    packageName: "demo",
    typeName: base,
    qualifiedName: `demo.${base}`,
    typeId: `type:demo.${base}`,
    kind: "class",
    implementsTypes: [],
    referencedTypes: [],
    imports: [],
    wildcardImports: [],
    annotations: [],
    methods: [],
    factSource: "javaIndex",
    ...overrides
  };
}

function baseImpactOptions(anchors: readonly ResolvedAnchor[]): ImpactOptions {
  return {
    anchors: anchors.map(anchor => ({ file: anchor.absolutePath, line: anchor.line, column: anchor.column })),
    mode: "balanced",
    profile: "auto",
    semanticPolicy: "auto",
    semanticTimeoutMs: 1_500,
    readPlanMaxItems: 10,
    readPlanMaxBytes: 32_768,
    testReadMode: "defer",
    focusModules: [],
    excludeModules: [],
    taskKeywords: [],
    crossModulePolicy: "auto",
    verbosity: "diagnostic"
  };
}

function emptyRouterStatus(): RouterIndexStatus {
  return {
    entries: 10,
    hits: 0,
    misses: 0,
    typeLookupIndexHits: 0,
    typeLookupIndexMisses: 0,
    openSource: "own-snapshot",
    coverage: "complete",
    javaIndex: {
      state: "READY",
      files: 10,
      types: 10,
      methods: 10,
      edges: 10,
      snapshotBytes: 1024,
      indexedGeneration: 1,
      pendingForeground: 0,
      pendingBackground: 0,
      coverage: [],
      resourceCoverage: []
    }
  };
}

function fakeFrameworkFacts(overrides: Partial<FrameworkFileFacts> = {}): FrameworkFileFacts {
  return {
    relativePath: "src/main/java/demo/Anchor.java",
    module: "root",
    sourceSet: "main",
    packageName: "demo",
    imports: [],
    types: [],
    fields: [],
    methods: [],
    missingIds: [],
    truncated: false,
    coverage: "COMPLETE",
    ...overrides
  };
}

function fakeFrameworkIndex(overrides: Partial<FrameworkIndexView> = {}): FrameworkIndexView {
  return {
    frameworkFactsFor: async () => fakeFrameworkFacts(),
    frameworkFactsForFiles: async () => [],
    declarationsById: async () => ({ types: [], methods: [], fields: [], missingIds: [], truncated: false }),
    typesByName: async names => names.map(() => undefined),
    resolvedCallees: async () => ({ callees: [], truncated: false }),
    resolvedCalleesFor: async () => new Map(),
    repositoryMarkers: async () => new Map(),
    repositoryFactMarkers: async () => ({ importPrefixFound: false, annotationPrefixFound: false }),
    methodsWithParameterTypes: async () => [],
    myBatisResourcesByNamespaces: async () => new Map(),
    frameworkStatus: async () => ({ coverage: "complete" }),
    ...overrides
  };
}

function fakeRouterIndex(overrides: Partial<RouterIndex> = {}): RouterIndex {
  return {
    ensureFresh: async () => undefined,
    routerStatus: async () => emptyRouterStatus(),
    localRouterStatus: () => emptyRouterStatus(),
    factsFor: async (file: string) => makeFacts(file),
    findImplementers: async () => [],
    findTypeDefinitions: async () => [],
    findImporters: async () => [],
    findTypeReferences: async () => [],
    methodAt: async () => undefined,
    queryAnchor: async () => undefined,
    queryReadRanges: async () => [],
    ...overrides
  };
}

function fakeEdgeStore(overrides: Partial<SemanticEdgeStoreV2> = {}): SemanticEdgeStoreV2 {
  return {
    findFrom: () => [],
    putComplete: async () => undefined,
    flush: async () => undefined,
    applyChanges: () => undefined,
    clearForBuildChange: () => undefined,
    status: () => ({
      entries: 0,
      snapshotBytes: 0,
      generation: 1,
      buildFingerprint: "bf-1",
      hits: 0,
      misses: 0,
      invalidations: 0,
      promoted: 0,
      completeWrites: 0,
      rejectedWrites: 0
    }),
    ...overrides
  };
}

function fakeSession(overrides: {
  started?: boolean;
  semanticLocations?: JdtlsSession["semanticLocations"];
  references?: JdtlsSession["references"];
} = {}): JdtlsSession {
  const session = new JdtlsSession("/repo");
  const baseStatus = session.status();
  session.status = () => ({
    ...baseStatus,
    started: overrides.started ?? false,
    state: overrides.started ? "READY" : "NEW"
  });
  session.semanticLocations = overrides.semanticLocations ?? (async () => ({ definitions: [], implementations: [] }));
  session.references = overrides.references ?? (async () => ({ items: [], totalReferences: 0, truncated: false }));
  return session;
}

function fakeLayoutContext(): LayoutContext {
  return {
    layout: "single",
    layoutProfile: "standard",
    sourceRoots: [],
    resourceRoots: [],
    broadRoots: [],
    moduleBases: []
  };
}

function makeProviderInput(
  anchors: readonly ResolvedAnchor[],
  javaIndexOverrides: Partial<RouterIndex> = {},
  frameworkIndexOverrides: Partial<FrameworkIndexView> = {}
): ProviderInput {
  return {
    repoRoot: "/repo",
    anchors,
    options: baseImpactOptions(anchors),
    javaIndex: fakeRouterIndex(javaIndexOverrides),
    frameworkIndex: fakeFrameworkIndex(frameworkIndexOverrides),
    routingPolicy: resolveRoutingPolicy("/repo"),
    layoutContext: fakeLayoutContext(),
    generation: 1,
    budget: DeadlineBudget.fromTimeout(5_000),
    phaseMs: {},
    session: fakeSession(),
    edgeStoreV2: fakeEdgeStore(),
    buildFingerprint: "bf-1",
    concurrency: 2,
    existingCandidatePaths: anchors.map(anchor => anchor.absolutePath),
    loadRgSummary: async () => ({
      section: { id: "s1", anchorId: "A1", category: "java", pattern: "X", paths: [], globs: [] },
      files: [],
      completion: "COMPLETE",
      rawBytes: 0,
      totalMatches: 0,
      elapsedMs: 0,
      cacheHit: false
    }) as Awaited<ReturnType<ProviderInput["loadRgSummary"]>>,
    metrics: {
      typeReference: createTypeReferenceMetrics(),
      importGraph: createImportGraphMetrics(),
      persistedSemantic: createPersistedSemanticMetrics(),
      semantic: createSemanticMetrics(baseImpactOptions(anchors))
    }
  };
}

test("Requirement 2: collectImplementationDependencies batches with factsForFiles and falls back to bounded concurrent factsFor", async () => {
  const anchors = [
    makeAnchor("A1", "OrderPort", { methodName: "load", symbolName: "load" }),
    makeAnchor("A2", "PaymentPort", { methodName: "pay", symbolName: "pay" }),
    makeAnchor("A3", "订单Port", { methodName: "sync", symbolName: "sync" })
  ];
  const implsByType = new Map<string, JavaSourceFacts[]>([
    ["OrderPort", [
      makeFacts("/repo/src/main/java/demo/OrderImplA.java", {
        fieldTypes: [{ typeName: "OrderMapper", qualifiedName: "demo.OrderMapper", typeId: "type:demo.OrderMapper" }]
      }),
      makeFacts("/repo/src/main/java/demo/OrderImplB.java", {
        fieldTypes: [{ typeName: "OrderAudit", qualifiedName: "demo.OrderAudit", typeId: "type:demo.OrderAudit" }]
      })
    ]],
    ["PaymentPort", [
      makeFacts("/repo/src/main/java/demo/PaymentImpl.java", {
        fieldTypes: [{ typeName: "PaymentRepo", qualifiedName: "demo.PaymentRepo", typeId: "type:demo.PaymentRepo" }]
      })
    ]],
    ["订单Port", [
      makeFacts("/repo/src/main/java/demo/订单Impl.java", {
        fieldTypes: [{ typeName: "订单Repo", qualifiedName: "demo.订单Repo", typeId: "type:demo.订单Repo" }]
      })
    ]]
  ]);
  const allImpls = new Map([...implsByType.values()].flat().map(f => [f.absolutePath, f]));
  const batchCalls: string[][] = [];
  const implFactsForCalls: string[] = [];

  const batchedOutcome = await collectStaticStructureEvidence(makeProviderInput(anchors, {
    factsFor: async (file: string) => {
      if (allImpls.has(file)) implFactsForCalls.push(file);
      return makeFacts(file, { kind: "interface" });
    },
    factsForFiles: async (files: readonly string[]): Promise<FactsForFilesResult> => {
      batchCalls.push([...files]);
      return {
        generation: 1,
        completion: "COMPLETE",
        truncated: false,
        items: files.map(file => {
          const found = allImpls.get(file);
          return found
            ? { inputFile: file, absolutePath: file, state: "FOUND", facts: found }
            : { inputFile: file, state: "MISSING", reason: "FILE_NOT_FOUND" };
        })
      };
    },
    findImplementers: async (typeName: string) => implsByType.get(typeName) ?? [],
    findTypeDefinitions: async (names: readonly string[]) =>
      names.map(name => makeFacts(`/repo/src/main/java/demo/${name.split(".").at(-1)}.java`, { qualifiedName: name })),
    findImporters: async () => []
  }));

  assert.equal(batchCalls.length, 1, "all implementation paths are fetched in one factsForFiles batch");
  assert.equal(batchCalls[0].length, 4);
  assert.deepEqual(implFactsForCalls, [], "factsFor must not be called for implementations when factsForFiles is available");
  assert.equal(batchedOutcome.completion, "COMPLETE");
  assert.ok(batchedOutcome.evidence.some(s => s.anchorId === "A3" && s.candidateFile.endsWith("订单Repo.java")));

  // Fallback path when factsForFiles is unavailable: must run factsFor concurrently with cap MAX_QUERY_WORKERS.
  const gate = createConcurrencyGate(MAX_QUERY_WORKERS);
  const fallbackOutcome = await collectStaticStructureEvidence(makeProviderInput(anchors, {
    factsFor: async (file: string) => {
      const impl = allImpls.get(file);
      if (impl) {
        await gate.enter();
        return impl;
      }
      return makeFacts(file, { kind: "interface" });
    },
    findImplementers: async (typeName: string) => implsByType.get(typeName) ?? [],
    findTypeDefinitions: async (names: readonly string[]) =>
      names.map(name => makeFacts(`/repo/src/main/java/demo/${name.split(".").at(-1)}.java`, { qualifiedName: name })),
    findImporters: async () => []
  }));
  assert.equal(gate.maxInFlight(), MAX_QUERY_WORKERS, "fallback factsFor must overlap up to MAX_QUERY_WORKERS");
  assert.equal(fallbackOutcome.completion, "COMPLETE");

  // Terminal DEGRADED reason from factsForFiles must rethrow JavaIntelligenceError.
  for (const reason of ["DEADLINE_EXCEEDED", "CANCELLED"] as const) {
    await assert.rejects(
      () => collectStaticStructureEvidence(makeProviderInput([anchors[0]], {
        factsFor: async (file: string) => makeFacts(file, { kind: "interface" }),
        factsForFiles: async (files: readonly string[]): Promise<FactsForFilesResult> => ({
          generation: 1,
          completion: "PARTIAL",
          truncated: false,
          items: files.map(file => ({ inputFile: file, state: "DEGRADED", reason }))
        }),
        findImplementers: async (typeName: string) => implsByType.get(typeName) ?? [],
        findTypeDefinitions: async () => [],
        findImporters: async () => []
      })),
      (err: unknown) => err instanceof JavaIntelligenceError && err.code === reason
    );
  }
});

test("Requirement 3: static-provider overlaps importGraph with typeGraph, overlaps findTypeDefinitions/findImporters, and bounds multi-anchor fan-out to MAX_QUERY_WORKERS", async () => {
  // 1) Overlap between typeGraph (findImplementers) and importGraph (findImporters)
  const stageGate = createConcurrencyGate(2);
  const singleAnchor = [makeAnchor("A1", "OrderPort")];
  await collectStaticStructureEvidence(makeProviderInput(singleAnchor, {
    factsFor: async (file: string) => makeFacts(file, { kind: "interface", imports: ["demo.OrderDto"] }),
    findImplementers: async () => {
      await stageGate.enter();
      return [];
    },
    findTypeDefinitions: async () => [],
    findImporters: async () => {
      await stageGate.enter();
      return [];
    }
  }));
  assert.equal(stageGate.maxInFlight(), 2, "importGraph and typeGraph must run concurrently");

  // 2) Overlap between findTypeDefinitions and findImporters within a single anchor
  const importPairGate = createConcurrencyGate(2);
  await collectImportGraphCandidates({
    candidates: new Map(),
    anchors: singleAnchor,
    options: baseImpactOptions(singleAnchor),
    javaIndex: fakeRouterIndex({
      factsFor: async (file: string) => makeFacts(file, { imports: ["demo.OrderDto"] }),
      findTypeDefinitions: async () => {
        await importPairGate.enter();
        return [makeFacts("/repo/src/main/java/demo/OrderDto.java")];
      },
      findImporters: async () => {
        await importPairGate.enter();
        return [makeFacts("/repo/src/main/java/demo/OrderCaller.java")];
      }
    }),
    routingPolicy: resolveRoutingPolicy("/repo"),
    metrics: createImportGraphMetrics(),
    generation: 1
  });
  assert.equal(importPairGate.maxInFlight(), 2, "findTypeDefinitions and findImporters must run concurrently per anchor");

  // 3) Bounded multi-anchor concurrency == MAX_QUERY_WORKERS for typeGraph and persistedSemantic
  const fourAnchors = [
    makeAnchor("A1", "FirstPort"),
    makeAnchor("A2", "SecondPort"),
    makeAnchor("A3", "ThirdPort"),
    makeAnchor("A4", "FourthPort")
  ];
  const typeGraphGate = createConcurrencyGate(MAX_QUERY_WORKERS);
  await collectTypeGraphCandidates({
    candidates: new Map(),
    anchors: fourAnchors,
    options: baseImpactOptions(fourAnchors),
    javaIndex: fakeRouterIndex({
      factsFor: async (file: string) => makeFacts(file, { kind: "interface" }),
      findImplementers: async () => {
        await typeGraphGate.enter();
        return [];
      }
    }),
    routingPolicy: resolveRoutingPolicy("/repo"),
    generation: 1
  });
  assert.equal(typeGraphGate.maxInFlight(), MAX_QUERY_WORKERS, "typeGraph anchor fan-out must be bounded to MAX_QUERY_WORKERS");

  const persistedGate = createConcurrencyGate(MAX_QUERY_WORKERS);
  await collectPersistedSemanticCandidates({
    candidates: new Map(),
    anchors: fourAnchors,
    options: baseImpactOptions(fourAnchors),
    repoRoot: "/repo",
    routingPolicy: resolveRoutingPolicy("/repo"),
    javaIndex: fakeRouterIndex({
      queryAnchor: async (file: string) => {
        await persistedGate.enter();
        return {
          symbolId: `sym:${file}`,
          file: { relativePath: file },
          type: undefined,
          method: undefined
        } as Awaited<ReturnType<RouterIndex["queryAnchor"]>>;
      }
    }),
    edgeStoreV2: fakeEdgeStore(),
    generation: 1,
    metrics: createPersistedSemanticMetrics()
  });
  assert.equal(persistedGate.maxInFlight(), MAX_QUERY_WORKERS, "persistedSemantic anchor fan-out must be bounded to MAX_QUERY_WORKERS");
});

test("Requirement 4: relationship-provider runs 4 query chains concurrently per anchor, bounds anchor fan-out, and is deterministic regardless of completion order", async () => {
  const anchorMethod = fakeFrameworkFacts({
    relativePath: "src/main/java/demo/OrderPort.java",
    types: [{ typeId: "t:OrderPort", fqn: "demo.OrderPort", simpleName: "OrderPort", kind: "interface", relativePath: "src/main/java/demo/OrderPort.java", methodIds: ["m:OrderPort#place", "m:OrderPort#helper"], fieldIds: [], annotations: [], implements: [], extends: [] }],
    methods: [
      {
        methodId: "m:OrderPort#place",
        ownerTypeId: "t:OrderPort",
        relativePath: "src/main/java/demo/OrderPort.java",
        name: "place",
        constructor: false,
        annotations: [],
        parameters: [{ name: "req", type: { text: "OrderReq", resolvedFqn: "demo.OrderReq", strategy: "EXPLICIT_IMPORT", typeArguments: [], arrayDepth: 0 }, varargs: false, annotations: [] }],
        returnType: { text: "void", typeArguments: [], arrayDepth: 0 },
        range: { start: { line: 8, column: 1 }, end: { line: 15, column: 1 } },
        callSites: [
          {
            kind: "METHOD_INVOCATION",
            name: "save",
            arity: 1,
            receiverText: "repo",
            receiverDeclaredType: { text: "OrderRepo", resolvedFqn: "demo.OrderRepo", strategy: "EXPLICIT_IMPORT", typeArguments: [], arrayDepth: 0 },
            argumentTypeHints: [],
            range: { start: { line: 10, column: 5 }, end: { line: 10, column: 20 } }
          },
          {
            kind: "METHOD_INVOCATION",
            name: "helper",
            arity: 0,
            receiverText: "this",
            argumentTypeHints: [],
            range: { start: { line: 11, column: 5 }, end: { line: 11, column: 18 } }
          }
        ]
      },
      {
        methodId: "m:OrderPort#helper",
        ownerTypeId: "t:OrderPort",
        relativePath: "src/main/java/demo/OrderPort.java",
        name: "helper",
        constructor: false,
        annotations: [],
        parameters: [],
        returnType: { text: "void", typeArguments: [], arrayDepth: 0 },
        range: { start: { line: 16, column: 1 }, end: { line: 20, column: 1 } },
        callSites: [
          {
            kind: "METHOD_INVOCATION",
            name: "audit",
            arity: 0,
            receiverText: "auditor",
            receiverDeclaredType: { text: "AuditClient", resolvedFqn: "demo.AuditClient", strategy: "EXPLICIT_IMPORT", typeArguments: [], arrayDepth: 0 },
            argumentTypeHints: [],
            range: { start: { line: 17, column: 5 }, end: { line: 17, column: 20 } }
          }
        ]
      }
    ]
  });

  const anchor1 = makeAnchor("A1", "OrderPort", { kind: "method", methodName: "place", symbolName: "place", line: 10 });
  const implCandidate: CandidateFile = {
    absolutePath: "/repo/src/main/java/demo/OrderPortImpl.java",
    path: "src/main/java/demo/OrderPortImpl.java",
    module: "root",
    layer: "service",
    sourceSet: "main",
    score: 100,
    matchCount: 1,
    positions: [{ line: 1, column: 1 }],
    categories: ["semantic"],
    reasons: ["typeGraph:implementation-lookup"],
    confidence: "high",
    verifiedBy: ["typeGraph"]
  };

  // Verify the 4 chains overlap concurrently inside a single anchor.
  const chainGate = createConcurrencyGate(4);
  const relInput: RelationshipProviderInput = {
    ...makeProviderInput([anchor1], {
      factsFor: async (file: string) => makeFacts(file),
      findTypeDefinitions: async (names: readonly string[]) => {
        await chainGate.enter();
        return names.map(name => makeFacts(`/repo/src/main/java/demo/${name.split(".").at(-1)}.java`, { qualifiedName: name }));
      }
    }, {
      frameworkFactsFor: async () => anchorMethod,
      frameworkFactsForFiles: async (files: readonly string[]) => {
        if (files.includes(implCandidate.absolutePath)) {
          await chainGate.enter();
        }
        return [];
      }
    }),
    allCandidates: [implCandidate],
    staticVerifiedCandidates: []
  };
  await collectRelationshipEvidence(relInput);
  assert.equal(chainGate.maxInFlight(), 4, "directCall, implementationCall, helperCall, and signature chains must run concurrently");

  // Verify bounded multi-anchor concurrency == MAX_QUERY_WORKERS and deterministic order regardless of completion order.
  const fourAnchors = [
    makeAnchor("A1", "Svc1", { kind: "method", methodName: "run", symbolName: "run", line: 10 }),
    makeAnchor("A2", "Svc2", { kind: "method", methodName: "run", symbolName: "run", line: 10 }),
    makeAnchor("A3", "Svc3", { kind: "method", methodName: "run", symbolName: "run", line: 10 }),
    makeAnchor("A4", "Svc4", { kind: "method", methodName: "run", symbolName: "run", line: 10 })
  ];
  const runMultiAnchor = async (reverseCompletion: boolean) => {
    const anchorGate = createConcurrencyGate(MAX_QUERY_WORKERS);
    const out = await collectRelationshipEvidence({
      ...makeProviderInput(fourAnchors, {
        factsFor: async (file: string) => makeFacts(file),
        findTypeDefinitions: async (names: readonly string[]) => {
          const name = names[0] ?? "";
          if (reverseCompletion && name.endsWith("Target1")) await flushMicrotasks(4);
          return names.map(n => makeFacts(`/repo/src/main/java/demo/${n.split(".").at(-1)}.java`, { qualifiedName: n }));
        }
      }, {
        frameworkFactsFor: async (file: string) => {
          await anchorGate.enter();
          const idx = file.match(/Svc(\d)/)?.[1] ?? "1";
          return fakeFrameworkFacts({
            relativePath: `src/main/java/demo/Svc${idx}.java`,
            types: [{ typeId: `t:Svc${idx}`, fqn: `demo.Svc${idx}`, simpleName: `Svc${idx}`, kind: "class", relativePath: `src/main/java/demo/Svc${idx}.java`, methodIds: [`m:Svc${idx}#run`], fieldIds: [], annotations: [], implements: [], extends: [] }],
            methods: [{
              methodId: `m:Svc${idx}#run`,
              ownerTypeId: `t:Svc${idx}`,
              relativePath: `src/main/java/demo/Svc${idx}.java`,
              name: "run",
              constructor: false,
              annotations: [],
              parameters: [{ name: "p", type: { text: `Target${idx}`, resolvedFqn: `demo.Target${idx}`, strategy: "EXPLICIT_IMPORT", typeArguments: [], arrayDepth: 0 }, varargs: false, annotations: [] }],
              returnType: { text: "void", typeArguments: [], arrayDepth: 0 },
              range: { start: { line: 8, column: 1 }, end: { line: 12, column: 1 } },
              callSites: []
            }]
          });
        },
        frameworkFactsForFiles: async () => []
      }),
      allCandidates: [],
      staticVerifiedCandidates: []
    });
    return { out, maxInFlight: anchorGate.maxInFlight() };
  };

  const forward = await runMultiAnchor(false);
  const reversed = await runMultiAnchor(true);
  assert.equal(forward.maxInFlight, MAX_QUERY_WORKERS);
  assert.deepEqual(
    forward.out.evidence.map(s => [s.anchorId, s.candidateFile, s.kind]),
    reversed.out.evidence.map(s => [s.anchorId, s.candidateFile, s.kind])
  );
  assert.deepEqual(
    forward.out.evidence.map(s => s.anchorId),
    ["A1", "A2", "A3", "A4"]
  );
});

test("Requirement 5: runFrameworkAdapters executes adapters concurrently and folds output in registration order", async () => {
  const gate = createConcurrencyGate(3);
  const makeAdapter = (id: string, extraTicks: number): FrameworkAdapter => ({
    id,
    version: "1",
    isActive: async () => {
      await gate.enter();
      return true;
    },
    collect: async (): Promise<FrameworkCollectResult> => {
      await flushMicrotasks(extraTicks);
      return {
        outcome: {
          providerId: id,
          providerVersion: "1",
          evidence: [{
            signalId: `sig:${id}`,
            candidateFile: `/repo/src/main/java/demo/${id}Target.java`,
            anchorId: "A1",
            kind: `${id.toUpperCase()}_LINK`,
            family: "FRAMEWORK",
            provenance: "FRAMEWORK_INFERRED",
            confidence: 0.9,
            completeness: "COMPLETE",
            weight: 70,
            sourceFile: `/repo/src/main/java/demo/${id}Target.java`,
            positions: [{ line: 1, column: 1 }],
            providerId: id,
            providerVersion: "1",
            generation: 1
          }],
          completion: id === "mybatis" ? "PARTIAL_LIMIT" : "COMPLETE",
          elapsedMs: 1
        },
        metadata: { adapter: id },
        diagnostics: [`diag:${id}`]
      };
    }
  });

  const ctx: FrameworkAdapterContext = {
    repoRoot: "/repo",
    anchors: [makeAnchor("A1", "OrderService", { kind: "class", profile: "service" })],
    candidateFiles: ["/repo/src/main/java/demo/OrderService.java"],
    staticEvidence: [],
    frameworkIndex: fakeFrameworkIndex(),
    generation: 1,
    budget: DeadlineBudget.fromTimeout(5_000)
  };

  // First adapter finishes slowest, last adapter finishes fastest.
  const result = await runFrameworkAdapters([
    makeAdapter("spring", 6),
    makeAdapter("mybatis", 3),
    makeAdapter("mapstruct", 0)
  ], ctx);

  assert.equal(gate.maxInFlight(), 3, "all 3 framework adapters must run concurrently");
  assert.deepEqual(result.outcome.evidence.map(e => e.providerId), ["spring", "mybatis", "mapstruct"]);
  assert.deepEqual(Object.keys(result.metadata), ["spring", "mybatis", "mapstruct"]);
  assert.deepEqual(result.diagnostics, ["diag:spring", "diag:mybatis", "diag:mapstruct"]);
  assert.equal(result.outcome.completion, "PARTIAL_LIMIT");
});

test("Requirement 6: collectSemanticSeed and semanticVerify cap anchor concurrency at 2 and aggregate deterministically", async () => {
  const anchors = [
    makeAnchor("A1", "Svc1", { kind: "class", profile: "service" }),
    makeAnchor("A2", "Svc2", { kind: "class", profile: "service" }),
    makeAnchor("A3", "Svc3", { kind: "class", profile: "service" }),
    makeAnchor("A4", "Svc4", { kind: "class", profile: "service" })
  ];

  const runSemantic = async (reverseCompletion: boolean) => {
    const seedGate = createConcurrencyGate(2);
    const verifyGate = createConcurrencyGate(2);
    const persistedBatches: string[][] = [];
    const semantic = createSemanticMetrics(baseImpactOptions(anchors));
    const seedCandidates = new Map<string, CandidateFile>();
    const verifyCandidates = new Map<string, CandidateFile>();
    const session = fakeSession({
      started: true,
      semanticLocations: async (file: string) => {
        await seedGate.enter();
        const idx = file.match(/Svc(\d)/)?.[1] ?? "1";
        if (reverseCompletion && idx === "1") await flushMicrotasks(5);
        return {
          definitions: [{
            uri: toFileUri(`/repo/src/main/java/demo/Def${idx}.java`),
            range: { start: { line: 3, character: 2 }, end: { line: 3, character: 8 } }
          }],
          implementations: []
        };
      },
      references: async (file: string) => {
        await verifyGate.enter();
        const idx = file.match(/Svc(\d)/)?.[1] ?? "1";
        if (reverseCompletion && idx === "1") await flushMicrotasks(5);
        return {
          items: [{
            uri: toFileUri(`/repo/src/main/java/demo/Ref${idx}.java`),
            range: { start: { line: 5, character: 4 }, end: { line: 5, character: 10 } }
          }],
          totalReferences: 1,
          truncated: false
        };
      }
    });

    const seedRes = await collectSemanticSeed({
      candidates: seedCandidates,
      anchors,
      options: baseImpactOptions(anchors),
      phaseMs: {},
      repoRoot: "/repo",
      session,
      routingPolicy: resolveRoutingPolicy("/repo"),
      budget: DeadlineBudget.fromTimeout(5_000),
      semantic
    });
    const verifyRes = await semanticVerify({
      candidates: verifyCandidates,
      anchors,
      options: baseImpactOptions(anchors),
      phaseMs: {},
      repoRoot: "/repo",
      session,
      routingPolicy: resolveRoutingPolicy("/repo"),
      budget: DeadlineBudget.fromTimeout(5_000),
      semantic,
      javaIndex: fakeRouterIndex({
        queryAnchor: async (file: string) => ({
          symbolId: `sym:${path.basename(file)}`,
          file: { relativePath: file }
        }) as Awaited<ReturnType<RouterIndex["queryAnchor"]>>
      }),
      edgeStoreV2: fakeEdgeStore({
        putComplete: async (edges: readonly PersistedSemanticEdge[]) => {
          persistedBatches.push(edges.map(e => `${e.sourceSymbolId}->${path.basename(e.targetFile)}`));
        }
      }),
      buildFingerprint: "bf-1",
      generation: 1
    });

    return {
      seedMax: seedGate.maxInFlight(),
      verifyMax: verifyGate.maxInFlight(),
      seedPaths: [...seedCandidates.keys()],
      verifyPaths: [...verifyCandidates.keys()],
      persistedBatches,
      seedRes,
      verifyRes
    };
  };

  const forward = await runSemantic(false);
  const reversed = await runSemantic(true);
  assert.equal(forward.seedMax, 2, "collectSemanticSeed must cap concurrency at 2");
  assert.equal(forward.verifyMax, 2, "semanticVerify must cap concurrency at 2");
  assert.deepEqual(forward.seedPaths, reversed.seedPaths);
  assert.deepEqual(forward.verifyPaths, reversed.verifyPaths);
  assert.deepEqual(forward.persistedBatches, reversed.persistedBatches);
  assert.deepEqual(forward.persistedBatches, [
    ["sym:Svc1.java->Ref1.java"],
    ["sym:Svc2.java->Ref2.java"],
    ["sym:Svc3.java->Ref3.java"],
    ["sym:Svc4.java->Ref4.java"]
  ]);
});

test("Requirement 1 & Determinism: AgentRouter.impact overlaps initial providers and produces identical read plan regardless of completion order", async () => {
  const repoRoot = mkdtempSync(path.join(os.tmpdir(), "router-parallel-"));
  try {
    const srcDir = path.join(repoRoot, "src/main/java/demo");
    mkdirSync(srcDir, { recursive: true });
    const files = ["PortA.java", "PortB.java", "ImplA.java", "ImplB.java", "LexicalHit.java", "PersistedHit.java"];
    for (const file of files) {
      writeFileSync(
        path.join(srcDir, file),
        `package demo;\npublic class ${file.replace(".java", "")} {\n  public void run() {}\n}\n`,
        "utf8"
      );
    }
    const anchorFiles = [path.join(srcDir, "PortA.java"), path.join(srcDir, "PortB.java")];

    const runImpact = async (reverseCompletion: boolean) => {
      const initialProviderGate = createConcurrencyGate(3);
      let queryAnchorCalls = 0;
      let persistedEntered = false;
      let staticEntered = false;
      let lexicalEntered = false;

      const javaIndex: RouterIndex & FrameworkIndexView = {
        ...fakeRouterIndex({
          queryAnchor: async (file: string) => {
            queryAnchorCalls += 1;
            if (queryAnchorCalls > anchorFiles.length && !persistedEntered) {
              persistedEntered = true;
              await initialProviderGate.enter();
            }
            if (reverseCompletion && file === anchorFiles[0]) await flushMicrotasks(5);
            return {
              symbolId: `sym:${path.basename(file)}`,
              file: { relativePath: path.relative(repoRoot, file) }
            } as Awaited<ReturnType<RouterIndex["queryAnchor"]>>;
          },
          factsFor: async (file: string) => makeFacts(file, {
            path: path.relative(repoRoot, file),
            kind: file.includes("Port") ? "interface" : "class"
          }),
          factsForFiles: async (requested: readonly string[]): Promise<FactsForFilesResult> => ({
            generation: 1,
            completion: "COMPLETE",
            truncated: false,
            items: requested.map(file => ({
              inputFile: file,
              absolutePath: file,
              state: "FOUND",
              facts: makeFacts(file, { path: path.relative(repoRoot, file) })
            }))
          }),
          findImplementers: async (typeName: string) => {
            if (!staticEntered) {
              staticEntered = true;
              await initialProviderGate.enter();
            }
            if (reverseCompletion && typeName === "PortA") await flushMicrotasks(5);
            const implName = typeName === "PortA" ? "ImplA.java" : "ImplB.java";
            const implPath = path.join(srcDir, implName);
            return [makeFacts(implPath, { path: path.relative(repoRoot, implPath) })];
          }
        }),
        ...fakeFrameworkIndex()
      };

      const rgRunner = new RgRunner();
      rgRunner.run = async (): Promise<SearchResult> => {
        if (!lexicalEntered) {
          lexicalEntered = true;
          await initialProviderGate.enter();
        }
        return {
          files: [{
            absolutePath: path.join(srcDir, "LexicalHit.java"),
            matchCount: 1,
            positions: [{ line: 2, column: 1 }]
          }],
          completion: "COMPLETE",
          rawBytes: 32,
          totalMatches: 1,
          elapsedMs: 1
        };
      };

      const edgeStoreV2 = fakeEdgeStore({
        findFrom: (symbolId: string) => symbolId === "sym:PortA.java"
          ? [{
            edgeId: "edge:PortA->PersistedHit",
            sourceSymbolId: symbolId,
            targetSymbolId: "sym:PersistedHit.java",
            sourceFile: anchorFiles[0],
            targetFile: path.join(srcDir, "PersistedHit.java"),
            targetRanges: [{ start: { line: 2, column: 1 }, end: { line: 2, column: 10 } }],
            relation: "JDT_REFERENCE" as const,
            provenance: "PERSISTED_JDT" as const,
            confidence: 1 as const,
            completion: "COMPLETE" as const,
            dependencies: [],
            buildFingerprint: "bf",
            validatedGeneration: 1,
            createdAt: "2026-01-01T00:00:00.000Z"
          }]
          : []
      });

      const router = new AgentRouter(
        repoRoot,
        fakeSession(),
        javaIndex,
        undefined,
        resolveRoutingPolicy(repoRoot),
        rgRunner,
        edgeStoreV2,
        []
      );

      const impact = await router.impact({
        anchors: anchorFiles.map(file => ({ file, line: 2, column: 1 })),
        mode: "balanced",
        profile: "auto",
        semanticPolicy: "fast",
        semanticTimeoutMs: 1_500,
        readPlanMaxItems: 10,
        readPlanMaxBytes: 32_768,
        testReadMode: "defer",
        focusModules: [],
        excludeModules: [],
        taskKeywords: [],
        crossModulePolicy: "auto",
        verbosity: "diagnostic"
      });
      assert.equal(persistedEntered, true, "persisted semantic provider must run");
      assert.equal(staticEntered, true, "static structure provider must run");
      assert.equal(lexicalEntered, true, "lexical rg provider must run");
      return { impact, maxInitialOverlap: initialProviderGate.maxInFlight() };
    };

    const forward = await runImpact(false);
    const reversed = await runImpact(true);

    assert.equal(forward.maxInitialOverlap, 3, "persisted semantic, static structure, and lexical rg must overlap concurrently");
    assert.deepEqual(
      forward.impact.readPlan.map(item => item.fileId),
      reversed.impact.readPlan.map(item => item.fileId)
    );
    assert.deepEqual(
      forward.impact.files.map(file => [file.id, file.path]),
      reversed.impact.files.map(file => [file.id, file.path])
    );
    assert.equal(forward.impact.readPlan.length > 0, true);
  } finally {
    rmSync(repoRoot, { recursive: true, force: true });
  }
});
