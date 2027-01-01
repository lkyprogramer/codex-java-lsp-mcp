// input: A repo root (any directory, Git or not).
// output: Canonical identity — repoHash for facts, familyHash for family-scoped
//         leases and seeding.
// pos: The single owner of Git common-dir discovery. repoHash is the correctness
//      identity for static caches; familyHash is ONLY for lease/seed/sweep scoping.
import { execFile } from "node:child_process";
import { existsSync, lstatSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { canonicalPath, isWithin, repoHash as hashRepoPath } from "./path-utils.js";

const run = promisify(execFile);
const GIT_COMMAND_TIMEOUT_MS = 2000;

export type WorktreeIdentity = {
  repoRoot: string;
  repoHash: string;
  gitTopLevel?: string;
  gitDir?: string;
  gitCommonDir?: string;
  familyHash?: string;
  isLinkedWorktree: boolean;
};

type ResolvedGitPaths = {
  gitTopLevel: string;
  gitDir: string;
  gitCommonDir: string;
};

function scrubbedGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: "1" };
  delete env.GIT_DIR;
  delete env.GIT_COMMON_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_INDEX_FILE;
  return env;
}

async function resolveGitPaths(repoRoot: string): Promise<ResolvedGitPaths | undefined> {
  try {
    const { stdout } = await run(
      "git",
      ["-C", repoRoot, "rev-parse", "--path-format=absolute", "--show-toplevel", "--git-dir", "--git-common-dir"],
      { env: scrubbedGitEnv(), timeout: GIT_COMMAND_TIMEOUT_MS }
    );
    const [topLevelRaw, gitDirRaw, gitCommonDirRaw, extra] = stdout.trimEnd().split("\n");
    if (extra !== undefined || !topLevelRaw || !gitDirRaw || !gitCommonDirRaw) {
      return undefined;
    }
    const gitTopLevel = canonicalPath(topLevelRaw);
    if (!isWithin(gitTopLevel, repoRoot)) {
      return undefined;
    }
    return {
      gitTopLevel,
      gitDir: canonicalPath(gitDirRaw),
      gitCommonDir: canonicalPath(gitCommonDirRaw)
    };
  } catch {
    // Non-Git directories, bare repositories, or unavailable git fail closed to undefined.
    return undefined;
  }
}

/**
 * Family hash without spawning git. `git rev-parse` can fail with EBADF when
 * the daemon already holds thousands of source FDs; the on-disk `.git` file or
 * directory is enough to recover the same common-dir hash sibling seed uses.
 */
export function familyHashFromGitFiles(repoRoot: string): string | undefined {
  try {
    const gitPathOnDisk = path.join(repoRoot, ".git");
    const stat = statSync(gitPathOnDisk);
    if (stat.isDirectory()) return hashRepoPath(canonicalPath(gitPathOnDisk));
    if (!stat.isFile()) return undefined;
    const text = readFileSync(gitPathOnDisk, "utf8");
    const match = /^gitdir:\s*(.+)$/m.exec(text);
    if (!match) return undefined;
    const gitDir = match[1]!.trim();
    const absoluteGitDir = canonicalPath(path.isAbsolute(gitDir) ? gitDir : path.resolve(repoRoot, gitDir));
    const marker = `${path.sep}worktrees${path.sep}`;
    const worktreesAt = absoluteGitDir.lastIndexOf(marker);
    const commonDir = worktreesAt >= 0 ? absoluteGitDir.slice(0, worktreesAt) : absoluteGitDir;
    if (!existsSync(commonDir)) return undefined;
    return hashRepoPath(canonicalPath(commonDir));
  } catch {
    return undefined;
  }
}

export async function resolveWorktreeIdentity(inputRoot: string): Promise<WorktreeIdentity> {
  const repoRoot = canonicalPath(inputRoot);
  const repoHash = hashRepoPath(repoRoot);
  const gitPaths = await resolveGitPaths(repoRoot);
  if (gitPaths) {
    return {
      repoRoot,
      repoHash,
      gitTopLevel: gitPaths.gitTopLevel,
      gitDir: gitPaths.gitDir,
      gitCommonDir: gitPaths.gitCommonDir,
      familyHash: hashRepoPath(gitPaths.gitCommonDir),
      isLinkedWorktree: gitPaths.gitDir !== gitPaths.gitCommonDir
    };
  }
  const familyHash = familyHashFromGitFiles(repoRoot);
  if (!familyHash) {
    return { repoRoot, repoHash, isLinkedWorktree: false };
  }
  return { repoRoot, repoHash, familyHash, isLinkedWorktree: familyHash !== hashRepoPath(path.join(repoRoot, ".git")) };
}

