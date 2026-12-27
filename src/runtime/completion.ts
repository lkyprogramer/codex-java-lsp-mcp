// input: Outcome of a bounded provider operation.
// output: One shared completion vocabulary for caching and reporting decisions.
// pos: Single source of truth for "is this result whole enough to cache".
import type { JavaIntelligenceErrorCode } from "./intelligence-error.js";

export type Completion =
  | "COMPLETE"
  | "PARTIAL_TIMEOUT"
  | "PARTIAL_LIMIT"
  | "CANCELLED"
  | "FAILED";

export function isCacheableCompletion(value: Completion): boolean {
  return value === "COMPLETE";
}

export function completionForError(code: JavaIntelligenceErrorCode): Completion {
  if (code === "DEADLINE_EXCEEDED") return "PARTIAL_TIMEOUT";
  if (code === "CANCELLED") return "CANCELLED";
  return "FAILED";
}
