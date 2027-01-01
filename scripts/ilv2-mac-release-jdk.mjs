import { constants } from "node:fs";
import { access, readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { requireValue, sha256 } from "./ilv2-mac-contracts.mjs";

const JDK_BINARIES = ["bin/java", "bin/javac"];

function jdkRegistration(manifest) {
  const javaHome = manifest?.javaHome;
  requireValue(typeof javaHome === "string" && path.isAbsolute(javaHome) && Array.isArray(manifest.files), "toolchains manifest has no javaHome or files");
  const prefix = javaHome.endsWith(path.sep) ? javaHome : `${javaHome}${path.sep}`;
  const files = manifest.files.filter(entry => typeof entry?.path === "string" && entry.path.startsWith(prefix));
  for (const binary of JDK_BINARIES) {
    requireValue(files.some(entry => entry.path === path.join(javaHome, binary)), `toolchains manifest does not freeze ${binary}`);
  }
  return { javaHome, files };
}

async function readRegularFile(file, message) {
  try {
    requireValue((await stat(file)).isFile(), message);
    return await readFile(file);
  } catch {
    // Avoid reporting filesystem paths and other details from a failed system call.
    throw new Error(message);
  }
}

async function verifyJdkFiles({ javaHome, files }, manifestBytes, release) {
  for (const entry of files) {
    const bytes = release ? await readRegularFile(entry.path, "registered JDK file is unreadable") : await readFile(entry.path);
    const drift = release ? "registered JDK file hash does not match the toolchains manifest" : `frozen JDK drift: ${entry.path}`;
    requireValue(sha256(bytes) === entry.sha256, drift);
  }
  return { javaHome, toolchainsSha256: sha256(manifestBytes), frozenFiles: files.length };
}

/** MAC-10 repair oracle identity, preserving the original hash-only JDK check. */
export async function frozenJdk(toolchainsFile) {
  requireValue(typeof toolchainsFile === "string" && toolchainsFile.length > 0, "repair tasks need the frozen JDK: set ILV2_TOOLCHAINS");
  const bytes = await readFile(toolchainsFile);
  return verifyJdkFiles(jdkRegistration(JSON.parse(bytes.toString("utf8"))), bytes, false);
}

async function realDirectory(dir, message) {
  try {
    const resolved = await realpath(dir);
    requireValue((await stat(resolved)).isDirectory(), message);
    return resolved;
  } catch {
    // Report only the affected setting, without either path.
    throw new Error(message);
  }
}

/** Verify the frozen JDK required to compile samples during fresh release acceptance. */
export async function verifyReleaseJdk(env = process.env) {
  const { ILV2_TOOLCHAINS: toolchainsFile, JAVA_HOME: javaHome } = env;
  requireValue(typeof toolchainsFile === "string" && path.isAbsolute(toolchainsFile), "ILV2_TOOLCHAINS must point to an absolute toolchains manifest");
  const bytes = await readRegularFile(toolchainsFile, "ILV2_TOOLCHAINS manifest is unreadable");
  let manifest;
  try {
    manifest = JSON.parse(bytes.toString("utf8"));
  } catch {
    // JSON parser errors can include the input itself.
    throw new Error("ILV2_TOOLCHAINS manifest is invalid JSON");
  }
  requireValue(typeof javaHome === "string" && path.isAbsolute(javaHome), "JAVA_HOME must point to an absolute JDK directory");
  const registered = jdkRegistration(manifest);
  const frozenHome = await realDirectory(registered.javaHome, "registered javaHome is not a valid JDK directory");
  const configuredHome = await realDirectory(javaHome, "JAVA_HOME is not a valid JDK directory");
  requireValue(configuredHome === frozenHome, "JAVA_HOME does not match the registered javaHome directory");
  for (const binary of JDK_BINARIES) {
    const file = path.join(frozenHome, binary);
    const message = `registered ${binary} is missing or not executable`;
    try {
      requireValue((await stat(file)).isFile(), message);
      await access(file, constants.X_OK);
    } catch {
      // Keep the fixed JDK-relative binary label in the failure.
      throw new Error(message);
    }
  }
  return verifyJdkFiles(registered, bytes, true);
}
