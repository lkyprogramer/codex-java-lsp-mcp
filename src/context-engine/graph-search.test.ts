import assert from "node:assert/strict";
import test from "node:test";
import { openIndexDb } from "../java-index/sql/driver.js";
import { ensureSchema } from "../java-index/sql/schema.js";
import { SqlKnowledgeGraph } from "../java-index/sql/knowledge-graph.js";
import { knowledgeEdgeId } from "../java-knowledge/entity-id.js";
import { compileIntent } from "./intent-compiler.js";
import { navigateGraph, searchContextGraph } from "./graph-search.js";
import { shouldLexicalFallback } from "./lexical-fallback.js";
import { shouldEscalateToJdt } from "./semantic-escalation.js";

function sqlGraph() {
  const db = openIndexDb(":memory:");
  ensureSchema(db);
  return new SqlKnowledgeGraph(db);
}

function seed(): SqlKnowledgeGraph {
  const graph = sqlGraph();
  graph.upsertNode({ id: "src/A.java", kind: "FILE", generation: 1, relativePath: "src/A.java" }, "src/A.java");
  graph.upsertNode({ id: "src/A.java#A#run#1", kind: "METHOD", generation: 1, relativePath: "src/A.java" }, "src/A.java");
  graph.upsertNode({ id: "src/B.java", kind: "FILE", generation: 1, relativePath: "src/B.java" }, "src/B.java");
  graph.upsertNode({ id: "src/B.java#B#save#1", kind: "METHOD", generation: 1, relativePath: "src/B.java" }, "src/B.java");
  graph.addEdge({
    edgeId: knowledgeEdgeId({ kind: "CALLS_EXACT", fromId: "src/A.java#A#run#1", toId: "src/B.java#B#save#1" }),
    kind: "CALLS_EXACT",
    fromId: "src/A.java#A#run#1",
    toId: "src/B.java#B#save#1",
    generation: 1,
    sourceFile: "src/A.java"
  }, "src/A.java");
  return graph;
}

test("search honors maxHops and maxExpansions budgets", () => {
  const graph = seed();
  const compiled = compileIntent("IMPLEMENTATION_CHANGE");
  const hops = searchContextGraph(graph, "src/A.java", compiled, { maxHops: 0, maxExpansions: 8, tokenBudget: 8000 });
  assert.equal(hops.bundles.every(bundle => bundle.hops <= 0), true);
  const expansions = searchContextGraph(graph, "src/A.java", compiled, { maxHops: 8, maxExpansions: 1, tokenBudget: 8000 });
  assert.ok(expansions.metrics.expansions <= 1);
});

test("source-root nodes are not emitted and are not expanded into sibling files", () => {
  const graph = seed();
  graph.upsertNode({ id: "root:src", kind: "SOURCE_ROOT", generation: 1, relativePath: "src" });
  graph.upsertNode({ id: "src/C.java", kind: "FILE", generation: 1, relativePath: "src/C.java" }, "src/C.java");
  graph.addEdge({
    edgeId: knowledgeEdgeId({ kind: "CONTAINS", fromId: "root:src", toId: "src/A.java" }),
    kind: "CONTAINS",
    fromId: "root:src",
    toId: "src/A.java",
    generation: 1
  }, "src/A.java");
  graph.addEdge({
    edgeId: knowledgeEdgeId({ kind: "CONTAINS", fromId: "root:src", toId: "src/C.java" }),
    kind: "CONTAINS",
    fromId: "root:src",
    toId: "src/C.java",
    generation: 1
  }, "src/C.java");
  const result = searchContextGraph(graph, "src/A.java", compileIntent("IMPLEMENTATION_CHANGE"), { maxHops: 2, maxExpansions: 32 });
  assert.equal(result.bundles.some(bundle => bundle.path === "src"), false);
  assert.equal(result.bundles.some(bundle => bundle.path === "src/C.java"), false);
});

