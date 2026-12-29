// input: Router candidates carrying static Java-index evidence.
// output: Protected read-plan paths for direct and persisted implementations.
// pos: Task 22 regression coverage for must-read implementation evidence.
import assert from "node:assert/strict";
import test from "node:test";
import { buildReadPlan, protectedReadPlanPaths } from "./read-plan.js";
import type { CandidateFile } from "../agent-types.js";
import type { IndexedReadRangeRequest } from "../java-index/index-types.js";
import { callerPositionsByPath, locateReadPlanCandidates } from "./retrieval/candidate-positions.js";
import { JavaIntelligenceError } from "../runtime/intelligence-error.js";
import { buildImpactDetail, withTelemetryRequestScope } from "../telemetry/impact-telemetry.js";

function candidate(overrides: Partial<CandidateFile>): CandidateFile {
  return {
    absolutePath: "/repo/src/main/java/demo/GatewayImpl.java",
    path: "src/main/java/demo/GatewayImpl.java",
    score: 100,
    matchCount: 1,
    positions: [{ line: 1, column: 1 }],
    categories: ["semantic"],
    reasons: [],
    ...overrides
  };
}

test("protected read plan retains exact structural evidence without turning a generic type reference into core", () => {
  const direct = candidate({
    absolutePath: "/repo/src/main/java/demo/Command.java",
    reasons: ["typeReference"],
    verifiedBy: ["typeReference"]
  });
  const implementation = candidate({
    reasons: ["TYPE_SYMMETRIC"],
    verifiedBy: ["TYPE_SYMMETRIC"],
    scoreBreakdown: [{ id: "finalize.type-relation", source: "finalize", delta: 95, reason: "declared parent" }]
  });
  const directImplementation = candidate({
    absolutePath: "/repo/src/main/java/demo/GatewayAdapter.java",
    reasons: ["typeGraph:implementation-lookup"],
    verifiedBy: ["typeGraph"],
    scoreBreakdown: [{ id: "finalize.type-relation", source: "finalize", delta: 95, reason: "implements anchor" }]
  });
  const directMethodType = candidate({
    absolutePath: "/repo/src/main/java/demo/CommandInput.java",
    reasons: ["typeReference"],
    verifiedBy: ["typeReference"],
    scoreBreakdown: [{ id: "finalize.method-relation", source: "finalize", delta: 160, reason: "method parameter" }]
  });
  const deferredTestReference = candidate({
    absolutePath: "/repo/src/test/java/demo/GatewayAdapterTest.java",
    sourceSet: "test",
    reasons: ["typeReference"],
    verifiedBy: ["typeReference"]
  });
  const concreteSubtype = candidate({
    absolutePath: "/repo/src/main/java/demo/ConcreteSubtype.java",
    reasons: ["typeGraph"],
    verifiedBy: ["typeGraph"]
  });

  const protectedPaths = protectedReadPlanPaths([
    direct,
    implementation,
    directImplementation,
    directMethodType,
    deferredTestReference,
    concreteSubtype
  ]);

  assert.deepEqual(protectedPaths, new Set([
    implementation.absolutePath,
    directImplementation.absolutePath,
    directMethodType.absolutePath
  ]));
});

test("an indexed direct CALLS edge receives a core slot while an unlocated legacy CALLS edge does not", async () => {
  const anchor = candidate({
    absolutePath: "/repo/src/main/java/demo/OrderService.java",
    path: "src/main/java/demo/OrderService.java",
    categories: ["target"],
    reasons: ["target"],
    score: 1_000
  });
  const direct = candidate({
    absolutePath: "/repo/src/main/java/demo/OrderClient.java",
    path: "src/main/java/demo/OrderClient.java",
    reasons: ["CALLS"],
    score: 100,
    plannerEvidence: [{
      family: "STATIC_STRUCTURE",
      kind: "CALLS",
      sourceTarget: `A1:${anchor.absolutePath}->/repo/src/main/java/demo/OrderClient.java`,
      callDepth: 0,
      callOrigin: "anchor"
    }]
  });
  const unknownDepth = candidate({
    absolutePath: "/repo/src/main/java/demo/LegacyCall.java",
    path: "src/main/java/demo/LegacyCall.java",
    reasons: ["CALLS"],
    score: 900,
    plannerEvidence: [{
      family: "STATIC_STRUCTURE",
      kind: "CALLS",
      sourceTarget: `A1:${anchor.absolutePath}->/repo/src/main/java/demo/LegacyCall.java`
    }]
  });
  const files = [anchor, direct, unknownDepth];
  const result = await buildReadPlan({
    files,
    ids: new Map(files.map((file, index) => [file.absolutePath, `F${index + 1}`])),
    options: optionsFor(anchor, { mode: "minimal", readPlanMaxItems: 2 }),
    javaIndex: fixedRangeIndex()
  });

  assert.deepEqual(result.items.map(item => item.fileId), ["F1", "F2"]);
});

test("the read plan uses bounded exact caller positions only for existing candidates", async () => {
  const declaration = candidate({ categories: ["target"], reasons: ["target"] });
  const caller = candidate({ path: "src/main/java/demo/Caller.java", absolutePath: "/repo/src/main/java/demo/Caller.java" });
  const fallback = candidate({ path: "src/main/java/demo/Fallback.java", absolutePath: "/repo/src/main/java/demo/Fallback.java" });
  const files = [declaration, caller, fallback];
  const targetId = "method:demo.GatewayImpl#send(java.lang.String)";
  const otherId = "method:demo.GatewayImpl#send(int)";
  const lookupRequests: Array<{ id: string; limit: number; callSitesOnly: boolean | undefined }> = [];
  const rangeRequests: Array<{ file: string; positions: CandidateFile["positions"]; callerRanges?: unknown }> = [];
  const edge = (sourceFile: string, line: number, column: number) => ({
    kind: "CALLS", sourceFile, targetId, range: { start: { line, column }, end: { line, column: column + 3 } }
  });
  const positions = Array.from({ length: 9 }, (_, i) => ({ line: 104 + i, column: 19 + i }));
  const result = await buildReadPlan({
    files,
    ids: new Map(files.map((file, index) => [file.absolutePath, `F${index + 1}`])),
    options: optionsFor(declaration, { mode: "balanced" }),
    callerMethodIds: [targetId, targetId],
    javaIndex: {
      async queryCallers(id: string, limit: number, callSitesOnly?: boolean) {
        lookupRequests.push({ id, limit, callSitesOnly });
        return [
          edge(caller.path ?? "", 104, 19),
          ...positions.map(({ line, column }) => edge(caller.path ?? "", line, column)),
          { ...edge(fallback.path ?? "", 150, 3), kind: "METHOD_REFERENCE" },
          { ...edge(fallback.path ?? "", 151, 5), targetId: otherId },
          { ...edge(fallback.path ?? "", 152, 5), range: undefined },
          edge("src/main/java/demo/Unlisted.java", 900, 7)
        ];
      },
      async queryReadRanges(requests: typeof rangeRequests) {
        rangeRequests.push(...requests);
        return [];
      }
    } as never
  });

  assert.deepEqual(lookupRequests, [{ id: targetId, limit: 32, callSitesOnly: true }]);
  assert.deepEqual(rangeRequests, [
    { file: declaration.absolutePath, positions: declaration.positions },
    {
      file: caller.absolutePath, positions: positions.slice(0, 8),
      callerRanges: positions.slice(0, 8).map(({ line, column }) => edge(caller.path ?? "", line, column).range)
    },
    { file: fallback.absolutePath, positions: fallback.positions }
  ]);
  assert.deepEqual(caller.positions, [{ line: 1, column: 1 }]);
  assert.ok(!result.evidenceGaps.some(gap => gap.includes("Anchor lines 1 in") && gap.includes("Caller.java")));
});

test("only spare file and byte capacity can add one exact caller fragment", async () => {
  const declaration = candidate({ categories: ["target"], reasons: ["target"], score: 1_000 });
  const other = candidate({ path: "src/main/java/demo/Other.java", absolutePath: "/repo/src/main/java/demo/Other.java", score: 450 });
  const caller = candidate({ path: "src/main/java/demo/Caller.java", absolutePath: "/repo/src/main/java/demo/Caller.java", score: 90 });
  const deferred = candidate({
    path: "src/test/java/demo/CallerTest.java", absolutePath: "/repo/src/test/java/demo/CallerTest.java", score: 800, sourceSet: "test"
  });
  const files = [declaration, other, caller, deferred];
  const ids = new Map(files.map((file, index) => [file.absolutePath, `F${index + 1}`]));
  const targetId = "method:demo.GatewayImpl#send()";
  const callRange = { start: { line: 104, column: 19 }, end: { line: 106, column: 5 } };
  const fragment = {
    startLine: 104, endLine: 106, range: { start: { line: 104, column: 1 }, end: { line: 107, column: 1 } }, estimatedBytes: 40
  };
  const run = (maxItems: number, maxBytes: number, method: boolean) => buildReadPlan({
    files, ids,
    options: optionsFor(declaration, { mode: "balanced", readPlanMaxItems: maxItems, readPlanMaxBytes: maxBytes }),
    ...(method ? { callerMethodIds: [targetId] } : {}),
    javaIndex: {
      async queryCallers() {
        return [deferred, caller].map(file => ({ kind: "CALLS", sourceFile: file.path, targetId, range: callRange }));
      },
      async queryReadRanges(requests: Array<{ file: string; callerRanges?: typeof callRange[] }>) {
        return requests.map(({ file, callerRanges }) => ({
          file, ranges: [{ kind: "method", startLine: 1, endLine: 200, range: callRange,
            estimatedBytes: file === declaration.absolutePath || file === other.absolutePath ? 100 : 500 }],
          ...(callerRanges?.length ? { callerRanges: [fragment] } : {})
        }));
      }
    } as never
  });
  const baseline = await run(3, 240, false);
  const added = await run(3, 240, true);
  assert.deepEqual(added.items.slice(0, 2), baseline.items);
  assert.equal(added.items.length, 3);
  assert.equal(added.items[2]?.fileId, "F3");
  assert.deepEqual(added.items[2]?.ranges, [
    { startLine: 104, endLine: 106, estimatedBytes: 40, reason: "indexed caller lines" }
  ]);
  assert.deepEqual(added.selectedCoordinateRangesByPath.get(caller.absolutePath), [fragment.range]);
  assert.equal(added.totalBytes, 240);
  assert.ok(!added.evidenceGaps.some(gap => /Anchor lines 104 .*Caller\.java/.test(gap)));
  for (const [files, bytes] of [[2, 240], [3, 200], [3, 239]]) {
    const tight = await run(files, bytes, true);
    assert.deepEqual(tight.items, baseline.items);
    assert.equal(tight.totalBytes, 200);
  }
});

test("exact caller fragments displace weak file heads when the ranged shortlist and plan are full", async () => {
  const declaration = candidate({ categories: ["target"], reasons: ["target"], score: 1_000 });
  const fileNamed = (name: string, overrides: Partial<CandidateFile> = {}) => candidate({
    path: `src/main/java/demo/${name}.java`,
    absolutePath: `/repo/src/main/java/demo/${name}.java`,
    sourceSet: "main",
    ...overrides
  });
  const implementation = fileNamed("WriteRepository", {
    reasons: ["implementation"], score: 950, positions: [{ line: 20, column: 5 }]
  });
  const heads = Array.from({ length: 15 }, (_, i) => fileNamed(`Support${i}`, { score: 800 - i, reasons: [`package:${i}`] }));
  const exactCaller = fileNamed("OperationsMonitorWorkbookAdapter");
  const lowerConfidenceCaller = fileNamed("StudentProjectionExportApplicationService", { score: 400 });
  const wrongOverload = fileNamed("WrongOverload", { score: 500 });
  const deferredTest = fileNamed("CallerTest", { sourceSet: "test", score: 600 });
  const files = [declaration, implementation, ...heads, exactCaller, lowerConfidenceCaller, wrongOverload, deferredTest];
  const methodId = "method:demo.GatewayImpl#uploadSnapshot(java.lang.String)";
  const exactCall = { start: { line: 139, column: 27 }, end: { line: 141, column: 4 } };
  const pricedCall = {
    startLine: 139, endLine: 141, estimatedBytes: 78,
    range: { start: { line: 139, column: 1 }, end: { line: 142, column: 1 } }
  };
  const queryFiles: string[] = [];
  const ids = new Map(files.map((file, i) => [file.absolutePath, `F${i + 1}`]));
  const run = (pool: CandidateFile[], protectedPaths: Set<string>) => buildReadPlan({
    files: pool, ids, callerMethodIds: [methodId], protectedPaths,
    options: optionsFor(declaration, { mode: "minimal", readPlanMaxItems: 3, readPlanMaxBytes: 278 }),
    javaIndex: {
      async queryCallers() {
        return [
          { sourceFile: lowerConfidenceCaller.path, targetId: methodId, confidence: 0.7 },
          { sourceFile: wrongOverload.path, targetId: "method:demo.GatewayImpl#uploadSnapshot(int)", confidence: 0.99 },
          { sourceFile: deferredTest.path, targetId: methodId, confidence: 0.99 },
          { sourceFile: exactCaller.path, targetId: methodId, confidence: 0.9 }
        ].map(reference => ({ kind: "CALLS", range: exactCall, ...reference }));
      },
      async queryReadRanges(requests: IndexedReadRangeRequest[]) {
        queryFiles.push(...requests.map(request => request.file));
        return requests.map(({ file, callerRanges }) => {
          const head = heads.some(candidate => candidate.absolutePath === file);
          return {
            file,
            ranges: [{
              startLine: 1, endLine: head ? 23 : 200, kind: head ? "fallback" : "method",
              range: exactCall, estimatedBytes: callerRanges?.length ? 300 : head ? 78 : 100
            }],
            ...(callerRanges?.length ? { callerRanges: [pricedCall] } : {})
          };
        });
      }
    } as never
  });
  const result = await run(files, new Set());
  assert.ok(queryFiles.includes(exactCaller.absolutePath));
  assert.ok(queryFiles.includes(lowerConfidenceCaller.absolutePath));
  assert.equal(queryFiles.length, 12);
  assert.deepEqual(result.selectedPaths, [declaration.absolutePath, implementation.absolutePath, exactCaller.absolutePath]);
  assert.deepEqual(result.items[2]?.ranges, [{ startLine: 139, endLine: 141, estimatedBytes: 78, reason: "indexed caller lines" }]);
  assert.deepEqual(result.selectedCoordinateRangesByPath.get(exactCaller.absolutePath), [pricedCall.range]);
  assert.equal(result.totalBytes, 278);
  queryFiles.length = 0;
  const wired = files.map(file => heads.includes(file)
    ? { ...file, categories: ["framework"], reasons: ["SPRING_INJECTION"] } : file);
  const crowded = await run(wired, new Set(heads.map(file => file.absolutePath)));
  assert.equal(queryFiles.length, 12);
  assert.ok(queryFiles.includes(exactCaller.absolutePath), "protected framework candidates may fill the entire shortlist");
  assert.deepEqual(crowded.selectedPaths, result.selectedPaths, "a file-head fallback is weaker than the exact call, even on a wired class");
  assert.equal(crowded.totalBytes, 278);
  assert.ok(crowded.evidenceGaps.some(gap => gap.includes("shortlist capacity")));
});

