#!/usr/bin/env node
// Bind installation to the exact tree accepted by the validation broker.
import { lstat, mkdir, readFile, readdir, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import { execute, isMain, managedPath, readJson, requireUnprotectedRoot, requireValue, runCli, sha256, verifyRuntime } from "./ilv2-mac-contracts.mjs";
import { dependencyTreeInventory, sameDependencyInventory } from "./isolation-utils.mjs";
import { NATIVE_PROTOCOL, SIGNING_IDENTIFIER } from "./build-macos-native.mjs";
import { verifySignature } from "./managed-owner-launcher.mjs";
import { ISOLATED_LAUNCHD_LABEL } from "./ilv2-mac-fixture-quota.mjs";
import { formalTarget, requireFormalPath } from "./ilv2-mac-formal-target.mjs";

export async function releaseInventory(candidate) {
  return {
    files: await dependencyTreeInventory(candidate, { includeMode: true, excludeRoot: [".git", "node_modules"] }),
    dependencies: await dependencyTreeInventory(path.join(candidate, "node_modules"), { includeMode: true })
  };
}

export function assertReleaseInventory(expected, actual) {
  requireValue(sameDependencyInventory(expected.files, actual.files), "sealed release file tree mismatch");
  requireValue(sameDependencyInventory(expected.dependencies, actual.dependencies), "sealed release dependency tree mismatch");
}

export async function writeReleaseSeal(directory, { candidate, inventory, profile, identity, preparation }) {
  const seal = {
    schema: "ilv2-mac-sealed-release/v1", profile, candidate, inventory, preparation,
    gitSha: identity.build.gitSha,
    nativeSha256: identity.native.binarySha256,
    runtimeManifestSha256: identity.runtime.runtimeManifestSha256,
    validationSha256: sha256(await readFile(path.join(directory, "result.json")))
  };
  const file = path.join(directory, "sealed-release.json");
  const bytes = JSON.stringify(seal, null, 2) + "\n";
  await writeFile(file, bytes, { flag: "wx", mode: 0o600 });
  return { path: file, sha256: sha256(bytes) };
}

async function loadAcceptedRelease(file, digest, formal, { recoverReceipt = false } = {}) {
  const root = process.env.ILV2_RUN_ROOT;
  requireValue((formal ? !process.env.JAVA_LSP_ISOLATED_VALIDATION : process.env.JAVA_LSP_ISOLATED_VALIDATION === "1")
    && root && path.isAbsolute(root)
    && (await readFile(path.join(root, "run-root.txt"), "utf8")).trim() === root, "registered release acceptance required");
  requireUnprotectedRoot(root, "sealed release");
  requireValue(await managedPath(root, file) === file, "seal must be a canonical file under the run root");
  const bytes = await readFile(file);
  requireValue(/^[0-9a-f]{64}$/.test(digest) && sha256(bytes) === digest, "sealed release acceptance digest mismatch");
  const seal = JSON.parse(bytes);
  requireValue(seal.schema === "ilv2-mac-sealed-release/v1" && (formal ? seal.profile === "full" : ["targeted", "full"].includes(seal.profile))
    && /^[a-f0-9]{12}$/.test(seal.gitSha), "invalid sealed release acceptance");
  requireValue(await managedPath(root, seal.candidate) === seal.candidate, "candidate must belong to the registered run");
  await managedPath(root, path.join(seal.candidate, "node_modules"));
  const validation = await readFile(path.join(path.dirname(file), "result.json"));
  requireValue(sha256(validation) === seal.validationSha256, "sealed release validation record mismatch");
  const record = JSON.parse(validation);
  if (formal) {
    // The full controller commits the proof only after broker exit, TAP and resource checks.
    // A controller killed between writing the seal and the proof cannot authorize installation.
    const proof = await readJson(path.join(path.dirname(file), "seal-proof.json"));
    requireValue(proof.path === file && proof.sha256 === digest && seal.profile === "full"
      && record.serialRelease && seal.preparation?.gitSha?.slice(0, 12) === seal.gitSha, "release controller proof mismatch");
    if (!recoverReceipt) {
      const { verifyFormalReceipt } = await import("./ilv2-mac-release.mjs");
      await verifyFormalReceipt(root, proof, seal.preparation.gitSha);
    }
  }
  requireValue(record.schema === "ilv2-validation-result/v1" && record.status === "SELECTED_COMMANDS_PASSED"
    && record.candidateRoot === seal.candidate && record.identity.build.gitSha === seal.gitSha
    && record.identity.native.binarySha256 === seal.nativeSha256
    && record.identity.runtime.runtimeManifestSha256 === seal.runtimeManifestSha256, "validation and sealed release identity differ");
  return { root, seal, native: record.identity.native };
}

async function requireInstalledPath(root, candidate, seal, formal) {
  if (formal) {
    const name = path.basename(candidate);
    requireValue(new RegExp(`^${seal.gitSha}-\\d{8}T\\d{6}Z$`).test(name), "formal release name must identify the sealed build");
    await requireFormalPath(path.join(formalTarget().runtime, "releases", name), candidate);
  } else {
    requireValue(await managedPath(root, candidate) === candidate, "installed release must belong to the registered run");
  }
}

export async function verifySealedRelease(file, digest, installed, formal = false, options) {
  const { root, seal, native } = await loadAcceptedRelease(file, digest, formal, options);
  const candidate = installed ?? seal.candidate;
  if (installed) {
    await requireInstalledPath(root, candidate, seal, formal);
    requireValue((await lstat(path.join(candidate, "node_modules"))).isDirectory(), "installed release dependencies must be local to the release");
  }
  const runtime = await verifyRuntime();
  requireValue(runtime.runtimeManifestSha256 === seal.runtimeManifestSha256
    && native.runtime?.runtimeManifestSha256 === seal.runtimeManifestSha256
    && native.arch === runtime.arch && native.protocol === NATIVE_PROTOCOL, "sealed release runtime mismatch");
  assertReleaseInventory(seal.inventory, await releaseInventory(candidate));
  const binary = path.join(candidate, "dist/native/ilv2-mac");
  const stamp = await readJson(path.join(candidate, "dist/build-stamp.json"));
  requireValue((await lstat(binary)).isFile() && sha256(await readFile(binary)) === seal.nativeSha256
    && stamp.gitSha === seal.gitSha && stamp.native?.binarySha256 === seal.nativeSha256, "sealed release build stamp or binary mismatch");
  const signing = native.signing;
  requireValue(signing?.mode === "identity" && signing.identifier === SIGNING_IDENTIFIER
    && signing.teamIdentifier && signing.teamIdentifier !== "not set"
    && signing.designatedRequirement && !/\bcdhash\b/.test(signing.designatedRequirement), "sealed release requires a stable signature");
  await verifySignature(binary, signing);
  return seal;
}

async function materialize(file, digest, destination, formal) {
  const { root, seal } = await loadAcceptedRelease(file, digest, formal);
  await requireInstalledPath(root, destination, seal, formal);
  await mkdir(destination);
  await execute("/usr/bin/rsync", ["-a", "--exclude=/.git", "--exclude=/node_modules", seal.candidate + "/", destination + "/"]);
  await mkdir(path.join(destination, "node_modules"));
  await execute("/usr/bin/rsync", ["-a", path.join(seal.candidate, "node_modules") + "/", path.join(destination, "node_modules") + "/"]);
  return verifySealedRelease(file, digest, destination, formal);
}

async function validateTarget([runtime, plist, logs, cache, ownership, label, port, candidatePort], operation) {
  const root = process.env.ILV2_RUN_ROOT;
  requireValue(root && await realpath(root) === root
    && (await readFile(path.join(root, "run-root.txt"), "utf8")).trim() === root, `registered ${operation} run required`);
  requireUnprotectedRoot(root, `sealed ${operation}`);
  requireValue([port, candidatePort].every(value => /^[1-9]\d{0,4}$/.test(value) && Number(value) <= 65535)
    && port !== candidatePort, `sealed ${operation} requires distinct HTTP ports`);
  const paths = { runtime, plist, logs, cache, ownership };
  const isolated = process.env.JAVA_LSP_ISOLATED_VALIDATION === "1";
  if (isolated) {
    requireValue(ISOLATED_LAUNCHD_LABEL.test(label) && ![port, candidatePort].some(value => [38456,38457].includes(Number(value))),
      `isolated ${operation} label and ports required`);
    for (const target of Object.values(paths)) requireValue(target !== root && await managedPath(root, target) === target, `isolated ${operation} path escapes run`);
  } else {
    const target = formalTarget();
    requireValue(!process.env.JAVA_LSP_ISOLATED_VALIDATION && label === target.label && port === target.port,
      `formal ${operation} label or port mismatch`);
    for (const [key, value] of Object.entries(paths)) await requireFormalPath(target[key], value);
  }
  return { root, isolated };
}

export async function validateInstallTarget(args) {
  const { root, isolated } = await validateTarget(args, "install");
  const [runtime, plist, , , , , , candidatePort] = args;
  const environmentPaths = [process.env.TMPDIR];
  const projects = process.env.JAVA_LSP_PROJECTS_JSON;
  if (isolated) {
    environmentPaths.push(process.env.HOME);
    if (projects) environmentPaths.push(projects);
  } else {
    requireValue(candidatePort !== "38457", "formal first installation requires a non-reserved candidate port");
    if (projects) await requireFormalPath(formalTarget().projects, projects);
  }
  for (const key of ["CODEX_HOME", "XDG_CACHE_HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME"]) {
    if (process.env[key]) environmentPaths.push(process.env[key]);
  }
  for (const target of environmentPaths) {
    requireValue(target && await managedPath(root, target) === target, "installer environment paths must belong to this run");
  }
  for (const target of [runtime, plist]) {
    const exists = await lstat(target).then(() => true, error => {
      if (error.code !== "ENOENT") throw error;
      return false;
    });
    requireValue(!exists, "sealed first installation requires a new runtime and plist; use --upgrade for an existing runtime");
  }
}

export async function validateUpgradeTarget(args) {
  await validateTarget(args, "upgrade");
  const [runtime, plist] = args;
  const current = path.join(runtime, "current");
  requireValue((await lstat(current)).isSymbolicLink(), "installed current release link required");
  const release = await realpath(current);
  requireValue(path.dirname(release) === path.join(runtime, "releases")
    && /^[0-9a-f]{12}-\d{8}T\d{6}Z$/.test(path.basename(release)), "installed current release is outside the immutable releases");
  for (const file of [plist, path.join(runtime,"state/daemon.env"), path.join(runtime,"daemonctl.sh")]) {
    const stat = await lstat(file);
    requireValue(stat.isFile() && stat.uid === process.getuid() && !(stat.mode & 0o022)
      && await realpath(file) === file, "invalid installed upgrade state");
  }
  return release;
}

function processExists(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { if (error.code === "ESRCH") return false; throw error; }
}

async function readLegacyProcess(pid) {
  if (!processExists(pid)) return;
  let output;
  try {
    ({ stdout: output } = await execute("/bin/ps", ["-ww", "-p", String(pid), "-o", "uid=,lstart=,command="],
      { timeout: 2000, maxBuffer: 256 * 1024, env: { ...process.env, LC_ALL: "C" } }));
  } catch (error) {
    if (!processExists(pid)) return;
    throw new Error(`Could not verify exit of legacy private daemon PID ${pid}`, { cause: error });
  }
  const row = /^\s*(\d+)\s+([A-Za-z]{3}\s+[A-Za-z]{3}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.+)$/s.exec(output.trim());
  requireValue(row && Number.isFinite(Date.parse(row[2])), `Could not verify process identity for legacy private daemon PID ${pid}`);
  return { uid: Number(row[1]), startedMs: Date.parse(row[2]), command: row[3] };
}

export async function assertLegacyDaemonsExited(home, lookup = readLegacyProcess) {
  requireValue(path.isAbsolute(home) && path.resolve(home) === home, "invalid legacy private daemon home");
  const daemonHome = path.join(home, "daemon");
  const real = await realpath(daemonHome).catch(error => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
  if (!real) return;
  requireValue(real === daemonHome, "legacy private daemon home must be canonical");
  for (const version of await readdir(daemonHome, { withFileTypes: true })) {
    if (!version.isDirectory() || !/^\d[\w.-]*$/.test(version.name)) continue;
    const versionDir = path.join(daemonHome, version.name);
    for (const file of await readdir(versionDir, { withFileTypes: true })) {
      const pid = Number(/^daemon-([1-9]\d{0,8})\.out\.log$/.exec(file.name)?.[1]);
      if (!file.isFile() || !(pid > 1)) continue;
      const log = await lstat(path.join(versionDir, file.name));
      const owner = await lookup(pid);
      // A stale log may name a reused PID. The original JVM started before creating it.
      if (!owner || owner.uid !== process.getuid() || owner.startedMs > log.birthtimeMs) continue;
      const args = owner.command.split(/\s+/);
      const main = args.indexOf("org.gradle.launcher.daemon.bootstrap.GradleDaemon");
      requireValue(main < 0 || args[main + 1] !== version.name,
        `Legacy private Gradle daemon PID ${pid} (version ${version.name}) is still running. Confirm its exit before retrying the upgrade.`);
    }
  }
}

if (isMain(import.meta.url)) runCli(async () => {
  if (process.argv[2] === "--assert-legacy-daemons-exited") {
    requireValue(process.argv.length === 4, "invalid legacy daemon exit check arguments");
    await assertLegacyDaemonsExited(process.argv[3]);
    return;
  }
  if (process.argv[2] === "--validate-install-target") {
    requireValue(process.argv.length === 11, "invalid install target arguments");
    await validateInstallTarget(process.argv.slice(3));
    return;
  }
  if (process.argv[2] === "--validate-upgrade-target") {
    requireValue(process.argv.length === 11, "invalid upgrade target arguments");
    console.log(await validateUpgradeTarget(process.argv.slice(3)));
    return;
  }
  const [option, file, digest, destination, ...rest] = process.argv.slice(2);
  const formal = ["--verify-formal", "--materialize-formal"].includes(option);
  const command = formal ? option.slice(0, -"-formal".length) : option;
  requireValue(file && digest && !rest.length && (command === "--verify" && !destination
    || (command === "--materialize" || command === "--verify-installed") && destination), "invalid sealed release command");
  const seal = command === "--materialize" ? await materialize(file, digest, destination, formal)
    : await verifySealedRelease(file, digest, destination, formal);
  console.log(seal.gitSha);
});
