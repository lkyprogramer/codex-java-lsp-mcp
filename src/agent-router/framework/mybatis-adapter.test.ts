// input: fixtures/framework-mybatis - a real, checked-in MyBatis-flavored fixture repo (indexed by
//         a real worker, never hand-assembled facts).
// output: mybatisAdapter's isActive()/collect() behavior against real extracted+resolved facts -
//         namespace/statement/parameter/result-type/resultMap evidence, overload ambiguity, and
//         method-anchor scoping.
import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ResolvedAnchor } from "../../agent-types.js";
import { RouterJavaIndex } from "../../java-index/router-java-index.js";
import { localRouterIndex } from "../../java-index/local-index.js";
import { DeadlineBudget } from "../../runtime/deadline-budget.js";
import type { FrameworkAdapterContext } from "./adapter.js";
import type { CandidateEvidence, EvidenceSignal } from "../evidence.js";
import { normalizeEvidence } from "../evidence-normalizer.js";
import { materializeRankedCandidates } from "../materialize-candidates.js";
import { buildReadPlan } from "../read-plan.js";
import { runFrameworkAdapters } from "./runner.js";
import { mybatisAdapter } from "./mybatis-adapter.js";
import { springAdapter } from "./spring-adapter.js";

const dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(dirname, "..", "..", "..", "fixtures", "framework-mybatis");

async function waitFor(condition: () => Promise<boolean> | boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await condition()) return;
    if (Date.now() >= deadline) throw new Error(`timed out waiting for condition after ${timeoutMs}ms`);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

async function readyRouterAt(root: string): Promise<RouterJavaIndex> {
  const cacheDir = mkdtempSync(path.join(tmpdir(), "mybatis-fixture-cache-"));
  const router = localRouterIndex(root, cacheDir);
  await router.open(1);
  await router.reconcile(1);
  await waitFor(async () => (await router.status()).pendingBackground === 0, 15_000);
  return router;
}

async function readyRouter(): Promise<RouterJavaIndex> {
  return readyRouterAt(repoRoot);
}

function file(relativePath: string): string {
  return path.join(repoRoot, relativePath);
}

function write(root: string, relativePath: string, content: string): void {
  const absolutePath = path.join(root, relativePath);
  mkdirSync(path.dirname(absolutePath), { recursive: true });
  writeFileSync(absolutePath, content);
}

function anchor(absolutePath: string, overrides: Partial<ResolvedAnchor> = {}): ResolvedAnchor {
  return {
    id: "A1", absolutePath, line: 1, column: 1, profile: "service", symbolName: "Anchor", kind: "class",
    ...overrides
  };
}

async function frameworkContextFor(
  router: RouterJavaIndex,
  repo: string,
  anchors: readonly ResolvedAnchor[],
  candidateFiles: readonly string[]
): Promise<FrameworkAdapterContext> {
  return {
    repoRoot: repo,
    anchors,
    candidateFiles,
    staticEvidence: candidateFiles.map(candidate => ({
      file: candidate,
      signals: [],
      familyScores: { STATIC_STRUCTURE: 1 },
      finalScore: 1,
      confidence: "medium",
      degradation: []
    } satisfies CandidateEvidence)),
    frameworkIndex: router,
    generation: 1,
    budget: DeadlineBudget.fromTimeout(5_000)
  };
}

function signalsOf(evidence: readonly EvidenceSignal[], kind: string): EvidenceSignal[] {
  return evidence.filter(signal => signal.kind === kind);
}

test("the framework-mybatis golden scenario is scored from real XML mapper evidence", async () => {
  const { loadScenarios, taskBlockingFiles } = await import("../../benchmark/golden-scenario.js");
  const scenarios = loadScenarios(path.resolve(dirname, "..", "..", "..", "golden", "framework-mybatis.scenarios.jsonl"));
  const scenario = scenarios[0]!;
  assert.ok(taskBlockingFiles(scenario).has("src/main/resources/mapper/OrderMapper.xml"));

  const router = await readyRouter();
  try {
    const mapper = file(scenario.anchor.file);
    const context = await frameworkContextFor(router, repoRoot, [anchor(mapper)], [mapper]);
    const result = await runFrameworkAdapters([mybatisAdapter], context);
    const xmlHits = result.outcome.evidence.filter(signal =>
      signal.candidateFile?.endsWith("src/main/resources/mapper/OrderMapper.xml")
      || signal.sourceFile?.endsWith("src/main/resources/mapper/OrderMapper.xml")
    );
    assert.ok(xmlHits.length > 0, "adapter must emit evidence against the real OrderMapper.xml");
    assert.equal(result.outcome.completion, "COMPLETE");
  } finally {
    await router.close();
  }
});