test("explicit caller tasks keep the anchor and an already-covered caller while replacing signature-only context", async () => {
  const declaration = candidate({ categories: ["target"], reasons: ["target"], score: 1_000 });
  const fileNamed = (name: string, overrides: Partial<CandidateFile> = {}) => candidate({
    path: `src/main/java/demo/${name}.java`,
    absolutePath: `/repo/src/main/java/demo/${name}.java`,
    sourceSet: "main",
    ...overrides
  });
  const existing = fileNamed("ExistingCaller", { reasons: ["implementation"], score: 900 });
  const signatures = ["UploadOptions", "Descriptor"].map(name => fileNamed(name, {
    score: 700, positions: [{ line: 20, column: 1 }],
    plannerEvidence: [{ family: "STATIC_STRUCTURE", kind: "METHOD_RELATION", sourceTarget: `A1:${declaration.absolutePath}->${name}` }]
  }));
  const extra = [fileNamed("OperationsCaller"), fileNamed("StudentCaller")];
  const callers = [existing, ...extra];
  const files = [declaration, existing, ...signatures, ...extra];
  const targetId = "method:demo.GatewayImpl#uploadSnapshot(java.lang.String)";
  const callRange = { start: { line: 139, column: 27 }, end: { line: 141, column: 4 } };
  const fragment = {
    startLine: 139, endLine: 141, estimatedBytes: 40,
    range: { start: { line: 139, column: 1 }, end: { line: 142, column: 1 } }
  };
  const run = (taskKeywords: string[]) => buildReadPlan({
    files, callerMethodIds: [targetId],
    ids: new Map(files.map((file, i) => [file.absolutePath, `F${i + 1}`])),
    options: optionsFor(declaration, { mode: "minimal", readPlanMaxItems: 4, readPlanMaxBytes: 400, taskKeywords }),
    javaIndex: {
      async queryCallers() {
        return callers.map(file => ({ kind: "CALLS", sourceFile: file.path, targetId, range: callRange, confidence: 0.9 }));
      },
      async queryReadRanges(requests: IndexedReadRangeRequest[]) {
        return requests.map(({ file, callerRanges }) => ({
          file,
          ranges: [{
            startLine: 20, endLine: 150, kind: "method",
            range: { start: { line: 20, column: 1 }, end: { line: 151, column: 1 } },
            estimatedBytes: extra.some(candidate => candidate.absolutePath === file) ? 500 : 100
          }],
          ...(callerRanges?.length ? { callerRanges: [fragment] } : {})
        }));
      }
    } as never
  });
  const implementationTask = await run(["implementation"]);
  assert.deepEqual(implementationTask.selectedPaths, [declaration, existing, signatures[1], signatures[0]].map(file => file?.absolutePath));
  const callerTask = await run(["调用方"]);
  assert.deepEqual(new Set(callerTask.selectedPaths), new Set([declaration, ...callers].map(file => file.absolutePath)));
  assert.deepEqual(callerTask.items.slice(0, 2), implementationTask.items.slice(0, 2));
  assert.equal(callerTask.totalBytes, 280);
  assert.ok(callerTask.evidenceGapLedger.some(gap => gap.kind === "EVICTED" && gap.message.includes("Protected core")));
  existing.reasons = ["importGraph:reverse", "rg:java", "typeReference"];
  const narrow = await run(["调用方"]);
  assert.deepEqual(new Set(narrow.selectedPaths), new Set([declaration, ...callers].map(file => file.absolutePath)));
  assert.equal(narrow.totalBytes, 220, "an incidental importer needs the exact invocation, not the enclosing method");
  assert.deepEqual(narrow.selectedCoordinateRangesByPath.get(existing.absolutePath), [fragment.range]);
});

test("explicit caller tasks replace weak located context and recover every affordable call in a selected file", async () => {
  const anchor = candidate({ reasons: ["target"], score: 1000 });
  const named = (name: string, overrides: Partial<CandidateFile> = {}) => candidate({
    path: `src/main/java/demo/${name}.java`,
    absolutePath: `/repo/src/main/java/demo/${name}.java`,
    sourceSet: "main", ...overrides
  });
  const implementation = named("Implementation", { reasons: ["typeGraph:implementation-lookup"], score: 900 });
  const context = [0, 1, 2].map(i => named(`Context${i}`, {
    score: 800 - i, reasons: ["typeReference"], positions: [{ line: 60, column: 1 }]
  }));
  const selectedCaller = named("SelectedCaller", { score: 950 });
  const omittedCaller = named("OmittedCaller", { score: 20 });
  const files = [anchor, implementation, ...context, selectedCaller, omittedCaller];
  const targetId = "method:demo.GatewayImpl#uploadSnapshot()";
  const call = (line: number) => ({
    startLine: line, endLine: line + 1, estimatedBytes: 113,
    range: { start: { line, column: 1 }, end: { line: line + 2, column: 1 } }
  });
  const fragments = [call(139), call(201)];
  const result = await buildReadPlan({
    files, callerMethodIds: [targetId],
    ids: new Map(files.map((file, i) => [file.absolutePath, `F${i + 1}`])),
    options: optionsFor(anchor, { taskKeywords: ["调用方"], readPlanMaxItems: 6, readPlanMaxBytes: 900 }),
    javaIndex: {
      async queryCallers() {
        return [
          ...fragments.map(fragment => ({ sourceFile: selectedCaller.path, range: fragment.range })),
          { sourceFile: omittedCaller.path, range: fragments[0]?.range }
        ].map(edge => ({ kind: "CALLS", targetId, ...edge }));
      },
      async queryReadRanges(requests: IndexedReadRangeRequest[]) {
        return requests.map(({ file, callerRanges }) => ({
          file, ranges: [{
            startLine: 1, endLine: 150, kind: "method",
            range: { start: { line: 1, column: 1 }, end: { line: 151, column: 1 } },
            estimatedBytes: file === omittedCaller.absolutePath ? 1500 : 150
          }],
          ...(callerRanges?.length ? { callerRanges: file === selectedCaller.absolutePath ? fragments : fragments.slice(0, 1) } : {})
        }));
      }
    } as never
  });
  assert.ok(result.selectedPaths.includes(anchor.absolutePath));
  assert.ok(result.selectedPaths.includes(implementation.absolutePath));
  assert.ok(result.selectedPaths.includes(omittedCaller.absolutePath));
  const item = result.items.find(item => item.fileId === "F6");
  assert.ok(item?.ranges.some(range => range.startLine <= 139 && range.endLine >= 140));
  assert.ok(item?.ranges.some(range => range.startLine <= 201 && range.endLine >= 202));
  assert.ok(result.items.length <= 6);
  assert.ok(result.totalBytes <= 900);
  assert.equal(result.totalBytes, result.items.reduce((bytes, item) => bytes + item.estimatedBytes, 0));
});

test("caller fallback cannot add a fifth protected core file", async () => {
  const declaration = candidate({ categories: ["target"], reasons: ["target"], score: 1_000 });
  const core = Array.from({ length: 5 }, (_, index) => candidate({
    path: `src/main/java/demo/Core${index}.java`, absolutePath: `/repo/src/main/java/demo/Core${index}.java`, score: 600 - index
  }));
  const ordinary = candidate({
    path: "src/main/java/demo/OrdinaryCaller.java", absolutePath: "/repo/src/main/java/demo/OrdinaryCaller.java", score: 90
  });
  const files = [declaration, ...core, ordinary];
  const ids = new Map(files.map((file, index) => [file.absolutePath, `F${index + 1}`]));
  const targetId = "method:demo.GatewayImpl#send()";
  const callRange = { start: { line: 104, column: 19 }, end: { line: 106, column: 5 } };
  const run = (calls: CandidateFile[]) => buildReadPlan({
    files, ids,
    options: optionsFor(declaration, { mode: "balanced", readPlanMaxItems: 6, readPlanMaxBytes: 540 }),
    protectedPaths: new Set(core.map(file => file.absolutePath)),
    callerMethodIds: [targetId],
    javaIndex: {
      async queryCallers() {
        return calls.map(file => ({ kind: "CALLS", sourceFile: file.path, targetId, range: callRange }));
      },
      async queryReadRanges(requests: Array<{ file: string; callerRanges?: typeof callRange[] }>) {
        return requests.map(({ file, callerRanges }) => ({
          file, ranges: [{ kind: "method", startLine: 1, endLine: 200, range: callRange,
            estimatedBytes: file === ordinary.absolutePath ? 1000 : 100 }],
          ...(callerRanges?.length ? {
            callerRanges: [{ startLine: 104, endLine: 106, range: callRange, estimatedBytes: 40 }]
          } : {})
        }));
      }
    } as never
  });
  const expected = ["F1", "F2", "F3", "F4", "F5"];
  assert.deepEqual((await run(core)).items.map(item => item.fileId), expected);
  assert.deepEqual((await run([...core, ordinary])).items.map(item => item.fileId), [...expected, "F7"]);
});

test("caller fallback keeps the planned test-unit cap without blocking a main caller", async () => {
  const declaration = candidate({ categories: ["target"], reasons: ["target"], score: 1_000 });
  const tests = ["SelectedTest", "CallerTest"].map((name, index) => candidate({
    path: `src/test/java/demo/${name}.java`, absolutePath: `/repo/src/test/java/demo/${name}.java`,
    sourceSet: "test", score: 600 - index, reasons: [name]
  }));
  const caller = candidate({
    path: "src/main/java/demo/Caller.java", absolutePath: "/repo/src/main/java/demo/Caller.java", score: 90
  });
  const files = [declaration, ...tests, caller];
  const ids = new Map(files.map((file, index) => [file.absolutePath, `F${index + 1}`]));
  const targetId = "method:demo.GatewayImpl#send()";
  const range = { start: { line: 19, column: 7 }, end: { line: 22, column: 3 } };
  const run = (includeMainCaller: boolean, includeSecondWholeTest = false) => buildReadPlan({
    files, ids, callerMethodIds: [targetId],
    options: optionsFor(declaration, { mode: "balanced", testReadMode: "include", readPlanMaxBytes: 350 }),
    javaIndex: {
      async queryCallers() {
        return [...tests, ...(includeMainCaller ? [caller] : [])].map(file => ({
          kind: "CALLS", sourceFile: file.path, targetId, range
        }));
      },
      async queryReadRanges(requests: Array<{ file: string; callerRanges?: typeof range[] }>) {
        return requests.map(({ file, callerRanges }) => ({
          file, ranges: [{ kind: "method", startLine: 1, endLine: 200, range,
            estimatedBytes: file === caller.absolutePath || (!includeSecondWholeTest && file === tests[1]?.absolutePath) ? 1000 : 100 }],
          ...(callerRanges?.length ? { callerRanges: [{ startLine: 19, endLine: 22, range, estimatedBytes: 40 }] } : {})
        }));
      }
    } as never
  });
  const one = await run(false);
  assert.deepEqual(one.items.map(item => item.fileId), ["F1", "F2"]);
  assert.ok(!one.evidenceGaps.some(gap => gap.includes("maxTestUnits")));
  assert.deepEqual((await run(true)).items.map(item => item.fileId), ["F1", "F2", "F4"]);
  const existingOverflow = await run(true, true);
  assert.deepEqual(existingOverflow.items.map(item => item.fileId), ["F1", "F2", "F3", "F4"]);
  assert.ok(existingOverflow.evidenceGaps.some(gap => gap.includes("maxTestUnits")));
});

test("a protected caller recovered by fallback is not reported as evicted", async () => {
  const declaration = candidate({ categories: ["target"], reasons: ["target"], score: 1_000 });
  const secondAnchor = candidate({
    path: "src/main/java/demo/Other.java", absolutePath: "/repo/src/main/java/demo/Other.java",
    categories: ["target"], reasons: ["target"], score: 1_000
  });
  const caller = candidate({
    path: "src/main/java/demo/Caller.java", absolutePath: "/repo/src/main/java/demo/Caller.java", score: 200,
    positions: [{ line: 20, column: 1 }],
    plannerEvidence: [{
      family: "STATIC_STRUCTURE", kind: "IMPLEMENTS", sourceTarget: `A1:${declaration.absolutePath}->caller`
    }]
  });
  const omitted = candidate({
    path: "src/main/java/demo/Omitted.java", absolutePath: "/repo/src/main/java/demo/Omitted.java", score: 100,
    plannerEvidence: [{
      family: "STATIC_STRUCTURE", kind: "IMPLEMENTS", sourceTarget: `A2:${secondAnchor.absolutePath}->omitted`
    }]
  });
  const targetId = "method:demo.GatewayImpl#send()";
  const callRange = { start: { line: 104, column: 19 }, end: { line: 106, column: 5 } };
  const run = (twoAnchors: boolean, omitCore: boolean) => {
    const files = [declaration, ...(twoAnchors ? [secondAnchor] : []), caller, ...(omitCore ? [omitted] : [])];
    const ids = new Map(files.map((file, index) => [file.absolutePath, `F${index + 1}`]));
    return buildReadPlan({
      files, ids,
      options: optionsFor(declaration, {
        ...(twoAnchors ? { anchors: [declaration, secondAnchor].map(file => ({ file: file.absolutePath, line: 1, column: 1 })) } : {}),
        mode: "balanced", readPlanMaxItems: 3, readPlanMaxBytes: 250
      }),
      callerMethodIds: [targetId],
      javaIndex: {
        async queryCallers() { return [{ kind: "CALLS", sourceFile: caller.path, targetId, range: callRange }]; },
        async queryReadRanges(requests: Array<{ file: string; callerRanges?: typeof callRange[] }>) {
          return requests.map(({ file, callerRanges }) => ({
            file, ranges: [{ kind: "method", startLine: 1, endLine: 200, range: callRange,
              estimatedBytes: file === caller.absolutePath || file === omitted.absolutePath ? 500 : 100 }],
            ...(callerRanges?.length ? {
              callerRanges: [{ startLine: 104, endLine: 106, range: callRange, estimatedBytes: 40 }]
            } : {})
          }));
        }
      } as never
    });
  };
  for (const twoAnchors of [false, true]) {
    const result = await run(twoAnchors, false);
    assert.ok(result.selectedPaths.includes(caller.absolutePath));
    assert.deepEqual(result.evidenceGapLedger.filter(gap => gap.kind === "EVICTED"), []);
    assert.ok(result.evidenceGapLedger.some(gap => gap.kind === "RANGE_MISS" && /Anchor lines 20 .*Caller\.java/.test(gap.message)));
  }
  const withOmission = await run(true, true);
  const evicted = withOmission.evidenceGapLedger.filter(gap => gap.kind === "EVICTED").map(gap => gap.message);
  assert.equal(evicted.length, 2);
  assert.ok(evicted.some(gap => gap.includes("demo/Other.java")));
  assert.ok(!evicted.some(gap => gap.includes("demo/GatewayImpl.java")));
});

test("caller lookups with an unavailable index preserve concrete existing positions", async () => {
  const file = candidate({ positions: [{ line: 7, column: 5 }] });
  const callers = await callerPositionsByPath(
    [file],
    { async queryCallers() { throw new JavaIntelligenceError("INDEX_PARTIAL", "unavailable"); } },
    ["method:demo.GatewayImpl#send()"]
  );
  const located = locateReadPlanCandidates({
    files: [file],
    shortlist: [file],
    callers,
    isAnchor: () => false
  });
  assert.deepEqual(located, { files: [file], requests: [{ file: file.absolutePath, positions: file.positions }] });
});

test("the caller query preserves terminal request errors before planning ranges", async () => {
  const declaration = candidate({ categories: ["target"] });
  const caller = candidate({ path: "src/main/java/demo/Caller.java", absolutePath: "/repo/src/main/java/demo/Caller.java" });
  for (const code of ["CANCELLED", "DEADLINE_EXCEEDED"] as const) {
    const failure = new JavaIntelligenceError(code, "caller lookup stopped");
    let queriedRanges = false;
    await assert.rejects(buildReadPlan({
      files: [declaration, caller],
      ids: new Map(),
      options: optionsFor(declaration, { mode: "balanced" }),
      callerMethodIds: ["method:demo.GatewayImpl#send()"],
      javaIndex: {
        async queryCallers() { throw failure; },
        async queryReadRanges() { queriedRanges = true; return []; }
      } as never
    }), error => error === failure);
    assert.equal(queriedRanges, false);
  }
});

