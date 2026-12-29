import assert from "node:assert/strict";
import test from "node:test";
import { fullTap, publishReceipt, releaseAction, validateAcceptance, verifyBrokerExit } from "./ilv2-mac-release.mjs";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { recordValidationCommand } from "./run-isolated-validation.mjs";
import { currentReleaseProgress, releaseProgress, verifyStageOrder } from "./ilv2-mac-release-timeline.mjs";

async function directory(t) {
  const root = await mkdtemp(path.join(tmpdir(), "release-evidence-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test("progress measures the union of controller and broker intervals and keeps unfinished work visible", () => {
  const entry = (id, status, ms) => ({ id, pid: 7, status, atNs: String(ms * 1e6) });
  const events = [entry("broker", "START", 1), entry("dist", "START", 2), entry("dist", "PASS", 10),
    entry("broker", "PASS", 12), entry("seal", "START", 14)];
  assert.deepEqual(releaseProgress(events), { pending: [events.at(-1)], coveredMs: 11 });
  assert.equal(releaseProgress([...events, entry("seal", "PASS", 18)]).coveredMs, 15);
  assert.throws(() => releaseProgress(events.slice(1)), /unmatched/);
});

test("an interrupted controller dispatches no next command and a failed command keeps both streams", async t => {
  const root = await directory(t);
  const options = { cwd: root, env: process.env };
  await assert.rejects(recordValidationCommand(root, process.execPath, ["-v"], { ...options, signal: AbortSignal.abort() }), { name: "AbortError" });
  assert.deepEqual(await readdir(root), []);
  await assert.rejects(recordValidationCommand(root, process.execPath,
    ["-e", "console.log('before');console.error('failure');process.exitCode=7"], options), /exited with 7/);
  const record = JSON.parse(await readFile(path.join(root, "0.command.json")));
  assert.equal(record.exitCode, 7);
  assert.ok(record.lastOutputMs <= record.closeMs && record.closeMs <= record.elapsedMs);
  assert.equal(await readFile(path.join(root, record.stderr), "utf8"), "failure\n");
  assert.equal(await readFile(path.join(root, record.stdout), "utf8"), "before\n");
});

test("a second prepare cannot corrupt progress or satisfy missing stages for the first controller", async t => {
  const root = await directory(t);
  const entries = [];
  function stage(role, inner = false, pid = 7) {
    for (const status of ["START", "PASS"]) {
      const parent = inner ? "prepare/broker" : "prepare";
      entries.push({ id: parent + "/" + role, role, parent, status, pid: inner ? 8 : pid, parentPid: inner ? pid : 1, atNs: String(entries.length * 1e6) });
    }
  }
  for (const role of ["clean-main", "jdk", "npm-ci", "hygiene", "lint", "broker"]) stage(role);
  const close = entries.pop();
  stage("clean-main", false, 9);
  for (const role of ["runtime", "checkout", "source-dependencies", "dependency-copy", "copied-dependencies",
    "dependencies", "typescript", "native-signing", "stamp", "identity", "initial-inventory", "dist", "scripts",
    "smoke", "final-identity", "final-toolchain", "final-inventory"]) stage(role, true);
  entries.push({ ...close, atNs: String(entries.length * 1e6) });
  for (const role of ["final-main", "test-evidence", "resources-released"]) stage(role);
  assert.equal(verifyStageOrder(entries, 7).pending.length, 0);
  assert.throws(() => verifyStageOrder(entries.filter(row => row.role !== "dist"), 7), /stage order/);
  assert.throws(() => verifyStageOrder(entries.with(-1, { ...entries.at(-1), status: "FAIL" }), 7), /stage order/);
  await writeFile(path.join(root, "prepare-started.json"), JSON.stringify({ controller: 7 }));
  await writeFile(path.join(root, "release-events.jsonl"), entries.map(row => JSON.stringify(row)).join("\n") + "\n{");
  assert.equal(currentReleaseProgress(root).step.role, "resources-released");
  stage("recover", false, 9);
  stage("receipt", false, 9);
  await writeFile(path.join(root, "release-events.jsonl"), entries.map(row => JSON.stringify(row)).join("\n") + "\n");
  assert.equal(currentReleaseProgress(root).step.role, "receipt");
});

test("receipt publication is exclusive and an interrupted write can be recovered", async t => {
  const root = await directory(t);
  const file = path.join(root, "seal-result.json");
  const signal = new AbortController().signal;
  await assert.rejects(publishReceipt(file, "incomplete", AbortSignal.abort()), { name: "AbortError" });
  assert.deepEqual(await readdir(root), []);
  await publishReceipt(file, "accepted", signal);
  await assert.rejects(publishReceipt(file, "another", signal), { code: "EEXIST" });
  assert.equal(await readFile(file, "utf8"), "accepted");
  assert.deepEqual(await readdir(root), ["seal-result.json"]);
});

test("release cannot seal a truncated or repeated TAP terminal summary", async () => {
  const tap = "TAP version 13\nok 1 - unit\n1..1\n# tests 1\n# suites 0\n# pass 1\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n# duration_ms 1\n";
  assert.equal(fullTap(tap).tests, 1);
  // Frozen Node uses the file ordinal for the implicit test of an empty file.
  const empty = tap.replace("ok 1 - unit", "ok 2 - dist/empty.test.js");
  assert.throws(() => fullTap(empty, ["dist/empty.test.js"]), /TAP/);
  assert.equal(fullTap(empty, ["dist/other.test.js", "dist/empty.test.js"]).tests, 1);
  for (const broken of ["", tap + tap, tap.split("# todo")[0], tap.replace("1..1", "1..0"), tap.replace("ok 1", "ok 2")]) {
    assert.throws(() => fullTap(broken), /TAP/);
  }
});

test("owned resources and interrupted controllers block release before a seal is written", async t => {
  const root = await directory(t);
  await mkdir(path.join(root, "raw"));
  await writeFile(path.join(root, "validation-index.jsonl"), JSON.stringify({ commands: [{ pid: process.pid }] }) + "\n");
  await assert.rejects(verifyBrokerExit(root, new AbortController().signal), /owned process still alive/);
  await assert.rejects(verifyBrokerExit(root, AbortSignal.abort()), { name: "AbortError" });
  assert.deepEqual((await readdir(root)).sort(), ["raw", "validation-index.jsonl"]);
});

const gitSha = "a".repeat(40);
const sha256 = "c".repeat(64);
const policy = JSON.parse(await readFile(new URL("./ilv2-mac-release-policy.json", import.meta.url)));
const receipt = {
  status: "PASS", gitSha, exitCode: 0, sealedRelease: { path: "/run/sealed-release.json", sha256 },
  tap: { tests: [1652, 706], pass: [1651, 695], fail: [0, 0], todo: [0, 0], cancelled: [0, 0], skipped: [1, 11] },
  skips: policy.skips
};

test("only a fresh preparation can build; retries never rebuild or restart an installed release", () => {
  assert.equal(releaseAction("prepare", false), "build");
  assert.equal(releaseAction("prepare", true), "verify");
  assert.equal(releaseAction("check", true), "verify");
  assert.throws(() => releaseAction("check", false), /missing/);
  assert.throws(() => releaseAction("deploy", false), /missing/);
  assert.equal(releaseAction("deploy", true, gitSha.slice(0, 12), gitSha), "installed");
  assert.equal(releaseAction("deploy", true, "b".repeat(12), gitSha), "install");
  assert.throws(() => releaseAction("deploy", true, undefined, gitSha), /production/);
});

test("release rejects stale, partial or differently skipped evidence before installation", () => {
  validateAcceptance(receipt, gitSha, sha256, policy);
  for (const change of [
    { status: "FAIL" }, { exitCode: 1 }, { gitSha: gitSha.slice(0, 12) + "b".repeat(28) },
    { sealedRelease: { ...receipt.sealedRelease, sha256: "b".repeat(64) } },
    { skips: [...receipt.skips.slice(1), "another test # SKIP"] },
    ...["fail", "todo", "cancelled", "tests", "pass", "skipped"].map(k => ({ tap: { ...receipt.tap, [k]: [1, 1] } })),
    { tap: { ...receipt.tap, tests: [1651, 706], pass: [1650, 695] } },
    { tap: { ...receipt.tap, tests: [1652, 705], pass: [1651, 694] } }
  ]) assert.throws(() => validateAcceptance({ ...receipt, ...change }, gitSha, sha256, policy));
});
