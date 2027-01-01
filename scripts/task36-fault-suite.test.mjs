import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";

const EXPECTED_CASES = [
  {
    id: "rg-partial-timeout",
    testFile: "dist/search/rg-runner.test.js",
    testNamePattern: "^rg timeout returns partial evidence but is not complete$",
    expectedInvariant: "timeout returns PARTIAL_TIMEOUT rather than COMPLETE"
  },
  {
    id: "rg-partial-limit",
    testFile: "dist/search/rg-runner.test.js",
    testNamePattern: "^the match cap makes the result PARTIAL_LIMIT$",
    expectedInvariant: "a match limit returns PARTIAL_LIMIT rather than COMPLETE",
    accepted_variance: "limit seam only; this does not claim a real OS ENOBUFS condition"
  },
  {
    id: "java-index-crash",
    testFile: "dist/java-index/snapshot/query-pool.test.js",
    testNamePattern: "^repeated child errors settle once without an unhandled error$",
    expectedInvariant: "a crashing query worker settles its caller once and never crashes the owner"
  },
  {
    id: "snapshot-corruption",
    testFile: "dist/java-index/snapshot/snapshot-store.test.js",
    testNamePattern: "^recovery refuses a binding that does not match its snapshot manifest$",
    expectedInvariant: "a snapshot that does not match its binding is never served; recovery refuses it"
  },
  {
    id: "watcher-error",
    testFile: "dist/java-index/snapshot/workspace-tracker.test.js",
    testNamePattern: "^stream-restart-requires-full-hash$",
    expectedInvariant: "a lost or restarted change stream forces a full content hash before FRESH"
  },
  {
    id: "dirty-reconcile",
    testFile: "dist/java-index/snapshot/workspace-tracker.test.js",
    testNamePattern: "^a full-stat signal during a path round survives it, and an abandoned periodic hash stays owed$",
    expectedInvariant: "a change whose round is abandoned stays owed for a later round"
  },
  {
    id: "shared-build-waiters",
    testFile: "dist/java-index/snapshot/query-pool.test.js",
    testNamePattern: "^caller-timeout-preserves-shared-build$",
    expectedInvariant: "one deadline and one cancellation leave the shared build running for the remaining waiter"
  }
];

test("Task 36 fault suite records the authority manifest, per-case evidence hashes, and a passing aggregate gate", async t => {
  const artifactDir = await mkdtemp(path.join(os.tmpdir(), "task36-fault-suite-"));
  const output = path.join(artifactDir, "result.json");
  t.after(() => rm(artifactDir, { recursive: true, force: true }));

  const result = spawnSync(process.execPath, ["scripts/task36-fault-suite.mjs", "--output", output], {
    cwd: path.resolve(import.meta.dirname, ".."),
    encoding: "utf8",
    timeout: 90_000
  });

  assert.equal(result.status, 0, result.stderr || result.stdout);
  const payload = JSON.parse(await readFile(output, "utf8"));

  assert.equal(payload.schemaVersion, 2);
  assert.deepEqual(payload.gate, {
    requiredCaseCount: EXPECTED_CASES.length,
    passed: true
  });
  assert.deepEqual(payload.cases.map(({ id, testFile, testNamePattern, expectedInvariant, accepted_variance }) => ({
    id,
    testFile,
    testNamePattern,
    expectedInvariant,
    ...(accepted_variance ? { accepted_variance } : {})
  })), EXPECTED_CASES);
  assert.ok(payload.cases.every(item => item.status === "passed"));
  assert.ok(payload.cases.every(item => item.exitCode === 0));
  assert.ok(payload.cases.every(item => item.signal === null));
  assert.ok(payload.cases.every(item => item.selectedTestCount === 1));
  assert.ok(payload.cases.every(item => item.selectedTestNames.length === 1));
  assert.ok(payload.cases.every(item => new RegExp(item.testNamePattern).test(item.selectedTestNames[0])));
  assert.ok(payload.cases.every(item => /^[a-f0-9]{64}$/.test(item.stdoutSha256)));
  assert.ok(payload.cases.every(item => /^[a-f0-9]{64}$/.test(item.stderrSha256)));
});

test("Task 36 fault suite bounds every child test and records a timeout as a failed case", async t => {
  const artifactDir = await mkdtemp(path.join(os.tmpdir(), "task36-fault-timeout-"));
  const output = path.join(artifactDir, "result.json");
  t.after(() => rm(artifactDir, { recursive: true, force: true }));

  const result = spawnSync(process.execPath, [
    "scripts/task36-fault-suite.mjs",
    "--output", output,
    "--case-timeout-ms", "1"
  ], {
    cwd: path.resolve(import.meta.dirname, ".."),
    encoding: "utf8",
    timeout: 10_000
  });

  assert.equal(result.status, 1, result.stderr || result.stdout);
  const payload = JSON.parse(await readFile(output, "utf8"));
  assert.equal(payload.manifest.caseTimeoutMs, 1);
  assert.equal(payload.gate.passed, false);
  assert.equal(payload.cases[0].status, "failed");
  assert.equal(payload.cases[0].timedOut, true);
});