test("token-aware read plan keeps its anchor, respects bytes, and makes one shortlisted range query", async () => {
  const anchor = candidate({
    absolutePath: "/repo/src/main/java/demo/OrderService.java",
    path: "src/main/java/demo/OrderService.java",
    categories: ["target"],
    reasons: ["target"],
    score: 1_000
  });
  const direct = candidate({
    absolutePath: "/repo/src/main/java/demo/OrderRepository.java",
    path: "src/main/java/demo/OrderRepository.java",
    reasons: ["SPRING_CALL_PATH"],
    verifiedBy: ["SPRING_CALL_PATH"],
    score: 900
  });
  const duplicate = candidate({
    absolutePath: "/repo/src/main/java/demo/OrderNameVariant.java",
    path: "src/main/java/demo/OrderNameVariant.java",
    reasons: ["rg:task"],
    verifiedBy: ["rg"],
    score: 899
  });
  let rangeQueries = 0;
  const index = {
    async queryReadRanges(requests: Array<{ file: string }>) {
      rangeQueries += 1;
      return requests.map(request => ({
        file: request.file,
        ranges: [{
          startLine: 1,
          endLine: 10,
          range: { start: { line: 1, column: 1 }, end: { line: 11, column: 1 } },
          kind: "method",
          estimatedBytes: request.file.includes("OrderService") ? 1_500 : 900
        }]
      }));
    }
  };
  const tokenAwareOptions = {
    anchors: [{ file: anchor.absolutePath, line: 1, column: 1 }],
    mode: "minimal",
    profile: "service",
    semanticPolicy: "fast",
    readPlanMaxItems: 2,
    readPlanMaxBytes: 2_000,
    testReadMode: "defer",
    focusModules: [],
    excludeModules: [],
    taskKeywords: ["order"],
    crossModulePolicy: "auto"
  };

  const result = await buildReadPlan({
    files: [anchor, direct, duplicate],
    ids: new Map([[anchor.absolutePath, "F1"], [direct.absolutePath, "F2"], [duplicate.absolutePath, "F3"]]),
    options: tokenAwareOptions as never,
    javaIndex: index as never
  });
  const plan = result as unknown as {
    items: Array<{ fileId: string; estimatedBytes: number; ranges: unknown[] }>;
    totalBytes: number;
    evidenceGaps: string[];
  };

  assert.equal(Array.isArray(result), false, "the planner must expose V6 ranges and budget diagnostics, not legacy line windows");
  assert.deepEqual(plan.items.map(item => item.fileId), ["F1"], "the anchor stays while another file would exceed the byte budget");
  assert.equal(plan.totalBytes, 1_500);
  assert.equal(rangeQueries, 1, "all shortlisted candidates use one worker range batch");
  assert.deepEqual(result.selectedCoordinateRangesByPath.get(anchor.absolutePath), [
    { start: { line: 1, column: 1 }, end: { line: 11, column: 1 } }
  ]);
});

test("token-aware read plan keeps a framework collaborator ahead of duplicate lexical variants", async () => {
  const anchor = candidate({
    absolutePath: "/repo/src/main/java/demo/OrderService.java",
    categories: ["target"],
    reasons: ["target"],
    score: 1_000
  });
  const framework = candidate({
    absolutePath: "/repo/src/main/java/demo/OrderRepository.java",
    categories: ["framework"],
    reasons: ["framework:repository"],
    score: 800
  });
  const duplicates = [0, 1, 2].map(index => candidate({
    absolutePath: `/repo/src/main/java/demo/OrderNameVariant${index}.java`,
    categories: ["java"],
    reasons: ["rg:order-name"],
    score: 901 - index
  }));
  const result = await buildReadPlan({
    files: [anchor, ...duplicates, framework],
    ids: new Map([anchor, ...duplicates, framework].map((file, index) => [file.absolutePath, `F${index + 1}`])),
    options: {
      anchors: [{ file: anchor.absolutePath, line: 1, column: 1 }],
      mode: "minimal",
      profile: "service",
      semanticPolicy: "fast",
      testReadMode: "defer",
      focusModules: [],
      excludeModules: [],
      taskKeywords: ["order"],
      crossModulePolicy: "auto"
    },
    javaIndex: {
      async queryReadRanges(requests: Array<{ file: string }>) {
        return requests.map(request => ({
          file: request.file,
          ranges: [{ startLine: 1, endLine: 4, kind: "method" as const, estimatedBytes: 512 }]
        }));
      }
    } as never
  });

  const selected = result.items.map(item => item.fileId);
  assert.ok(selected.includes("F5"), "a framework collaborator remains useful even below lexical raw scores");
  assert.ok(selected.filter(id => id === "F2" || id === "F3" || id === "F4").length <= 1, "no bucket forces repeated lexical evidence");
});

test("anchor range may exceed bytes but does not force an additional file", async () => {
  const anchor = candidate({
    absolutePath: "/repo/src/main/java/demo/HugeService.java",
    categories: ["target"],
    reasons: ["target"],
    score: 1_000
  });
  const collaborator = candidate({
    absolutePath: "/repo/src/main/java/demo/SmallRepository.java",
    reasons: ["SPRING_CALL_PATH"],
    score: 800
  });
  const result = await buildReadPlan({
    files: [anchor, collaborator],
    ids: new Map([[anchor.absolutePath, "F1"], [collaborator.absolutePath, "F2"]]),
    options: {
      anchors: [{ file: anchor.absolutePath, line: 1, column: 1 }],
      mode: "minimal",
      profile: "service",
      semanticPolicy: "fast",
      readPlanMaxBytes: 1_000,
      testReadMode: "defer",
      focusModules: [],
      excludeModules: [],
      taskKeywords: ["huge"],
      crossModulePolicy: "auto"
    },
    javaIndex: {
      async queryReadRanges(requests: Array<{ file: string }>) {
        return requests.map(request => ({
          file: request.file,
          ranges: [{ startLine: 1, endLine: 20, kind: "method" as const, estimatedBytes: request.file.includes("Huge") ? 1_500 : 200 }]
        }));
      }
    } as never
  });

  assert.deepEqual(result.items.map(item => item.fileId), ["F1"]);
  assert.equal(result.budgetExceededByAnchor, true);
  assert.ok(result.evidenceGaps.some(gap => gap.includes("Anchor range exceeded")));
});

test("token-aware read plan caps protected core at four and releases the remaining slot", async () => {
  const anchor = candidate({ absolutePath: "/repo/src/main/java/demo/Anchor.java", path: "src/main/java/demo/Anchor.java", reasons: ["target"], categories: ["target"], score: 1_000 });
  const core = Array.from({ length: 5 }, (_, index) => candidate({
    absolutePath: `/repo/src/main/java/demo/Core${index}.java`,
    path: `src/main/java/demo/Core${index}.java`,
    reasons: ["SPRING_CALL_PATH"],
    verifiedBy: ["SPRING_CALL_PATH"],
    score: 900 - index
  }));
  const lexical = candidate({ absolutePath: "/repo/src/main/java/demo/UsefulContext.java", path: "src/main/java/demo/UsefulContext.java", reasons: ["rg:task"], verifiedBy: ["rg"], score: 850 });
  const files = [anchor, ...core, lexical];
  const result = await buildReadPlan({
    files,
    ids: new Map(files.map((file, index) => [file.absolutePath, `F${index + 1}`])),
    options: optionsFor(anchor, { mode: "balanced", readPlanMaxBytes: 10_000 }),
    javaIndex: fixedRangeIndex()
  });

  assert.equal(result.items.filter(item => item.expectedEvidence.includes("SPRING_CALL_PATH")).length, 4);
  assert.ok(result.items.some(item => item.fileId === "F7"), "unused core capacity must be available to a useful non-core candidate");
});

test("protected core is ordered by family utility per byte when only one of two candidates fits", async () => {
  // The Task 30 protected-core rule is utility/byte. A small, lower-score
  // collaborator must therefore win when it yields more evidence per byte.
  const anchor = candidate({ absolutePath: "/repo/src/main/java/demo/Anchor.java", path: "src/main/java/demo/Anchor.java", reasons: ["target"], categories: ["target"], score: 1_000 });
  const highValue = candidate({ absolutePath: "/repo/src/main/java/demo/Implementation.java", path: "src/main/java/demo/Implementation.java", reasons: ["SPRING_CALL_PATH"], verifiedBy: ["SPRING_CALL_PATH"], score: 500 });
  const cheapLowValue = candidate({ absolutePath: "/repo/src/main/java/demo/Mapper.java", path: "src/main/java/demo/Mapper.java", reasons: ["SPRING_CALL_PATH"], verifiedBy: ["SPRING_CALL_PATH"], score: 50 });
  const files = [anchor, highValue, cheapLowValue];
  const result = await buildReadPlan({
    files,
    ids: new Map(files.map((file, index) => [file.absolutePath, `F${index + 1}`])),
    // Exactly enough for the anchor plus one 6,000-byte core file - not both.
    options: optionsFor(anchor, { mode: "balanced", readPlanMaxItems: 3, readPlanMaxBytes: 6_100 }),
    javaIndex: {
      async queryReadRanges(requests: Array<{ file: string }>) {
        return requests.map(request => ({
          file: request.file,
          ranges: [{
            startLine: 1,
            endLine: 4,
            kind: "method" as const,
            estimatedBytes: request.file.includes("Anchor") ? 100 : request.file.includes("Implementation") ? 6_000 : 200
          }]
        }));
      }
    } as never
  });

  assert.deepEqual(result.items.map(item => item.fileId), ["F1", "F3"], "the higher utility-per-byte core candidate must win the shared byte budget");
});

test("protected core uses absolute utility when the file cap binds but bytes do not", async () => {
  const anchor = candidate({ absolutePath: "/repo/src/main/java/demo/Anchor.java", path: "src/main/java/demo/Anchor.java", reasons: ["target"], categories: ["target"], score: 1_000 });
  const highValue = candidate({ absolutePath: "/repo/src/main/java/demo/Implementation.java", path: "src/main/java/demo/Implementation.java", reasons: ["SPRING_CALL_PATH"], verifiedBy: ["SPRING_CALL_PATH"], score: 500 });
  const cheapLowValue = candidate({ absolutePath: "/repo/src/main/java/demo/Mapper.java", path: "src/main/java/demo/Mapper.java", reasons: ["SPRING_CALL_PATH"], verifiedBy: ["SPRING_CALL_PATH"], score: 50 });
  const files = [anchor, highValue, cheapLowValue];
  const result = await buildReadPlan({
    files,
    ids: new Map(files.map((file, index) => [file.absolutePath, `F${index + 1}`])),
    options: optionsFor(anchor, { mode: "balanced", readPlanMaxItems: 2, readPlanMaxBytes: 20_000 }),
    javaIndex: {
      async queryReadRanges(requests: Array<{ file: string }>) {
        return requests.map(request => ({
          file: request.file,
          ranges: [{
            startLine: 1,
            endLine: 4,
            kind: "method" as const,
            estimatedBytes: request.file.includes("Anchor") ? 100 : request.file.includes("Implementation") ? 6_000 : 200
          }]
        }));
      }
    } as never
  });

  assert.deepEqual(result.items.map(item => item.fileId), ["F1", "F2"]);
});

test("Spring injection remains structural and cannot displace resolved static core evidence", async () => {
  const anchor = candidate({ absolutePath: "/repo/src/main/java/demo/Anchor.java", path: "src/main/java/demo/Anchor.java", reasons: ["target"], categories: ["target"], score: 1_000 });
  const definition = candidate({
    absolutePath: "/repo/src/main/java/demo/ResolvedDefinition.java",
    path: "src/main/java/demo/ResolvedDefinition.java",
    reasons: ["TYPE_SYMMETRIC"],
    score: 200,
    plannerEvidence: [{ family: "STATIC_STRUCTURE", kind: "TYPE_SYMMETRIC", sourceTarget: "A1->type:ResolvedDefinition" }]
  });
  const injection = candidate({
    absolutePath: "/repo/src/main/java/demo/InjectedService.java",
    path: "src/main/java/demo/InjectedService.java",
    categories: ["framework"],
    reasons: ["SPRING_INJECTION"],
    score: 900
  });
  const files = [anchor, definition, injection];

  const result = await buildReadPlan({
    files,
    ids: new Map(files.map((file, index) => [file.absolutePath, `F${index + 1}`])),
    options: optionsFor(anchor, { mode: "minimal", readPlanMaxItems: 2 }),
    javaIndex: fixedRangeIndex()
  });

  assert.deepEqual(result.items.map(item => item.fileId), ["F1", "F2"]);
});

test("structured type-relation evidence is protected core without legacy reason aliases", async () => {
  const anchor = candidate({
    absolutePath: "/repo/src/main/java/demo/Anchor.java",
    path: "src/main/java/demo/Anchor.java",
    reasons: ["target"],
    categories: ["target"],
    score: 1_000
  });
  const definition = candidate({
    absolutePath: "/repo/src/main/java/demo/Definition.java",
    path: "src/main/java/demo/Definition.java",
    reasons: [],
    score: 400,
    plannerEvidence: [{ family: "STATIC_STRUCTURE", kind: "TYPE_SYMMETRIC", sourceTarget: "A1->type:Definition" }]
  });
  const lexical = candidate({
    absolutePath: "/repo/src/main/java/demo/NameMatch.java",
    path: "src/main/java/demo/NameMatch.java",
    reasons: ["rg:java"],
    score: 900
  });
  const files = [anchor, lexical, definition];

  const result = await buildReadPlan({
    files,
    ids: new Map(files.map((file, index) => [file.absolutePath, `F${index + 1}`])),
    options: optionsFor(anchor, { mode: "minimal", readPlanMaxItems: 2 }),
    javaIndex: fixedRangeIndex()
  });

  assert.deepEqual(result.items.map(item => item.fileId), ["F1", "F3"]);
});

test("non-protected static evidence does not consume protected core quota", async () => {
  const anchor = candidate({
    absolutePath: "/repo/src/main/java/demo/Anchor.java",
    path: "src/main/java/demo/Anchor.java",
    reasons: ["target"],
    categories: ["target"],
    score: 1_000
  });
  const structural = Array.from({ length: 3 }, (_, index) => candidate({
    absolutePath: `/repo/src/main/java/demo/Structural${index}.java`,
    path: `src/main/java/demo/Structural${index}.java`,
    reasons: ["REFERENCE"],
    score: 500 - index,
    plannerEvidence: [{ family: "STATIC_STRUCTURE", kind: "REFERENCE", sourceTarget: `A1->type:${index}` }]
  }));
  const lexical = Array.from({ length: 3 }, (_, index) => candidate({
    absolutePath: `/repo/src/main/java/demo/Lexical${index}.java`,
    path: `src/main/java/demo/Lexical${index}.java`,
    reasons: ["rg:java"],
    score: 900 - index,
    plannerEvidence: [{ family: "LEXICAL", kind: "LEXICAL:java", sourceTarget: "A1->LEXICAL:java" }]
  }));
  const protectedCore = candidate({
    absolutePath: "/repo/src/main/java/demo/ResolvedCollaborator.java",
    path: "src/main/java/demo/ResolvedCollaborator.java",
    reasons: ["SPRING_CALL_PATH"],
    verifiedBy: ["SPRING_CALL_PATH"],
    score: 800
  });
  const files = [anchor, ...lexical, ...structural, protectedCore];

  const result = await buildReadPlan({
    files,
    ids: new Map(files.map((file, index) => [file.absolutePath, `F${index + 1}`])),
    options: optionsFor(anchor, { mode: "minimal", readPlanMaxItems: 3 }),
    javaIndex: fixedRangeIndex()
  });

  assert.deepEqual(result.items.map(item => item.fileId), ["F1", "F8", "F2"]);
});

