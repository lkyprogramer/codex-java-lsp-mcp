import assert from "node:assert/strict";
import test from "node:test";
import { DeadlineBudget } from "../../runtime/deadline-budget.js";
import { waitForRequestFence } from "./request-fence.js";

test("cancelling a request fence stops only its waiter", async () => {
  const caller = new AbortController();
  let release: () => void = () => assert.fail("fence was not started");
  const flush = new Promise<void>(resolve => { release = resolve; });
  const waiting = waitForRequestFence(() => flush, DeadlineBudget.fromTimeout(1_000), caller.signal);
  caller.abort();
  await waiting;

  const nextWaiter = waitForRequestFence(() => flush, DeadlineBudget.fromTimeout(1_000));
  release();
  await nextWaiter;
});

test("an expired cap avoids starting a fence and a failed fence ends the wait", async () => {
  let now = 0;
  const expired = DeadlineBudget.fromTimeout(1, () => now);
  now = 1;
  await waitForRequestFence(async () => assert.fail("started an expired fence"), expired);
  let started = false;
  await waitForRequestFence(async () => {
    started = true;
    throw new Error("lost FSEvents stream");
  }, DeadlineBudget.fromTimeout(1_000));
  assert.equal(started, true);
});