test("search annotates a file reached via IMPORTS with a persistence edge on that file", () => {
  const graph = seed();
  graph.upsertNode({ id: "src/B.java#B", kind: "TYPE", generation: 1, relativePath: "src/B.java", simpleName: "B" }, "src/B.java");
  graph.upsertNode({ id: "src/E.java#E", kind: "JPA_ENTITY", generation: 1, relativePath: "src/E.java", simpleName: "E" }, "src/E.java");
  graph.addEdge({
    edgeId: knowledgeEdgeId({ kind: "IMPORTS", fromId: "src/A.java", toId: "src/B.java#B" }),
    kind: "IMPORTS",
    fromId: "src/A.java",
    toId: "src/B.java#B",
    generation: 1,
    sourceFile: "src/A.java"
  }, "src/A.java");
  graph.addEdge({
    edgeId: knowledgeEdgeId({ kind: "REPOSITORY_MANAGES_ENTITY", fromId: "src/B.java#B", toId: "src/E.java#E" }),
    kind: "REPOSITORY_MANAGES_ENTITY",
    fromId: "src/B.java#B",
    toId: "src/E.java#E",
    generation: 1,
    sourceFile: "src/B.java"
  }, "src/B.java");
  const result = searchContextGraph(graph, "src/A.java", compileIntent("IMPLEMENTATION_CHANGE"), { maxHops: 2, maxExpansions: 32 });
  const mapper = result.bundles.find(bundle => bundle.path === "src/B.java");
  assert.ok(mapper, "B should be discovered");
  assert.ok(mapper?.provingPath.some(step => step.kind === "REPOSITORY_MANAGES_ENTITY"), JSON.stringify(mapper?.provingPath));
});

test("same input yields the same bundle paths", () => {
  const graph = seed();
  const compiled = compileIntent("IMPLEMENTATION_CHANGE");
  const first = searchContextGraph(graph, "src/A.java", compiled, { maxHops: 3, maxExpansions: 32 });
  const second = searchContextGraph(graph, "src/A.java", compiled, { maxHops: 3, maxExpansions: 32 });
  assert.deepEqual(first.bundles.map(bundle => bundle.path), second.bundles.map(bundle => bundle.path));
});

test("navigate callers follows CALLED_BY and stays within two hops; wire stays under 2KiB", () => {
  const graph = seed();
  const navigated = navigateGraph(graph, "src/B.java", { direction: "callers", maxHops: 2 });
  assert.ok(navigated.bundles.some(bundle => bundle.path === "src/A.java"));
  assert.equal(navigated.bundles.every(bundle => bundle.hops <= 2), true);
  const wire = Buffer.byteLength(JSON.stringify(navigated.bundles.map(bundle => ({ path: bundle.path, hops: bundle.hops }))));
  assert.ok(wire <= 2048);
});

test("lexical fallback runs when task tokens are not in discovered file names even if obligations closed", () => {
  const graph = seed();
  const result = searchContextGraph(graph, "src/A.java", compileIntent("DIAGNOSTIC_ONLY"), { maxHops: 1, maxExpansions: 8 });
  result.unresolved = [];
  assert.equal(shouldLexicalFallback(result, "save"), true);
  result.bundles.push({
    path: "src/SaveService.java",
    hops: 1,
    estimatedTokens: 48,
    provingPath: [],
    closedObligations: []
  });
  assert.equal(shouldLexicalFallback(result, "save"), false);
  assert.equal(shouldEscalateToJdt({ unresolvedRoles: ["implementers"], jdtlsBin: "/usr/bin/false" }), false);
  assert.equal(shouldEscalateToJdt({ unresolvedRoles: ["implementers"], jdtlsBin: "/opt/jdtls" }), true);
});

