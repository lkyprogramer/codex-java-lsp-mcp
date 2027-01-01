// input: Failures raised by tools, ripgrep, the index and request budgets.
// output: One classified error type shared by every provider boundary.
// pos: Error taxonomy; callers branch on `code`, never on message text.
export const JAVA_INTELLIGENCE_ERROR_CODES = [
  "DEADLINE_EXCEEDED", "CANCELLED", "JDT_REMOVED", "SEARCH_TIMEOUT", "SEARCH_FAILED",
  "INDEX_PARTIAL", "INDEX_CORRUPT", "OUTSIDE_REPO", "INVALID_INPUT", "DISCOVERY_UNSUPPORTED"
] as const;
export type JavaIntelligenceErrorCode = typeof JAVA_INTELLIGENCE_ERROR_CODES[number];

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
