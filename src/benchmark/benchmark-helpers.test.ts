import assert from "node:assert/strict";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { FSEVENT_FLAGS } from "../java-index/snapshot/workspace-tracker.js";
import { injectedSource, isMainModule, percentile, round3, SYNTHETIC_QUERIES } from "./benchmark-helpers.js";

test("percentile returns 0 for empty input and does not mutate unsorted arrays", () => {
  assert.equal(percentile([], 50), 0);
  assert.equal(percentile([], 95), 0);
  assert.equal(percentile([42], 50), 42);
  assert.equal(percentile([42], 99), 42);

  const input = [30, 10, 50, 20, 40];
  const snapshot = [...input];
  assert.equal(percentile(input, 0), 10);
  assert.equal(percentile(input, 50), 30);
  assert.equal(percentile(input, 95), 50);
  assert.equal(percentile(input, 100), 50);
  assert.deepEqual(input, snapshot);
});

test("round3 rounds numbers to three decimal places", () => {
  assert.equal(round3(0), 0);
  assert.equal(round3(1.2344), 1.234);
  assert.equal(round3(1.2345), 1.235);
  assert.equal(round3(-2.3456), -2.346);
});

test("isMainModule compares realpaths against process.argv[1] and falls back to false", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "benchmark-helpers-main-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const target = path.join(dir, "entry.js");
  const alias = path.join(dir, "entry-link.js");
  const other = path.join(dir, "other.js");
  await writeFile(target, "", "utf8");
  await writeFile(other, "", "utf8");
  await symlink(target, alias);

  const originalArgv1 = process.argv[1];
  try {
    process.argv[1] = target;
    assert.equal(isMainModule(target), true);
    assert.equal(isMainModule(alias), true);
    assert.equal(isMainModule(other), false);
    assert.equal(isMainModule(path.join(dir, "missing.js")), false);

    process.argv[1] = "";
    assert.equal(isMainModule(target), false);
  } finally {
    process.argv[1] = originalArgv1;
  }
});

test("injectedSource throws before start and emits FILE_MODIFIED signals after factory starts", async () => {
  const source = injectedSource();
  assert.throws(() => source.emit("/tmp/Before.java"), /tracker source not started/);

  const received: Array<{ flags: number; file: string }> = [];
  const handle = await source.factory((flags, file) => {
    received.push({ flags, file });
  }, () => {});
  assert.match(handle.epoch, /^[0-9a-f]{32}$/);
  await handle.fence(1000);

  source.emit("/tmp/After.java");
  assert.deepEqual(received, [{ flags: 0x1000 | FSEVENT_FLAGS.ItemIsFile, file: "/tmp/After.java" }]);
  await handle.stop(1000);
});

test("SYNTHETIC_QUERIES exposes the four expected benchmark query kinds", () => {
  assert.deepEqual(SYNTHETIC_QUERIES.map(query => query.kind), ["rare-fqn", "common-word", "broad", "fuzzy"]);
});
