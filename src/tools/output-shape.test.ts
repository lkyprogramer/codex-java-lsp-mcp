import assert from "node:assert/strict";
import test from "node:test";
import path from "node:path";
import { homedir, tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { z } from "zod";
import { diagnosticsSchema, javaDiagnostics } from "./diagnostics.js";
import { javaImpact } from "./impact.js";
import { javaRuntime, runtimeSchema } from "./runtime.js";
import { javaSymbol, symbolNeedsJdt, symbolSchema } from "./symbol.js";
import type { ToolContext } from "./context.js";
import { AgentRouter } from "../agent-router/index.js";

import { localRouterIndex } from "../java-index/local-index.js";
import { RouterJavaIndex } from "../agent-router/java-index-router.js";
import { RgRunner } from "../search/rg-runner.js";
import type { RgQuery, SearchResult } from "../search/search-types.js";
import { DeadlineBudget } from "../runtime/deadline-budget.js";

const repoRoot = "/tmp/demo";
const sourceFile = path.join(repoRoot, "src", "main", "java", "demo", "DemoService.java");
const sourceUri = pathToFileURL(sourceFile).toString();

test("action tools return summaries by default and diagnostic status on request", async () => {
  const restartContext = {
    session: {
      async restart(_clearCache: boolean) {
        return sessionStatus(true);
      }
    }
  } as unknown as ToolContext;

  let stopped = false;
  let rgCacheCleared = false;
  const shutdownContext = {
    session: {
      status() {
        return sessionStatus(!stopped);
      },
      async stop() {
        stopped = true;
      }
    },
    router: {
      clearRgCache() {
        rgCacheCleared = true;
      }
    }
  } as unknown as ToolContext;

  const restartSummary = record(await javaRuntime(restartContext, { action: "restart", clearCache: false, all: false }));
  const restartCompact = record(await javaRuntime(restartContext, z.object(runtimeSchema).parse({ action: "restart", detail: "compact" })));
  const restartDiagnostic = record(await javaRuntime(restartContext, { action: "restart", clearCache: false, all: false, detail: "diagnostic" }));
  const shutdownSummary = record(await javaRuntime(shutdownContext, { action: "shutdown", clearCache: false, all: false }));
  const shutdownCompact = record(await javaRuntime(shutdownContext, z.object(runtimeSchema).parse({ action: "shutdown", detail: "compact" })));

  assert.equal(restartSummary.restarted, true);
  assert.deepEqual(restartCompact, restartSummary);
  assert.equal(Object.hasOwn(restartSummary, "dataDir"), false);
  assert.equal(Object.hasOwn(restartSummary, "fileWatcher"), false);
  assert.equal(restartDiagnostic.dataDir, "/tmp/demo/.jdtls");
  assert.equal(shutdownSummary.stopped, true);
  assert.equal(shutdownSummary.started, false);
  assert.equal(shutdownSummary.rgCacheCleared, true);
  assert.equal(shutdownCompact.started, false);
  assert.equal(shutdownCompact.rgCacheCleared, true);
  assert.equal(Object.hasOwn(shutdownCompact, "status"), false);
  assert.equal(rgCacheCleared, true);
  assert.equal(Object.hasOwn(shutdownSummary, "status"), false);
});

test("java_diagnostics summarizes repo-relative diagnostics by default", async () => {
  const requestBudget = DeadlineBudget.fromTimeout(5000);
  let observedBudget: DeadlineBudget | undefined;
  const context = {
    repoRoot,
    session: {
      async diagnosticsFor(files: string[], _waitMs: number, budget?: DeadlineBudget) {
        observedBudget = budget;
        return {
          [files[0]]: [
            {
              range: {
                start: { line: 4, character: 8 },
                end: { line: 4, character: 20 }
              },
              severity: 1,
              code: "compiler.err.cant.resolve",
              source: "Java",
              message: "cannot find symbol"
            },
            {
              range: {
                start: { line: 5, character: 2 },
                end: { line: 5, character: 10 }
              },
              severity: 2,
              source: "Java",
              message: "unused variable"
            },
            {
              range: {
                start: { line: 6, character: 2 },
                end: { line: 6, character: 10 }
              },
              severity: 3,
              source: "Java",
              message: "informational note"
            },
            {
              range: {
                start: { line: 7, character: 2 },
                end: { line: 7, character: 10 }
              },
              severity: 4,
              source: "Java",
              message: "hint message"
            },
            {
              range: {
                start: { line: 8, character: 2 },
                end: { line: 8, character: 10 }
              },
              source: "Java",
              message: "no severity"
            }
          ]
        };
      }
    }
  } as unknown as ToolContext;

  const request = { budget: requestBudget } as never;
  const defaultCompact = record(await javaDiagnostics(context, { files: ["src/main/java/demo/DemoService.java"], waitMs: 0 }, request));
  const summary = record(await javaDiagnostics(context, { files: ["src/main/java/demo/DemoService.java"], waitMs: 0, detail: "summary" }, request));
  const diagnostic = record(await javaDiagnostics(context, { files: ["src/main/java/demo/DemoService.java"], waitMs: 0, detail: "diagnostic" }, request));

  assert.equal(defaultCompact.version, 2);
  assert.equal(defaultCompact.totalDiagnostics, 5);
  const compactFile = (defaultCompact.files as Array<Record<string, unknown>>)[0] ?? {};
  assert.deepEqual(Object.keys(compactFile).sort(), ["diagnostics", "path"]);
  const compactDiags = compactFile.diagnostics as Array<Record<string, unknown>>;
  assert.deepEqual(compactDiags.map(item => item.severity), ["error", "warning", "info", "hint", undefined]);
  assert.equal(Object.hasOwn(compactDiags[4] ?? {}, "severity"), false);
  assert.equal(Object.hasOwn(summary, "version"), false);
  assert.equal(summary.totalDiagnostics, 5);
  const summaryFile = (summary.files as Array<Record<string, unknown>>)[0] ?? {};
  assert.equal(summaryFile.path, "src/main/java/demo/DemoService.java");
  assert.equal(summaryFile.diagnosticCount, 5);
  assert.deepEqual((summaryFile.diagnostics as Array<Record<string, unknown>>).map(item => item.severity), ["error", "warning", "info", "hint", undefined]);
  assert.equal(Object.hasOwn(summary, "diagnostics"), false);
  assert.equal((diagnostic.files as string[])[0], sourceFile);
  assert.equal(Object.hasOwn(diagnostic, "diagnostics"), true);
  const rawDiags = (diagnostic.diagnostics as Record<string, Array<{ severity?: number }>>)[sourceFile] ?? [];
  assert.deepEqual(rawDiags.map(item => item.severity), [1, 2, 3, 4, undefined], "diagnostic mode preserves raw JDT numeric severities");
  assert.equal(observedBudget, requestBudget, "the public request budget must reach diagnostics startup/wait work");
  const files = ["src/main/java/demo/DemoService.java", "src/main/java/demo/Other.java"];
  const slim = record(await javaDiagnostics(context, z.object(diagnosticsSchema).parse({ files, detail: "compact", waitMs: 0 }), request));
  const items = slim.files as Array<Record<string, unknown>>;
  assert.equal(slim.version, 2);
  assert.equal(slim.totalDiagnostics, 5);
  assert.deepEqual(items[0], { path: files[0], diagnostics: compactFile.diagnostics });
  assert.deepEqual(items[1], { path: files[1], diagnostics: [] });
});

test("java_symbol (query/position/references operations) omits raw uri ranges unless diagnostic is requested", async () => {
  const requestBudget = DeadlineBudget.fromTimeout(5000);
  const observedBudgets: DeadlineBudget[] = [];
  const context = {
    repoRoot,
    session: {
      status() { return { state: "READY" }; },
      async workspaceSymbols(_query: string, _limit: number, budget: DeadlineBudget) {
        observedBudgets.push(budget);
        return {
          truncated: false,
          items: [{
            name: "DemoService",
            kind: 5,
            location: locationAt(5, 9)
          }]
        };
      },
      async symbolContext(_file: string, _line: number, _column: number, budget: DeadlineBudget) {
        observedBudgets.push(budget);
        return {
          hover: { contents: "DemoService" },
          definitions: [locationAt(5, 9)],
          implementations: [locationAt(7, 11)]
        };
      },
      async references(_file: string, _line: number, _column: number, _includeDeclaration: boolean, budget: DeadlineBudget) {
        observedBudgets.push(budget);
        return {
          items: [locationAt(5, 9), locationAt(7, 11)],
          totalReferences: 2,
          truncated: false
        };
      }
    }
  } as unknown as ToolContext;

  const request = { budget: requestBudget } as never;
  const symbolSummary = record(await javaSymbol(context, { operation: "query", backend: "jdt", query: "DemoService", semanticTimeoutMs: 3000, includeDeclaration: false, positionsPerFile: 3 }, request));
  const symbolCompact = record(await javaSymbol(context, z.object(symbolSchema).parse({ operation: "query", backend: "jdt", query: "DemoService", detail: "compact" }), request));
  const symbolDiagnostic = record(await javaSymbol(context, { operation: "query", backend: "jdt", query: "DemoService", semanticTimeoutMs: 3000, includeDeclaration: false, positionsPerFile: 3, detail: "diagnostic" }, request));
  const positionSummary = record(await javaSymbol(context, { operation: "position", file: "src/main/java/demo/DemoService.java", line: 5, column: 9, semanticTimeoutMs: 3000, includeDeclaration: false, positionsPerFile: 3 }, request));
  const positionCompact = record(await javaSymbol(context, z.object(symbolSchema).parse({ operation: "position", file: "src/main/java/demo/DemoService.java", line: 5, column: 9, detail: "compact" }), request));
  const referencesSummary = record(await javaSymbol(context, { operation: "references", file: "src/main/java/demo/DemoService.java", line: 5, column: 9, semanticTimeoutMs: 3000, includeDeclaration: false, positionsPerFile: 3 }, request));
  const referencesCompact = record(await javaSymbol(context, z.object(symbolSchema).parse({ operation: "references", file: "src/main/java/demo/DemoService.java", line: 5, column: 9, detail: "compact" }), request));
  const referencesDiagnostic = record(await javaSymbol(context, { operation: "references", file: "src/main/java/demo/DemoService.java", line: 5, column: 9, semanticTimeoutMs: 3000, includeDeclaration: false, positionsPerFile: 3, detail: "diagnostic" }, request));

  assert.equal(symbolNeedsJdt({ operation: "query", backend: "jdt", query: "DemoService", detail: "compact" }), true);
  assert.equal(symbolNeedsJdt({ operation: "position", detail: "compact" }), true);
  assert.equal(symbolNeedsJdt({ operation: "references", detail: "compact" }), true);
  assert.deepEqual(symbolCompact, symbolSummary);
  assert.deepEqual(positionCompact, positionSummary);
  assert.deepEqual(referencesCompact, referencesSummary);

  const symbolLocation = ((symbolSummary.items as Array<Record<string, unknown>>)[0]?.location) as Record<string, unknown>;
  const diagnosticLocation = ((symbolDiagnostic.items as Array<Record<string, unknown>>)[0]?.location) as Record<string, unknown>;
  const firstPosition = (((referencesSummary.groups as Array<Record<string, unknown>>)[0]?.files as Array<Record<string, unknown>>)[0]?.positions as Array<Record<string, unknown>>)[0];
  const firstDiagnosticPosition = (((referencesDiagnostic.groups as Array<Record<string, unknown>>)[0]?.files as Array<Record<string, unknown>>)[0]?.positions as Array<Record<string, unknown>>)[0];

  assert.equal(symbolLocation.path, "src/main/java/demo/DemoService.java");
  assert.equal(Object.hasOwn(symbolLocation, "uri"), false);
  assert.equal(Object.hasOwn(symbolLocation, "range"), false);
  assert.equal(Object.hasOwn(diagnosticLocation, "uri"), true);
  assert.equal(Object.hasOwn(diagnosticLocation, "range"), true);
  assert.equal(symbolSummary.externalSymbolsSuppressed, 0);
  assert.equal(positionSummary.externalDefinitionsSuppressed, 0);
  assert.equal(positionSummary.externalImplementationsSuppressed, 0);
  assert.equal(referencesSummary.externalReferencesSuppressed, 0);
  assert.equal(referencesSummary.truncated, false);
  assert.equal(positionSummary.file, "src/main/java/demo/DemoService.java");
  assert.equal(referencesSummary.matchedReferences, 2);
  assert.equal(referencesSummary.returnedReferences, 2);
  assert.equal(Object.hasOwn(firstPosition, "range"), false);
  assert.equal(Object.hasOwn(firstDiagnosticPosition, "range"), true);
  assert.equal(observedBudgets.length, 8);
  assert.equal(observedBudgets.every(budget => budget === requestBudget), true, "every java_symbol operation must consume one immutable request budget");
});

test("semantic tools never emit locations from outside the repository", async () => {
  const externalUri = pathToFileURL(path.join(tmpdir(), "dependency", "Library.java")).toString();
  const jarUri = pathToFileURL(path.join(homedir(), ".m2", "repository", "org", "example", "Lib.java")).toString();
  const jdkUri = pathToFileURL("/Library/Java/JavaVirtualMachines/temurin-21.jdk/Contents/Home/lib/src/String.java").toString();
  const external = (uri: string) => ({
    uri,
    range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } }
  });

  const context = {
    repoRoot,
    session: {
      status() { return { state: "READY" }; },
      async workspaceSymbols() {
        return {
          truncated: false,
          items: [
            { name: "Library", kind: 5, location: external(jarUri) },
            { name: "DemoService", kind: 5, location: locationAt(5, 9) }
          ]
        };
      },
      async symbolContext() {
        return {
          hover: { contents: "DemoService" },
          definitions: [external(jarUri), locationAt(5, 9)],
          implementations: [external(jdkUri)]
        };
      },
      async references() {
        return {
          items: [external(externalUri), locationAt(5, 9), external(jdkUri)],
          totalReferences: 3,
          truncated: false
        };
      }
    }
  } as unknown as ToolContext;

  const results = [
    record(await javaSymbol(context, { operation: "query", backend: "jdt", query: "Library", semanticTimeoutMs: 3000, includeDeclaration: false, positionsPerFile: 3 })),
    record(await javaSymbol(context, { operation: "query", backend: "jdt", query: "Library", semanticTimeoutMs: 3000, includeDeclaration: false, positionsPerFile: 3, detail: "diagnostic" })),
    record(await javaSymbol(context, { operation: "position", file: "src/main/java/demo/DemoService.java", line: 5, column: 9, semanticTimeoutMs: 3000, includeDeclaration: false, positionsPerFile: 3 })),
    record(await javaSymbol(context, { operation: "position", file: "src/main/java/demo/DemoService.java", line: 5, column: 9, semanticTimeoutMs: 3000, includeDeclaration: false, positionsPerFile: 3, detail: "diagnostic" })),
    record(await javaSymbol(context, { operation: "references", file: "src/main/java/demo/DemoService.java", line: 5, column: 9, semanticTimeoutMs: 3000, includeDeclaration: false, positionsPerFile: 3 })),
    record(await javaSymbol(context, { operation: "references", file: "src/main/java/demo/DemoService.java", line: 5, column: 9, semanticTimeoutMs: 3000, includeDeclaration: false, positionsPerFile: 3, detail: "diagnostic" }))
  ];

  for (const result of results) {
    const serialized = JSON.stringify(result);
    assert.equal(serialized.includes(tmpdir()), false, "no temp-dir path leaks");
    assert.equal(serialized.includes(".m2/repository"), false, "no Maven jar source leaks");
    assert.equal(serialized.includes("Library/Java/JavaVirtualMachines"), false, "no JDK source leaks");
  }

  const symbolQuery = results[0];
  assert.deepEqual(
    (symbolQuery.items as Array<Record<string, unknown>>).map(item => item.name),
    ["DemoService"],
    "a symbol whose only location is outside the repo is dropped"
  );
  assert.equal(symbolQuery.externalSymbolsSuppressed, 1);

  const positionResult = results[2];
  assert.equal((positionResult.definitions as unknown[]).length, 1);
  assert.equal(positionResult.externalDefinitionsSuppressed, 1);
  assert.equal((positionResult.implementations as unknown[]).length, 0);
  assert.equal(positionResult.externalImplementationsSuppressed, 1);

  const referencesResult = results[4];
  assert.equal(referencesResult.totalReferences, 3, "the raw JDT total is still reported");
  assert.equal(referencesResult.matchedReferences, 1);
  assert.equal(referencesResult.externalReferencesSuppressed, 2);
});

