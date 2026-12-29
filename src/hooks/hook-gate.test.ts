import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { canonicalPath } from "../path-utils.js";
import { createGitWorktreeFamily } from "../test-support/git-worktree.test.js";

const projectRoot = path.resolve(import.meta.dirname, "..", "..");

type HookOutput = {
  continue: boolean;
  hookSpecificOutput?: {
    hookEventName: string;
    additionalContext: string;
  };
};

function hasGit(): boolean {
  return spawnSync("git", ["--version"], { encoding: "utf8" }).status === 0;
}

function runHookRaw(config: string, cwd: string, prompt: string): HookOutput {
  const result = spawnSync(process.execPath, ["dist/hooks/hook-gate.js"], {
    cwd: projectRoot,
    env: { ...process.env, JAVA_LSP_PROJECTS_JSON: config },
    input: JSON.stringify({ cwd, prompt }),
    encoding: "utf8"
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout) as HookOutput;
}

function runHookAdvice(config: string, cwd: string, prompt: string): string {
  const output = runHookRaw(config, cwd, prompt);
  assert.equal(output.continue, true);
  assert.ok(output.hookSpecificOutput, `expected advice for prompt: ${prompt}`);
  assert.equal(output.hookSpecificOutput.hookEventName, "UserPromptSubmit");
  return output.hookSpecificOutput.additionalContext;
}

function assertSilentContinue(config: string, cwd: string, prompt: string): void {
  const output = runHookRaw(config, cwd, prompt);
  assert.deepEqual(output, { continue: true });
}

function assertCompactAdvice(advice: string, expectedRoot: string, expectedMode: "static-only"): void {
  const overhead = advice.length - expectedRoot.length;
  assert.ok(overhead < 100, `expected advice template overhead < 100 chars, got ${overhead} (${advice.length} total): ${advice}`);
  assert.ok(advice.includes(expectedRoot), `expected repoRoot ${expectedRoot} in: ${advice}`);
  assert.ok(advice.includes(expectedMode), `expected mode ${expectedMode} in: ${advice}`);
  assert.match(advice, /java_symbol/);
  assert.match(advice, /java_impact/);
  assert.doesNotMatch(advice, /rg --files|AMBIGUOUS|semanticPolicy|java_status|start:false|start:true|started=false/);
}

test("hook emits compact delta advice for English and Chinese Java prompts in LSP-enabled repos", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "java-lsp-hook-enabled-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, "src", "main", "java"), { recursive: true });
  await writeFile(path.join(root, "pom.xml"), "<project></project>");
  const config = path.join(root, "projects.json");
  await writeFile(config, JSON.stringify({
    aliases: [
      { id: "demo", root, lspEnabled: true, layoutProfile: "generic-java" }
    ]
  }));
  const canonicalRoot = canonicalPath(root);

  for (const prompt of [
    "排查 Java service 调用链",
    "refactor UserService#create callers",
    "排查接口实现",
    "check Order.java",
    "inspect @Transactional behavior",
    "检查@Transactional注解",
    "排查 Order.java 和 app-release.yml",
    "debug UserService callers"
  ]) {
    const advice = runHookAdvice(config, root, prompt);
    assertCompactAdvice(advice, canonicalRoot, "static-only");
    assert.doesNotMatch(advice, /Git worktree/);
  }
});

