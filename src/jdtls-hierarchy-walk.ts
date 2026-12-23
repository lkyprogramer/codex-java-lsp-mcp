// input: A prepare/expand LSP pair plus depth/limit bounds.
// output: Hierarchy roots/edges with COMPLETE or classified partial completion.
// pos: Extracted BFS traversal from JdtlsSession. Containment is applied before
//      an edge is stored or queued, so out-of-repo types never enter the walk.
import type { Completion } from "./runtime/completion.js";
import type { DeadlineBudget } from "./runtime/deadline-budget.js";
import { classifySemanticError, JavaIntelligenceError, type JavaIntelligenceErrorCode } from "./runtime/intelligence-error.js";
import { positiveInteger } from "./resource-defaults.js";
import { normalizeRepoLocation } from "./semantic-location.js";
import type { LspLocation, LspPosition, LspRange } from "./jdtls-lsp-types.js";

export type HierarchyEdge = {
  depth: number;
  from: unknown;
  to: unknown;
  ranges?: LspRange[];
};

export type HierarchyResult = {
  roots: unknown[];
  edges: HierarchyEdge[];
  completion: Completion;
  truncated: boolean;
  requests: number;
  visited: number;
  errorCode?: JavaIntelligenceErrorCode;
};

export type HierarchyWalkInput = {
  file: string;
  line: number;
  column: number;
  prepareMethod: string;
  method: string;
  depth: number;
  limit: number;
  budget: DeadlineBudget;
  signal?: AbortSignal;
  concurrency?: number;
  expand: (item: unknown, related: unknown) => Array<{ next: unknown; edge: Omit<HierarchyEdge, "depth"> }>;
};

export type HierarchyWalkHost = {
  repoRoot: string;
  ensureSemanticStarted(budget: DeadlineBudget, signal: AbortSignal | undefined, stage: string): Promise<void>;
  withDocumentPosition<T>(
    file: string,
    line: number,
    column: number,
    action: (params: { textDocument: { uri: string }; position: { line: number; character: number } }) => Promise<T>
  ): Promise<T>;
  request<T>(method: string, params?: unknown, timeoutMs?: number, signal?: AbortSignal): Promise<T>;
};

/** Hard ceiling on expansion requests regardless of the caller's limit. */
export const MAX_HIERARCHY_REQUESTS = 64;
export const DEFAULT_HIERARCHY_CONCURRENCY = 4;
export const HIERARCHY_PREPARE_CAP_MS = 1000;
export const HIERARCHY_STEP_CAP_MS = 1500;

type QueueEntry = { item: unknown; depth: number };

type BatchExecution = {
  settled: Array<PromiseSettledResult<unknown[]>>;
  firstSiblingFailure?: { index: number; error: unknown };
  timedOutByBudget: boolean;
  batchController: AbortController;
};

export function resolveHierarchyConcurrency(explicit?: number): number {
  if (explicit !== undefined) {
    return Number.isFinite(explicit) && explicit > 0
      ? Math.floor(explicit)
      : DEFAULT_HIERARCHY_CONCURRENCY;
  }
  return positiveInteger(process.env.JAVA_LSP_HIERARCHY_CONCURRENCY, DEFAULT_HIERARCHY_CONCURRENCY);
}

