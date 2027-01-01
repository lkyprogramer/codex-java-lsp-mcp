import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { runSqlColdBuild } from "../../index-builder/cold-build.js";
import { applyBuilderJob } from "../../index-builder/incremental.js";
import {
  clearIndexData,
  DELTA_MYBATIS_SCOPE_META,
  parseDeltaMyBatisScope,
  readMeta,
  writeMeta
} from "../../index-builder/progress.js";
import { close, openIndexDb, type IndexDatabase } from "../sql/driver.js";
import { diffLogical, exportLogical, logicalDigest, logicalTableNames, validateLogicalTable } from "../sql/logical-export.js";
import { ensureSchema, SCHEMA_VERSION } from "../sql/schema.js";
import { deltaScopes } from "./seal-worker.js";

function selectedMyBatisPaths(db: IndexDatabase, scopes: Map<string, string | undefined>): string[] {
  if (!scopes.has("mybatis_resource")) return [];
  const where = scopes.get("mybatis_resource");
  const sql = where
    ? `SELECT t.path FROM main.mybatis_resource t WHERE ${where} ORDER BY t.path`
    : "SELECT t.path FROM main.mybatis_resource t ORDER BY t.path";
  return (db.prepare(sql).all() as Array<{ path: string }>).map(row => row.path);
}

function selectedGraphOwnerPaths(db: IndexDatabase, scopes: Map<string, string | undefined>): string[] {
  const where = scopes.get("kg_node_owner");
  assert.ok(where, "kg_node_owner scope must be present");
  const sql = `SELECT DISTINCT s.text AS path FROM main.kg_node_owner t JOIN main.sym s ON s.id=t.owner_sym WHERE ${where} ORDER BY s.text`;
  return (db.prepare(sql).all() as Array<{ path: string }>).map(row => row.path);
}

function validateDelta(db: IndexDatabase): void {
  const logical = new Set(logicalTableNames(db));
  for (const [table, where] of deltaScopes(db)) {
    if (logical.has(table)) validateLogicalTable(db, table, where);
  }
}

async function createMyBatisFixture() {
  const repo = await mkdtemp(path.join(tmpdir(), "delta-mybatis-scope-"));
  const javaDir = path.join(repo, "src/main/java/demo");
  const xmlDir = path.join(repo, "src/main/resources/mappers");
  await mkdir(javaDir, { recursive: true });
  await mkdir(xmlDir, { recursive: true });

  await writeFile(path.join(javaDir, "Service.java"), "package demo;\npublic class Service { public int run() { return 1; } }\n");
  await writeFile(path.join(javaDir, "OrderDto.java"), "package demo;\npublic class OrderDto { public long id; }\n");
  await writeFile(path.join(javaDir, "OrderMapper.java"), "package demo;\npublic interface OrderMapper { Object findOrder(); }\n");
  await writeFile(path.join(javaDir, "UserMapper.java"), "package demo;\npublic interface UserMapper { Object findUser(); }\n");
  await writeFile(
    path.join(xmlDir, "OrderMapper.xml"),
    `<mapper namespace="demo.OrderMapper">
  <select id="findOrder" resultType="demo.OrderDto">SELECT id FROM orders</select>
</mapper>\n`
  );
  await writeFile(
    path.join(xmlDir, "UserMapper.xml"),
    `<mapper namespace="demo.UserMapper">
  <select id="findUser">SELECT id FROM users</select>
</mapper>\n`
  );

  const dbPath = path.join(repo, "index.sqlite");
  const db = openIndexDb(dbPath);
  ensureSchema(db);
  await runSqlColdBuild({ repoRoot: repo, db, generation: 1 });
  return { repo, dbPath, db, javaDir, xmlDir };
}

