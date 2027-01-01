// Isolated, destructive *only* inside a newly allocated fixture. Never accepts a repository path.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, closeSync, mkdirSync, mkdtempSync, openSync, readSync,
  realpathSync, unlinkSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { userInfo } from "node:os";
import path from "node:path";
import { runSqlColdBuild } from "../../dist/index-builder/cold-build.js";
import { openIndexDb, close } from "../../dist/java-index/sql/driver.js";
import { ensureSchema } from "../../dist/java-index/sql/schema.js";
import { contentManifestId } from "../../dist/java-index/sql/snapshot-manifest.js";
import { SnapshotStore } from "../../dist/java-index/snapshot/snapshot-store.js";
import { readSnapshotContent, sealWorkerUsage, SEAL_WORKER_LIMIT } from "../../dist/java-index/snapshot/seal.js";
import { FULL_HASH_INTERVAL_MS, WorkspaceTracker, nativeTrackerSource } from "../../dist/java-index/snapshot/workspace-tracker.js";
import { assertOwnerLock, ownerCacheRoot, ownerLaunchArguments } from "../../dist/mac-platform/owner-lock.js";
import { MAC_WORK_ROOT } from "../ilv2-mac-contracts.mjs";
import { acquireFixtureSlot } from "../ilv2-mac-fixture-quota.mjs";
import { createFamily, head, mutations } from "./fixtures.mjs";
import { checkScan, independentScan, inspect, predict, score } from "./compare.mjs";

const cases = ["one-byte", "partial-write", "truncate", "atomic-replace", "rename", "untracked",
  "case-rename", "symlink", "xml-edit", "checkout-filter", "branch-change", "other-commit-same-content"];
const pairs = 30;

function json(file, value) {
  writeFileSync(file, JSON.stringify(value, null, 2) + "\n", { flag: "wx", mode: 0o600 });
}

function compileProbe(output) {
  const probe = path.join(output, "clone-attributes");
  execFileSync("/usr/bin/xcrun", ["clang", "-std=c11", "-Wall", "-Wextra", "-Werror", "-O2",
    path.join(import.meta.dirname, "clone-attributes.c"), "-o", probe], { timeout: 60_000 });
  return probe;
}

async function fullRound(root, snapshot, store) {
  const tracker = await WorkspaceTracker.start({ canonicalRoot: root, source: nativeTrackerSource(root) });
  try {
    const started = performance.now();
    const round = await tracker.dispatch({ bindingVersion: 0 });
    assert.equal(round.mode, "full-hash");
    assert.equal(sealWorkerUsage().active, 0);
    assert(SEAL_WORKER_LIMIT >= 2);
    const beforeVerify = performance.now();
    const verification = await tracker.verify(round, snapshot && {
      entries: snapshot.entries, buildKey: snapshot.manifest.buildKey
    });
    const ended = performance.now();
    assert(verification.hashed >= 1024, "exercise the parallel full census");
    const timings = { verifyMs: ended - beforeVerify, roundMs: ended - started };
    if (!store) return { verification, timings };
    store.track(tracker.workspaceId, tracker.trackedState());
    const job = await store.createJob({ workspaceId: tracker.workspaceId, captureId: round.captureId });
    const db = openIndexDb(job.dbPath);
    try {
      ensureSchema(db);
      await runSqlColdBuild({ repoRoot: root, db, generation: round.workspaceGeneration });
      assert.equal(contentManifestId(db).id, verification.contentManifestId);
    } finally {
      close(db);
    }
    const binding = await store.publish(tracker.planFor(verification), job);
    tracker.complete(round, binding);
    return { verification, timings, binding };
  } finally {
    await tracker.stop();
  }
}