test("java_symbol operation=references sets positionsTruncated and top-level truncated on positionsPerFile boundary", async () => {
  const otherFile = path.join(repoRoot, "src", "main", "java", "demo", "OtherService.java");
  const otherUri = pathToFileURL(otherFile).toString();
  const otherLocationAt = (line: number, column: number) => ({
    uri: otherUri,
    range: {
      start: { line: line - 1, character: column - 1 },
      end: { line: line - 1, character: column + 3 }
    }
  });
  let returnedItems: Array<ReturnType<typeof locationAt>> = [];
  const context = {
    repoRoot,
    session: {
      status() { return { state: "READY" }; },
      async references() {
        return {
          items: returnedItems,
          totalReferences: returnedItems.length,
          truncated: false
        };
      }
    }
  } as never;

  // Empty
  returnedItems = [];
  const empty = record(await javaSymbol(context, { operation: "references", file: "src/main/java/demo/DemoService.java", line: 5, column: 9, semanticTimeoutMs: 3000, includeDeclaration: false, positionsPerFile: 3 }));
  assert.equal(empty.truncated, false);
  assert.deepEqual(empty.groups, []);

  // Exact limit (3 references in one file with positionsPerFile=3): not truncated
  returnedItems = [locationAt(5, 9), locationAt(7, 9), locationAt(9, 9)];
  const atLimit = record(await javaSymbol(context, { operation: "references", file: "src/main/java/demo/DemoService.java", line: 5, column: 9, semanticTimeoutMs: 3000, includeDeclaration: false, positionsPerFile: 3 }));
  assert.equal(atLimit.truncated, false);
  const atLimitFile = ((atLimit.groups as Array<Record<string, unknown>>)[0]?.files as Array<Record<string, unknown>>)[0];
  assert.equal(atLimitFile?.referenceCount, 3);
  assert.equal((atLimitFile?.positions as unknown[]).length, 3);
  assert.equal(Object.hasOwn(atLimitFile ?? {}, "positionsTruncated"), false);

  // Limit + 1 (4 references in DemoService.java, 2 in OtherService.java with positionsPerFile=3)
  returnedItems = [locationAt(5, 9), locationAt(7, 9), locationAt(9, 9), locationAt(11, 9), otherLocationAt(3, 5), otherLocationAt(4, 5)];
  const overLimit = record(await javaSymbol(context, { operation: "references", file: "src/main/java/demo/DemoService.java", line: 5, column: 9, semanticTimeoutMs: 3000, includeDeclaration: false, positionsPerFile: 3 }));
  assert.equal(overLimit.truncated, true);
  const files = ((overLimit.groups as Array<Record<string, unknown>>)[0]?.files as Array<Record<string, unknown>>);
  const capped = files.find(f => f.path === "src/main/java/demo/DemoService.java");
  const uncapped = files.find(f => f.path === "src/main/java/demo/OtherService.java");
  assert.equal(capped?.referenceCount, 4);
  assert.equal((capped?.positions as unknown[]).length, 3);
  assert.equal(capped?.positionsTruncated, true);
  assert.equal(uncapped?.referenceCount, 2);
  assert.equal((uncapped?.positions as unknown[]).length, 2);
  assert.equal(Object.hasOwn(uncapped ?? {}, "positionsTruncated"), false);
});

