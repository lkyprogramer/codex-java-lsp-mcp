import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, mkdir, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { AliasRegistry } from "./alias-registry.js";
import { canonicalPath, isWithin, repoHash } from "./path-utils.js";
import { RepoResolver } from "./repo-resolver.js";

test("isWithin respects path segment boundaries", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "java-lsp-root-"));
  const child = path.join(root, "child");
  const sibling = `${root}-sibling`;
  await mkdir(child);
  await mkdir(sibling);

  assert.equal(isWithin(root, child), true);
  assert.equal(isWithin(root, sibling), false);
});

test("resolver uses deepest enabled absolute root", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "java-lsp-repo-"));
  const nested = path.join(root, "nested");
  await mkdir(path.join(root, "src", "main", "java"), { recursive: true });
  await mkdir(path.join(nested, "src", "main", "java"), { recursive: true });
  await writeFile(path.join(root, "pom.xml"), "<project><packaging>pom</packaging><modules></modules></project>");
  await writeFile(path.join(nested, "pom.xml"), "<project></project>");
  const config = path.join(root, "projects.json");
  await writeFile(config, JSON.stringify({
    aliases: [
      { id: "root", root, lspEnabled: true, layoutProfile: "maven-reactor" },
      { id: "nested", root: nested, lspEnabled: true, layoutProfile: "generic-java" }
    ]
  }));

  const registry = new AliasRegistry(config);
  await registry.reloadIfChanged();
  const resolved = await new RepoResolver(registry).resolveEnablement(nested);

  assert.equal(resolved.enabled, true);
  assert.equal(resolved.configuredRoot, canonicalPath(nested));
  assert.equal(resolved.matchedBy, "direct-root");
});

test("resolver returns enable hint for unregistered repos", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "java-lsp-unregistered-"));
  await mkdir(path.join(root, "src", "main", "java"), { recursive: true });
  await writeFile(path.join(root, "pom.xml"), "<project></project>");
  const config = path.join(root, "projects.json");
  await writeFile(config, JSON.stringify({ aliases: [] }));

  const registry = new AliasRegistry(config);
  await registry.reloadIfChanged();
  const resolved = await new RepoResolver(registry).resolve({ repoRoot: root });

  assert.equal(resolved.lsp.enabled, false);
  assert.equal(resolved.lsp.matchedBy, "unregistered");
  assert.match(resolved.lsp.enableHint || "", /register-alias\.sh --enable-lsp/);
});

test("resolver reports where the repo root came from", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "java-lsp-root-source-"));
  await mkdir(path.join(root, "src", "main", "java"), { recursive: true });
  await writeFile(path.join(root, "pom.xml"), "<project></project>");
  const config = path.join(root, "projects.json");
  await writeFile(config, JSON.stringify({
    aliases: [
      { id: "demo", root, lspEnabled: true, layoutProfile: "maven-reactor" }
    ]
  }));

  const registry = new AliasRegistry(config);
  await registry.reloadIfChanged();
  const resolver = new RepoResolver(registry);

  assert.equal((await resolver.resolve({ repoRoot: root }) as unknown as { rootSource?: string }).rootSource, "explicit");
  assert.equal((await resolver.resolve({ projectId: "demo" }) as unknown as { rootSource?: string }).rootSource, "projectId");
  assert.equal((await resolver.resolve({ file: path.join(root, "src", "main", "java", "Demo.java") }) as unknown as { rootSource?: string }).rootSource, "inferred");
});

test("daemon resolver rejects cwd and relative-file fallback", async () => {
  const root = await javaRepo("java-lsp-strict-selector-");
  const registry = await emptyRegistry(root);
  const resolver = new RepoResolver(registry, { cwdFallback: "reject" });

  await assert.rejects(() => resolver.resolve({}), /requires an explicit repoRoot/);
  await assert.rejects(() => resolver.resolve({ repoRoot: "relative-repo" }), /repoRoot to be an absolute path/);
  await assert.rejects(() => resolver.resolve({ file: "src/main/java/Demo.java" }), /when file paths are relative/);
});

