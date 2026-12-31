import assert from "node:assert/strict";
import test from "node:test";
import { RequestDrainLifecycle } from "./request-drain-lifecycle.js";

test("RequestDrainLifecycle starts created and enforces state transition guards", () => {
  const lifecycle = new RequestDrainLifecycle();
  const initial = lifecycle.snapshot();
  assert.equal(initial.state, "created");
  assert.equal(initial.activeRequests, 0);
  assert.ok(initial.uptimeMs >= 0);
  assert.equal(lifecycle.enterRequest(), undefined);

  assert.equal(lifecycle.markReady(), true);
  assert.equal(lifecycle.state, "ready");
  assert.equal(lifecycle.markReady(), false);

  assert.equal(lifecycle.markDraining(), true);
  assert.equal(lifecycle.state, "draining");
  assert.equal(lifecycle.markReady(), false);
  assert.equal(lifecycle.enterRequest(), undefined);

  lifecycle.close();
  assert.equal(lifecycle.state, "closed");
  assert.equal(lifecycle.markReady(), false);
  assert.equal(lifecycle.markDraining(), false);
  assert.equal(lifecycle.enterRequest(), undefined);
});

test("RequestDrainLifecycle enterRequest release closure is idempotent and wakes idle waiters at zero", async () => {
  const lifecycle = new RequestDrainLifecycle();
  assert.equal(lifecycle.markReady(), true);

  const first = lifecycle.enterRequest();
  const second = lifecycle.enterRequest();
  assert.ok(first);
  assert.ok(second);
  assert.equal(lifecycle.activeCount, 2);

  let idleResolved = false;
  const waiting = lifecycle.waitForIdle(1000, active => `Timed out with ${active}`).then(() => {
    idleResolved = true;
  });

  // Calling first() twice must only decrement once and must not wake waiters early.
  first();
  first();
  assert.equal(lifecycle.activeCount, 1);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(idleResolved, false);

  second();
  second();
  assert.equal(lifecycle.activeCount, 0);
  await waiting;
  assert.equal(idleResolved, true);
  assert.equal(lifecycle.snapshot().activeRequests, 0);
});

test("RequestDrainLifecycle waitForIdle resolves immediately when no requests are active", async () => {
  const lifecycle = new RequestDrainLifecycle();
  assert.equal(lifecycle.markReady(), true);
  await lifecycle.waitForIdle(0, active => `Should not time out (${active})`);
});

test("RequestDrainLifecycle waitForIdle rejects with live active count on timeout and cleans up", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const lifecycle = new RequestDrainLifecycle();
  assert.equal(lifecycle.markReady(), true);

  const first = lifecycle.enterRequest();
  const second = lifecycle.enterRequest();
  assert.ok(first);
  assert.ok(second);

  const waiting = lifecycle.waitForIdle(50, active => `Timed out draining ${active} request(s).`);
  // Release one request before expiry so timeout message reflects the live remaining count.
  first();
  assert.equal(lifecycle.activeCount, 1);

  t.mock.timers.tick(50);
  await assert.rejects(() => waiting, /Timed out draining 1 request\(s\)\./);

  // Releasing the remaining request after timeout must still clamp cleanly to zero without throwing.
  second();
  assert.equal(lifecycle.activeCount, 0);
});

test("RequestDrainLifecycle close wakes pending idle waiters and clears timers", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const lifecycle = new RequestDrainLifecycle();
  assert.equal(lifecycle.markReady(), true);

  const release = lifecycle.enterRequest();
  assert.ok(release);

  const firstWait = lifecycle.waitForIdle(100, active => `Timed out (${active})`);
  const secondWait = lifecycle.waitForIdle(100, active => `Timed out (${active})`);

  lifecycle.close();
  assert.equal(lifecycle.state, "closed");
  await Promise.all([firstWait, secondWait]);

  // Advancing timers past the original deadline must not trigger unhandled rejections.
  t.mock.timers.tick(200);
  release();
  assert.equal(lifecycle.activeCount, 0);
});