class NoLspSession {
  cacheStatus(): { invalidations: number; entries: number; hits: number; misses: number } {
    return { invalidations: 0, entries: 0, hits: 0, misses: 0 };
  }

  status(): { started: boolean; progress: { active: number }; generatedCode: { lombok: { detected: false } } } {
    return { started: false, progress: { active: 0 }, generatedCode: { lombok: { detected: false } } };
  }

  drainPhaseMetrics(): Record<string, number> {
    return {};
  }
}

class EmptyRgRunner extends RgRunner {
  override async run(_query: RgQuery, _budget: DeadlineBudget): Promise<SearchResult> {
    return { files: [], completion: "COMPLETE", rawBytes: 0, totalMatches: 0, elapsedMs: 0 };
  }
}

async function waitForCompleteIndex(index: RouterJavaIndex): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if ((await index.routerStatus()).coverage === "complete") return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.fail("fixture JavaIndex did not reach complete coverage within 2 seconds");
}

test("java_impact standard output matches the ImpactResultV6 contract - present/absent fields per architecture V3.1 §15", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "impact-shape-"));
  const sourceDir = path.join(root, "src", "main", "java", "demo");
  const serviceFile = path.join(sourceDir, "DemoService.java");
  const repositoryFile = path.join(sourceDir, "DemoRepository.java");
  const index = localRouterIndex(root, path.join(root, ".cache"));
  try {
    await mkdir(sourceDir, { recursive: true });
    await writeFile(path.join(root, "pom.xml"), "<project></project>\n");
    await writeFile(repositoryFile, [
      "package demo;",
      "",
      "public class DemoRepository {",
      "  public String findById(String id) {",
      "    return id;",
      "  }",
      "}",
      ""
    ].join("\n"));
    await writeFile(serviceFile, [
      "package demo;",
      "",
      "public class DemoService {",
      "  private final DemoRepository repository = new DemoRepository();",
      "",
      "  public String process(String id) {",
      "    return repository.findById(id);",
      "  }",
      "}",
      ""
    ].join("\n"));
    await index.open(0);
    await index.reconcile(0);
    await waitForCompleteIndex(index);

    const session = new NoLspSession();
    const router = new AgentRouter(root, session as never, index, undefined, undefined, new EmptyRgRunner());
    const indexView = { state: "FRESH", snapshotId: "test-snapshot" };
    const context = { repoRoot: root, session, router, indexView } as unknown as ToolContext;

    const impactArgs = {
      anchors: [{ file: serviceFile, line: 6, column: 21 }],
      mode: "balanced" as const,
      profile: "auto" as const,
      semanticPolicy: "fast" as const,
      testReadMode: "defer" as const,
      focusModules: [],
      excludeModules: [],
      taskKeywords: [],
      crossModulePolicy: "auto" as const
    };

    const standard = record(await javaImpact(context, { ...impactArgs, verbosity: "standard" }));
    const summaryDetail = record(await javaImpact(context, { ...impactArgs, detail: "summary" }));
    const compact = record(await javaImpact(context, { ...impactArgs, verbosity: "compact" }));
    const compactDetail = record(await javaImpact(context, { ...impactArgs, detail: "compact" }));
    const diagnostic = record(await javaImpact(context, { ...impactArgs, verbosity: "diagnostic" }));
    const diagnosticDetail = record(await javaImpact(context, { ...impactArgs, detail: "diagnostic" }));

    assert.deepEqual(summaryDetail.contexts, standard.contexts);
    assert.deepEqual(summaryDetail.unresolved, standard.unresolved);
    assert.deepEqual(compactDetail.contexts, compact.contexts);
    assert.equal(compactDetail.omittedContexts, compact.omittedContexts);
    assert.deepEqual(diagnosticDetail.files, diagnostic.files);
    assert.equal(JSON.stringify(standard).includes("Nacos"), false, "standard output must never leak Nacos text");
    assert.equal(JSON.stringify(summaryDetail).includes("Nacos"), false, "summary output must never leak Nacos text");
    assert.ok((summaryDetail.unresolved as string[]).includes("Check rg/runtime evidence for wiring and DB/config."));

    for (const key of ["version", "target", "contexts", "unresolved", "cost"]) {
      assert.equal(Object.hasOwn(standard, key), true, `standard output must carry top-level "${key}"`);
    }
    assert.equal(standard.version, 1);
    assert.equal(Object.hasOwn(standard, "files"), false, "compact wire drops files[]");
    assert.equal(Object.hasOwn(standard, "readPlan"), false, "compact wire drops readPlan[]");
    assert.equal(Object.hasOwn(standard, "options"), false, "v5's top-level options is retired in V6");
    assert.equal(Object.hasOwn(standard, "counts"), false, "v5's top-level counts is retired in V6");
    assert.equal(Object.hasOwn(standard, "rgSummary"), false, "v5's top-level rgSummary is retired in V6");
    assert.equal(Object.hasOwn(standard, "suppressed"), false, "v5's top-level suppressed is retired in V6");

    const files = standard.contexts as Array<Record<string, unknown>>;
    assert.ok(files.length > 0, "the fixture's direct field-receiver call must produce at least one candidate, or the absence assertions below are untested");
    assert.ok(files.some(file => (file.proof as string[]).includes("CALLS")), "standard proof uses the original provider reason");
    assert.equal(Object.hasOwn(standard, "omittedContexts"), false);
    assert.deepEqual(standard.indexView, indexView);
    assert.deepEqual(diagnostic.indexView, indexView);
    assert.deepEqual(compact.indexView, { state: "FRESH" });
    assert.equal(compact.omittedContexts, files.length - (compact.contexts as unknown[]).length);
    for (const file of files) {
      assert.equal(Object.hasOwn(file, "score"), false);
      assert.equal(Object.hasOwn(file, "scoreBreakdown"), false);
      assert.equal(Object.hasOwn(file, "reasons"), false);
      assert.equal(Object.hasOwn(file, "verifiedBy"), false);
      assert.equal(Object.hasOwn(file, "absolutePath"), false);
      assert.equal(Object.hasOwn(file, "id"), false);
    }
    const standardMetrics = (standard.metrics ?? {}) as Record<string, unknown>;
    assert.equal(Object.hasOwn(standardMetrics, "phaseMs"), false);
    assert.equal(Object.hasOwn(standardMetrics, "cache"), false);

    const serializedStandard = JSON.stringify(standard);
    assert.equal(serializedStandard.includes(root), false, "standard output must never leak the repo's absolute filesystem path");
    assert.equal(serializedStandard.includes(".m2/repository"), false, "no Maven jar cache path leaks");
    assert.equal(serializedStandard.includes("JavaVirtualMachines"), false, "no JDK source path leaks");

    // Diagnostic mode is additive on top of the same base contract, not a
    // different shape - the file-level provider attribution reappears, but
    // the top-level V6 fields are unchanged.
    const diagnosticFiles = diagnostic.files as Array<Record<string, unknown>>;
    assert.ok(diagnosticFiles.some(file => Object.hasOwn(file, "reasons")), "diagnostic mode must expose provider attribution the standard mode hides");
    assert.equal(Object.hasOwn((diagnostic.metrics as { readPlan: object }).readPlan, "compactPositionGaps"), false);
  } finally {
    await index.close();
    await rm(root, { recursive: true, force: true });
  }
});

