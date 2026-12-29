import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { javaSymbol, symbolNeedsJdt } from "./symbol.js";
import type { ToolContext } from "./context.js";
import { publicModule } from "../repo-layout.js";
import { DeadlineBudget } from "../runtime/deadline-budget.js";
import { JavaIntelligenceError } from "../runtime/intelligence-error.js";

const repoRoot = "/tmp/scope-demo";
const at = (relativePath: string) => ({
  uri: pathToFileURL(path.join(repoRoot, relativePath)).toString(),
  range: { start: { line: 4, character: 8 }, end: { line: 4, character: 12 } }
});
const base = { semanticTimeoutMs: 3000, includeDeclaration: false, positionsPerFile: 3 } as const;
const record = (value: unknown) => value as Record<string, unknown>;

function contextWith(references: ReturnType<typeof at>[], calls: string[] = []): ToolContext {
  return {
    repoRoot,
    javaIndexClient: {
      async status() { calls.push("indexStatus"); return { state: "READY" }; },
      async awaitPrewarmReady() { calls.push("awaitPrewarmReady"); }
    },
    session: {
      status() { return { state: "READY" }; },
      async workspaceSymbols() { calls.push("workspaceSymbols"); return { truncated: false, items: [] }; },
      async symbolContext() { calls.push("symbolContext"); return { hover: undefined, definitions: [], implementations: [] }; },
      async references() {
        calls.push("references");
        return { items: references, totalReferences: references.length, truncated: false };
      }
    }
  } as never;
}

test("the root module is \".\" in public locations, matching the scope a caller passes back", () => {
  assert.equal(publicModule(undefined, "src/main/java/demo/A.java"), ".");
  assert.equal(publicModule("", "src/test/java/demo/A.java"), ".");
  assert.equal(publicModule(undefined, "src\\main\\java\\demo\\A.java"), ".");
  assert.equal(publicModule("a/core", "a/core/src/main/java/demo/A.java"), "a/core");
  assert.equal(publicModule("billing", "modules/billing/src/main/java/A.java"), "billing");
  assert.equal(publicModule(undefined, "lib/A.java"), undefined, "no recognised layout stays unknown");
  assert.equal(publicModule(undefined, "srcx/A.java"), undefined);
  assert.equal(publicModule(undefined, undefined), undefined);
});

test("references scoped to module \".\" keep root-module hits and drop nested-module ones", async () => {
  const context = contextWith([
    at("src/main/java/demo/A.java"),
    at("src/test/java/demo/ATest.java"),
    at("src/integrationTest/java/demo/IntegrationTest.java"),
    at("a/core/src/main/java/demo/B.java")
  ]);
  const request = { budget: DeadlineBudget.fromTimeout(5000) } as never;
  const args = { ...base, operation: "references", file: "src/main/java/demo/A.java", line: 5, column: 9 } as const;

  const root = record(await javaSymbol(context, { ...args, module: "." }, request));
  assert.deepEqual([root.totalReferences, root.matchedReferences], [4, 3]);
  const rootTest = record(await javaSymbol(context, { ...args, module: ".", sourceSet: "test" }, request));
  assert.equal(rootTest.matchedReferences, 1, "module and sourceSet intersect");
  const integration = record(await javaSymbol(context, { ...args, module: ".", sourceSet: "integrationTest" }, request));
  assert.equal(integration.matchedReferences, 1);
  const nested = record(await javaSymbol(context, { ...args, module: "a/core" }, request));
  assert.equal(nested.matchedReferences, 1);
  const unknown = record(await javaSymbol(context, { ...args, module: "nope" }, request));
  assert.equal(unknown.matchedReferences, 0, "an unknown module is never widened");
  const groups = record(await javaSymbol(context, args, request)).groups as Array<Record<string, unknown>>;
  assert.deepEqual(groups.map(group => group.module).sort(), [".", "a/core"]);
});

test("query rejects scope a backend would silently ignore", async () => {
  const calls: string[] = [];
  const context = contextWith([], calls);
  const request = { budget: DeadlineBudget.fromTimeout(5000) } as never;
  for (const scope of [{ module: "." }, { sourceSet: "main" as const }, { layer: "service" }]) {
    await assert.rejects(javaSymbol(context, { ...base, operation: "query", backend: "jdt", query: "Pay", ...scope }, request),
      { code: "INVALID_INPUT" }, JSON.stringify(scope));
  }
  await assert.rejects(javaSymbol(context, { ...base, operation: "query", query: "Pay", layer: "service" }, request),
    { code: "INVALID_INPUT", message: /layer filters operation=references/ });
  assert.deepEqual(calls, [], "a rejected request does no backend work");
  const unscoped = record(await javaSymbol(context, { ...base, operation: "query", backend: "jdt", query: "Pay" }, request));
  assert.equal(unscoped.mode, "query");
});

