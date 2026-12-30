import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { WorkspaceTracker } from "./java-index/snapshot/workspace-tracker.js";
import { createGitWorktreeFamily } from "./test-support/git-worktree.test.js";
import { checkoutPolicy, gitRead, trackedFiles } from "./worktree-checkout.js";
import { checkoutRequest } from "./worktree-inheritance.js";
import { certifyTemplate, cloneTemplate } from "./worktree-template.js";

test("checkout control messages never nominate a path, a snapshot, or a caller's list of edits", () => {
  const valid = { operation: "prepare", familyHash: "a".repeat(12), commit: "b".repeat(40), policy: "c".repeat(64) };
  assert.ok(checkoutRequest.safeParse(valid).success);
  for (const invalid of [{ root: "/tmp" }, { snapshotId: "ours" }, { edits: [] }, { commit: "HEAD" }, { familyHash: "" }]) {
    assert.equal(checkoutRequest.safeParse({ ...valid, ...invalid }).success, false);
  }
  assert.equal(checkoutRequest.safeParse({ operation: "abandon", ticket: "a".repeat(65) }).success, false);
});

test("template policy rejects paths which would bypass Git checkout rules or escape the private directory", () => {
  const record = (name: string) => "100644 blob " + "f".repeat(40) + "\t" + name + "\0";
  assert.equal(trackedFiles(record("中文/文件.txt"))[0].name, "中文/文件.txt");
  assert.equal(trackedFiles(record("x".repeat(4094))).length, 1);
  for (const invalid of ["", ".Git/HEAD", "/tmp/a", "../x", "a//b", "src/.gitattributes", ".gitmodules", "x".repeat(4095)]) {
    assert.throws(() => trackedFiles(record(invalid)));
  }
  assert.throws(() => trackedFiles(""));
  assert.throws(() => trackedFiles(record("x").replace("100644", "160000")));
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
  const template = await certifyTemplate(primary, await mkdtemp(path.join(base, "template-")),
    await gitRead(primary, "rev-parse", "HEAD^{tree}"), original);
  const file = "src/main/java/demo/A.java";
  const body = await readFile(path.join(primary, file), "utf8");
  const changed = body.replace("class A", "class B");
  assert.notEqual(body, changed);
  for (const edit of [file, "src/main/java/ignored.java"]) {
    const dir = await mkdtemp(path.join(base, "stage-"));
    const matches = await cloneTemplate(template, dir);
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
  const refreshed = await certifyTemplate(primary, await mkdtemp(path.join(base, "next-")),
    await gitRead(primary, "rev-parse", "HEAD^{tree}"), { ...original, entries: advanced.entries,
      contentManifestId: advanced.contentManifestId }, template);
  assert.equal(refreshed.checked, 1);
  assert.equal(await readFile(path.join(refreshed.root, file), "utf8"), changed);
  assert.equal(await readFile(path.join(template.root, file), "utf8"), body);
  await next.stop();
  await writeFile(path.join(template.root, file), changed);
  await assert.rejects(cloneTemplate(template, await mkdtemp(path.join(base, "stage-"))), /template-changed/);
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
