import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { JdtlsSession } from "./jdtls-session.js";
import {
  DEFAULT_HIERARCHY_CONCURRENCY,
  MAX_HIERARCHY_REQUESTS,
  resolveHierarchyConcurrency,
  walkHierarchy,
  type HierarchyWalkHost
} from "./jdtls-hierarchy-walk.js";
import { DeadlineBudget } from "./runtime/deadline-budget.js";
import { JavaIntelligenceError } from "./runtime/intelligence-error.js";
import {
  deferred,
  fakeTransportFactory,
  type FakeAttemptOptions,
  type FakeJdtlsConnection,
  type FakeJdtlsTransportFactory
} from "./test-support/fake-jdtls.test.js";

type Harness = {
  session: JdtlsSession;
  factory: FakeJdtlsTransportFactory;
  connection: FakeJdtlsConnection;
  repoRoot: string;
  anchorFile: string;
  outsideFile: string;
};

function hierarchyItem(uri: string, name: string, line = 0): Record<string, unknown> {
  return {
    name,
    kind: 5,
    uri,
    range: { start: { line, character: 0 }, end: { line: line + 4, character: 1 } },
    selectionRange: { start: { line, character: 13 }, end: { line, character: 13 + name.length } }
  };
}

async function harness(attempt: FakeAttemptOptions): Promise<Harness> {
  const scratch = mkdtempSync(path.join(tmpdir(), "jdtls-hierarchy-"));
  const repoRoot = path.join(scratch, "repo");
  const javaDir = path.join(repoRoot, "src", "main", "java", "demo");
  const javaHome = path.join(scratch, "jdk-21");
  mkdirSync(javaDir, { recursive: true });
  mkdirSync(javaHome, { recursive: true });
  const anchorFile = path.join(javaDir, "A.java");
  writeFileSync(anchorFile, "package demo;\npublic class A {}\n", "utf8");
  writeFileSync(path.join(javaDir, "B.java"), "package demo;\npublic class B {}\n", "utf8");
  const outside = mkdtempSync(path.join(tmpdir(), "jdtls-hierarchy-outside-"));
  const outsideFile = path.join(outside, "Library.java");
  writeFileSync(outsideFile, "package org.example;\npublic class Library {}\n", "utf8");

  const previous = { ...process.env };
  process.env.JDTLS_BIN = path.join(scratch, "fake-jdtls");
  process.env.JDTLS_DATA_DIR = path.join(scratch, "workspace");
  process.env.JDTLS_LOG_DIR = path.join(scratch, "logs");
  process.env.JAVA_LSP_PROJECT_JAVA_HOME = javaHome;
  process.env.JDTLS_CACHE_TTL_MS = "0";

  const factory = fakeTransportFactory(attempt);
  const session = new JdtlsSession(repoRoot, [], factory);

  for (const key of ["JDTLS_BIN", "JDTLS_DATA_DIR", "JDTLS_LOG_DIR", "JAVA_LSP_PROJECT_JAVA_HOME", "JDTLS_CACHE_TTL_MS"]) {
    if (previous[key] === undefined) delete process.env[key];
    else process.env[key] = previous[key];
  }

  await session.ensureStarted(DeadlineBudget.fromTimeout(5000));
  return { session, factory, connection: factory.connections[0], repoRoot, anchorFile, outsideFile };
}

test("type hierarchy stops on cycles and does not request the same item twice", async () => {
  const scratchRoot = mkdtempSync(path.join(tmpdir(), "jdtls-cycle-probe-"));
  void scratchRoot;
  let uriA = "";
  let uriB = "";
  const context = await harness({
    handlers: {
      "textDocument/prepareTypeHierarchy": () => [hierarchyItem(uriA, "A")],
      "typeHierarchy/subtypes": (params: unknown) => {
        const item = (params as { item: { uri: string } }).item;
        return item.uri === uriA ? [hierarchyItem(uriB, "B")] : [hierarchyItem(uriA, "A")];
      }
    }
  });
  uriA = pathToFileURL(context.anchorFile).toString();
  uriB = pathToFileURL(path.join(path.dirname(context.anchorFile), "B.java")).toString();

  const result = await context.session.typeHierarchy(
    context.anchorFile,
    1,
    1,
    "subtypes",
    10,
    100,
    DeadlineBudget.fromTimeout(5000)
  );

  assert.equal(result.edges.length, 2);
  assert.equal(context.connection.count("typeHierarchy/subtypes"), 2);
  assert.equal(result.visited, 2);
  assert.equal(result.completion, "COMPLETE");
  await context.session.stop();
});

