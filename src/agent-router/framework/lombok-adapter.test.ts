// Exercise task-scoped Lombok detection using facts extracted by a real JavaIndex worker.
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FrameworkIndexView } from "../framework-index-view.js";
import { RouterJavaIndex } from "../java-index-router.js";
import { localRouterIndex } from "../../java-index/local-index.js";
import { DeadlineBudget } from "../../runtime/deadline-budget.js";
import { lombokCompleteness } from "./lombok-adapter.js";

const dirname = import.meta.dirname;
const repoRoot = path.resolve(dirname, "..", "..", "..", "fixtures", "framework-lombok");

function unreachableFrameworkIndex(): FrameworkIndexView {
  return {
    frameworkFactsForFiles: async () => {
      throw new Error("must not be called: the deadline check should have already returned");
    }
  } as unknown as FrameworkIndexView;
}

async function waitFor(condition: () => Promise<boolean> | boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await condition()) return;
    if (Date.now() >= deadline) throw new Error(`timed out waiting for condition after ${timeoutMs}ms`);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

async function readyRouter(): Promise<RouterJavaIndex> {
  const cacheDir = mkdtempSync(path.join(tmpdir(), "lombok-fixture-cache-"));
  const router = localRouterIndex(repoRoot, cacheDir);
  await router.open(1);
  await router.reconcile(1);
  await waitFor(async () => (await router.status()).pendingBackground === 0, 15_000);
  return router;
}

function file(relativePath: string): string {
  return path.join(repoRoot, relativePath);
}

test("returns INCOMPLETE with a task gap when a scoped type carries @Data", async () => {
  const router = await readyRouter();
  try {
    const result = await lombokCompleteness([file("src/main/java/demo/LombokOrder.java")], router);
    assert.equal(result.semantics, "INCOMPLETE");
    assert.equal(result.taskGapDetected, true);
  } finally {
    await router.close();
  }
});

test("returns NOT_DETECTED when no scoped type carries a member-generating Lombok annotation", async () => {
  const router = await readyRouter();
  try {
    const result = await lombokCompleteness([file("src/main/java/demo/PlainOrder.java")], router);
    assert.equal(result.semantics, "NOT_DETECTED");
    assert.equal(result.taskGapDetected, false);
  } finally {
    await router.close();
  }
});

test("returns a task gap when a selected collaborator carries @Data", async () => {
  const router = await readyRouter();
  try {
    const result = await lombokCompleteness(
      [file("src/main/java/demo/PlainOrder.java"), file("src/main/java/demo/LombokOrder.java")],
      router
    );

    assert.equal(result.semantics, "INCOMPLETE");
    assert.equal(result.taskGapDetected, true);
  } finally {
    await router.close();
  }
});

test("does not spend a fact lookup on an expired request budget", async () => {
  let now = 0;
  const budget = DeadlineBudget.fromTimeout(1, () => now);
  now = 1;
  assert.equal(budget.expired(), true);

  const result = await lombokCompleteness(
    [file("src/main/java/demo/LombokOrder.java")],
    unreachableFrameworkIndex(),
    undefined,
    budget
  );

  assert.equal(result.semantics, "NOT_DETECTED");
  assert.equal(result.taskGapDetected, false);
});