async function sealBaseline(root, probe, output) {
  const { store } = await SnapshotStore.open(path.join(output, "cache"), { assertOwner: assertOwnerLock });
  const metadata = inspect(probe, root);
  const { verification, binding } = await fullRound(root, undefined, store);
  const snapshot = await readSnapshotContent(store.layout, binding.snapshotId);
  const scan = independentScan(root);
  checkScan(verification, scan);
  checkScan({ entries: snapshot.entries, hashed: snapshot.entries.size,
    contentManifestId: snapshot.manifest.contentManifestId }, scan);
  assert.equal(snapshot.manifest.buildKey, verification.round.buildKey);
  assert.equal(metadata.observations.size, scan.files.size);
  const files = [...scan.files.values()].map(row => ({ ...row, attributes: metadata.observations.get(row.path) }));
  json(path.join(output, "baseline.json"), { manifest: snapshot.manifest, files, bytes: scan.bytes,
    probeMs: metadata.probeMs, metadataMs: metadata.metadataMs, git: await head(root) });
  return { ...snapshot, attributes: metadata.observations };
}

function cloneOver(from, destination) {
  unlinkSync(destination);
  execFileSync("/bin/cp", ["-c", from, destination], { timeout: 5000 });
}

function editByte(file, byteOffset = 4096) {
  const fd = openSync(file, "r+");
  try {
    const byte = Buffer.alloc(1);
    assert.equal(readSync(fd, byte, 0, 1, byteOffset), 1);
    byte[0] ^= 1;
    assert.equal(writeSync(fd, byte, 0, 1, byteOffset), 1);
  } finally {
    closeSync(fd);
  }
}

function observationsFor(probe, root, missing) {
  const metadata = inspect(probe, root);
  if (missing) {
    for (const [file, item] of metadata.observations) {
      metadata.observations.set(file, { ...item, cloneId: null, refCount: null });
    }
  }
  return metadata;
}

async function sample(context, test) {
  const { snapshot, output, probe } = context;
  const { name, root, files = [], baseline, missing, intervene, live, beforeMutation } = test;
  const commit = await head(root);
  let metadata, hits, liveHits, originalHits, shared, observationMs = 0;
  if (!baseline) {
    const started = performance.now();
    metadata = observationsFor(probe, root, missing);
    hits = predict(snapshot, metadata.observations);
    observationMs = performance.now() - started;
    if (test.detail) {
      originalHits = predict(context.atSeal, metadata.observations);
      shared = new Set([...metadata.observations].filter(([file, a]) =>
        a.apfs && a.refCount > 1 && snapshot.entries.has(file)).map(([file]) => file));
    }
    if (live) liveHits = predict({ ...snapshot, attributes: live.observations }, metadata.observations);
    // Freeze the predictions before reading any target source bytes.
    if (intervene) intervene(hits);
  }
  const { verification, timings } = await fullRound(root, snapshot);
  const scan = independentScan(root);
  checkScan(verification, scan);
  const removed = [...snapshot.entries.keys()].filter(file => !scan.files.has(file));
  const changed = [...scan.files].filter(([file, row]) => snapshot.entries.get(file)?.hash !== row.hash).map(([file]) => file);
  const result = {
    name, commit, manifestId: scan.id, matchesSnapshot: scan.id === snapshot.manifest.contentManifestId,
    buildMatches: verification.round.buildKey === snapshot.manifest.buildKey,
    members: scan.files.size, hashed: verification.hashed, logicalSourceBytes: scan.bytes,
    removed, changed, beforeMutation, ...timings, probeMs: metadata?.probeMs ?? 0, metadataMs: metadata?.metadataMs ?? 0,
    observationMs, totalMs: observationMs + timings.roundMs
  };
  if (metadata) {
    const attrs = metadata.observations;
    result.unavailable = [...attrs.values()].filter(a => !a.apfs || a.errno !== null || a.cloneId === null || a.refCount === null).length;
    result.byIdentity = score(snapshot.entries, hits, scan);
    if (liveHits) result.byLiveSource = score(snapshot.entries, liveHits, scan);
    if (test.detail) {
      result.byCountOnly = score(snapshot.entries, shared, scan);
      result.bySealIdentity = score(snapshot.entries, originalHits, scan);
      const after = intervene ? inspect(probe, root).observations : undefined;
      result.focus = files.map(file => ({ file, atSeal: context.atSeal.attributes.get(file),
        before: snapshot.attributes.get(file), sampled: attrs.get(file),
        after: after?.get(file),
        liveDonor: live?.observations.get(file), predicted: hits.has(file),
        sealedHash: snapshot.entries.get(file)?.hash, actualHash: scan.files.get(file)?.hash }));
      const evidence = [...scan.files.values()].map(row => ({
        ...row, attributes: attrs.get(row.path), predicted: hits.has(row.path)
      }));
      json(path.join(output, name + ".json"), evidence);
    }
  }
  appendFileSync(path.join(output, "samples.jsonl"), JSON.stringify(result) + "\n", { mode: 0o600 });
  return result;
}

