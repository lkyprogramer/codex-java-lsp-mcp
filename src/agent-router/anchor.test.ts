import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import type { JavaSourceFacts } from "./router-facts.js";
import { JavaIntelligenceError } from "../runtime/intelligence-error.js";
import { resolveAnchor } from "./anchor.js";

const range = { start: { line: 1, column: 1 }, end: { line: 1, column: 20 } };

test("anchor foreground warmup prioritizes a referenced interface over an earlier unrelated import", async t => {
  const repoRoot = mkdtempSync(path.join(tmpdir(), "anchor-foreground-priority-"));
  const anchorFile = path.join(repoRoot, "src/main/java/demo/Controller.java");
  mkdirSync(path.dirname(anchorFile), { recursive: true });
  writeFileSync(anchorFile, "package demo; class Controller {}\n");
  const implementerLookups: string[] = [];
  const definitionLookups: string[][] = [];
  const refreshPriorities: unknown[] = [];
  const definitions = [
    interfaceFacts(repoRoot, "demo.UnrelatedPort"),
    interfaceFacts(repoRoot, "demo.RelatedPort")
  ];
  const javaIndex = {
    async ensureFresh(_files: string[], _generation: number, options?: unknown) { refreshPriorities.push(options); },
    async queryAnchor() {
      return {
        file: {
          fileId: "file:src/main/java/demo/Controller.java",
          relativePath: "src/main/java/demo/Controller.java",
          sourceRoot: "src/main/java",
          module: ".",
          sourceSet: "main",
          packageName: "demo",
          imports: [
            { qualifiedName: "demo.UnrelatedPort", wildcard: false, static: false, range },
            { qualifiedName: "demo.RelatedPort", wildcard: false, static: false, range },
            { qualifiedName: "demo.Constants.VALUE", wildcard: false, static: true, range },
            { qualifiedName: "demo.extra.*", wildcard: true, static: false, range }
          ],
          topLevelTypeIds: ["type:demo.Controller"],
          allTypeIds: ["type:demo.Controller"],
          contentHash: "hash",
          size: 1,
          parseState: "COMPLETE",
          parseErrorCount: 0,
          generation: 1
        },
        symbolId: "type:demo.Controller",
        symbolKind: "TYPE",
        symbolName: "Controller",
        range,
        type: {
          typeId: "type:demo.Controller",
          fqn: "demo.Controller",
          simpleName: "Controller",
          kind: "class",
          fileId: "file:src/main/java/demo/Controller.java",
          range,
          modifiers: [],
          annotations: [],
          typeParameters: [],
          extends: [],
          implements: [{
            text: "RelatedPort",
            simpleName: "RelatedPort",
            qualifiedName: "demo.RelatedPort",
            typeArguments: [],
            arrayDepth: 0,
            resolution: { state: "RESOLVED_REPO", typeId: "type:demo.RelatedPort", strategy: "EXPLICIT_IMPORT" }
          }],
          permits: [],
          fieldIds: [],
          methodIds: [],
          confidence: 1
        },
        coverage: "BUILDING",
        confidence: 1
      };
    },
    async findTypeDefinitions(names: readonly string[]) { definitionLookups.push([...names]); return definitions; },
    async findImplementers(typeName: string) { implementerLookups.push(typeName); return []; }
  };

  const request = {
    repoRoot,
    javaIndex: javaIndex as never,
    input: { file: anchorFile, line: 1, column: 22 },
    requested: "auto" as const,
    id: "A1",
    primary: true,
    generation: 1
  };
  const anchor = await resolveAnchor(request);
  await resolveAnchor({ ...request, id: "A2" });

  assert.equal(anchor.className, "Controller");
  assert.deepEqual(refreshPriorities, [{ priority: "ACTIVE_ANCHOR" }, undefined]);
  assert.deepEqual(definitionLookups, [["demo.UnrelatedPort", "demo.RelatedPort"], ["demo.UnrelatedPort", "demo.RelatedPort"]]);
  assert.deepEqual(implementerLookups, ["demo.RelatedPort", "demo.RelatedPort"]);

  await t.test("cancelled anchor refresh stops the request", async t => {
    const terminal = new JavaIntelligenceError("CANCELLED", "cancelled during refresh");
    t.mock.method(javaIndex, "ensureFresh", async () => { throw terminal; });
    await assert.rejects(resolveAnchor(request), error => error === terminal);
  });
  await t.test("an expired implementer lookup stops foreground warmup", async t => {
    const terminal = new JavaIntelligenceError("DEADLINE_EXCEEDED", "deadline during warmup");
    t.mock.method(javaIndex, "findImplementers", async () => { throw terminal; });
    await assert.rejects(resolveAnchor(request), error => error === terminal);
  });
  await t.test("cold NOT_READY index errors are rethrown instead of degrading to fallback facts", async t => {
    const notReady = new JavaIntelligenceError("INDEX_PARTIAL", "NOT_READY: no verified snapshot for this workspace");
    t.mock.method(javaIndex, "queryAnchor", async () => { throw notReady; });
    await assert.rejects(resolveAnchor(request), error => error === notReady);

    const buildingPartial = new JavaIntelligenceError("INDEX_PARTIAL", "snapshot build in progress");
    t.mock.method(javaIndex, "queryAnchor", async () => { throw buildingPartial; });
    await assert.rejects(resolveAnchor({ ...request, indexNotReady: true }), error => error === buildingPartial);
  });
  await t.test("per-file misses after a snapshot is ready still degrade to fallback facts", async () => {
    const readyIndex = {
      ...javaIndex,
      localRouterStatus() { return { coverage: "complete", javaIndex: { state: "READY" } }; },
      async queryAnchor() { throw new Error("file not in snapshot"); }
    };
    const degraded = await resolveAnchor({ ...request, javaIndex: readyIndex as never, indexNotReady: false });
    assert.equal(degraded.factSource, "fallback");
    assert.equal(degraded.symbolName, "Controller");
  });
});

function interfaceFacts(repoRoot: string, qualifiedName: string): JavaSourceFacts {
  const typeName = qualifiedName.slice(qualifiedName.lastIndexOf(".") + 1);
  return {
    absolutePath: path.join(repoRoot, `src/main/java/demo/${typeName}.java`),
    path: `src/main/java/demo/${typeName}.java`,
    module: ".",
    sourceSet: "main",
    typeName,
    qualifiedName,
    typeId: `type:${qualifiedName}`,
    kind: "interface",
    implementsTypes: [],
    referencedTypes: [],
    imports: [],
    wildcardImports: [],
    annotations: [],
    methods: [],
    factSource: "javaIndex"
  };
}