test("hierarchy items outside the repository never become edges", async () => {
  let uriA = "";
  let outsideUri = "";
  const context = await harness({
    handlers: {
      "textDocument/prepareTypeHierarchy": () => [hierarchyItem(uriA, "A")],
      "typeHierarchy/subtypes": () => [hierarchyItem(outsideUri, "Library")]
    }
  });
  uriA = pathToFileURL(context.anchorFile).toString();
  outsideUri = pathToFileURL(context.outsideFile).toString();

  const result = await context.session.typeHierarchy(
    context.anchorFile,
    1,
    1,
    "subtypes",
    10,
    100,
    DeadlineBudget.fromTimeout(5000)
  );

  assert.equal(result.edges.length, 0);
  assert.equal(JSON.stringify(result).includes("Library.java"), false);
  await context.session.stop();
});

test("an expired hierarchy budget returns partial edges rather than throwing", async () => {
  let uriA = "";
  let uriB = "";
  let nowMs = 0;
  const stall = deferred<unknown>();
  const context = await harness({
    handlers: {
      "textDocument/prepareTypeHierarchy": () => [hierarchyItem(uriA, "A")],
      "typeHierarchy/subtypes": (params: unknown) => {
        const item = (params as { item: { uri: string } }).item;
        // The first expansion answers; the second never settles.
        if (item.uri === uriA) {
          nowMs = 4_999;
          return [hierarchyItem(uriB, "B")];
        }
        return stall.promise;
      }
    }
  });
  uriA = pathToFileURL(context.anchorFile).toString();
  uriB = pathToFileURL(path.join(path.dirname(context.anchorFile), "B.java")).toString();

  const result = await context.session.typeHierarchy(
    context.anchorFile,
    1,
    1,
    "subtypes",
    10,
    100,
    DeadlineBudget.fromTimeout(5_000, () => nowMs)
  );

  assert.equal(result.completion, "PARTIAL_TIMEOUT");
  assert.equal(result.errorCode, "DEADLINE_EXCEEDED");
  assert.equal(result.edges.length, 1, "evidence collected before the deadline is preserved");
  stall.resolve([]);
  await context.session.stop();
});

test("a timed-out prepare returns an empty partial result without traversing", async () => {
  const stall = deferred<unknown>();
  const context = await harness({
    handlers: {
      "textDocument/prepareTypeHierarchy": () => stall.promise,
      "typeHierarchy/subtypes": () => []
    }
  });

  const result = await context.session.typeHierarchy(
    context.anchorFile,
    1,
    1,
    "subtypes",
    10,
    100,
    DeadlineBudget.fromTimeout(150)
  );

  assert.equal(result.completion, "PARTIAL_TIMEOUT");
  assert.deepEqual(result.edges, []);
  assert.equal(result.requests, 0);
  assert.equal(context.connection.count("typeHierarchy/subtypes"), 0);
  stall.resolve([]);
  await context.session.stop();
});

test("the edge limit reports PARTIAL_LIMIT rather than COMPLETE", async () => {
  let uriA = "";
  let uriB = "";
  const context = await harness({
    handlers: {
      "textDocument/prepareTypeHierarchy": () => [hierarchyItem(uriA, "A")],
      "typeHierarchy/subtypes": () => [
        hierarchyItem(uriB, "B", 0),
        hierarchyItem(uriB, "B2", 10),
        hierarchyItem(uriB, "B3", 20)
      ]
    }
  });
  uriA = pathToFileURL(context.anchorFile).toString();
  uriB = pathToFileURL(path.join(path.dirname(context.anchorFile), "B.java")).toString();

  const result = await context.session.typeHierarchy(
    context.anchorFile,
    1,
    1,
    "subtypes",
    10,
    2,
    DeadlineBudget.fromTimeout(5000)
  );

  assert.equal(result.edges.length, 2);
  assert.equal(result.completion, "PARTIAL_LIMIT");
  assert.equal(result.truncated, true);
  await context.session.stop();
});