test("unrelated Java edit records empty MyBatis delta scope, validates 0 mappers, and preserves logical parity", async () => {
  const f = await createMyBatisFixture();
  try {
    await writeFile(path.join(f.javaDir, "Service.java"), "package demo;\npublic class Service { public int run() { return 2; } }\n");
    const result = await applyBuilderJob({
      repoRoot: f.repo,
      db: f.db,
      job: { id: 1, kind: "refresh", generation: 2, changed: ["src/main/java/demo/Service.java"] }
    });
    assert.equal(result.ok, true, result.error);
    assert.equal(readMeta(f.db, "schemaVersion"), String(SCHEMA_VERSION));

    const marker = parseDeltaMyBatisScope(readMeta(f.db, DELTA_MYBATIS_SCOPE_META));
    assert.deepEqual(marker, { generation: 2, resourcePaths: [], ownerPaths: [] });

    const scopes = deltaScopes(f.db);
    assert.equal(scopes.has("mybatis_resource"), false);
    assert.deepEqual(selectedMyBatisPaths(f.db, scopes), []);
    assert.deepEqual(selectedGraphOwnerPaths(f.db, scopes), ["src/main/java/demo/Service.java"]);
    validateDelta(f.db);

    // Logical export ignores deltaMyBatisScope in meta and matches a fresh cold build.
    const fresh = openIndexDb(":memory:");
    try {
      ensureSchema(fresh);
      await runSqlColdBuild({ repoRoot: f.repo, db: fresh, generation: 1 });
      assert.deepEqual(diffLogical(exportLogical(f.db), exportLogical(fresh)), []);
      assert.equal(logicalDigest(f.db).digest, logicalDigest(fresh).digest);
    } finally {
      close(fresh);
    }

    // Corrupting an untouched mapper row is ignored by scoped delta validation, proving 0 mappers are scanned.
    f.db.exec("SAVEPOINT corrupt_untouched");
    try {
      f.db.prepare("UPDATE mybatis_resource SET facts=X'00' WHERE path=?").run("src/main/resources/mappers/OrderMapper.xml");
      assert.doesNotThrow(() => validateDelta(f.db));
    } finally {
      f.db.exec("ROLLBACK TO corrupt_untouched; RELEASE corrupt_untouched");
    }
  } finally {
    close(f.db);
    await rm(f.repo, { recursive: true, force: true });
  }
});

test("mapper XML add, edit (with quotes/non-ASCII), namespace rename, and delete record exact scope", async () => {
  const f = await createMyBatisFixture();
  try {
    // 1. Add a mapper XML with single quote and non-ASCII characters in its path.
    const specialRel = "src/main/resources/mappers/O'Reilly_订单Mapper.xml";
    const specialAbs = path.join(f.repo, specialRel);
    await writeFile(
      specialAbs,
      `<mapper namespace="demo.OrderMapper">
  <select id="findOrder">SELECT id FROM orders WHERE active = 1</select>
</mapper>\n`
    );
    const added = await applyBuilderJob({
      repoRoot: f.repo,
      db: f.db,
      job: { id: 1, kind: "resources", generation: 2, changed: [specialRel] }
    });
    assert.equal(added.ok, true, added.error);
    assert.deepEqual(parseDeltaMyBatisScope(readMeta(f.db, DELTA_MYBATIS_SCOPE_META)), {
      generation: 2,
      resourcePaths: [specialRel],
      ownerPaths: ["src/main/java/demo/OrderMapper.java"]
    });
    let scopes = deltaScopes(f.db);
    assert.deepEqual(selectedMyBatisPaths(f.db, scopes), [specialRel]);
    assert.deepEqual(selectedGraphOwnerPaths(f.db, scopes), ["src/main/java/demo/OrderMapper.java"]);
    validateDelta(f.db);

    // Corrupting the modified XML row must be caught by delta validation.
    f.db.exec("SAVEPOINT corrupt_added");
    try {
      f.db.prepare("UPDATE mybatis_resource SET facts=X'00' WHERE path=?").run(specialRel);
      assert.throws(() => validateDelta(f.db));
    } finally {
      f.db.exec("ROLLBACK TO corrupt_added; RELEASE corrupt_added");
    }

    // 2. Edit the XML in place.
    await writeFile(
      specialAbs,
      `<mapper namespace="demo.OrderMapper">
  <select id="findOrder">SELECT id FROM orders WHERE active = 2</select>
</mapper>\n`
    );
    const edited = await applyBuilderJob({
      repoRoot: f.repo,
      db: f.db,
      job: { id: 2, kind: "resources", generation: 3, changed: [specialRel] }
    });
    assert.equal(edited.ok, true, edited.error);
    assert.deepEqual(parseDeltaMyBatisScope(readMeta(f.db, DELTA_MYBATIS_SCOPE_META)), {
      generation: 3,
      resourcePaths: [specialRel],
      ownerPaths: ["src/main/java/demo/OrderMapper.java"]
    });
    validateDelta(f.db);

    // 3. Rename namespace from demo.OrderMapper to demo.UserMapper: both old and new Java owners are scoped.
    await writeFile(
      specialAbs,
      `<mapper namespace="demo.UserMapper">
  <select id="findUser">SELECT id FROM users WHERE active = 2</select>
</mapper>\n`
    );
    const renamed = await applyBuilderJob({
      repoRoot: f.repo,
      db: f.db,
      job: { id: 3, kind: "resources", generation: 4, changed: [specialRel] }
    });
    assert.equal(renamed.ok, true, renamed.error);
    assert.deepEqual(parseDeltaMyBatisScope(readMeta(f.db, DELTA_MYBATIS_SCOPE_META)), {
      generation: 4,
      resourcePaths: [specialRel],
      ownerPaths: ["src/main/java/demo/OrderMapper.java", "src/main/java/demo/UserMapper.java"]
    });
    scopes = deltaScopes(f.db);
    assert.deepEqual(selectedMyBatisPaths(f.db, scopes), [specialRel]);
    assert.deepEqual(selectedGraphOwnerPaths(f.db, scopes), [
      "src/main/java/demo/OrderMapper.java",
      "src/main/java/demo/UserMapper.java"
    ]);
    validateDelta(f.db);

    // 4. Delete the mapper XML: resourcePaths is empty, old namespace owner is still resynced and validated.
    await rm(specialAbs);
    const deleted = await applyBuilderJob({
      repoRoot: f.repo,
      db: f.db,
      job: { id: 4, kind: "resources", generation: 5, deleted: [specialRel] }
    });
    assert.equal(deleted.ok, true, deleted.error);
    assert.deepEqual(parseDeltaMyBatisScope(readMeta(f.db, DELTA_MYBATIS_SCOPE_META)), {
      generation: 5,
      resourcePaths: [],
      ownerPaths: ["src/main/java/demo/UserMapper.java"]
    });
    scopes = deltaScopes(f.db);
    assert.equal(scopes.has("mybatis_resource"), false);
    assert.deepEqual(selectedGraphOwnerPaths(f.db, scopes), ["src/main/java/demo/UserMapper.java"]);
    validateDelta(f.db);
  } finally {
    close(f.db);
    await rm(f.repo, { recursive: true, force: true });
  }
});

