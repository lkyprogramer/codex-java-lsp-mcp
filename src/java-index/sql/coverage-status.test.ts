import assert from "node:assert/strict";
import test from "node:test";
import { writeMeta } from "../../index-builder/progress.js";
import type { JavaTypeFacts, JavaTypeLookupResult, SourceRootCoverage } from "../index-types.js";
import {
  coverageStateFor,
  emptyStatus,
  readCoverageRows,
  withUnresolvedCoverage,
  worstTypeLookupCoverage
} from "./coverage-status.js";
import { close, openIndexDb } from "./driver.js";
import { ensureSchema } from "./schema.js";

function makeEntry(overrides: Partial<SourceRootCoverage> & Pick<SourceRootCoverage, "root" | "state" | "generation">): SourceRootCoverage {
  return {
    discoveredFiles: 1,
    indexedFiles: 1,
    failedFiles: 0,
    recoveredFiles: 0,
    extractorVersion: "v1",
    ...overrides
  };
}

const SAMPLE_TYPE: JavaTypeFacts = {
  typeId: "type:com.example.Foo",
  fqn: "com.example.Foo",
  simpleName: "Foo",
  kind: "class",
  fileId: "file:src/main/java/com/example/Foo.java",
  range: { start: { line: 1, column: 1 }, end: { line: 1, column: 10 } },
  modifiers: ["public"],
  annotations: [],
  typeParameters: [],
  extends: [],
  implements: [],
  permits: [],
  fieldIds: [],
  methodIds: [],
  confidence: 1
};

test("readCoverageRows joins source_root_coverage with sourceRootCounts and defaults missing counts", () => {
  const db = openIndexDb(":memory:");
  try {
    ensureSchema(db);
    assert.deepEqual(readCoverageRows(db), []);

    db.prepare("INSERT INTO source_root_coverage(root, state, generation) VALUES (?, ?, ?)").run("src/main/java", "COMPLETE", 7);
    db.prepare("INSERT INTO source_root_coverage(root, state, generation) VALUES (?, ?, ?)").run("src/test/java", "DEGRADED", 6);
    writeMeta(db, "sourceRootCounts", JSON.stringify({
      "src/main/java": {
        discoveredFiles: 12,
        indexedFiles: 12,
        failedFiles: 0,
        recoveredFiles: 1,
        extractorVersion: "ext-1"
      }
    }));

    assert.deepEqual(readCoverageRows(db), [
      {
        root: "src/main/java",
        generation: 7,
        state: "COMPLETE",
        discoveredFiles: 12,
        indexedFiles: 12,
        failedFiles: 0,
        recoveredFiles: 1,
        extractorVersion: "ext-1"
      },
      {
        root: "src/test/java",
        generation: 6,
        state: "DEGRADED",
        discoveredFiles: 0,
        indexedFiles: 0,
        failedFiles: 0,
        recoveredFiles: 0,
        extractorVersion: ""
      }
    ]);
  } finally {
    close(db);
  }
});

test("coverageStateFor handles missing roots, generation mismatch degradation, and non-COMPLETE states", () => {
  const coverage: SourceRootCoverage[] = [
    makeEntry({ root: "src/main/java", state: "COMPLETE", generation: 5 }),
    makeEntry({ root: "src/stale/java", state: "COMPLETE", generation: 4 }),
    makeEntry({ root: "src/building/java", state: "BUILDING", generation: 4 }),
    makeEntry({ root: "src/degraded/java", state: "DEGRADED", generation: 5 })
  ];

  assert.equal(coverageStateFor(coverage, 5, "src/missing/java"), "UNKNOWN");
  assert.equal(coverageStateFor(coverage, 5, "src/main/java"), "COMPLETE");
  assert.equal(coverageStateFor(coverage, 5, "src/stale/java"), "DEGRADED");
  assert.equal(coverageStateFor(coverage, 5, "src/building/java"), "BUILDING");
  assert.equal(coverageStateFor(coverage, 5, "src/degraded/java"), "DEGRADED");
});

test("worstTypeLookupCoverage enforces empty degradation, generation mismatch, and COMPLETE < PARTIAL < DEGRADED", () => {
  assert.equal(worstTypeLookupCoverage([], 3), "DEGRADED");

  const complete = makeEntry({ root: "a", state: "COMPLETE", generation: 3 });
  const building = makeEntry({ root: "b", state: "BUILDING", generation: 3 });
  const degraded = makeEntry({ root: "c", state: "DEGRADED", generation: 3 });
  const unknown = makeEntry({ root: "d", state: "UNKNOWN", generation: 3 });
  const staleComplete = makeEntry({ root: "e", state: "COMPLETE", generation: 2 });
  const staleBuilding = makeEntry({ root: "f", state: "BUILDING", generation: 2 });

  assert.equal(worstTypeLookupCoverage([complete], 3), "COMPLETE");
  assert.equal(worstTypeLookupCoverage([complete, building], 3), "PARTIAL");
  assert.equal(worstTypeLookupCoverage([building, complete], 3), "PARTIAL");
  assert.equal(worstTypeLookupCoverage([complete, building, degraded], 3), "DEGRADED");
  assert.equal(worstTypeLookupCoverage([degraded, building, complete], 3), "DEGRADED");
  assert.equal(worstTypeLookupCoverage([complete, unknown], 3), "DEGRADED");
  assert.equal(worstTypeLookupCoverage([complete, staleComplete], 3), "DEGRADED");
  assert.equal(worstTypeLookupCoverage([complete, staleBuilding], 3), "DEGRADED");
});

test("withUnresolvedCoverage passes through resolved/ambiguous results and attaches coverage only to UNRESOLVED", () => {
  const coverage = [
    makeEntry({ root: "a", state: "COMPLETE", generation: 4 }),
    makeEntry({ root: "b", state: "BUILDING", generation: 4 })
  ];

  const resolved: JavaTypeLookupResult = { state: "RESOLVED", type: SAMPLE_TYPE };
  assert.equal(withUnresolvedCoverage(resolved, coverage, 4), resolved);

  const ambiguous: JavaTypeLookupResult = { state: "AMBIGUOUS", candidates: [SAMPLE_TYPE] };
  assert.equal(withUnresolvedCoverage(ambiguous, coverage, 4), ambiguous);

  const unresolved: JavaTypeLookupResult = { state: "UNRESOLVED", coverage: "COMPLETE" };
  assert.deepEqual(withUnresolvedCoverage(unresolved, coverage, 4), {
    state: "UNRESOLVED",
    coverage: "PARTIAL"
  });
  assert.deepEqual(withUnresolvedCoverage(unresolved, [], 4), {
    state: "UNRESOLVED",
    coverage: "DEGRADED"
  });
});

test("emptyStatus returns zeroed JavaIndexStatus with NEW default and fresh arrays", () => {
  const defaultStatus = emptyStatus();
  assert.deepEqual(defaultStatus, {
    state: "NEW",
    indexedGeneration: 0,
    files: 0,
    types: 0,
    methods: 0,
    edges: 0,
    snapshotBytes: 0,
    pendingForeground: 0,
    pendingBackground: 0,
    coverage: [],
    resourceCoverage: []
  });

  const buildingStatus = emptyStatus("BUILDING");
  assert.equal(buildingStatus.state, "BUILDING");
  assert.notEqual(defaultStatus.coverage, buildingStatus.coverage);
  assert.notEqual(defaultStatus.resourceCoverage, buildingStatus.resourceCoverage);
});
