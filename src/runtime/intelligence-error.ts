// input: Failures raised by JDT LS, ripgrep, the index and request budgets.
// output: One classified error type shared by every provider boundary.
// pos: Error taxonomy; callers branch on `code`, never on message text.
export type JavaIntelligenceErrorCode =
  | "DEADLINE_EXCEEDED"
  | "CANCELLED"
  | "JDT_NOT_READY"
  | "JDT_BROKEN"
  | "JDT_BACKOFF"
  | "JDT_BUSY_OTHER_SESSION"
  | "JDT_ORPHANED"
  | "JDT_CONFIG_ERROR"
  | "LEASE_CONFIG_ERROR"
  | "JDT_SERVER_ERROR"
  | "SEARCH_TIMEOUT"
  | "SEARCH_FAILED"
  | "INDEX_PARTIAL"
  | "INDEX_CORRUPT"
  | "OUTSIDE_REPO"
  | "INVALID_INPUT"
  | "DISCOVERY_UNSUPPORTED";

type JavaIntelligenceErrorRecovery = {
  readonly retryable: boolean;
  readonly hint: string;
};

/** Default retryability and compact recovery guidance for every coded failure. */
export const JAVA_INTELLIGENCE_ERROR_RECOVERY: Readonly<Record<JavaIntelligenceErrorCode, JavaIntelligenceErrorRecovery>> = {
  DEADLINE_EXCEEDED: {
    retryable: true,
    hint: "Retry with a larger deadlineMs, narrower scope, or static queries (semanticPolicy=fast)."
  },
  CANCELLED: {
    retryable: true,
    hint: "The request was cancelled; retry if the result is still needed."
  },
  JDT_NOT_READY: {
    retryable: true,
    hint: "Wait briefly or check java_status, then retry; or use static queries (semanticPolicy=fast)."
  },
  JDT_BROKEN: {
    retryable: true,
    hint: "Restart JDT LS with java_runtime(action=restart) or fall back to static queries."
  },
  JDT_BACKOFF: {
    retryable: true,
    hint: "JDT LS is in backoff; retry shortly, use static queries, or run java_runtime(action=restart)."
  },
  JDT_BUSY_OTHER_SESSION: {
    retryable: true,
    hint: "Another session holds the JDT LS lease; retry shortly or use static queries (semanticPolicy=fast)."
  },
  JDT_ORPHANED: {
    retryable: true,
    hint: "Restart JDT LS with java_runtime(action=restart) to recover the orphaned session, or use static queries."
  },
  JDT_CONFIG_ERROR: {
    retryable: false,
    hint: "Enable LSP for this repo or fix JDT LS configuration, or use static queries (semanticPolicy=fast)."
  },
  LEASE_CONFIG_ERROR: {
    retryable: false,
    hint: "Fix the cross-process lease configuration before retrying semantic tools."
  },
  JDT_SERVER_ERROR: {
    retryable: true,
    hint: "Retry the request, restart JDT LS with java_runtime(action=restart), or fall back to static queries."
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

/**
 * Classifies a semantic failure. Every caught error used to be reported as a
 * timeout, which hid genuine JDT faults and made backoff decisions wrong.
 */
export function classifySemanticError(error: unknown): JavaIntelligenceError {
  if (error instanceof JavaIntelligenceError) return error;
  const record = error && typeof error === "object"
    ? error as { name?: unknown; code?: unknown; message?: unknown }
    : undefined;
  const name = typeof record?.name === "string" ? record.name : "";
  const code = typeof record?.code === "string" ? record.code : "";
  const message = error instanceof Error
    ? error.message
    : typeof record?.message === "string"
      ? record.message
      : String(error);

  if (name === "AbortError" || code === "ABORT_ERR" || code === "ERR_CANCELED") {
    return new JavaIntelligenceError("CANCELLED", message, error);
  }
  if (code === "ETIMEDOUT" || /timed out|deadline exceeded/i.test(message)) {
    return new JavaIntelligenceError("DEADLINE_EXCEEDED", message, error);
  }
  if (/not started|not ready/i.test(message)) {
    return new JavaIntelligenceError("JDT_NOT_READY", message, error);
  }
  if (/connection.*closed|process.*exit|broken pipe|EPIPE/i.test(message)) {
    return new JavaIntelligenceError("JDT_BROKEN", message, error);
  }
  return new JavaIntelligenceError("JDT_SERVER_ERROR", message, error);
}

/** True when the failure says nothing about JDT health. */
export function isExpectedSemanticOutcome(code: JavaIntelligenceErrorCode): boolean {
  return code === "DEADLINE_EXCEEDED"
    || code === "CANCELLED"
    || code === "JDT_BACKOFF"
    || code === "JDT_NOT_READY"
    || code === "JDT_CONFIG_ERROR";
}
