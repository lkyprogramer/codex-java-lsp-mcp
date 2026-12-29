import assert from "node:assert/strict";
import test from "node:test";
import path from "node:path";
import { classifyPath, repoCacheBase } from "./repo-layout.js";

test("repoCacheBase honors JAVA_LSP_CACHE_ROOT for an isolated process", () => {
  const previousRoot = process.env.JAVA_LSP_CACHE_ROOT;
  const previousBase = process.env.JAVA_LSP_CACHE_BASE;
  try {
    delete process.env.JAVA_LSP_CACHE_BASE;
    process.env.JAVA_LSP_CACHE_ROOT = "/tmp/codex-java-lsp-isolated-cache";
    assert.equal(repoCacheBase(), path.resolve("/tmp/codex-java-lsp-isolated-cache"));
  } finally {
    if (previousRoot === undefined) delete process.env.JAVA_LSP_CACHE_ROOT;
    else process.env.JAVA_LSP_CACHE_ROOT = previousRoot;
    if (previousBase === undefined) delete process.env.JAVA_LSP_CACHE_BASE;
    else process.env.JAVA_LSP_CACHE_BASE = previousBase;
  }
});

test("repoCacheBase defaults to ~/Library/Caches/codex-java-lsp-ilv2 when unset", () => {
  assert.equal(
    repoCacheBase({ HOME: "/Users/dev" }),
    path.join("/Users/dev", "Library", "Caches", "codex-java-lsp-ilv2")
  );
  assert.equal(
    repoCacheBase({
      HOME: "/Users/dev",
      JAVA_LSP_CACHE_BASE: "~/custom-cache",
      JAVA_LSP_CACHE_ROOT: "/tmp/ignored-root"
    }),
    path.join("/Users/dev", "custom-cache")
  );
});

test("path classification treats integration tests as tests and can preserve the exact source set name", () => {
  const file = "/repo/modules/exam/src/integrationTest/java/ExamIT.java";
  assert.equal(classifyPath("/repo", file).sourceSet, "test");
  assert.equal(classifyPath("/repo", file, { exactSourceSet: true }).sourceSet, "integrationTest");
});
