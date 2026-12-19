import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { openIndexDb, close } from "../java-index/sql/driver.js";
import { ensureSchema } from "../java-index/sql/schema.js";
import { runSqlColdBuild } from "../index-builder/cold-build.js";
import { runStaticDiscovery } from "./query.js";
import { SqlJavaIndexClient } from "../java-index/sql/sql-client.js";

const SOURCE = `package com.acme;
import org.apache.ibatis.annotations.Select;
public interface ReviewMapper {
    String reviewExecution();

    @Select
    (/* 说明 */ """
        SELECT *
        FROM ai.review_execution
        WHERE description = 'FROM ai.in_string'
        -- FROM ai.in_comment
        """)
    Object load();

    @org.apache.ibatis.annotations.Delete("DELETE FROM ai.review_execution WHERE id = #{id}")
    void remove(int id);

    @com.acme.Select("SELECT * FROM ai.review_execution")
    Object unrelated();
}

interface DollarQuotedMapper {
    @Select("SELECT $$FROM ai.not_a_table$$ FROM ai.real_table")
    Object plain();

    @Select("""
        SELECT $TAG$FROM ai.in_tagged_text
            $tag$ JOIN ai.still_in_text
            $$ JOIN ai.also_in_text
            $TAG$
        FROM ai.real_table
        """)
    Object tagged();
}
`;

test("qualified table text returns annotation lines and binds only the MyBatis methods", async () => {
  const repoRoot = await mkdtemp(path.join(tmpdir(), "mybatis-table-fixture-"));
  try {
    const javaRoot = path.join(repoRoot, "src/main/java/com/acme");
    await mkdir(javaRoot, { recursive: true });
    await writeFile(path.join(javaRoot, "ReviewMapper.java"), SOURCE);
    const otherRoot = path.join(repoRoot, "src/main/java/com/zeta");
    await mkdir(otherRoot, { recursive: true });
    await writeFile(path.join(otherRoot, "ZetaReviewMapper.java"), `package com.zeta;
import org.apache.ibatis.annotations.Select;
public interface ZetaReviewMapper {
    @Select("SELECT * FROM ai.review_execution JOIN ai.other_table ON 1=1")
    Object loadOther();
}
`);
    const dbPath = path.join(repoRoot, "index.sqlite");
    const db = openIndexDb(dbPath);
    try {
      ensureSchema(db);
      await runSqlColdBuild({ repoRoot, db, generation: 1 });
    } finally {
      close(db);
    }
    const client = new SqlJavaIndexClient(repoRoot, dbPath);
    try {
      await client.open(1);
      for (const mode of ["auto", "text"] as const) {
        const diverse = await client.querySearch("ai.review_execution", { mode, limit: 2 });
        assert.deepEqual(diverse.hits.map(hit => hit.simpleName), ["load", "loadOther"], mode);
        assert.equal(diverse.selectionLimited, true);
        const full = await client.querySearch("ai.review_execution", { mode, limit: 3 });
        assert.deepEqual(full.hits.map(hit => hit.simpleName), ["load", "loadOther", "remove"], mode);
        assert.equal(full.selectionLimited, false);
      }
      const { hits } = await client.querySearch("ai.review_execution", { mode: "text", limit: 2,
        scope: { sourceRoots: ["src/main/java/com/acme"] } });
      assert.deepEqual(hits.map(hit => [hit.simpleName, hit.line, hit.evidence?.startLine, hit.evidence?.endLine, hit.evidence?.sourceKind]),
        [["load", 13, 9, 9, "mybatis-table"], ["remove", 16, 15, 15, "mybatis-table"]]);
      const result = await runStaticDiscovery(client, { repoRoot, query: "AI.REVIEW_EXECUTION", searchMode: "text", limit: 1 });
      assert.equal(result.selectionLimited, true);
      assert.deepEqual(result.candidates.map(candidate =>
        [candidate.declaration.name, candidate.matchedBy, candidate.evidenceRange?.startLine, candidate.preview?.trim()]),
      [["load", ["framework"], 9, "FROM ai.review_execution"]]);
      assert.equal((await client.querySearch("ai.review_execution", { mode: "exact", limit: 2 })).exact, "miss");
      const auto = await runStaticDiscovery(client, { repoRoot, query: "ai.review_execution", limit: 1 });
      assert.equal(auto.exact, undefined, "table evidence is never an exact Java declaration");
      assert.deepEqual(auto.candidates, result.candidates);
      assert.equal(auto.selectionLimited, true);
      const absent = await runStaticDiscovery(client, { repoRoot, query: "ai.unknown_execution" });
      assert.equal(absent.exact, "miss");
      assert.deepEqual(absent.candidates, []);
      const java = await runStaticDiscovery(client, { repoRoot, query: "com.acme.ReviewMapper" });
      assert.equal(java.exact, "match");
      const explicit = await runStaticDiscovery(client, { repoRoot, query: "ai.review_execution", searchMode: "exact" });
      assert.equal(explicit.exact, "miss");
      assert.deepEqual(explicit.candidates, []);
      for (const table of ["ai.in_string", "ai.in_comment", "ai.not_a_table", "ai.in_tagged_text", "ai.still_in_text", "ai.also_in_text"]) {
        assert.ok((await client.querySearch(table, { mode: "text", limit: 2 })).hits.every(hit => hit.evidence?.sourceKind !== "mybatis-table"), table);
      }
      const real = await client.querySearch("ai.real_table", { mode: "text", limit: 2 });
      assert.deepEqual(real.hits.map(hit => [hit.simpleName, hit.evidence?.startLine, hit.evidence?.sourceKind]), [
        ["plain", 23, "mybatis-table"], ["tagged", 31, "mybatis-table"]
      ]);
    } finally {
      await client.close();
    }
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});