test("isActive is true for the MyBatis fixture (pom.xml dependency marker)", async () => {
  const router = await readyRouter();
  try {
    const context = await frameworkContextFor(router, repoRoot, [anchor(file("src/main/java/demo/OrderMapper.java"))], []);
    assert.equal(await mybatisAdapter.isActive(context), true);
  } finally {
    await router.close();
  }
});

test("isActive is false for a fully-indexed repo with no MyBatis build marker or Java facts", async () => {
  const plainRoot = mkdtempSync(path.join(tmpdir(), "mybatis-inactive-repo-"));
  write(plainRoot, "src/main/java/demo/Plain.java", "package demo;\nclass Plain {}\n");
  write(plainRoot, "pom.xml", "<project><artifactId>plain</artifactId></project>");
  const router = await readyRouterAt(plainRoot);
  try {
    const context = await frameworkContextFor(router, plainRoot, [anchor(path.join(plainRoot, "src/main/java/demo/Plain.java"))], []);
    assert.equal(await mybatisAdapter.isActive(context), false);
  } finally {
    await router.close();
  }
});

test("direct and runner MyBatis collection keep the same single-anchor contract", async () => {
  const router = await readyRouter();
  try {
    const mapper = file("src/main/java/demo/OrderMapper.java");
    const context = await frameworkContextFor(router, repoRoot, [anchor(mapper)], [mapper]);
    const direct = await mybatisAdapter.collect(context);
    const throughRunner = await runFrameworkAdapters([mybatisAdapter], context);

    assert.deepEqual(throughRunner.outcome.evidence, direct.outcome.evidence);
    assert.equal(throughRunner.outcome.completion, direct.outcome.completion);
    assert.deepEqual(throughRunner.metadata[mybatisAdapter.id], direct.metadata);
    assert.deepEqual(throughRunner.diagnostics, direct.diagnostics);
  } finally {
    await router.close();
  }
});

test("collect links OrderMapper's namespace, both statements, and their resolved parameter/resultMap types", async () => {
  const router = await readyRouter();
  try {
    const orderMapperFile = file("src/main/java/demo/OrderMapper.java");
    const orderMapperXml = file("src/main/resources/mapper/OrderMapper.xml");
    const orderEntityFile = file("src/main/java/demo/OrderEntity.java");
    const context = await frameworkContextFor(router, repoRoot, [anchor(orderMapperFile)], [orderMapperFile]);

    const result = await runFrameworkAdapters([mybatisAdapter], context);

    assert.equal(result.outcome.completion, "COMPLETE");
    const namespace = signalsOf(result.outcome.evidence, "MYBATIS_NAMESPACE");
    assert.equal(namespace.length, 1);
    assert.equal(namespace[0]!.candidateFile, orderMapperXml);
    assert.equal(namespace[0]!.sourceFile, orderMapperFile);

    const statementMethods = signalsOf(result.outcome.evidence, "MYBATIS_STATEMENT_METHOD");
    assert.equal(statementMethods.length, 2, "findById and insert are both unambiguous single-method matches");
    assert.ok(statementMethods.every(signal => signal.candidateFile === orderMapperXml));
    assert.ok(statementMethods.every(signal => signal.positions.length === 0), "a type anchor retains namespace fallback");

    // findById's parameterType (java.lang.Long) is not a repo type - no evidence.
    // insert's parameterType (demo.OrderEntity) resolves to a real repo file.
    const parameterType = signalsOf(result.outcome.evidence, "MYBATIS_PARAMETER_TYPE");
    assert.equal(parameterType.length, 1);
    assert.equal(parameterType[0]!.candidateFile, orderEntityFile);
    assert.equal(parameterType[0]!.sourceFile, orderMapperXml, "type-kind evidence sources from the XML resource, not the Java interface");

    // findById has no resultType (it uses resultMap instead); insert has no result at all.
    assert.equal(signalsOf(result.outcome.evidence, "MYBATIS_RESULT_TYPE").length, 0);

    const resultMap = signalsOf(result.outcome.evidence, "MYBATIS_RESULT_MAP");
    assert.equal(resultMap.length, 1);
    assert.equal(resultMap[0]!.candidateFile, orderEntityFile);

    const candidatePaths = new Set(result.outcome.evidence.map(signal => signal.candidateFile));
    assert.ok(candidatePaths.has(orderMapperXml));
    assert.ok(candidatePaths.has(orderEntityFile));
  } finally {
    await router.close();
  }
});

