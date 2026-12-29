import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { buildSearchDocuments } from "../../discovery/search-document.js";
import { runSqlColdBuild } from "../../index-builder/cold-build.js";
import { applyBuilderJob } from "../../index-builder/incremental.js";
import { close, openIndexDb } from "../sql/driver.js";
import { readBundle, readMyBatisResources } from "../sql/rows.js";
import { ensureSchema, SCHEMA_VERSION } from "../sql/schema.js";

type StoredDocRow = {
  ownerPath: string;
  sourcePath: string;
  declarationId: string;
  kind: string;
  startLine: number;
  endLine: number;
};

function storedFrameworkDocs(db: ReturnType<typeof openIndexDb>, ownerPath: string): StoredDocRow[] {
  const rows = db.prepare(`
    SELECT op.text AS ownerPath, sp.text AS sourcePath, dsym.text AS declarationId,
           d.kind AS kind, d.start_line AS startLine, d.end_line AS endLine
    FROM search_doc d
    JOIN sym op ON op.id=d.path_sym
    JOIN sym sp ON sp.id=d.source_path_sym
    JOIN sym dsym ON dsym.id=d.declaration_sym
    WHERE op.text=? AND d.kind='framework-key'
    ORDER BY sp.text, d.start_line, d.end_line, dsym.text
  `).all(ownerPath) as StoredDocRow[];
  return rows.map(row => ({ ...row }));
}

async function createLargeMyBatisRepo(mapperCount: number, serviceCount: number): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "iod-mybatis-ns-"));
  const javaDir = path.join(root, "src/main/java/demo");
  const xmlDir = path.join(root, "src/main/resources/mappers");
  await mkdir(javaDir, { recursive: true });
  await mkdir(xmlDir, { recursive: true });
  await writeFile(path.join(root, "pom.xml"), "<project><modelVersion>4.0.0</modelVersion><groupId>demo</groupId><artifactId>demo</artifactId><version>1.0</version></project>\n", "utf8");

  for (let i = 0; i < mapperCount; i += 1) {
    await writeFile(
      path.join(javaDir, `OrderMapper${i}.java`),
      `package demo;\npublic interface OrderMapper${i} {\n  String findById(long id);\n}\n`,
      "utf8"
    );
    await writeFile(
      path.join(xmlDir, `OrderMapper${i}.xml`),
      `<?xml version="1.0" encoding="UTF-8"?>\n<mapper namespace="demo.OrderMapper${i}">\n  <select id="findById">SELECT * FROM orders_${i} WHERE id = #{id}</select>\n</mapper>\n`,
      "utf8"
    );
  }

  for (let i = 0; i < serviceCount; i += 1) {
    await writeFile(
      path.join(javaDir, `OrderService${i}.java`),
      `package demo;\npublic class OrderService${i} {\n  public String describe() { return "service-${i}"; }\n}\n`,
      "utf8"
    );
  }

  await writeFile(path.join(javaDir, "package-info.java"), "package demo;\n", "utf8");
  return root;
}

test("cold build matches flat-array search documents and incremental edits never decode unrelated mybatis_resource rows", async () => {
  assert.equal(SCHEMA_VERSION, 15);
  const mapperCount = 150;
  const serviceCount = 50;
  const repo = await createLargeMyBatisRepo(mapperCount, serviceCount);
  const dbDir = await mkdtemp(path.join(tmpdir(), "iod-mybatis-ns-db-"));
  const db = openIndexDb(path.join(dbDir, "index.sqlite"));
  try {
    ensureSchema(db);
    const coldResult = await runSqlColdBuild({ repoRoot: repo, db, generation: 1, batchSize: 50 });
    assert.equal(coldResult.ok, true);

    const mapperRel = "src/main/java/demo/OrderMapper42.java";
    const mapperXmlRel = "src/main/resources/mappers/OrderMapper42.xml";
    const serviceRel = "src/main/java/demo/OrderService7.java";
    const packageInfoRel = "src/main/java/demo/package-info.java";

    // Cold build output matches flat-array buildSearchDocuments bit-for-bit.
    const allResources = readMyBatisResources(db);
    assert.equal(allResources.length, mapperCount);
    const coldMapperBundle = readBundle(db, mapperRel);
    assert.ok(coldMapperBundle);
    const expectedFromFlat = buildSearchDocuments({ bundle: coldMapperBundle, myBatisResources: allResources })
      .filter(doc => doc.sourceKind === "framework-key")
      .map(doc => ({
        ownerPath: mapperRel,
        sourcePath: doc.source.relativePath,
        declarationId: doc.declarationId,
        kind: doc.sourceKind,
        startLine: doc.source.startLine,
        endLine: doc.source.endLine
      }));
    const coldMapperDocs = storedFrameworkDocs(db, mapperRel);
    assert.deepEqual(coldMapperDocs, expectedFromFlat);
    assert.equal(coldMapperDocs.length, 1);

    // Save the matching mapper's valid facts blob, then poison ALL mybatis_resource facts blobs
    // with invalid deflate bytes so any unexpected decodeFacts call throws immediately.
    const savedMapperBlob = (db.prepare("SELECT facts FROM mybatis_resource WHERE path=?").get(mapperXmlRel) as { facts: Uint8Array }).facts;
    db.prepare("UPDATE mybatis_resource SET facts=?").run(Buffer.from("not-deflate"));

    // 1. Non-mapper Java edit must perform zero mybatis_resource blob decompressions.
    await writeFile(
      path.join(repo, serviceRel),
      `package demo;\npublic class OrderService7 {\n  public String describe() { return "service-7-updated"; }\n}\n`,
      "utf8"
    );
    const nonMapperRefresh = await applyBuilderJob({
      repoRoot: repo,
      db,
      job: {
        id: 2,
        kind: "refresh",
        generation: 2,
        changed: [path.join(repo, serviceRel)],
        deleted: []
      }
    });
    assert.equal(nonMapperRefresh.ok, true, nonMapperRefresh.error);

    // 2. Java file with no declared types must skip mybatis_resource lookups entirely.
    await writeFile(path.join(repo, packageInfoRel), "/** updated package comment */\npackage demo;\n", "utf8");
    const noTypeRefresh = await applyBuilderJob({
      repoRoot: repo,
      db,
      job: {
        id: 3,
        kind: "refresh",
        generation: 3,
        changed: [path.join(repo, packageInfoRel)],
        deleted: []
      }
    });
    assert.equal(noTypeRefresh.ok, true, noTypeRefresh.error);

    // 3. Mapper interface edit must read and decode ONLY its matching namespace row
    //    while all 149 unrelated mybatis_resource rows remain poisoned.
    db.prepare("UPDATE mybatis_resource SET facts=? WHERE path=?").run(savedMapperBlob, mapperXmlRel);
    await writeFile(
      path.join(repo, mapperRel),
      `package demo;\n/** refreshed mapper */\npublic interface OrderMapper42 {\n  String findById(long id);\n}\n`,
      "utf8"
    );
    const mapperRefresh = await applyBuilderJob({
      repoRoot: repo,
      db,
      job: {
        id: 4,
        kind: "refresh",
        generation: 4,
        changed: [path.join(repo, mapperRel)],
        deleted: []
      }
    });
    assert.equal(mapperRefresh.ok, true, mapperRefresh.error);
    assert.deepEqual(storedFrameworkDocs(db, mapperRel), coldMapperDocs);
  } finally {
    close(db);
    await rm(repo, { recursive: true, force: true });
    await rm(dbDir, { recursive: true, force: true });
  }
});
