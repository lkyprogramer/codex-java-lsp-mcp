import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { formalTestArgs, verifyTestEvents } from "./ilv2-mac-test-events.mjs";
import { tapCounts } from "./run-isolated-validation.mjs";

test("formal reporter preserves Node TAP, file order, and test outcomes", () => {
  const root = mkdtempSync(path.join(tmpdir(), "mac17-test-events-"));
  const files = ["scripts/a.test.mjs", "scripts/b-empty.test.mjs", "scripts/例.test.mjs"];
  const eventFile = path.join(root, "events.jsonl");
  try {
    mkdirSync(path.join(root, "scripts"));
    symlinkSync(path.join(import.meta.dirname, "ilv2-mac-test-events.mjs"), path.join(root, "scripts/ilv2-mac-test-events.mjs"));
    writeFileSync(path.join(root, files[0]), `
import { describe, it, test } from "node:test";
console.log("from test");
test("same", async t => {
  await t.test("same", () => {});
  await t.test("同名", { skip: "原因" }, () => {});
});
describe("suite", () => {
  it("same", () => {});
  it("same", { todo: "later" }, () => { throw Error("todo"); });
});
`);
    writeFileSync(path.join(root, files[1]), "");
    writeFileSync(path.join(root, files[2]), `
import { test } from "node:test";
test("same", () => { throw Error("intentional fixture failure"); });
test("abort", { signal: AbortSignal.abort() }, () => {});
`);
    const env = {
      ...process.env,
      JAVA_LSP_ISOLATED_VALIDATION: "1",
      JAVA_LSP_TEST_PLAN_ID: "fixture-plan",
      JAVA_LSP_TEST_PARENT_ID: "fixture-parent",
      JAVA_LSP_TEST_ROLE: "test-events-fixture"
    };
    delete env.NODE_TEST_CONTEXT;
    const args = formalTestArgs(root, "scripts/*.test.mjs", eventFile);
    assert.deepEqual(args.slice(-files.length), files);
    const baseline = spawnSync(process.execPath, ["--test", "--test-concurrency=1", ...files], { cwd: root, env, encoding: "utf8" });
    const instrumented = spawnSync(process.execPath, args, { cwd: root, env, encoding: "utf8" });
    assert.equal(baseline.status, 1, baseline.stderr);
    assert.equal(instrumented.status, baseline.status, instrumented.stderr);
    assert.equal(instrumented.stderr, baseline.stderr);
    const normalizeTap = tap => tap.replace(/(duration_ms[: ]+)\d+(\.\d+)?/g, "$1<time>");
    assert.equal(normalizeTap(instrumented.stdout), normalizeTap(baseline.stdout));

    const tap = tapCounts(instrumented.stdout);
    const jsonl = readFileSync(eventFile, "utf8");
    assert.deepEqual(tap, { tests: 8, pass: 4, fail: 1, cancelled: 1, skipped: 1, todo: 1 });
    assert.deepEqual(verifyTestEvents(jsonl, files, tap), tap);
    const events = jsonl.trimEnd().split("\n").map(line => JSON.parse(line));
    const results = events.filter(event => event.kind === "case-result");
    assert.deepEqual(results.filter(event => event.titles.at(-1) === "same").map(event => event.titles),
      [["same", "same"], ["same"], ["suite", "same"], ["suite", "same"], ["same"]]);
    assert.equal(results.find(event => event.outcome === "skipped").skip, "原因");
    assert.equal(results.find(event => event.wrapper).file, files[1]);
    const start = events[0];
    assert.equal(start.planId, "fixture-plan");
    assert.equal(start.parentId, "fixture-parent");
    assert.equal(start.role, "test-events-fixture");
    assert.equal(start.ppid, process.pid);
    assert.ok(start.pid > 0);
    const pgid = spawnSync("/bin/ps", ["-o", "pgid=", "-p", String(process.pid)], { encoding: "utf8" });
    assert.equal(start.pgid, pgid.status === 0 ? Number(pgid.stdout.trim()) : null);
    assert.ok(events.find(event => event.kind === "file-end").lastOutput.monotonicNs);

    assert.throws(() => verifyTestEvents("", files, tap), /test events/);
    assert.throws(() => verifyTestEvents(jsonl, files.toReversed(), tap), /file-start/);
    assert.throws(() => verifyTestEvents(jsonl, files, { ...tap, pass: tap.pass + 1 }), /TAP/);
    assert.throws(() => verifyTestEvents(jsonl, files, { ...tap, skipped: undefined }), /TAP/);
    assert.throws(() => verifyTestEvents(events.slice(0, -1).map(event => JSON.stringify(event)).join("\n"), files, tap), /run-end/);
    const withoutCase = events.filter(event => event !== results[0]).map((event, index) =>
      JSON.stringify({ ...event, sequence: index + 1 })).join("\n");
    assert.throws(() => verifyTestEvents(withoutCase, files, tap), /TAP/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