test("mixed Java and XML refresh merges applyResources(publish:false) with applyParsedRefresh", async () => {
  const f = await createMyBatisFixture();
  try {
    await writeFile(path.join(f.javaDir, "Service.java"), "package demo;\npublic class Service { public int run() { return 42; } }\n");
    await writeFile(
      path.join(f.xmlDir, "UserMapper.xml"),
      `<mapper namespace="demo.UserMapper">
  <select id="findUser">SELECT id, name FROM users</select>
</mapper>\n`
    );
    const result = await applyBuilderJob({
      repoRoot: f.repo,
      db: f.db,
      job: {
        id: 1,
        kind: "refresh",
        generation: 2,
        changed: ["src/main/java/demo/Service.java", "src/main/resources/mappers/UserMapper.xml"]
      }
    });
    assert.equal(result.ok, true, result.error);
    assert.deepEqual(parseDeltaMyBatisScope(readMeta(f.db, DELTA_MYBATIS_SCOPE_META)), {
      generation: 2,
      resourcePaths: ["src/main/resources/mappers/UserMapper.xml"],
      ownerPaths: ["src/main/java/demo/UserMapper.java"]
    });
    const scopes = deltaScopes(f.db);
    assert.deepEqual(selectedMyBatisPaths(f.db, scopes), ["src/main/resources/mappers/UserMapper.xml"]);
    assert.deepEqual(selectedGraphOwnerPaths(f.db, scopes), [
      "src/main/java/demo/Service.java",
      "src/main/java/demo/UserMapper.java"
    ]);
    validateDelta(f.db);
  } finally {
    close(f.db);
    await rm(f.repo, { recursive: true, force: true });
  }
});

