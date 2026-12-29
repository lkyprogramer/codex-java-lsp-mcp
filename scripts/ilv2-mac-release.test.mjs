import assert from "node:assert/strict";
import test from "node:test";
import { releaseAction, validateAcceptance } from "./ilv2-mac-release.mjs";
import { readFile } from "node:fs/promises";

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
