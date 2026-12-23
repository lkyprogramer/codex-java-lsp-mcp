import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import type { JavaIndexClientApi, JavaIndexRequestOptions } from "../java-index/java-index-client-api.js";
import type { JavaIndexStatus, JavaTypeFacts, JavaTypeLookupResult } from "../java-index/index-types.js";
import { DeadlineBudget } from "../runtime/deadline-budget.js";
import { JavaIntelligenceError } from "../runtime/intelligence-error.js";
import { RouterJavaIndex } from "./java-index-router.js";

function writeJava(root: string, relativePath: string, content: string): void {
  const absolutePath = path.join(root, relativePath);
  mkdirSync(path.dirname(absolutePath), { recursive: true });
  writeFileSync(absolutePath, content);
}

function partialStatus(generation = 1): JavaIndexStatus {
  return {
    state: "READY",
    indexedGeneration: generation,
    files: 1,
    types: 1,
    methods: 0,
    edges: 0,
    snapshotBytes: 0,
    pendingForeground: 0,
    pendingBackground: 1,
    coverage: [],
    resourceCoverage: []
  };
}

function makeTypeFacts(name: string, relativePath: string): JavaTypeFacts {
  return {
    typeId: `type:demo.${name}`,
    fqn: `demo.${name}`,
    simpleName: name,
    kind: "interface",
    fileId: `file:${relativePath}`,
    range: { start: { line: 1, column: 1 }, end: { line: 1, column: 20 } },
    modifiers: ["public"],
    annotations: [],
    typeParameters: [],
    extends: [],
    implements: [],
    permits: [],
    fieldIds: [],
    methodIds: [],
    confidence: 1
  };
}

function createColdClient(overrides: Partial<JavaIndexClientApi>): JavaIndexClientApi {
  const unsupported = async (): Promise<never> => {
    throw new Error("unexpected client call");
  };
  return {
    open: async () => partialStatus(),
    status: async () => partialStatus(),
    refresh: async () => partialStatus(),
    refreshResources: async () => partialStatus(),
    ensureFresh: async () => undefined,
    reconcile: async () => partialStatus(),
    awaitPrewarmReady: async () => partialStatus(),
    flush: async () => partialStatus(),
    queryEvidenceSources: unsupported,
    queryAnchor: async () => undefined,
    queryType: async () => ({ state: "UNRESOLVED", coverage: "PARTIAL" }),
    queryTypes: async queries => queries.map(() => ({ state: "UNRESOLVED", coverage: "PARTIAL" })),
    queryImplementers: async () => [],
    queryTypeReferencers: async () => [],
    queryCallers: async () => [],
    queryCallees: async () => [],
    queryCalleesBatch: async () => [],
    queryMethodsWithParameterTypes: async () => [],
    queryFiles: async () => [],
    queryReadRanges: async () => [],
    queryMyBatisResource: async () => undefined,
    queryMyBatisResourcesByNamespace: async () => [],
    queryGraphDigest: unsupported,
    querySearch: unsupported,
    queryGraphReachable: unsupported,
    queryContextGraph: unsupported,
    queryEntitySearch: async () => [],
    queryRepositoryFactMarkers: async () => ({ importPrefixFound: false, annotationPrefixFound: false }),
    close: async () => undefined,
    localStatus: () => partialStatus(),
    ...overrides
  };
}

test("retryColdExactTypeLookups rethrows DEADLINE_EXCEEDED from an expired request budget", async () => {
  const repoRoot = mkdtempSync(path.join(tmpdir(), "router-cold-type-budget-"));
  try {
    writeJava(repoRoot, "src/main/java/demo/ColdTarget.java", "package demo;\npublic class ColdTarget {}\n");
    let refreshCalls = 0;
    let queryTypesCalls = 0;
    const client = createColdClient({
      queryTypes: async queries => {
        queryTypesCalls += 1;
        return queries.map(() => ({ state: "UNRESOLVED", coverage: "PARTIAL" }));
      },
      refresh: async () => {
        refreshCalls += 1;
        return partialStatus();
      }
    });
    const router = new RouterJavaIndex(repoRoot, client);
    let nowMs = 1_000;
    const budget = DeadlineBudget.fromTimeout(10, () => nowMs);
    nowMs = 1_050;

    await assert.rejects(
      () => router.withRequestOptions({ budget }, () => router.findTypeDefinitions(["demo.ColdTarget"])),
      (caught: unknown) => caught instanceof JavaIntelligenceError && caught.code === "DEADLINE_EXCEEDED"
    );
    assert.equal(queryTypesCalls, 1);
    assert.equal(refreshCalls, 0);
  } finally {
    rmSync(repoRoot, { recursive: true, force: true });
  }
});

