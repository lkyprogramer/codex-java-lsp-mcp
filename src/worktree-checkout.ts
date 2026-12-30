// A conservative Git checkout policy shared by the creator and the owner. All probes are read-only.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { isMissing } from "./java-index/source-capture.js";

const exec = promisify(execFile);
export async function gitRead(root: string, ...args: string[]): Promise<string> {
  const { stdout } = await exec("git", ["-C", root, ...args], {
    env: { ...process.env, GIT_NO_REPLACE_OBJECTS: "1", GIT_NO_LAZY_FETCH: "1", GIT_OPTIONAL_LOCKS: "0" },
    encoding: "buffer", timeout: 5000, maxBuffer: 16 << 20
  });
  return new TextDecoder("utf8", { fatal: true, ignoreBOM: true }).decode(stdout).replace(/\n$/, "");
}

async function requireAbsent(file: string): Promise<void> {
  try { await lstat(file); } catch (error) {
    if (isMissing(error)) return;
    throw error;
  }
  throw new Error("unsupported-checkout-policy");
}

const policies = "^(core\\.(bare|autocrlf|filemode|symlinks|hookspath|attributesfile|sparsecheckout|sparsecheckoutcone|fsmonitor|ignorestat|worktree|eol|checkstat|trustctime|splitindex)|extensions\\.|hook\\..*\\.event$|submodule\\.recurse|worktree\\.|includeif\\.|index\\.sparse)";
// Some clients supply URL-scoped HTTP and credential settings for every Git
// subprocess. Preserve them for Git and inspect only the keys, never values.
function checkoutConfigOverride(): boolean {
  const count = process.env.GIT_CONFIG_COUNT;
  if (count === undefined) return false;
  if (!/^(0|[1-9][0-9]?)$/.test(count)) return true;
  for (let index = 0; index < Number(count); index++) {
    const key = process.env[`GIT_CONFIG_KEY_${index}`] ?? "";
    if (!/^(?:credential\.https:\/\/[^\s]+\.(?:helper|useHttpPath)|http\.https:\/\/[^\s]+\.(?:proactiveAuth|followRedirects))$/i.test(key)) return true;
  }
  return false;
}

export async function checkoutPolicy(root: string, common: string): Promise<string> {
  if (checkoutConfigOverride() || Object.keys(process.env).some(name => /^GIT_(DIR|COMMON_DIR|WORK_TREE|INDEX_FILE|CONFIG$|CONFIG_PARAMETERS|OBJECT_DIRECTORY|ATTR_SOURCE|REPLACE_REF_BASE|NAMESPACE)/.test(name))) {
    throw new Error("overridden-git-context");
  }
  const [config, global, system, replacement] = await Promise.all([
    gitRead(root, "config", "-z", "--get-regexp", policies), gitRead(root, "var", "GIT_ATTR_GLOBAL"),
    gitRead(root, "var", "GIT_ATTR_SYSTEM"), gitRead(root, "for-each-ref", "--count=1", "refs/replace")
  ]);
  const settings = config.split("\0").filter(Boolean);
  const supported = /^(?:extensions\.worktreeconfig\n(?:true|false)|core\.(?:bare|ignorestat|sparsecheckout|sparsecheckoutcone|fsmonitor|splitindex)\nfalse|core\.(?:symlinks|filemode|trustctime)\ntrue|core\.autocrlf\n(?:false|input)|core\.hookspath\n\/dev\/null)$/;
  if (replacement || !settings.every(item => supported.test(item))) throw new Error("unsupported-checkout-policy");
  if (settings.includes("extensions.worktreeconfig\ntrue")) await requireAbsent(path.join(common, "config.worktree"));
  await Promise.all([global, system, path.join(common, "info/attributes"), path.join(common, "info/sparse-checkout"),
    ...settings.includes("core.hookspath\n/dev/null") ? [] : ["post-checkout", "reference-transaction", "post-index-change"]
      .map(name => path.join(common, "hooks", name))].filter(Boolean).map(requireAbsent));
  return createHash("sha256").update(JSON.stringify([common, settings, global, system])).digest("hex");
}

export type TrackedFile = { name: string; mode: number; oid: string };
export function trackedFiles(list: string): TrackedFile[] {
  const files = list.split("\0");
  if (files.pop() !== "" || !files.length || files.length > 100_000) throw new Error("unsupported-tree-size");
  return files.map(row => {
    const match = /^(100644|100755|120000) blob ([0-9a-f]{40})\t([^\x00-\x1f\\]+)$/u.exec(row);
    if (!match || Buffer.byteLength(match[3]) >= 4095 || match[3].split("/").some(part =>
      !part || /^(?:\.|\.\.|\.git|\.gitattributes|\.gitmodules)$/i.test(part))) throw new Error("unsupported-tree-entry");
    return { name: match[3], mode: parseInt(match[1], 8), oid: match[2] };
  });
}
