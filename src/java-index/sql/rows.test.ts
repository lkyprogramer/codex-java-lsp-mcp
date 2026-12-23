import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { mkdtemp, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { parseJavaSourceFile } from "../java-index-file-parse.js";
import type { JavaFileBundle } from "../index-types.js";
import { extractMyBatisMapperFacts } from "../mybatis-xml-extractor.js";
import { createJavaParserBackend } from "../java-parser-backend.js";
import { DEFAULT_PARSE_TREE_CACHE_OPTIONS, ParseTreeCache } from "../builder/parse-cache.js";
import { close, openIndexDb, withTransaction } from "./driver.js";
import { ensureSchema, SCHEMA_VERSION } from "./schema.js";
import { beginBundleMemo, endBundleMemo, FACT_MARKER_ANNOTATION, FACT_MARKER_IMPORT, forgetBundle, readBundle, readMyBatisResource, replaceBundleEdges, updateBundleFacts, writeBundle, writeMyBatisResource } from "./rows.js";

const dirname = path.dirname(fileURLToPath(import.meta.url));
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
  "file.path", "file.content_hash", "file.source_root", "file.module", "file.package", "file.parse_state", "file.facts",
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
  // v14: indexed import and annotation qualified names for bounded prefix lookups.
  "file_fact_marker.name"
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

test("schema v14 creates file_fact_marker and keeps markers synced across writeBundle, updateBundleFacts, and DELETE FROM file", async () => {
  assert.equal(SCHEMA_VERSION, 14);
  const [sample] = await parseFixtures();
  assert.ok(sample);
  const db = openIndexDb(":memory:");
  try {
    ensureSchema(db);
    const tableRow = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='file_fact_marker'").get() as { sql?: string } | undefined;
    const indexRow = db.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND name='file_fact_marker_file'").get() as { sql?: string } | undefined;
    assert.ok(tableRow?.sql?.includes("WITHOUT ROWID"), "file_fact_marker is WITHOUT ROWID");
    assert.ok(indexRow?.sql?.includes("file_fact_marker(file_id)"), "file_fact_marker_file indexes file_id");

    const rel = "src/main/java/demo/Markers.java";
    const fileId = `file:${rel}`;
    const typeId = `type:v2:${rel}#demo.Markers`;
    const fieldId = `field:v3:${typeId}#repo`;
    const methodId = `method:v3:${typeId}#handle(java.lang.String)`;
    const range = { start: { line: 1, column: 1 }, end: { line: 1, column: 10 } };
    const typeRef = {
      text: "String",
      simpleName: "String",
      qualifiedName: "java.lang.String",
      typeArguments: [],
      arrayDepth: 0,
      resolution: { state: "EXTERNAL" as const, qualifiedName: "java.lang.String", strategy: "JAVA_LANG" as const }
    };
    const makeBundle = (opts: {
      imports: string[];
      typeAnn?: string;
      fieldAnn?: string;
      methodAnn?: string;
      paramAnn?: string;
      generation: number;
    }): JavaFileBundle => ({
      file: {
        ...sample.file,
        fileId,
        relativePath: rel,
        imports: opts.imports.map((qualifiedName, i) => ({
          qualifiedName,
          wildcard: false,
          static: false,
          range: { start: { line: 2 + i, column: 1 }, end: { line: 2 + i, column: 30 } }
        })),
        topLevelTypeIds: [typeId],
        allTypeIds: [typeId],
        generation: opts.generation
      },
      types: [{
        typeId,
        fqn: "demo.Markers",
        simpleName: "Markers",
        kind: "class",
        fileId,
        range,
        modifiers: ["public"],
        annotations: opts.typeAnn ? [{ name: "T", qualifiedName: opts.typeAnn, range }, { name: "Unresolved", range }] : [],
        typeParameters: [],
        extends: [],
        implements: [],
        permits: [],
        fieldIds: [fieldId],
        methodIds: [methodId],
        confidence: 1
      }],
      fields: [{
        fieldId,
        ownerTypeId: typeId,
        name: "repo",
        type: typeRef,
        modifiers: ["private"],
        annotations: opts.fieldAnn ? [{ name: "F", qualifiedName: opts.fieldAnn, range }] : [],
        range
      }],
      methods: [{
        methodId,
        ownerTypeId: typeId,
        name: "handle",
        constructor: false,
        signatureKey: "handle(java.lang.String)",
        range,
        modifiers: ["public"],
        annotations: opts.methodAnn ? [{ name: "M", qualifiedName: opts.methodAnn, range }] : [],
        typeParameters: [],
        returnType: typeRef,
        parameters: [{
          name: "input",
          type: typeRef,
          varargs: false,
          annotations: opts.paramAnn ? [{ name: "P", qualifiedName: opts.paramAnn, range }] : [],
          range
        }],
        throws: [],
        callSites: [],
        localTypes: []
      }],
      edges: []
    });

    const markers = () => (db.prepare("SELECT kind, name FROM file_fact_marker ORDER BY kind, name").all() as Array<{ kind: number; name: string }>)
      .map(row => [Number(row.kind), row.name]);

    const initial = makeBundle({
      imports: ["org.springframework.stereotype.Service", "org.springframework.stereotype.Service", "java.util.List"],
      typeAnn: "org.springframework.stereotype.Service",
      fieldAnn: "org.springframework.beans.factory.annotation.Autowired",
      methodAnn: "org.springframework.web.bind.annotation.GetMapping",
      paramAnn: "org.springframework.web.bind.annotation.RequestParam",
      generation: 1
    });
    writeBundle(db, initial);
    assert.deepEqual(markers(), [
      [FACT_MARKER_IMPORT, "java.util.List"],
      [FACT_MARKER_IMPORT, "org.springframework.stereotype.Service"],
      [FACT_MARKER_ANNOTATION, "org.springframework.beans.factory.annotation.Autowired"],
      [FACT_MARKER_ANNOTATION, "org.springframework.stereotype.Service"],
      [FACT_MARKER_ANNOTATION, "org.springframework.web.bind.annotation.GetMapping"],
      [FACT_MARKER_ANNOTATION, "org.springframework.web.bind.annotation.RequestParam"]
    ]);

    // updateBundleFacts with identical markers reports no changes.
    assert.equal(updateBundleFacts(db, initial), false);

    // updateBundleFacts adding/replacing resolved annotation qualifiedName updates only the diff.
    const resolved = makeBundle({
      imports: ["java.util.List"],
      typeAnn: "org.apache.ibatis.annotations.Mapper",
      fieldAnn: "org.springframework.beans.factory.annotation.Autowired",
      methodAnn: "org.apache.ibatis.annotations.Select",
      paramAnn: "org.apache.ibatis.annotations.Param",
      generation: 2
    });
    assert.equal(updateBundleFacts(db, resolved), true);
    assert.deepEqual(markers(), [
      [FACT_MARKER_IMPORT, "java.util.List"],
      [FACT_MARKER_ANNOTATION, "org.apache.ibatis.annotations.Mapper"],
      [FACT_MARKER_ANNOTATION, "org.apache.ibatis.annotations.Param"],
      [FACT_MARKER_ANNOTATION, "org.apache.ibatis.annotations.Select"],
      [FACT_MARKER_ANNOTATION, "org.springframework.beans.factory.annotation.Autowired"]
    ]);

    // writeBundle on existing file removes deleted markers and adds new ones.
    const edited = makeBundle({
      imports: ["com.example.Custom"],
      typeAnn: "com.example.CustomAnn",
      generation: 3
    });
    writeBundle(db, edited);
    assert.deepEqual(markers(), [
      [FACT_MARKER_IMPORT, "com.example.Custom"],
      [FACT_MARKER_ANNOTATION, "com.example.CustomAnn"]
    ]);

    // DELETE FROM file cascades to file_fact_marker with zero orphans.
    db.prepare("DELETE FROM file WHERE path=?").run(rel);
    assert.deepEqual(markers(), []);
  } finally {
    close(db);
  }
});
