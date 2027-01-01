import assert from "node:assert/strict";
import test from "node:test";
import { nearestRank } from "./stats-utils.mjs";

test("nearestRank computes ceil(fraction * n)-th smallest value without mutating unsorted input", () => {
  const input = [50, 10, 40, 20, 30];
  assert.equal(nearestRank(input, 0.5), 30);
  assert.equal(nearestRank(input, 0.95), 50);
  assert.equal(nearestRank(input, 0.01), 10);
  assert.equal(nearestRank(input, 1), 50);
  assert.deepEqual(input, [50, 10, 40, 20, 30]);
});

test("nearestRank supports pre-sorted arrays, single-element arrays, and Infinity values", () => {
  const sorted = Array.from({ length: 20 }, (_, index) => index + 1);
  assert.equal(nearestRank(sorted, 0.95, { sorted: true }), 19);
  assert.equal(nearestRank([7], 0.5), 7);
  assert.equal(nearestRank([1, 2, Infinity], 0.5), 2);
  assert.equal(nearestRank([1, 2, Infinity], 0.95), Infinity);
});

test("nearestRank clamps out-of-range fractions and honors emptyValue on empty arrays", () => {
  assert.equal(nearestRank([10, 20, 30], 0), 10);
  assert.equal(nearestRank([10, 20, 30], 1.5), 30);
  assert.equal(nearestRank([], 0.5), undefined);
  assert.equal(nearestRank([], 0.5, { emptyValue: null }), null);
  assert.equal(nearestRank(null, 0.5, { emptyValue: null }), null);
});