test("hook emits compact static-only advice for Maven and Gradle repos without LSP enablement", async t => {
  const mavenRoot = await mkdtemp(path.join(tmpdir(), "java-lsp-hook-static-mvn-"));
  const gradleRoot = await mkdtemp(path.join(tmpdir(), "java-lsp-hook-static-grd-"));
  t.after(async () => {
    await rm(mavenRoot, { recursive: true, force: true });
    await rm(gradleRoot, { recursive: true, force: true });
  });
  const mavenSubdir = path.join(mavenRoot, "src", "main", "java");
  await mkdir(mavenSubdir, { recursive: true });
  await writeFile(path.join(mavenRoot, "pom.xml"), "<project></project>");
  await writeFile(path.join(gradleRoot, "settings.gradle.kts"), 'rootProject.name = "demo"\n');

  const config = path.join(mavenRoot, "projects.json");
  await writeFile(config, JSON.stringify({
    aliases: [
      { id: "disabled-gradle", root: gradleRoot, lspEnabled: false, layoutProfile: "generic-java" }
    ]
  }));

  const mavenAdvice = runHookAdvice(config, mavenSubdir, "refactor UserService#create callers");
  assertCompactAdvice(mavenAdvice, canonicalPath(mavenRoot), "static-only");

  const gradleAdvice = runHookAdvice(config, gradleRoot, "排查接口实现");
  assertCompactAdvice(gradleAdvice, canonicalPath(gradleRoot), "static-only");

  const javaFileAdvice = runHookAdvice(config, gradleRoot, "check Order.java");
  assertCompactAdvice(javaFileAdvice, canonicalPath(gradleRoot), "static-only");
});

test("hook stays silent on non-Java file prompts, generic chatter, and non-Java directories", async t => {
  const javaRoot = await mkdtemp(path.join(tmpdir(), "java-lsp-hook-nonjava-prompt-"));
  const plainDir = await mkdtemp(path.join(tmpdir(), "java-lsp-hook-nonjava-dir-"));
  t.after(async () => {
    await rm(javaRoot, { recursive: true, force: true });
    await rm(plainDir, { recursive: true, force: true });
  });
  await writeFile(path.join(javaRoot, "pom.xml"), "<project></project>");
  const config = path.join(javaRoot, "projects.json");
  await writeFile(config, JSON.stringify({
    aliases: [
      { id: "demo", root: javaRoot, lspEnabled: true, layoutProfile: "generic-java" }
    ]
  }));

  for (const prompt of [
    "排查 app-release.yml 的配置",
    "排查app-release.yml的配置",
    "fix README.md typos",
    "修复 README.md 文档",
    "debug deploy.sh service startup",
    "修复 Dockerfile 构建",
    "排查 styles.css 样式",
    "update package.json scripts",
    "contact foo@Bar.com for access",
    "hello world",
    ""
  ]) {
    assertSilentContinue(config, javaRoot, prompt);
  }

  assertSilentContinue(config, plainDir, "refactor UserService#create callers");
  assertSilentContinue(config, plainDir, "排查接口实现");
});

test("hook flags linked Git worktrees and uses the explicit build root even with duplicate aliases", { skip: !hasGit() }, async t => {
  const family = await createGitWorktreeFamily();
  t.after(() => rm(path.dirname(family.primary), { recursive: true, force: true }));
  const config = path.join(family.primary, "projects.json");
  await writeFile(config, JSON.stringify({
    aliases: [
      { id: "demo", root: family.primary, lspEnabled: true, layoutProfile: "generic-java" }
    ]
  }));

  const worktreeAdvice = runHookAdvice(config, family.linked, "排查 Java service 调用链");
  assertCompactAdvice(worktreeAdvice, family.linked, "static-only");
  assert.match(worktreeAdvice, /Git worktree/);

  const primaryAdvice = runHookAdvice(config, family.primary, "排查 Java service 调用链");
  assertCompactAdvice(primaryAdvice, family.primary, "static-only");
  assert.doesNotMatch(primaryAdvice, /Git worktree/);

  const conflictConfig = path.join(family.primary, "projects-conflict.json");
  await writeFile(conflictConfig, JSON.stringify({
    aliases: [
      { id: "demo-a", root: family.primary, lspEnabled: true, layoutProfile: "generic-java" },
      { id: "demo-b", root: family.primary, lspEnabled: true, layoutProfile: "generic-java" }
    ]
  }));
  assertCompactAdvice(runHookAdvice(conflictConfig, family.linked, "refactor UserService#create callers"), family.linked, "static-only");
});

