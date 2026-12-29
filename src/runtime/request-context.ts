// input: A resolved repo plus the public java_impact options and freshness state.
// output: The per-request identity, generation, freshness policy and absolute
//         budget every stage shares.
// pos: Created once per MCP request by the runtime manager's freshness barrier;
//      never rebuilt inside a provider and never stored on shared runtime state.
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { noteTelemetryRequest } from "../telemetry/impact-telemetry.js";
import { DeadlineBudget } from "./deadline-budget.js";

export type RequestMode = "minimal" | "balanced" | "precision" | "recall";
// The legacy selector still determines the request budget before static routing.
export type SemanticPolicy = "fast" | "auto" | "required";

export type RequestOptionsInput = {
  deadlineSource?: "explicit";
  mode: RequestMode;
  semanticPolicy: SemanticPolicy;
  deadlineMs?: number;
};

export type RequestFreshnessMode =
  | "NORMAL"
  | "WATCHER_NOT_READY"
  | "WATCHER_DEGRADED"
  | "RECONCILING";

export type IndexOpenSource = "own-snapshot" | "cold";

export type RequestContext = {
  requestId: string;
  repoRoot: string;
  repoHash: string;
  familyHash?: string;
  generation: number;
  freshnessMode: RequestFreshnessMode;
  cacheReadAllowed: boolean;
  cacheWriteAllowed: boolean;
  negativeLookupAllowed: boolean;
  /** How JavaIndex was populated for this runtime (its own snapshot, or a cold local build). */
  indexOpenSource?: IndexOpenSource;
  mode: RequestMode;
  budget: DeadlineBudget;
  signal?: AbortSignal;
  startedAtMs: number;
};

export const MAX_REQUEST_DEADLINE_MS = 15000;

export function defaultDeadlineMs(mode: RequestMode, policy: SemanticPolicy): number {
  if (policy === "required") return 5000;
  if (policy === "auto") return 3000;
  if (mode === "minimal") return 1500;
  return 2000;
}

export function createRequestBudget(requestOptions?: RequestOptionsInput): DeadlineBudget {
  const mode = requestOptions?.mode ?? "balanced";
  const semanticPolicy = requestOptions?.semanticPolicy ?? "auto";
  const deadlineMs = Math.min(
    MAX_REQUEST_DEADLINE_MS,
    requestOptions?.deadlineMs ?? defaultDeadlineMs(mode, semanticPolicy)
  );
  const budget = DeadlineBudget.fromTimeout(deadlineMs);
  noteTelemetryRequest({
    effectiveDeadlineMs: deadlineMs,
    deadlineSource: requestOptions?.deadlineMs === undefined ? "default" : requestOptions.deadlineSource ?? "route"
  });
  return budget;
}

export function createRequestContext(input: {
  repoRoot: string;
  repoHash: string;
  familyHash?: string;
  generation: number;
  freshnessMode: RequestFreshnessMode;
  cacheReadAllowed: boolean;
  cacheWriteAllowed: boolean;
  negativeLookupAllowed: boolean;
  indexOpenSource?: IndexOpenSource;
  mode: RequestMode;
  semanticPolicy: SemanticPolicy;
  deadlineMs?: number;
  budget?: DeadlineBudget;
  signal?: AbortSignal;
}): RequestContext {
  const deadlineMs = Math.min(
    MAX_REQUEST_DEADLINE_MS,
    input.deadlineMs ?? defaultDeadlineMs(input.mode, input.semanticPolicy)
  );
  return {
    requestId: randomUUID(),
    repoRoot: input.repoRoot,
    repoHash: input.repoHash,
    familyHash: input.familyHash,
    generation: input.generation,
    freshnessMode: input.freshnessMode,
    cacheReadAllowed: input.cacheReadAllowed,
    cacheWriteAllowed: input.cacheWriteAllowed,
    negativeLookupAllowed: input.negativeLookupAllowed,
    indexOpenSource: input.indexOpenSource,
    mode: input.mode,
    budget: input.budget ?? DeadlineBudget.fromTimeout(deadlineMs),
    ...(input.signal ? { signal: input.signal } : {}),
    startedAtMs: performance.now()
  };
}
