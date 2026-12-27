import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, readFile, readlink, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  bindCandidateNodeCommand,
  copyIsolatedNodeModules,
  dependencyTreeInventory,
  detachedLocalCloneCommands,
  isolatedDirectoryEnvironment,
  isWithin,
  sameDependencyInventory,
  scrubHostNodeRuntimeState,
  sha256,
  validateCandidateNodeCommand
} from "./isolation-utils.mjs";

test("detached local clone never uses source worktree metadata", () => {
  const commands = detachedLocalCloneCommands("/source", "/isolated/repo", "a".repeat(40));
  assert.deepEqual(commands, [
    { command: "git", args: ["clone", "--shared", "--no-checkout", "/source", "/isolated/repo"] },
    { command: "git", args: ["-C", "/isolated/repo", "checkout", "--detach", "a".repeat(40)] }
  ]);
  assert.equal(JSON.stringify(commands).includes("worktree"), false);
});

test("isolated validation accepts candidate-relative Node scripts and rejects shell or active absolute scripts", () => {
  assert.deepEqual(validateCandidateNodeCommand(["node", "--test", "scripts/example.test.mjs"]), [
    "node",
    "--test",
    "scripts/example.test.mjs"
  ]);
  assert.throws(() => validateCandidateNodeCommand(["sh", "-c", "true"]), /current Node executable/);
  assert.throws(() => validateCandidateNodeCommand(["node", "/active/checkout/dist/server.js"]), /candidate-relative/);
  assert.throws(() => validateCandidateNodeCommand(["node", "-e", "process.exit(0)"]), /inline Node evaluation/);
  assert.throws(() => validateCandidateNodeCommand(["node", "--eval=process.exit(0)"]), /inline Node evaluation/);
  assert.throws(() => validateCandidateNodeCommand(["node", "-p1+1"]), /inline Node evaluation/);
  assert.throws(() => validateCandidateNodeCommand(["node", "--require=/active/mutator.cjs", "dist/server.js"]), /code-loading option/);
  assert.throws(() => validateCandidateNodeCommand(["node", "-r/active/mutator.cjs", "dist/server.js"]), /code-loading option/);
  assert.throws(() => validateCandidateNodeCommand(["node", "--import", "file:///active/mutator.mjs", "dist/server.js"]), /code-loading option/);
  assert.throws(() => validateCandidateNodeCommand(["node", "--experimental-loader=/active/loader.mjs", "dist/server.js"]), /code-loading option/);
  assert.throws(() => validateCandidateNodeCommand(["node", "--env-file=/active/runtime.env", "dist/server.js"]), /code-loading option/);
});

test("host Node runtime selectors never reach isolated child processes", () => {
  const clean = scrubHostNodeRuntimeState({
    TASK_MARKER: "yes",
    NODE_OPTIONS: "--require=/active/mutator.cjs",
    NODE_PATH: "/active/node_modules",
    NODE_REPL_HISTORY: "/active/repl-history",
    NODE_V8_COVERAGE: "/active/coverage",
    NODE_COMPILE_CACHE: "/active/compile-cache",
    NODE_REDIRECT_WARNINGS: "/active/warnings.log",
    NODE_TEST_CONTEXT: "child-v8"
  });
  assert.deepEqual(clean, { TASK_MARKER: "yes" });
});

test("shell bootstrap clears Node loaders before the isolation broker starts", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "isolated-node-bootstrap-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const marker = path.join(root, "loader-ran");
  const output = path.join(root, "environment.json");
  const loader = path.join(root, "loader.cjs");
  const target = path.join(root, "target.mjs");
  const bootstrap = fileURLToPath(new URL("./run-isolated-node.sh", import.meta.url));
  await writeFile(loader, `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "loaded")\n`);
  await writeFile(target, [
    "import { writeFile } from \"node:fs/promises\";",
    "const names = [\"NODE_OPTIONS\", \"NODE_PATH\", \"NODE_REPL_HISTORY\", \"NODE_V8_COVERAGE\", \"NODE_COMPILE_CACHE\", \"NODE_REDIRECT_WARNINGS\"];",
    "await writeFile(process.argv[2], JSON.stringify(Object.fromEntries(names.map(name => [name, process.env[name]]))));"
  ].join("\n"));

  const result = await run("sh", [bootstrap, target, output], {
    ...process.env,
    NODE_OPTIONS: `--require=${loader}`,
    NODE_PATH: "/active/node_modules",
    NODE_REPL_HISTORY: "/active/repl-history",
    NODE_V8_COVERAGE: "/active/coverage",
    NODE_COMPILE_CACHE: "/active/compile-cache",
    NODE_REDIRECT_WARNINGS: "/active/warnings.log"
  });
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(JSON.parse(await readFile(output, "utf8")), {});
  await assert.rejects(readFile(marker), error => error?.code === "ENOENT");
});