test("a Spring call path from a structural seed does not displace an anchor's direct implementation core", async () => {
  const anchor = candidate({
    absolutePath: "/repo/src/main/java/demo/OrderPort.java",
    path: "src/main/java/demo/OrderPort.java",
    reasons: ["target"],
    categories: ["target"],
    score: 1_000
  });
  const implementation = candidate({
    absolutePath: "/repo/src/main/java/demo/OrderPortImpl.java",
    path: "src/main/java/demo/OrderPortImpl.java",
    reasons: ["IMPLEMENTS"],
    score: 400,
    plannerEvidence: [{
      family: "STATIC_STRUCTURE",
      kind: "IMPLEMENTS",
      sourceTarget: "A1:/repo/src/main/java/demo/OrderPortImpl.java->/repo/src/main/java/demo/OrderPortImpl.java"
    }]
  });
  const nestedSpringCall = candidate({
    absolutePath: "/repo/src/main/java/demo/OtherPort.java",
    path: "src/main/java/demo/OtherPort.java",
    reasons: ["SPRING_CALL_PATH"],
    score: 900,
    plannerEvidence: [{
      family: "FRAMEWORK",
      kind: "SPRING_CALL_PATH",
      sourceTarget: "A1:/repo/src/main/java/demo/OrderPortImpl.java->method:demo.OtherPort.lookup"
    }]
  });
  const files = [anchor, implementation, nestedSpringCall];

  const result = await buildReadPlan({
    files,
    ids: new Map(files.map((file, index) => [file.absolutePath, `F${index + 1}`])),
    options: optionsFor(anchor, { mode: "minimal", readPlanMaxItems: 2 }),
    javaIndex: fixedRangeIndex()
  });

  assert.deepEqual(result.items.map(item => item.fileId), ["F1", "F2"]);
});

test("a resolved shallow call outranks an anchor Spring call path in a constrained core", async () => {
  const anchor = candidate({
    absolutePath: "/repo/src/main/java/demo/OrderPort.java",
    path: "src/main/java/demo/OrderPort.java",
    reasons: ["target"],
    categories: ["target"],
    score: 1_000
  });
  const mapper = candidate({
    absolutePath: "/repo/src/main/java/demo/OrderMapper.java",
    path: "src/main/java/demo/OrderMapper.java",
    reasons: ["CALLS"],
    score: 200,
    plannerEvidence: [{
      family: "STATIC_STRUCTURE",
      kind: "CALLS",
      sourceTarget: "A1:/repo/src/main/java/demo/OrderPortImpl.java->/repo/src/main/java/demo/OrderMapper.java",
      callDepth: 1
    }]
  });
  const springPath = candidate({
    absolutePath: "/repo/src/main/java/demo/ExpensiveService.java",
    path: "src/main/java/demo/ExpensiveService.java",
    categories: ["framework"],
    reasons: ["SPRING_CALL_PATH"],
    score: 900,
    plannerEvidence: [{
      family: "FRAMEWORK",
      kind: "SPRING_CALL_PATH",
      sourceTarget: "A1:/repo/src/main/java/demo/OrderPort.java->method:demo.ExpensiveService.run"
    }]
  });
  const files = [anchor, mapper, springPath];

  const result = await buildReadPlan({
    files,
    ids: new Map(files.map((file, index) => [file.absolutePath, `F${index + 1}`])),
    options: optionsFor(anchor, { mode: "minimal", readPlanMaxItems: 2 }),
    javaIndex: fixedRangeIndex()
  });

  assert.deepEqual(result.items.map(item => item.fileId), ["F1", "F2"]);
});

test("direct implementations take the bounded core ahead of higher-scoring second-hop method types", async () => {
  const anchor = candidate({
    absolutePath: "/repo/src/main/java/demo/StorageGateway.java",
    path: "src/main/java/demo/StorageGateway.java",
    reasons: ["target"],
    categories: ["target"],
    score: 1_000
  });
  const firstImplementation = candidate({
    absolutePath: "/repo/src/main/java/demo/AliyunStorageGateway.java",
    path: "src/main/java/demo/AliyunStorageGateway.java",
    reasons: ["IMPLEMENTS"],
    score: 100,
    plannerEvidence: [{ family: "STATIC_STRUCTURE", kind: "IMPLEMENTS", sourceTarget: "A1:/repo/StorageGateway.java->/repo/AliyunStorageGateway.java" }]
  });
  const secondImplementation = candidate({
    absolutePath: "/repo/src/main/java/demo/StubStorageGateway.java",
    path: "src/main/java/demo/StubStorageGateway.java",
    reasons: ["IMPLEMENTS"],
    score: 100,
    plannerEvidence: [{ family: "STATIC_STRUCTURE", kind: "IMPLEMENTS", sourceTarget: "A1:/repo/StorageGateway.java->/repo/StubStorageGateway.java" }]
  });
  const command = candidate({
    absolutePath: "/repo/src/main/java/demo/StorageCommand.java",
    path: "src/main/java/demo/StorageCommand.java",
    reasons: ["IMPLEMENTATION_METHOD_TYPE"],
    score: 300,
    plannerEvidence: [{ family: "STATIC_STRUCTURE", kind: "IMPLEMENTATION_METHOD_TYPE", sourceTarget: "A1:/repo/AliyunStorageGateway.java->/repo/StorageCommand.java" }]
  });
  const result = candidate({
    absolutePath: "/repo/src/main/java/demo/StorageResult.java",
    path: "src/main/java/demo/StorageResult.java",
    reasons: ["IMPLEMENTATION_METHOD_TYPE"],
    score: 300,
    plannerEvidence: [{ family: "STATIC_STRUCTURE", kind: "IMPLEMENTATION_METHOD_TYPE", sourceTarget: "A1:/repo/AliyunStorageGateway.java->/repo/StorageResult.java" }]
  });
  const files = [anchor, firstImplementation, secondImplementation, command, result];

  const plan = await buildReadPlan({
    files,
    ids: new Map(files.map((file, index) => [file.absolutePath, `F${index + 1}`])),
    options: optionsFor(anchor, { mode: "minimal", readPlanMaxItems: 3 }),
    javaIndex: fixedRangeIndex()
  });

  assert.deepEqual(
    plan.items.map(item => item.fileId),
    ["F1", "F2", "F3"],
    "the first-hop concrete implementations are the actionable alternatives for an interface task"
  );
});

test("explicit implementation method types outrank legacy compatibility paths in a constrained core", async () => {
  const anchor = candidate({
    absolutePath: "/repo/src/main/java/demo/OrderPort.java",
    path: "src/main/java/demo/OrderPort.java",
    reasons: ["target"],
    categories: ["target"],
    score: 1_000
  });
  const implementation = candidate({
    absolutePath: "/repo/src/main/java/demo/OrderPortAdapter.java",
    path: "src/main/java/demo/OrderPortAdapter.java",
    reasons: ["IMPLEMENTS"],
    score: 100,
    plannerEvidence: [{ family: "STATIC_STRUCTURE", kind: "IMPLEMENTS", sourceTarget: "A1:/repo/OrderPort.java->/repo/OrderPortAdapter.java" }]
  });
  const methodType = candidate({
    absolutePath: "/repo/src/main/java/demo/OrderRecord.java",
    path: "src/main/java/demo/OrderRecord.java",
    reasons: ["IMPLEMENTATION_METHOD_TYPE"],
    score: 200,
    plannerEvidence: [{ family: "STATIC_STRUCTURE", kind: "IMPLEMENTATION_METHOD_TYPE", sourceTarget: "A1:/repo/OrderPortAdapter.java->/repo/OrderRecord.java" }]
  });
  const compatibilityOnly = candidate({
    absolutePath: "/repo/src/main/java/demo/ImportedStatus.java",
    path: "src/main/java/demo/ImportedStatus.java",
    reasons: ["DIRECT_DECLARATION"],
    score: 900,
    plannerEvidence: [{ family: "STATIC_STRUCTURE", kind: "DIRECT_DECLARATION", sourceTarget: "A1:/repo/OrderPort.java->/repo/ImportedStatus.java" }]
  });
  const files = [anchor, implementation, methodType, compatibilityOnly];

  const plan = await buildReadPlan({
    files,
    ids: new Map(files.map((file, index) => [file.absolutePath, `F${index + 1}`])),
    options: optionsFor(anchor, { mode: "minimal", readPlanMaxItems: 3 }),
    javaIndex: fixedRangeIndex(),
    protectedPaths: new Set(files.slice(1).map(file => file.absolutePath))
  });

  assert.deepEqual(
    plan.items.map(item => item.fileId),
    ["F1", "F2", "F3"],
    "fallback preservation cannot displace parsed implementation evidence"
  );
});

test("a generic anchor reference cannot displace a direct method relation from protected core", async () => {
  const anchor = candidate({
    absolutePath: "/repo/src/main/java/demo/Anchor.java",
    path: "src/main/java/demo/Anchor.java",
    reasons: ["target"],
    categories: ["target"],
    score: 1_000
  });
  const methodRelation = candidate({
    absolutePath: "/repo/src/main/java/demo/MethodCollaborator.java",
    path: "src/main/java/demo/MethodCollaborator.java",
    reasons: ["METHOD_RELATION"],
    score: 200,
    plannerEvidence: [{ family: "STATIC_STRUCTURE", kind: "METHOD_RELATION", sourceTarget: "A1:/repo/src/main/java/demo/Anchor.java->/repo/src/main/java/demo/MethodCollaborator.java" }]
  });
  const directReference = candidate({
    absolutePath: "/repo/src/main/java/demo/DirectReference.java",
    path: "src/main/java/demo/DirectReference.java",
    reasons: ["REFERENCE"],
    score: 900,
    plannerEvidence: [{ family: "STATIC_STRUCTURE", kind: "REFERENCE", sourceTarget: "A1:/repo/src/main/java/demo/Anchor.java->/repo/src/main/java/demo/DirectReference.java" }]
  });
  const files = [anchor, methodRelation, directReference];
  const plan = await buildReadPlan({
    files,
    ids: new Map(files.map((file, index) => [file.absolutePath, `F${index + 1}`])),
    options: optionsFor(anchor, { mode: "balanced", readPlanMaxItems: 2, readPlanMaxBytes: 10_000 }),
    javaIndex: fixedRangeIndex(),
    protectedPaths: new Set([methodRelation.absolutePath])
  });

  assert.deepEqual(plan.items.map(item => item.fileId), ["F1", "F2"]);
});

test("a shallow resolved CALLS path outranks a deeper call when the protected core is constrained", async () => {
  const anchor = candidate({
    absolutePath: "/repo/src/main/java/demo/Anchor.java",
    path: "src/main/java/demo/Anchor.java",
    reasons: ["target"],
    categories: ["target"],
    score: 1_000
  });
  const shallowCall = candidate({
    absolutePath: "/repo/src/main/java/demo/ResponseAssembler.java",
    path: "src/main/java/demo/ResponseAssembler.java",
    reasons: ["CALLS"],
    score: 200,
    plannerEvidence: [{ family: "STATIC_STRUCTURE", kind: "CALLS", sourceTarget: "A1:/repo/src/main/java/demo/Anchor.java->/repo/src/main/java/demo/ResponseAssembler.java", callDepth: 1 }]
  });
  const nestedCall = candidate({
    absolutePath: "/repo/src/main/java/demo/ApplicationService.java",
    path: "src/main/java/demo/ApplicationService.java",
    reasons: ["CALLS"],
    score: 900,
    plannerEvidence: [{ family: "STATIC_STRUCTURE", kind: "CALLS", sourceTarget: "A1:/repo/src/main/java/demo/Anchor.java->/repo/src/main/java/demo/ApplicationService.java", callDepth: 2 }]
  });
  const files = [anchor, shallowCall, nestedCall];

  const plan = await buildReadPlan({
    files,
    ids: new Map(files.map((file, index) => [file.absolutePath, `F${index + 1}`])),
    options: optionsFor(anchor, { mode: "minimal", readPlanMaxItems: 2 }),
    javaIndex: fixedRangeIndex(),
    protectedPaths: new Set(files.slice(1).map(file => file.absolutePath))
  });

  assert.deepEqual(plan.items.map(item => item.fileId), ["F1", "F2"]);
});

test("a direct anchor CALLS receiver outranks an unrelated implementation expansion in a constrained core", async () => {
  const anchor = candidate({
    absolutePath: "/repo/src/main/java/demo/OrderController.java",
    path: "src/main/java/demo/OrderController.java",
    reasons: ["target"],
    categories: ["target"],
    score: 1_000
  });
  const directReceiver = candidate({
    absolutePath: "/repo/src/main/java/demo/OrderQueryPort.java",
    path: "src/main/java/demo/OrderQueryPort.java",
    reasons: ["CALLS"],
    score: 120,
    plannerEvidence: [{
      family: "STATIC_STRUCTURE",
      kind: "CALLS",
      sourceTarget: `A1:${anchor.absolutePath}->/repo/src/main/java/demo/OrderQueryPort.java`,
      callDepth: 1,
      callOrigin: "anchor"
    }]
  });
  const unrelatedImplementation = candidate({
    absolutePath: "/repo/src/main/java/demo/OtherQueryServiceImpl.java",
    path: "src/main/java/demo/OtherQueryServiceImpl.java",
    reasons: ["typeGraph:implementation-lookup"],
    score: 900,
    plannerEvidence: [{
      family: "STATIC_STRUCTURE",
      kind: "IMPLEMENTS",
      sourceTarget: `A1:${anchor.absolutePath}->/repo/src/main/java/demo/OtherQueryServiceImpl.java`
    }]
  });
  const files = [anchor, directReceiver, unrelatedImplementation];
  const plan = await buildReadPlan({
    files,
    ids: new Map(files.map((file, index) => [file.absolutePath, `F${index + 1}`])),
    options: optionsFor(anchor, { mode: "minimal", readPlanMaxItems: 2, readPlanMaxBytes: 10_000 }),
    javaIndex: fixedRangeIndex()
  });

  assert.deepEqual(
    plan.items.map(item => item.fileId),
    ["F1", "F2"],
    "the exact receiver called by the anchor must survive before unrelated type-graph expansion"
  );
});

