// input: Local filesystem paths.
// output: Canonical path and containment helpers shared by MCP and hooks.
// pos: One path boundary implementation; do not duplicate startsWith checks.
import { createHash } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import path from "node:path";

export function canonicalPath(value: string): string {
  const resolved = path.resolve(value);
  if (!existsSync(resolved)) {
    return resolved;
  }
  return realpathSync.native(resolved);
}

export function isWithin(root: string, candidate: string): boolean {
  return isPotentiallyWithin(root, candidate);
}

/**
 * Canonicalizes a path that may not exist yet by resolving the deepest existing
 * ancestor and re-appending the missing suffix. `canonicalPath` gives up on a
 * missing path, which lets `repo/link/Missing.java` look contained even when
 * `repo/link` is a symlink pointing outside the repo.
 *
 * A watcher can report a path that vanishes between the existence check and
 * the realpath call below (e.g. chokidar's ignore check racing its own
 * remove handling during the initial scan), so both realpath calls treat a
 * mid-flight ENOENT as "does not exist" instead of letting it crash the
 * process uncaught.
 */
export function canonicalPotentialPath(value: string): string {
  return canonicalPotentialResolvedPath(path.resolve(value));
}

function canonicalPotentialResolvedPath(resolved: string): string {
  const settled = tryRealpathNative(resolved);
  if (settled !== undefined) return settled;

  const suffix: string[] = [];
  let cursor = resolved;
  for (;;) {
    const parent = path.dirname(cursor);
    if (parent === cursor) return path.join(cursor, ...suffix);
    suffix.unshift(path.basename(cursor));
    cursor = parent;
    const canonicalAncestor = tryRealpathNative(cursor);
    if (canonicalAncestor !== undefined) {
      return path.join(canonicalAncestor, ...suffix);
    }
  }
}

function tryRealpathNative(resolved: string): string | undefined {
  try {
    return realpathSync.native(resolved);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") return undefined;
    throw error;
  }
}

function containedRelativeFromCanonical(
  canonicalRoot: string,
  canonicalCandidate: string
): string | undefined {
  const relative = path.relative(canonicalRoot, canonicalCandidate);
  if (
    relative === ""
    || (!relative.startsWith(`..${path.sep}`)
      && relative !== ".."
      && !path.isAbsolute(relative))
  ) {
    return relative;
  }
  return undefined;
}

export function resolveContainedRelativePath(root: string, candidate: string): string | undefined {
  return containedRelativeFromCanonical(
    canonicalPotentialPath(root),
    canonicalPotentialPath(candidate)
  );
}

export function isPotentiallyWithin(root: string, candidate: string): boolean {
  return resolveContainedRelativePath(root, candidate) !== undefined;
}

/**
 * Request- or batch-scoped containment resolver. Canonicalizes the root once
 * on construction and memoizes per-candidate containment results (including
 * negative/outside misses) for the lifetime of the instance.
 */
export class PathContainmentResolver {
  private readonly canonicalRoot: string;
  private readonly cache = new Map<string, string | undefined>();

  constructor(readonly root: string) {
    this.canonicalRoot = canonicalPotentialPath(root);
  }

  resolveRelative(candidate: string): string | undefined {
    const resolved = path.resolve(candidate);
    if (this.cache.has(resolved)) {
      return this.cache.get(resolved);
    }
    const relative = containedRelativeFromCanonical(
      this.canonicalRoot,
      canonicalPotentialResolvedPath(resolved)
    );
    this.cache.set(resolved, relative);
    return relative;
  }

  isWithin(candidate: string): boolean {
    return this.resolveRelative(candidate) !== undefined;
  }
}

export function repoHash(repoRoot: string): string {
  return createHash("sha1").update(canonicalPath(repoRoot)).digest("hex").slice(0, 12);
}
