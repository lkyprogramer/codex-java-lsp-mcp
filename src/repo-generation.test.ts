import assert from "node:assert/strict";
import test from "node:test";
import { GenerationClock } from "./repo-generation.js";

test("generation remains monotonic when a published snapshot is older", () => {
  const clock = new GenerationClock();
  assert.equal(clock.current(), 1);
  assert.equal(clock.rebaseAtLeast(41), 41);
  assert.equal(clock.rebaseAtLeast(3), 41);
  assert.equal(clock.current(), 41);
});

test("rebaseAtLeast rejects non-positive and non-integer values", () => {
  const clock = new GenerationClock();
  assert.throws(() => clock.rebaseAtLeast(0), /invalid generation rebase/);
  assert.throws(() => clock.rebaseAtLeast(-1), /invalid generation rebase/);
  assert.throws(() => clock.rebaseAtLeast(1.5), /invalid generation rebase/);
  assert.equal(clock.rebaseAtLeast(Number.MAX_SAFE_INTEGER), Number.MAX_SAFE_INTEGER);
  assert.throws(() => clock.rebaseAtLeast(Number.MAX_SAFE_INTEGER + 1), /invalid generation rebase/);
});
