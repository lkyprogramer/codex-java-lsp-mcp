import { sourcePathWithinRoot } from "./source-capture.js";
import { opendir, realpath } from "node:fs/promises";
import path from "node:path";
import type { LayoutContext } from "../layout-probe.js";

/** Build and metadata directories excluded outside Java source packages. */
export const IGNORED_DIRECTORY_NAMES: ReadonlySet<string> = new Set([
  ".git", ".gradle", "build", "target", "out", "bin", "node_modules", "dist"
]);

/** A Java package named out is source once the layout has selected its Java root. */
export function ignoredJavaDirectory(name: string): boolean {
  return name !== "out" && IGNORED_DIRECTORY_NAMES.has(name);
}

export type DiscoveredResourceFile = {
  absolutePath: string;
  relativePath: string;
  sourceRoot: string;
};

export async function discoverMyBatisResourceFiles(repoRoot: string, layout: LayoutContext): Promise<DiscoveredResourceFile[]> {
  await realpath(repoRoot);
  const files: DiscoveredResourceFile[] = [];
  for (const resourceRoot of layout.resourceRoots) {
    for await (const file of walkIndexDirectory(repoRoot, resourceRoot, ".xml")) files.push(file);
  }
  files.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
  return files;
}

export function resourceSourceRoot(relativePath: string, layout: LayoutContext): string | undefined {
  const normalizedPath = relativePath.replace(/\\/g, "/");
  return [...layout.resourceRoots]
    .map(root => root.replace(/\\/g, "/"))
    .sort((left, right) => right.length - left.length || left.localeCompare(right))
    .find(root => normalizedPath === root || normalizedPath.startsWith(`${root}/`));
}

/** Membership of the resource XML census (discoverMyBatisResourceFiles), also used for explicit refresh paths. */
export function resourceMemberRoot(relativePath: string, layout: LayoutContext): string | undefined {
  const normalized = relativePath.replace(/\\/g, "/");
  if (!normalized.endsWith(".xml")) return undefined;
  const root = resourceSourceRoot(normalized, layout);
  if (!root || normalized === root) return undefined;
  return normalized.slice(root.length + 1).split("/").slice(0, -1).some(part => IGNORED_DIRECTORY_NAMES.has(part)) ? undefined : root;
}

export type DiscoveredJavaFile = {
  absolutePath: string;
  relativePath: string;
  sourceRoot: string;
};

/** Membership of the full Java census, also used for explicit refresh paths. */
export function javaSourceRoot(relativePath: string, layout: Pick<LayoutContext, "sourceRoots">): string | undefined {
  const normalized = relativePath.replace(/\\/g, "/");
  if (!normalized.endsWith(".java")) return undefined;
  // One longest-prefix pass instead of normalizing and sorting every root per file.
  let root: string | undefined;
  for (const { relativePath: raw } of layout.sourceRoots) {
    if (root && raw.length <= root.length) continue;
    const candidate = raw.includes("\\") ? raw.replaceAll("\\", "/") : raw;
    if (normalized.startsWith(candidate) && normalized[candidate.length] === "/") root = candidate;
  }
  if (!root) return undefined;
  return normalized.slice(root.length + 1).split("/").slice(0, -1).some(ignoredJavaDirectory) ? undefined : root;
}

export async function discoverJavaFiles(repoRoot: string, layout: LayoutContext): Promise<DiscoveredJavaFile[]> {
  await realpath(repoRoot);
  const files: DiscoveredJavaFile[] = [];
  for (const sourceRoot of layout.sourceRoots) {
    for await (const file of walkIndexDirectory(repoRoot, sourceRoot.relativePath, ".java")) files.push(file);
  }
  files.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
  return files;
}

/** Inspect only as far as the first census member when computing root presence. */
export async function hasIndexableFiles(repoRoot: string, sourceRoot: string, extension: ".java" | ".xml"): Promise<boolean> {
  for await (const _ of walkIndexDirectory(repoRoot, sourceRoot, extension)) return true;
  return false;
}

async function* walkIndexDirectory(repoRoot: string, sourceRoot: string, extension: ".java" | ".xml",
  absoluteDir = path.join(repoRoot, sourceRoot)): AsyncGenerator<DiscoveredJavaFile> {
  let dir;
  try {
    const readable = await sourcePathWithinRoot(repoRoot, absoluteDir);
    dir = await opendir(readable);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  for await (const entry of dir) {
    const absolutePath = path.join(absoluteDir, entry.name);
    if (entry.isDirectory()) {
      if (extension === ".java" ? ignoredJavaDirectory(entry.name) : IGNORED_DIRECTORY_NAMES.has(entry.name)) continue;
      yield* walkIndexDirectory(repoRoot, sourceRoot, extension, absolutePath);
    } else if (entry.isFile() && entry.name.endsWith(extension)) {
      const relativePath = path.relative(repoRoot, absolutePath).split(path.sep).join("/");
      yield { absolutePath, relativePath, sourceRoot };
    }
  }
}

/** Runs `work` over `items` with at most `limit` in flight. After a failure no item starts; it rejects once every read in flight ended. */
export async function eachLimited<T>(items: readonly T[], limit: number, work: (item: T, index: number, workerId: number) => Promise<void>): Promise<void> {
  let next = 0, failure: { error: unknown } | undefined;
  const lane = async (_: unknown, workerId: number) => {
    while (!failure && next < items.length) {
      const index = next++;
      try { await work(items[index], index, workerId); } catch (error) { failure ??= { error }; }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane));
  if (failure) throw failure.error;
}