test("daemon resolver accepts root-relative files but rejects root escape and mixed roots", async () => {
  const root = await javaRepo("java-lsp-strict-root-");
  const sibling = await javaRepo("java-lsp-strict-sibling-");
  const registry = await emptyRegistry(root);
  const resolver = new RepoResolver(registry, { cwdFallback: "reject" });

  const resolved = await resolver.resolve({
    repoRoot: root,
    anchors: [{ file: "src/main/java/Demo.java" }]
  });
  assert.equal(resolved.repoRoot, canonicalPath(root));
  await assert.rejects(
    () => resolver.resolve({ repoRoot: root, file: path.join(sibling, "Outside.java") }),
    /outside resolved repo root/
  );
  await assert.rejects(
    () => resolver.resolve({ repoRoot: root, files: ["src/main/java/Demo.java", "../outside.java"] }),
    /outside resolved repo root/
  );
});

test("daemon resolver rejects conflicting root identities", async () => {
  const root = await javaRepo("java-lsp-strict-conflict-");
  const config = path.join(root, "projects.json");
  await writeFile(config, JSON.stringify({ aliases: [{ id: "demo", root, lspEnabled: true }] }));
  const registry = new AliasRegistry(config);
  await registry.reloadIfChanged();
  const resolver = new RepoResolver(registry, { cwdFallback: "reject" });

  await assert.rejects(
    () => resolver.resolve({ repoRoot: root, projectId: "demo" }),
    /mutually exclusive/
  );
});

test("registry rejects relative alias roots", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "java-lsp-relative-config-"));
  const config = path.join(root, "projects.json");
  await writeFile(config, JSON.stringify({
    aliases: [
      { id: "relative", root: "relative-repo", lspEnabled: true }
    ]
  }));

  const registry = new AliasRegistry(config);
  await assert.rejects(() => registry.reloadIfChanged(), /root must be an absolute path/);
});

test("resolver lets Git worktrees inherit enablement without sharing runtime identity", { skip: !hasGit() }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), "java-lsp-worktree-main-"));
  const reviewRoot = `${root}-review`;
  await mkdir(path.join(root, "src", "main", "java"), { recursive: true });
  await writeFile(path.join(root, "pom.xml"), "<project></project>");
  await writeFile(path.join(root, "src", "main", "java", "Demo.java"), "class Demo {}\n");
  git(root, ["init"]);
  git(root, ["add", "."]);
  git(root, ["-c", "user.name=Codex", "-c", "user.email=codex@example.invalid", "commit", "-m", "init"]);
  git(root, ["worktree", "add", "-b", "review", reviewRoot]);

  const config = path.join(root, "projects.json");
  await writeFile(config, JSON.stringify({
    aliases: [
      { id: "main", root, lspEnabled: true, layoutProfile: "maven-reactor" }
    ]
  }));

  const registry = new AliasRegistry(config);
  await registry.reloadIfChanged();
  const resolved = await new RepoResolver(registry).resolve({ repoRoot: reviewRoot });

  assert.equal(resolved.repoRoot, canonicalPath(reviewRoot));
  assert.notEqual(resolved.repoHash, repoHash(root));
  assert.equal(resolved.lsp.enabled, true);
  assert.equal(resolved.lsp.matchedBy, "git-worktree-family");
  assert.equal(resolved.lsp.configuredRoot, canonicalPath(root));
  assert.equal(resolved.lsp.effectiveRepoRoot, canonicalPath(reviewRoot));
  // The resolved identity is canonical and matches the top-level ResolvedRepo.
  assert.equal(resolved.worktree.repoRoot, resolved.repoRoot);
  assert.equal(resolved.worktree.repoHash, resolved.repoHash);
  assert.equal(resolved.worktree.isLinkedWorktree, true);
});

test("resolver rejects forged .git file pointing to an allowlisted repo's .git directory", { skip: !hasGit() }, async () => {
  const allowedRoot = await mkdtemp(path.join(tmpdir(), "java-lsp-forged-direct-allowed-"));
  const untrustedRoot = await mkdtemp(path.join(tmpdir(), "java-lsp-forged-direct-untrusted-"));
  await mkdir(path.join(allowedRoot, "src", "main", "java"), { recursive: true });
  await writeFile(path.join(allowedRoot, "pom.xml"), "<project></project>");
  await writeFile(path.join(allowedRoot, "src", "main", "java", "Demo.java"), "class Demo {}\n");
  git(allowedRoot, ["init"]);
  git(allowedRoot, ["add", "."]);
  git(allowedRoot, ["-c", "user.name=Codex", "-c", "user.email=codex@example.invalid", "commit", "-m", "init"]);

  await mkdir(path.join(untrustedRoot, "src", "main", "java"), { recursive: true });
  await writeFile(path.join(untrustedRoot, "pom.xml"), "<project></project>");
  await writeFile(path.join(untrustedRoot, ".git"), `gitdir: ${path.join(allowedRoot, ".git")}\n`);

  const config = path.join(allowedRoot, "projects.json");
  await writeFile(config, JSON.stringify({
    aliases: [
      { id: "allowed", root: allowedRoot, lspEnabled: true, layoutProfile: "maven-reactor" }
    ]
  }));

  const registry = new AliasRegistry(config);
  await registry.reloadIfChanged();
  const resolved = await new RepoResolver(registry).resolve({ repoRoot: untrustedRoot });

  assert.equal(resolved.lsp.enabled, false);
  assert.equal(resolved.lsp.matchedBy, "unregistered");
});