test("an unexpected JDT error fails the hierarchy with a classified code", async () => {
  let uriA = "";
  const context = await harness({
    handlers: {
      "textDocument/prepareTypeHierarchy": () => [hierarchyItem(uriA, "A")],
      "typeHierarchy/subtypes": () => {
        throw new Error("Internal error in the type hierarchy engine");
      }
    }
  });
  uriA = pathToFileURL(context.anchorFile).toString();

  const result = await context.session.typeHierarchy(
    context.anchorFile,
    1,
    1,
    "subtypes",
    10,
    100,
    DeadlineBudget.fromTimeout(5000)
  );

  assert.equal(result.completion, "FAILED");
  assert.equal(result.errorCode, "JDT_SERVER_ERROR");
  await context.session.stop();
});

test("call hierarchy applies the same visited and containment rules", async () => {
  let uriA = "";
  let uriB = "";
  const context = await harness({
    handlers: {
      "textDocument/prepareCallHierarchy": () => [hierarchyItem(uriA, "A")],
      "callHierarchy/incomingCalls": (params: unknown) => {
        const item = (params as { item: { uri: string } }).item;
        return item.uri === uriA
          ? [{ from: hierarchyItem(uriB, "B"), fromRanges: [] }]
          : [{ from: hierarchyItem(uriA, "A"), fromRanges: [] }];
      }
    }
  });
  uriA = pathToFileURL(context.anchorFile).toString();
  uriB = pathToFileURL(path.join(path.dirname(context.anchorFile), "B.java")).toString();

  const result = await context.session.callHierarchy(
    context.anchorFile,
    1,
    1,
    "incoming",
    10,
    100,
    DeadlineBudget.fromTimeout(5000)
  );

  assert.equal(context.connection.count("callHierarchy/incomingCalls"), 2);
  assert.equal(result.edges.length, 2);
  assert.equal(result.completion, "COMPLETE");
  await context.session.stop();
});

test("a depth limit stops expansion without failing the result", async () => {
  let uriA = "";
  let uriB = "";
  const context = await harness({
    handlers: {
      "textDocument/prepareTypeHierarchy": () => [hierarchyItem(uriA, "A")],
      "typeHierarchy/subtypes": (params: unknown) => {
        const item = (params as { item: { uri: string } }).item;
        return item.uri === uriA ? [hierarchyItem(uriB, "B")] : [];
      }
    }
  });
  uriA = pathToFileURL(context.anchorFile).toString();
  uriB = pathToFileURL(path.join(path.dirname(context.anchorFile), "B.java")).toString();

  const result = await context.session.typeHierarchy(
    context.anchorFile,
    1,
    1,
    "subtypes",
    1,
    100,
    DeadlineBudget.fromTimeout(5000)
  );

  assert.equal(context.connection.count("typeHierarchy/subtypes"), 1, "depth 1 expands only the root");
  assert.equal(result.edges.length, 1);
  await context.session.stop();
});

function mockWalkSetup(): { repoRoot: string; file: string; uri: string } {
  const scratch = mkdtempSync(path.join(tmpdir(), "jdtls-walk-batch-"));
  const repoRoot = path.join(scratch, "repo");
  const javaDir = path.join(repoRoot, "src", "main", "java", "demo");
  mkdirSync(javaDir, { recursive: true });
  const file = path.join(javaDir, "Root.java");
  writeFileSync(file, "package demo;\npublic interface Root {}\n", "utf8");
  return { repoRoot, file, uri: pathToFileURL(file).toString() };
}