test("collect skips MYBATIS_STATEMENT_METHOD for an ambiguous overload but still emits its resultType evidence", async () => {
  const router = await readyRouter();
  try {
    const itemMapperFile = file("src/main/java/demo/ItemMapper.java");
    const itemMapperXml = file("src/main/resources/mapper/ItemMapper.xml");
    const itemEntityFile = file("src/main/java/demo/ItemEntity.java");
    const context = await frameworkContextFor(router, repoRoot, [anchor(itemMapperFile)], [itemMapperFile]);

    const result = await runFrameworkAdapters([mybatisAdapter], context);

    assert.equal(signalsOf(result.outcome.evidence, "MYBATIS_NAMESPACE").length, 1, "namespace evidence is type-level, unaffected by method ambiguity");
    assert.equal(
      signalsOf(result.outcome.evidence, "MYBATIS_STATEMENT_METHOD").length,
      0,
      "findAll is overloaded on ItemMapper - no single method can be claimed"
    );
    const resultType = signalsOf(result.outcome.evidence, "MYBATIS_RESULT_TYPE");
    assert.equal(resultType.length, 1);
    assert.equal(resultType[0]!.candidateFile, itemEntityFile);
    assert.equal(resultType[0]!.sourceFile, itemMapperXml);

    const candidatePaths = new Set(result.outcome.evidence.map(signal => signal.candidateFile));
    assert.ok(candidatePaths.has(itemMapperXml));
  } finally {
    await router.close();
  }
});

test("collect scopes MYBATIS_STATEMENT_METHOD to the anchored method, but not type-kind or namespace evidence", async () => {
  const router = await readyRouter();
  try {
    const orderMapperFile = file("src/main/java/demo/OrderMapper.java");
    const insertAnchor = anchor(orderMapperFile, { kind: "method", symbolName: "insert", line: 6 });
    const context = await frameworkContextFor(router, repoRoot, [insertAnchor], [orderMapperFile]);

    const result = await runFrameworkAdapters([mybatisAdapter], context);

    const statementMethods = signalsOf(result.outcome.evidence, "MYBATIS_STATEMENT_METHOD");
    assert.equal(statementMethods.length, 1, "only the anchored insert() method is rankable");
    assert.equal(statementMethods[0]!.detail, "OrderMapper.insert() statement");

    assert.equal(signalsOf(result.outcome.evidence, "MYBATIS_NAMESPACE").length, 1, "namespace evidence is not method-scoped");
    // Both findById's and insert's type-kind evidence still fire regardless of the method anchor.
    assert.equal(signalsOf(result.outcome.evidence, "MYBATIS_PARAMETER_TYPE").length, 1);
    assert.equal(signalsOf(result.outcome.evidence, "MYBATIS_RESULT_MAP").length, 1);
  } finally {
    await router.close();
  }
});

test("collect attributes each MyBatis statement to its originating method anchor", async () => {
  const router = await readyRouter();
  try {
    const orderMapperFile = file("src/main/java/demo/OrderMapper.java");
    const context = await frameworkContextFor(router, repoRoot, [
      anchor(orderMapperFile, { id: "A1", kind: "method", symbolName: "findById", line: 4 }),
      anchor(orderMapperFile, { id: "A2", kind: "method", symbolName: "insert", line: 6 })
    ], [orderMapperFile]);

    const result = await runFrameworkAdapters([mybatisAdapter], context);
    const statementMethods = signalsOf(result.outcome.evidence, "MYBATIS_STATEMENT_METHOD");
    assert.deepEqual(
      statementMethods.map(signal => [signal.detail, signal.anchorId, signal.positions]).sort(),
      [
        ["OrderMapper.findById() statement", "A1", [{ line: 10, column: 3 }]],
        ["OrderMapper.insert() statement", "A2", [{ line: 14, column: 3 }]]
      ]
    );
  } finally {
    await router.close();
  }
});

