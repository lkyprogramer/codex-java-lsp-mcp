// Exercise the installed creator, authenticated HTTP protocol, real watcher and snapshot leases.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, copyFile, cp, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir, userInfo } from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { JavaLspApplication } from "../dist/application.js";
import { JavaLspHttpServer } from "../dist/http-server.js";
import { IndexOwner } from "../dist/java-index/snapshot/index-owner.js";
import { assertOwnerLock, ownerLaunchArguments } from "../dist/mac-platform/owner-lock.js";
import { checkoutPolicy } from "../dist/worktree-checkout.js";
import { familyHashFromGitFiles } from "../dist/worktree-identity.js";
import { runFixtureProcess } from "./ilv2-mac-fixture-exec.mjs";
import { eventually } from "./ilv2-mac-owner-fixture.mjs";

const run = promisify(execFile);
const wrapper = path.join(import.meta.dirname, "new-java-worktree.sh");

async function exercise(dir) {
  assertOwnerLock();
  const primary = path.join(dir, "main"), cacheRoot = path.join(dir, "cache");
  const execute = (file, args, cwd = primary) => run(file, args, { cwd, timeout: 30_000 });
  const git = async (cwd, ...args) => (await execute("git", args, cwd)).stdout.trim();
  const create = (name, branch = name) => execute("/bin/bash", [wrapper, "-b", branch, path.join(dir, name), "develop"]);
  for (const key of Object.keys(process.env)) if (key.startsWith("GIT_")) delete process.env[key];
  Object.assign(process.env, {
    GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "fixture", GIT_AUTHOR_EMAIL: "fixture@example.invalid",
    GIT_COMMITTER_NAME: "fixture", GIT_COMMITTER_EMAIL: "fixture@example.invalid", XDG_CONFIG_HOME: dir,
    JAVA_LSP_CACHE_BASE: cacheRoot, JAVA_LSP_CACHE_ROOT: cacheRoot, JAVA_LSP_WORKTREE_TRACE: "1",
    JAVA_LSP_OWNERSHIP_BASE: path.join(dir, "ownership"), JAVA_LSP_SERVICE_STATE_ROOT: path.join(dir, "state")
  });
  const src = "src/main/java/demo/示例.java";
  await mkdir(path.join(primary, path.dirname(src)), { recursive: true });
  await writeFile(path.join(primary, src), "package demo; public class 示例 {}\n");
  await writeFile(path.join(primary, "tool"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  await symlink("../../../tool", path.join(primary, "src/main/java/helper"));
  await git(primary, "init", "-q", "-b", "develop");
  await git(primary, "config", "extensions.worktreeconfig", "true");
  await git(primary, "config", "core.autocrlf", "input");
  await git(primary, "add", ".");
  await git(primary, "commit", "-qm", "base");
  await chmod(path.join(primary, "tool"), 0o644);
  const config = path.join(dir, "projects.json");
  await writeFile(config, JSON.stringify({ aliases: [{ id: "donor", root: primary, pinned: true }] }));
  const events = [];
  const owner = await IndexOwner.open({ cacheRoot, assertOwner: assertOwnerLock, gc: false, onEvent: e => events.push(e) });
  const app = new JavaLspApplication({ transportMode: "streamable_http", projectsConfigPath: config,
    index: async () => owner, cacheJanitorIntervalMs: 0 });
  const server = new JavaLspHttpServer({ application: app, port: 0, allowedOrigins: [] });
  try {
    await server.start();
    await app.startPinnedRepoPrewarm();
    const donor = await eventually(() => owner.store.boundWorkspaces().find(b => b.root.canonicalRoot === primary && owner.store.isVerified(b.snapshotId)));
    const request = { operation: "prepare", familyHash: familyHashFromGitFiles(primary),
      commit: await git(primary, "rev-parse", "HEAD"), policy: await checkoutPolicy(primary, path.join(primary, ".git")) };
    const managed = path.join(cacheRoot, "managed-checkouts-v1");
    await mkdir(managed, { mode: 0o700, recursive: true });
    for (const suffix of [".paths", ".paths-0", ".paths-5"]) {
      await writeFile(path.join(managed, "checkout-base-ABC123" + suffix), "interrupted");
    }
    const pending = await Promise.all(Array.from({ length: 5 }, () => app.checkouts.handle(request)));
    assert.equal(pending.filter(r => r.reason === "capacity").length, 1);
    for (const entry of pending.filter(item => item.accepted)) {
      const abandon = { operation: "abandon", ticket: entry.ticket };
      assert.equal((await app.checkouts.handle(abandon)).reason, "abandoned");
      assert.equal((await app.checkouts.handle(abandon)).reason, "unknown-ticket");
    }
    assert.equal(pending.filter(r => r.accepted).length, 4);
    const adapter = path.join(import.meta.dirname, "managed-java-worktree.mjs");
    const register = answer => {
      const child = run(process.execPath, [adapter, "twig-v1", "-b", "direct", path.join(dir, "direct"), "develop"],
        { cwd: primary, timeout: 30_000 });
      child.child.stdin.end(answer);
      return child;
    };
    await assert.rejects(register(""), error => error.code === 1 && error.stdout === "register\n");
    assert.equal(await git(primary, "branch", "--list", "direct"), "");
    await assert.rejects(lstat(path.join(dir, "direct")), { code: "ENOENT" });
    const direct = await register("proceed\n");
    assert.equal(direct.stdout, "register\n");
    const inherited = await eventually(() => owner.store.boundWorkspaces().find(b => b.root.canonicalRoot === path.join(dir, "direct")));
    assert.equal(inherited.snapshotId, donor.snapshotId);
    const ids = new Set(), epochs = new Set();
    await Promise.all(["a", "b", "c", "d"].map(async name => {
      const created = await create(name);
      assert.match(created.stderr, /java-worktree\] watching/);
      const root = path.join(dir, name);
      const bound = await eventually(() => owner.store.boundWorkspaces().find(b => b.root.canonicalRoot === root));
      assert.equal(bound.snapshotId, donor.snapshotId);
      const capture = events.find(e => e.workspaceId === bound.workspaceId && e.type === "worktree-capture");
      assert.deepEqual([capture.hashed, capture.directories, capture.sourceBytes], [0, 0, 0]);
      ids.add(bound.workspaceId);
      epochs.add(bound.trackerEpoch);
      assert.equal((await lstat(path.join(root, "tool"))).mode & 0o777, 0o755 & ~process.umask());
      assert.equal(await git(root, "status", "--porcelain"), "");
      assert.equal(await git(root, "write-tree"), await git(primary, "rev-parse", "HEAD^{tree}"));
      assert.equal(await git(root, "branch", "--show-current"), name);
    }));
    assert.equal(ids.size, 4);
    assert.equal(epochs.size, 4);
    const stock = await execute("git", ["twig", "new", "-b", "a", path.join(dir, "stock-conflict"), "develop"])
      .then(() => assert.fail("existing branch accepted"), error => error);
    assert.match(stock.stderr, /already exists/);
    await assert.rejects(create("conflict", "a"), error => error.code === stock.code && /already exists/.test(error.stderr));
    assert.deepEqual((await readdir(dir)).filter(name => name.startsWith(".java-worktree-")), []);
    const original = await readFile(path.join(primary, src), "utf8");
    await writeFile(path.join(dir, "a", src), original.replace("示例", "实例"));
    assert.match(await git(path.join(dir, "a"), "status", "--porcelain"), /^M /);
    assert.equal(await readFile(path.join(primary, src), "utf8"), original);
    assert.equal(await readFile(path.join(dir, "b", src), "utf8"), original);
    // Trigger a concurrent destination during the real arm exchange. Git must not
    // interpret the new directory as a request to place the worktree inside it.
    const handle = app.checkouts.handle.bind(app.checkouts);
    const occupied = path.join(dir, "occupied");
    app.checkouts.handle = async input => {
      const reply = await handle(input);
      if (input.operation === "arm" && reply.accepted) {
        await mkdir(occupied);
        await writeFile(path.join(occupied, "owner"), "untouched");
      }
      return reply;
    };
    await assert.rejects(create("occupied"), error => /destination-occupied/.test(error.stderr) && /git worktree list --porcelain/.test(error.stderr));
    assert.deepEqual(await readdir(occupied), ["owner"]);
    assert.equal(await readFile(path.join(occupied, "owner"), "utf8"), "untouched");
    const edited = path.join(dir, "edited");
    app.checkouts.handle = async input => {
      if (input.operation === "claim") await writeFile(path.join(edited, src), original.replace("示例", "实例"));
      return handle(input);
    };
    assert.match((await create("edited")).stderr, /full verification required/);
    const editedTracker = owner.peek(edited);
    assert.ok(editedTracker);
    await editedTracker.firstRoundSettled();
    assert.equal(owner.store.binding(editedTracker.workspaceId), undefined);
    assert.ok(events.some(e => e.type === "worktree-capture" && e.workspaceId === editedTracker.workspaceId && e.hashed === 1));
    app.checkouts.handle = handle;
    const hook = path.join(primary, ".git/hooks/post-checkout");
    await writeFile(hook, "#!/bin/sh\nprintf ran >hook-result\n", { mode: 0o755 });
    const fallback = await create("hooked");
    assert.doesNotMatch(fallback.stderr, /java-worktree\] watching/);
    assert.equal(await readFile(path.join(dir, "hooked/hook-result"), "utf8"), "ran");
  } finally {
    await server.shutdown();
    await owner.stop();
    for (const entry of await readdir(owner.store.layout.snapshots, { withFileTypes: true })) {
      if (entry.isDirectory()) await chmod(path.join(owner.store.layout.snapshots, entry.name), 0o700);
    }
  }
  assert.deepEqual(await readdir(path.join(cacheRoot, "managed-checkouts-v1")), []);
}