test("optional startNodeIds do not walk source-root siblings; calls from the start method still land", () => {
  const graph = seed();
  graph.upsertNode({ id: "root:src", kind: "SOURCE_ROOT", generation: 1, relativePath: "src" });
  graph.upsertNode({ id: "src/C.java", kind: "FILE", generation: 1, relativePath: "src/C.java" }, "src/C.java");
  graph.addEdge({
    edgeId: knowledgeEdgeId({ kind: "CONTAINS", fromId: "root:src", toId: "src/A.java" }),
    kind: "CONTAINS",
    fromId: "root:src",
    toId: "src/A.java",
    generation: 1
  }, "src/A.java");
  graph.addEdge({
    edgeId: knowledgeEdgeId({ kind: "CONTAINS", fromId: "root:src", toId: "src/C.java" }),
    kind: "CONTAINS",
    fromId: "root:src",
    toId: "src/C.java",
    generation: 1
  }, "src/C.java");
  const result = searchContextGraph(
    graph,
    "src/A.java",
    compileIntent("IMPLEMENTATION_CHANGE"),
    { maxHops: 2, maxExpansions: 32 },
    false,
    ["src/A.java#A#run#1"]
  );
  assert.ok(result.bundles.some(bundle => bundle.path === "src/A.java"));
  assert.ok(result.bundles.some(bundle => bundle.path === "src/B.java"));
  assert.equal(result.bundles.some(bundle => bundle.path === "src/C.java"), false);
});

test("equal-cost branches expand in strict FIFO order and produce deterministic bundles, provingPath, unresolved, and metrics", () => {
  const graph = sqlGraph();
  const addMethod = (file: string, cls: string, method: string) => {
    graph.upsertNode({ id: file, kind: "FILE", generation: 1, relativePath: file }, file);
    const id = `${file}#${cls}#${method}#1`;
    graph.upsertNode({ id, kind: "METHOD", generation: 1, relativePath: file }, file);
    return id;
  };
  const addCall = (fromId: string, toId: string, sourceFile: string, kind: "CALLS_EXACT" | "IMPORTS" = "CALLS_EXACT") => {
    graph.addEdge({
      edgeId: knowledgeEdgeId({ kind, fromId, toId }),
      kind,
      fromId,
      toId,
      generation: 1,
      sourceFile
    }, sourceFile);
  };

  // Start in mod-a; two equal-cost same-module branches (First inserted before Second),
  // plus a cross-module branch (mod-b) that carries the +0.4 cross-module penalty.
  const start = addMethod("mod-a/src/Start.java", "Start", "entry");
  const branch1 = addMethod("mod-a/src/ZFirst.java", "ZFirst", "run");
  const branch2 = addMethod("mod-a/src/ASecond.java", "ASecond", "run");
  const crossMod = addMethod("mod-b/src/Cross.java", "Cross", "run");
  const leaf1 = addMethod("mod-a/src/LeafFromFirst.java", "LeafFromFirst", "finish");
  const leaf2 = addMethod("mod-a/src/LeafFromSecond.java", "LeafFromSecond", "finish");
  const leafCross = addMethod("mod-b/src/LeafFromCross.java", "LeafFromCross", "finish");

  addCall(start, branch1, "mod-a/src/Start.java");
  addCall(start, branch2, "mod-a/src/Start.java");
  addCall(start, crossMod, "mod-a/src/Start.java");
  addCall(branch1, leaf1, "mod-a/src/ZFirst.java");
  addCall(branch2, leaf2, "mod-a/src/ASecond.java");
  addCall(crossMod, leafCross, "mod-b/src/Cross.java");

  const compiled = compileIntent("IMPLEMENTATION_CHANGE");
  // Budget of 4 expansions discovers branch1, branch2, crossMod (3), then expands the lowest-cost
  // earliest-inserted frame (branch1 -> leaf1 = 4) before branch2 or crossMod.
  const first = searchContextGraph(graph, "mod-a/src/Start.java", compiled, { maxHops: 3, maxExpansions: 4 }, false, [start]);
  const second = searchContextGraph(graph, "mod-a/src/Start.java", compiled, { maxHops: 3, maxExpansions: 4 }, false, [start]);

  assert.deepEqual(first, second);
  assert.deepEqual(
    first.bundles.map(bundle => ({ path: bundle.path, hops: bundle.hops })),
    [
      { path: "mod-a/src/Start.java", hops: 0 },
      { path: "mod-a/src/ASecond.java", hops: 1 },
      { path: "mod-a/src/ZFirst.java", hops: 1 },
      { path: "mod-b/src/Cross.java", hops: 1 },
      { path: "mod-a/src/LeafFromFirst.java", hops: 2 }
    ]
  );
  const leafBundle = first.bundles.find(bundle => bundle.path === "mod-a/src/LeafFromFirst.java");
  assert.deepEqual(leafBundle?.provingPath, [
    { kind: "CALLS_EXACT", fromId: start, toId: branch1 },
    { kind: "CALLS_EXACT", fromId: branch1, toId: leaf1 }
  ]);
  assert.equal(first.bundles.some(bundle => bundle.path === "mod-a/src/LeafFromSecond.java"), false);
  assert.equal(first.bundles.some(bundle => bundle.path === "mod-b/src/LeafFromCross.java"), false);
  assert.deepEqual(first.unresolved, [
    { id: "O3", role: "type-closure" },
    { id: "O4", role: "persistence-touch" },
    { id: "O5", role: "contract-types" },
    { id: "O6", role: "framework-dispatch" },
    { id: "O7", role: "verification-test" }
  ]);
  assert.deepEqual(first.metrics, { expansions: 4, hops: 2, estimatedTokens: 376 });
});

