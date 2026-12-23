// input: A repo root (any directory, Git or not).
// output: Canonical identity — repoHash for facts, familyHash for family-scoped
//         leases and seeding.
// pos: The single owner of Git common-dir discovery. repoHash is the correctness
//      identity for caches/JDT; familyHash is ONLY for lease/seed/sweep scoping.
import { execFile } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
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

function parsePorcelainWorktreeRoots(stdout: string): string[] {
  const roots: string[] = [];
  for (const block of stdout.split("\0\0")) {
    if (!block) continue;
    const fields = block.split("\0").filter(Boolean);
    let worktreePath: string | undefined;
    let skip = false;
    for (const field of fields) {
      if (field.startsWith("worktree ")) {
        worktreePath = field.slice("worktree ".length);
      } else if (field === "bare" || field === "prunable" || field.startsWith("prunable ")) {
        skip = true;
        break;
      }
    }
    if (!skip && worktreePath && existsSync(worktreePath)) {
      roots.push(canonicalPath(worktreePath));
    }
  }
  return roots;
}

function hasMatchingReverseGitDir(candidate: WorktreeIdentity): boolean {
  if (!candidate.gitCommonDir || !candidate.gitDir || !candidate.gitTopLevel) {
    return false;
  }
  const worktreesDir = canonicalPath(path.join(candidate.gitCommonDir, "worktrees"));
  if (candidate.gitDir === worktreesDir || !isWithin(worktreesDir, candidate.gitDir)) {
    return false;
  }
  const expectedGitFile = path.join(candidate.gitTopLevel, ".git");
  if (!existsSync(expectedGitFile)) {
    return false;
  }
  try {
    const rawTarget = readFileSync(path.join(candidate.gitDir, "gitdir"), "utf8").trim();
    if (!rawTarget) return false;
    const resolvedTarget = path.isAbsolute(rawTarget)
      ? rawTarget
      : path.resolve(candidate.gitDir, rawTarget);
    if (!existsSync(resolvedTarget)) return false;
    return canonicalPath(resolvedTarget) === canonicalPath(expectedGitFile);
  } catch {
    // Fail closed when reverse worktree gitdir metadata is missing or unreadable.
    return false;
  }
}

/**
 * Verifies bidirectional Git worktree ownership: the candidate must be a linked
 * worktree whose `<gitDir>/gitdir` points back to `<gitTopLevel>/.git`, and the
 * trusted alias repository must explicitly list that canonical root as a live
 * (non-bare, non-prunable) worktree.
 */
export async function isRegisteredWorktreeOf(aliasRoot: string, candidate: WorktreeIdentity): Promise<boolean> {
  if (!candidate.isLinkedWorktree || !candidate.gitCommonDir || !candidate.gitDir || !candidate.gitTopLevel) {
    return false;
  }
  if (!isWithin(candidate.gitTopLevel, candidate.repoRoot)) {
    return false;
  }
  if (!hasMatchingReverseGitDir(candidate)) {
    return false;
  }
  try {
    const canonicalAliasRoot = canonicalPath(aliasRoot);
    const { stdout } = await run(
      "git",
      ["-C", canonicalAliasRoot, "worktree", "list", "--porcelain", "-z"],
      { env: scrubbedGitEnv(), timeout: GIT_COMMAND_TIMEOUT_MS }
    );
    const registeredRoots = parsePorcelainWorktreeRoots(stdout);
    return registeredRoots.some(
      worktreeRoot => worktreeRoot === candidate.gitTopLevel && isWithin(worktreeRoot, candidate.repoRoot)
    );
  } catch {
    // Fail closed if git worktree listing fails or times out.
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
 * The scoping key for cross-process JDT/sweep leases: linked worktrees of the
 * same Git repo share one family and so must not run a second JDT for "the
 * same" checkout under a different path. Never use this for cache/JavaIndex
 * identity — that stays repoHash (Task 9).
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