function locationAt(line: number, column: number) {
  return {
    uri: sourceUri,
    range: {
      start: { line: line - 1, character: column - 1 },
      end: { line: line - 1, character: column + 3 }
    }
  };
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Expected object result.");
  }
  return value as Record<string, unknown>;
}

function sessionStatus(started: boolean) {
  return {
    repoRoot,
    dataDir: "/tmp/demo/.jdtls",
    logFile: "/tmp/demo/jdtls.log",
    jdtlsBin: "/opt/homebrew/bin/jdtls",
    state: started ? "READY" : "NEW",
    started,
    restartBackoff: { consecutiveFailures: 0, blockedUntilExplicitReset: false },
    pid: started ? 1234 : undefined,
    knownDiagnostics: 0,
    openDocuments: 0,
    startedAt: started ? "2026-07-01T00:00:00.000Z" : undefined,
    cache: {
      enabled: true,
      entries: 1,
      hits: 2,
      misses: 3,
      invalidations: 0
    },
    buildSystem: "maven",
    projectJdk: {
      requiredMajor: 21,
      primarySource: "maven",
      allSources: ["maven"],
      status: "resolved",
      candidates: ["21:/Library/Java/JavaVirtualMachines/jdk-21.jdk/Contents/Home"],
      notes: []
    },
    generatedCode: {
      lombok: {
        detected: false,
        agentEnabled: false,
        status: "not-detected"
      },
      annotationProcessing: {
        detectedProcessors: [],
        enabled: false,
        source: "not-detected"
      },
      generatedCodeSemantics: "not-detected"
    },
    progress: {
      active: 0,
      activeMessages: []
    }
  };
}

