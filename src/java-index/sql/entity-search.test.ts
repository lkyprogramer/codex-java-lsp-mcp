import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { realpath } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { buildStaticEdges, resolveFileRefs } from "../edge-builder.js";
import { recordsFromBundle, type EntityRecord } from "../entity-search.js";
import { searchEntities } from "../../test-support/entity-search-oracle.js";
import type { JavaFileBundle, JavaTypeFacts } from "../index-types.js";
import { parseJavaSourceFile } from "../java-index-file-parse.js";
import { createJavaParserBackend } from "../java-parser-backend.js";
import { buildTypeRegistryView, JavaNameResolver } from "../name-resolver.js";
import { DEFAULT_PARSE_TREE_CACHE_OPTIONS, ParseTreeCache } from "../builder/parse-cache.js";
import { close, openIndexDb, type IndexDatabase } from "./driver.js";
import { replaceAllEntities } from "./entity-tokens.js";
import { SqlEntitySearch } from "./entity-search.js";
import { SCHEMA_VERSION, ensureSchema, schemaVersionsMatch } from "./schema.js";
import { commitSearchDocStats, rebuildSearchDocDf, replaceSearchDocuments } from "./search-docs.js";

const dirname = import.meta.dirname;
const fixturesRoot = path.resolve(dirname, "..", "..", "..", "fixtures", "java-index-v2");
const goldenPath = path.resolve(dirname, "..", "..", "..", "golden", "java-index-v2.scenarios.jsonl");

function listJavaFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".java")) out.push(path.relative(root, full).split(path.sep).join("/"));
    }
  };
  walk(root);
  return out.sort();
}

async function loadRecords(): Promise<EntityRecord[]> {
  const backend = await createJavaParserBackend();
  const cache = new ParseTreeCache({ ...DEFAULT_PARSE_TREE_CACHE_OPTIONS, maxEntries: 8 });
  const resolvedRepoRoot = await realpath(fixturesRoot);
  const parsed: JavaFileBundle[] = [];
  for (const relativePath of listJavaFiles(fixturesRoot)) {
    parsed.push(await parseJavaSourceFile({
      repoRoot: fixturesRoot,
      resolvedRepoRoot,
      inputPath: path.join(fixturesRoot, relativePath),
      generation: 1,
      backend,
      cache
    }));
  }
  const registry = buildTypeRegistryView(parsed.flatMap(bundle => bundle.types), parsed.flatMap(bundle => bundle.methods));
  const resolver = new JavaNameResolver(registry);
  const byId = registry.byId as Map<string, JavaTypeFacts>;
  const records: EntityRecord[] = [];
  for (const raw of parsed) {
    const next = resolveFileRefs(raw, resolver, registry);
    for (const type of next.types) byId.set(type.typeId, type);
    records.push(...recordsFromBundle({ ...next, edges: buildStaticEdges(next, registry, resolver) }));
  }
  return records;
}

function goldenTasks(): string[] {
  const lines = readFileSync(goldenPath, "utf8").split("\n").filter(Boolean);
  const tasks: string[] = [];
  for (const line of lines) {
    const row = JSON.parse(line) as { name?: string; anchor?: { taskKeywords?: string[] } };
    if (row.name) tasks.push(row.name);
    const keywords = row.anchor?.taskKeywords ?? [];
    if (keywords.length > 0) tasks.push(keywords.join(" "));
  }
  return tasks;
}

function collectTasks(records: readonly EntityRecord[]): string[] {
  const tasks = new Set<string>([
    "",
    "the",
    "zzzz-no-such-token",
    "please open demo.pay.ApplyPayService for the Pay flow",
    ...goldenTasks()
  ]);
  for (const entity of records) {
    tasks.add(entity.simpleName);
    if (entity.fqn) {
      tasks.add(entity.fqn);
      tasks.add(`please inspect ${entity.fqn}`);
    }
  }
  return [...tasks];
}