test("walkHierarchy expands same-depth siblings concurrently within the configured batch bound", async () => {
  const { repoRoot, file, uri } = mockWalkSetup();
  const root = hierarchyItem(uri, "Root", 0);
  const children = Array.from({ length: 6 }, (_, i) => hierarchyItem(uri, `Child${i}`, i + 1));
  const gates = new Map<string, ReturnType<typeof deferred<unknown[]>>>();
  for (const child of children) {
    gates.set(String(child.name), deferred<unknown[]>());
  }

  let inFlight = 0;
  let maxInFlight = 0;
  const startedOrder: string[] = [];
  const batchReady = deferred<void>();

  const host: HierarchyWalkHost = {
    repoRoot,
    async ensureSemanticStarted() {},
    async withDocumentPosition(_file, line, column, action) {
      return action({ textDocument: { uri }, position: { line, character: column } });
    },
    async request<T>(method: string, params?: unknown): Promise<T> {
      if (method === "textDocument/prepareTypeHierarchy") {
        return [root] as T;
      }
      const item = (params as { item: { name: string } }).item;
      if (item.name === "Root") {
        return children as T;
      }
      inFlight += 1;
      if (inFlight > maxInFlight) maxInFlight = inFlight;
      startedOrder.push(item.name);
      if (inFlight === 3) {
        batchReady.resolve();
      }
      try {
        const gate = gates.get(item.name);
        if (!gate) return [] as T;
        return (await gate.promise) as T;
      } finally {
        inFlight -= 1;
      }
    }
  };

  const walkPromise = walkHierarchy(host, {
    file,
    line: 1,
    column: 1,
    prepareMethod: "textDocument/prepareTypeHierarchy",
    method: "typeHierarchy/subtypes",
    depth: 2,
    limit: 50,
    concurrency: 3,
    budget: DeadlineBudget.fromTimeout(5_000),
    expand: (item, related) => (related as unknown[]).map(next => ({ next, edge: { from: next, to: item } }))
  });

  // If walkHierarchy reverted to sequential execution (maxInFlight === 1),
  // batchReady would never resolve because Child0 is blocked on gates.get("Child0").
  await batchReady.promise;
  assert.equal(inFlight, 3, "first batch dispatches 3 siblings concurrently");
  assert.deepEqual(startedOrder, ["Child0", "Child1", "Child2"]);

  // Resolve batch 1 and batch 2.
  for (const child of children) {
    gates.get(String(child.name))?.resolve([]);
  }

  const result = await walkPromise;
  assert.equal(result.completion, "COMPLETE");
  assert.equal(result.requests, 7);
  assert.equal(result.edges.length, 6);
  assert.ok(maxInFlight > 1, `expected maxInFlight > 1, got ${maxInFlight}`);
  assert.ok(maxInFlight <= 3, `expected maxInFlight <= 3, got ${maxInFlight}`);
});

test("walkHierarchy commits out-of-order batch resolutions in exact sequential BFS order", async () => {
  const { repoRoot, file, uri } = mockWalkSetup();
  const root = hierarchyItem(uri, "Root", 0);
  const children = [
    hierarchyItem(uri, "C0", 1),
    hierarchyItem(uri, "C1", 2),
    hierarchyItem(uri, "C2", 3),
    hierarchyItem(uri, "C3", 4)
  ];
  const grandchildren: Record<string, Record<string, unknown>[]> = {
    C0: [hierarchyItem(uri, "G0_0", 10), hierarchyItem(uri, "G0_1", 11)],
    C1: [hierarchyItem(uri, "G1_0", 20), hierarchyItem(uri, "G1_1", 21)],
    C2: [hierarchyItem(uri, "G2_0", 30)],
    C3: [hierarchyItem(uri, "G3_0", 40)]
  };

  async function runWithConcurrency(concurrency: number, reverseOrder: boolean) {
    const gates = new Map<string, ReturnType<typeof deferred<unknown[]>>>();
    for (const c of children) gates.set(String(c.name), deferred<unknown[]>());
    let startedChildren = 0;
    const allDispatched = deferred<void>();

    const host: HierarchyWalkHost = {
      repoRoot,
      async ensureSemanticStarted() {},
      async withDocumentPosition(_file, line, column, action) {
        return action({ textDocument: { uri }, position: { line, character: column } });
      },
      async request<T>(method: string, params?: unknown): Promise<T> {
        if (method === "textDocument/prepareTypeHierarchy") return [root] as T;
        const item = (params as { item: { name: string } }).item;
        if (item.name === "Root") return children as T;
        if (reverseOrder) {
          startedChildren += 1;
          if (startedChildren === children.length) allDispatched.resolve();
          const gate = gates.get(item.name);
          if (gate) return (await gate.promise) as T;
        }
        return (grandchildren[item.name] ?? []) as T;
      }
    };

    const walkPromise = walkHierarchy(host, {
      file,
      line: 1,
      column: 1,
      prepareMethod: "textDocument/prepareTypeHierarchy",
      method: "typeHierarchy/subtypes",
      depth: 2,
      limit: 8,
      concurrency,
      budget: DeadlineBudget.fromTimeout(5_000),
      expand: (item, related) => (related as unknown[]).map(next => ({ next, edge: { from: next, to: item } }))
    });

    if (reverseOrder) {
      await allDispatched.promise;
      // Resolve in reverse BFS order: C3 -> C2 -> C1 -> C0.
      for (const name of ["C3", "C2", "C1", "C0"]) {
        gates.get(name)?.resolve(grandchildren[name] ?? []);
      }
    }

    return walkPromise;
  }

  const sequential = await runWithConcurrency(1, false);
  const parallelOutOfOrder = await runWithConcurrency(4, true);

  assert.deepEqual(parallelOutOfOrder.edges, sequential.edges);
  assert.equal(parallelOutOfOrder.completion, sequential.completion);
  assert.equal(parallelOutOfOrder.truncated, sequential.truncated);
  assert.equal(parallelOutOfOrder.edges.length, 8);
  assert.equal(parallelOutOfOrder.completion, "PARTIAL_LIMIT");
});