test("retryColdExactTypeLookups rethrows terminal errors from refresh and retry queryTypes, and degrades on non-terminal errors", async () => {
  const repoRoot = mkdtempSync(path.join(tmpdir(), "router-cold-type-terminal-"));
  try {
    writeJava(repoRoot, "src/main/java/demo/ColdTarget.java", "package demo;\npublic class ColdTarget {}\n");

    for (const code of ["DEADLINE_EXCEEDED", "CANCELLED"] as const) {
      const refreshError = new JavaIntelligenceError(code, `refresh ${code}`);
      const refreshRouter = new RouterJavaIndex(repoRoot, createColdClient({
        refresh: async () => {
          throw refreshError;
        }
      }));
      await assert.rejects(
        () => refreshRouter.findTypeDefinitions(["demo.ColdTarget"]),
        (caught: unknown) => caught === refreshError
      );

      const retryError = new JavaIntelligenceError(code, `retry ${code}`);
      let queryCount = 0;
      const retryRouter = new RouterJavaIndex(repoRoot, createColdClient({
        queryTypes: async (queries: Array<{ typeText: string; scopeFile?: string }>, _opts?: JavaIndexRequestOptions): Promise<JavaTypeLookupResult[]> => {
          queryCount += 1;
          if (queryCount === 2) throw retryError;
          return queries.map(() => ({ state: "UNRESOLVED", coverage: "PARTIAL" }));
        }
      }));
      await assert.rejects(
        () => retryRouter.findTypeDefinitions(["demo.ColdTarget"]),
        (caught: unknown) => caught === retryError
      );
    }

    const degradedRouter = new RouterJavaIndex(repoRoot, createColdClient({
      refresh: async () => {
        throw new Error("non-terminal refresh failure");
      }
    }));
    const fallback = await degradedRouter.findTypeDefinitions(["demo.ColdTarget"]);
    assert.deepEqual(fallback, []);
  } finally {
    rmSync(repoRoot, { recursive: true, force: true });
  }
});

test("retryColdImplementers rethrows terminal errors from refresh and retry queryImplementers, and degrades on non-terminal errors", async () => {
  const repoRoot = mkdtempSync(path.join(tmpdir(), "router-cold-impl-terminal-"));
  try {
    writeJava(repoRoot, "src/main/java/demo/ColdPort.java", "package demo;\npublic interface ColdPort {}\n");
    writeJava(repoRoot, "src/main/java/demo/ColdPortImpl.java", "package demo;\npublic class ColdPortImpl implements ColdPort {}\n");
    const portType = makeTypeFacts("ColdPort", "src/main/java/demo/ColdPort.java");

    for (const code of ["DEADLINE_EXCEEDED", "CANCELLED"] as const) {
      const refreshError = new JavaIntelligenceError(code, `refresh ${code}`);
      const refreshRouter = new RouterJavaIndex(repoRoot, createColdClient({
        queryType: async () => ({ state: "RESOLVED", type: portType }),
        queryImplementers: async () => [],
        refresh: async () => {
          throw refreshError;
        }
      }));
      await assert.rejects(
        () => refreshRouter.findImplementers("demo.ColdPort", 10),
        (caught: unknown) => caught === refreshError
      );

      const retryError = new JavaIntelligenceError(code, `retry ${code}`);
      let implQueries = 0;
      const retryRouter = new RouterJavaIndex(repoRoot, createColdClient({
        queryType: async () => ({ state: "RESOLVED", type: portType }),
        queryImplementers: async () => {
          implQueries += 1;
          if (implQueries === 2) throw retryError;
          return [];
        }
      }));
      await assert.rejects(
        () => retryRouter.findImplementers("demo.ColdPort", 10),
        (caught: unknown) => caught === retryError
      );
    }

    const degradedRouter = new RouterJavaIndex(repoRoot, createColdClient({
      queryType: async () => ({ state: "RESOLVED", type: portType }),
      queryImplementers: async () => [],
      refresh: async () => {
        throw new Error("non-terminal implementer refresh error");
      }
    }));
    const fallback = await degradedRouter.findImplementers("demo.ColdPort", 10);
    assert.deepEqual(fallback, []);
  } finally {
    rmSync(repoRoot, { recursive: true, force: true });
  }
});