test("isolated dependency copy never links validation writes back to source node_modules", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "isolation-utils-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = path.join(root, "source");
  const isolated = path.join(root, "isolated");
  await mkdir(path.join(source, "node_modules", "fixture"), { recursive: true });
  await mkdir(isolated, { recursive: true });
  await writeFile(path.join(source, "node_modules", "fixture", "index.js"), "source\n");
  await symlink("fixture/index.js", path.join(source, "node_modules", "entry.js"));

  const copied = await copyIsolatedNodeModules(source, isolated);
  assert.equal(await readlink(path.join(copied, "entry.js")), "fixture/index.js");
  assert.deepEqual(
    await dependencyTreeInventory(copied),
    await dependencyTreeInventory(path.join(source, "node_modules"))
  );
  await writeFile(path.join(copied, "fixture", "index.js"), "isolated\n");

  assert.equal(await readFile(path.join(source, "node_modules", "fixture", "index.js"), "utf8"), "source\n");
  assert.equal(await readFile(path.join(copied, "fixture", "index.js"), "utf8"), "isolated\n");
});

test("dependency inventory binds file bytes and internal symlink targets deterministically", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "isolation-inventory-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, "pkg"), { recursive: true });
  await writeFile(path.join(root, "pkg", "index.js"), "one\n");
  await symlink("pkg/index.js", path.join(root, "entry.js"));

  const first = await dependencyTreeInventory(root);
  const second = await dependencyTreeInventory(root);
  assert.deepEqual(second, first);
  assert.equal(sameDependencyInventory(first, second), true);
  assert.deepEqual(
    { files: first.fileCount, directories: first.directoryCount, symlinks: first.symlinkCount, bytes: first.totalBytes },
    { files: 1, directories: 1, symlinks: 1, bytes: 4 }
  );

  await writeFile(path.join(root, "pkg", "index.js"), "two\n");
  const changed = await dependencyTreeInventory(root);
  assert.notEqual(changed.sha256, first.sha256);
  assert.equal(sameDependencyInventory(first, changed), false);
});

test("dependency inventory rejects a symlink back to non-isolated state", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "isolation-inventory-escape-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await symlink(path.join(os.tmpdir(), "active-node-modules"), path.join(root, "escape"));
  await assert.rejects(() => dependencyTreeInventory(root), /symlink escapes/);
});

test("candidate commands bind writable and repository paths to private placeholders", () => {
  const candidateRoot = "/private/candidate";
  const stateRoot = "/private/state";
  assert.deepEqual(
    bindCandidateNodeCommand([
      "node",
      "dist/benchmark.js",
      "--repo-root", ".",
      "--index-cache-dir", "{state}/index",
      "--output", "{candidate}/result.json"
    ], { candidateRoot, stateRoot }),
    [
      process.execPath,
      "dist/benchmark.js",
      "--repo-root", candidateRoot,
      "--index-cache-dir", "/private/state/index",
      "--output", "/private/candidate/result.json"
    ]
  );
  assert.throws(
    () => bindCandidateNodeCommand(["node", "dist/benchmark.js", "--index-cache-dir", "/active/cache"], { candidateRoot, stateRoot }),
    /placeholder/
  );
  assert.throws(
    () => bindCandidateNodeCommand(["node", "dist/benchmark.js", "--repo-root", "/active/repo"], { candidateRoot, stateRoot }),
    /candidate/
  );
});

