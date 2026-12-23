import assert from "node:assert/strict";
import test from "node:test";
import type { CandidateFile, ResolvedAnchor } from "../agent-types.js";
import type { JavaMethodFact, JavaSourceFacts } from "../java-index/router-facts.js";
import type { RouterIndex, RouterIndexStatus } from "../java-index/router-java-index.js";
import { JavaIntelligenceError } from "../runtime/intelligence-error.js";
import { methodRelationDelta, structuralDeltas } from "./relationship-deltas.js";

function makeAnchor(overrides: Partial<ResolvedAnchor> = {}): ResolvedAnchor {
  return {
    id: "A1",
    absolutePath: "/repo/src/main/java/demo/OrderService.java",
    path: "src/main/java/demo/OrderService.java",
    sourceSet: "main",
    line: 12,
    column: 1,
    profile: "service",
    symbolName: "placeOrder",
    className: "OrderService",
    methodName: "placeOrder",
    kind: "interface",
    ...overrides
  };
}

function makeCandidate(overrides: Partial<CandidateFile> = {}): CandidateFile {
  return {
    absolutePath: "/repo/src/main/java/demo/OrderServiceImpl.java",
    path: "src/main/java/demo/OrderServiceImpl.java",
    sourceSet: "main",
    score: 0,
    matchCount: 1,
    positions: [],
    reasons: [],
    categories: [],
    verifiedBy: ["typeGraph", "typeReference"],
    ...overrides
  };
}