test("an implementer of a called port outranks an unrelated implementer without beating sibling CALLS", async () => {
  const anchor = candidate({
    absolutePath: "/repo/src/main/java/demo/OrderController.java",
    path: "src/main/java/demo/OrderController.java",
    reasons: ["target"],
    categories: ["target"],
    score: 1_000
  });
  const calledPort = candidate({
    absolutePath: "/repo/src/main/java/demo/OrderPort.java",
    path: "src/main/java/demo/OrderPort.java",
    reasons: ["CALLS"],
    score: 120,
    plannerEvidence: [{
      family: "STATIC_STRUCTURE",
      kind: "CALLS",
      sourceTarget: `A1:${anchor.absolutePath}->/repo/src/main/java/demo/OrderPort.java`,
      callDepth: 0,
      callOrigin: "anchor"
    }]
  });
  const calledImplementer = candidate({
    absolutePath: "/repo/src/main/java/demo/OrderPortAdapter.java",
    path: "src/main/java/demo/OrderPortAdapter.java",
    reasons: ["IMPLEMENTS"],
    score: 80,
    plannerEvidence: [{
      family: "STATIC_STRUCTURE",
      kind: "IMPLEMENTS",
      sourceTarget: `A1:${anchor.absolutePath}->/repo/src/main/java/demo/OrderPort.java`
    }]
  });
  const unrelatedImplementer = candidate({
    absolutePath: "/repo/src/main/java/demo/BillingPortAdapter.java",
    path: "src/main/java/demo/BillingPortAdapter.java",
    reasons: ["IMPLEMENTS"],
    score: 900,
    plannerEvidence: [{
      family: "STATIC_STRUCTURE",
      kind: "IMPLEMENTS",
      sourceTarget: `A1:${anchor.absolutePath}->/repo/src/main/java/demo/BillingPort.java`
    }]
  });
  const files = [anchor, calledPort, calledImplementer, unrelatedImplementer];
  const threeSlot = await buildReadPlan({
    files,
    ids: new Map(files.map((file, index) => [file.absolutePath, `F${index + 1}`])),
    options: optionsFor(anchor, { mode: "minimal", readPlanMaxItems: 3, readPlanMaxBytes: 10_000 }),
    javaIndex: fixedRangeIndex()
  });
  assert.deepEqual(
    threeSlot.items.map(item => item.fileId),
    ["F1", "F2", "F3"],
    "the implementer of the called port must win the last slot over an unrelated implementer"
  );

  const twoSlot = await buildReadPlan({
    files,
    ids: new Map(files.map((file, index) => [file.absolutePath, `F${index + 1}`])),
    options: optionsFor(anchor, { mode: "minimal", readPlanMaxItems: 2, readPlanMaxBytes: 10_000 }),
    javaIndex: fixedRangeIndex()
  });
  assert.deepEqual(
    twoSlot.items.map(item => item.fileId),
    ["F1", "F2"],
    "closing a called port must not evict the port CALLS itself"
  );
});

test("the @Primary implementer keeps its core slot over listed non-@Primary alternatives", async () => {
  const anchor = candidate({
    absolutePath: "/repo/src/main/java/demo/PricePort.java",
    path: "src/main/java/demo/PricePort.java",
    reasons: ["target"],
    categories: ["target"],
    score: 1_000
  });
  const implementer = (name: string, alternative: boolean) => candidate({
    absolutePath: `/repo/src/main/java/demo/${name}.java`,
    path: `src/main/java/demo/${name}.java`,
    reasons: ["typeGraph:implementation-lookup"],
    verifiedBy: ["typeGraph"],
    score: 150,
    plannerEvidence: [{
      family: "STATIC_STRUCTURE",
      kind: "IMPLEMENTS",
      sourceTarget: `A1:/repo/src/main/java/demo/${name}.java->/repo/src/main/java/demo/${name}.java`,
      ...(alternative ? { implementationRole: "alternative" as const } : {})
    }]
  });
  // The preferred bean sorts last by path, so only the role can keep it ahead.
  const plan = async (marked: boolean) => {
    const files = [anchor, implementer("AlphaPrice", marked), implementer("BetaPrice", marked), implementer("ZetaPrimaryPrice", false)];
    const result = await buildReadPlan({
      files,
      ids: new Map(files.map((file, index) => [file.absolutePath, `F${index + 1}`])),
      options: optionsFor(anchor, { mode: "minimal", readPlanMaxItems: 2, readPlanMaxBytes: 10_000 }),
      javaIndex: fixedRangeIndex()
    });
    return result.items.map(item => item.fileId);
  };
  assert.deepEqual(await plan(false), ["F1", "F2"], "control: unmarked implementers tie and fall back to path order");
  assert.deepEqual(await plan(true), ["F1", "F4"], "a listed alternative must not displace the runtime-preferred implementer");
});

test("a first-hop implementer outranks a same-priority method-parameter DTO in a constrained core", async () => {
  const anchor = candidate({
    absolutePath: "/repo/src/main/java/demo/CheckController.java",
    path: "src/main/java/demo/CheckController.java",
    reasons: ["target"],
    categories: ["target"],
    score: 1_000
  });
  const dto = candidate({
    absolutePath: "/repo/src/main/java/demo/ExaminationCheckPeopleDTO.java",
    path: "src/main/java/demo/ExaminationCheckPeopleDTO.java",
    reasons: ["METHOD_RELATION"],
    score: 400,
    plannerEvidence: [{
      family: "STATIC_STRUCTURE",
      kind: "METHOD_RELATION",
      sourceTarget: `A1:${anchor.absolutePath}->/repo/src/main/java/demo/ExaminationCheckPeopleDTO.java`
    }]
  });
  const implementer = candidate({
    absolutePath: "/repo/src/main/java/demo/ManageCurrentUserServiceImpl.java",
    path: "src/main/java/demo/ManageCurrentUserServiceImpl.java",
    reasons: ["typeGraph:implementation-lookup"],
    score: 120,
    plannerEvidence: [{
      family: "STATIC_STRUCTURE",
      kind: "IMPLEMENTS",
      sourceTarget: `A1:${anchor.absolutePath}->/repo/src/main/java/demo/ManageCurrentUserServiceImpl.java`
    }]
  });
  const files = [anchor, dto, implementer];
  const plan = await buildReadPlan({
    files,
    ids: new Map(files.map((file, index) => [file.absolutePath, `F${index + 1}`])),
    options: optionsFor(anchor, { mode: "minimal", readPlanMaxItems: 2, readPlanMaxBytes: 10_000 }),
    javaIndex: fixedRangeIndex()
  });

  assert.deepEqual(
    plan.items.map(item => item.fileId),
    ["F1", "F3"],
    "the called service implementer must survive before a request DTO"
  );
});

test("a response-wrapper CALLS envelope does not evict a first-hop implementer from a constrained core", async () => {
  const anchor = candidate({
    absolutePath: "/repo/src/main/java/demo/CheckController.java",
    path: "src/main/java/demo/CheckController.java",
    reasons: ["target"],
    categories: ["target"],
    score: 1_000
  });
  const wrapper = candidate({
    absolutePath: "/repo/src/main/java/demo/CommonResult.java",
    path: "src/main/java/demo/CommonResult.java",
    reasons: ["CALLS"],
    score: 400,
    plannerEvidence: [{
      family: "STATIC_STRUCTURE",
      kind: "CALLS",
      sourceTarget: `A1:${anchor.absolutePath}->/repo/src/main/java/demo/CommonResult.java`,
      callDepth: 0,
      callOrigin: "anchor"
    }]
  });
  const implementer = candidate({
    absolutePath: "/repo/src/main/java/demo/ManageCurrentUserServiceImpl.java",
    path: "src/main/java/demo/ManageCurrentUserServiceImpl.java",
    reasons: ["typeGraph:implementation-lookup"],
    score: 120,
    plannerEvidence: [{
      family: "STATIC_STRUCTURE",
      kind: "IMPLEMENTS",
      sourceTarget: `A1:${anchor.absolutePath}->/repo/src/main/java/demo/ManageCurrentUserServiceImpl.java`
    }]
  });
  const files = [anchor, wrapper, implementer];
  const plan = await buildReadPlan({
    files,
    ids: new Map(files.map((file, index) => [file.absolutePath, `F${index + 1}`])),
    options: optionsFor(anchor, { mode: "minimal", readPlanMaxItems: 2, readPlanMaxBytes: 10_000 }),
    javaIndex: fixedRangeIndex()
  });

  assert.deepEqual(
    plan.items.map(item => item.fileId),
    ["F1", "F3"],
    "CommonResult.success must not consume the last core slot ahead of the implementer"
  );
});

test("a Boot application takes the leftover framework slot instead of a lexical sibling", async () => {
  const anchor = candidate({
    absolutePath: "/repo/exam-management/src/main/java/demo/CheckController.java",
    path: "exam-management/src/main/java/demo/CheckController.java",
    reasons: ["target"],
    categories: ["target"],
    score: 1_000
  });
  const implementer = candidate({
    absolutePath: "/repo/exam-service/src/main/java/demo/ManageCurrentUserServiceImpl.java",
    path: "exam-service/src/main/java/demo/ManageCurrentUserServiceImpl.java",
    reasons: ["typeGraph:implementation-lookup"],
    score: 120,
    plannerEvidence: [{
      family: "STATIC_STRUCTURE",
      kind: "IMPLEMENTS",
      sourceTarget: `A1:${anchor.absolutePath}->/repo/exam-service/src/main/java/demo/ManageCurrentUserServiceImpl.java`
    }]
  });
  const application = candidate({
    absolutePath: "/repo/exam-management/src/main/java/demo/ExamManagementApplication.java",
    path: "exam-management/src/main/java/demo/ExamManagementApplication.java",
    categories: ["framework"],
    reasons: ["SPRING_BOOT_APPLICATION"],
    score: 90,
    plannerEvidence: [{
      family: "FRAMEWORK",
      kind: "SPRING_BOOT_APPLICATION",
      sourceTarget: `A1:${anchor.absolutePath}->/repo/exam-management/src/main/java/demo/ExamManagementApplication.java`
    }]
  });
  const lexical = candidate({
    absolutePath: "/repo/exam-management/src/main/java/demo/DictionaryTreeController.java",
    path: "exam-management/src/main/java/demo/DictionaryTreeController.java",
    reasons: ["REFERENCE"],
    score: 55
  });
  const files = [anchor, implementer, application, lexical];
  const plan = await buildReadPlan({
    files,
    ids: new Map(files.map((file, index) => [file.absolutePath, `F${index + 1}`])),
    options: optionsFor(anchor, { mode: "minimal", readPlanMaxItems: 3, readPlanMaxBytes: 10_000 }),
    javaIndex: fixedRangeIndex()
  });

  assert.deepEqual(
    plan.items.map(item => item.fileId),
    ["F1", "F2", "F3"],
    "the Boot application must occupy the leftover slot ahead of a same-module lexical controller"
  );
});

test("a concrete anchor's declared interface contract outranks downstream implementation context", async () => {
  const anchor = candidate({
    absolutePath: "/repo/src/main/java/demo/CloudSmsGateway.java",
    path: "src/main/java/demo/CloudSmsGateway.java",
    reasons: ["target"],
    categories: ["target"],
    score: 1_000
  });
  const contract = candidate({
    absolutePath: "/repo/src/main/java/demo/SmsGateway.java",
    path: "src/main/java/demo/SmsGateway.java",
    reasons: ["TYPE_SYMMETRIC"],
    score: 100,
    plannerEvidence: [{
      family: "STATIC_STRUCTURE",
      kind: "TYPE_SYMMETRIC",
      sourceTarget: `A1:${anchor.absolutePath}->/repo/src/main/java/demo/SmsGateway.java`
    }]
  });
  const downstream = candidate({
    absolutePath: "/repo/src/main/java/demo/DefaultSmsClientFactory.java",
    path: "src/main/java/demo/DefaultSmsClientFactory.java",
    reasons: ["IMPLEMENTS"],
    score: 900,
    plannerEvidence: [{
      family: "STATIC_STRUCTURE",
      kind: "IMPLEMENTS",
      sourceTarget: `A1:${anchor.absolutePath}->/repo/src/main/java/demo/DefaultSmsClientFactory.java`
    }]
  });
  const files = [anchor, contract, downstream];
  const plan = await buildReadPlan({
    files,
    ids: new Map(files.map((file, index) => [file.absolutePath, `F${index + 1}`])),
    options: optionsFor(anchor, { mode: "minimal", readPlanMaxItems: 2, readPlanMaxBytes: 10_000 }),
    javaIndex: fixedRangeIndex()
  });

  assert.deepEqual(plan.items.map(item => item.fileId), ["F1", "F2"]);
});

test("an exact anchor method relation outranks a lower-value import in protected core", async () => {
  const anchor = candidate({
    absolutePath: "/repo/src/main/java/demo/Anchor.java",
    path: "src/main/java/demo/Anchor.java",
    reasons: ["target"],
    categories: ["target"],
    score: 1_000
  });
  const methodRelation = candidate({
    absolutePath: "/repo/src/main/java/demo/MethodCollaborator.java",
    path: "src/main/java/demo/MethodCollaborator.java",
    reasons: ["METHOD_RELATION"],
    score: 200,
    plannerEvidence: [{ family: "STATIC_STRUCTURE", kind: "METHOD_RELATION", sourceTarget: "A1:/repo/src/main/java/demo/Anchor.java->/repo/src/main/java/demo/MethodCollaborator.java" }]
  });
  const lowerImport = candidate({
    absolutePath: "/repo/src/main/java/demo/LowerImport.java",
    path: "src/main/java/demo/LowerImport.java",
    reasons: ["DIRECT_DECLARATION"],
    score: 100,
    plannerEvidence: [{ family: "STATIC_STRUCTURE", kind: "DIRECT_DECLARATION", sourceTarget: "A1:/repo/src/main/java/demo/Anchor.java->/repo/src/main/java/demo/LowerImport.java" }]
  });
  const files = [anchor, methodRelation, lowerImport];
  const plan = await buildReadPlan({
    files,
    ids: new Map(files.map((file, index) => [file.absolutePath, `F${index + 1}`])),
    options: optionsFor(anchor, { mode: "minimal", readPlanMaxItems: 2 }),
    javaIndex: fixedRangeIndex(),
    protectedPaths: new Set(files.slice(1).map(file => file.absolutePath))
  });

  assert.deepEqual(plan.items.map(item => item.fileId), ["F1", "F2"]);
});

test("only method-level dependencies of a resolved implementation receive protected core slots", async () => {
  const anchor = candidate({
    absolutePath: "/repo/src/main/java/demo/OrderPort.java",
    path: "src/main/java/demo/OrderPort.java",
    reasons: ["target"],
    categories: ["target"],
    score: 1_000
  });
  const mapper = candidate({
    absolutePath: "/repo/src/main/java/demo/OrderMapper.java",
    path: "src/main/java/demo/OrderMapper.java",
    reasons: ["implementationField"],
    score: 80,
    plannerEvidence: [{ family: "STATIC_STRUCTURE", kind: "FIELD_TYPE", sourceTarget: "A1:/repo/src/main/java/demo/OrderPortImpl.java->/repo/src/main/java/demo/OrderMapper.java" }]
  });
  const entity = candidate({
    absolutePath: "/repo/src/main/java/demo/OrderEntity.java",
    path: "src/main/java/demo/OrderEntity.java",
    reasons: ["implementationMethodType"],
    score: 70,
    plannerEvidence: [{ family: "STATIC_STRUCTURE", kind: "IMPLEMENTATION_METHOD_TYPE", sourceTarget: "A1:/repo/src/main/java/demo/OrderPortImpl.java->/repo/src/main/java/demo/OrderEntity.java" }]
  });
  const highScoringContext = candidate({
    absolutePath: "/repo/src/main/java/demo/UnrelatedContext.java",
    path: "src/main/java/demo/UnrelatedContext.java",
    reasons: ["SPRING_RESPONSE_TYPE"],
    categories: ["framework"],
    score: 900,
    plannerEvidence: [{ family: "FRAMEWORK", kind: "SPRING_RESPONSE_TYPE", sourceTarget: "A1:/repo/src/main/java/demo/OrderPort.java->/repo/src/main/java/demo/UnrelatedContext.java" }]
  });
  const files = [anchor, mapper, entity, highScoringContext];

  const result = await buildReadPlan({
    files,
    ids: new Map(files.map((file, index) => [file.absolutePath, `F${index + 1}`])),
    options: optionsFor(anchor, { mode: "minimal", readPlanMaxItems: 3 }),
    javaIndex: fixedRangeIndex()
  });

  assert.deepEqual(
    result.items.map(item => item.fileId),
    ["F1", "F3", "F4"],
    "a field-type collaborator remains useful evidence but cannot displace a direct implementation or framework context from the bounded core"
  );
});

