import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { resolveAnchor } from "./agent-router/anchor.js";
import { AliasRegistry } from "./alias-registry.js";
import { canonicalPath, isWithin, repoHash } from "./path-utils.js";
import { findRepoRoot, normalizeRepoFile } from "./repo-layout.js";
import { lspDisabledError, RepoResolver, resolveRegisterAliasCommand } from "./repo-resolver.js";
import { JavaIntelligenceError } from "./runtime/intelligence-error.js";
import { javaDiagnostics } from "./tools/diagnostics.js";
import { javaSymbol } from "./tools/symbol.js";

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
  assert.match(resolved.lsp.enableHint || "", /register-alias\.sh'? --enable-lsp/);
});

test("resolver formats enableHint with shell-quoted absolute register-alias.sh when runtime env is set", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "java-lsp-hint-中文-"));
  await mkdir(path.join(root, "src", "main", "java"), { recursive: true });
  await writeFile(path.join(root, "pom.xml"), "<project></project>");
  const config = path.join(root, "projects.json");
  await writeFile(config, JSON.stringify({ aliases: [] }));
  const registry = new AliasRegistry(config);
  await registry.reloadIfChanged();
  const resolver = new RepoResolver(registry);

  const prevRuntime = process.env.CODEX_JAVA_LSP_RUNTIME_DIR;
  const prevState = process.env.JAVA_LSP_SERVICE_STATE_ROOT;
  try {
    process.env.CODEX_JAVA_LSP_RUNTIME_DIR = "/Users/dev/Library/Application Support/codex-java-lsp-ilv2";
    delete process.env.JAVA_LSP_SERVICE_STATE_ROOT;
    const fromRuntime = await resolver.resolve({ repoRoot: root });
    assert.equal(
      fromRuntime.lsp.enableHint,
      `'/Users/dev/Library/Application Support/codex-java-lsp-ilv2/register-alias.sh' --enable-lsp <id> '${canonicalPath(root)}'`
    );

    delete process.env.CODEX_JAVA_LSP_RUNTIME_DIR;
    process.env.JAVA_LSP_SERVICE_STATE_ROOT = "/Users/dev/Library/Application Support/codex-java-lsp-ilv2/state/";
    const fromState = await resolver.resolve({ repoRoot: root });
    assert.equal(
      fromState.lsp.enableHint,
      `'/Users/dev/Library/Application Support/codex-java-lsp-ilv2/register-alias.sh' --enable-lsp <id> '${canonicalPath(root)}'`
    );

    delete process.env.CODEX_JAVA_LSP_RUNTIME_DIR;
    delete process.env.JAVA_LSP_SERVICE_STATE_ROOT;
    const fallback = await resolver.resolve({ repoRoot: root });
    assert.equal(
      fallback.lsp.enableHint,
      `./register-alias.sh --enable-lsp <id> '${canonicalPath(root)}'`
    );
  } finally {
    if (prevRuntime === undefined) delete process.env.CODEX_JAVA_LSP_RUNTIME_DIR;
    else process.env.CODEX_JAVA_LSP_RUNTIME_DIR = prevRuntime;
    if (prevState === undefined) delete process.env.JAVA_LSP_SERVICE_STATE_ROOT;
    else process.env.JAVA_LSP_SERVICE_STATE_ROOT = prevState;
  }

  assert.equal(
    resolveRegisterAliasCommand({ CODEX_JAVA_LSP_RUNTIME_DIR: "/Users/o'neil/Library/Application Support/codex-java-lsp-ilv2" }),
    `'/Users/o'\\''neil/Library/Application Support/codex-java-lsp-ilv2/register-alias.sh'`
  );
  assert.equal(resolveRegisterAliasCommand({ CODEX_JAVA_LSP_RUNTIME_DIR: "relative/path" }), "./register-alias.sh");
  assert.equal(resolveRegisterAliasCommand({}), "./register-alias.sh");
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

  await assert.rejects(() => resolver.resolve({}), error => isCoded(error, "INVALID_INPUT", /requires an explicit repoRoot/));
  await assert.rejects(() => resolver.resolve({ repoRoot: "relative-repo" }), error => isCoded(error, "INVALID_INPUT", /repoRoot to be an absolute path/));
  await assert.rejects(() => resolver.resolve({ file: "src/main/java/Demo.java" }), error => isCoded(error, "INVALID_INPUT", /when file paths are relative/));
  await assert.rejects(() => resolver.resolve({ projectId: "missing" }), error => isCoded(error, "INVALID_INPUT", /Unknown projectId: missing/));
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
    error => isCoded(error, "OUTSIDE_REPO", /outside resolved repo root/)
  );
  await assert.rejects(
    () => resolver.resolve({ repoRoot: root, files: ["src/main/java/Demo.java", "../outside.java"] }),
    error => isCoded(error, "OUTSIDE_REPO", /outside resolved repo root/)
  );
});