export async function walkHierarchy(host: HierarchyWalkHost, input: HierarchyWalkInput): Promise<HierarchyResult> {
  const edges: HierarchyEdge[] = [];
  const visited = new Set<string>();
  const maxDepth = Math.max(1, input.depth);
  const maxRequests = Math.min(Math.max(1, input.limit), MAX_HIERARCHY_REQUESTS);
  const concurrency = resolveHierarchyConcurrency(input.concurrency);
  let requests = 0;

  const empty = (completion: Completion, errorCode?: JavaIntelligenceErrorCode): HierarchyResult => ({
    roots: [], edges, completion, truncated: false, requests, visited: visited.size, errorCode
  });

  let roots: unknown[];
  try {
    await host.ensureSemanticStarted(input.budget, input.signal, `${input.prepareMethod} startup`);
    roots = await host.withDocumentPosition(input.file, input.line, input.column, params =>
      host.request<unknown[]>(
        input.prepareMethod,
        params,
        Math.max(1, input.budget.remainingMs(HIERARCHY_PREPARE_CAP_MS)),
        input.signal
      )
    ) || [];
  } catch (error) {
    // A prepare that never answered means there is nothing to traverse.
    const classified = classifySemanticError(error);
    return empty(completionForError(classified.code), classified.code);
  }

  const queue: QueueEntry[] = roots.map(item => ({ item, depth: 1 }));
  let limited = false;
  while (queue.length > 0) {
    if (edges.length >= input.limit || requests >= maxRequests) {
      limited = true;
      break;
    }
    const batchLimit = Math.min(concurrency, maxRequests - requests);
    const batch = takeDepthBatch(queue, maxDepth, visited, batchLimit);
    if (batch.length === 0) {
      break;
    }
    const preDispatchError = checkPreDispatchStop(input);
    if (preDispatchError) {
      return {
        roots,
        edges,
        completion: completionForError(preDispatchError.code),
        truncated: true,
        requests,
        visited: visited.size,
        errorCode: preDispatchError.code
      };
    }

    requests += batch.length;
    const execution = await executeHierarchyBatch(host, input, batch);
    const outcome = commitBatch(host, input, batch, execution, { edges, queue, visited });
    if (outcome.errorCode) {
      return {
        roots,
        edges,
        completion: completionForError(outcome.errorCode),
        truncated: true,
        requests,
        visited: visited.size,
        errorCode: outcome.errorCode
      };
    }
    if (outcome.limited) {
      limited = true;
      break;
    }
  }

  const truncated = limited || edges.length >= input.limit;
  return {
    roots,
    edges,
    completion: truncated ? "PARTIAL_LIMIT" : "COMPLETE",
    truncated,
    requests,
    visited: visited.size
  };
}

function checkPreDispatchStop(input: HierarchyWalkInput): JavaIntelligenceError | undefined {
  if (input.signal?.aborted) {
    return new JavaIntelligenceError("CANCELLED", `Cancelled before ${input.method}`);
  }
  if (input.budget.expired()) {
    return new JavaIntelligenceError("DEADLINE_EXCEEDED", `Deadline exceeded before ${input.method}`);
  }
  return undefined;
}

function takeDepthBatch(
  queue: QueueEntry[],
  maxDepth: number,
  visited: Set<string>,
  batchLimit: number
): QueueEntry[] {
  const batch: QueueEntry[] = [];
  let batchDepth: number | undefined;
  while (queue.length > 0 && batch.length < batchLimit) {
    const head = queue[0];
    if (!head) break;
    if (batchDepth !== undefined && head.depth !== batchDepth) {
      break;
    }
    queue.shift();
    if (head.depth > maxDepth) {
      continue;
    }
    const key = hierarchyItemKey(head.item);
    if (!key || visited.has(key)) {
      continue;
    }
    visited.add(key);
    batchDepth ??= head.depth;
    batch.push(head);
  }
  return batch;
}

async function executeHierarchyBatch(
  host: HierarchyWalkHost,
  input: HierarchyWalkInput,
  batch: QueueEntry[]
): Promise<BatchExecution> {
  const stepTimeoutMs = Math.max(1, input.budget.remainingMs(HIERARCHY_STEP_CAP_MS));
  const batchController = new AbortController();
  let timedOutByBudget = false;
  let firstSiblingFailure: { index: number; error: unknown } | undefined;

  const onParentAbort = (): void => {
    if (!batchController.signal.aborted) {
      batchController.abort(input.signal?.reason);
    }
  };
  if (input.signal?.aborted) {
    onParentAbort();
  } else {
    input.signal?.addEventListener("abort", onParentAbort, { once: true });
  }

  const timer = setTimeout(() => {
    timedOutByBudget = true;
    if (!batchController.signal.aborted) {
      batchController.abort(
        new JavaIntelligenceError("DEADLINE_EXCEEDED", `Deadline exceeded during ${input.method}`)
      );
    }
  }, stepTimeoutMs);

  try {
    const settled = await Promise.allSettled(
      batch.map((entry, index) =>
        host.request<unknown[]>(
          input.method,
          { item: entry.item },
          stepTimeoutMs,
          batchController.signal
        ).catch((error: unknown) => {
          if (!firstSiblingFailure && !timedOutByBudget && !input.signal?.aborted) {
            firstSiblingFailure = { index, error };
          }
          if (!batchController.signal.aborted) {
            batchController.abort();
          }
          throw error;
        })
      )
    );
    return { settled, firstSiblingFailure, timedOutByBudget, batchController };
  } finally {
    clearTimeout(timer);
    input.signal?.removeEventListener("abort", onParentAbort);
  }
}