test("framework evidence keeps its own quota when the same candidate also has static evidence", async () => {
  const anchor = candidate({
    absolutePath: "/repo/src/main/java/demo/Anchor.java",
    path: "src/main/java/demo/Anchor.java",
    reasons: ["target"],
    categories: ["target"],
    score: 1_000
  });
  const mixed = candidate({
    absolutePath: "/repo/src/main/java/demo/Request.java",
    path: "src/main/java/demo/Request.java",
    reasons: ["SPRING_REQUEST_BODY", "REFERENCE"],
    categories: ["framework", "semantic"],
    score: 900,
    plannerEvidence: [
      { family: "FRAMEWORK", kind: "SPRING_REQUEST_BODY", sourceTarget: "A1->request" },
      { family: "STATIC_STRUCTURE", kind: "REFERENCE", sourceTarget: "A1->request" }
    ]
  });
  const structural = Array.from({ length: 4 }, (_, index) => candidate({
    absolutePath: `/repo/src/main/java/demo/Structural${index}.java`,
    path: `src/main/java/demo/Structural${index}.java`,
    reasons: ["REFERENCE"],
    score: 800 - index,
    plannerEvidence: [{ family: "STATIC_STRUCTURE", kind: "REFERENCE", sourceTarget: `A1->type:${index}` }]
  }));
  const files = [anchor, mixed, ...structural];

  const result = await buildReadPlan({
    files,
    ids: new Map(files.map((file, index) => [file.absolutePath, `F${index + 1}`])),
    options: optionsFor(anchor, { mode: "balanced", readPlanMaxItems: 6, readPlanMaxBytes: 10_000 }),
    javaIndex: fixedRangeIndex()
  });

  assert.equal(result.items.length, 6);
  assert.deepEqual(new Set(result.items.map(item => item.fileId)), new Set(["F1", "F2", "F3", "F4", "F5", "F6"]));
});

test("missing buckets release capacity after bounded baseline-safe core slots", async () => {
  const anchor = candidate({
    absolutePath: "/repo/src/main/java/demo/Anchor.java",
    path: "src/main/java/demo/Anchor.java",
    reasons: ["target"],
    categories: ["target"],
    score: 1_000
  });
  const baselineSafe = Array.from({ length: 4 }, (_, index) => candidate({
    absolutePath: `/repo/src/main/java/demo/Safe${index}.java`,
    path: `src/main/java/demo/Safe${index}.java`,
    reasons: ["typeReference"],
    verifiedBy: ["typeReference"],
    score: 100 - index,
    plannerEvidence: [{ family: "STATIC_STRUCTURE", kind: "REFERENCE", sourceTarget: `A1->safe:${index}` }]
  }));
  const challengers = Array.from({ length: 4 }, (_, index) => candidate({
    absolutePath: `/repo/src/main/java/demo/Challenger${index}.java`,
    path: `src/main/java/demo/Challenger${index}.java`,
    reasons: ["REFERENCE"],
    score: 900 - index,
    plannerEvidence: [{ family: "STATIC_STRUCTURE", kind: "REFERENCE", sourceTarget: `A1->challenger:${index}` }]
  }));
  const files = [anchor, ...challengers, ...baselineSafe];

  const result = await buildReadPlan({
    files,
    ids: new Map(files.map((file, index) => [file.absolutePath, `F${index + 1}`])),
    options: optionsFor(anchor, { mode: "balanced", readPlanMaxItems: 8, readPlanMaxBytes: 10_000 }),
    javaIndex: fixedRangeIndex(),
    protectedPaths: new Set(baselineSafe.map(file => file.absolutePath))
  });

  for (const file of baselineSafe) {
    const fileId = `F${files.indexOf(file) + 1}`;
    assert.ok(result.items.some(item => item.fileId === fileId), `${file.path} must retain its seed safe slot`);
  }
  assert.equal(result.items.length, 8, "missing buckets must release their capacity to useful remaining candidates");
});

test("deferred tests never consume protected core quota", async () => {
  const anchor = candidate({
    absolutePath: "/repo/src/main/java/demo/Anchor.java",
    path: "src/main/java/demo/Anchor.java",
    reasons: ["target"],
    categories: ["target"],
    score: 1_000
  });
  const deferredTests = Array.from({ length: 4 }, (_, index) => candidate({
    absolutePath: `/repo/src/test/java/demo/Exact${index}Test.java`,
    path: `src/test/java/demo/Exact${index}Test.java`,
    sourceSet: "test",
    reasons: ["IMPLEMENTS"],
    score: 900 - index,
    plannerEvidence: [{ family: "STATIC_STRUCTURE", kind: "IMPLEMENTS", sourceTarget: `A1->test:${index}` }]
  }));
  const main = Array.from({ length: 2 }, (_, index) => candidate({
    absolutePath: `/repo/src/main/java/demo/Main${index}.java`,
    path: `src/main/java/demo/Main${index}.java`,
    sourceSet: "main",
    reasons: ["IMPLEMENTS"],
    score: 500 - index,
    plannerEvidence: [{ family: "STATIC_STRUCTURE", kind: "IMPLEMENTS", sourceTarget: `A1->main:${index}` }]
  }));
  const files = [anchor, ...deferredTests, ...main];

  const result = await buildReadPlan({
    files,
    ids: new Map(files.map((file, index) => [file.absolutePath, `F${index + 1}`])),
    options: optionsFor(anchor, { mode: "minimal", readPlanMaxItems: 3, testReadMode: "defer" }),
    javaIndex: fixedRangeIndex()
  });

  assert.deepEqual(result.items.map(item => item.fileId), ["F1", "F6", "F7"]);
});

test("deferred tests stay in candidate output but never consume a V6 read-plan slot", async () => {
  const anchor = candidate({
    absolutePath: "/repo/src/main/java/demo/Anchor.java",
    path: "src/main/java/demo/Anchor.java",
    reasons: ["target"],
    categories: ["target"],
    score: 1_000
  });
  const deferredTest = candidate({
    absolutePath: "/repo/src/test/java/demo/HighScoreTest.java",
    path: "src/test/java/demo/HighScoreTest.java",
    sourceSet: "test",
    reasons: ["rg:tests"],
    score: 900
  });
  const mainContext = candidate({
    absolutePath: "/repo/src/main/java/demo/MainContext.java",
    path: "src/main/java/demo/MainContext.java",
    sourceSet: "main",
    reasons: ["rg:java"],
    score: 100
  });
  const files = [anchor, deferredTest, mainContext];
  const requestedPaths: string[] = [];
  const index = fixedRangeIndex();
  index.queryReadRanges = async (requests: Array<{ file: string }>) => {
    requestedPaths.push(...requests.map(request => request.file));
    return requests.map(request => ({
      file: request.file,
      ranges: [{
        startLine: 1,
        endLine: 4,
        range: { start: { line: 1, column: 1 }, end: { line: 5, column: 1 } },
        kind: "method" as const,
        estimatedBytes: 256
      }]
    }));
  };

  const result = await buildReadPlan({
    files,
    ids: new Map(files.map((file, index) => [file.absolutePath, `F${index + 1}`])),
    options: optionsFor(anchor, { mode: "minimal", readPlanMaxItems: 2, testReadMode: "defer" }),
    javaIndex: index
  });

  assert.deepEqual(result.items.map(item => item.fileId), ["F1", "F3"]);
  assert.ok(requestedPaths.includes(deferredTest.absolutePath), "deferred tests remain in discovery so they cannot reshape the main-source shortlist");
});

test("externally protected deferred tests cannot displace an exact main-source core file", async () => {
  const anchor = candidate({
    absolutePath: "/repo/src/main/java/demo/Anchor.java",
    path: "src/main/java/demo/Anchor.java",
    reasons: ["target"],
    categories: ["target"],
    score: 1_000
  });
  const deferredTest = candidate({
    absolutePath: "/repo/src/test/java/demo/AnchorTest.java",
    path: "src/test/java/demo/AnchorTest.java",
    sourceSet: "test",
    reasons: ["IMPLEMENTS"],
    score: 900,
    plannerEvidence: [{ family: "STATIC_STRUCTURE", kind: "IMPLEMENTS", sourceTarget: "A1->test" }]
  });
  const mainImplementation = candidate({
    absolutePath: "/repo/src/main/java/demo/AnchorImplementation.java",
    path: "src/main/java/demo/AnchorImplementation.java",
    sourceSet: "main",
    reasons: ["IMPLEMENTS"],
    score: 400,
    plannerEvidence: [{ family: "STATIC_STRUCTURE", kind: "IMPLEMENTS", sourceTarget: "A1->main" }]
  });
  const files = [anchor, deferredTest, mainImplementation];

  const result = await buildReadPlan({
    files,
    ids: new Map(files.map((file, index) => [file.absolutePath, `F${index + 1}`])),
    options: optionsFor(anchor, { mode: "minimal", readPlanMaxItems: 2, testReadMode: "defer" }),
    javaIndex: fixedRangeIndex(),
    protectedPaths: new Set([deferredTest.absolutePath])
  });

  assert.deepEqual(result.items.map(item => item.fileId), ["F1", "F3"]);
});

test("deferred externally protected tests cannot exhaust the bounded range shortlist", async () => {
  const anchor = candidate({
    absolutePath: "/repo/src/main/java/demo/Anchor.java",
    path: "src/main/java/demo/Anchor.java",
    reasons: ["target"],
    categories: ["target"],
    score: 1_000
  });
  const deferredTests = Array.from({ length: 8 }, (_, index) => candidate({
    absolutePath: `/repo/src/test/java/demo/Anchor${index}Test.java`,
    path: `src/test/java/demo/Anchor${index}Test.java`,
    sourceSet: "test",
    reasons: ["CALLS"],
    score: 900 - index,
    plannerEvidence: [{ family: "STATIC_STRUCTURE", kind: "CALLS", sourceTarget: `A1->test:${index}`, callDepth: 0 }]
  }));
  const mainContext = candidate({
    absolutePath: "/repo/src/main/java/demo/MainContext.java",
    path: "src/main/java/demo/MainContext.java",
    sourceSet: "main",
    reasons: ["rg:java"],
    score: 10
  });
  const files = [anchor, ...deferredTests, mainContext];
  const requestedPaths: string[] = [];
  const index = fixedRangeIndex();
  index.queryReadRanges = async (requests: Array<{ file: string }>) => {
    requestedPaths.push(...requests.map(request => request.file));
    return requests.map(request => ({
      file: request.file,
      ranges: [{
        startLine: 1,
        endLine: 4,
        range: { start: { line: 1, column: 1 }, end: { line: 5, column: 1 } },
        kind: "method" as const,
        estimatedBytes: 256
      }]
    }));
  };

  const result = await buildReadPlan({
    files,
    ids: new Map(files.map((file, index) => [file.absolutePath, `F${index + 1}`])),
    options: optionsFor(anchor, { mode: "minimal", readPlanMaxItems: 2, testReadMode: "defer" }),
    javaIndex: index,
    protectedPaths: new Set(deferredTests.map(file => file.absolutePath))
  });

  assert.ok(requestedPaths.includes(mainContext.absolutePath));
  assert.deepEqual(result.items.map(item => item.fileId), ["F1", "F10"]);
});

test("parsed second-hop implementation evidence outranks a compatibility-only direct declaration", async () => {
  const anchor = candidate({
    absolutePath: "/repo/src/main/java/demo/Anchor.java",
    path: "src/main/java/demo/Anchor.java",
    reasons: ["target"],
    categories: ["target"],
    score: 1_000
  });
  const directDeclaration = candidate({
    absolutePath: "/repo/src/main/java/demo/Request.java",
    path: "src/main/java/demo/Request.java",
    reasons: ["DIRECT_DECLARATION"],
    score: 300,
    plannerEvidence: [{ family: "STATIC_STRUCTURE", kind: "DIRECT_DECLARATION", sourceTarget: "A1:/repo/src/main/java/demo/Anchor.java->Request" }]
  });
  const implementation = candidate({
    absolutePath: "/repo/src/main/java/demo/AnchorImplementation.java",
    path: "src/main/java/demo/AnchorImplementation.java",
    reasons: ["IMPLEMENTS"],
    score: 200,
    plannerEvidence: [{ family: "STATIC_STRUCTURE", kind: "IMPLEMENTS", sourceTarget: "A1:/repo/src/main/java/demo/AnchorImplementation.java->Anchor" }]
  });
  const secondHop = candidate({
    absolutePath: "/repo/src/main/java/demo/Result.java",
    path: "src/main/java/demo/Result.java",
    reasons: ["IMPLEMENTATION_METHOD_TYPE"],
    score: 900,
    plannerEvidence: [{ family: "STATIC_STRUCTURE", kind: "IMPLEMENTATION_METHOD_TYPE", sourceTarget: "A1:/repo/src/main/java/demo/AnchorImplementation.java->Result" }]
  });
  const files = [anchor, directDeclaration, implementation, secondHop];

  const result = await buildReadPlan({
    files,
    ids: new Map(files.map((file, index) => [file.absolutePath, `F${index + 1}`])),
    options: optionsFor(anchor, { mode: "minimal", readPlanMaxItems: 2 }),
    javaIndex: fixedRangeIndex(),
    protectedPaths: new Set([directDeclaration.absolutePath])
  });

  assert.deepEqual(result.items.map(item => item.fileId), ["F1", "F3"]);
});

test("legacy tail protection does not promote application service suffixes without direct evidence", () => {
  const anchor = candidate({ absolutePath: "/repo/modules/orders/src/main/java/demo/OrderRepository.java", path: "modules/orders/src/main/java/demo/OrderRepository.java", module: "orders", sourceSet: "main", reasons: ["target"], score: 1_000 });
  const nameOnlyService = candidate({
    absolutePath: "/repo/modules/orders/src/main/java/demo/application/service/OrderCommandService.java",
    path: "modules/orders/src/main/java/demo/application/service/OrderCommandService.java",
    module: "orders",
    sourceSet: "main",
    reasons: ["rg:java", "taskContext:taskKeyword"],
    verifiedBy: ["rg", "TASK_KEYWORD"],
    score: 200
  });
  const options = optionsFor(anchor, { profile: "repository", focusModules: ["orders"] });

  assert.equal(protectedReadPlanPaths([anchor, nameOnlyService], new Set(), options).has(nameOnlyService.absolutePath), false);
});

test("token-aware read plan retains every readable anchor in a multi-anchor request", async () => {
  const first = candidate({ absolutePath: "/repo/src/main/java/demo/First.java", path: "src/main/java/demo/First.java", reasons: ["target"], categories: ["target"], score: 1_000 });
  const second = candidate({ absolutePath: "/repo/src/main/java/demo/Second.java", path: "src/main/java/demo/Second.java", reasons: ["target"], categories: ["target"], score: 1_000 });
  const context = candidate({ absolutePath: "/repo/src/main/java/demo/Context.java", path: "src/main/java/demo/Context.java", reasons: ["SPRING_CALL_PATH"], score: 900 });
  const files = [first, second, context];
  const result = await buildReadPlan({
    files,
    ids: new Map(files.map((file, index) => [file.absolutePath, `F${index + 1}`])),
    options: { ...optionsFor(first), anchors: [{ file: first.absolutePath, line: 1, column: 1 }, { file: second.absolutePath, line: 1, column: 1 }] },
    javaIndex: fixedRangeIndex()
  });

  assert.deepEqual(result.items.slice(0, 2).map(item => item.fileId), ["F1", "F2"]);
});

