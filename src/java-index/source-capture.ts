import { createHash } from "node:crypto";
import path from "node:path";
import { open, realpath } from "node:fs/promises";
import { lstatSync, readFileSync, realpathSync, type BigIntStats } from "node:fs";
import type { FileStat } from "./index-types.js";
export type SourceCapture = { readonly repoRoot: string; readonly inputPath: string; readonly bytes: Buffer; readonly contentHash: string; readonly observed?: FileStat };
export async function sourcePathWithinRoot(repoRoot: string, absolutePath: string): Promise<string> {
 return resolvedWithin(await realpath(repoRoot), absolutePath);
}
async function resolvedWithin(root: string, absolutePath: string): Promise<string> {
 return checkedPath(root, absolutePath, await realpath(absolutePath));
}
function checkedPath(root: string, absolutePath: string, resolved: string): string {
 const relative = path.relative(root, resolved);
 if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new Error(`Source resolves outside repo root: ${absolutePath}`);
 return resolved;
}
/** A bounded attempt, never retries until a workspace becomes quiet. */
export async function captureSource(repoRoot: string, absolutePath: string): Promise<SourceCapture> {
 return captureSourceWithin(await realpath(repoRoot), absolutePath);
}

/** The caller already holds the root's canonical path. Each candidate still has to resolve within it. */
export async function captureSourceWithin(canonicalRoot: string, absolutePath: string): Promise<SourceCapture> {
 const readable = await resolvedWithin(canonicalRoot, absolutePath);
 const fd = await open(readable, "r");
 try {
  const before = await fd.stat({ bigint: true }); const bytes = await fd.readFile(); const after = await fd.stat({ bigint: true });
  const observed = fileStatOf(before);
  const stable = Number(before.size) === bytes.length && JSON.stringify(observed) === JSON.stringify(fileStatOf(after));
  return {repoRoot: canonicalRoot,inputPath:path.resolve(absolutePath),bytes,contentHash:createHash("sha256").update(bytes).digest("hex"),...(stable ? {observed} : {})};
 } finally {await fd.close();}
}

/**
 * The content hash a tracker's verify needs, for a root it already holds canonical (rootIdentityOf).
 * Unlike captureSource it keeps no bytes and takes no fd stat pair: the caller lstats the path around
 * the read and caches the hash only when that stat key did not move.
 */
export async function hashSourceWithin(canonicalRoot: string, absolutePath: string): Promise<{ hash: string; bytes: number }> {
 const fd = await open(await resolvedWithin(canonicalRoot, absolutePath), "r");
 try {
  const bytes = await fd.readFile();
  return { hash: createHash("sha256").update(bytes).digest("hex"), bytes: bytes.length };
 } finally {await fd.close();}
}

export function fileStatOf(info: BigIntStats): FileStat {
 return { size: Number(info.size), mtimeNs: String(info.mtimeNs), ctimeNs: String(info.ctimeNs), ino: String(info.ino), dev: String(info.dev) };
}

export function statKey(info: { size: bigint; mtimeNs: bigint; ctimeNs: bigint; ino: bigint; dev: bigint }): string {
  return `${info.size}:${info.mtimeNs}:${info.ctimeNs}:${info.ino}:${info.dev}`;
}

export function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ENOTDIR";
}

export type SourceHash = { index: number; hash: string; bytes: number; key?: string };

/** Worker only. Like hashSourceWithin, verify the path under the canonical root before reading it.
 * A change during capture still contributes its bytes but never populates the stat cache. */
export function hashSourcesSync(root: string, paths: readonly string[]): SourceHash[] {
  const result: SourceHash[] = [];
  for (const [index, relative] of paths.entries()) {
    const absolute = path.join(root, relative);
    try {
      const before = lstatSync(absolute, { bigint: true });
      if (!before.isFile()) continue;
      const file = checkedPath(root, absolute, realpathSync.native(absolute));
      const bytes = readFileSync(file);
      const hash = createHash("sha256").update(bytes).digest("hex");
      const key = statKey(before);
      const after = lstatSync(absolute, { bigint: true, throwIfNoEntry: false });
      result.push({ index, hash, bytes: bytes.length, ...(after && statKey(after) === key ? { key } : {}) });
    } catch (error) {
      if (!isMissing(error)) throw error;
      // A deleted member is absent from this census. Its wake-up also survives the round cut.
    }
  }
  return result;
}
