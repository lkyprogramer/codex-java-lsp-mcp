import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { AliasRegistry } from "./alias-registry.js";
import type { LeasePurpose } from "./java-index/snapshot/snapshot-store.js";
import { WorkspaceTracker } from "./java-index/snapshot/workspace-tracker.js";
import { createGitWorktreeFamily } from "./test-support/git-worktree.test.js";
import { checkoutPolicy, gitRead } from "./worktree-checkout.js";
import { CheckoutAuthority, checkoutRequest } from "./worktree-inheritance.js";
import type { WorktreeCheckoutEvent } from "./worktree-prewarm-telemetry.js";
import { TwigSession } from "./worktree-receipt.js";

test("checkout control messages never nominate a path, a snapshot, or a caller's list of edits", () => {
  const valid = { operation: "prepare", familyHash: "a".repeat(12), commit: "b".repeat(40), policy: "c".repeat(64) };
  assert.ok(checkoutRequest.safeParse(valid).success);
  for (const invalid of [{ root: "/tmp" }, { snapshotId: "ours" }, { edits: [] }, { commit: "HEAD" }, { familyHash: "" }]) {
    assert.equal(checkoutRequest.safeParse({ ...valid, ...invalid }).success, false);
  }
  assert.equal(checkoutRequest.safeParse({ operation: "abandon", ticket: "a".repeat(65) }).success, false);
  const ticket = "a".repeat(64);
  const notice = { familyHash: "a".repeat(12), slot: "wt-1", workspaceId: "w-" + "b".repeat(40) };
  for (const operation of ["arm", "claim"] as const) {
    assert.ok(checkoutRequest.safeParse({ operation, ticket, notice }).success);
    assert.equal(checkoutRequest.safeParse({ operation, ticket, notice, extra: true }).success, false);
    assert.equal(checkoutRequest.safeParse({ operation, ticket, notice: { ...notice, extra: true } }).success, false);
  }
  assert.ok(checkoutRequest.safeParse({ operation: "abandon", ticket }).success);
  assert.equal(checkoutRequest.safeParse({ operation: "abandon", ticket, extra: true }).success, false);
});

test("private clone matches the donor census and refuses same-size writes, additional files and modified templates", async t => {
  const { primary } = await createGitWorktreeFamily();
  const base = path.dirname(primary);
  t.after(() => rm(base, { recursive: true, force: true }));
  const source = async () => ({ epoch: "origin", fence: async () => {}, stop: async () => {}, closed: new Promise<void>(() => {}) });
  const tracker = await WorkspaceTracker.start({ canonicalRoot: primary, source });
  const round = await tracker.dispatch({ bindingVersion: 0 });
  const capture = await tracker.verify(round);
  const original = { entries: capture.entries, snapshotId: "baseline", buildKey: round.buildKey, contentManifestId: capture.contentManifestId };
  const session = new TwigSession();
  const tree = await gitRead(primary, "rev-parse", "HEAD^{tree}");
  const first = await mkdtemp(path.join(base, "stage-"));
  const env = process.env;
  try {
    process.env = { ...env, JAVA_LSP_ISOLATED_VALIDATION: "1", TEST_TWIG: path.join(base, "absent") };
    await assert.rejects(session.prepare(base, first, primary, tree, original), { code: "ENOENT" });
  } finally {
    process.env = env;
  }
  const template = await session.prepare(base, first, primary, tree, original);
  assert.equal(template.checked, 2);
  const file = "src/main/java/demo/A.java";
  const body = await readFile(path.join(primary, file), "utf8");
  const changed = body.replace("class A", "class B");
  assert.notEqual(body, changed);
  for (const edit of [file, "src/main/java/ignored.java"]) {
    const dir = await mkdtemp(path.join(base, "stage-"));
    const { matches, checked } = await session.prepare(base, dir, primary, tree, original);
    assert.equal(checked, 0);
    const root = path.join(dir, "checkout");
    await writeFile(path.join(root, ".git"), "registration");
    assert.ok(await matches(root));
    await writeFile(path.join(root, edit), changed);
    assert.equal(await matches(root), false);
    assert.equal(await readFile(path.join(primary, file), "utf8"), body);
  }
  await writeFile(path.join(primary, file), changed);
  await gitRead(primary, "commit", "-qm", "move forward", "--", file);
  const next = await WorkspaceTracker.start({ canonicalRoot: primary, source });
  const advanced = await next.verify(await next.dispatch({ bindingVersion: 0 }));
  const second = await mkdtemp(path.join(base, "next-"));
  const refreshed = await session.prepare(base, second, primary,
    await gitRead(primary, "rev-parse", "HEAD^{tree}"), { ...original, entries: advanced.entries,
      contentManifestId: advanced.contentManifestId });
  assert.equal(refreshed.checked, 1);
  assert.equal(await readFile(path.join(second, "checkout", file), "utf8"), changed);
  assert.equal(await readFile(path.join(first, "checkout", file), "utf8"), body);
  await next.stop();
  await writeFile(path.join(first, "checkout", file), changed);
  assert.equal(await template.matches(path.join(first, "checkout")), false);
  const cache = (await readdir(base)).find(name => name.startsWith("twig-session-"));
  assert.ok(cache);
  await writeFile(path.join(base, cache, "current/data", file), body);
  await assert.rejects(session.prepare(base, await mkdtemp(path.join(base, "stage-")), primary, tree, original));
  const retry = await session.prepare(base, await mkdtemp(path.join(base, "retry-")), primary, tree, original);
  assert.equal(retry.checked, 2);
  assert.equal(retry.view?.snapshotId, original.snapshotId);
  await session.close();
  await gitRead(primary, "config", "core.autocrlf", "true");
  await assert.rejects(checkoutPolicy(primary, path.join(primary, ".git")));
  await tracker.stop();
});