function classifyBatchRejection(
  index: number,
  reason: unknown,
  input: HierarchyWalkInput,
  execution: BatchExecution
): JavaIntelligenceErrorCode {
  if (input.signal?.aborted) {
    return "CANCELLED";
  }
  if (execution.timedOutByBudget) {
    return "DEADLINE_EXCEEDED";
  }
  const classified = classifySemanticError(reason);
  if (
    classified.code === "CANCELLED"
    && execution.firstSiblingFailure
    && execution.firstSiblingFailure.index !== index
  ) {
    return classifySemanticError(execution.firstSiblingFailure.error).code;
  }
  return classified.code;
}

function commitBatch(
  host: HierarchyWalkHost,
  input: HierarchyWalkInput,
  batch: QueueEntry[],
  execution: BatchExecution,
  state: { edges: HierarchyEdge[]; queue: QueueEntry[]; visited: Set<string> }
): { limited: boolean; errorCode?: JavaIntelligenceErrorCode } {
  const { edges, queue, visited } = state;
  for (let i = 0; i < batch.length; i += 1) {
    const entry = batch[i];
    const outcome = execution.settled[i];
    if (!entry || !outcome) continue;
    if (outcome.status === "rejected") {
      if (!execution.batchController.signal.aborted) {
        execution.batchController.abort();
      }
      return {
        limited: false,
        errorCode: classifyBatchRejection(i, outcome.reason, input, execution)
      };
    }
    for (const { next, edge } of input.expand(entry.item, outcome.value ?? [])) {
      if (edges.length >= input.limit) {
        if (!execution.batchController.signal.aborted) {
          execution.batchController.abort();
        }
        return { limited: true };
      }
      // Containment is applied before insertion so an out-of-repo type can
      // never enter the edge set or the traversal queue.
      if (!next || !isRepoHierarchyItem(host.repoRoot, next)) {
        continue;
      }
      edges.push({ depth: entry.depth, ...edge });
      const nextKey = hierarchyItemKey(next);
      if (nextKey && !visited.has(nextKey)) {
        queue.push({ item: next, depth: entry.depth + 1 });
      }
    }
  }
  return { limited: false };
}

export function isRepoHierarchyItem(repoRoot: string, item: unknown): boolean {
  const location = hierarchyItemLocation(item);
  return Boolean(location && normalizeRepoLocation(repoRoot, location));
}

/** Stable identity for a hierarchy item, so a cycle is visited exactly once. */
export function hierarchyItemKey(item: unknown): string | undefined {
  if (!item || typeof item !== "object") return undefined;
  const value = item as Record<string, unknown>;
  const uri = typeof value.uri === "string" ? value.uri : "";
  const name = typeof value.name === "string" ? value.name : "";
  const range = isLspRange(value.selectionRange)
    ? value.selectionRange
    : isLspRange(value.range)
      ? value.range
      : undefined;
  if (!uri || !range) return undefined;
  return `${uri}:${range.start.line}:${range.start.character}:${name}`;
}

export function hierarchyItemLocation(item: unknown): LspLocation | undefined {
  if (!item || typeof item !== "object") return undefined;
  const record = item as { uri?: unknown; range?: unknown; selectionRange?: unknown };
  const range = isLspRange(record.selectionRange)
    ? record.selectionRange
    : isLspRange(record.range)
      ? record.range
      : undefined;
  return typeof record.uri === "string" && range ? { uri: record.uri, range } : undefined;
}

function isLspRange(value: unknown): value is LspRange {
  if (!value || typeof value !== "object") return false;
  const record = value as { start?: unknown; end?: unknown };
  return isLspPosition(record.start) && isLspPosition(record.end);
}

function isLspPosition(value: unknown): value is LspPosition {
  if (!value || typeof value !== "object") return false;
  const record = value as { line?: unknown; character?: unknown };
  return typeof record.line === "number" && typeof record.character === "number";
}

export function completionForError(code: JavaIntelligenceErrorCode): Completion {
  if (code === "DEADLINE_EXCEEDED") return "PARTIAL_TIMEOUT";
  if (code === "CANCELLED") return "CANCELLED";
  return "FAILED";
}
