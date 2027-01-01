import assert from "node:assert/strict";
import test from "node:test";
import path from "node:path";
import { tmpdir } from "node:os";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { javaImpact } from "./impact.js";
import { javaSymbol } from "./symbol.js";
import type { ToolContext } from "./context.js";
import { AgentRouter } from "../agent-router/index.js";

import { localRouterIndex } from "../java-index/local-index.js";
import { RouterJavaIndex } from "../agent-router/java-index-router.js";
import { RgRunner } from "../search/rg-runner.js";
import type { RgQuery, SearchResult } from "../search/search-types.js";
import { DeadlineBudget } from "../runtime/deadline-budget.js";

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

    const router = new AgentRouter(root, index, undefined, undefined, new EmptyRgRunner());
    const indexView = { state: "FRESH" as const, snapshotId: "test-snapshot" };
    const context: ToolContext = { repoRoot: root, router, javaIndex: index, indexView };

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

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Expected object result.");
  }
  return value as Record<string, unknown>;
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
