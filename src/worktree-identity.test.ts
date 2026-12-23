import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  familyHashFromGitFiles,
  isVerifiedLinkedWorktree,
  leaseFamilyKey,
  resolveWorktreeIdentity,
  WorktreeIdentityCache
} from "./worktree-identity.js";
import { canonicalPath } from "./path-utils.js";
import { createGitWorktreeFamily } from "./test-support/git-worktree.test.js";

test("a non-Git directory yields repoRoot/repoHash only", async () => {
  const dir = canonicalPath(mkdtempSync(path.join(tmpdir(), "wt-plain-")));
  const identity = await resolveWorktreeIdentity(dir);
  assert.equal(identity.repoRoot, dir);
  assert.equal(typeof identity.repoHash, "string");
  assert.equal(identity.gitCommonDir, undefined);
  assert.equal(identity.familyHash, undefined);
  assert.equal(identity.isLinkedWorktree, false);
});

test("the primary checkout has gitDir === gitCommonDir and is not linked", async () => {
  const fixture = await createGitWorktreeFamily();
  const primary = await resolveWorktreeIdentity(fixture.primary);
  assert.equal(primary.isLinkedWorktree, false);
  assert.equal(primary.gitDir, primary.gitCommonDir);
  assert.equal(typeof primary.familyHash, "string");
});

test("familyHashFromGitFiles matches live git identity without spawning git", async () => {
  const fixture = await createGitWorktreeFamily();
  const primary = await resolveWorktreeIdentity(fixture.primary);
  const linked = await resolveWorktreeIdentity(fixture.linked);
  assert.equal(familyHashFromGitFiles(fixture.primary), primary.familyHash);
  assert.equal(familyHashFromGitFiles(fixture.linked), linked.familyHash);
  assert.equal(familyHashFromGitFiles(fixture.primary), familyHashFromGitFiles(fixture.linked));
});

test("linked worktrees share familyHash but retain distinct repoHash", async () => {
  const fixture = await createGitWorktreeFamily();
  const primary = await resolveWorktreeIdentity(fixture.primary);
  const linked = await resolveWorktreeIdentity(fixture.linked);
  assert.notEqual(primary.repoRoot, linked.repoRoot);
  assert.notEqual(primary.repoHash, linked.repoHash);
  assert.equal(primary.gitCommonDir, linked.gitCommonDir);
  assert.equal(primary.familyHash, linked.familyHash);
  assert.equal(linked.isLinkedWorktree, true);
});

test("leaseFamilyKey falls back to repoHash for a non-Git directory", async () => {
  const dir = canonicalPath(mkdtempSync(path.join(tmpdir(), "wt-plain-")));
  const identity = await resolveWorktreeIdentity(dir);
  assert.equal(leaseFamilyKey(identity), identity.repoHash);
});

test("leaseFamilyKey uses the shared familyHash for linked worktrees, not their distinct repoHash", async () => {
  const fixture = await createGitWorktreeFamily();
  const primary = await resolveWorktreeIdentity(fixture.primary);
  const linked = await resolveWorktreeIdentity(fixture.linked);
  assert.equal(leaseFamilyKey(primary), leaseFamilyKey(linked));
  assert.equal(leaseFamilyKey(primary), primary.familyHash);
  assert.notEqual(leaseFamilyKey(primary), primary.repoHash);
});

test("the identity cache resolves a root once and can be invalidated", async () => {
  const fixture = await createGitWorktreeFamily();
  const cache = new WorktreeIdentityCache();
  const first = cache.resolve(fixture.primary);
  const second = cache.resolve(fixture.primary);
  assert.equal(first, second, "same in-flight promise is shared");
  await first;
  cache.invalidate(fixture.primary);
  const third = cache.resolve(fixture.primary);
  assert.notEqual(first, third, "invalidate forces a fresh resolution");
  assert.equal((await third).repoHash, (await first).repoHash);
});

test("resolveWorktreeIdentity scrubs inherited Git directory override variables", async () => {
  const fixture = await createGitWorktreeFamily();
  const plainDir = canonicalPath(mkdtempSync(path.join(tmpdir(), "wt-scrub-")));
  const saved = {
    GIT_DIR: process.env.GIT_DIR,
    GIT_COMMON_DIR: process.env.GIT_COMMON_DIR,
    GIT_WORK_TREE: process.env.GIT_WORK_TREE,
    GIT_INDEX_FILE: process.env.GIT_INDEX_FILE
  };
  try {
    process.env.GIT_DIR = path.join(fixture.primary, ".git");
    process.env.GIT_COMMON_DIR = path.join(fixture.primary, ".git");
    process.env.GIT_WORK_TREE = plainDir;
    process.env.GIT_INDEX_FILE = path.join(fixture.primary, ".git", "index");

    const identity = await resolveWorktreeIdentity(plainDir);
    assert.equal(identity.repoRoot, plainDir);
    assert.equal(identity.gitDir, undefined);
    assert.equal(identity.gitCommonDir, undefined);
    assert.equal(identity.isLinkedWorktree, false);
  } finally {
    restoreEnv("GIT_DIR", saved.GIT_DIR);
    restoreEnv("GIT_COMMON_DIR", saved.GIT_COMMON_DIR);
    restoreEnv("GIT_WORK_TREE", saved.GIT_WORK_TREE);
    restoreEnv("GIT_INDEX_FILE", saved.GIT_INDEX_FILE);
  }
});