test("SqlEntitySearch matches searchEntities on java-index-v2 for ≥50 tasks", async () => {
  const records = await loadRecords();
  const db = openIndexDb(":memory:");
  try {
    ensureSchema(db);
    replaceAllEntities(db, records);
    const sql = new SqlEntitySearch(db);
    const tasks = collectTasks(records);
    assert.ok(tasks.length >= 50, `need ≥50 tasks, got ${tasks.length}`);
    for (const task of tasks) {
      assert.deepEqual(sql.search(task), searchEntities(records, task), task);
      assert.deepEqual(sql.search(task, 1), searchEntities(records, task, 1), `limit1:${task}`);
      assert.deepEqual(sql.search(task, 99), searchEntities(records, task, 99), `limit99:${task}`);
    }
    assert.deepEqual(sql.search("OrderService", 0), searchEntities(records, "OrderService", 0));
    assert.equal(sql.search("OrderService", 0).length, sql.search("OrderService", 1).length);
  } finally {
    close(db);
  }
});

function explainDetails(db: IndexDatabase, sql: string): string[] {
  const rows = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as Array<{ detail?: unknown }>;
  return rows.map(row => String(row.detail ?? ""));
}

const SCOPE_PREDICATE =
  " AND EXISTS (SELECT 1 FROM sym ps WHERE ps.id=e.path_sym AND ((ps.text=? OR substr(ps.text, 1, length(?))=?)))";

const POSTING_PLAN_CHECKS: ReadonlyArray<{ name: string; sql: string; index: string }> = [
  {
    name: "rankBm25 batch (ident_len)",
    sql: `SELECT t.entity_sym AS entitySym, t.tf AS tf, e.ident_len AS len
          FROM entity_token t JOIN entity e ON e.sym=t.entity_sym
          WHERE t.field=? AND t.token_sym=? AND t.entity_sym>? ORDER BY t.entity_sym LIMIT ?`,
    index: "entity_token_lookup"
  },
  {
    name: "rankBm25 batch (chunk_len)",
    sql: `SELECT t.entity_sym AS entitySym, t.tf AS tf, e.chunk_len AS len
          FROM entity_token t JOIN entity e ON e.sym=t.entity_sym
          WHERE t.field=? AND t.token_sym=? AND t.entity_sym>? ORDER BY t.entity_sym LIMIT ?`,
    index: "entity_token_lookup"
  },
  {
    name: "rankBm25 scoped page (ident_len)",
    sql: `SELECT t.entity_sym AS entitySym, t.tf AS tf, e.ident_len AS len
          FROM entity_token t JOIN entity e ON e.sym=t.entity_sym
          WHERE t.field=? AND t.token_sym=? AND t.entity_sym>? AND t.entity_sym<=?${SCOPE_PREDICATE}`,
    index: "entity_token_lookup"
  },
  {
    name: "rankBm25 scoped page (chunk_len)",
    sql: `SELECT t.entity_sym AS entitySym, t.tf AS tf, e.chunk_len AS len
          FROM entity_token t JOIN entity e ON e.sym=t.entity_sym
          WHERE t.field=? AND t.token_sym=? AND t.entity_sym>? AND t.entity_sym<=?${SCOPE_PREDICATE}`,
    index: "entity_token_lookup"
  },
  {
    name: "docHits batch",
    sql: `SELECT t.doc_id AS docId, t.tf AS tf, d.token_len AS docLen, d.declaration_sym AS declarationSym, d.source_path_sym AS sourcePathSym
          FROM search_doc_token t JOIN search_doc d ON d.id=t.doc_id
          WHERE t.token_sym=? AND t.doc_id>? ORDER BY t.doc_id LIMIT ?`,
    index: "search_doc_token_lookup"
  },
  {
    name: "docHits scoped page",
    sql: `SELECT t.doc_id AS docId, t.tf AS tf, d.token_len AS docLen, d.declaration_sym AS declarationSym, d.source_path_sym AS sourcePathSym
          FROM search_doc_token t JOIN search_doc d ON d.id=t.doc_id JOIN entity e ON e.sym=d.declaration_sym
          WHERE t.token_sym=? AND t.doc_id>? AND t.doc_id<=?${SCOPE_PREDICATE}`,
    index: "search_doc_token_lookup"
  }
];

