// Prepare one signed full candidate per registered run. Deployment never invokes the build path.
import { spawn } from "node:child_process";
import { lstat, readFile, readlink, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { execute, isMain, managedPath, readJson, requireUnprotectedRoot, requireValue, runCli, sha256, verifyRuntime } from "./ilv2-mac-contracts.mjs";
import { formalTarget } from "./ilv2-mac-formal-target.mjs";
import { verifySealedRelease } from "./ilv2-mac-sealed-release.mjs";
import { tapCounts } from "./run-isolated-validation.mjs";
import { expandCandidateTestGlobs } from "./isolation-utils.mjs";

const source = fileURLToPath(new URL("../", import.meta.url));
const git = async (cwd, ...args) => (await execute("git", args, { cwd })).stdout.trim();

export function releaseAction(mode, hasReceipt, live, sha) {
  requireValue(["prepare", "check", "deploy"].includes(mode), "expected prepare, check or deploy");
  if (!hasReceipt && mode === "prepare") return "build";
  requireValue(hasReceipt, "missing full acceptance; deploy cannot prepare a release");
  if (mode !== "deploy") return "verify";
  requireValue(/^[a-f0-9]{12}$/.test(live), "unknown production version");
  return live === sha.slice(0, 12) ? "installed" : "install";
}

export function validateAcceptance(receipt, sha, digest, policy) {
  requireValue(receipt.status === "PASS" && receipt.exitCode === 0 && /^[a-f0-9]{40}$/.test(sha)
    && receipt.gitSha === sha && /^[a-f0-9]{64}$/.test(digest) && receipt.sealedRelease?.sha256 === digest,
  "release receipt does not match approved commit and seal");
  const { tap } = receipt;
  for (const key of ["tests", "pass", "fail", "cancelled", "skipped", "todo"]) {
    requireValue(Array.isArray(tap[key]) && tap[key].length === 2 && tap[key].every(Number.isSafeInteger), "incomplete full TAP");
  }
  for (const i of [0, 1]) {
    requireValue(tap.pass[i] >= policy.minimumPass[i] && tap.tests[i] === tap.pass[i] + tap.skipped[i]
      && tap.fail[i] === 0 && tap.cancelled[i] === 0 && tap.todo[i] === 0 && tap.skipped[i] === policy.skipped[i], "full TAP mismatch");
  }
  requireValue(JSON.stringify(receipt.skips) === JSON.stringify(policy.skips), "unexpected full skip list");
}

async function cleanMain(sha) {
  requireValue(await git(source, "branch", "--show-current") === "main" && await git(source, "rev-parse", "HEAD") === sha
    && !await git(source, "status", "--porcelain"), "expected clean main at approved commit");
}

async function run(command, args, signal, env = process.env) {
  signal.throwIfAborted();
  await new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: source, env, signal, stdio: ["ignore", "inherit", "inherit"] });
    child.once("error", reject);
    child.once("close", (code, reason) => code === 0 ? resolve() : reject(new Error(`${command} exited ${reason ?? code}`)));
  });
}