test("walkHierarchy deduplicates identical items in the same frontier before dispatch", async () => {
  const { repoRoot, file, uri } = mockWalkSetup();
  const root = hierarchyItem(uri, "Root", 0);
  const dupB = hierarchyItem(uri, "B", 1);
  const uniqueC = hierarchyItem(uri, "C", 2);
  const requestedNames: string[] = [];

  const host: HierarchyWalkHost = {
    repoRoot,
    async ensureSemanticStarted() {},
    async withDocumentPosition(_file, line, column, action) {
      return action({ textDocument: { uri }, position: { line, character: column } });
    },
    async request<T>(method: string, params?: unknown): Promise<T> {
      if (method === "textDocument/prepareTypeHierarchy") return [root] as T;
      const item = (params as { item: { name: string } }).item;
      requestedNames.push(item.name);
      if (item.name === "Root") return [dupB, dupB, uniqueC, dupB] as T;
      return [] as T;
    }
  };

  const result = await walkHierarchy(host, {
    file,
    line: 1,
    column: 1,
    prepareMethod: "textDocument/prepareTypeHierarchy",
    method: "typeHierarchy/subtypes",
    depth: 2,
    limit: 50,
    concurrency: 4,
    budget: DeadlineBudget.fromTimeout(5_000),
    expand: (item, related) => (related as unknown[]).map(next => ({ next, edge: { from: next, to: item } }))
  });

  assert.deepEqual(requestedNames, ["Root", "B", "C"]);
  assert.equal(result.requests, 3);
  assert.equal(result.visited, 3);
  assert.equal(result.completion, "COMPLETE");
});

