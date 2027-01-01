// Prepare one signed full candidate per registered run. Deployment never invokes the build path.
import { spawn } from "node:child_process";
import { link, lstat, mkdir, readFile, readlink, realpath, unlink, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { MAC_WORK_ROOT, execute, isMain, managedPath, readJson, requireUnprotectedRoot, requireValue, runCli, sha256, verifyRuntime } from "./ilv2-mac-contracts.mjs";
import { formalTarget } from "./ilv2-mac-formal-target.mjs";
import { verifySealedRelease, writeReleaseSeal } from "./ilv2-mac-sealed-release.mjs";
import { recordValidationCommand, tapCounts } from "./run-isolated-validation.mjs";
import { verifyReleaseJdk } from "./ilv2-mac-release-jdk.mjs";
import { verifyOwnedExit } from "./ilv2-mac-closeout.mjs";
import { collectOwnedResources } from "./ilv2-mac-task-result.mjs";
import { formalTestArgs, verifyTestEvents } from "./ilv2-mac-test-events.mjs";
import { prepareRoles, releaseTimeline, serialRoles, verifyStageOrder } from "./ilv2-mac-release-timeline.mjs";

const source = path.resolve(import.meta.dirname, "..");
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
  validateTestPolicy(receipt, policy);
}

function validateTestPolicy(receipt, policy) {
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

export function fullTap(text, files = []) {
  const plan = [...text.matchAll(/^1\.\.(\d+)$/gm)];
  const rows = [...text.matchAll(/^(?:not )?ok (\d+) - (.*)$/gm)];
  const metrics = [...text.matchAll(/^# (tests|pass|fail|cancelled|skipped|todo) \d+$/gm)];
  requireValue(plan.length === 1 && Number(plan[0][1]) === rows.length && rows.length > 0
    // Empty files are reported by Node 22 with the file ordinal instead of the case ordinal.
    && rows.every((row, i) => Number(row[1]) === i + 1 || files[Number(row[1]) - 1] === row[2])
    && metrics.length === 6 && new Set(metrics.map(row => row[1])).size === 6
    && metrics[0].index > plan[0].index && plan[0].index > rows.at(-1).index
    && /^# duration_ms [\d.]+\n?$/.test(text.slice(text.lastIndexOf("# duration_ms "))), "incomplete or duplicate full TAP");
  return tapCounts(text);
}

export async function verifyBrokerExit(runRoot, signal) {
  signal.throwIfAborted();
  const resources = await collectOwnedResources(runRoot);
  const result = await verifyOwnedExit({ ...resources, runRoot, workRoot: MAC_WORK_ROOT });
  signal.throwIfAborted();
  return result;
}

function expectedCommands(candidate, directory) {
  const entry = relative => path.join(candidate, relative);
  return [
    [entry("scripts/ilv2-mac-dependencies.mjs"), "check", "--repo-root", candidate],
    [entry("node_modules/.bin/tsc"), "-p", entry("tsconfig.json")],
    [entry("scripts/build-macos-native.mjs")],
    [entry("scripts/write-build-stamp.mjs")],
    formalTestArgs(candidate, "dist/**/*.test.js", path.join(directory, "4.tests.jsonl")),
    formalTestArgs(candidate, "scripts/*.test.mjs", path.join(directory, "5.tests.jsonl")),
    [entry("dist/smoke.js")]
  ];
}

async function readAcceptance(root, sha, record) {
  const directory = path.join(root, "raw/validation/upgrade");
  const { candidateRoot: candidate, serialRelease } = record;
  requireValue(record.status === "SELECTED_COMMANDS_PASSED" && !record.mainError && !record.cleanupError
    && record.identity.source === record.identity.candidateSource && record.commandCount === serialRoles.length
    && serialRelease?.commands?.length === record.commandCount && serialRelease.events?.length === 2
    && path.join(record.validationRoot, "candidate") === candidate && record.identity.build.gitSha === sha.slice(0, 12)
    && record.identity.native.signing.mode === "identity" && await managedPath(root, candidate) === candidate
    && await git(candidate, "rev-parse", "HEAD") === sha && (await lstat(path.join(record.validationRoot, "candidate.patch"))).size === 0,
  "release must be a signed full run of the exact unpatched commit");
  const suites = [], skips = [];
  const expected = expectedCommands(candidate, directory);
  for (const [index, argv] of expected.entries()) {
    const step = await readJson(path.join(directory, index + ".command.json"));
    requireValue(sha256(JSON.stringify(step)) === serialRelease.commands[index]
      && step.status === "PASS" && step.exitCode === 0 && step.signal === null && step.cwd === candidate
      && Number.isFinite(step.closeMs) && step.closeMs >= 0 && step.elapsedMs >= step.closeMs && step.startedAt && step.endedAt
      && JSON.stringify(step.argv) === JSON.stringify([process.execPath, ...argv]), "incomplete full commands");
    const output = await readFile(path.join(directory, index + ".stdout.txt"));
    requireValue(sha256(output) === step.stdoutSha256
      && sha256(await readFile(path.join(directory, index + ".stderr.txt"))) === step.stderrSha256, "full output drift");
    if (index === 4 || index === 5) {
      const files = argv.filter(value => !value.startsWith("-"));
      const counts = fullTap(output.toString(), files);
      const events = await readFile(path.join(directory, index + ".tests.jsonl"));
      requireValue(sha256(events) === serialRelease.events[index - 4], "test event drift");
      verifyTestEvents(events.toString(), files, counts, { pid: step.pid, planId: path.basename(root),
        parentId: "prepare/broker/" + serialRoles[index], role: serialRoles[index] });
      suites.push(counts);
      for (const match of output.toString().matchAll(/^ok \d+ - (.*# SKIP.*)$/gm)) skips.push(match[1].trim());
    }
  }
  const tap = Object.fromEntries(Object.keys(suites[0]).map(key => [key, suites.map(row => row[key])]));
  return { status: "PASS", exitCode: 0, gitSha: sha, tap, skips: skips.sort() };
}

async function preparationEvidence(root, sha, bytes) {
  const logs = path.join(root, "prepare-commands");
  const commands = [];
  for (const name of prepareRoles) {
    const blob = await readFile(path.join(logs, name + ".command.json"));
    const record = JSON.parse(blob);
    requireValue(record.status === "PASS" && record.exitCode === 0 && record.signal === null
      && Number.isFinite(record.closeMs) && record.elapsedMs >= record.closeMs
      && sha256(await readFile(path.join(logs, name + ".stdout.txt"))) === record.stdoutSha256
      && sha256(await readFile(path.join(logs, name + ".stderr.txt"))) === record.stderrSha256,
    "incomplete preparation command: " + name);
    commands.push(sha256(blob));
  }
  const timeline = (await readFile(path.join(root, "release-events.jsonl"))).subarray(0, bytes);
  const marker = await readJson(path.join(root, "prepare-started.json"));
  requireValue(marker.sha === sha && Number.isInteger(marker.controller), "missing prepare controller");
  verifyStageOrder(timeline.toString().trim().split("\n").map(line => JSON.parse(line)), marker.controller);
  return { gitSha: sha, marker: sha256(JSON.stringify(marker)), commands, bytes: timeline.length, timelineSha256: sha256(timeline) };
}

export async function verifyFormalReceipt(root, proof, sha) {
  const policy = await readJson(new URL("./ilv2-mac-release-policy.json", import.meta.url));
  const receipt = await readJson(path.join(root, "seal-result.json"));
  validateAcceptance(receipt, sha, proof.sha256, policy);
  const actual = await evidence(root, proof, sha);
  validateAcceptance(actual, sha, proof.sha256, policy);
  requireValue(receipt.sealedRelease.path === proof.path && JSON.stringify(receipt.tap) === JSON.stringify(actual.tap),
    "release receipt does not match original TAP");
}

async function evidence(root, proof, sha) {
  const directory = path.join(root, "raw/validation/upgrade");
  const file = path.join(directory, "sealed-release.json");
  requireValue(proof.path === file && await managedPath(root, file) === file, "unexpected seal location");
  const bytes = await readFile(file);
  requireValue(sha256(bytes) === proof.sha256, "sealed release acceptance digest mismatch");
  const seal = JSON.parse(bytes);
  const bound = seal.preparation;
  requireValue(bound?.gitSha === sha && Number.isSafeInteger(bound.bytes) && bound.bytes > 0
    && JSON.stringify(await preparationEvidence(root, sha, bound.bytes)) === JSON.stringify(bound), "preparation evidence drift");
  const resultBytes = await readFile(path.join(directory, "result.json"));
  const record = JSON.parse(resultBytes);
  requireValue(seal.profile === "full" && seal.gitSha === sha.slice(0, 12) && seal.validationSha256 === sha256(resultBytes)
    && seal.candidate === record.candidateRoot, "signed candidate identity mismatch");
  return { ...await readAcceptance(root, sha, record), sealedRelease: proof };
}

async function prepare(root, sha, signal, policy, step) {
  await step("clean-main", () => cleanMain(sha));
  const directory = path.join(root, "raw/validation/upgrade");
  const proofFile = path.join(directory, "seal-proof.json");
  const prior = await readJson(proofFile).catch(error => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  if (prior) {
    await step("recover", () => verifySealedRelease(prior.path, prior.sha256, undefined, true, { recoverReceipt: true }));
    return prior;
  }
  requireValue(process.env.TMPDIR && await realpath(process.env.TMPDIR) === path.join(root, "tmp")
    && process.env.ILV2_EVIDENCE_ROOT === path.join(root, "raw"), "expected registered tmp and evidence directories");
  requireValue(process.env.ILV2_CODESIGN_IDENTITY && process.env.ILV2_CODESIGN_KEYCHAIN,
    "missing signing identity or keychain");
  const jdk = await step("jdk", () => verifyReleaseJdk());
  await writeFile(path.join(root, "prepare-started.json"), JSON.stringify({ sha, controller: process.pid, at: new Date(), toolchainsSha256: jdk.toolchainsSha256 }), { flag: "wx" });
  const npm = path.resolve(path.dirname(process.execPath), "../lib/node_modules/npm/bin/npm-cli.js");
  const logs = path.join(root, "prepare-commands");
  await mkdir(logs, { mode: 0o700 });
  const invoke = (role, args) => step(role, () => recordValidationCommand(logs, process.execPath, args,
    { cwd: source, env: process.env, signal, preparation: true }, role));
  let record;
  try {
    await invoke("npm-ci", [npm, "ci", "--include=dev", "--no-audit", "--no-fund"]);
    await invoke("hygiene", ["scripts/check-repo-hygiene.mjs"]);
    await invoke("lint", ["node_modules/eslint/bin/eslint.js", "src"]);
    await invoke("broker", ["scripts/run-isolated-validation.mjs", "--seal-release", "--name", "upgrade", "--profile", "full"]);
    await step("final-main", () => cleanMain(sha));
    record = await step("test-evidence", async () => {
      const result = await readJson(path.join(directory, "result.json"));
      validateTestPolicy(await readAcceptance(root, sha, result), policy);
      return result;
    });
  } catch (failure) {
    // Cancellation stops dispatch. Still inspect residuals without masking the original failure.
    const inspect = releaseTimeline(root, "prepare");
    try { await inspect("failure-cleanup", () => verifyBrokerExit(root, new AbortController().signal)); }
    catch (cleanup) { console.error(JSON.stringify({ cleanupError: cleanup.message })); }
    throw failure;
  }
  await step("resources-released", () => verifyBrokerExit(root, signal));
  const preparation = await preparationEvidence(root, sha);
  return step("seal", async () => {
    const proof = await writeReleaseSeal(directory, { candidate: record.candidateRoot, inventory: record.serialRelease.inventory,
      profile: "full", identity: record.identity, preparation });
    signal.throwIfAborted();
    await publishReceipt(proofFile, JSON.stringify(proof) + "\n", signal);
    return proof;
  });
}

// An interrupted writer must leave the receipt absent or complete. Link publishes
// exclusively, so a concurrent recovery can never replace the original receipt.
export async function publishReceipt(file, bytes, signal) {
  const staged = file + "." + randomUUID();
  try {
    await writeFile(staged, bytes, { flag: "wx", mode: 0o600 });
    signal.throwIfAborted();
    await link(staged, file);
  } finally {
    await unlink(staged).catch(error => { if (error.code !== "ENOENT") throw error; });
  }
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
  const step = releaseTimeline(!exists && root, "prepare", signal);
  const proof = exists ? receipt.sealedRelease : await prepare(root, sha, signal, policy, step);
  const accepted = await step("verify-seal", () => evidence(root, proof, sha));
  validateAcceptance(accepted, sha, digest ?? proof.sha256, policy);
  const target = formalTarget();
  const before = mode === "deploy" ? await liveState(target, signal) : undefined;
  const action = releaseAction(mode, exists, before?.buildSha, sha);
  let installed;
  if (action === "build") {
    await step("receipt", () => publishReceipt(file, JSON.stringify(accepted, null, 2) + "\n", signal));
  } else if (action === "install") {
    installed = await install(proof, sha, target, before, signal);
  } else {
    installed = before?.current;
    await verifySealedRelease(proof.path, proof.sha256, installed, true);
  }
  console.log(JSON.stringify({ action, gitSha: sha, receipt: file, sealedRelease: proof, installed, tap: accepted.tap }));
}

if (isMain(import.meta.url)) runCli(({ signal }) => runRelease(process.argv.slice(2), signal));