async function evidence(root, proof, sha) {
  const directory = path.join(root, "raw", "validation", "upgrade");
  const file = path.join(directory, "sealed-release.json");
  requireValue(proof.path === file && await managedPath(root, file) === file, "unexpected seal location");
  const bytes = await readFile(file);
  requireValue(sha256(bytes) === proof.sha256, "sealed release acceptance digest mismatch");
  const seal = JSON.parse(bytes);
  const resultBytes = await readFile(path.join(directory, "result.json"));
  const record = JSON.parse(resultBytes);
  requireValue(seal.profile === "full" && seal.gitSha === sha.slice(0, 12) && seal.validationSha256 === sha256(resultBytes)
    && record.status === "SELECTED_COMMANDS_PASSED" && !record.mainError && !record.cleanupError
    && record.identity.source === record.identity.candidateSource && Number.isSafeInteger(record.commandCount) && record.commandCount >= 3
    && path.join(record.validationRoot, "candidate") === seal.candidate
    && record.identity.native.signing.mode === "identity" && record.candidateRoot === seal.candidate
    && await managedPath(root, seal.candidate) === seal.candidate && await git(seal.candidate, "rev-parse", "HEAD") === sha
    && (await lstat(path.join(record.validationRoot, "candidate.patch"))).size === 0,
  "release must be a signed full run of the exact unpatched commit");
  const suites = [];
  const skips = [];
  const expected = ["dist/**/*.test.js", "scripts/*.test.mjs"];
  for (let i = 0; i < 3; i++) {
    const index = record.commandCount - 3 + i;
    const step = await readJson(path.join(directory, index + ".command.json"));
    const argv = i === 2 ? [path.join(seal.candidate, "dist/smoke.js")]
      : expandCandidateTestGlobs(["--test", "--test-concurrency=1", expected[i]], seal.candidate);
    requireValue(step.status === "PASS" && step.exitCode === 0 && step.signal === null && step.cwd === seal.candidate
      && JSON.stringify(step.argv) === JSON.stringify([process.execPath, ...argv]), "incomplete full commands");
    const output = await readFile(path.join(directory, index + ".stdout.txt"));
    requireValue(sha256(output) === step.stdoutSha256, "full output drift");
    if (i < 2) {
      suites.push(tapCounts(output.toString()));
      for (const match of output.toString().matchAll(/^ok \d+ - (.*# SKIP.*)$/gm)) skips.push(match[1].trim());
    }
  }
  const tap = Object.fromEntries(Object.keys(suites[0]).map(key => [key, suites.map(row => row[key])]));
  return { status: "PASS", exitCode: 0, gitSha: sha, sealedRelease: proof, tap, skips: skips.sort() };
}

async function prepare(root, sha, signal) {
  await cleanMain(sha);
  const proofFile = path.join(root, "raw/validation/upgrade/seal-proof.json");
  const prior = await readJson(proofFile).catch(error => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  if (prior) {
    await verifySealedRelease(prior.path, prior.sha256, undefined, true);
    return prior;
  }
  requireValue(process.env.TMPDIR && await realpath(process.env.TMPDIR) === path.join(root, "tmp")
    && process.env.ILV2_EVIDENCE_ROOT === path.join(root, "raw"), "expected registered tmp and evidence directories");
  requireValue(process.env.ILV2_TOOLCHAINS && process.env.ILV2_CODESIGN_IDENTITY && process.env.ILV2_CODESIGN_KEYCHAIN,
    "missing frozen toolchains or signing identity");
  await writeFile(path.join(root, "prepare-started.json"), JSON.stringify({ sha, at: new Date() }), { flag: "wx" });
  const npm = path.resolve(path.dirname(process.execPath), "../lib/node_modules/npm/bin/npm-cli.js");
  await run(process.execPath, [npm, "ci", "--include=dev", "--no-audit", "--no-fund"], signal);
  await run(process.execPath, ["scripts/check-repo-hygiene.mjs"], signal);
  await run(process.execPath, ["node_modules/eslint/bin/eslint.js", "src"], signal);
  await run(process.execPath, ["scripts/run-isolated-validation.mjs", "--seal-release", "--name", "upgrade", "--profile", "full"], signal);
  await cleanMain(sha);
  return readJson(proofFile);
}

async function liveState(target, signal) {
  const response = await fetch(`http://127.0.0.1:${target.port}/readyz`, {
    redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(5000)])
  });
  const state = await response.json();
  const current = await realpath(path.join(target.runtime, "current"));
  requireValue(response.ok && state.state === "ready" && path.dirname(current) === path.join(target.runtime, "releases")
    && path.basename(current).startsWith(state.buildSha + "-") && Number.isInteger(state.activeRequests), "production identity or readiness mismatch");
  return { ...state, current };
}

async function install(proof, sha, target, before, signal) {
  await cleanMain(sha);
  const end = performance.now() + 120_000;
  let state = await liveState(target, signal);
  while (state.activeRequests !== 0) {
    requireValue(performance.now() < end, "production did not become idle");
    await delay(500, undefined, { signal });
    state = await liveState(target, signal);
  }
  requireValue(state.current === before.current && state.instanceId === before.instanceId, "production changed during preflight");
  // install-runtime owns signature/inventory checks, both smoke tests and rollback on switch failure.
  await run("/bin/bash", ["install-runtime.sh", "--upgrade", "--sealed-release", proof.path, proof.sha256], signal, {
    ...process.env, CODEX_JAVA_LSP_RUNTIME_DIR: target.runtime, CODEX_JAVA_LSP_LOG_DIR: target.logs,
    CODEX_JAVA_LSP_LAUNCH_AGENT_LABEL: target.label, JAVA_LSP_CACHE_BASE: target.cache, ILV2_EXPECTED_RELEASE: before.current
  });
  const after = await liveState(target, signal);
  const predecessor = path.resolve(target.runtime, await readlink(path.join(target.runtime, "state/previous-current")));
  requireValue(after.buildSha === sha.slice(0, 12) && predecessor === before.current, "check current and rollback pointers before retry");
  return after.current;
}

export async function runRelease([mode, sha, digest, ...rest], signal) {
  const root = process.env.ILV2_RUN_ROOT;
  requireValue(!process.env.JAVA_LSP_ISOLATED_VALIDATION && root && path.isAbsolute(root) && await realpath(root) === root
    && (await readFile(path.join(root, "run-root.txt"), "utf8")).trim() === root, "registered formal run required");
  requireUnprotectedRoot(root, "release");
  requireValue(["prepare", "deploy", "check"].includes(mode) && /^[0-9a-f]{40}$/.test(sha) && !rest.length
    && (mode === "prepare" ? !digest : /^[0-9a-f]{64}$/.test(digest)), "usage: prepare SHA | check SHA DIGEST | deploy SHA DIGEST");
  await verifyRuntime();
  const policy = await readJson(new URL("./ilv2-mac-release-policy.json", import.meta.url));
  const file = path.join(root, "seal-result.json");
  const exists = await lstat(file).then(stat => {
    requireValue(stat.isFile(), "invalid receipt");
    return true;
  }, error => {
    if (error.code !== "ENOENT") throw error;
    return false;
  });
  if (!exists && mode !== "prepare") throw new Error("missing full acceptance; deploy cannot prepare a release");
  const receipt = exists ? await readJson(file) : null;
  if (receipt) validateAcceptance(receipt, sha, digest ?? receipt.sealedRelease.sha256, policy);
  const proof = exists ? receipt.sealedRelease : await prepare(root, sha, signal);
  const accepted = await evidence(root, proof, sha);
  validateAcceptance(accepted, sha, digest ?? proof.sha256, policy);
  const target = formalTarget();
  const before = mode === "deploy" ? await liveState(target, signal) : undefined;
  const action = releaseAction(mode, exists, before?.buildSha, sha);
  let installed;
  if (action === "build") {
    await writeFile(file, JSON.stringify(accepted, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  } else if (action === "install") {
    installed = await install(proof, sha, target, before, signal);
  } else {
    installed = before?.current;
    await verifySealedRelease(proof.path, proof.sha256, installed, true);
  }
  console.log(JSON.stringify({ action, gitSha: sha, receipt: file, sealedRelease: proof, installed, tap: accepted.tap }));
}

if (isMain(import.meta.url)) runCli(({ signal }) => runRelease(process.argv.slice(2), signal));
