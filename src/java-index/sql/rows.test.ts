import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { mkdtemp, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { parseJavaSourceFile } from "../java-index-file-parse.js";
import type { JavaFileBundle } from "../index-types.js";
import { extractMyBatisMapperFacts } from "../mybatis-xml-extractor.js";
import { createJavaParserBackend } from "../java-parser-backend.js";
import { DEFAULT_PARSE_TREE_CACHE_OPTIONS, ParseTreeCache } from "../builder/parse-cache.js";
import { close, openIndexDb, withTransaction } from "./driver.js";
import { dependencyFacts } from "./dependency-facts.js";
import { ensureSchema } from "./schema.js";
import { beginBundleMemo, endBundleMemo, forgetBundle, readBundle, readMyBatisResource, replaceBundleEdges, updateBundleFacts, writeBundle, writeMyBatisResource } from "./rows.js";

const dirname = import.meta.dirname;
const fixturesRoot = path.resolve(dirname, "..", "..", "..", "fixtures", "java-index-v2");

function listFiles(root: string, suffix: string): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(suffix)) out.push(path.relative(root, full).split(path.sep).join("/"));
    }
  };
  walk(root);
  return out.sort();
}

async function parseFixtures(): Promise<JavaFileBundle[]> {
  const backend = await createJavaParserBackend();
  const cache = new ParseTreeCache({ ...DEFAULT_PARSE_TREE_CACHE_OPTIONS, maxEntries: 8 });
  const resolvedRepoRoot = await realpath(fixturesRoot);
  const bundles: JavaFileBundle[] = [];
  for (const relativePath of listFiles(fixturesRoot, ".java")) {
    bundles.push(await parseJavaSourceFile({
      repoRoot: fixturesRoot,
      resolvedRepoRoot,
      inputPath: path.join(fixturesRoot, relativePath),
      generation: 1,
      backend,
      cache
    }));
  }
  return bundles;
}

test("writeBundle/readBundle round-trips java-index-v2 and matches JavaIndexStore.files()", async () => {
  const bundles = await parseFixtures();
  assert.equal(bundles.length, 27);
  const db = openIndexDb(":memory:");
  try {
    ensureSchema(db);
    for (const bundle of bundles) {
      writeBundle(db, bundle);
      const read = readBundle(db, bundle.file.relativePath);
      // Parse-time stat is workspace-local: observed on parse, never persisted as a fact.
      const { observed, ...facts } = bundle;
      assert.ok(observed, bundle.file.relativePath);
      assert.deepEqual(read, facts, bundle.file.relativePath);
    }
    const first = bundles[0]!;
    const rewritten = { ...first, file: { ...first.file, generation: 2, contentHash: "rewritten" } };
    writeBundle(db, rewritten);
    assert.deepEqual(readBundle(db, first.file.relativePath)?.file.generation, 2);
    assert.equal(db.prepare("SELECT count(*) AS n FROM file WHERE path=?").get(first.file.relativePath)?.n, 1);
  } finally {
    close(db);
  }
});

test("file surrogate ids stop at the safe-integer boundary", async () => {
  const [bundle] = await parseFixtures();
  const db = openIndexDb(":memory:");
  try {
    ensureSchema(db);
    db.prepare("INSERT INTO file(id, path, content_hash, generation, facts) VALUES (9007199254740991, 'edge.java', 'h', 1, x'00')").run();
    assert.throws(() => writeBundle(db, bundle!), /unsafe rowid|invalid rowid|too large/);
    assert.equal(db.prepare("SELECT count(*) AS n FROM file WHERE path=?").get(bundle!.file.relativePath)?.n, 0);
  } finally {
    close(db);
  }
});

async function parseSameFqnDuplicateModules(backend: Awaited<ReturnType<typeof createJavaParserBackend>>, cache: ParseTreeCache, root: string): Promise<{ a: JavaFileBundle; b: JavaFileBundle }> {
  const files = [
    { rel: "modA/src/main/java/demo/Shared.java", body: "package demo;\npublic class Shared {\n  void saveA() {\n  }\n  int valueA = 1;\n}\n" },
    { rel: "modB/src/main/java/demo/Shared.java", body: "package demo;\npublic class Shared {\n  void saveB() {\n  }\n  int valueB = 2;\n}\n" }
  ];
  const bundles = [] as JavaFileBundle[];
  for (const file of files) {
    await mkdir(path.join(root, path.dirname(file.rel)), { recursive: true });
    await writeFile(path.join(root, file.rel), file.body, "utf8");
    bundles.push(await parseJavaSourceFile({
      repoRoot: root,
      resolvedRepoRoot: await realpath(root),
      inputPath: path.join(root, file.rel),
      generation: 1,
      backend,
      cache
    }));
  }
  return { a: bundles[0]!, b: bundles[1]! };
}

function sortedTypeIds(db: import("node:sqlite").DatabaseSync): string[] {
  const rows = db.prepare(
    "SELECT s.text AS id FROM type t JOIN sym s ON s.id=t.sym ORDER BY s.text"
  ).all() as Array<{ id: string }>;
  return rows.map(row => row.id);
}

