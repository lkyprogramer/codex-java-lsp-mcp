import assert from "node:assert/strict";
import test from "node:test";
import { sourceRangeContainsPosition, sourceRangesEqual, type SourceRange } from "./source-range.js";

const SAMPLE_RANGE: SourceRange = {
  start: { line: 10, column: 5 },
  end: { line: 12, column: 20 }
};

test("sourceRangesEqual returns true for identical ranges", () => {
  assert.equal(
    sourceRangesEqual(
      { start: { line: 10, column: 5 }, end: { line: 12, column: 20 } },
      SAMPLE_RANGE
    ),
    true
  );
});

test("sourceRangesEqual returns false when left is undefined", () => {
  assert.equal(sourceRangesEqual(undefined, SAMPLE_RANGE), false);
});

test("sourceRangesEqual returns false when any coordinate differs", () => {
  assert.equal(
    sourceRangesEqual({ start: { line: 9, column: 5 }, end: { line: 12, column: 20 } }, SAMPLE_RANGE),
    false
  );
  assert.equal(
    sourceRangesEqual({ start: { line: 10, column: 6 }, end: { line: 12, column: 20 } }, SAMPLE_RANGE),
    false
  );
  assert.equal(
    sourceRangesEqual({ start: { line: 10, column: 5 }, end: { line: 13, column: 20 } }, SAMPLE_RANGE),
    false
  );
  assert.equal(
    sourceRangesEqual({ start: { line: 10, column: 5 }, end: { line: 12, column: 19 } }, SAMPLE_RANGE),
    false
  );
});

test("sourceRangeContainsPosition handles line-only sentinel and exclusive end column", () => {
  assert.equal(sourceRangeContainsPosition(SAMPLE_RANGE, { line: 10, column: 1 }), true);
  assert.equal(sourceRangeContainsPosition(SAMPLE_RANGE, { line: 10, column: 5 }), true);
  assert.equal(sourceRangeContainsPosition(SAMPLE_RANGE, { line: 10, column: 4 }), false);
  assert.equal(sourceRangeContainsPosition(SAMPLE_RANGE, { line: 12, column: 19 }), true);
  assert.equal(sourceRangeContainsPosition(SAMPLE_RANGE, { line: 12, column: 20 }), false);
});
