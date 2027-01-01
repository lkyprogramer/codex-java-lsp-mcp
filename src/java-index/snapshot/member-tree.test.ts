import assert from "node:assert/strict";
import test from "node:test";
import { captureIdentity } from "../../index-builder/capture-census.js";
import { DELTA_INPUT_LIMIT } from "../../index-builder/build-scheduler.js";
import { contentManifestIdOf, type ContentEntry } from "../sql/snapshot-manifest.js";
import { MemberManifest } from "./member-manifest.js";
import { MemberTree } from "./member-tree.js";

function member(path: string, hash = "abc", kind: ContentEntry["kind"] = "java"): ContentEntry {
  return { path, hash, kind };
}

test("versioned Merkle identity preserves exact spelling, kind, contents and order independence", () => {
  const root = (...rows: ContentEntry[]) => MemberTree.from(rows).root;
  const names = ["É.java", "E\u0301.java", "é.java", "目录/订单😀.java", "目录/订单\n.java"];
  const rows = names.map(name => member(name));
  assert.equal(root(...rows), root(...rows.slice().reverse()));
  assert.equal(new Set([root(), ...rows.map(row => root(row)), root(member(names[0], "abc", "resource")),
    root(member(names[0], "def"))]).size, names.length + 3);
  assert.notEqual(root(member("a:b", "c")), root(member("a", "b:c")));
});

test("successive edits across a wide directory agree with complete rebuilds and preserve older versions", () => {
  const rows = Array.from({ length: 10_079 }, (_, i) => member("src/目录/成员" + i + ".java"));
  const full = new Map(rows.map(row => [row.path, row]));
  const base = MemberManifest.from(rows);
  const original = base.merkleRoot;
  let current = base;
  for (const n of [1, 10, 100, DELTA_INPUT_LIMIT, DELTA_INPUT_LIMIT + 1]) {
    const edit = MemberManifest.draft(current);
    for (const old of rows.slice(0, n)) {
      const changed = member(old.path, String(n));
      edit.set(changed);
      full.set(old.path, changed);
    }
    const next = edit.finish();
    assert.notEqual(next.merkleRoot, current.merkleRoot);
    assert.equal(next.merkleRoot, MemberTree.from(full.values()).root);
    assert.equal(next.contentManifestId, contentManifestIdOf(full.values()).id);
    assert.equal(base.merkleRoot, original);
    current = next;
  }
});

test("rename, deletion, recreation and revert use only the finished cut", () => {
  const a = member("A.java");
  const b = member("a.java");
  const xml = member("资源.xml", "x", "resource");
  const base = MemberManifest.from([a, xml]);
  const edit = MemberManifest.draft(base);
  edit.delete(a.path);
  edit.set(b);
  edit.delete(xml.path);
  edit.set({ ...xml, hash: "y" });
  edit.set(xml);
  const moved = edit.finish();
  assert.equal(moved.merkleRoot, MemberTree.from([xml, b]).root);
  const revert = MemberManifest.draft(moved);
  revert.delete(b.path);
  revert.set(a);
  assert.equal(revert.finish(), base);
  const clear = MemberManifest.draft(moved);
  clear.delete(b.path);
  clear.delete(xml.path);
  assert.equal(clear.finish().merkleRoot, MemberTree.from([]).root);
  assert.equal(moved.merkleRoot, MemberTree.from([xml, b]).root);
});

test("builder identities include persisted failures and exclude observations without persisted rows", () => {
  const facts = [member("失败.java"), member("a.xml", "x", "resource")];
  const result = captureIdentity([
    { relativePath: "失败.java", kind: "java", state: "failed", contentHash: "abc" },
    { relativePath: "missing.java", kind: "java", state: "failed" },
    { relativePath: "old.xml", kind: "xml", state: "deleted" },
    { relativePath: "a.xml", kind: "xml", state: "indexed", contentHash: "x" }
  ]);
  assert.equal(result.contentManifestId, contentManifestIdOf(facts).id);
  assert.equal(result.merkleRoot, MemberTree.from(facts).root);
});

test("one more edit at the compaction limit preserves the incremental tree", t => {
  const draft = MemberManifest.draft(MemberManifest.from([]));
  for (let i = 0; i < DELTA_INPUT_LIMIT; i++) draft.set(member(i + ".java"));
  const base = draft.finish();
  const next = MemberManifest.draft(base);
  next.set(member("extra.java"));
  const rebuilds = t.mock.method(MemberTree, "from");
  const compact = next.finish();
  assert.equal(rebuilds.mock.callCount(), 0);
  assert.equal(compact.merkleRoot, MemberTree.from(compact.values()).root);
});