async function exercise(context, family) {
  const { main, twig, native, large, commit } = family;
  const rows = [];
  const check = async spec => {
    const row = await sample(context, { detail: true, ...spec });
    rows.push(row);
    console.log(row.name, row.members, row.byIdentity.predicted, row.byIdentity.falsePositives);
    return row;
  };
  const initial = await check({ name: family.method === "twig" ? "clean-twig" : "clean-git-fallback",
    root: twig, files: [large] });
  const control = await check({ name: "native-git", root: native, files: [large] });
  assert(initial.matchesSnapshot && control.matchesSnapshot && initial.commit === commit && control.commit === commit);
  const unavailable = await check({ name: "missing-attributes", root: twig, missing: true });
  assert.equal(unavailable.byIdentity.predicted, 0);
  assert(unavailable.matchesSnapshot);
  let index = 0;
  for await (const spec of mutations(family)) {
    assert.equal(spec.name, cases[index++]);
    if (spec.mutate) {
      const before = inspect(context.probe, twig).observations;
      assert(predict(context.snapshot, before).has(large), "truncate requires an intact clone");
      spec.beforeMutation = before.get(large);
      await spec.mutate();
    }
    const row = await check(spec);
    const equal = ["symlink", "other-commit-same-content"].includes(spec.name);
    assert.equal(row.matchesSnapshot, equal, spec.name);
    const branch = ["branch-change", "other-commit-same-content"].includes(spec.name);
    assert.equal(row.commit !== commit, branch, spec.name);
    if (!equal) assert.deepEqual([...row.changed, ...row.removed].sort(), [...spec.files].sort(), spec.name);
    if (spec.name === "symlink") {
      const link = path.join(twig, spec.files[0]);
      const record = JSON.parse(execFileSync(context.probe, [], { input: link + "\0", encoding: "utf8" }));
      assert.equal(record.cloneId, null);
      assert(record.errno !== null);
    }
  }
  assert.equal(index, cases.length);

  // Two distinct limits: a sampled tree can change, and today's donor can
  // differ from the historical snapshot even when it is a pure clone now.
  const donor = path.join(main, large);
  const target = path.join(twig, large);
  cloneOver(donor, target);
  const race = await check({ name: "edit-after-probe", root: twig, files: [large],
    intervene(hits) {
      assert(hits.has(large), "race requires a positive prediction");
      editByte(target);
    }
  });
  assert(race.changed.includes(large) && race.byIdentity.wrongPaths.includes(large));
  editByte(donor, 8192);
  const dirty = await check({ name: "same-head-different-edits", root: twig, files: [large] });
  dirty.donorCommit = await head(main);
  dirty.donorHash = independentScan(main).files.get(large).hash;
  assert(dirty.commit === commit && dirty.donorCommit === commit);
  assert.equal(new Set([dirty.donorHash, dirty.focus[0].actualHash, dirty.focus[0].sealedHash]).size, 3);
  cloneOver(donor, target);
  const drift = await check({ name: "donor-after-seal", root: twig, files: [large],
    live: inspect(context.probe, main) });
  assert(drift.changed.includes(large) && drift.byLiveSource.wrongPaths.includes(large));
  return rows;
}

function stats(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const at = quantile => sorted[Math.ceil(quantile * sorted.length) - 1];
  return { n: sorted.length, p50: at(0.5), p95: at(0.95), max: sorted.at(-1) };
}