test("paths without a slash or with a leading slash yield undefined module prefix", () => {
  const graph = sqlGraph();
  const addMethod = (file: string, cls: string) => {
    graph.upsertNode({ id: file, kind: "FILE", generation: 1, relativePath: file }, file);
    const id = `${file}#${cls}#run#1`;
    graph.upsertNode({ id, kind: "METHOD", generation: 1, relativePath: file }, file);
    return id;
  };
  const addCall = (fromId: string, toId: string, sourceFile: string) => {
    graph.addEdge({
      edgeId: knowledgeEdgeId({ kind: "CALLS_EXACT", fromId, toId }),
      kind: "CALLS_EXACT",
      fromId,
      toId,
      generation: 1,
      sourceFile
    }, sourceFile);
  };

  // Root.java has no slash (module=undefined).
  // mod-a/Named.java has module="mod-a" -> crossModule=true (+0.4 cost).
  // /leading/Abs.java has leading slash (module=undefined) -> crossModule=false (+0 cost).
  // Even though mod-a/Named.java is inserted first, /leading/Abs.java has lower cost and expands first.
  const start = addMethod("Root.java", "Root");
  const namedMod = addMethod("mod-a/Named.java", "Named");
  const leadingSlash = addMethod("/leading/Abs.java", "Abs");
  const namedLeaf = addMethod("mod-a/NamedLeaf.java", "NamedLeaf");
  const absLeaf = addMethod("/leading/AbsLeaf.java", "AbsLeaf");

  addCall(start, namedMod, "Root.java");
  addCall(start, leadingSlash, "Root.java");
  addCall(namedMod, namedLeaf, "mod-a/Named.java");
  addCall(leadingSlash, absLeaf, "/leading/Abs.java");

  const result = searchContextGraph(
    graph,
    "Root.java",
    compileIntent("DOWNSTREAM_BEHAVIOR"),
    { maxHops: 2, maxExpansions: 3 },
    true,
    [start]
  );

  assert.equal(result.bundles.some(bundle => bundle.path === "/leading/AbsLeaf.java"), true);
  assert.equal(result.bundles.some(bundle => bundle.path === "mod-a/NamedLeaf.java"), false);
  assert.deepEqual(result.metrics, { expansions: 3, hops: 2, estimatedTokens: 304 });
});