test("java_symbol rejects cross-operation field and backend mismatches before any backend work", async () => {
  const calls: string[] = [];
  const context = contextWith([], calls);
  const request = { budget: DeadlineBudget.fromTimeout(5000) } as never;

  const invalidCases: Array<{
    name: string;
    args: Record<string, unknown>;
    expectedFields: string[];
  }> = [
    {
      name: "position rejects backend=static",
      args: { operation: "position", backend: "static", file: "src/main/java/demo/A.java", line: 1, column: 1 },
      expectedFields: ["backend=static"]
    },
    {
      name: "references rejects backend=static",
      args: { operation: "references", backend: "static", file: "src/main/java/demo/A.java", line: 1, column: 1 },
      expectedFields: ["backend=static"]
    },
    {
      name: "evidence rejects backend=jdt",
      args: { operation: "evidence", backend: "jdt", file: "src/main/java/demo/A.java", line: 1, column: 1 },
      expectedFields: ["backend=jdt"]
    },
    {
      name: "outline rejects backend=jdt",
      args: { operation: "outline", backend: "jdt", file: "src/main/java/demo/A.java" },
      expectedFields: ["backend=jdt"]
    },
    {
      name: "static query rejects file, line, column, layer, symbolId, nearLine in one pass",
      args: { operation: "query", query: "OrderService", file: "A.java", line: 2, column: 3, layer: "service", symbolId: "jsym:mac1:ws:id", nearLine: 4 },
      expectedFields: ["symbolId", "file", "line", "column", "nearLine", "layer"]
    },
    {
      name: "jdt query rejects static-only fields and coordinates in one pass",
      args: { operation: "query", backend: "jdt", query: "OrderService", terms: ["pay"], searchMode: "exact", preview: "head", module: "core", layer: "service", sourceSet: "main", file: "A.java", line: 1, column: 2 },
      expectedFields: ["terms", "searchMode", "preview", "file", "line", "column", "module", "layer", "sourceSet"]
    },
    {
      name: "position rejects query, terms, searchMode, preview, module, layer, sourceSet, limit, nearLine",
      args: { operation: "position", file: "A.java", line: 1, column: 1, query: "Pay", terms: ["a"], searchMode: "exact", preview: "none", module: "core", layer: "service", sourceSet: "main", limit: 5, nearLine: 2 },
      expectedFields: ["query", "terms", "searchMode", "preview", "nearLine", "limit", "module", "layer", "sourceSet"]
    },
    {
      name: "references rejects query, terms, searchMode, preview, nearLine",
      args: { operation: "references", file: "A.java", line: 1, column: 1, query: "Pay", terms: ["a"], searchMode: "text", preview: "window", nearLine: 2 },
      expectedFields: ["query", "terms", "searchMode", "preview", "nearLine"]
    },
    {
      name: "evidence rejects query, terms, searchMode, preview, module, layer, sourceSet, limit, nearLine",
      args: { operation: "evidence", file: "A.java", line: 1, column: 1, query: "Pay", terms: ["a"], searchMode: "exact", preview: "head", module: "core", layer: "service", sourceSet: "main", limit: 5, nearLine: 2 },
      expectedFields: ["query", "terms", "searchMode", "preview", "nearLine", "limit", "module", "layer", "sourceSet"]
    },
    {
      name: "outline rejects query, terms, symbolId, line, column, searchMode, preview, module, layer, sourceSet",
      args: { operation: "outline", file: "A.java", query: "Pay", terms: ["a"], symbolId: "jsym:mac1:ws:id", line: 1, column: 2, searchMode: "exact", preview: "none", module: "core", layer: "service", sourceSet: "main" },
      expectedFields: ["query", "terms", "searchMode", "preview", "symbolId", "line", "column", "module", "layer", "sourceSet"]
    },
    {
      name: "omitted operation rejects query combined with file/line/column",
      args: { query: "OrderService", file: "A.java", line: 1, column: 2 },
      expectedFields: ["file", "line", "column"]
    },
    {
      name: "omitted operation rejects query combined with symbolId",
      args: { query: "OrderService", symbolId: "jsym:mac1:ws:id" },
      expectedFields: ["symbolId"]
    },
    {
      name: "position rejects symbolId combined with file/line/column",
      args: { operation: "position", symbolId: "jsym:mac1:ws:id", file: "A.java", line: 1, column: 1 },
      expectedFields: ["symbolId"]
    }
  ];

  for (const testCase of invalidCases) {
    assert.throws(
      () => symbolNeedsJdt(testCase.args as Parameters<typeof symbolNeedsJdt>[0]),
      error => {
        assert.ok(error instanceof JavaIntelligenceError, testCase.name);
        assert.equal(error.code, "INVALID_INPUT", testCase.name);
        for (const field of testCase.expectedFields) {
          assert.ok(error.message.includes(field), `${testCase.name}: expected "${field}" in "${error.message}"`);
        }
        return true;
      },
      `symbolNeedsJdt: ${testCase.name}`
    );
    await assert.rejects(
      javaSymbol(context, testCase.args as Parameters<typeof javaSymbol>[1], request),
      error => error instanceof JavaIntelligenceError && error.code === "INVALID_INPUT",
      `javaSymbol: ${testCase.name}`
    );
  }
  assert.deepEqual(calls, [], "rejected inputs must perform zero backend calls");
});

test("java_symbol applies defaults for semanticTimeoutMs, includeDeclaration, and positionsPerFile inside owning handlers", async () => {
  const seen: { includeDeclaration?: boolean; timeout?: unknown } = {};
  const context = {
    repoRoot,
    session: {
      status() { return { state: "READY" }; },
      async references(_file: string, _line: number, _column: number, includeDeclaration: boolean, timeout: unknown) {
        seen.includeDeclaration = includeDeclaration;
        seen.timeout = timeout;
        return {
          items: [
            at("src/main/java/demo/A.java"),
            at("src/main/java/demo/A.java"),
            at("src/main/java/demo/A.java"),
            at("src/main/java/demo/A.java")
          ],
          totalReferences: 4,
          truncated: false
        };
      }
    }
  } as never;

  const result = record(await javaSymbol(context, {
    operation: "references",
    file: "src/main/java/demo/A.java",
    line: 5,
    column: 9
  }));
  assert.equal(seen.includeDeclaration, false);
  assert.equal(seen.timeout, 3000);
  const groups = result.groups as Array<{ files: Array<{ positions: unknown[] }> }>;
  assert.equal(groups[0]?.files[0]?.positions.length, 3, "positionsPerFile defaults to 3");
});
