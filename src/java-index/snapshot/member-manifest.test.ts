import assert from "node:assert/strict";
import test from "node:test";
import { DELTA_INPUT_LIMIT } from "../../index-builder/build-scheduler.js";
import { contentManifestIdOf } from "../sql/snapshot-manifest.js";
import { MemberManifest } from "./member-manifest.js";

test("overlay compaction keeps the mac3 digest at the delta limit and one past it", () => {
  const empty = MemberManifest.from([]);
  assert.equal(MemberManifest.draft(empty).finish(), empty);
  const all = Array.from({ length: DELTA_INPUT_LIMIT + 1 }, (_, i) =>
    ({ kind: "java" as const, path: "订单" + i + ".java", hash: String(i) }));
  const draft = MemberManifest.draft(empty);
  for (const row of all.slice(1)) draft.set(row);
  const atLimit = draft.finish();
  assert.equal(new Set(atLimit.comparisonPaths(empty)).size, DELTA_INPUT_LIMIT);
  const more = MemberManifest.draft(atLimit);
  more.set(all[0]);
  const compact = more.finish();
  assert.equal(compact.comparisonPaths(empty), undefined);
  assert.equal(compact.size, DELTA_INPUT_LIMIT + 1);
  assert.equal(atLimit.has(all[0].path), false);
  assert.deepEqual(contentManifestIdOf(compact.values()), contentManifestIdOf(all));
  for (const row of all) assert.deepEqual(compact.get(row.path), row);
});