test("T02: parser-produced same-FQN declarations in different modules keep distinct source-scoped IDs", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "java-index-t02-samefqn-"));
  try {
    const backend = await createJavaParserBackend();
    const cache = new ParseTreeCache({ ...DEFAULT_PARSE_TREE_CACHE_OPTIONS, maxEntries: 4 });
    const { a, b } = await parseSameFqnDuplicateModules(backend, cache, root);
    assert.equal(a.types[0]!.fqn, "demo.Shared");
    assert.equal(b.types[0]!.fqn, "demo.Shared");
    const idA = a.types[0]!.typeId;
    const idB = b.types[0]!.typeId;
    assert.notEqual(idA, idB, "two parser-produced declarations with the same FQN must have distinct source-scoped ids");
    const db = openIndexDb(":memory:");
    try {
      ensureSchema(db);
      writeBundle(db, a);
      writeBundle(db, b);
      const types = db.prepare("SELECT count(*) AS n FROM type").get() as { n: number };
      assert.equal(types.n, 2, "each same-FQN declaration keeps its own type row");
      // Deleting file A's row (writeBundle's delete-then-insert path) must not
      // touch B's declaration or facts.
      db.prepare("DELETE FROM file WHERE path=?").run(a.file.relativePath);
      const remaining = db.prepare("SELECT count(*) AS n FROM type").get() as { n: number };
      assert.equal(remaining.n, 1);
      const readB = readBundle(db, b.file.relativePath);
      assert.ok(readB);
      assert.ok(readB.types.some(type => type.typeId === idB), "B's declaration survives A's deletion");
      assert.equal(readB!.methods.some(m => m.methodId.endsWith("#saveB()")), true);
    } finally {
      close(db);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("T02: AB and BA write orders produce the same ownership set", async () => {
  const backend = await createJavaParserBackend();
  const rootA = await mkdtemp(path.join(os.tmpdir(), "java-index-t02-ab-"));
  const rootB = await mkdtemp(path.join(os.tmpdir(), "java-index-t02-ba-"));
  try {
    const ab = await parseSameFqnDuplicateModules(backend, new ParseTreeCache({ ...DEFAULT_PARSE_TREE_CACHE_OPTIONS, maxEntries: 4 }), rootA);
    const ba = await parseSameFqnDuplicateModules(backend, new ParseTreeCache({ ...DEFAULT_PARSE_TREE_CACHE_OPTIONS, maxEntries: 4 }), rootB);
    const dbAb = openIndexDb(":memory:");
    const dbBa = openIndexDb(":memory:");
    try {
      ensureSchema(dbAb);
      ensureSchema(dbBa);
      writeBundle(dbAb, ab.a);
      writeBundle(dbAb, ab.b);
      writeBundle(dbBa, ba.b);
      writeBundle(dbBa, ba.a);
      const namesAb = sortedTypeIds(dbAb as unknown as import("node:sqlite").DatabaseSync);
      const namesBa = sortedTypeIds(dbBa as unknown as import("node:sqlite").DatabaseSync);
      assert.equal(namesAb.length, 2);
      assert.equal(namesBa.length, 2);
      assert.deepEqual(namesAb, namesBa, "ownership set must not depend on write order");
    } finally {
      close(dbAb);
      close(dbBa);
    }
  } finally {
    await rm(rootA, { recursive: true, force: true });
    await rm(rootB, { recursive: true, force: true });
  }
});

test("artificially injected identical type_id keeps the documented last-write-wins conflict policy", async () => {
  const bundles = await parseFixtures();
  const first = bundles[0]!;
  assert.ok(first.types.length > 0);
  const second = structuredClone(first);
  second.file = { ...second.file, relativePath: "dup/" + first.file.relativePath };
  // Inject the SAME declaration ids into the second file: a manual collision
  // (the parser never produces this for distinct source files).
  const db = openIndexDb(":memory:");
  try {
    ensureSchema(db);
    writeBundle(db, first);
    writeBundle(db, second);
    const files = db.prepare("SELECT count(*) AS n FROM file").get() as { n: number };
    const types = db.prepare("SELECT count(*) AS n FROM type").get() as { n: number };
    const owner = db.prepare(
      "SELECT f.path AS path FROM type t JOIN file f ON f.id=t.file_id JOIN sym s ON s.id=t.sym WHERE s.text=?"
    ).get(first.types[0]!.typeId) as { path: string };
    assert.equal(files.n, 2);
    assert.equal(types.n, first.types.length);
    assert.equal(owner.path, second.file.relativePath);
  } finally {
    close(db);
  }
});

test("a kept bundle is read again once a write touches its file row, edges or members, or the transaction rolls back", async () => {
  const bundles = await parseFixtures();
  const first = bundles.find(bundle => bundle.types.length > 0)!;
  const other = bundles.find(bundle => bundle !== first)!;
  const db = openIndexDb(":memory:");
  try {
    ensureSchema(db);
    for (const bundle of bundles) writeBundle(db, bundle);
    beginBundleMemo(db);
    const path0 = first.file.relativePath;
    const kept = readBundle(db, path0)!;
    assert.equal(readBundle(db, path0), kept, "unchanged rows are read once");
    assert.equal(readBundle(db, other.file.relativePath), readBundle(db, other.file.relativePath));

    updateBundleFacts(db, { ...kept, file: { ...kept.file, generation: 7 } });
    const updated = readBundle(db, path0)!;
    assert.notEqual(updated, kept);
    assert.equal(updated.file.generation, 7);

    const typeId = first.types[0]!.typeId;
    const edge = { edgeId: "", fromId: typeId, toId: typeId, kind: "DECLARES" as const, confidence: 1, range: first.types[0]!.range, sourceFile: path0, generation: 7, resolution: { kind: "AST_EXPLICIT" as const } };
    replaceBundleEdges(db, path0, [edge]);
    assert.deepEqual(readBundle(db, path0)!.edges.map(edge => edge.fromId), [typeId]);
    // The same edge written for another file moves its row there (duplicate FQNs).
    replaceBundleEdges(db, other.file.relativePath, [{ ...edge, sourceFile: other.file.relativePath }]);
    assert.deepEqual(readBundle(db, path0)!.edges, [], "an edge row moved away is not served from the file that held it");
    replaceBundleEdges(db, path0, [edge]);

    // A member row that moves to another file changes the bundle that held it.
    const holder = readBundle(db, path0)!;
    const thief = structuredClone(first);
    thief.file = { ...thief.file, relativePath: "dup/" + path0 };
    writeBundle(db, thief);
    assert.notEqual(readBundle(db, path0), holder);

    const beforeRollback = readBundle(db, other.file.relativePath)!;
    assert.throws(() => withTransaction(db, () => {
      writeBundle(db, { ...other, file: { ...other.file, generation: 9 } });
      assert.equal(readBundle(db, other.file.relativePath)!.file.generation, 9);
      throw new Error("abort");
    }), /abort/);
    assert.deepEqual(readBundle(db, other.file.relativePath), beforeRollback, "a rolled-back write is not served");

    forgetBundle(db, other.file.relativePath);
    db.prepare("DELETE FROM file WHERE path=?").run(other.file.relativePath);
    assert.equal(readBundle(db, other.file.relativePath), undefined);
    endBundleMemo(db);
    assert.notEqual(readBundle(db, path0), readBundle(db, path0), "outside a memo every read is fresh");
  } finally {
    endBundleMemo(db);
    close(db);
  }
});

test("an edge whose range only shifted keeps its row; a range another file holds still moves that row here", async () => {
  const bundles = await parseFixtures();
  const first = bundles.find(bundle => bundle.types.length > 0)!;
  const other = bundles.find(bundle => bundle !== first)!;
  const db = openIndexDb(":memory:");
  try {
    ensureSchema(db);
    for (const bundle of bundles) writeBundle(db, bundle);
    const path0 = first.file.relativePath, typeId = first.types[0]!.typeId;
    const at = (line: number) => ({ start: { line, column: 1 }, end: { line, column: 9 } });
    const edge = (line: number, confidence = 1) => ({ edgeId: "", fromId: typeId, toId: typeId, kind: "DECLARES" as const, confidence, range: at(line),
      sourceFile: path0, generation: 7, resolution: { kind: "AST_EXPLICIT" as const } });
    const rows = () => db.prepare("SELECT id, sl, confidence, generation FROM edge WHERE file_id=(SELECT id FROM file WHERE path=?) ORDER BY id").all(path0)
      .map(row => [Number(row.id), Number(row.sl), Number(row.confidence), Number(row.generation)]);
    replaceBundleEdges(db, path0, [edge(10), edge(20), edge(30)]);
    const ids = rows().map(row => row[0]);

    // Two lines inserted above: every range shifts, no row is replaced.
    replaceBundleEdges(db, path0, [edge(12), edge(22, 0.5), edge(32)].map(e => ({ ...e, generation: 8 })));
    assert.deepEqual(rows(), [[ids[0], 12, 1, 8], [ids[1], 22, 0.5, 8], [ids[2], 32, 1, 8]]);
    assert.deepEqual(readBundle(db, path0)!.edges.map(e => e.range?.start.line), [12, 22, 32]);

    // One edge kept, one removed, one new range: the leftover row takes the new range.
    replaceBundleEdges(db, path0, [edge(12), edge(40)]);
    assert.deepEqual(rows().map(row => row.slice(0, 2)), [[ids[0], 12], [ids[1], 40]]);

    // The target range belongs to another file (duplicate FQNs): that row moves here, as an insert did before.
    replaceBundleEdges(db, other.file.relativePath, [{ ...edge(50), sourceFile: other.file.relativePath }]);
    replaceBundleEdges(db, path0, [edge(12), edge(50)]);
    assert.deepEqual(readBundle(db, path0)!.edges.map(e => e.range?.start.line).sort(), [12, 50]);
    assert.deepEqual(readBundle(db, other.file.relativePath)!.edges.filter(e => e.fromId === typeId), []);
    assert.equal(rows().length, 2);
  } finally {
    close(db);
  }
});

const NO_FACTS_TABLES = ["edge", "kg_node", "kg_edge", "entity"] as const;
const TEXT_BLOB_ALLOW = new Set([
  "meta.key", "meta.value",
  "sym.hash", "sym.text",
  "file.path", "file.path_order", "file.content_hash", "file.source_root", "file.module", "file.source_set", "file.package", "file.parse_state", "file.facts",
  "type.fqn", "type.simple_name", "type.kind", "type.facts",
  "field.name", "field.facts",
  "method.name", "method.facts",
  "kg_node.simple_name",
  "entity.kind", "entity.fqn", "entity.simple_name", "entity.simple_name_lc",
  "mybatis_resource.path", "mybatis_resource.namespace", "mybatis_resource.content_hash", "mybatis_resource.facts",
  // T05: document kind is source metadata. Its freshness anchor is the source
  // row's content_hash (file or mybatis_resource), not a copy (MAC-05).
  "search_doc.kind",
  "source_root_coverage.root", "source_root_coverage.state",
  // R08 review: one row per resource XML ever examined (same shape as
  // mybatis_resource's path/hash), so reconcile can skip unchanged XML.
  "resource_scan.path", "resource_scan.content_hash",
  // v15: prefix-indexed import/annotation qualified names for repositoryFactMarkers.
  "fact_marker.qualified_name",
  // v18: indexed receiver-typed call-site method names for receiverCallerPaths.
  "receiver_call.name",
  // v19: indexed XML mapper type-reference names for xmlTypeDependentPaths.
  "mybatis_type_ref.name", "mybatis_type_ref.path"
]);

test("schema v5 has no facts on reconstructable tables and no extra TEXT/BLOB columns", () => {
  const db = openIndexDb(":memory:");
  try {
    ensureSchema(db);
    const tables = db.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
    ).all() as Array<{ name: string }>;
    for (const { name } of tables) {
      const columns = db.prepare(`PRAGMA table_info(${JSON.stringify(name)})`).all() as Array<{
        name: string;
        type: string;
      }>;
      if ((NO_FACTS_TABLES as readonly string[]).includes(name)) {
        assert.equal(columns.some(column => column.name === "facts"), false, `${name}.facts`);
      }
      for (const column of columns) {
        const affinity = column.type.toUpperCase();
        if (affinity !== "TEXT" && affinity !== "BLOB") continue;
        assert.ok(TEXT_BLOB_ALLOW.has(`${name}.${column.name}`), `${name}.${column.name} ${column.type}`);
      }
    }
  } finally {
    close(db);
  }
});

test("myBatisRow round-trips java-index-v2 mapper XML", () => {
  const db = openIndexDb(":memory:");
  try {
    ensureSchema(db);
    for (const relativePath of listFiles(fixturesRoot, ".xml").filter(p => p.includes("/mapper/"))) {
      const content = readFileSync(path.join(fixturesRoot, relativePath), "utf8");
      const resource = extractMyBatisMapperFacts({
        relativePath,
        content,
        contentHash: createHash("sha256").update(content, "utf8").digest("hex"),
        generation: 1
      });
      assert.ok(resource, relativePath);
      writeMyBatisResource(db, resource);
      assert.deepEqual(readMyBatisResource(db, relativePath), resource, relativePath);
    }
  } finally {
    close(db);
  }
});

test("T02: overloaded methods keep distinct owner-scoped IDs under one v2 owner", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "java-index-t02-overload-"));
  try {
    const backend = await createJavaParserBackend();
    const cache = new ParseTreeCache({ ...DEFAULT_PARSE_TREE_CACHE_OPTIONS, maxEntries: 4 });
    const rel = "src/main/java/demo/Over.java";
    await mkdir(path.join(root, path.dirname(rel)), { recursive: true });
    await writeFile(path.join(root, rel), [
      "package demo;",
      "public class Over {",
      "  int pick(int a) { return a; }",
      "  int pick(int a, int b) { return a + b; }",
      "}"
    ].join("\n"), "utf8");
    const bundle = await parseJavaSourceFile({
      repoRoot: root,
      resolvedRepoRoot: await realpath(root),
      inputPath: path.join(root, rel),
      generation: 1,
      backend,
      cache
    });
    const picks = bundle.methods.filter(method => method.name === "pick");
    assert.equal(picks.length, 2, "both overloads are parsed");
    const ids = picks.map(method => method.methodId);
    assert.notEqual(ids[0], ids[1], "overloads keep distinct owner-scoped method ids");
    const owner = bundle.types[0]!.typeId;
    assert.ok(owner.startsWith("type:v2:"), "owner is a v2 source-scoped id");
    for (const id of ids) {
      assert.ok(id.startsWith(`method:v3:${owner}#`), `method id ${id} is scoped under owner ${owner}`);
    }
    const db = openIndexDb(":memory:");
    try {
      ensureSchema(db);
      writeBundle(db, bundle);
      const read = readBundle(db, bundle.file.relativePath);
      assert.ok(read);
      const readPicks = read!.methods.filter(method => method.name === "pick");
      assert.equal(readPicks.length, 2, "both overloads survive the round trip under the same owner");
      assert.deepEqual(readPicks.map(method => method.methodId).sort(), [...ids].sort());
    } finally {
      close(db);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("T02: the same FQN in main and test source sets keeps source-set-isolated identities", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "java-index-t02-sourceSet-"));
  try {
    const backend = await createJavaParserBackend();
    const cache = new ParseTreeCache({ ...DEFAULT_PARSE_TREE_CACHE_OPTIONS, maxEntries: 4 });
    const files = [
      "src/main/java/demo/Svc.java",
      "src/test/java/demo/Svc.java"
    ];
    const bundles = [] as JavaFileBundle[];
    for (const rel of files) {
      await mkdir(path.join(root, path.dirname(rel)), { recursive: true });
      await writeFile(path.join(root, rel), "package demo;\npublic class Svc {\n  void run() {\n  }\n}\n", "utf8");
      bundles.push(await parseJavaSourceFile({
        repoRoot: root,
        resolvedRepoRoot: await realpath(root),
        inputPath: path.join(root, rel),
        generation: 1,
        backend,
        cache
      }));
    }
    const [main, testBundle] = [bundles[0]!, bundles[1]!];
    assert.equal(main.file.sourceSet, "main");
    assert.equal(testBundle.file.sourceSet, "test");
    assert.equal(main.types[0]!.fqn, testBundle.types[0]!.fqn, "both declarations share the FQN");
    assert.notEqual(main.types[0]!.typeId, testBundle.types[0]!.typeId, "source set isolation: same FQN in main/test keeps distinct ids");
    const db = openIndexDb(":memory:");
    try {
      ensureSchema(db);
      writeBundle(db, main);
      writeBundle(db, testBundle);
      const types = db.prepare("SELECT count(*) AS n FROM type").get() as { n: number };
      assert.equal(types.n, 2, "main and test declarations keep separate type rows");
      const readMain = readBundle(db, main.file.relativePath);
      const readTest = readBundle(db, testBundle.file.relativePath);
      assert.ok(readMain);
      assert.ok(readTest);
      assert.equal(readMain!.file.sourceSet, "main");
      assert.equal(readTest!.file.sourceSet, "test");
      assert.notEqual(readMain!.types[0]!.typeId, readTest!.types[0]!.typeId, "the round trip keeps the source sets apart");
    } finally {
      close(db);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

function countMemoQueries(db: ReturnType<typeof openIndexDb>): { readBundleRows: number; forgetEdgeHolder: number } {
  const counts = { readBundleRows: 0, forgetEdgeHolder: 0 };
  const originalPrepare = db.prepare.bind(db);
  db.prepare = ((sql: string) => {
    const stmt = originalPrepare(sql);
    if (sql === "SELECT id, facts FROM file WHERE path=?") {
      const originalGet = stmt.get.bind(stmt);
      stmt.get = ((...args: Parameters<typeof originalGet>) => {
        counts.readBundleRows += 1;
        return originalGet(...args);
      }) as typeof stmt.get;
    } else if (sql.startsWith("SELECT f.path AS path FROM edge e JOIN file f")) {
      const originalGet = stmt.get.bind(stmt);
      stmt.get = ((...args: Parameters<typeof originalGet>) => {
        counts.forgetEdgeHolder += 1;
        return originalGet(...args);
      }) as typeof stmt.get;
    }
    return stmt;
  }) as typeof db.prepare;
  return counts;
}

test("writeBundle, updateBundleFacts, and replaceBundleEdges write through to the active bundle memo", async () => {
  const bundles = await parseFixtures();
  const first = bundles.find(bundle => bundle.types.length > 0);
  assert.ok(first);
  const path0 = first.file.relativePath;
  const typeId = first.types[0]?.typeId;
  assert.ok(typeId);
  const db = openIndexDb(":memory:");
  try {
    ensureSchema(db);
    const counts = countMemoQueries(db);
    beginBundleMemo(db);

    writeBundle(db, first);
    const afterWrite = readBundle(db, path0);
    assert.equal(counts.readBundleRows, 0, "readBundle after writeBundle must hit write-through memo");
    assert.ok(afterWrite);
    assert.equal("observed" in afterWrite, false, "cached bundle must strip workspace-local observed stat");

    const edge = {
      edgeId: "",
      fromId: typeId,
      toId: typeId,
      kind: "DECLARES" as const,
      confidence: 1,
      range: first.types[0]?.range,
      sourceFile: "ignored-source-file.java",
      generation: 3,
      resolution: { kind: "AST_EXPLICIT" as const }
    };
    replaceBundleEdges(db, path0, [edge]);
    assert.equal(counts.forgetEdgeHolder, 0, "non-conflicting edge insert must not query forgetEdgeHolder");
    const afterEdges = readBundle(db, path0);
    assert.equal(counts.readBundleRows, 0, "readBundle after replaceBundleEdges must hit write-through memo");
    assert.ok(afterEdges);
    assert.equal(afterEdges.edges.length, 1);
    assert.equal(afterEdges.edges[0]?.sourceFile, path0);
    assert.ok(afterEdges.edges[0]?.edgeId.length && afterEdges.edges[0].edgeId !== "");

    updateBundleFacts(db, { ...afterEdges, file: { ...afterEdges.file, generation: 9 }, edges: [] });
    const afterFacts = readBundle(db, path0);
    assert.equal(counts.readBundleRows, 0, "readBundle after updateBundleFacts must hit write-through memo");
    assert.ok(afterFacts);
    assert.equal(afterFacts.file.generation, 9);
    assert.deepEqual(afterFacts.edges, afterEdges.edges, "updateBundleFacts must preserve cached edges");

    endBundleMemo(db);
    const uncached = readBundle(db, path0);
    assert.equal(counts.readBundleRows, 1);
    assert.deepEqual(afterFacts, uncached, "write-through memo bundle must match uncached SQLite read byte for byte");
  } finally {
    endBundleMemo(db);
    close(db);
  }
});

test("bounded bundle memo evicts older entries under capacity pressure and keeps memberPaths synchronized", async () => {
  const bundles = await parseFixtures();
  const sample = bundles.filter(bundle => bundle.types.length > 0).slice(0, 6);
  assert.equal(sample.length, 6);
  const db = openIndexDb(":memory:");
  try {
    ensureSchema(db);
    const counts = countMemoQueries(db);
    beginBundleMemo(db, 4);
    for (const bundle of sample) writeBundle(db, bundle);

    // Most recently written bundle is still in the bounded memo.
    const latest = sample[sample.length - 1];
    assert.ok(latest);
    const hit = readBundle(db, latest.file.relativePath);
    assert.ok(hit);
    assert.equal(counts.readBundleRows, 0, "latest bundle must remain cached");

    // Earliest bundle was evicted when capacity (4) rotated generations.
    const earliest = sample[0];
    assert.ok(earliest);
    const reloaded = readBundle(db, earliest.file.relativePath);
    assert.ok(reloaded);
    assert.equal(counts.readBundleRows, 1, "evicted bundle must reload from SQLite");
  } finally {
    endBundleMemo(db);
    close(db);
  }
});

test("conflict-only edge check skips forgetEdgeHolder on new edges and invalidates previous holder on duplicate-FQN takeover", async () => {
  const bundles = await parseFixtures();
  const first = bundles.find(bundle => bundle.types.length > 0);
  const other = bundles.find(bundle => bundle !== first && bundle.types.length > 0);
  assert.ok(first && other);
  const path0 = first.file.relativePath;
  const path1 = other.file.relativePath;
  const typeId = first.types[0]?.typeId;
  assert.ok(typeId);
  const db = openIndexDb(":memory:");
  try {
    ensureSchema(db);
    const counts = countMemoQueries(db);
    beginBundleMemo(db);
    writeBundle(db, first);
    writeBundle(db, other);

    const edge = {
      edgeId: "",
      fromId: typeId,
      toId: typeId,
      kind: "DECLARES" as const,
      confidence: 1,
      range: first.types[0]?.range,
      sourceFile: path0,
      generation: 1,
      resolution: { kind: "AST_EXPLICIT" as const }
    };
    replaceBundleEdges(db, path0, [edge]);
    assert.equal(counts.forgetEdgeHolder, 0, "first insert has no conflict");

    // Duplicate-FQN takeover: another file claims the exact same edge key.
    replaceBundleEdges(db, path1, [{ ...edge, sourceFile: path1 }]);
    assert.equal(counts.forgetEdgeHolder, 1, "conflict must run forgetEdgeHolder to evict previous holder");
    assert.deepEqual(readBundle(db, path0)?.edges, [], "previous edge holder must be invalidated");
    assert.equal(readBundle(db, path1)?.edges.length, 1, "new edge holder keeps normalized edge in memo");
  } finally {
    endBundleMemo(db);
    close(db);
  }
});

test("rolled-back writeBundle, updateBundleFacts, and replaceBundleEdges never serve uncommitted memo state", async () => {
  const bundles = await parseFixtures();
  const first = bundles.find(bundle => bundle.types.length > 0);
  assert.ok(first);
  const path0 = first.file.relativePath;
  const typeId = first.types[0]?.typeId;
  assert.ok(typeId);
  const db = openIndexDb(":memory:");
  try {
    ensureSchema(db);
    beginBundleMemo(db);
    writeBundle(db, first);
    const baseline = readBundle(db, path0);
    assert.ok(baseline);

    assert.throws(() => withTransaction(db, () => {
      updateBundleFacts(db, { ...baseline, file: { ...baseline.file, generation: 41 }, edges: [] });
      assert.equal(readBundle(db, path0)?.file.generation, 41);
      throw new Error("rollback-facts");
    }), /rollback-facts/);
    assert.deepEqual(readBundle(db, path0), baseline);

    const edge = {
      edgeId: "",
      fromId: typeId,
      toId: typeId,
      kind: "DECLARES" as const,
      confidence: 1,
      range: first.types[0]?.range,
      sourceFile: path0,
      generation: 42,
      resolution: { kind: "AST_EXPLICIT" as const }
    };
    assert.throws(() => withTransaction(db, () => {
      replaceBundleEdges(db, path0, [edge]);
      assert.equal(readBundle(db, path0)?.edges.length, 1);
      throw new Error("rollback-edges");
    }), /rollback-edges/);
    assert.deepEqual(readBundle(db, path0), baseline);

    assert.throws(() => withTransaction(db, () => {
      writeBundle(db, { ...baseline, file: { ...baseline.file, generation: 43 } });
      assert.equal(readBundle(db, path0)?.file.generation, 43);
      throw new Error("rollback-write");
    }), /rollback-write/);
    assert.deepEqual(readBundle(db, path0), baseline);
  } finally {
    endBundleMemo(db);
    close(db);
  }
});

test("edge memo preserves stored generations and row order through rewrites and annotation takeovers", async () => {
  const [first, other] = await parseFixtures();
  assert.ok(first && other);
  const a = first.file.relativePath;
  const b = other.file.relativePath;
  const db = openIndexDb(":memory:");
  try {
    ensureSchema(db);
    beginBundleMemo(db);
    const edge = (fromId: string, generation: number) => ({
      edgeId: "", fromId, toId: "external:例.Marker", kind: "ANNOTATED_WITH" as const,
      confidence: 1, sourceFile: a, generation, resolution: { kind: "AST_EXPLICIT" as const }
    });
    const markers = () => db.prepare(
      "SELECT f.path FROM fact_marker m JOIN file f ON f.id=m.file_id WHERE m.qualified_name=? ORDER BY f.id"
    ).all("例.Marker").map(row => row.path);
    writeBundle(db, { ...first, edges: [edge("x", 1), edge("y", 1)] });
    writeBundle(db, { ...other, edges: [] });
    const rewritten = [edge("y", 2), edge("x", 2)];
    assert.equal(replaceBundleEdges(db, a, rewritten), false);
    assert.deepEqual(readBundle(db, a)?.edges.map(e => [e.fromId, e.generation]), [["x", 1], ["y", 1]]);
    writeBundle(db, { ...first, edges: rewritten });
    assert.deepEqual(readBundle(db, a)?.edges.map(e => [e.fromId, e.generation]), [["x", 1], ["y", 1]]);

    replaceBundleEdges(db, b, [edge("z", 3), edge("x", 3)]);
    assert.deepEqual(markers(), [a, b], "the remaining edge still contributes the same marker");
    assert.deepEqual(readBundle(db, b)?.edges.map(e => e.fromId), ["x", "z"]);
    replaceBundleEdges(db, b, [edge("z", 4), ...rewritten]);
    assert.deepEqual(markers(), [b]);
    assert.deepEqual(readBundle(db, a)?.edges, []);
    const kept = readBundle(db, b)?.edges;
    endBundleMemo(db);
    assert.deepEqual(kept, readBundle(db, b)?.edges);
    replaceBundleEdges(db, a, [edge("x", 5), edge("y", 5), edge("z", 5)]);
    assert.deepEqual(markers(), [a], "takeover also cleans previous markers outside a memo");
    replaceBundleEdges(db, a, []);
    assert.deepEqual(markers(), []);
  } finally {
    endBundleMemo(db);
    close(db);
  }
});

test("duplicate members and nested declarations keep the same markers and order after memo eviction", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "java-index-duplicate-members-"));
  const db = openIndexDb(":memory:");
  try {
    ensureSchema(db);
    const inputPath = path.join(root, "Demo.java");
    await writeFile(inputPath, `class Demo {
      @例.Dropped int x;
      @例.Kept int x;
      @例.Dropped void run() {}
      class Inner { void nested() {} }
      @例.Kept void run() {}
      void last() {}
    }`);
    const bundle = await parseJavaSourceFile({
      repoRoot: root, resolvedRepoRoot: await realpath(root), inputPath, generation: 1,
      backend: await createJavaParserBackend(), cache: new ParseTreeCache()
    });
    assert.equal(bundle.methods.length, 4);
    assert.equal(bundle.fields.length, 2);
    const counts = countMemoQueries(db);
    beginBundleMemo(db);
    writeBundle(db, bundle);
    const verify = (wanted: string, expectedReads: number) => {
      const cached = readBundle(db, bundle.file.relativePath);
      assert.ok(cached);
      assert.equal(counts.readBundleRows, expectedReads);
      assert.deepEqual(cached.methods.map(method => method.name), ["run", "last", "nested"]);
      assert.equal(cached.fields.length, 1);
      assert.deepEqual(db.prepare("SELECT qualified_name FROM fact_marker").all().map(row => row.qualified_name), [wanted]);
      forgetBundle(db, bundle.file.relativePath);
      assert.deepEqual(readBundle(db, bundle.file.relativePath), cached);
      assert.equal(counts.readBundleRows, expectedReads + 1);
    };
    verify("例.Kept", 0);
    const methods = bundle.methods.map(method => ({
      ...method,
      annotations: method.annotations.map(annotation => annotation.name === "Kept"
        ? { ...annotation, name: "New", qualifiedName: "例.New" } : annotation)
    }));
    updateBundleFacts(db, { ...bundle, methods, fields: bundle.fields.map(field => ({ ...field, annotations: [] })) });
    verify("例.New", 1);
  } finally {
    endBundleMemo(db);
    close(db);
    await rm(root, { recursive: true, force: true });
  }
});