test("multi-anchor protected core reserves coverage for a lower-scored second-anchor candidate", async () => {
  const first = candidate({ absolutePath: "/repo/src/main/java/demo/First.java", path: "src/main/java/demo/First.java", reasons: ["target"], categories: ["target"], score: 1_000 });
  const second = candidate({ absolutePath: "/repo/src/main/java/demo/Second.java", path: "src/main/java/demo/Second.java", reasons: ["target"], categories: ["target"], score: 1_000 });
  const firstHigh = candidate({ absolutePath: "/repo/src/main/java/demo/FirstHigh.java", path: "src/main/java/demo/FirstHigh.java", score: 900, plannerEvidence: [{ family: "STATIC_STRUCTURE", kind: "TYPE_SYMMETRIC", sourceTarget: `A1:${first.absolutePath}->first-high` }] });
  const firstOther = candidate({ absolutePath: "/repo/src/main/java/demo/FirstOther.java", path: "src/main/java/demo/FirstOther.java", score: 800, plannerEvidence: [{ family: "STATIC_STRUCTURE", kind: "TYPE_SYMMETRIC", sourceTarget: `A1:${first.absolutePath}->first-other` }] });
  const secondOnly = candidate({ absolutePath: "/repo/src/main/java/demo/SecondOnly.java", path: "src/main/java/demo/SecondOnly.java", score: 100, plannerEvidence: [{ family: "STATIC_STRUCTURE", kind: "TYPE_SYMMETRIC", sourceTarget: `A2:${second.absolutePath}->second-only` }] });
  const files = [first, second, firstHigh, firstOther, secondOnly];
  const result = await buildReadPlan({
    files,
    ids: new Map(files.map((file, index) => [file.absolutePath, `F${index + 1}`])),
    options: { ...optionsFor(first, { mode: "minimal", readPlanMaxItems: 4 }), anchors: [{ file: first.absolutePath, line: 1, column: 1 }, { file: second.absolutePath, line: 1, column: 1 }] },
    javaIndex: fixedRangeIndex()
  });

  assert.ok(result.selectedPaths.includes(secondOnly.absolutePath));
  assert.equal(result.selectedPaths.filter(path => path === firstHigh.absolutePath || path === firstOther.absolutePath).length, 1);
});

test("one shared protected candidate can cover both anchors in one core slot", async () => {
  const first = candidate({ absolutePath: "/repo/src/main/java/demo/First.java", path: "src/main/java/demo/First.java", reasons: ["target"], categories: ["target"], score: 1_000 });
  const second = candidate({ absolutePath: "/repo/src/main/java/demo/Second.java", path: "src/main/java/demo/Second.java", reasons: ["target"], categories: ["target"], score: 1_000 });
  const firstOnly = candidate({ absolutePath: "/repo/src/main/java/demo/FirstOnly.java", path: "src/main/java/demo/FirstOnly.java", score: 900, plannerEvidence: [{ family: "STATIC_STRUCTURE", kind: "TYPE_SYMMETRIC", sourceTarget: `A1:${first.absolutePath}->first-only` }] });
  const shared = candidate({
    absolutePath: "/repo/src/main/java/demo/Shared.java",
    path: "src/main/java/demo/Shared.java",
    score: 100,
    plannerEvidence: [
      { family: "STATIC_STRUCTURE", kind: "TYPE_SYMMETRIC", sourceTarget: `A1:${first.absolutePath}->shared` },
      { family: "STATIC_STRUCTURE", kind: "TYPE_SYMMETRIC", sourceTarget: `A2:${second.absolutePath}->shared` }
    ]
  });
  const files = [first, second, firstOnly, shared];
  const result = await buildReadPlan({
    files,
    ids: new Map(files.map((file, index) => [file.absolutePath, `F${index + 1}`])),
    options: { ...optionsFor(first, { mode: "minimal", readPlanMaxItems: 3 }), anchors: [{ file: first.absolutePath, line: 1, column: 1 }, { file: second.absolutePath, line: 1, column: 1 }] },
    javaIndex: fixedRangeIndex()
  });

  assert.deepEqual(result.selectedPaths, [first.absolutePath, second.absolutePath, shared.absolutePath]);
});

test("swapping multi-anchor input order keeps the protected read-plan stable", async () => {
  const first = candidate({ absolutePath: "/repo/src/main/java/demo/First.java", path: "src/main/java/demo/First.java", reasons: ["target"], categories: ["target"], score: 1_000 });
  const second = candidate({ absolutePath: "/repo/src/main/java/demo/Second.java", path: "src/main/java/demo/Second.java", reasons: ["target"], categories: ["target"], score: 1_000 });
  const firstCorePath = "/repo/src/main/java/demo/FirstCore.java";
  const secondCorePath = "/repo/src/main/java/demo/SecondCore.java";
  const run = async (anchors: readonly CandidateFile[]) => {
    const core = anchors.map((anchorFile, index) => candidate({
      absolutePath: anchorFile.absolutePath === first.absolutePath ? firstCorePath : secondCorePath,
      path: anchorFile.absolutePath === first.absolutePath ? "src/main/java/demo/FirstCore.java" : "src/main/java/demo/SecondCore.java",
      score: anchorFile.absolutePath === first.absolutePath ? 900 : 100,
      plannerEvidence: [{
        family: "STATIC_STRUCTURE",
        kind: "TYPE_SYMMETRIC",
        sourceTarget: `A${index + 1}:${anchorFile.absolutePath}->${anchorFile.absolutePath === first.absolutePath ? firstCorePath : secondCorePath}`
      }]
    }));
    const files = [first, second, ...core];
    return buildReadPlan({
      files,
      ids: new Map(files.map((file, index) => [file.absolutePath, `F${index + 1}`])),
      options: {
        ...optionsFor(first, { mode: "minimal", readPlanMaxItems: 4 }),
        anchors: anchors.map(file => ({ file: file.absolutePath, line: 1, column: 1 }))
      },
      javaIndex: fixedRangeIndex()
    });
  };

  const forward = await run([first, second]);
  const reversed = await run([second, first]);

  assert.deepEqual(forward.selectedPaths, reversed.selectedPaths);
  assert.deepEqual(forward.evidenceGaps, reversed.evidenceGaps);
});

test("anchors remain mandatory when their distinct files exceed the configured file budget", async () => {
  const anchors = Array.from({ length: 5 }, (_, index) => candidate({
    absolutePath: `/repo/src/main/java/demo/Anchor${index}.java`,
    path: `src/main/java/demo/Anchor${index}.java`,
    reasons: ["target"],
    categories: ["target"],
    score: 1_000
  }));
  const result = await buildReadPlan({
    files: anchors,
    ids: new Map(anchors.map((file, index) => [file.absolutePath, `F${index + 1}`])),
    options: {
      ...optionsFor(anchors[0]!, { mode: "minimal" }),
      anchors: anchors.map(file => ({ file: file.absolutePath, line: 1, column: 1 }))
    },
    javaIndex: fixedRangeIndex()
  });

  assert.deepEqual(result.items.map(item => item.fileId), ["F1", "F2", "F3", "F4", "F5"]);
  assert.equal(result.budgetExceededByAnchor, true);
  assert.ok(result.evidenceGaps.some(gap => gap.includes("Anchor files exceeded")));
});

test("two anchors remain mandatory when readPlanMaxItems is one", async () => {
  const anchors = [0, 1].map(index => candidate({
    absolutePath: `/repo/src/main/java/demo/Anchor${index}.java`,
    path: `src/main/java/demo/Anchor${index}.java`,
    reasons: ["target"],
    categories: ["target"],
    score: 1_000
  }));
  const result = await buildReadPlan({
    files: anchors,
    ids: new Map(anchors.map((file, index) => [file.absolutePath, `F${index + 1}`])),
    options: {
      ...optionsFor(anchors[0]!, { mode: "minimal", readPlanMaxItems: 1 }),
      anchors: anchors.map(file => ({ file: file.absolutePath, line: 1, column: 1 }))
    },
    javaIndex: fixedRangeIndex()
  });

  assert.deepEqual(result.items.map(item => item.fileId), ["F1", "F2"]);
  assert.equal(result.maxFiles, 1, "diagnostics retain the configured limit while flagging the anchor exception");
  assert.equal(result.budgetExceededByAnchor, true);
});

test("an unreadable non-anchor range cannot consume a read-plan file slot", async () => {
  const anchor = candidate({ absolutePath: "/repo/src/main/java/demo/Anchor.java", path: "src/main/java/demo/Anchor.java", reasons: ["target"], categories: ["target"], score: 1_000 });
  const unreadableCore = candidate({ absolutePath: "/repo/src/main/java/demo/Missing.java", path: "src/main/java/demo/Missing.java", reasons: ["SPRING_CALL_PATH"], score: 950 });
  const readableCore = candidate({ absolutePath: "/repo/src/main/java/demo/Repository.java", path: "src/main/java/demo/Repository.java", reasons: ["SPRING_INJECTION"], score: 900 });
  const files = [anchor, unreadableCore, readableCore];
  const result = await buildReadPlan({
    files,
    ids: new Map(files.map((file, index) => [file.absolutePath, `F${index + 1}`])),
    options: optionsFor(anchor, { mode: "minimal", readPlanMaxItems: 2 }),
    javaIndex: {
      async queryReadRanges(requests: Array<{ file: string }>) {
        return requests.map(request => ({
          file: request.file,
          ranges: request.file.endsWith("Missing.java") ? [] : [{ startLine: 1, endLine: 4, kind: "method" as const, estimatedBytes: 256 }]
        }));
      }
    } as never
  });

  assert.deepEqual(result.items.map(item => item.fileId), ["F1", "F3"]);
  assert.ok(result.evidenceGaps.some(gap => gap.includes("Missing.java") && gap.includes("unavailable")));
});

test("marginal selection recomputes overlap after each selected file", async () => {
  const anchor = candidate({
    absolutePath: "/repo/src/main/java/demo/Anchor.java",
    path: "src/main/java/demo/Anchor.java",
    reasons: ["target"],
    categories: ["target"],
    score: 1_000
  });
  const first = candidate({
    absolutePath: "/repo/src/main/java/demo/First.java",
    path: "src/main/java/demo/First.java",
    reasons: ["REFERENCE"],
    categories: ["framework"],
    score: 800,
    plannerEvidence: [{ family: "STATIC_STRUCTURE", kind: "REFERENCE", sourceTarget: "A1->reference" }]
  });
  const duplicate = candidate({
    absolutePath: "/repo/src/main/java/demo/Duplicate.java",
    path: "src/main/java/demo/Duplicate.java",
    reasons: ["REFERENCE"],
    categories: ["framework"],
    score: 799,
    plannerEvidence: [{ family: "STATIC_STRUCTURE", kind: "REFERENCE", sourceTarget: "A1->reference" }]
  });
  const distinct = candidate({
    absolutePath: "/repo/src/main/java/demo/Distinct.java",
    path: "src/main/java/demo/Distinct.java",
    reasons: ["REFERENCE"],
    categories: ["framework"],
    score: 790,
    plannerEvidence: [{ family: "STATIC_STRUCTURE", kind: "REFERENCE", sourceTarget: "A1->different-reference" }]
  });
  const files = [anchor, first, duplicate, distinct];

  const result = await buildReadPlan({
    files,
    ids: new Map(files.map((file, index) => [file.absolutePath, `F${index + 1}`])),
    options: optionsFor(anchor, { mode: "minimal", readPlanMaxItems: 3 }),
    javaIndex: fixedRangeIndex()
  });

  assert.deepEqual(result.items.map(item => item.fileId), ["F1", "F2", "F4"]);
});

test("marginal selection is ordered by utility per byte when only one of two candidates fits", async () => {
  // The Task 30 marginal pass uses the same utility-per-byte policy as the
  // protected core, after recomputing diversity and overlap.
  const anchor = candidate({ absolutePath: "/repo/src/main/java/demo/Anchor.java", path: "src/main/java/demo/Anchor.java", reasons: ["target"], categories: ["target"], score: 1_000 });
  const highValue = candidate({ absolutePath: "/repo/src/main/java/demo/BigCollaborator.java", path: "src/main/java/demo/BigCollaborator.java", reasons: ["framework:repository"], categories: ["framework"], score: 500 });
  const cheapLowValue = candidate({ absolutePath: "/repo/src/main/java/demo/TinyCollaborator.java", path: "src/main/java/demo/TinyCollaborator.java", reasons: ["framework:repository"], categories: ["framework"], score: 50 });
  const files = [anchor, highValue, cheapLowValue];
  const result = await buildReadPlan({
    files,
    ids: new Map(files.map((file, index) => [file.absolutePath, `F${index + 1}`])),
    options: optionsFor(anchor, { mode: "balanced", readPlanMaxItems: 3, readPlanMaxBytes: 6_100 }),
    javaIndex: {
      async queryReadRanges(requests: Array<{ file: string }>) {
        return requests.map(request => ({
          file: request.file,
          ranges: [{
            startLine: 1,
            endLine: 4,
            kind: "method" as const,
            estimatedBytes: request.file.includes("Anchor") ? 100 : request.file.includes("Big") ? 6_000 : 200
          }]
        }));
      }
    } as never
  });

  assert.deepEqual(result.items.map(item => item.fileId), ["F1", "F3"], "the higher utility-per-byte collaborator must win the shared byte budget");
});

test("marginal selection uses absolute utility when the file cap binds but bytes do not", async () => {
  const anchor = candidate({ absolutePath: "/repo/src/main/java/demo/Anchor.java", path: "src/main/java/demo/Anchor.java", reasons: ["target"], categories: ["target"], score: 1_000 });
  const highValue = candidate({ absolutePath: "/repo/src/main/java/demo/BigCollaborator.java", path: "src/main/java/demo/BigCollaborator.java", reasons: ["framework:repository"], categories: ["framework"], score: 500 });
  const cheapLowValue = candidate({ absolutePath: "/repo/src/main/java/demo/TinyCollaborator.java", path: "src/main/java/demo/TinyCollaborator.java", reasons: ["framework:repository"], categories: ["framework"], score: 50 });
  const files = [anchor, highValue, cheapLowValue];
  const result = await buildReadPlan({
    files,
    ids: new Map(files.map((file, index) => [file.absolutePath, `F${index + 1}`])),
    options: optionsFor(anchor, { mode: "balanced", readPlanMaxItems: 2, readPlanMaxBytes: 20_000 }),
    javaIndex: {
      async queryReadRanges(requests: Array<{ file: string }>) {
        return requests.map(request => ({
          file: request.file,
          ranges: [{
            startLine: 1,
            endLine: 4,
            kind: "method" as const,
            estimatedBytes: request.file.includes("Anchor") ? 100 : request.file.includes("Big") ? 6_000 : 200
          }]
        }));
      }
    } as never
  });

  assert.deepEqual(result.items.map(item => item.fileId), ["F1", "F2"]);
});

