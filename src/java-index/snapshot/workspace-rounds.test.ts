import assert from "node:assert/strict";
import test from "node:test";
import { deferred } from "../../test-support/deferred.test.js";
import { WorkspaceRounds } from "./workspace-rounds.js";

test("S5b an unused tracker takes one turn, then only demand resumes pending and periodic work", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 });
  let runs = 0;
  let hashes = 0;
  let due = true;
  const resumed = deferred<void>();
  const schedule = new WorkspaceRounds({
    hasWork: () => due, fullHashDueAt: () => Date.now() + 600_000,
    requireDueFullHash: () => { hashes++; due = true; return true; }
  }, true, async () => { runs++; due = false; }, () => { if (runs === 2) resumed.resolve(); });
  schedule.kick(0);
  assert.equal(schedule.waitingForDemand, false);
  t.mock.timers.tick(1);
  await schedule.firstRoundSettled();
  assert.equal(schedule.waitingForDemand, true);
  due = true;
  schedule.kick(0);
  t.mock.timers.tick(1_200_000);
  assert.deepEqual({ runs, hashes }, { runs: 1, hashes: 0 });
  schedule.adopt();
  assert.equal(schedule.waitingForDemand, false);
  t.mock.timers.tick(1);
  await resumed.promise;
  t.mock.timers.tick(600_001);
  assert.equal(hashes, 1);
  await schedule.stop();
  t.mock.timers.tick(600_001);
  assert.equal(hashes, 1);
});

test("S5b stop settles a pre-dispatch waiter and waits for an in-flight round", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const tracker = { hasWork: () => true, fullHashDueAt: () => Infinity, requireDueFullHash: () => false };
  const pending = new WorkspaceRounds(tracker, true, async () => assert.fail("late dispatch"), () => {});
  const before = pending.firstRoundSettled();
  pending.kick(1);
  await pending.stop();
  await before;
  t.mock.timers.tick(2);
  const gate = deferred<void>();
  const running = new WorkspaceRounds(tracker, true, () => gate.promise, () => {});
  running.kick(0);
  t.mock.timers.tick(1);
  let drained = false;
  const stop = running.stop().then(() => { drained = true; });
  await Promise.resolve();
  assert.equal(drained, false);
  gate.resolve();
  await stop;
  assert.equal(drained, true);
});

test("Git noise cannot shorten the first save window and publication restores the normal delay", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let due = false, runs = 0;
  const tracker = { inheritedSnapshot: "seed", hasWork: () => due, fullHashDueAt: () => Infinity, requireDueFullHash: () => false };
  const schedule = new WorkspaceRounds(tracker, true, async () => { runs++; due = false; }, () => {});
  schedule.adopt();
  schedule.signal();
  t.mock.timers.tick(5);
  due = true;
  schedule.signal();
  t.mock.timers.tick(14);
  assert.equal(runs, 0);
  t.mock.timers.tick(1);
  await schedule.firstRoundSettled();
  assert.equal(runs, 1);
  schedule.published();
  due = true;
  schedule.signal();
  t.mock.timers.tick(24);
  assert.equal(runs, 1);
  t.mock.timers.tick(1);
  assert.equal(runs, 2);
  await schedule.stop();
});

test("ordinary prewarm retains the default save delay", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let due = false, runs = 0;
  const tracker = { hasWork: () => due, fullHashDueAt: () => Infinity, requireDueFullHash: () => false };
  const schedule = new WorkspaceRounds(tracker, true, async () => { runs++; due = false; }, () => {});
  schedule.adopt();
  due = true;
  schedule.signal();
  t.mock.timers.tick(24);
  assert.equal(runs, 0);
  t.mock.timers.tick(1);
  assert.equal(runs, 1);
  await schedule.stop();
});

test("a growing path batch settles once, while a foreground request bypasses the wait", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 });
  const tracker = { pendingPathCount: 32, hasWork: () => true, fullHashDueAt: () => Infinity, requireDueFullHash: () => false };
  const cuts: number[] = [];
  const rounds = new WorkspaceRounds(tracker, false, async () => { cuts.push(tracker.pendingPathCount); }, () => {});
  t.after(() => rounds.stop());
  rounds.signal();
  t.mock.timers.tick(25);
  assert.deepEqual(cuts, []);
  tracker.pendingPathCount = 208;
  rounds.signal();
  t.mock.timers.tick(40);
  assert.deepEqual(cuts, []);
  t.mock.timers.tick(40);
  await rounds.firstRoundSettled();
  assert.deepEqual(cuts, [208]);
  rounds.signal();
  t.mock.timers.tick(25);
  rounds.kick(0);
  t.mock.timers.tick(1);
  assert.deepEqual(cuts, [208, 208]);
});

test("continuous batches cannot postpone the cut past one second", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let now = 1000;
  t.mock.method(performance, "now", () => now);
  t.mock.method(Date, "now", () => now === 1000 ? now : now - 5000);
  const tracker = { pendingPathCount: 32, hasWork: () => true, fullHashDueAt: () => Infinity, requireDueFullHash: () => false };
  const cuts: number[] = [];
  const rounds = new WorkspaceRounds(tracker, false, async () => { cuts.push(performance.now()); }, () => {});
  t.after(() => rounds.stop());
  rounds.signal();
  for (let i = 0; i < 100; i++) {
    now += 10;
    tracker.pendingPathCount++;
    rounds.signal();
    t.mock.timers.tick(10);
  }
  assert.deepEqual(cuts, [2000]);
});

test("foreground demand preempts even a due bulk timer before its callback runs", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const tracker = { pendingPathCount: 96, hasWork: () => true, fullHashDueAt: () => Infinity, requireDueFullHash: () => false };
  let runs = 0;
  const rounds = new WorkspaceRounds(tracker, false, async () => { runs++; }, () => {});
  t.after(() => rounds.stop());
  rounds.signal();
  now = 26;
  rounds.kick(0);
  t.mock.timers.tick(25);
  assert.equal(runs, 1);
});

test("a small first event group can grow into a bulk save without splitting the build", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const tracker = { pendingPathCount: 3, hasWork: () => true, fullHashDueAt: () => Infinity, requireDueFullHash: () => false };
  const cuts: number[] = [];
  const rounds = new WorkspaceRounds(tracker, false, async () => { cuts.push(tracker.pendingPathCount); }, () => {});
  t.after(() => rounds.stop());
  rounds.signal();
  t.mock.timers.tick(25);
  tracker.pendingPathCount = 3096;
  rounds.signal();
  t.mock.timers.tick(15);
  t.mock.timers.tick(40);
  assert.deepEqual(cuts, [3096]);
});