function makeFacts(absolutePath: string, overrides: Partial<JavaSourceFacts> = {}): JavaSourceFacts {
  const fileName = absolutePath.split("/").at(-1) ?? "Type.java";
  const typeName = fileName.replace(/\.java$/, "");
  return {
    absolutePath,
    path: absolutePath.slice("/repo/".length),
    sourceSet: "main",
    packageName: "demo",
    typeName,
    typeId: `type:demo.${typeName}`,
    qualifiedName: `demo.${typeName}`,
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

function stubRouterIndex(overrides: Partial<RouterIndex>): RouterIndex {
  const emptyStatus: RouterIndexStatus = {
    entries: 0,
    hits: 0,
    misses: 0,
    typeLookupIndexHits: 0,
    typeLookupIndexMisses: 0,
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
    },
    openSource: "cold",
    coverage: "complete"
  };
  return {
    ensureFresh: async () => undefined,
    queryAnchor: async () => undefined,
    queryReadRanges: async () => [],
    factsFor: async file => makeFacts(file),
    methodAt: async () => undefined,
    findImplementers: async () => [],
    findTypeReferences: async () => [],
    findImporters: async () => [],
    findTypeDefinitions: async () => [],
    routerStatus: async () => emptyStatus,
    ...overrides
  };
}

test("structuralDeltas rethrows terminal errors without poisoning factsCache", async () => {
  const anchor = makeAnchor();
  const candidate = makeCandidate();
  const anchorFacts = makeFacts(anchor.absolutePath, { kind: "interface" });

  for (const code of ["DEADLINE_EXCEEDED", "CANCELLED"] as const) {
    const terminalError = new JavaIntelligenceError(code, `synthetic ${code}`);
    const factsCache = new Map<string, JavaSourceFacts | undefined>();
    const javaIndex = stubRouterIndex({
      factsFor: async () => {
        throw terminalError;
      }
    });

    await assert.rejects(
      () => structuralDeltas(javaIndex, candidate, anchor, anchorFacts, 1, factsCache),
      (caught: unknown) => caught === terminalError
    );
    assert.equal(factsCache.has(candidate.absolutePath), false, `${code} must not cache undefined in factsCache`);
  }
});

test("structuralDeltas degrades to zero deltas and caches undefined on non-terminal factsFor error", async () => {
  const anchor = makeAnchor();
  const candidate = makeCandidate();
  const anchorFacts = makeFacts(anchor.absolutePath, { kind: "interface" });
  const factsCache = new Map<string, JavaSourceFacts | undefined>();
  const javaIndex = stubRouterIndex({
    factsFor: async () => {
      throw new Error("non-terminal facts failure");
    }
  });

  const deltas = await structuralDeltas(javaIndex, candidate, anchor, anchorFacts, 1, factsCache);
  assert.deepEqual(deltas, {
    annotation: 0,
    packageProximity: 0,
    typeRelation: 0,
    typeSymmetric: 0,
    kind: 0
  });
  assert.equal(factsCache.has(candidate.absolutePath), true);
  assert.equal(factsCache.get(candidate.absolutePath), undefined);
});

test("methodRelationDelta rethrows terminal errors from methodAt without touching factsFor or factsCache", async () => {
  const anchor = makeAnchor();
  const candidate = makeCandidate({ verifiedBy: ["typeReference"] });

  for (const code of ["DEADLINE_EXCEEDED", "CANCELLED"] as const) {
    const terminalError = new JavaIntelligenceError(code, `synthetic ${code}`);
    const methodCache = new Map<string, JavaMethodFact | undefined>();
    const factsCache = new Map<string, JavaSourceFacts | undefined>();
    let factsForCalls = 0;
    const javaIndex = stubRouterIndex({
      methodAt: async () => {
        throw terminalError;
      },
      factsFor: async file => {
        factsForCalls += 1;
        return makeFacts(file);
      }
    });

    await assert.rejects(
      () => methodRelationDelta(candidate, anchor, javaIndex, 1, methodCache, factsCache),
      (caught: unknown) => caught === terminalError
    );
    assert.equal(factsForCalls, 0, `${code} from methodAt must not call factsFor`);
    assert.equal(factsCache.size, 0, `${code} from methodAt must not populate factsCache`);
  }
});

test("methodRelationDelta rethrows terminal errors from factsFor without poisoning factsCache", async () => {
  const anchor = makeAnchor();
  const candidate = makeCandidate({ verifiedBy: ["typeReference"] });
  const method: JavaMethodFact = {
    name: "placeOrder",
    line: 10,
    endLine: 20,
    referencedTypes: ["OrderServiceImpl"],
    relations: [{
      typeId: "type:demo.OrderServiceImpl",
      typeName: "OrderServiceImpl",
      kind: "parameter",
      line: 10,
      confidence: "high",
      source: "ast"
    }],
    methodId: "method:demo.OrderService.placeOrder"
  };

  for (const code of ["DEADLINE_EXCEEDED", "CANCELLED"] as const) {
    const terminalError = new JavaIntelligenceError(code, `synthetic ${code}`);
    const methodCache = new Map<string, JavaMethodFact | undefined>();
    const factsCache = new Map<string, JavaSourceFacts | undefined>();
    const javaIndex = stubRouterIndex({
      methodAt: async () => method,
      factsFor: async () => {
        throw terminalError;
      }
    });

    await assert.rejects(
      () => methodRelationDelta(candidate, anchor, javaIndex, 1, methodCache, factsCache),
      (caught: unknown) => caught === terminalError
    );
    assert.equal(factsCache.has(candidate.absolutePath), false, `${code} must not cache undefined in factsCache`);
  }
});

test("methodRelationDelta degrades to 0 on non-terminal errors and returns 160 for signature parameter relations", async () => {
  const anchor = makeAnchor();
  const candidate = makeCandidate({ verifiedBy: ["typeReference"] });
  const method: JavaMethodFact = {
    name: "placeOrder",
    line: 10,
    endLine: 20,
    referencedTypes: ["OrderServiceImpl"],
    relations: [{
      typeId: "type:demo.OrderServiceImpl",
      typeName: "OrderServiceImpl",
      kind: "parameter",
      line: 10,
      confidence: "high",
      source: "ast"
    }],
    methodId: "method:demo.OrderService.placeOrder"
  };

  const methodFailureIndex = stubRouterIndex({
    methodAt: async () => {
      throw new Error("non-terminal methodAt error");
    }
  });
  assert.equal(await methodRelationDelta(candidate, anchor, methodFailureIndex, 1, new Map(), new Map()), 0);

  const factsCache = new Map<string, JavaSourceFacts | undefined>();
  const factsFailureIndex = stubRouterIndex({
    methodAt: async () => method,
    factsFor: async () => {
      throw new Error("non-terminal factsFor error");
    }
  });
  assert.equal(await methodRelationDelta(candidate, anchor, factsFailureIndex, 1, new Map(), factsCache), 0);
  assert.equal(factsCache.has(candidate.absolutePath), true);
  assert.equal(factsCache.get(candidate.absolutePath), undefined);

  const healthyIndex = stubRouterIndex({
    methodAt: async () => method,
    factsFor: async file => makeFacts(file, { typeId: "type:demo.OrderServiceImpl" })
  });
  assert.equal(await methodRelationDelta(candidate, anchor, healthyIndex, 1, new Map(), new Map()), 160);
});
