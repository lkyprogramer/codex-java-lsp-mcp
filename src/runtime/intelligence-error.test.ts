import assert from "node:assert/strict";
import test from "node:test";
import {
  JAVA_INTELLIGENCE_ERROR_RECOVERY,
  JavaIntelligenceError,
  rethrowIfTerminal,
  terminalErrorCode,
  type JavaIntelligenceErrorCode
} from "./intelligence-error.js";

test("only deadline and cancellation are terminal", () => {
  const deadline = new JavaIntelligenceError("DEADLINE_EXCEEDED", "late");
  const cancelled = new JavaIntelligenceError("CANCELLED", "stop");
  assert.equal(terminalErrorCode(deadline), "DEADLINE_EXCEEDED");
  assert.equal(terminalErrorCode(cancelled), "CANCELLED");
  assert.throws(() => rethrowIfTerminal(deadline), error => error === deadline);
  assert.throws(() => rethrowIfTerminal(cancelled), error => error === cancelled);
  for (const other of [new JavaIntelligenceError("SEARCH_FAILED", "rg"), new Error("DEADLINE_EXCEEDED"), "CANCELLED", undefined]) {
    assert.equal(terminalErrorCode(other), undefined);
    assert.doesNotThrow(() => rethrowIfTerminal(other));
  }
});

test("recovery policy map covers all 17 JavaIntelligenceErrorCode values with compact hints", () => {
  const expectedCodes: JavaIntelligenceErrorCode[] = [
    "DEADLINE_EXCEEDED",
    "CANCELLED",
    "JDT_NOT_READY",
    "JDT_BROKEN",
    "JDT_BACKOFF",
    "JDT_BUSY_OTHER_SESSION",
    "JDT_ORPHANED",
    "JDT_CONFIG_ERROR",
    "LEASE_CONFIG_ERROR",
    "JDT_SERVER_ERROR",
    "SEARCH_TIMEOUT",
    "SEARCH_FAILED",
    "INDEX_PARTIAL",
    "INDEX_CORRUPT",
    "OUTSIDE_REPO",
    "INVALID_INPUT",
    "DISCOVERY_UNSUPPORTED"
  ];
  assert.deepEqual(Object.keys(JAVA_INTELLIGENCE_ERROR_RECOVERY).sort(), [...expectedCodes].sort());
  const nonRetryable = new Set<JavaIntelligenceErrorCode>([
    "JDT_CONFIG_ERROR",
    "LEASE_CONFIG_ERROR",
    "SEARCH_FAILED",
    "INDEX_CORRUPT",
    "OUTSIDE_REPO",
    "INVALID_INPUT",
    "DISCOVERY_UNSUPPORTED"
  ]);
  for (const code of expectedCodes) {
    const policy = JAVA_INTELLIGENCE_ERROR_RECOVERY[code];
    assert.equal(policy.retryable, !nonRetryable.has(code), code);
    assert.equal(typeof policy.hint, "string", code);
    assert.ok(policy.hint.trim().length > 0 && policy.hint.length <= 160, `${code}: ${policy.hint}`);
  }
});