test("walkHierarchy aborts remaining in-flight siblings on sibling error and preserves earlier edges", async () => {
  const { repoRoot, file, uri } = mockWalkSetup();
  const root = hierarchyItem(uri, "Root", 0);
  const s0 = hierarchyItem(uri, "S0", 1);
  const s1 = hierarchyItem(uri, "S1", 2);
  const s2 = hierarchyItem(uri, "S2", 3);
  const g0 = hierarchyItem(uri, "G0", 10);

  const s0Gate = deferred<unknown[]>();
  const s1Gate = deferred<unknown[]>();
  const allStarted = deferred<void>();
  let started = 0;
  let s2Aborted = false;

  const host: HierarchyWalkHost = {
    repoRoot,
    async ensureSemanticStarted() {},
    async withDocumentPosition(_file, line, column, action) {
      return action({ textDocument: { uri }, position: { line, character: column } });
    },
    async request<T>(method: string, params?: unknown, _timeoutMs?: number, signal?: AbortSignal): Promise<T> {
      if (method === "textDocument/prepareTypeHierarchy") return [root] as T;
      const item = (params as { item: { name: string } }).item;
      if (item.name === "Root") return [s0, s1, s2] as T;
      started += 1;
      if (started === 3) allStarted.resolve();
      if (item.name === "S0") return (await s0Gate.promise) as T;
      if (item.name === "S1") return (await s1Gate.promise) as T;
      // S2 stays pending until aborted by sibling failure.
      return (await new Promise<unknown[]>((_resolve, reject) => {
        const onAbort = () => {
          s2Aborted = true;
          reject(new JavaIntelligenceError("CANCELLED", "Cancelled sibling S2"));
        };
        if (signal?.aborted) {
          onAbort();
          return;
        }
        signal?.addEventListener("abort", onAbort, { once: true });
      })) as T;
    }
  };

  const walkPromise = walkHierarchy(host, {
    file,
    line: 1,
    column: 1,
    prepareMethod: "textDocument/prepareTypeHierarchy",
    method: "typeHierarchy/subtypes",
    depth: 2,
    limit: 50,
    concurrency: 3,
    budget: DeadlineBudget.fromTimeout(5_000),
    expand: (item, related) => (related as unknown[]).map(next => ({ next, edge: { from: next, to: item } }))
  });

  await allStarted.promise;
  // Earlier sibling S0 resolves first; S1 fails; S2 must be aborted via AbortSignal.
  s0Gate.resolve([g0]);
  await Promise.resolve();
  s1Gate.reject(new Error("Internal JDT hierarchy failure"));

  const result = await walkPromise;
  assert.equal(s2Aborted, true, "remaining in-flight sibling must be aborted via AbortSignal");
  assert.equal(result.completion, "FAILED");
  assert.equal(result.errorCode, "JDT_SERVER_ERROR");
  assert.equal(result.truncated, true);
  // 3 edges from Root->S0/S1/S2 plus 1 edge from S0->G0 preserved.
  assert.equal(result.edges.length, 4);
  assert.equal((result.edges[3].from as { name: string }).name, "G0");
});

test("walkHierarchy aborts remaining in-flight siblings on sibling timeout and preserves earlier edges", async () => {
  const { repoRoot, file, uri } = mockWalkSetup();
  const root = hierarchyItem(uri, "Root", 0);
  const s0 = hierarchyItem(uri, "S0", 1);
  const s1 = hierarchyItem(uri, "S1", 2);
  const s2 = hierarchyItem(uri, "S2", 3);
  const g0 = hierarchyItem(uri, "G0", 10);

  const s0Gate = deferred<unknown[]>();
  const s1Gate = deferred<unknown[]>();
  const allStarted = deferred<void>();
  let started = 0;
  let s2Aborted = false;

  const host: HierarchyWalkHost = {
    repoRoot,
    async ensureSemanticStarted() {},
    async withDocumentPosition(_file, line, column, action) {
      return action({ textDocument: { uri }, position: { line, character: column } });
    },
    async request<T>(method: string, params?: unknown, _timeoutMs?: number, signal?: AbortSignal): Promise<T> {
      if (method === "textDocument/prepareTypeHierarchy") return [root] as T;
      const item = (params as { item: { name: string } }).item;
      if (item.name === "Root") return [s0, s1, s2] as T;
      started += 1;
      if (started === 3) allStarted.resolve();
      if (item.name === "S0") return (await s0Gate.promise) as T;
      if (item.name === "S1") return (await s1Gate.promise) as T;
      return (await new Promise<unknown[]>((_resolve, reject) => {
        const onAbort = () => {
          s2Aborted = true;
          reject(new JavaIntelligenceError("CANCELLED", "Cancelled sibling S2"));
        };
        if (signal?.aborted) {
          onAbort();
          return;
        }
        signal?.addEventListener("abort", onAbort, { once: true });
      })) as T;
    }
  };

  const walkPromise = walkHierarchy(host, {
    file,
    line: 1,
    column: 1,
    prepareMethod: "textDocument/prepareTypeHierarchy",
    method: "typeHierarchy/subtypes",
    depth: 2,
    limit: 50,
    concurrency: 3,
    budget: DeadlineBudget.fromTimeout(5_000),
    expand: (item, related) => (related as unknown[]).map(next => ({ next, edge: { from: next, to: item } }))
  });

  await allStarted.promise;
  s0Gate.resolve([g0]);
  await Promise.resolve();
  s1Gate.reject(new JavaIntelligenceError("DEADLINE_EXCEEDED", "Request timed out"));

  const result = await walkPromise;
  assert.equal(s2Aborted, true, "remaining in-flight sibling must be aborted on timeout");
  assert.equal(result.completion, "PARTIAL_TIMEOUT");
  assert.equal(result.errorCode, "DEADLINE_EXCEEDED");
  assert.equal(result.truncated, true);
  assert.equal(result.edges.length, 4);
});