test("Java type referenced by mapper XML (xmlTypeDependentPaths) and moved namespace declarations (namespaceDeclarers) are scoped", async () => {
  const f = await createMyBatisFixture();
  try {
    // 1. Change OrderDto (referenced only by OrderMapper.xml resultType, not imported in OrderMapper.java).
    await writeFile(path.join(f.javaDir, "OrderDto.java"), "package demo;\npublic class OrderDtoRenamed { public long id; }\n");
    const typeMoved = await applyBuilderJob({
      repoRoot: f.repo,
      db: f.db,
      job: { id: 1, kind: "refresh", generation: 2, changed: ["src/main/java/demo/OrderDto.java"] }
    });
    assert.equal(typeMoved.ok, true, typeMoved.error);
    const orderMapperGen = (f.db.prepare("SELECT generation FROM file WHERE path=?").get("src/main/java/demo/OrderMapper.java") as { generation: number }).generation;
    assert.equal(orderMapperGen, 1, "OrderMapper.java file.generation was not rewritten");
    assert.deepEqual(parseDeltaMyBatisScope(readMeta(f.db, DELTA_MYBATIS_SCOPE_META)), {
      generation: 2,
      resourcePaths: [],
      ownerPaths: ["src/main/java/demo/OrderMapper.java"]
    });
    let scopes = deltaScopes(f.db);
    assert.equal(scopes.has("mybatis_resource"), false);
    assert.deepEqual(selectedGraphOwnerPaths(f.db, scopes), [
      "src/main/java/demo/OrderDto.java",
      "src/main/java/demo/OrderMapper.java"
    ]);
    validateDelta(f.db);

    // 2. Add a second file declaring demo.UserMapper, then remove it: namespaceDeclarers must include UserMapper.java.
    const dupRel = "src/main/java/demo/UserMapperCopy.java";
    await writeFile(path.join(f.repo, dupRel), "package demo;\npublic interface UserMapper { Object findUser(); }\n");
    const addedDup = await applyBuilderJob({
      repoRoot: f.repo,
      db: f.db,
      job: { id: 2, kind: "refresh", generation: 3, changed: [dupRel] }
    });
    assert.equal(addedDup.ok, true, addedDup.error);
    const dupScope = parseDeltaMyBatisScope(readMeta(f.db, DELTA_MYBATIS_SCOPE_META));
    assert.equal(dupScope?.generation, 3);
    assert.ok(dupScope?.ownerPaths.includes("src/main/java/demo/UserMapper.java"));
    scopes = deltaScopes(f.db);
    assert.ok(selectedGraphOwnerPaths(f.db, scopes).includes("src/main/java/demo/UserMapper.java"));
    validateDelta(f.db);
  } finally {
    close(f.db);
    await rm(f.repo, { recursive: true, force: true });
  }
});

test("deltaScopes falls back to full mapper validation when meta marker is absent, malformed, or stale, and clearIndexData clears it", async () => {
  const f = await createMyBatisFixture();
  try {
    await writeFile(path.join(f.javaDir, "Service.java"), "package demo;\npublic class Service { public int run() { return 3; } }\n");
    const result = await applyBuilderJob({
      repoRoot: f.repo,
      db: f.db,
      job: { id: 1, kind: "refresh", generation: 2, changed: ["src/main/java/demo/Service.java"] }
    });
    assert.equal(result.ok, true, result.error);

    const assertFullFallback = (label: string) => {
      const scopes = deltaScopes(f.db);
      assert.equal(scopes.has("mybatis_resource"), true, `${label}: mybatis_resource must be present`);
      assert.equal(scopes.get("mybatis_resource"), undefined, `${label}: mybatis_resource must be unscoped`);
      assert.deepEqual(selectedMyBatisPaths(f.db, scopes), [
        "src/main/resources/mappers/OrderMapper.xml",
        "src/main/resources/mappers/UserMapper.xml"
      ], label);
      assert.deepEqual(selectedGraphOwnerPaths(f.db, scopes), [
        "src/main/java/demo/OrderMapper.java",
        "src/main/java/demo/Service.java",
        "src/main/java/demo/UserMapper.java"
      ], label);
    };

    // Absent marker
    f.db.prepare("DELETE FROM meta WHERE key=?").run(DELTA_MYBATIS_SCOPE_META);
    assertFullFallback("absent");

    // Stale generation
    writeMeta(f.db, DELTA_MYBATIS_SCOPE_META, JSON.stringify({ generation: 1, resourcePaths: [], ownerPaths: [] }));
    assertFullFallback("stale generation");

    // Malformed JSON
    writeMeta(f.db, DELTA_MYBATIS_SCOPE_META, "{not valid json");
    assertFullFallback("malformed json");

    // Malformed schema
    writeMeta(f.db, DELTA_MYBATIS_SCOPE_META, JSON.stringify({ generation: 2, resourcePaths: [123], ownerPaths: [] }));
    assertFullFallback("malformed schema");

    // clearIndexData clears the marker on full rebuilds
    writeMeta(f.db, DELTA_MYBATIS_SCOPE_META, JSON.stringify({ generation: 2, resourcePaths: [], ownerPaths: [] }));
    clearIndexData(f.db);
    assert.equal(readMeta(f.db, DELTA_MYBATIS_SCOPE_META), undefined);
  } finally {
    close(f.db);
    await rm(f.repo, { recursive: true, force: true });
  }
});