function populatePostingCorpus(db: IndexDatabase, records: readonly EntityRecord[]): void {
  replaceAllEntities(db, records);
  const byPath = new Map<string, EntityRecord[]>();
  for (const record of records) {
    const list = byPath.get(record.relativePath) ?? [];
    list.push(record);
    byPath.set(record.relativePath, list);
  }
  for (const [relativePath, group] of byPath) {
    replaceSearchDocuments(
      db,
      relativePath,
      group.map((record, index) => ({
        documentId: `doc:${record.entityId}`,
        declarationId: record.entityId,
        path: relativePath,
        source: { relativePath, contentHash: "h", startLine: index + 1, endLine: index + 1 },
        contentHash: "h",
        representationVersion: 2,
        sourceKind: "comment",
        startLine: index + 1,
        endLine: index + 1,
        normalizedText: `${record.simpleName} order ledger payment ${index % 2 === 0 ? "order ledger" : "refund"}`
      }))
    );
  }
  rebuildSearchDocDf(db);
  commitSearchDocStats(db);
}

test("covering posting lookup indexes eliminate primary-table hops and preserve exact hit parity", async () => {
  const baseRecords = await loadRecords();
  const nonAsciiRecord: EntityRecord = {
    entityId: "type:模块_α/订单Service.java:demo.订单Service",
    kind: "type",
    fqn: "demo.订单Service",
    simpleName: "订单Service",
    relativePath: "模块_α/订单Service.java",
    identifierTokens: ["订单", "service", "order"],
    chunkTokens: ["订单", "order", "ledger", "payment"]
  };
  const records = [...baseRecords, nonAsciiRecord];

  const coveringDb = openIndexDb(":memory:");
  const legacyDb = openIndexDb(":memory:");
  try {
    ensureSchema(coveringDb);
    populatePostingCorpus(coveringDb, records);

    // Build an identical corpus with v13 non-covering lookup indexes to verify
    // both that the plan check catches missing tf and that results match exactly.
    ensureSchema(legacyDb);
    legacyDb.exec(`
      DROP INDEX entity_token_lookup;
      CREATE INDEX entity_token_lookup ON entity_token(field, token_sym);
      DROP INDEX search_doc_token_lookup;
      CREATE INDEX search_doc_token_lookup ON search_doc_token(token_sym);
    `);
    populatePostingCorpus(legacyDb, records);

    for (const check of POSTING_PLAN_CHECKS) {
      const coveringPlan = explainDetails(coveringDb, check.sql);
      assert.ok(
        coveringPlan.some(detail => detail.includes(`USING COVERING INDEX ${check.index}`)),
        `${check.name} expected USING COVERING INDEX ${check.index}, got: ${coveringPlan.join(" ; ")}`
      );
      assert.ok(
        coveringPlan.every(detail => !detail.includes("USE TEMP B-TREE")),
        `${check.name} must not use a temporary B-tree sort, got: ${coveringPlan.join(" ; ")}`
      );

      const legacyPlan = explainDetails(legacyDb, check.sql);
      assert.ok(
        legacyPlan.every(detail => !detail.includes(`USING COVERING INDEX ${check.index}`)),
        `legacy v13 index should not be covering for ${check.name}, got: ${legacyPlan.join(" ; ")}`
      );
    }

    // Incremental file sync queries must keep their primary-key plans.
    const entitySyncPlan = explainDetails(coveringDb, "SELECT field, token_sym AS token, tf FROM entity_token WHERE entity_sym=?");
    assert.ok(
      entitySyncPlan.some(detail => detail.includes("USING PRIMARY KEY")),
      `entity_token incremental sync expected PRIMARY KEY plan, got: ${entitySyncPlan.join(" ; ")}`
    );
    const docSyncPlan = explainDetails(coveringDb, "SELECT token_sym AS token, tf FROM search_doc_token WHERE doc_id=?");
    assert.ok(
      docSyncPlan.some(detail => detail.includes("USING PRIMARY KEY")),
      `search_doc_token incremental sync expected PRIMARY KEY plan, got: ${docSyncPlan.join(" ; ")}`
    );

    const coveringSearch = new SqlEntitySearch(coveringDb);
    const legacySearch = new SqlEntitySearch(legacyDb);
    const queries: ReadonlyArray<{
      label: string;
      task: string;
      limit: number;
      mode: "auto" | "exact" | "text";
      options?: Parameters<SqlEntitySearch["searchDetailed"]>[3];
    }> = [
      { label: "empty", task: "", limit: 10, mode: "text" },
      { label: "broad text", task: "order ledger payment", limit: 20, mode: "text" },
      { label: "pay flow", task: "pay order service refund", limit: 15, mode: "text" },
      { label: "non-ascii", task: "订单 order ledger", limit: 10, mode: "text" },
      {
        label: "scoped text",
        task: "order ledger",
        limit: 20,
        mode: "text",
        options: { scope: { sourceRoots: ["src", "模块_α"] } }
      },
      {
        label: "posting budget",
        task: "order ledger payment",
        limit: 20,
        mode: "text",
        options: { budget: { maxPostings: 5, remainingMs: () => 10_000 } }
      },
      {
        label: "exhausted deadline",
        task: "order ledger",
        limit: 20,
        mode: "text",
        options: { budget: { maxPostings: 100, remainingMs: () => 0 } }
      }
    ];

    for (const q of queries) {
      const actual = coveringSearch.searchDetailed(q.task, q.limit, q.mode, q.options);
      const expected = legacySearch.searchDetailed(q.task, q.limit, q.mode, q.options);
      const normalize = (result: typeof actual) => ({
        hits: result.hits,
        truncated: result.truncated,
        stopReason: result.stopReason,
        selectionLimited: result.selectionLimited,
        work: result.work,
        generation: result.generation,
        traceStages: (result.trace ?? []).map(({ operation, visited }) => ({ operation, visited }))
      });
      assert.deepEqual(normalize(actual), normalize(expected), `hit parity mismatch for ${q.label}`);
      if (q.label === "broad text") {
        assert.ok(actual.hits.length > 0, "broad text query must produce hits");
      }
    }
  } finally {
    close(coveringDb);
    close(legacyDb);
  }
});