test("java_symbol operation=outline: the public wire is the documented envelope within 4096 bytes", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "outline-shape-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const relativePath = "src/main/java/com/example/billing/settlement/OrderSettlementService.java";
  const methodCount = 60;
  const generic = "java.util.Map<java.lang.String, java.util.List<com.example.billing.settlement.SettlementLine>>";
  const source = ["package com.example.billing.settlement;", "", "public class OrderSettlementService {",
    ...Array.from({ length: methodCount }, (_, i) => `    void settle${i}(${generic} lines, long id) {}`), "}", ""].join("\n");
  await mkdir(path.join(root, path.dirname(relativePath)), { recursive: true });
  await writeFile(path.join(root, relativePath), source, "utf8");
  const range = (start: number, end: number, column = 5) => ({ start: { line: start, column }, end: { line: end, column: 2 } });
  const owner = "com.example.billing.settlement.OrderSettlementService";
  const bundle = {
    file: { fileId: "f", relativePath, sourceRoot: "src/main/java", module: "", sourceSet: "main", packageName: "com.example.billing.settlement",
      imports: [], topLevelTypeIds: [], allTypeIds: [], contentHash: createHash("sha256").update(source).digest("hex"), size: source.length,
      parseState: "COMPLETE", parseErrorCount: 0, generation: 4 },
    types: [{ typeId: `type:v2:${owner}`, simpleName: "OrderSettlementService", kind: "class", fileId: "f", range: range(3, methodCount + 4, 1),
      nameRange: range(3, 3, 14), modifiers: [], annotations: [], typeParameters: [], extends: [], implements: [], permits: [], fieldIds: [], methodIds: [], confidence: 1 }],
    fields: [],
    methods: Array.from({ length: methodCount }, (_, i) => ({ methodId: `method:v3:${relativePath}#${owner}#settle${i}(java.util.Map,long)`, name: `settle${i}`,
      constructor: false, range: range(4 + i, 4 + i), nameRange: range(4 + i, 4 + i, 10),
      parameters: [{ type: { text: generic }, varargs: false }, { type: { text: "long" }, varargs: false }] })),
    edges: []
  };
  const status = { state: "READY", indexedGeneration: 4, files: 1, types: 1, methods: methodCount, edges: 0, snapshotBytes: 0, pendingForeground: 0, pendingBackground: 0,
    coverage: [{ root: "src/main/java", generation: 4, state: "COMPLETE", discoveredFiles: 1, indexedFiles: 1, failedFiles: 0, recoveredFiles: 0, extractorVersion: "x" }],
    resourceCoverage: [] };
  const indexView = { state: "FRESH", workspaceId: "workspace-outline-shape", snapshotId: "snapshot-outline-shape", bindingVersion: 3, coveredThroughSeq: 3 };
  const context = {
    repoRoot: root,
    session: { status() { throw new Error("outline must not consult JDT"); } },
    javaIndexClient: { queryFiles: async () => [bundle], status: async () => status },
    indexView
  } as unknown as ToolContext;
  const request = { budget: DeadlineBudget.fromTimeout(5000) };
  const allowedEntryKeys = new Set(["kind", "name", "signature", "signatureOmitted", "startLine", "endLine", "selection", "stability", "symbolId", "evidenceHandle", "containsNearLine"]);
  for (const call of [
    { operation: "outline", file: relativePath },
    { operation: "outline", file: relativePath, nearLine: methodCount + 3, limit: 20, detail: "summary" as const },
    { operation: "outline", file: relativePath, nearLine: 30, limit: 20, detail: "diagnostic" as const },
    { operation: "outline", file: relativePath, limit: 1, detail: "diagnostic" as const }
  ]) {
    const out = record(await javaSymbol(context, call as unknown as Parameters<typeof javaSymbol>[1], request));
    const wire = JSON.stringify(out);
    assert.ok(Buffer.byteLength(wire, "utf8") <= 4096, `outline wire ${Buffer.byteLength(wire, "utf8")} B exceeds 4096 for ${JSON.stringify(call)}`);
    const envelope = ["contentHash", "entries", "generation", "indexView", "omittedSymbols", "reasons", "relativePath", "schemaVersion", "scopeState"];
    if (call.detail === "diagnostic") assert.deepEqual(Object.keys(out).sort(), [...envelope, "diagnostic"].sort());
    else assert.deepEqual(Object.keys(out).sort(), envelope);
    assert.equal(out.schemaVersion, "java-outline/v1");
    assert.equal(out.relativePath, relativePath);
    assert.equal(out.generation, 4);
    assert.deepEqual(
      out.indexView,
      call.detail === undefined ? { state: indexView.state, workspaceId: indexView.workspaceId } : indexView
    );
    assert.equal(wire.includes("declarationKey"), false);
    assert.equal(/"(?:type:v2|method:v3|field):/.test(wire), false, "no raw declaration key on the wire");
    const entries = out.entries as Array<Record<string, unknown>>;
    assert.ok(entries.length > 0);
    assert.equal(Number(out.omittedSymbols) + entries.length, methodCount + 1, "every declaration is either listed or counted as omitted");
    if (call.detail === "diagnostic") {
      assert.ok(call.limit !== undefined);
      const diagnostic = record(out.diagnostic);
      assert.ok(typeof diagnostic.elapsedMs === "number" && Number.isFinite(diagnostic.elapsedMs) && diagnostic.elapsedMs >= 0);
      assert.deepEqual(diagnostic.omissions, {
        limitEntries: methodCount + 1 - call.limit,
        wireEntries: call.limit - entries.length,
        wireSignatures: entries.filter(entry => entry.signatureOmitted === true).length
      });
      assert.deepEqual(Object.keys(diagnostic).sort(), ["elapsedMs", "omissions"]);
      if (call.limit === 1) assert.deepEqual(out.reasons, [], "limit omission does not mark scope partial");
      else assert.ok((out.reasons as string[]).includes("SOURCE_BUDGET"));
    }
    for (const entry of entries) {
      assert.deepEqual(Object.keys(entry).filter(key => !allowedEntryKeys.has(key)), []);
      assert.equal(entry.stability, "STABLE");
      assert.ok(String(entry.symbolId).startsWith("jsym:mac1:workspace-outline-shape:"));
      assert.ok(entry.signature !== undefined || entry.signatureOmitted === true);
    }
    if (out.scopeState !== "READY") assert.ok((out.reasons as string[]).includes("SOURCE_BUDGET"), "only the wire fit may make this complete file PARTIAL");
    if ("nearLine" in call) assert.ok(entries.some(entry => entry.containsNearLine === true), "the declaration containing nearLine survives the wire fit");
  }
});