test("resolver rejects forged .git file pointing to another legitimate worktree's admin dir", { skip: !hasGit() }, async () => {
  const allowedRoot = await mkdtemp(path.join(tmpdir(), "java-lsp-forged-wt-allowed-"));
  const legitWorktree = `${allowedRoot}-legit`;
  const untrustedRoot = await mkdtemp(path.join(tmpdir(), "java-lsp-forged-wt-untrusted-"));
  await mkdir(path.join(allowedRoot, "src", "main", "java"), { recursive: true });
  await writeFile(path.join(allowedRoot, "pom.xml"), "<project></project>");
  await writeFile(path.join(allowedRoot, "src", "main", "java", "Demo.java"), "class Demo {}\n");
  git(allowedRoot, ["init"]);
  git(allowedRoot, ["add", "."]);
  git(allowedRoot, ["-c", "user.name=Codex", "-c", "user.email=codex@example.invalid", "commit", "-m", "init"]);
  git(allowedRoot, ["worktree", "add", "-b", "legit", legitWorktree]);

  const config = path.join(allowedRoot, "projects.json");
  await writeFile(config, JSON.stringify({
    aliases: [
      { id: "allowed", root: allowedRoot, lspEnabled: true, layoutProfile: "maven-reactor" }
    ]
  }));

  const registry = new AliasRegistry(config);
  await registry.reloadIfChanged();
  const resolver = new RepoResolver(registry);

  const legitResolved = await resolver.resolve({ repoRoot: legitWorktree });
  assert.equal(legitResolved.lsp.enabled, true);
  assert.equal(legitResolved.lsp.matchedBy, "git-worktree-family");
  assert.ok(legitResolved.worktree.gitDir, "expected legitimate worktree to have a gitDir");

  await mkdir(path.join(untrustedRoot, "src", "main", "java"), { recursive: true });
  await writeFile(path.join(untrustedRoot, "pom.xml"), "<project></project>");
  await writeFile(path.join(untrustedRoot, ".git"), `gitdir: ${legitResolved.worktree.gitDir}\n`);

  const forgedResolved = await resolver.resolve({ repoRoot: untrustedRoot });
  assert.equal(forgedResolved.lsp.enabled, false);
  assert.equal(forgedResolved.lsp.matchedBy, "unregistered");

  const symlinkedUntrustedRoot = await mkdtemp(path.join(tmpdir(), "java-lsp-forged-symlink-untrusted-"));
  await mkdir(path.join(symlinkedUntrustedRoot, "src", "main", "java"), { recursive: true });
  await writeFile(path.join(symlinkedUntrustedRoot, "pom.xml"), "<project></project>");
  await symlink(path.join(legitWorktree, ".git"), path.join(symlinkedUntrustedRoot, ".git"));

  const symlinkedResolved = await resolver.resolve({ repoRoot: symlinkedUntrustedRoot });
  assert.equal(symlinkedResolved.lsp.enabled, false);
  assert.equal(symlinkedResolved.lsp.matchedBy, "unregistered");
});

function hasGit(): boolean {
  return spawnSync("git", ["--version"], { encoding: "utf8" }).status === 0;
}

async function javaRepo(prefix: string): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), prefix));
  await mkdir(path.join(root, "src", "main", "java"), { recursive: true });
  await writeFile(path.join(root, "pom.xml"), "<project></project>");
  return root;
}

async function emptyRegistry(root: string): Promise<AliasRegistry> {
  const config = path.join(root, "projects.json");
  await writeFile(config, JSON.stringify({ aliases: [] }));
  const registry = new AliasRegistry(config);
  await registry.reloadIfChanged();
  return registry;
}

function git(cwd: string, args: string[]): void {
  const result = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr || result.stdout);
}
