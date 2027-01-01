// Exercise the installed creator, authenticated HTTP protocol, real watcher and snapshot leases.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { userInfo } from "node:os";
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
    await assert.rejects(create("occupied"), error => /destination-occupied/.test(error.stderr));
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
}