test("walkHierarchy caps expansion requests at MAX_HIERARCHY_REQUESTS under parallel batching", async () => {
  const { repoRoot, file, uri } = mockWalkSetup();
  const root = hierarchyItem(uri, "Root", 0);
  const children = Array.from({ length: 65 }, (_, i) => hierarchyItem(uri, `Child${i}`, i + 1));
  let requestCount = 0;

  const host: HierarchyWalkHost = {
    repoRoot,
    async ensureSemanticStarted() {},
    async withDocumentPosition(_file, line, column, action) {
      return action({ textDocument: { uri }, position: { line, character: column } });
    },
    async request<T>(method: string, params?: unknown): Promise<T> {
      if (method === "textDocument/prepareTypeHierarchy") return [root] as T;
      requestCount += 1;
      const item = (params as { item: { name: string } }).item;
      return (item.name === "Root" ? children : []) as T;
    }
  };

  const result = await walkHierarchy(host, {
    file,
    line: 1,
    column: 1,
    prepareMethod: "textDocument/prepareTypeHierarchy",
    method: "typeHierarchy/subtypes",
    depth: 2,
    limit: 100,
    concurrency: 8,
    budget: DeadlineBudget.fromTimeout(5_000),
    expand: (item, related) => (related as unknown[]).map(next => ({ next, edge: { from: next, to: item } }))
  });

  assert.equal(requestCount, MAX_HIERARCHY_REQUESTS);
  assert.equal(result.requests, MAX_HIERARCHY_REQUESTS);
  assert.equal(result.completion, "PARTIAL_LIMIT");
  assert.equal(result.truncated, true);
});

test("resolveHierarchyConcurrency validates explicit and JAVA_LSP_HIERARCHY_CONCURRENCY values", () => {
  const previous = process.env.JAVA_LSP_HIERARCHY_CONCURRENCY;
  try {
    delete process.env.JAVA_LSP_HIERARCHY_CONCURRENCY;
    assert.equal(resolveHierarchyConcurrency(), DEFAULT_HIERARCHY_CONCURRENCY);

    process.env.JAVA_LSP_HIERARCHY_CONCURRENCY = "6";
    assert.equal(resolveHierarchyConcurrency(), 6);

    for (const invalid of ["0", "-4", "abc", "NaN", ""]) {
      process.env.JAVA_LSP_HIERARCHY_CONCURRENCY = invalid;
      assert.equal(resolveHierarchyConcurrency(), DEFAULT_HIERARCHY_CONCURRENCY);
    }

    assert.equal(resolveHierarchyConcurrency(8), 8);
    assert.equal(resolveHierarchyConcurrency(3.9), 3);
    assert.equal(resolveHierarchyConcurrency(0), DEFAULT_HIERARCHY_CONCURRENCY);
    assert.equal(resolveHierarchyConcurrency(-2), DEFAULT_HIERARCHY_CONCURRENCY);
    assert.equal(resolveHierarchyConcurrency(Number.NaN), DEFAULT_HIERARCHY_CONCURRENCY);
  } finally {
    if (previous === undefined) delete process.env.JAVA_LSP_HIERARCHY_CONCURRENCY;
    else process.env.JAVA_LSP_HIERARCHY_CONCURRENCY = previous;
  }
});
