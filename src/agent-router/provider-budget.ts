// input: An optional provider's stage budget, parent request budget and cancellation signal.
// output: Request termination checks and classification of provider-local timeouts.
// pos: Shared budget boundary for optional evidence providers.
import type { DeadlineBudget } from "../runtime/deadline-budget.js";
import { JavaIntelligenceError, rethrowIfTerminal } from "../runtime/intelligence-error.js";
import type { FactsForFileItem } from "./router-facts.js";

type ProviderBudgetContext = {
  readonly budget?: DeadlineBudget;
  readonly parentBudget?: DeadlineBudget;
  readonly signal?: AbortSignal;
};

export function throwIfProviderRequestStopped(input: ProviderBudgetContext, stage: string): void {
  if (input.signal?.aborted) {
    throw new JavaIntelligenceError("CANCELLED", `Caller cancelled ${stage}`);
  }
  input.parentBudget?.throwIfExpired(stage);
}

export function providerBudgetExpired(input: ProviderBudgetContext, stage: string): boolean {
  throwIfProviderRequestStopped(input, stage);
  return input.budget?.expired() === true;
}

export function rethrowProviderRequestFailure(input: ProviderBudgetContext, error: unknown, stage: string): void {
  if (input.parentBudget && (input.budget === input.parentBudget || !input.budget?.ownsExpiry(error))) {
    rethrowIfTerminal(error);
  }
  // A stage-owned deadline can preserve evidence while the request is live.
  throwIfProviderRequestStopped(input, stage);
}

export function rethrowProviderBatchTerminal(
  input: ProviderBudgetContext,
  item: FactsForFileItem | undefined,
  stage: string
): void {
  // Batch item codes carry no deadline ownership.
  if (input.parentBudget && item?.state === "DEGRADED"
      && (item.reason === "DEADLINE_EXCEEDED" || item.reason === "CANCELLED")) {
    throw new JavaIntelligenceError(item.reason, item.detail || `${stage} ${item.reason}`);
  }
}