test("daemon resolver rejects nonexistent selector files under an escaping symlink", async () => {
  const root = await javaRepo("java-lsp-symlink-selector-");
  const outside = await mkdtemp(path.join(tmpdir(), "java-lsp-symlink-outside-"));
  await symlink(outside, path.join(root, "escape"), "dir");
  const registry = await emptyRegistry(root);
  const resolver = new RepoResolver(registry, { cwdFallback: "reject" });

  await assert.rejects(
    () => resolver.resolve({ repoRoot: root, file: path.join(root, "escape", "Missing.java") }),
    /Selector file is outside resolved repo root/
  );
});

test("resolver does not inherit LSP enablement for nonexistent directories under an escaping symlink", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "java-lsp-symlink-enablement-"));
  const outside = await mkdtemp(path.join(tmpdir(), "java-lsp-symlink-enablement-outside-"));
  await symlink(outside, path.join(root, "escape"), "dir");
  const config = path.join(root, "projects.json");
  await writeFile(config, JSON.stringify({
    aliases: [
      { id: "demo", root, lspEnabled: true, layoutProfile: "generic-java" }
    ]
  }));

  const registry = new AliasRegistry(config);
  await registry.reloadIfChanged();
  const resolver = new RepoResolver(registry);
  const escapedDir = path.join(root, "escape", "nonexistent-sub");

  const enablement = await resolver.resolveEnablement(escapedDir);
  assert.equal(enablement.enabled, false);
  assert.equal(enablement.matchedBy, "unregistered");

  const resolved = await resolver.resolve({ repoRoot: escapedDir });
  assert.equal(resolved.lsp.enabled, false);
  assert.equal(resolved.lsp.matchedBy, "unregistered");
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
    error => isCoded(error, "INVALID_INPUT", /mutually exclusive/)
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

test("resolver reports conflict reason and absolute enableHint when multiple enabled aliases share a Git common-dir", { skip: !hasGit() }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), "java-lsp-worktree-conflict-"));
  const worktreeA = `${root}-a`;
  const worktreeB = `${root}-b`;
  await mkdir(path.join(root, "src", "main", "java"), { recursive: true });
  await writeFile(path.join(root, "pom.xml"), "<project></project>");
  await writeFile(path.join(root, "src", "main", "java", "Demo.java"), "class Demo {}\n");
  git(root, ["init"]);
  git(root, ["add", "."]);
  git(root, ["-c", "user.name=Codex", "-c", "user.email=codex@example.invalid", "commit", "-m", "init"]);
  git(root, ["worktree", "add", "-b", "branch-a", worktreeA]);
  git(root, ["worktree", "add", "-b", "branch-b", worktreeB]);

  const config = path.join(root, "projects.json");
  await writeFile(config, JSON.stringify({
    aliases: [
      { id: "main", root, lspEnabled: true },
      { id: "wt-a", root: worktreeA, lspEnabled: true }
    ]
  }));

  const registry = new AliasRegistry(config);
  await registry.reloadIfChanged();
  const resolved = await new RepoResolver(registry).resolve({ repoRoot: worktreeB });

  assert.equal(resolved.lsp.enabled, false);
  assert.equal(resolved.lsp.matchedBy, "conflict");
  assert.match(resolved.lsp.reason || "", /Multiple enabled aliases \(main, wt-a\) share this Git common-dir/);
  assert.match(resolved.lsp.enableHint || "", /register-alias\.sh'? --enable-lsp/);
  assert.ok((resolved.lsp.enableHint || "").includes(resolveRegisterAliasCommand()));
  const error = lspDisabledError(resolved.lsp);
  assert.equal(error.code, "JDT_CONFIG_ERROR");
  assert.ok(error.message.includes(resolved.lsp.reason || ""));
  assert.ok(error.message.includes(resolved.lsp.enableHint || ""));
});