test("type_ref_name fallback flags and QUALIFIED_REF markers stay synced across writeBundle and updateBundleFacts", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "java-index-predicates-"));
  const db = openIndexDb(":memory:");
  try {
    ensureSchema(db);
    const inputPath = path.join(root, "src/main/java/com/acme/app/DemoRepository.java");
    await mkdir(path.dirname(inputPath), { recursive: true });
    await writeFile(inputPath, `package com.acme.app;
import com.acme.core.Config;
@UnqualAnn
@com.acme.ann.QualAnn
public class DemoRepository<T> extends BaseRepo<EntityArg> {
  Config explicitField;
  com.acme.qual.QualType qualField;
  com.例.pkg.UnicodeType unicodeField;
  T typeVarField;
  void run() {
    new CtorOnly();
    com.acme.recv.Helper.call();
  }
}
`);
    const parsed = await parseJavaSourceFile({
      repoRoot: root,
      resolvedRepoRoot: await realpath(root),
      inputPath,
      generation: 1,
      backend: await createJavaParserBackend(),
      cache: new ParseTreeCache()
    });
    assert.deepEqual([...dependencyFacts({ ...parsed, types: [], fields: [], methods: [] }).entries.keys()].sort(),
      ["Config", "acme", "com", "core"], "imports remain dependencies without declarations");
    writeBundle(db, parsed);
    const flagOf = (name: string) => {
      const row = db.prepare(
        "SELECT r.repo_wide AS repoWide, r.ctor AS ctor FROM type_ref_name r JOIN sym s ON s.id=r.name_sym WHERE s.text=?"
      ).get(name) as { repoWide: number; ctor: number } | undefined;
      return row ? { repoWide: Number(row.repoWide), ctor: Number(row.ctor) } : undefined;
    };
    const markersOf = (kind: number) => (db.prepare(
      "SELECT qualified_name AS name FROM fact_marker WHERE kind=? ORDER BY qualified_name"
    ).all(kind) as Array<{ name: string }>).map(row => row.name);

    // Before resolution, all JavaTypeRefs are UNRESOLVED so repo_wide=1.
    assert.deepEqual(flagOf("Config"), { repoWide: 1, ctor: 0 });
    assert.deepEqual(flagOf("UnqualAnn"), { repoWide: 1, ctor: 0 });
    assert.deepEqual(flagOf("EntityArg"), { repoWide: 1, ctor: 0 });
    assert.deepEqual(flagOf("CtorOnly"), { repoWide: 0, ctor: 1 });
    assert.deepEqual(markersOf(0), ["com.acme.core.Config"]);
    assert.deepEqual(markersOf(1), ["com.acme.ann.QualAnn"]);
    assert.deepEqual(markersOf(3), ["com.acme.qual.QualType", "com.acme.recv.Helper", "com.例.pkg.UnicodeType"]);

    // After phase-1 resolution, EXPLICIT_IMPORT clears repo_wide while AMBIGUOUS/TYPE_VARIABLE/REPO_UNIQUE_SIMPLE_NAME keep it.
    const resolved: JavaFileBundle = {
      ...parsed,
      types: parsed.types.map(type => ({
        ...type,
        extends: type.extends.map(ref => ({
          ...ref,
          resolution: { state: "RESOLVED_REPO" as const, typeId: "type:BaseRepo", strategy: "EXPLICIT_IMPORT" as const },
          typeArguments: ref.typeArguments.map(arg => ({
            ...arg,
            qualifiedName: "com.acme.domain.EntityArg",
            resolution: { state: "RESOLVED_REPO" as const, typeId: "type:EntityArg", strategy: "EXPLICIT_IMPORT" as const }
          }))
        }))
      })),
      fields: parsed.fields.map(field => {
        if (field.name === "explicitField") {
          return {
            ...field,
            type: { ...field.type, qualifiedName: "com.acme.core.Config", resolution: { state: "RESOLVED_REPO" as const, typeId: "type:Config", strategy: "EXPLICIT_IMPORT" as const } }
          };
        }
        if (field.name === "qualField") {
          return {
            ...field,
            type: { ...field.type, qualifiedName: "com.acme.qual.QualType", resolution: { state: "RESOLVED_REPO" as const, typeId: "type:QualType", strategy: "QUALIFIED" as const } }
          };
        }
        if (field.name === "unicodeField") {
          return {
            ...field,
            type: { ...field.type, resolution: { state: "RESOLVED_REPO" as const, typeId: "type:UnicodeType", strategy: "REPO_UNIQUE_SIMPLE_NAME" as const } }
          };
        }
        return {
          ...field,
          type: { ...field.type, resolution: { state: "TYPE_VARIABLE" as const, name: "T" } }
        };
      })
    };
    assert.equal(updateBundleFacts(db, resolved), true);
    assert.deepEqual(flagOf("Config"), { repoWide: 0, ctor: 0 }, "EXPLICIT_IMPORT clears repo_wide");
    assert.deepEqual(flagOf("QualType"), { repoWide: 0, ctor: 0 }, "QUALIFIED clears repo_wide");
    assert.deepEqual(flagOf("UnicodeType"), { repoWide: 1, ctor: 0 }, "REPO_UNIQUE_SIMPLE_NAME keeps repo_wide");
    assert.deepEqual(flagOf("T"), { repoWide: 1, ctor: 0 }, "TYPE_VARIABLE keeps repo_wide");
    assert.deepEqual(flagOf("UnqualAnn"), { repoWide: 1, ctor: 0 }, "unqualified annotation keeps repo_wide");
    assert.deepEqual(flagOf("EntityArg"), { repoWide: 1, ctor: 0 }, "repositoryEntityNames keeps repo_wide even when resolved");
    assert.deepEqual(flagOf("CtorOnly"), { repoWide: 0, ctor: 1 }, "constructor invocation keeps ctor");
    assert.deepEqual(markersOf(3), ["com.acme.qual.QualType", "com.acme.recv.Helper", "com.例.pkg.UnicodeType"]);
  } finally {
    close(db);
    await rm(root, { recursive: true, force: true });
  }
});
