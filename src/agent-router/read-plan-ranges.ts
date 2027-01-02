// input: A read-plan request and a batch of shortlisted source positions.
// output: Indexed caller positions and priced ranges, with a gap if range work cannot finish in its budget.
import type { CandidateFile } from "../agent-types.js";
import type { IndexedReadRangeRequest, IndexedReadRangeResult } from "../java-index/index-types.js";
import type { DeadlineBudget } from "../runtime/deadline-budget.js";
import { JavaIntelligenceError } from "../runtime/intelligence-error.js";
import { addImpactCount } from "../telemetry/impact-telemetry.js";
import type { RouterIndex } from "./java-index-router.js";
import { callerPositionsByPath } from "./retrieval/candidate-positions.js";

const READ_PLAN_RETURN_RESERVE_MS = 100;

export type ReadPlanRequest = {
  readonly javaIndex: RouterIndex;
  readonly budget?: DeadlineBudget;
  readonly signal?: AbortSignal;
  readonly generation?: number;
};

export function checkReadPlanRequest({ budget, signal }: ReadPlanRequest): void {
  if (signal?.aborted) throw new JavaIntelligenceError("CANCELLED", "Cancelled during read-plan construction");
  budget?.throwIfExpired("read-plan construction");
}

function withReadPlanOptions<T>(input: ReadPlanRequest, budget: DeadlineBudget | undefined, action: () => Promise<T>): Promise<T> {
  const { javaIndex, signal } = input;
  return javaIndex.withRequestOptions && (budget || signal)
    ? javaIndex.withRequestOptions({ ...(budget && { budget }), ...(signal && { signal }) }, action)
    : action();
}

export function queryReadPlanCallers(input: ReadPlanRequest, files: readonly CandidateFile[], callerMethodIds?: readonly string[]) {
  return withReadPlanOptions(input, input.budget, () => callerPositionsByPath(files, input.javaIndex, callerMethodIds));
}

const READ_RANGE_RESERVE_GAP = "Optional read-range query skipped to preserve the request time reserve; returning a file-only plan.";
const READ_RANGE_DEADLINE_GAP = "Optional read-range query exceeded its deadline; returning a file-only plan.";

export function isReadRangeTimeoutGap(gap: string): boolean {
  return gap === READ_RANGE_RESERVE_GAP || gap === READ_RANGE_DEADLINE_GAP;
}

export async function queryReadPlanRanges(input: ReadPlanRequest, requests: IndexedReadRangeRequest[]): Promise<{
  rangeResults: IndexedReadRangeResult[];
  rangeGap?: string;
}> {
  addImpactCount("rangeRequests", 0);
  if (requests.length === 0) return { rangeResults: [] };
  const rangeBudget = input.budget?.forStage(Number.MAX_SAFE_INTEGER, READ_PLAN_RETURN_RESERVE_MS);
  if (rangeBudget?.expired()) {
    return { rangeResults: [], rangeGap: READ_RANGE_RESERVE_GAP };
  }
  if (rangeBudget && !input.javaIndex.withRequestOptions) {
    return { rangeResults: [], rangeGap: "Optional read-range query could not use a separate deadline; returning a file-only plan." };
  }
  try {
    const rangeResults = await withReadPlanOptions(input, rangeBudget, async () => {
      checkReadPlanRequest(input);
      rangeBudget?.throwIfExpired("read-range query");
      addImpactCount("rangeRequests", requests.length);
      return input.javaIndex.queryReadRanges(requests, input.generation);
    });
    return { rangeResults };
  } catch (error) {
    if (!rangeBudget?.ownsExpiry(error)) throw error;
    // Only the range query's own deadline permits a partial plan while the request remains live.
    checkReadPlanRequest(input);
    return { rangeResults: [], rangeGap: READ_RANGE_DEADLINE_GAP };
  }
}