test("run-hook-gate.sh resolves NODE_BIN from daemon.env with empty PATH and fails open cleanly", async t => {
  const runtimeDir = await mkdtemp(path.join(tmpdir(), "java-lsp-hook-wrapper-"));
  t.after(() => rm(runtimeDir, { recursive: true, force: true }));

  const wrapperPath = path.join(runtimeDir, "run-hook-gate.sh");
  await writeFile(wrapperPath, await readFile(path.join(projectRoot, "run-hook-gate.sh"), "utf8"));
  await chmod(wrapperPath, 0o755);

  const releaseDir = path.join(runtimeDir, "releases", "r1");
  await mkdir(path.join(releaseDir, "dist", "hooks"), { recursive: true });
  await mkdir(path.join(runtimeDir, "state"), { recursive: true });

  const fakeNode = path.join(runtimeDir, "fake-node.sh");
  await writeFile(fakeNode, '#!/bin/bash\nprintf \'{"continue":true,"ran":"%s"}\' "$1"\n');
  await chmod(fakeNode, 0o755);

  // Missing current symlink -> fail open with exit 0 and empty stderr.
  const missingCurrent = spawnSync(wrapperPath, [], {
    env: { PATH: "", NODE_BIN: fakeNode },
    encoding: "utf8"
  });
  assert.equal(missingCurrent.status, 0);
  assert.equal(missingCurrent.stderr, "");
  assert.equal(missingCurrent.stdout, '{"continue":true}');

  // Create current symlink, but omit hook-gate.js -> fail open.
  await symlink("releases/r1", path.join(runtimeDir, "current"));
  const missingHookJs = spawnSync(wrapperPath, [], {
    env: { PATH: "", NODE_BIN: fakeNode },
    encoding: "utf8"
  });
  assert.equal(missingHookJs.status, 0);
  assert.equal(missingHookJs.stderr, "");
  assert.equal(missingHookJs.stdout, '{"continue":true}');

  // Create hook-gate.js, but provide no NODE_BIN and empty PATH -> fail open.
  await writeFile(path.join(releaseDir, "dist", "hooks", "hook-gate.js"), "// fixture\n");
  const missingNode = spawnSync(wrapperPath, [], {
    env: { PATH: "" },
    encoding: "utf8"
  });
  assert.equal(missingNode.status, 0);
  assert.equal(missingNode.stderr, "");
  assert.equal(missingNode.stdout, '{"continue":true}');

  // Non-executable NODE_BIN -> fail open with exit 0 and empty stderr.
  const nonExecNode = path.join(runtimeDir, "non-exec-node");
  await writeFile(nonExecNode, "#!/bin/bash\nexit 0\n");
  await chmod(nonExecNode, 0o644);
  const nonExecutable = spawnSync(wrapperPath, [], {
    env: { PATH: "", NODE_BIN: nonExecNode },
    encoding: "utf8"
  });
  assert.equal(nonExecutable.status, 0);
  assert.equal(nonExecutable.stderr, "");
  assert.equal(nonExecutable.stdout, '{"continue":true}');

  // Valid daemon.env with NODE_BIN and empty PATH -> executes hook-gate.js.
  await writeFile(path.join(runtimeDir, "state", "daemon.env"), `NODE_BIN='${fakeNode}'\n`);
  const fromDaemonEnv = spawnSync(wrapperPath, [], {
    env: { PATH: "" },
    encoding: "utf8"
  });
  assert.equal(fromDaemonEnv.status, 0, fromDaemonEnv.stderr);
  assert.equal(fromDaemonEnv.stderr, "");
  assert.deepEqual(JSON.parse(fromDaemonEnv.stdout), {
    continue: true,
    ran: path.join(runtimeDir, "current", "dist", "hooks", "hook-gate.js")
  });

  // Valid daemon.env with only ILV2_NODE_BIN and empty PATH -> executes hook-gate.js.
  await writeFile(path.join(runtimeDir, "state", "daemon.env"), `ILV2_NODE_BIN='${fakeNode}'\n`);
  const fromIlv2Node = spawnSync(wrapperPath, [], {
    env: { PATH: "" },
    encoding: "utf8"
  });
  assert.equal(fromIlv2Node.status, 0, fromIlv2Node.stderr);
  assert.equal(fromIlv2Node.stderr, "");
  assert.deepEqual(JSON.parse(fromIlv2Node.stdout), {
    continue: true,
    ran: path.join(runtimeDir, "current", "dist", "hooks", "hook-gate.js")
  });
});
