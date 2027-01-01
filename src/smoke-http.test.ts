import assert from "node:assert/strict";
import test from "node:test";
import { parseSmokeArguments, staticSmokeRetryDelay } from "./smoke-http.js";

test("HTTP smoke accepts exactly one explicit repository selector", () => {
  const byProject = parseSmokeArguments([
    "--url", "http://127.0.0.1:38456/mcp",
    "--project-id", "fixture",
    "--start"
  ]);
  assert.equal(byProject.projectId, "fixture");
  assert.equal(byProject.repoRoot, undefined);
  assert.equal(byProject.start, true);

  const byRoot = parseSmokeArguments([
    "--url", "http://127.0.0.1:38456/mcp",
    "--repo-root", "/tmp/fixture",
    "--query", "demo.StaticSmoke"
  ]);
  assert.equal(byRoot.repoRoot, "/tmp/fixture");
  assert.equal(byRoot.query, "demo.StaticSmoke");
  assert.throws(() => parseSmokeArguments(["--url", "http://127.0.0.1:38456/mcp", "--query", "demo.StaticSmoke"]), /repository selector/);
  assert.throws(() => parseSmokeArguments([
    "--url", "http://127.0.0.1:38456/mcp",
    "--repo-root", "/tmp/fixture",
    "--project-id", "fixture"
  ]), /mutually exclusive/);
});

test("HTTP smoke requires --url and does not read JAVA_LSP_HTTP_URL", () => {
  const previous = process.env.JAVA_LSP_HTTP_URL;
  process.env.JAVA_LSP_HTTP_URL = "http://127.0.0.1:1/mcp";
  try {
    assert.throws(() => parseSmokeArguments([]), /--url is required/);
  } finally {
    if (previous === undefined) delete process.env.JAVA_LSP_HTTP_URL;
    else process.env.JAVA_LSP_HTTP_URL = previous;
  }
});


test("static smoke retries only recognized index errors with explicit positive retry advice", () => {
  const retry = JSON.stringify({ status: "INDEX_NOT_READY", retryable: true, retryAfterMs: 1000 });
  assert.equal(staticSmokeRetryDelay("INDEX_PARTIAL", retry), 1000);
  assert.equal(staticSmokeRetryDelay("INDEX_NOT_READY", retry), 1000);
  assert.equal(staticSmokeRetryDelay("DEADLINE_EXCEEDED", retry), undefined);
  assert.equal(staticSmokeRetryDelay("INDEX_PARTIAL", "未知"), undefined);
  assert.equal(staticSmokeRetryDelay("INDEX_PARTIAL", '{"retryable":false,"retryAfterMs":1000}'), undefined);
  for (const retryAfterMs of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, "1000"]) {
    assert.equal(staticSmokeRetryDelay("INDEX_PARTIAL", JSON.stringify({ retryable: true, retryAfterMs })), undefined);
  }
});