test("opening a schema v13 database rebuilds cleanly to v17 with covering posting indexes", () => {
  const db = openIndexDb(":memory:");
  try {
    ensureSchema(db);
    db.exec(`
      INSERT INTO file(path, content_hash, generation, facts) VALUES ('a.java', 'h', 1, jsonb('{}'));
      DROP INDEX entity_token_lookup;
      CREATE INDEX entity_token_lookup ON entity_token(field, token_sym);
      DROP INDEX search_doc_token_lookup;
      CREATE INDEX search_doc_token_lookup ON search_doc_token(token_sym);
      UPDATE meta SET value='13' WHERE key='schemaVersion';
    `);
    assert.equal(schemaVersionsMatch(db), false);
    ensureSchema(db);
    assert.equal(schemaVersionsMatch(db), true);
    assert.equal(
      (db.prepare("SELECT value FROM meta WHERE key='schemaVersion'").get() as { value: string }).value,
      String(SCHEMA_VERSION)
    );
    assert.equal(SCHEMA_VERSION, 18);
    assert.equal((db.prepare("SELECT count(*) AS n FROM file").get() as { n: number }).n, 0);

    const entityIdxSql = (
      db.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND name='entity_token_lookup'").get() as { sql: string }
    ).sql;
    const docIdxSql = (
      db.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND name='search_doc_token_lookup'").get() as { sql: string }
    ).sql;
    assert.match(entityIdxSql, /\(field,\s*token_sym,\s*entity_sym,\s*tf\)/);
    assert.match(docIdxSql, /\(token_sym,\s*doc_id,\s*tf\)/);
  } finally {
    close(db);
  }
});

test("v15 and both incompatible v16 layouts rebuild with declaration locations and dependency flags", () => {
  for (const [version, table, column] of [[15, "type", "start_line"], [16, "method", "start_col"], [16, "type_ref_name", "ctor"]] as const) {
    const db = openIndexDb(":memory:");
    try {
      ensureSchema(db);
      db.exec(`ALTER TABLE ${table} DROP COLUMN ${column}`);
      db.prepare("UPDATE meta SET value=? WHERE key='schemaVersion'").run(String(version));
      assert.equal(schemaVersionsMatch(db), false);
      ensureSchema(db);
      assert.equal(schemaVersionsMatch(db), true);
      db.prepare("SELECT start_line, start_col FROM type").all();
      db.prepare("SELECT start_line, start_col FROM method").all();
      db.prepare("SELECT repo_wide, ctor FROM type_ref_name").all();
    } finally {
      close(db);
    }
  }
});