/**
 * Synchronously and bidirectionally verifies that a candidate identity is a
 * linked Git worktree registered by the trusted repository's `gitCommonDir`.
 *
 * Uses pure filesystem metadata (avoiding a per-request `git worktree list`
 * subprocess) and fails closed on symlinks, missing/corrupted metadata, or
 * non-direct children of `<trustedCommonDir>/worktrees`.
 */
export function isVerifiedLinkedWorktree(identity: WorktreeIdentity, trustedCommonDir: string | undefined): boolean {
  if (!identity.isLinkedWorktree || !identity.gitCommonDir || !identity.gitDir || !identity.gitTopLevel || !trustedCommonDir) {
    return false;
  }
  const canonicalTrustedCommon = canonicalPath(trustedCommonDir);
  const canonicalCandidateCommon = canonicalPath(identity.gitCommonDir);
  const canonicalGitDir = canonicalPath(identity.gitDir);
  const canonicalTopLevel = canonicalPath(identity.gitTopLevel);
  if (canonicalCandidateCommon !== canonicalTrustedCommon || !isWithin(canonicalTopLevel, identity.repoRoot)) {
    return false;
  }
  try {
    const worktreesDir = path.join(canonicalTrustedCommon, "worktrees");
    if (!existsSync(worktreesDir) || path.dirname(canonicalGitDir) !== canonicalPath(worktreesDir)) {
      return false;
    }
    const expectedGitFile = path.join(canonicalTopLevel, ".git");
    if (!lstatSync(expectedGitFile).isFile()) {
      return false;
    }
    const gitdirFile = path.join(canonicalGitDir, "gitdir");
    if (!statSync(gitdirFile).isFile()) {
      return false;
    }
    const rawTarget = readFileSync(gitdirFile, "utf8").replace(/\r?\n$/, "");
    if (!rawTarget || rawTarget.includes("\n") || rawTarget.includes("\r")) {
      return false;
    }
    const resolvedTarget = path.isAbsolute(rawTarget) ? rawTarget : path.resolve(canonicalGitDir, rawTarget);
    if (!lstatSync(resolvedTarget).isFile()) {
      return false;
    }
    return canonicalPath(resolvedTarget) === expectedGitFile;
  } catch {
    // Fail closed when reverse worktree gitdir metadata is missing, pruned, or unreadable.
    return false;
  }
}

/** Destructive GC requires fresh Git evidence about this exact root, without the family-hash fallback. */
export async function isLinkedWorktreeRoot(canonicalRoot: string): Promise<boolean> {
  try {
    const { stdout } = await run("git", ["-C", canonicalRoot, "rev-parse", "--path-format=absolute",
      "--show-toplevel", "--git-dir", "--git-common-dir"], { env: scrubbedGitEnv(), timeout: 1000 });
    const [root, gitDir, commonDir, extra] = stdout.trimEnd().split("\n");
    return extra === undefined && Boolean(root && gitDir && commonDir && canonicalPath(root) === canonicalRoot
      && canonicalPath(gitDir) !== canonicalPath(commonDir));
  } catch {
    return false;
  }
}

/**
 * Linked worktrees share sweep capacity. Cache and JavaIndex identity stays repoHash.
 */
export function leaseFamilyKey(identity: WorktreeIdentity): string {
  return identity.familyHash ?? identity.repoHash;
}

/** Promise-cached identity so repeated tool calls do not respawn Git. */
export class WorktreeIdentityCache {
  private readonly entries = new Map<string, Promise<WorktreeIdentity>>();

  resolve(inputRoot: string): Promise<WorktreeIdentity> {
    const root = canonicalPath(inputRoot);
    const existing = this.entries.get(root);
    if (existing) return existing;
    const operation = resolveWorktreeIdentity(root).catch(error => {
      if (this.entries.get(root) === operation) this.entries.delete(root);
      throw error;
    });
    this.entries.set(root, operation);
    return operation;
  }

  invalidate(inputRoot?: string): void {
    if (inputRoot) this.entries.delete(canonicalPath(inputRoot));
    else this.entries.clear();
  }
}

/** Only a materialized, tracked Java file qualifies, including sparse checkouts. */
export async function hasCheckedOutJava(root: string): Promise<boolean> {
  const { stdout } = await run("git", ["-C", root, "ls-files", "-z", "--", "*.java"],
    { env: scrubbedGitEnv(), timeout: GIT_COMMAND_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024 });
  return stdout.split("\0").some(file => {
    if (!file) return false;
    const full = path.join(root, file);
    return lstatSync(full, { throwIfNoEntry: false })?.isFile() && isWithin(root, full);
  });
}