async function measure(context, root) {
  const results = { full: [], shadow: [] };
  for (let i = 0; i < pairs; i++) {
    for (const arm of i % 2 ? ["shadow", "full"] : ["full", "shadow"]) {
      const row = await sample(context, { root, name: arm + "-" + i, baseline: arm === "full" });
      assert(row.matchesSnapshot && row.buildMatches);
      if (row.byIdentity) assert.equal(row.byIdentity.falsePositives, 0);
      results[arm].push(row);
    }
  }
  const keys = ["verifyMs", "roundMs", "probeMs", "metadataMs", "observationMs", "totalMs", "logicalSourceBytes"];
  return Object.fromEntries(Object.entries(results).map(([arm, rows]) =>
    [arm, Object.fromEntries(keys.map(k => [k, stats(rows.map(row => row[k]))]))]));
}

async function run() {
  assert.equal(process.env.JAVA_LSP_ISOLATED_VALIDATION, "1", "isolated validation only");
  assert.equal(process.platform, "darwin");
  assert.equal(FULL_HASH_INTERVAL_MS, 600_000);
  assert(process.argv.length === 3 && path.isAbsolute(process.argv[2]), "use a fresh absolute output directory");
  if (!ownerCacheRoot()) {
    mkdirSync(process.argv[2], { mode: 0o700 });
    const output = realpathSync(process.argv[2]);
    const cache = path.join(output, "cache");
    mkdirSync(cache, { mode: 0o700 });
    const launch = await ownerLaunchArguments(cache, import.meta.filename, [output]);
    execFileSync(launch.binary, launch.args, { stdio: "inherit", timeout: 600_000 });
    return;
  }
  const output = realpathSync(process.argv[2]);
  assert.equal(ownerCacheRoot(), path.join(output, "cache"));
  assertOwnerLock();
  const slot = await acquireFixtureSlot(MAC_WORK_ROOT);
  try {
    await experiment(output);
  } finally {
    await slot.release();
  }
}

async function experiment(output) {
  const probe = compileProbe(output);
  const parent = realpathSync(path.join(userInfo().homedir, ".codex/worktrees"));
  const base = mkdtempSync(path.join(parent, "s5c-apfs-"));
  let report;
  try {
    const family = await createFamily(base, main => sealBaseline(main, probe, output));
    console.log("Checkout", family.method, family.commit);
    // The real snapshot predates checkout. Also test a second, more optimistic
    // observation with known matching donor bytes after the clone was made.
    const atSeal = family.snapshot;
    const donor = inspect(probe, family.main);
    checkScan({ entries: atSeal.entries, hashed: atSeal.entries.size,
      contentManifestId: atSeal.manifest.contentManifestId }, independentScan(family.main));
    const snapshot = { ...atSeal, attributes: donor.observations };
    json(path.join(output, "donor-after-checkout.json"), Object.fromEntries(snapshot.attributes));
    const context = { output, probe, snapshot, atSeal };
    const timing = await measure(context, family.twig);
    const scenarios = await exercise(context, family);
    const wrong = key => scenarios.filter(row => row[key]?.falsePositives > 0).map(row => row.name);
    const falseMatches = Object.fromEntries(["bySealIdentity", "byIdentity", "byCountOnly", "byLiveSource"]
      .map(key => [key, wrong(key)]));
    const actualSourceBytesSaved = timing.full.logicalSourceBytes.p50 - timing.shadow.logicalSourceBytes.p50;
    const goals = {
      independentScansMatch: true, noFalseReuse: Object.values(falseMatches).every(names => !names.length),
      safetyProven: false, bytesReduced90Percent: actualSourceBytesSaved >= timing.full.logicalSourceBytes.p50 * 0.9,
      lowerP95: timing.shadow.totalMs.p95 < timing.full.totalMs.p95
    };
    report = { schema: "s5c-shadow/v1", method: family.method, manifest: snapshot.manifest,
      donorProbeMs: donor.probeMs, donorMetadataMs: donor.metadataMs, timing, scenarios,
      fullHashIntervalMs: FULL_HASH_INTERVAL_MS, pairs, skipReadsEnabled: false, actualSourceBytesSaved,
      falseMatches, goals, decision: "KEEP_FULL_HASH", optimizationTargetMet: Object.values(goals).every(Boolean) };
  } finally {
    rmSync(base, { force: true, recursive: true });
  }
  json(path.join(output, "summary.json"), report);
  console.log(report.decision, report.timing);
}

await run();