test("findRepoRoot and normalizeRepoFile throw classified JavaIntelligenceError", async () => {
  const emptyDir = await mkdtemp(path.join(tmpdir(), "java-lsp-no-root-"));
  const previousCwd = process.cwd();
  try {
    process.chdir(emptyDir);
    assert.throws(() => findRepoRoot(), error => isCoded(error, "INVALID_INPUT", /Unable to locate Java repo root/));
  } finally {
    process.chdir(previousCwd);
  }
  const repo = await javaRepo("java-lsp-normalize-");
  assert.throws(() => normalizeRepoFile(repo, "../outside.java"), error => isCoded(error, "OUTSIDE_REPO", /File is outside repo root/));
});

test("normalizeRepoFile enforces canonical symlink containment and returns canonical in-repo paths", async () => {
  const repo = await javaRepo("java-lsp-normalize-symlink-");
  const outside = await mkdtemp(path.join(tmpdir(), "java-lsp-normalize-outside-"));
  try {
    const outsideCanary = path.join(outside, "outside-canary.txt");
    await writeFile(outsideCanary, "SECRET_CANARY_TOKEN\n");
    const realFile = path.join(repo, "src", "main", "java", "Real.java");
    await writeFile(realFile, "class Real {}\n");
    await symlink(outsideCanary, path.join(repo, "src", "main", "java", "Link.java"));
    await symlink(outside, path.join(repo, "escape"), "dir");
    await symlink(realFile, path.join(repo, "src", "main", "java", "IntraLink.java"));

    const canonicalRepo = canonicalPath(repo);
    assert.throws(
      () => normalizeRepoFile(canonicalRepo, "src/main/java/Link.java"),
      error => isCoded(error, "OUTSIDE_REPO", /File is outside repo root/)
    );
    assert.throws(
      () => normalizeRepoFile(canonicalRepo, "escape/Missing.java"),
      error => isCoded(error, "OUTSIDE_REPO", /File is outside repo root/)
    );
    assert.equal(normalizeRepoFile(canonicalRepo, "src/main/java/IntraLink.java"), canonicalPath(realFile));
    assert.equal(
      normalizeRepoFile(canonicalRepo, "src/main/java/MissingInside.java"),
      path.join(canonicalRepo, "src", "main", "java", "MissingInside.java")
    );

    const symlinkParent = await mkdtemp(path.join(tmpdir(), "java-lsp-normalize-symlink-root-"));
    try {
      const aliasedRepo = path.join(symlinkParent, "repo-link");
      await symlink(repo, aliasedRepo, "dir");
      assert.equal(
        normalizeRepoFile(aliasedRepo, "src/main/java/IntraLink.java"),
        path.join(aliasedRepo, "src", "main", "java", "Real.java")
      );
      assert.equal(
        normalizeRepoFile(aliasedRepo, "src/main/java/MissingInside.java"),
        path.join(aliasedRepo, "src", "main", "java", "MissingInside.java")
      );
      assert.throws(
        () => normalizeRepoFile(aliasedRepo, "src/main/java/Link.java"),
        error => isCoded(error, "OUTSIDE_REPO", /File is outside repo root/)
      );
    } finally {
      await rm(symlinkParent, { recursive: true, force: true });
    }
  } finally {
    await rm(repo, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test("stdio resolver enforces canonical selector containment across file, files, anchors, and inferred relative paths", async () => {
  const repo = await mkdtemp(path.join(tmpdir(), "java-lsp-stdio-symlink-"));
  const outside = await mkdtemp(path.join(tmpdir(), "java-lsp-stdio-outside-"));
  const previousCwd = process.cwd();
  try {
    const moduleDir = path.join(repo, "modules", "app");
    const demoFile = path.join(moduleDir, "src", "main", "java", "Demo.java");
    await mkdir(path.join(repo, "src", "main", "java"), { recursive: true });
    await mkdir(path.dirname(demoFile), { recursive: true });
    await writeFile(path.join(repo, "settings.gradle"), "rootProject.name = 'demo'\n");
    await writeFile(demoFile, "class Demo {}\n");

    const outsideCanary = path.join(outside, "outside-canary.txt");
    await writeFile(outsideCanary, "SECRET_CANARY_TOKEN\n");
    await symlink(outsideCanary, path.join(repo, "src", "main", "java", "Link.java"));
    await symlink(outsideCanary, path.join(moduleDir, "src", "main", "java", "SubLink.java"));
    await symlink(outside, path.join(repo, "escape"), "dir");
    await symlink(demoFile, path.join(repo, "src", "main", "java", "IntraLink.java"));

    const registry = await emptyRegistry(repo);
    const stdioResolver = new RepoResolver(registry, { cwdFallback: "allow" });

    await assert.rejects(
      () => stdioResolver.resolve({ repoRoot: repo, file: "src/main/java/Link.java" }),
      error => isCoded(error, "OUTSIDE_REPO", /Selector file is outside resolved repo root/)
    );
    await assert.rejects(
      () => stdioResolver.resolve({ repoRoot: repo, files: ["modules/app/src/main/java/Demo.java", "src/main/java/Link.java"] }),
      error => isCoded(error, "OUTSIDE_REPO", /Selector file is outside resolved repo root/)
    );
    await assert.rejects(
      () => stdioResolver.resolve({ repoRoot: repo, anchors: [{ file: "src/main/java/Link.java" }] }),
      error => isCoded(error, "OUTSIDE_REPO", /Selector file is outside resolved repo root/)
    );
    await assert.rejects(
      () => stdioResolver.resolve({ repoRoot: repo, file: "escape/Missing.java" }),
      error => isCoded(error, "OUTSIDE_REPO", /Selector file is outside resolved repo root/)
    );

    const intraResolved = await stdioResolver.resolve({ repoRoot: repo, file: "src/main/java/IntraLink.java" });
    assert.equal(intraResolved.repoRoot, canonicalPath(repo));

    process.chdir(moduleDir);
    const inferred = await stdioResolver.resolve({ file: "src/main/java/Demo.java" });
    assert.equal(inferred.rootSource, "inferred");
    assert.equal(inferred.repoRoot, canonicalPath(repo));

    await assert.rejects(
      () => stdioResolver.resolve({ file: "src/main/java/SubLink.java" }),
      error => isCoded(error, "OUTSIDE_REPO", /Selector file is outside resolved repo root/)
    );
    await assert.rejects(
      () => stdioResolver.resolve({ files: ["src/main/java/Demo.java", "../../../outside-canary.txt"] }),
      error => isCoded(error, "OUTSIDE_REPO", /Selector file is outside resolved repo root/)
    );
  } finally {
    process.chdir(previousCwd);
    await rm(repo, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test("resolveAnchor, javaDiagnostics, and javaSymbol reject escaping symlinks before file reads or JDT calls", async () => {
  const repo = await javaRepo("java-lsp-tools-symlink-");
  const outside = await mkdtemp(path.join(tmpdir(), "java-lsp-tools-outside-"));
  try {
    const outsideCanary = path.join(outside, "outside-canary.txt");
    await writeFile(outsideCanary, "SECRET_CANARY_TOKEN\n");
    await symlink(outsideCanary, path.join(repo, "src", "main", "java", "Link.java"));

    let indexTouched = false;
    const javaIndex = {
      async ensureFresh() { indexTouched = true; },
      async queryAnchor() { indexTouched = true; return undefined; }
    };
    await assert.rejects(
      () => resolveAnchor({
        repoRoot: canonicalPath(repo),
        javaIndex: javaIndex as never,
        input: { file: "src/main/java/Link.java", line: 1, column: 1 },
        requested: "auto",
        id: "A1"
      }),
      error => isCoded(error, "OUTSIDE_REPO", /File is outside repo root/)
    );
    assert.equal(indexTouched, false);

    let sessionTouched = false;
    const session = {
      async diagnosticsFor() { sessionTouched = true; return {}; },
      async symbolContext() { sessionTouched = true; return { definitions: [], implementations: [] }; },
      async references() { sessionTouched = true; return { items: [] }; }
    };
    const context = { repoRoot: canonicalPath(repo), session } as never;

    await assert.rejects(
      () => javaDiagnostics(context, { files: ["src/main/java/Link.java"], waitMs: 0 }),
      error => isCoded(error, "OUTSIDE_REPO", /File is outside repo root/)
    );
    await assert.rejects(
      () => javaSymbol(context, { file: "src/main/java/Link.java", line: 1, column: 1 } as never),
      error => isCoded(error, "OUTSIDE_REPO", /File is outside repo root/)
    );
    await assert.rejects(
      () => javaSymbol(context, { operation: "references", file: "src/main/java/Link.java", line: 1, column: 1 } as never),
      error => isCoded(error, "OUTSIDE_REPO", /File is outside repo root/)
    );
    assert.equal(sessionTouched, false);
  } finally {
    await rm(repo, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test("resolver rejects spoofed .git files pointing to an enabled repo or its worktree metadata", { skip: !hasGit() }, async () => {
  const base = await mkdtemp(path.join(tmpdir(), "java-lsp-spoof-"));
  const trustedRoot = path.join(base, "trusted-repo");
  const realWorktree = path.join(base, "real-worktree");
  const spoofPrimary = path.join(base, "untrusted-primary-gitdir");
  const spoofWorktree = path.join(base, "untrusted-worktree-gitdir");

  await mkdir(path.join(trustedRoot, "src", "main", "java"), { recursive: true });
  await writeFile(path.join(trustedRoot, "pom.xml"), "<project></project>");
  await writeFile(path.join(trustedRoot, "src", "main", "java", "Demo.java"), "class Demo {}\n");
  git(trustedRoot, ["init"]);
  git(trustedRoot, ["add", "."]);
  git(trustedRoot, ["-c", "user.name=Codex", "-c", "user.email=codex@example.invalid", "commit", "-m", "init"]);
  git(trustedRoot, ["worktree", "add", "-b", "review", realWorktree]);

  // Spoof 1: .git file pointing directly to <trusted-repo>/.git
  await mkdir(path.join(spoofPrimary, "src", "main", "java"), { recursive: true });
  await writeFile(path.join(spoofPrimary, "pom.xml"), "<project></project>");
  await writeFile(path.join(spoofPrimary, ".git"), `gitdir: ${path.join(trustedRoot, ".git")}\n`);

  // Spoof 2: .git file pointing to <trusted-repo>/.git/worktrees/<real-worktree>
  await mkdir(path.join(spoofWorktree, "src", "main", "java"), { recursive: true });
  await writeFile(path.join(spoofWorktree, "pom.xml"), "<project></project>");
  await writeFile(
    path.join(spoofWorktree, ".git"),
    `gitdir: ${path.join(trustedRoot, ".git", "worktrees", path.basename(realWorktree))}\n`
  );

  const config = path.join(base, "projects.json");
  await writeFile(config, JSON.stringify({
    aliases: [
      { id: "trusted", root: trustedRoot, lspEnabled: true, layoutProfile: "maven-reactor" }
    ]
  }));

  const registry = new AliasRegistry(config);
  await registry.reloadIfChanged();
  const resolver = new RepoResolver(registry);

  const spoofPrimaryResult = await resolver.resolve({ repoRoot: spoofPrimary });
  assert.equal(spoofPrimaryResult.lsp.enabled, false);
  assert.equal(spoofPrimaryResult.lsp.matchedBy, "unregistered");

  const spoofWorktreeResult = await resolver.resolve({ repoRoot: spoofWorktree });
  assert.equal(spoofWorktreeResult.lsp.enabled, false);
  assert.equal(spoofWorktreeResult.lsp.matchedBy, "unregistered");

  // Spoof 3: symlinked .git file pointing to a legitimate worktree's .git file
  const spoofSymlink = path.join(base, "untrusted-symlink-git");
  await mkdir(path.join(spoofSymlink, "src", "main", "java"), { recursive: true });
  await writeFile(path.join(spoofSymlink, "pom.xml"), "<project></project>");
  await symlink(path.join(realWorktree, ".git"), path.join(spoofSymlink, ".git"));
  const spoofSymlinkResult = await resolver.resolve({ repoRoot: spoofSymlink });
  assert.equal(spoofSymlinkResult.lsp.enabled, false);
  assert.equal(spoofSymlinkResult.lsp.matchedBy, "unregistered");

  // Genuine worktree continues to inherit enablement.
  const realWorktreeResult = await resolver.resolve({ repoRoot: realWorktree });
  assert.equal(realWorktreeResult.lsp.enabled, true);
  assert.equal(realWorktreeResult.lsp.matchedBy, "git-worktree-family");
  assert.equal(realWorktreeResult.lsp.configuredRoot, canonicalPath(trustedRoot));
});

test("resolver scrubs spoofed Git env vars and supports symlinked and non-ASCII genuine worktrees", { skip: !hasGit() }, async () => {
  const base = await mkdtemp(path.join(tmpdir(), "java-lsp-wt-edge-"));
  const trustedRoot = path.join(base, "trusted-repo");
  const unicodeWorktree = path.join(base, "工作树-review");
  const symlinkWorktree = path.join(base, "symlink-worktree");
  const untrustedPlain = path.join(base, "untrusted-plain");

  await mkdir(path.join(trustedRoot, "src", "main", "java"), { recursive: true });
  await writeFile(path.join(trustedRoot, "pom.xml"), "<project></project>");
  await writeFile(path.join(trustedRoot, "src", "main", "java", "Demo.java"), "class Demo {}\n");
  git(trustedRoot, ["init"]);
  git(trustedRoot, ["add", "."]);
  git(trustedRoot, ["-c", "user.name=Codex", "-c", "user.email=codex@example.invalid", "commit", "-m", "init"]);
  git(trustedRoot, ["worktree", "add", "-b", "unicode-branch", unicodeWorktree]);
  await symlink(unicodeWorktree, symlinkWorktree);

  await mkdir(path.join(untrustedPlain, "src", "main", "java"), { recursive: true });
  await writeFile(path.join(untrustedPlain, "pom.xml"), "<project></project>");

  const config = path.join(base, "projects.json");
  await writeFile(config, JSON.stringify({
    aliases: [
      { id: "trusted", root: trustedRoot, lspEnabled: true, layoutProfile: "maven-reactor" }
    ]
  }));

  const registry = new AliasRegistry(config);
  await registry.reloadIfChanged();

  const saved = {
    GIT_DIR: process.env.GIT_DIR,
    GIT_COMMON_DIR: process.env.GIT_COMMON_DIR,
    GIT_WORK_TREE: process.env.GIT_WORK_TREE,
    GIT_INDEX_FILE: process.env.GIT_INDEX_FILE
  };
  try {
    process.env.GIT_DIR = path.join(trustedRoot, ".git");
    process.env.GIT_COMMON_DIR = path.join(trustedRoot, ".git");
    process.env.GIT_WORK_TREE = untrustedPlain;
    process.env.GIT_INDEX_FILE = path.join(trustedRoot, ".git", "index");

    const resolver = new RepoResolver(registry);
    const untrustedResult = await resolver.resolve({ repoRoot: untrustedPlain });
    assert.equal(untrustedResult.lsp.enabled, false);
    assert.equal(untrustedResult.lsp.matchedBy, "unregistered");

    const unicodeResult = await resolver.resolve({ repoRoot: unicodeWorktree });
    assert.equal(unicodeResult.lsp.enabled, true);
    assert.equal(unicodeResult.lsp.matchedBy, "git-worktree-family");

    const symlinkResult = await resolver.resolve({ repoRoot: symlinkWorktree });
    assert.equal(symlinkResult.lsp.enabled, true);
    assert.equal(symlinkResult.lsp.matchedBy, "git-worktree-family");
    assert.equal(symlinkResult.repoRoot, canonicalPath(unicodeWorktree));
  } finally {
    restoreEnv("GIT_DIR", saved.GIT_DIR);
    restoreEnv("GIT_COMMON_DIR", saved.GIT_COMMON_DIR);
    restoreEnv("GIT_WORK_TREE", saved.GIT_WORK_TREE);
    restoreEnv("GIT_INDEX_FILE", saved.GIT_INDEX_FILE);
  }
});

function isCoded(error: unknown, code: JavaIntelligenceError["code"], pattern: RegExp): boolean {
  return error instanceof JavaIntelligenceError && error.code === code && pattern.test(error.message);
}

function restoreEnv(key: string, value: string | undefined): void {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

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
