import assert from "node:assert/strict";
import test from "node:test";
import { DeadlineBudget } from "../../runtime/deadline-budget.js";
import { PreparationWait, RoundPreparation, waitForRequestFence } from "./request-fence.js";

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

test("S3 a fence consuming the entire ordinary cap does not count as a round wait", async () => {
  const round = new RoundPreparation();
  round.dispatched = true;
  let now = 0;
  const cap = DeadlineBudget.fromTimeout(1_000, () => now);
  const wait = new PreparationWait({
    hadBinding: true, current: () => round, stopped: () => false, running: () => true,
    identity: () => ({ snapshotId: "same", bindingVersion: 1, epoch: "epoch", workMark: 7 }),
    settled: new Set(), schedule: () => assert.fail("already expired")
  });
  now = 1_000;
  assert.equal(await wait.ordinary(() => true, cap, 7, true), "capped");
  assert.equal(round.capped, undefined);
});

test("S3 an edit during a full wait does not let the next caller skip preparation", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const round = new RoundPreparation();
  const settled = new Set<() => void>();
  let now = 0;
  let workMark = 1;
  const prepare = () => new PreparationWait({
    hadBinding: true, current: () => round, stopped: () => false, running: () => true,
    identity: () => ({ snapshotId: "same", bindingVersion: 1, epoch: "epoch", workMark }),
    settled, schedule: () => true
  }).ordinary(() => true, DeadlineBudget.fromTimeout(1_000, () => now), workMark, true);
  const first = prepare();
  assert.equal(settled.size, 1);
  workMark += 1;
  now += 1_000;
  t.mock.timers.tick(1_000);
  assert.equal(await first, "capped");
  assert.equal(round.capped, undefined);
  const next = prepare();
  assert.equal(settled.size, 1);
  now += 1_000;
  t.mock.timers.tick(1_000);
  assert.equal(await next, "capped");
  assert.equal(await prepare(), "repeat_capped");
  assert.equal(settled.size, 0);
});