test("network-only Git environment preserves checkout identity and mixed overrides decline", async t => {
  const { primary } = await createGitWorktreeFamily();
  t.after(() => rm(path.dirname(primary), { recursive: true, force: true }));
  const common = path.join(primary, ".git");
  const previous = process.env;
  try {
    process.env = { ...previous };
    delete process.env.GIT_CONFIG_COUNT;
    const policy = await checkoutPolicy(primary, common);
    Object.assign(process.env, {
      GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_0: "http.https://example.org/.followRedirects", GIT_CONFIG_VALUE_0: "false",
      GIT_CONFIG_KEY_1: "credential.https://example.org/.useHttpPath", GIT_CONFIG_VALUE_1: "true"
    });
    assert.equal(await checkoutPolicy(primary, common), policy);
    for (const key of ["core.autocrlf", "include.path", "filter.foo.smudge", "core.hooksPath"]) {
      process.env.GIT_CONFIG_KEY_1 = key;
      await assert.rejects(checkoutPolicy(primary, common), /overridden-git-context/);
    }
  } finally { process.env = previous; }
});

test("templates read the committed tree despite dirty, staged, missing and untracked donor files", async t => {
  const { primary } = await createGitWorktreeFamily();
  const base = path.dirname(primary);
  t.after(() => rm(base, { recursive: true, force: true }));
  const doc = "说明 文件.md";
  await writeFile(path.join(primary, doc), "committed\n");
  await gitRead(primary, "add", "--", doc);
  await gitRead(primary, "commit", "-qm", "add doc");
  const tree = await gitRead(primary, "rev-parse", "HEAD^{tree}");
  const source = async () => ({ epoch: "test", fence: async () => {}, stop: async () => {}, closed: new Promise<void>(() => {}) });
  const tracker = await WorkspaceTracker.start({ canonicalRoot: primary, source });
  t.after(() => tracker.stop());
  const round = await tracker.dispatch({ bindingVersion: 0 });
  const capture = await tracker.verify(round);
  const view = { entries: capture.entries, snapshotId: "base", buildKey: round.buildKey, contentManifestId: capture.contentManifestId };
  await writeFile(path.join(primary, doc), "staged\n");
  await gitRead(primary, "add", "--", doc);
  await writeFile(path.join(primary, doc), "dirty\r\n");
  await rm(path.join(primary, "pom.xml"));
  await writeFile(path.join(primary, "local.txt"), "private");
  const index = path.join(primary, ".git/index");
  const before = await readFile(index);
  const session = new TwigSession();
  const durable = path.join(base, "provider");
  await session.restore(durable);
  const dir = await mkdtemp(path.join(base, "tree-"));
  await session.prepare(base, dir, primary, tree, view);
  const root = path.join(dir, "checkout");
  assert.equal(await readFile(path.join(root, doc), "utf8"), "committed\n");
  assert.equal(await readFile(path.join(root, "pom.xml"), "utf8"), await gitRead(primary, "show", "HEAD:pom.xml") + "\n");
  await assert.rejects(readFile(path.join(root, "local.txt")), { code: "ENOENT" });
  assert.deepEqual(await readFile(index), before);
  assert.equal(await readFile(path.join(primary, doc), "utf8"), "dirty\r\n");
  const mismatch = await session.prepare(base, await mkdtemp(path.join(base, "bad-")), primary, tree,
    { ...view, snapshotId: "different", buildKey: "different" });
  assert.equal(mismatch.view, undefined);
  assert.equal(mismatch.checked, 0);
  const recovered = await session.prepare(base, await mkdtemp(path.join(base, "ok-")), primary, tree, view);
  assert.equal(recovered.view?.snapshotId, "base");
  assert.equal(recovered.checked, 0);
  await session.close();
  const restarted = new TwigSession();
  await restarted.restore(durable);
  const resumed = await restarted.prepare(base, await mkdtemp(path.join(base, "again-")), primary, tree, view);
  assert.equal(resumed.checked, 0);
  assert.equal(resumed.view?.snapshotId, "base");
  await restarted.close();
  const cache = (await readdir(durable)).find(name => name.startsWith("twig-session-"));
  assert.ok(cache);
  await writeFile(path.join(durable, cache, "current/manifest"), "changed");
  const invalid = new TwigSession();
  await invalid.restore(durable);
  await assert.rejects(invalid.prepare(base, await mkdtemp(path.join(base, "invalid-")), primary, tree, view));
  const rebuilt = await invalid.prepare(base, await mkdtemp(path.join(base, "rebuilt-")), primary, tree, view);
  assert.equal(rebuilt.checked, 3);
  await invalid.close();
  await writeFile(path.join(durable, "receipt.json"), "{");
  const stale = await mkdtemp(path.join(durable, "twig-session-"));
  await writeFile(path.join(stale, "stale"), "old");
  await chmod(stale, 0o500);
  const orphan = new TwigSession();
  try {
    await orphan.restore(durable);
  } finally {
    await chmod(stale, 0o700);
    await rm(stale, { recursive: true });
  }
  assert.deepEqual(await readdir(durable), ["receipt.json"]);
  await orphan.close();
});

