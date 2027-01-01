// input: Failures raised by tools, ripgrep, the index and request budgets.
// output: One classified error type shared by every provider boundary.
// pos: Error taxonomy; callers branch on `code`, never on message text.
export const JAVA_INTELLIGENCE_ERROR_CODES = [
  "DEADLINE_EXCEEDED", "CANCELLED", "JDT_REMOVED", "SEARCH_TIMEOUT", "SEARCH_FAILED",
  "INDEX_PARTIAL", "INDEX_CORRUPT", "OUTSIDE_REPO", "INVALID_INPUT", "DISCOVERY_UNSUPPORTED"
] as const;
export type JavaIntelligenceErrorCode = typeof JAVA_INTELLIGENCE_ERROR_CODES[number];

type JavaIntelligenceErrorRecovery = {
  readonly retryable: boolean;
  readonly hint: string;
};

/** Default retryability and compact recovery guidance for every coded failure. */
export const JAVA_INTELLIGENCE_ERROR_RECOVERY: Readonly<Record<JavaIntelligenceErrorCode, JavaIntelligenceErrorRecovery>> = {
  DEADLINE_EXCEEDED: {
    retryable: true,
    hint: "Retry with a larger deadlineMs or narrower scope."
  },
  CANCELLED: {
    retryable: true,
    hint: "The request was cancelled; retry if the result is still needed."
  },
  JDT_REMOVED: {
    retryable: false,
    hint: "JDT is permanently retired; use static queries (java_symbol query, java_impact semanticPolicy=fast) or your project build."
  },
  SEARCH_TIMEOUT: {
    retryable: true,
    hint: "Retry with a narrower query, module/sourceSet filter, or larger deadlineMs."
  },
  SEARCH_FAILED: {
    retryable: false,
    hint: "Inspect the error message and query arguments before retrying."
  },
  INDEX_PARTIAL: {
    retryable: true,
    hint: "Check java_status(start=false) until the static index is ready, then retry; use rg meanwhile."
  },
  INDEX_CORRUPT: {
    retryable: false,
    hint: "Rebuild or clear the static index cache and inspect daemon logs; use rg meanwhile."
  },
  OUTSIDE_REPO: {
    retryable: false,
    hint: "Pass a file path inside the resolved repoRoot or select the matching repository."
  },
  INVALID_INPUT: {
    retryable: false,
    hint: "Fix the tool arguments according to the error message and retry."
  },
  DISCOVERY_UNSUPPORTED: {
    retryable: false,
    hint: "Adjust the query syntax or switch searchMode to auto/text as described in the error message."
  }
};

export class JavaIntelligenceError extends Error {
  constructor(
    readonly code: JavaIntelligenceErrorCode,
    message: string,
    readonly cause?: unknown
  ) {
    super(message, { cause });
    this.name = "JavaIntelligenceError";
  }
}

export type TerminalErrorCode = "DEADLINE_EXCEEDED" | "CANCELLED";

/** The request-level stop codes a degrading catch must never swallow. */
export function terminalErrorCode(error: unknown): TerminalErrorCode | undefined {
  if (!(error instanceof JavaIntelligenceError)) return undefined;
  return error.code === "DEADLINE_EXCEEDED" || error.code === "CANCELLED" ? error.code : undefined;
}

/** Call first in a catch that degrades: deadline and cancellation must reach the request boundary. */
export function rethrowIfTerminal(error: unknown): void {
  if (terminalErrorCode(error)) throw error;
}