if (process.argv[2] === "--checkout-owner") {
  assert.equal(process.env.JAVA_LSP_ISOLATED_VALIDATION, "1");
  await exercise(process.argv[3]);
} else {
  test("managed worktrees share a verified snapshot under a native owner, clean up failures and honor hooks", { timeout: 90_000 }, async () => {
    assert.equal(process.env.JAVA_LSP_ISOLATED_VALIDATION, "1");
    const area = path.join(userInfo().homedir, ".codex/worktrees");
    await mkdir(area, { recursive: true });
    const dir = await mkdtemp(path.join(area, "java-inheritance-"));
    try {
      const cache = path.join(dir, "cache");
      await mkdir(cache);
      const launch = await ownerLaunchArguments(cache, import.meta.filename, ["--checkout-owner", dir]);
      assert.equal(await runFixtureProcess(launch.binary, launch.args), 0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  async function managedFixture(t) {
    const dir = await realpath(await mkdtemp(path.join(tmpdir(), "managed-worktree-unit-")));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const primary = path.join(dir, "main");
    const cacheRoot = path.join(dir, "cache");
    await Promise.all([mkdir(path.join(primary, "src/main/java/demo"), { recursive: true }), mkdir(cacheRoot, { mode: 0o700 })]);
    const gitEnv = {
      PATH: process.env.PATH,
      HOME: dir,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "fixture",
      GIT_AUTHOR_EMAIL: "fixture@example.invalid",
      GIT_COMMITTER_NAME: "fixture",
      GIT_COMMITTER_EMAIL: "fixture@example.invalid",
      XDG_CONFIG_HOME: dir
    };
    const git = async (cwd, ...args) => (await run("git", args, { cwd, env: gitEnv, timeout: 15_000 })).stdout.trim();
    await writeFile(path.join(primary, "src/main/java/demo/A.java"), "package demo; public class A {}\n");
    await git(primary, "init", "-q", "-b", "main");
    await git(primary, "add", ".");
    await git(primary, "commit", "-qm", "base");
    const tree = await git(primary, "rev-parse", "HEAD^{tree}");
    const token = "a".repeat(64);
    const ticket = "b".repeat(64);
    let handler = async () => ({ accepted: false, reason: "no-verified-base" });
    const server = createServer((req, res) => {
      let raw = "";
      req.setEncoding("utf8");
      req.on("data", chunk => { raw += chunk; });
      req.on("end", async () => {
        const body = JSON.parse(raw);
        const reply = await handler(body);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(reply));
      });
    });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    const { port } = server.address();
    const endpointFile = path.join(cacheRoot, "owner-endpoint.json");
    const writeEndpoint = async (data = { url: `http://127.0.0.1:${port}/mcp`, worktreeToken: token }) => {
      await writeFile(endpointFile, JSON.stringify(data), { mode: 0o600 });
    };
    await writeEndpoint();
    const nativeBin = path.join(dir, "fake-native.mjs");
    await writeFile(nativeBin, `#!${process.execPath}
import { renameSync, writeFileSync } from "node:fs";
import path from "node:path";
const [cmd, a, b] = process.argv.slice(2);
if (cmd === "capability") {
  if (process.env.FAKE_NATIVE_CAP_FAIL === "1") process.exit(1);
  if (process.env.FAKE_NATIVE_NO_APFS === "1") {
    console.log(JSON.stringify({ apfs: false, exchangeCheckout: false }));
    process.exit(0);
  }
  console.log(JSON.stringify({ apfs: true, exchangeCheckout: true }));
  process.exit(0);
}
if (cmd === "exchange-checkout") {
  if (process.env.FAKE_NATIVE_EXCHANGE_FAIL === "1") process.exit(1);
  const tmp = a + ".swap-" + process.pid;
  renameSync(a, tmp);
  renameSync(b, a);
  renameSync(tmp, b);
  process.exit(0);
}
process.exit(1);
`, { mode: 0o755 });
    const adapter = path.join(import.meta.dirname, "managed-java-worktree.mjs");
    const prepareStage = async () => {
      const stageDir = await mkdtemp(path.join(cacheRoot, "checkout-stage-"));
      await mkdir(path.join(stageDir, "checkout"), { recursive: true });
      await cp(path.join(primary, "src"), path.join(stageDir, "checkout/src"), { recursive: true });
      await copyFile(path.join(primary, ".git/index"), path.join(stageDir, "index"));
      return stageDir;
    };
    const invoke = (args, { cwd = primary, env = {} } = {}) => run(process.execPath, [adapter, ...args], {
      cwd,
      timeout: 15_000,
      env: {
        ...gitEnv,
        JAVA_LSP_CACHE_BASE: cacheRoot,
        JAVA_LSP_WORKTREE_TRACE: "1",
        JAVA_LSP_ISOLATED_VALIDATION: "1",
        JAVA_LSP_TEST_NATIVE_BIN: nativeBin,
        ...env
      }
    });
    return {
      dir, primary, cacheRoot, tree, ticket, git, gitEnv, writeEndpoint, prepareStage, invoke,
      setHandler(fn) { handler = fn; }
    };
  }

  test("prepare() emits a distinct stderr trace line on all 9 preflight fallback branches", async t => {
    const f = await managedFixture(t);
    const seen = new Set();
    const expectFallback = async (args, expectedReason, opts = {}) => {
      const result = await f.invoke(args, opts);
      assert.equal(result.stdout, "fallback\n");
      const lines = result.stderr.trim().split("\n");
      assert.ok(lines.includes(`[java-worktree] ${expectedReason}`), `expected ${expectedReason} in ${result.stderr}`);
      assert.equal(seen.has(expectedReason), false, `duplicate trace reason: ${expectedReason}`);
      seen.add(expectedReason);
    };

    // 1. unsupported-arguments
    await expectFallback(["worktree", path.join(f.dir, "t1"), "HEAD"], "unsupported-arguments");
    // 2. invalid-destination-or-ref
    await expectFallback(["worktree", "-b", "b2", "-bad-dest", "HEAD"], "invalid-destination-or-ref");
    // 3. owner-endpoint-unavailable
    await f.writeEndpoint({ url: "bad", worktreeToken: "bad" });
    await expectFallback(["worktree", "-b", "b3", path.join(f.dir, "t3"), "HEAD"], "owner-endpoint-unavailable");
    await f.writeEndpoint();
    // 4. not-primary-worktree
    const nonGit = path.join(f.dir, "not-a-repo");
    await mkdir(nonGit);
    await expectFallback(["worktree", "-b", "b4", path.join(f.dir, "t4"), "HEAD"], "not-primary-worktree", { cwd: nonGit });
    // 5. ineligible-target-path
    const existing = path.join(f.dir, "already-exists");
    await mkdir(existing);
    await expectFallback(["worktree", "-b", "b5", existing, "HEAD"], "ineligible-target-path");
    // 6. native-capability-probe-failed
    await expectFallback(["worktree", "-b", "b6", path.join(f.dir, "t6"), "HEAD"], "native-capability-probe-failed", {
      env: { FAKE_NATIVE_CAP_FAIL: "1" }
    });
    // 7. unsupported-filesystem
    await expectFallback(["worktree", "-b", "b7", path.join(f.dir, "t7"), "HEAD"], "unsupported-filesystem", {
      env: { FAKE_NATIVE_NO_APFS: "1" }
    });
    // 8. daemon decline reason
    f.setHandler(async () => ({ accepted: false, reason: "no-verified-base" }));
    await expectFallback(["worktree", "-b", "b8", path.join(f.dir, "t8"), "HEAD"], "no-verified-base");
    // 9. invalid-prepare-response
    f.setHandler(async () => ({ accepted: true, ticket: "short", directory: "/bad/dir", tree: "bad" }));
    await expectFallback(["worktree", "-b", "b9", path.join(f.dir, "t9"), "HEAD"], "invalid-prepare-response");

    assert.equal(seen.size, 9);
  });

  test("managed worktrees named index or checkout succeed without reserved-slot", async t => {
    const f = await managedFixture(t);
    f.setHandler(async body => {
      if (body.operation === "prepare") {
        return { accepted: true, ticket: f.ticket, directory: await f.prepareStage(), tree: f.tree, checked: 1 };
      }
      if (body.operation === "arm") return { accepted: true, reason: "armed" };
      if (body.operation === "claim") return { accepted: true, reason: "watching" };
      return { accepted: false, reason: "abandoned" };
    });

    for (const name of ["index", "checkout"]) {
      const target = path.join(f.dir, name);
      const result = await f.invoke(["worktree", "-b", `branch-${name}`, target, "HEAD"]);
      assert.equal(result.stdout, "");
      assert.match(result.stderr, /\[java-worktree\] watching/);
      assert.equal(await f.git(target, "status", "--porcelain"), "");
      assert.equal(await f.git(target, "branch", "--show-current"), `branch-${name}`);
    }
    assert.deepEqual((await readdir(f.dir)).filter(name => name.startsWith(".java-worktree-")), []);
  });

  test("post-registration failures print plain-language explanations and git worktree list --porcelain guidance", async t => {
    const f = await managedFixture(t);
    const realGit = (await run("which", ["git"])).stdout.trim();
    const binDir = path.join(f.dir, "git-shim");
    await mkdir(binDir);
    const shimGit = path.join(binDir, "git");
    await writeFile(shimGit, `#!/usr/bin/env bash
set -e
if [[ "$FAKE_GIT_MODE" == "checkout-changed" && "$1" == "-C" && "$3" == "rev-parse" && "$4" == "HEAD" ]]; then
  echo "0000000000000000000000000000000000000000"
  exit 0
fi
if [[ "$FAKE_GIT_MODE" == "unexpected-registration" && "$1" == "-C" && "$3" == "rev-parse" && "$4" == "--absolute-git-dir" ]]; then
  echo "/tmp/unexpected-git-dir"
  exit 0
fi
if [[ "$FAKE_GIT_MODE" == "tree-or-destination-changed" && "$1" == "-C" && "$3" == "write-tree" ]]; then
  echo "1111111111111111111111111111111111111111"
  exit 0
fi
if [[ "$FAKE_GIT_MODE" == "destination-identity-changed" && "$1" == "worktree" && "$2" == "move" ]]; then
  "${realGit}" "$@"
  target="$5"
  moved="\${target}.moved-away"
  mv "$target" "$moved"
  mkdir "$target"
  exit 0
fi
exec "${realGit}" "$@"
`, { mode: 0o755 });

    const cases = [
      {
        name: "case-checkout-changed",
        token: "checkout-changed",
        explanation: /HEAD or Git checkout policy changed/,
        env: { PATH: `${binDir}${path.delimiter}${process.env.PATH}`, FAKE_GIT_MODE: "checkout-changed" }
      },
      {
        name: "case-unexpected-registration",
        token: "unexpected-registration",
        explanation: /outside the expected repository worktrees directory/,
        env: { PATH: `${binDir}${path.delimiter}${process.env.PATH}`, FAKE_GIT_MODE: "unexpected-registration" }
      },
      {
        name: "case-exchange-failed",
        token: "checkout-exchange-failed",
        explanation: /Failed to swap the staged APFS clone/,
        env: { FAKE_NATIVE_EXCHANGE_FAIL: "1" }
      },
      {
        name: "case-tree-changed",
        token: "tree-or-destination-changed",
        explanation: /tree, HEAD, or destination path changed/,
        env: { PATH: `${binDir}${path.delimiter}${process.env.PATH}`, FAKE_GIT_MODE: "tree-or-destination-changed" }
      },
      {
        name: "case-destination-occupied",
        token: "destination-occupied",
        explanation: /target destination path already exists/,
        onArm: async target => { await mkdir(target); }
      },
      {
        name: "case-identity-changed",
        token: "destination-identity-changed",
        explanation: /no longer matches the expected checkout identity/,
        env: { PATH: `${binDir}${path.delimiter}${process.env.PATH}`, FAKE_GIT_MODE: "destination-identity-changed" }
      }
    ];

    for (const c of cases) {
      const target = path.join(f.dir, c.name);
      f.setHandler(async body => {
        if (body.operation === "prepare") {
          return { accepted: true, ticket: f.ticket, directory: await f.prepareStage(), tree: f.tree, checked: 0 };
        }
        if (body.operation === "arm") {
          if (c.onArm) await c.onArm(target);
          return { accepted: true, reason: "armed" };
        }
        return { accepted: false, reason: "abandoned" };
      });

      await assert.rejects(
        f.invoke(["worktree", "-b", c.name, target, "HEAD"], { env: c.env }),
        error => {
          assert.equal(error.stdout, "");
          assert.match(error.stderr, new RegExp(`\\(${c.token}\\)`));
          assert.match(error.stderr, c.explanation);
          assert.match(error.stderr, /git worktree list --porcelain/);
          return true;
        }
      );
    }
  });
}