test("CheckoutAuthority retries openCache after transient failure and logs/records declined checkouts", async t => {
  const { primary } = await createGitWorktreeFamily();
  const base = path.dirname(primary);
  t.after(() => rm(base, { recursive: true, force: true }));
  const cacheDir = path.join(base, "managed-cache");
  await mkdir(cacheDir, { recursive: true });
  const config = path.join(base, "projects.json");
  await writeFile(config, JSON.stringify({ aliases: [{ id: "main", root: primary }] }));
  const registry = new AliasRegistry(config);
  const { familyHashFromGitFiles } = await import("./worktree-identity.js");
  const familyHash = familyHashFromGitFiles(primary);
  assert.ok(familyHash);
  const commit = await gitRead(primary, "rev-parse", "HEAD");
  const policy = await checkoutPolicy(primary, path.join(primary, ".git"));
  const request = { operation: "prepare" as const, familyHash, commit, policy };

  const released: string[] = [];
  const fakeOwner = {
    store: {
      cacheRoot: cacheDir,
      boundWorkspaces: () => [{
        root: { canonicalRoot: primary, dev: 1n, ino: 1n, volume: "test" },
        snapshotId: "snap-1",
        buildKey: "build-1",
        contentManifestId: "manifest-1"
      }],
      isVerified: (id: string) => id === "snap-1",
      acquire: (snapshotId: string, purpose: LeasePurpose) => ({
        snapshotId,
        purpose,
        dbPath: path.join(cacheDir, "snap-1.db"),
        release: () => { released.push(snapshotId); }
      })
    },
    content: async () => ({
      snapshotId: "snap-1",
      buildKey: "build-1",
      contentManifestId: "manifest-1",
      status: "verified" as const,
      entries: new Map()
    })
  };

  let openAttempts = 0;
  const events: WorktreeCheckoutEvent[] = [];
  const warnings: string[] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => { warnings.push(args.map(String).join(" ")); };
  t.after(() => { console.error = originalError; });

  const authority = new CheckoutAuthority(
    registry,
    {
      openedOwner: async () => fakeOwner,
      prewarmRepo: async () => undefined
    },
    {
      onEvent: event => { events.push(event); },
      openCache: async () => {
        openAttempts += 1;
        if (openAttempts === 1) {
          throw Object.assign(new Error("transient cache init failure"), { code: "EIO" });
        }
        return cacheDir;
      },
      twig: {
        restore: async () => undefined,
        prepare: async (_cache, directory) => {
          await mkdir(path.join(directory, "checkout"), { recursive: true });
          return { matches: async () => true, view: undefined, checked: 0 };
        },
        close: async () => undefined
      }
    }
  );
  t.after(() => authority.close());

  const first = await authority.handle(request);
  assert.deepEqual(first, { accepted: false, reason: "checkout-unavailable" });
  assert.equal(openAttempts, 1);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /managed checkout prepare unavailable: EIO: transient cache init failure/);
  assert.deepEqual(events, [
    { type: "worktree-checkout", operation: "prepare", outcome: "declined", reason: "checkout-unavailable", errorCode: "EIO" }
  ]);

  const second = await authority.handle(request);
  assert.equal(second.accepted, true);
  assert.equal(openAttempts, 2);
  assert.ok("ticket" in second && typeof second.ticket === "string");

  const abandoned = await authority.handle({ operation: "abandon", ticket: second.ticket });
  assert.deepEqual(abandoned, { accepted: false, reason: "abandoned" });
  assert.equal(released.length, 1);
  assert.equal(warnings.length, 1);
  assert.deepEqual(events[1], {
    type: "worktree-checkout",
    operation: "abandon",
    outcome: "declined",
    reason: "abandoned",
    errorCode: undefined
  });
});
