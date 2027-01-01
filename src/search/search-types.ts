// input: A ripgrep query bounded by a request deadline.
// output: File matches plus how complete the search actually was.
// pos: Completion travels with the result so callers cannot cache a truncated search.
import type { Completion } from "../runtime/completion.js";
import type { JavaIntelligenceErrorCode } from "../runtime/intelligence-error.js";

export type SearchPosition = { line: number; column: number };

export type SearchFileMatch = {
  absolutePath: string;
  matchCount: number;
  positions: SearchPosition[];
};

export type SearchResult = {
  files: SearchFileMatch[];
  /** Whether the search actually launched a process. */
  commandStarted?: boolean;
  completion: Completion;
  rawBytes: number;
  totalMatches: number;
  elapsedMs: number;
  stderrTail?: string;
  errorCode?: JavaIntelligenceErrorCode;
};

export function unstartedSearchResult(
  completion: "COMPLETE" | "PARTIAL_TIMEOUT" | "FAILED",
  elapsedMs = 0
): SearchResult {
  return {
    files: [],
    commandStarted: false,
    completion,
    rawBytes: 0,
    totalMatches: 0,
    elapsedMs,
    errorCode: completion === "PARTIAL_TIMEOUT" ? "SEARCH_TIMEOUT"
      : completion === "FAILED" ? "SEARCH_FAILED" : undefined
  };
}

export type RgQuery = {
  pattern: string;
  roots: string[];
  globs: string[];
  cwd: string;
};
