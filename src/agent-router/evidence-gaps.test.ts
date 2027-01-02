// input: hand-built ResolvedAnchor/ImpactOptions/Lombok-state fixtures - evidenceGaps is pure.
// output: the conditional advisory strings it emits.
import assert from "node:assert/strict";
import test from "node:test";
import type { ImpactOptions, ResolvedAnchor } from "../agent-types.js";
import { EVIDENCE_GAP_DEFINITIONS, evidenceGaps, selectSummaryEvidenceGaps, shortEvidenceGap } from "./evidence-gaps.js";

function anchor(overrides: Partial<ResolvedAnchor> = {}): ResolvedAnchor {
  return {
    id: "A1", absolutePath: "/repo/Foo.java", line: 1, column: 1, profile: "service", symbolName: "Foo", kind: "class",
    ...overrides
  };
}

const baseOptions = {} as ImpactOptions;

test("omits the Lombok gap by default", () => {
  const gaps = evidenceGaps([anchor()], baseOptions, false);
  assert.ok(!gaps.some(gap => gap.includes("Lombok")));
});

test("adds a Lombok gap only when lombokIncomplete is true", () => {
  const gaps = evidenceGaps([anchor()], baseOptions, true);
  assert.ok(gaps.some(gap => gap.includes("Lombok") && gap.includes("generated members")));
});

test("explicit compact omits generic advice and keeps request-specific evidence gaps", () => {
  const anchors = [anchor({ profile: "port", factSource: "fallback" })];
  const options = { ...baseOptions, testReadMode: "defer" as const };
  const standard = evidenceGaps(anchors, options, true);
  const compact = evidenceGaps(anchors, { ...options, verbosity: "compact" }, true);
  assert.ok(standard.length > compact.length);
  assert.equal(compact.length, 2);
  for (const evidence of ["degraded fallback", "Lombok"]) {
    assert.ok(compact.some(gap => gap.includes(evidence)), evidence);
  }
});

test("every evidenceGaps entry is shortened by shortEvidenceGap and contains no Nacos wording", () => {
  const allGaps = evidenceGaps(
    [anchor({ profile: "port", factSource: "fallback" })],
    { ...baseOptions, testReadMode: "defer" as const, verbosity: "standard" },
    true
  );
  const definitions = Object.values(EVIDENCE_GAP_DEFINITIONS);
  assert.equal(allGaps.length, definitions.length, "test fixture must exercise 100% of EVIDENCE_GAP_DEFINITIONS");
  for (const definition of definitions) {
    assert.ok(allGaps.includes(definition.full), `missing emitted gap for ${definition.id}`);
    assert.equal(shortEvidenceGap(definition.full), definition.short);
    assert.notEqual(definition.short, definition.full, `${definition.id} must shorten in standard/compact mode`);
    assert.equal(definition.full.includes("Nacos"), false, `${definition.id} full text must not contain Nacos`);
    assert.equal(definition.short.includes("Nacos"), false, `${definition.id} short text must not contain Nacos`);
  }
  assert.equal(shortEvidenceGap("Unregistered custom gap"), "Unregistered custom gap");
});

test("selectSummaryEvidenceGaps keeps provider timeouts ahead of uncovered-line paths containing timeout or failed", () => {
  const result = selectSummaryEvidenceGaps([
    EVIDENCE_GAP_DEFINITIONS.COMPILE_TEST.full,
    "Uncovered lines 12 in src/main/java/timeout/Order.java; read-range planning did not complete.",
    "Uncovered lines 45 in src/main/java/failed/Payment.java; read-range planning did not complete.",
    "framework evidence partial; time reserved for the read plan."
  ], 3);
  assert.equal(result.gaps[0], "framework evidence partial; time reserved for the read plan.");
  assert.equal(result.gaps[1], "Uncovered lines 12 in src/main/java/timeout/Order.java; read-range planning did not complete.");
  assert.equal(result.gaps[2], "Uncovered lines 45 in src/main/java/failed/Payment.java; read-range planning did not complete.");
  assert.equal(result.omitted, 1);
});

test("selectSummaryEvidenceGaps caps excess per-file uncovered-line warnings while preserving operational categories", () => {
  const perFile = Array.from({ length: 8 }, (_, index) =>
    `Uncovered lines ${index + 1} in src/main/java/demo/File${index + 1}.java; read-range planning did not complete.`
  );
  const result = selectSummaryEvidenceGaps([
    EVIDENCE_GAP_DEFINITIONS.COMPILE_TEST.full,
    "Optional read-range query exceeded its deadline; returning a file-only plan.",
    ...perFile
  ], 3);
  assert.equal(result.gaps[0], "Optional read-range query exceeded its deadline; returning a file-only plan.");
  assert.equal(result.gaps.filter(gap => gap.startsWith("Uncovered lines ")).length, 3);
  assert.ok(result.gaps.includes("Additional files with uncovered positions: 5. See diagnostic for paths and lines."));
  assert.equal(result.omitted, 6);
});