test("nested JDT isolation broker retains its own repo and state placeholders", () => {
  const command = [
    "node",
    "scripts/run-isolated-jdt-benchmark.mjs",
    "--repo-root", "/source/repo",
    "--",
    "node", "dist/benchmark.js", "--repo-root", "{repo}", "--output", "{state}/result.json"
  ];
  assert.deepEqual(bindCandidateNodeCommand(command, {
    candidateRoot: "/private/candidate",
    stateRoot: "/private/state"
  }), [process.execPath, ...command.slice(1)]);
});

test("test runs reject candidate test paths that do not exist instead of silently selecting nothing", async t => {
  const candidateRoot = await mkdtemp(path.join(os.tmpdir(), "candidate-tests-"));
  t.after(() => rm(candidateRoot, { recursive: true, force: true }));
  await mkdir(path.join(candidateRoot, "scripts"));
  for (const name of ["a.test.mjs", "b.test.mjs"]) await writeFile(path.join(candidateRoot, "scripts", name), "");
  const bind = values => bindCandidateNodeCommand(values, { candidateRoot, stateRoot: candidateRoot });
  assert.deepEqual(bind(["node", "--test", "--test-name-pattern=x.js", "scripts/a.test.mjs", "scripts/b.test.mjs"]).slice(1),
    ["--test", "--test-name-pattern=x.js", "scripts/a.test.mjs", "scripts/b.test.mjs"]);
  assert.throws(() => bind(["node", "--test", "scripts/a.test.mjs scripts/b.test.mjs"]), /candidate test file not found/);
  assert.throws(() => bind(["node", "--test", "scripts/missing.test.mjs"]), /candidate test file not found/);
  // Without --test a script argument keeps its existing meaning.
  assert.deepEqual(bind(["node", "scripts/missing.mjs"]).slice(1), ["scripts/missing.mjs"]);
});

test("isolatedDirectoryEnvironment builds all 13 isolated directory and marker keys", () => {
  const root = "/tmp/isolated-root";
  assert.deepEqual(isolatedDirectoryEnvironment(root), {
    JAVA_LSP_CACHE_ROOT: path.join(root, "cache"),
    XDG_CACHE_HOME: path.join(root, "xdg-cache"),
    XDG_CONFIG_HOME: path.join(root, "xdg-config"),
    XDG_DATA_HOME: path.join(root, "xdg-data"),
    XDG_STATE_HOME: path.join(root, "xdg-state"),
    TMPDIR: path.join(root, "tmp"),
    JDTLS_DATA_DIR: path.join(root, "cache", "jdt-workspace"),
    JDTLS_LOG_DIR: path.join(root, "cache", "jdt-logs"),
    JAVA_LSP_PROJECTS_JSON: path.join(root, "projects.json"),
    GRADLE_USER_HOME: path.join(root, "service-state", "jdt-gradle-home"),
    JAVA_LSP_SERVICE_STATE_ROOT: path.join(root, "service-state"),
    MAVEN_USER_HOME: path.join(root, "maven-home"),
    JAVA_LSP_ISOLATED_VALIDATION: "1"
  });
});

test("sha256 hashes strings and buffers deterministically", () => {
  assert.equal(sha256(""), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
  assert.equal(sha256("hello"), "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824");
  assert.equal(sha256(Buffer.from("hello", "utf8")), sha256("hello"));
});

test("isWithin confines descendant and equal paths while rejecting siblings and escapes", () => {
  assert.equal(isWithin("/tmp/root", "/tmp/root"), true);
  assert.equal(isWithin("/tmp/root", "/tmp/root/sub/file.txt"), true);
  assert.equal(isWithin("/tmp/root", "/tmp/root-sibling"), false);
  assert.equal(isWithin("/tmp/root", "/tmp/root/../outside"), false);
});

function run(command, args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { env, stdio: ["ignore", "pipe", "pipe"] });
    const stdout = [];
    const stderr = [];
    child.stdout.on("data", chunk => stdout.push(chunk));
    child.stderr.on("data", chunk => stderr.push(chunk));
    child.once("error", reject);
    child.once("close", code => resolve({
      code,
      stdout: Buffer.concat(stdout).toString("utf8"),
      stderr: Buffer.concat(stderr).toString("utf8")
    }));
  });
}