test("MyBatis read plans keep large mapper files visible while bounding method-specific XML windows", async t => {
  const root = mkdtempSync(path.join(tmpdir(), "mybatis-large-read-plan-"));
  const javaPath = "src/main/java/demo/Mapper.java";
  const xmlPath = "src/main/resources/Mapper.xml";
  const mapper = path.join(root, javaPath);
  const xml = path.join(root, xmlPath);
  const ids = ["F1", "F2"] as const;
  const methodNames = Array.from({ length: 8 }, (_, index) => `m${index}`);
  const statement = (name: string, predicates: number) => [
    `  <select id="${name}">`,
    "    SELECT * FROM x WHERE active = 1",
    ...Array.from({ length: predicates }, (_, index) =>
      `    AND x.column_${index} IN (SELECT eligible_id FROM accessible_rows WHERE x.owner_id = allowed_id)`),
    "  </select>"
  ];
  const statements = methodNames.map(name => statement(name, 27));
  const oversized = statement("oversized", 250);
  const medium = statement("medium", 87);
  const xmlLines = ['<mapper namespace="demo.Mapper">', ...statements.flat(), ...oversized, ...medium, "</mapper>"];
  write(root, "pom.xml", "<project><dependencies><dependency><groupId>org.mybatis</groupId></dependency></dependencies></project>");
  const adjacentMethods = "  int m6(); /* 中文🚀 */ int m7();";
  write(root, javaPath, ["package demo;", "public interface Mapper {", ...methodNames.slice(0, 6).map(name => `  int ${name}();`),
    adjacentMethods, "  int oversized();", "  int medium();", "}"].join("\n"));
  write(root, xmlPath, xmlLines.join("\n"));
  const router = await readyRouterAt(root);
  try {
    const adjacentAnchor = (methodName: string, id = "A1") => anchor(mapper, {
      id, kind: "method", methodName, line: 9, column: adjacentMethods.indexOf(methodName) + 1
    });
    const evidenceFor = async (requestAnchors: readonly ResolvedAnchor[]) => {
      const context = await frameworkContextFor(router, root, requestAnchors, [mapper]);
      return (await runFrameworkAdapters([mybatisAdapter], context)).outcome.evidence;
    };
    const planFor = async (requestAnchor: ResolvedAnchor, mode: "minimal" | "balanced") => {
      const normalized = normalizeEvidence(await evidenceFor([requestAnchor]), root);
      const files = materializeRankedCandidates([...normalized.values()], [requestAnchor], root);
      const plan = await buildReadPlan({
        files, ids: new Map([[mapper, ids[0]], [xml, ids[1]]]), javaIndex: router, generation: 1,
        options: {
          anchors: [{ file: mapper, line: requestAnchor.line, column: requestAnchor.column }],
          mode, profile: "mapper", semanticPolicy: "fast", semanticTimeoutMs: 500,
          focusModules: [], excludeModules: [], taskKeywords: [], testReadMode: "defer", crossModulePolicy: "auto"
        }
      });
      return plan.items.find(item => item.fileId === ids[1]);
    };
    await t.test("type anchor keeps the bounded namespace window", async () => {
      const entry = await planFor(anchor(mapper, { kind: "interface", symbolName: "Mapper", line: 2 }), "balanced");
      assert.ok(entry, "packing every statement would evict the mapper XML");
      assert.ok(entry.expectedEvidence.includes("MYBATIS_NAMESPACE"));
      assert.deepEqual(entry.ranges.map(range => [range.startLine, range.endLine]), [[1, 23]]);
    });
    const statementOrigins = async (requestAnchors: readonly ResolvedAnchor[]) =>
      signalsOf(await evidenceFor(requestAnchors), "MYBATIS_STATEMENT_METHOD")
        .map(signal => [signal.detail, signal.anchorId, signal.positions]).sort();
    await t.test("one same-line method anchor emits only its own statement evidence", async () => {
      assert.deepEqual(await statementOrigins([adjacentAnchor("m7")]), [
        ["Mapper.m7() statement", "A1", [{ line: 212, column: 3 }]]
      ]);
    });
    await t.test("two same-line method anchors own separate statement evidence", async () => {
      assert.deepEqual(await statementOrigins([adjacentAnchor("m6"), adjacentAnchor("m7", "A2")]), [
        ["Mapper.m6() statement", "A1", [{ line: 182, column: 3 }]],
        ["Mapper.m7() statement", "A2", [{ line: 212, column: 3 }]]
      ]);
    });
    await t.test("ordinary method anchor keeps the complete precise statement", async () => {
      const entry = await planFor(adjacentAnchor("m7"), "balanced");
      assert.ok(entry);
      const startLine = 2 + statements.slice(0, 7).flat().length;
      assert.deepEqual(entry.ranges.map(range => [range.startLine, range.endLine]), [[startLine, startLine + 29]]);
      assert.equal(entry.estimatedBytes, Buffer.byteLength(statement("m7", 27).join("\n") + "\n"));
    });
    await t.test("a method statement that fits balanced is returned in full", async () => {
      const count = Buffer.byteLength(medium.join("\n") + "\n");
      assert.ok(count > 4 * 1024 && count < 10 * 1024);
      const entry = await planFor(anchor(mapper, { kind: "method", methodName: "medium", line: 11 }), "balanced");
      assert.ok(entry);
      assert.equal(entry.estimatedBytes, count);
      const startLine = 2 + statements.flat().length + oversized.length;
      assert.deepEqual(entry.ranges.map(range => [range.startLine, range.endLine]), [[startLine, startLine + medium.length - 1]]);
    });
    await t.test("oversized method anchor keeps a bounded window in minimal and balanced modes", async () => {
      assert.ok(Buffer.byteLength(oversized.join("\n")) > 14 * 1024);
      for (const mode of ["minimal", "balanced"] as const) {
        const entry = await planFor(anchor(mapper, { kind: "method", methodName: "oversized", line: 10 }), mode);
        assert.ok(entry, `a single oversized statement must remain visible in ${mode}`);
        assert.ok(entry.expectedEvidence.includes("MYBATIS_STATEMENT_METHOD"));
        const startLine = 2 + statements.flat().length;
        assert.equal(entry.ranges[0]?.startLine, startLine);
        assert.ok(entry.estimatedBytes <= 4 * 1024);
        assert.ok(entry.ranges.every(range => range.endLine < startLine + oversized.length - 1
          && range.reason === "fixed-radius fallback"));
      }
    });
  } finally {
    await router.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("collect resolves a resultMap type through another mapper namespace", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "mybatis-cross-result-map-"));
  write(root, "pom.xml", "<project><dependencies><dependency><groupId>org.mybatis</groupId></dependency></dependencies></project>");
  write(root, "src/main/java/demo/OrderMapper.java", "package demo; public interface OrderMapper { OrderEntity find(); }\n");
  write(root, "src/main/java/demo/OrderEntity.java", "package demo; public class OrderEntity {}\n");
  write(root, "src/main/resources/mapper/OrderMapper.xml", '<mapper namespace="demo.OrderMapper"><select id="find" resultMap="demo.SharedMaps.OrderMap">select 1</select></mapper>');
  write(root, "src/main/resources/mapper/SharedMaps.xml", '<mapper namespace="demo.SharedMaps"><resultMap id="OrderMap" type="demo.OrderEntity"/></mapper>');
  const router = await readyRouterAt(root);
  try {
    const mapper = path.join(root, "src/main/java/demo/OrderMapper.java");
    const entity = path.join(root, "src/main/java/demo/OrderEntity.java");
    const result = await runFrameworkAdapters([mybatisAdapter], await frameworkContextFor(router, root, [anchor(mapper)], [mapper]));

    const resultMap = signalsOf(result.outcome.evidence, "MYBATIS_RESULT_MAP");
    assert.equal(resultMap.length, 1);
    assert.equal(resultMap[0]!.candidateFile, entity);
  } finally {
    await router.close();
  }
});

test("registering springAdapter alongside mybatisAdapter does not change MyBatis's evidence on a Spring-inactive fixture", async () => {
  const router = await readyRouter();
  try {
    const orderMapperFile = file("src/main/java/demo/OrderMapper.java");
    const context = await frameworkContextFor(router, repoRoot, [anchor(orderMapperFile)], [orderMapperFile]);

    const mybatisOnly = await runFrameworkAdapters([mybatisAdapter], context);
    const combined = await runFrameworkAdapters([mybatisAdapter, springAdapter], context);

    assert.deepEqual(combined.outcome.evidence, mybatisOnly.outcome.evidence);
    assert.equal(combined.metadata.spring, undefined, "springAdapter must not activate on the MyBatis fixture (no Spring build marker or import/annotation)");
  } finally {
    await router.close();
  }
});