test("same evidence kind with a different source-target remains independently useful", async () => {
  const anchor = candidate({
    absolutePath: "/repo/src/main/java/demo/Anchor.java",
    path: "src/main/java/demo/Anchor.java",
    reasons: ["target"],
    categories: ["target"],
    score: 1_000
  });
  const first = candidate({
    absolutePath: "/repo/src/main/java/demo/First.java",
    path: "src/main/java/demo/First.java",
    reasons: ["SPRING_RESPONSE_TYPE"],
    categories: ["framework"],
    score: 800,
    plannerEvidence: [{ family: "FRAMEWORK", kind: "SPRING_RESPONSE_TYPE", sourceTarget: "A1->type:First" }]
  });
  const distinctTarget = candidate({
    absolutePath: "/repo/src/main/java/demo/Second.java",
    path: "src/main/java/demo/Second.java",
    reasons: ["SPRING_RESPONSE_TYPE"],
    categories: ["framework"],
    score: 799,
    plannerEvidence: [{ family: "FRAMEWORK", kind: "SPRING_RESPONSE_TYPE", sourceTarget: "A1->type:Second" }]
  });
  const lowerScoreDifferentKind = candidate({
    absolutePath: "/repo/src/main/java/demo/Third.java",
    path: "src/main/java/demo/Third.java",
    reasons: ["SPRING_REQUEST_BODY"],
    categories: ["framework"],
    score: 790,
    plannerEvidence: [{ family: "FRAMEWORK", kind: "SPRING_REQUEST_BODY", sourceTarget: "A1->type:Third" }]
  });
  const files = [anchor, first, distinctTarget, lowerScoreDifferentKind];

  const result = await buildReadPlan({
    files,
    ids: new Map(files.map((file, index) => [file.absolutePath, `F${index + 1}`])),
    options: optionsFor(anchor, { mode: "minimal", readPlanMaxItems: 3 }),
    javaIndex: fixedRangeIndex()
  });

  assert.deepEqual(result.items.map(item => item.fileId), ["F1", "F2", "F3"]);
});

test("a merged worker range reports every retained source-window reason", async () => {
  const anchor = candidate({
    absolutePath: "/repo/src/main/java/demo/Anchor.java",
    path: "src/main/java/demo/Anchor.java",
    reasons: ["target"],
    categories: ["target"],
    score: 1_000
  });

  const result = await buildReadPlan({
    files: [anchor],
    ids: new Map([[anchor.absolutePath, "F1"]]),
    options: optionsFor(anchor),
    javaIndex: {
      async queryReadRanges() {
        return [{
          file: anchor.absolutePath,
          ranges: [{
            startLine: 3,
            endLine: 12,
            kind: "method" as const,
            kinds: ["type" as const, "method" as const],
            estimatedBytes: 512
          }]
        }];
      }
    } as never
  });

  assert.match(result.items[0]!.ranges[0]!.reason!, /AST method range/);
  assert.match(result.items[0]!.ranges[0]!.reason!, /AST owner type header/);
});

test("the static planner uses one bounded V6 range batch", async () => {
  const anchor = candidate({
    absolutePath: "/repo/src/main/java/demo/Anchor.java",
    path: "src/main/java/demo/Anchor.java",
    reasons: ["target"],
    categories: ["target"],
    score: 1_000
  });
  const candidates = Array.from({ length: 30 }, (_, index) => candidate({
    absolutePath: `/repo/src/main/java/demo/Candidate${index}.java`,
    path: `src/main/java/demo/Candidate${index}.java`,
    reasons: ["rg:java"],
    score: 900 - index
  }));
  const files = [anchor, ...candidates];
  let queryCount = 0;
  let querySize = 0;

  const result = await buildReadPlan({
    files,
    ids: new Map(files.map((file, index) => [file.absolutePath, `F${index + 1}`])),
    options: optionsFor(anchor, { semanticPolicy: "auto", readPlanMaxItems: 2 }),
    javaIndex: {
      async queryReadRanges(requests: Array<{ file: string }>) {
        queryCount += 1;
        querySize = requests.length;
        return requests.map(request => ({
          file: request.file,
          ranges: [{ startLine: 1, endLine: 4, kind: "method" as const, estimatedBytes: 256 }]
        }));
      }
    } as never
  });

  assert.equal(queryCount, 1);
  assert.equal(querySize, 8, "shortlist is capped at maxFiles times four");
  assert.ok(result.items.every(item => item.ranges.length > 0));
});

test("protected candidates omitted by the bounded shortlist produce an evidence gap", async () => {
  const anchor = candidate({
    absolutePath: "/repo/src/main/java/demo/Anchor.java",
    path: "src/main/java/demo/Anchor.java",
    reasons: ["target"],
    categories: ["target"],
    score: 1_000
  });
  const core = Array.from({ length: 6 }, (_, index) => candidate({
    absolutePath: `/repo/src/main/java/demo/Call${index}.java`,
    path: `src/main/java/demo/Call${index}.java`,
    reasons: ["SPRING_CALL_PATH"],
    verifiedBy: ["SPRING_CALL_PATH"],
    score: 900 - index,
    plannerEvidence: [{ family: "FRAMEWORK", kind: "SPRING_CALL_PATH", sourceTarget: `A1:${anchor.absolutePath}->call:${index}` }]
  }));
  const files = [anchor, ...core];
  let querySize = 0;

  const result = await buildReadPlan({
    files,
    ids: new Map(files.map((file, index) => [file.absolutePath, `F${index + 1}`])),
    options: optionsFor(anchor, { mode: "minimal", readPlanMaxItems: 1 }),
    javaIndex: {
      async queryReadRanges(requests: Array<{ file: string }>) {
        querySize = requests.length;
        return requests.map(request => ({
          file: request.file,
          ranges: [{ startLine: 1, endLine: 4, kind: "method" as const, estimatedBytes: 256 }]
        }));
      }
    } as never
  });

  assert.equal(querySize, 4, "the worker range batch remains capped at maxFiles times four");
  assert.ok(result.evidenceGaps.some(gap => gap.includes("shortlist capacity")));
});

test("V6 shortlist does not promote a repository filename without protected structural evidence", async () => {
  const anchor = candidate({
    absolutePath: "/repo/modules/report/src/main/java/demo/ReportRepository.java",
    path: "modules/report/src/main/java/demo/ReportRepository.java",
    module: "report",
    sourceSet: "main",
    reasons: ["target"],
    categories: ["target"],
    score: 1_000
  });
  const structuralNameOnly = candidate({
    absolutePath: "/repo/modules/report/src/main/java/demo/mapper/ReportMapper.java",
    path: "modules/report/src/main/java/demo/mapper/ReportMapper.java",
    module: "report",
    sourceSet: "main",
    reasons: ["rg:persistence"],
    categories: ["java"],
    score: 10,
    scoreBreakdown: [{ id: "finalize.direct-collaborator", source: "finalize", delta: 170, reason: "name-only collaborator" }]
  });
  const ranked = Array.from({ length: 5 }, (_, index) => candidate({
    absolutePath: `/repo/modules/report/src/main/java/demo/Ranked${index}.java`,
    path: `modules/report/src/main/java/demo/Ranked${index}.java`,
    module: "report",
    sourceSet: "main",
    reasons: ["REFERENCE"],
    score: 900 - index
  }));
  let queried: string[] = [];

  await buildReadPlan({
    files: [anchor, ...ranked, structuralNameOnly],
    ids: new Map(),
    options: optionsFor(anchor, {
      mode: "minimal",
      readPlanMaxItems: 1,
      profile: "repository",
      focusModules: ["report"]
    }),
    javaIndex: {
      async queryReadRanges(requests: Array<{ file: string }>) {
        queried = requests.map(request => request.file);
        return requests.map(request => ({
          file: request.file,
          ranges: [{ startLine: 1, endLine: 4, kind: "method" as const, estimatedBytes: 256 }]
        }));
      }
    } as never
  });

  assert.equal(queried.length, 4);
  assert.equal(queried.includes(structuralNameOnly.absolutePath), false);
});

test("buildReadPlan fail-softs a DEADLINE_EXCEEDED range query into a file-only plan", async () => {
  const anchor = candidate({
    absolutePath: "/repo/src/main/java/demo/Anchor.java",
    path: "src/main/java/demo/Anchor.java",
    reasons: ["target"],
    categories: ["target"],
    score: 1_000
  });
  const result = await buildReadPlan({
    files: [anchor],
    ids: new Map([[anchor.absolutePath, "F1"]]),
    options: optionsFor(anchor),
    javaIndex: {
      async queryReadRanges() {
        throw new JavaIntelligenceError("DEADLINE_EXCEEDED", "Deadline exceeded before java-index.query_read_ranges");
      }
    } as never
  });
  assert.ok(result.items.length >= 1);
  assert.ok(result.evidenceGaps.some(gap => gap.includes("Read-range query exceeded")));
});

test("buildReadPlan still rejects INDEX_CORRUPT from the range query", async () => {
  const anchor = candidate({
    absolutePath: "/repo/src/main/java/demo/Anchor.java",
    path: "src/main/java/demo/Anchor.java",
    reasons: ["target"],
    categories: ["target"],
    score: 1_000
  });
  await assert.rejects(
    () => buildReadPlan({
      files: [anchor],
      ids: new Map([[anchor.absolutePath, "F1"]]),
      options: optionsFor(anchor),
      javaIndex: {
        async queryReadRanges() {
          throw new JavaIntelligenceError("INDEX_CORRUPT", "bad payload");
        }
      } as never
    }),
    (error: unknown) => error instanceof JavaIntelligenceError && error.code === "INDEX_CORRUPT"
  );
});

test("read-plan telemetry counts files sent in the range batch and leaves unobserved counts absent", async () => {
  const anchor = candidate({ reasons: ["target"], categories: ["target"] });
  const other = candidate({ absolutePath: "/repo/src/main/java/demo/调用方.java", path: "src/main/java/demo/调用方.java" });
  const options = optionsFor(anchor);
  const javaIndex = {
    ...fixedRangeIndex(),
    async queryReadRanges(requests: readonly IndexedReadRangeRequest[]) {
      assert.equal(requests.length, 2);
      throw new JavaIntelligenceError("DEADLINE_EXCEEDED", "range request deadline");
    }
  };
  const ids = new Map([[anchor.absolutePath, "F1"], [other.absolutePath, "F2"]]);
  const diagnostics = (error = false) => buildImpactDetail({ args: {}, value: undefined, elapsedMs: 0, error });

  await withTelemetryRequestScope(async () => {
    const result = await buildReadPlan({ files: [anchor, other], ids, options, javaIndex });
    assert.ok(result.evidenceGaps.some(gap => gap.includes("Read-range query exceeded")));
    assert.equal(diagnostics().rangeRequests, 2);
  });
  await withTelemetryRequestScope(async () => {
    await buildReadPlan({ files: [], ids, options, javaIndex });
    assert.equal(diagnostics().rangeRequests, 0);
  });
  await withTelemetryRequestScope(async () => {
    const cancelledIndex = {
      ...javaIndex,
      async queryCallers() { throw new JavaIntelligenceError("CANCELLED", "caller query cancelled"); }
    };
    await assert.rejects(buildReadPlan({ files: [anchor], ids, options, callerMethodIds: ["method:fixture"], javaIndex: cancelledIndex }),
      (error: unknown) => error instanceof JavaIntelligenceError && error.code === "CANCELLED");
    assert.equal(diagnostics(true).rangeRequests, undefined);
  });
});

function optionsFor(anchor: CandidateFile, overrides: Partial<Parameters<typeof buildReadPlan>[0]["options"]> = {}): Parameters<typeof buildReadPlan>[0]["options"] {
  return {
    anchors: [{ file: anchor.absolutePath, line: 1, column: 1 }],
    mode: "balanced",
    profile: "service",
    semanticPolicy: "fast",
    testReadMode: "defer",
    focusModules: [],
    excludeModules: [],
    taskKeywords: [],
    crossModulePolicy: "auto",
    ...overrides
  };
}

function fixedRangeIndex(): Parameters<typeof buildReadPlan>[0]["javaIndex"] {
  return {
    async queryReadRanges(requests: Array<{ file: string }>) {
      return requests.map(request => ({ file: request.file, ranges: [{ startLine: 1, endLine: 4, kind: "method" as const, estimatedBytes: 256 }] }));
    }
  } as never;
}

test("T03: budget-trimmed anchor lines are enumerated per line in the final plan, never a silent complete", async () => {
  const anchor = candidate({
    absolutePath: "/repo/src/main/java/demo/LongService.java",
    path: "src/main/java/demo/LongService.java",
    reasons: ["target"],
    categories: ["target"],
    score: 1_000,
    positions: [{ line: 1, column: 1 }, { line: 50, column: 3 }]
  });
  // The index only returns a head window [1,4]; anchor line 50 has no window
  // in the final plan and must be named explicitly instead of a silent complete.
  const result = await buildReadPlan({
    files: [anchor],
    ids: new Map([[anchor.absolutePath, "F1"]]),
    options: optionsFor(anchor, { mode: "minimal", readPlanMaxItems: 2 }),
    javaIndex: fixedRangeIndex()
  });
  assert.ok(result.items.some(item => item.fileId === "F1"), "the anchor file itself is retained");
  const gap = result.evidenceGaps.find(entry => entry.includes("LongService.java") && entry.includes("50"));
  assert.ok(gap, `dropped anchor line 50 must be named in evidenceGaps, got ${JSON.stringify(result.evidenceGaps)}`);
  assert.ok(gap!.includes("partial"), "an enumerated anchor loss must mark the plan partial");
});

test("T03: a zero-byte read budget yields an explicitly partial plan naming its lost anchors", async () => {
  const anchor = candidate({
    absolutePath: "/repo/src/main/java/demo/LongService.java",
    path: "src/main/java/demo/LongService.java",
    reasons: ["target"],
    categories: ["target"],
    score: 1_000,
    positions: [{ line: 1, column: 1 }, { line: 50, column: 3 }]
  });
  const result = await buildReadPlan({
    files: [anchor],
    ids: new Map([[anchor.absolutePath, "F1"]]),
    options: optionsFor(anchor, { mode: "minimal", readPlanMaxItems: 2, readPlanMaxBytes: 0 }),
    javaIndex: fixedRangeIndex()
  });
  assert.ok(result.evidenceGaps.length > 0, "a zero-byte budget plan must not claim complete");
  assert.ok(
    result.evidenceGaps.some(entry => entry.includes("50")),
    `the lost anchor line must be enumerated, got ${JSON.stringify(result.evidenceGaps)}`
  );
});

test("explicit callers can use a surplus implementation header while keeping the first implementation", async () => {
  const anchor = candidate({ reasons: ["target"], score: 1000 });
  const named = (name: string, score: number, reasons: string[]) => candidate({
    path: `src/main/java/demo/${name}.java`, absolutePath: `/repo/src/main/java/demo/${name}.java`,
    score, sourceSet: "main", reasons, positions: [{ line: 1, column: 1 }]
  });
  const files = [anchor, named("First", 900, ["typeGraph:implementation-lookup"]),
    named("Spare", 800, ["typeGraph:implementation-lookup"]), named("Client", 10, ["rg:java"])];
  const targetId = "method:demo.GatewayImpl#uploadSnapshot()";
  const range = { start: { line: 100, column: 1 }, end: { line: 101, column: 1 } };
  for (const readPlanMaxItems of [3, 4]) {
    const plan = await buildReadPlan({
      files, callerMethodIds: [targetId], ids: new Map(files.map((f, i) => [f.absolutePath, `F${i}`])),
      options: optionsFor(anchor, { taskKeywords: ["调用方"], readPlanMaxItems }),
      javaIndex: {
        async queryCallers() { return [{ kind: "CALLS", targetId, sourceFile: files[3]?.path, range }]; },
        async queryReadRanges(requests: IndexedReadRangeRequest[]) {
          return requests.map(({ file, callerRanges }) => ({
            file, ranges: [{ startLine: 1, endLine: 22, estimatedBytes: 500,
              range: { start: { line: 1, column: 1 }, end: { line: 23, column: 1 } } }],
            ...(callerRanges?.length ? { callerRanges: [{ startLine: 100, endLine: 100, estimatedBytes: 42, range }] } : {})
          }));
        }
      } as never
    });
    assert.deepEqual(plan.items.map(item => item.fileId), ["F0", "F1", "F3"]);
    assert.equal(plan.items[2]?.ranges[0]?.startLine, 100);
  }
});
