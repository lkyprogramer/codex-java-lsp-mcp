import assert from "node:assert/strict";
import test from "node:test";
import { DeadlineBudget } from "../runtime/deadline-budget.js";
import { providerBudgetExpired, rethrowProviderRequestFailure } from "./provider-budget.js";

test("S4 an expired provider budget cannot consume a sibling stage's deadline", () => {
  let now = 0;
  const parentBudget = DeadlineBudget.fromTimeout(2000, () => now);
  const budget = parentBudget.forStage(1500);
  const sibling = parentBudget.forStage(1500);
  now = 1500;
  const context = { budget, parentBudget };
  const siblingDeadline = sibling.deadlineError("sibling stage expired");

  assert.equal(providerBudgetExpired(context, "provider lookup"), true);
  assert.throws(() => rethrowProviderRequestFailure(context, siblingDeadline, "provider lookup"),
    (failure: unknown) => failure === siblingDeadline);
  assert.doesNotThrow(() => rethrowProviderRequestFailure(context, budget.deadlineError("provider stage expired"), "provider lookup"));
});

test("S4 provider admission honors cancellation with no parent budget", () => {
  const controller = new AbortController();
  controller.abort();

  assert.throws(() => providerBudgetExpired({ signal: controller.signal }, "provider lookup"),
    { code: "CANCELLED", message: "Caller cancelled provider lookup" });
});