test("isVerifiedLinkedWorktree accepts genuine linked worktrees, subdirectories, symlinks, and relative gitdir backlinks", async () => {
  const fixture = await createGitWorktreeFamily();
  const primary = await resolveWorktreeIdentity(fixture.primary);
  const linked = await resolveWorktreeIdentity(fixture.linked);
  assert.ok(primary.gitCommonDir);
  assert.ok(linked.gitDir);
  assert.equal(isVerifiedLinkedWorktree(primary, primary.gitCommonDir), false);
  assert.equal(isVerifiedLinkedWorktree(linked, primary.gitCommonDir), true);

  const nestedDir = path.join(fixture.linked, "src", "main", "java");
  const nestedIdentity = await resolveWorktreeIdentity(nestedDir);
  assert.equal(isVerifiedLinkedWorktree(nestedIdentity, primary.gitCommonDir), true);

  const linkBase = mkdtempSync(path.join(tmpdir(), "wt-symlink-"));
  const symlinkPath = path.join(linkBase, "linked-alias");
  symlinkSync(fixture.linked, symlinkPath);
  const symlinkIdentity = await resolveWorktreeIdentity(symlinkPath);
  assert.equal(isVerifiedLinkedWorktree(symlinkIdentity, primary.gitCommonDir), true);

  // Relative gitdir backlink inside <commonDir>/worktrees/<name>/gitdir resolves against gitDir.
  const gitdirFile = path.join(linked.gitDir, "gitdir");
  const relativeBacklink = path.relative(linked.gitDir, path.join(fixture.linked, ".git"));
  writeFileSync(gitdirFile, `${relativeBacklink}\n`);
  assert.equal(isVerifiedLinkedWorktree(linked, primary.gitCommonDir), true);

  // Spoofed .git pointing to primary .git directory
  const spoofPrimary = mkdtempSync(path.join(tmpdir(), "wt-spoof-primary-"));
  writeFileSync(path.join(spoofPrimary, ".git"), `gitdir: ${path.join(fixture.primary, ".git")}\n`);
  const spoofPrimaryIdentity = await resolveWorktreeIdentity(spoofPrimary);
  assert.equal(spoofPrimaryIdentity.isLinkedWorktree, false);
  assert.equal(isVerifiedLinkedWorktree(spoofPrimaryIdentity, primary.gitCommonDir), false);

  // Spoofed .git pointing to another linked worktree's gitdir under .git/worktrees/<name>
  const spoofLinked = mkdtempSync(path.join(tmpdir(), "wt-spoof-linked-"));
  writeFileSync(path.join(spoofLinked, ".git"), `gitdir: ${linked.gitDir}\n`);
  const spoofLinkedIdentity = await resolveWorktreeIdentity(spoofLinked);
  assert.equal(spoofLinkedIdentity.isLinkedWorktree, true);
  assert.equal(isVerifiedLinkedWorktree(spoofLinkedIdentity, primary.gitCommonDir), false);

  // Spoofed subdirectory inside a directory with a spoofed .git file
  const spoofNested = path.join(spoofLinked, "sub");
  mkdirSync(spoofNested, { recursive: true });
  const spoofNestedIdentity = await resolveWorktreeIdentity(spoofNested);
  assert.equal(isVerifiedLinkedWorktree(spoofNestedIdentity, primary.gitCommonDir), false);

  // Symlinked .git file pointing to a legitimate worktree's .git file
  const spoofSymlink = mkdtempSync(path.join(tmpdir(), "wt-spoof-symlink-git-"));
  symlinkSync(path.join(fixture.linked, ".git"), path.join(spoofSymlink, ".git"));
  const spoofSymlinkIdentity = await resolveWorktreeIdentity(spoofSymlink);
  assert.equal(isVerifiedLinkedWorktree(spoofSymlinkIdentity, primary.gitCommonDir), false);
});

test("isVerifiedLinkedWorktree fails closed on empty, multiline, corrupted, or missing gitdir metadata", async () => {
  const fixture = await createGitWorktreeFamily();
  const primary = await resolveWorktreeIdentity(fixture.primary);
  const linked = await resolveWorktreeIdentity(fixture.linked);
  assert.ok(primary.gitCommonDir);
  assert.ok(linked.gitDir);

  const gitdirFile = path.join(linked.gitDir, "gitdir");

  writeFileSync(gitdirFile, "\n");
  assert.equal(isVerifiedLinkedWorktree(linked, primary.gitCommonDir), false);

  writeFileSync(gitdirFile, `${path.join(fixture.linked, ".git")}\nextra-line\n`);
  assert.equal(isVerifiedLinkedWorktree(linked, primary.gitCommonDir), false);

  writeFileSync(gitdirFile, path.join(fixture.primary, "nonexistent", ".git"));
  assert.equal(isVerifiedLinkedWorktree(linked, primary.gitCommonDir), false);

  rmSync(gitdirFile);
  assert.equal(isVerifiedLinkedWorktree(linked, primary.gitCommonDir), false);
});

function restoreEnv(key: string, value: string | undefined): void {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}
