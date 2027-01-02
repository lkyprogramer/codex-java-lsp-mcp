import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { chmod, cp, mkdir, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { execFileSync, spawn } from "node:child_process";
import { startBuildProcess } from "../../index-builder/build-process.js";
import type { BuildSchedulerEvent } from "../../index-builder/build-scheduler.js";
import type { BuilderJob } from "../../index-builder/incremental.js";
import { close, openImmutableIndexDb } from "../sql/driver.js";
import { logicalDigest } from "../sql/logical-export.js";
import { DeadlineBudget } from "../../runtime/deadline-budget.js";
import { ownerFixture } from "../../test-support/owner-fixture.js";
import { SnapshotContents } from "./seed-content.js";
import { IndexOwner, MAX_SEED_CANDIDATES, type IndexOwnerOptions, type OwnerEvent } from "./index-owner.js";
import { PUBLICATION_HISTORY_FILE, type SnapshotPublication } from "./publication-history.js";
import { readSnapshotContent } from "./seal.js";
import { SeedProbe } from "./seed-digest.js";
import { FSEVENT_FLAGS, rootIdentityOf, workspaceIdFor, WorkspaceTracker, type TrackerSourceFactory } from "./workspace-tracker.js";

const dirname = import.meta.dirname;
const fixturesRoot = path.resolve(dirname, "..", "..", "..", "fixtures", "java-index-v2");
const serviceRel = "src/main/java/demospring/OrderService.java";
const FILE_MODIFIED = 0x1000 | FSEVENT_FLAGS.ItemIsFile;

function fakeSources() {
  const emitters = new Map<string, (flags: number, file: string) => void>();
  const factory = (root: string): TrackerSourceFactory => async onSignal => {
    emitters.set(root, onSignal);
    return { epoch: randomBytes(16).toString("hex"), fence: async () => {}, stop: async () => {}, closed: new Promise<void>(() => undefined) };
  };
  return { factory, emit: (root: string, relative: string) => emitters.get(root)!(FILE_MODIFIED, path.join(root, relative)) };
}

async function until<T>(probe: () => T | undefined | false, label: string, timeoutMs = 120_000): Promise<T> {
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    const value = probe();
    if (value) return value;
    if (performance.now() >= deadline) throw new Error(`Timed out: ${label}`);
    await delay(10);
  }
}

/** An owner whose builder starts are recorded per workspace root. */
async function openOwner(owners: IndexOwner[], cacheRoot: string, options: Partial<IndexOwnerOptions> = {}) {
  const sources = fakeSources();
  const events: OwnerEvent[] = [];
  const jobs: Array<{ repoRoot: string; job: BuilderJob }> = [];
  const owner = await IndexOwner.open({ cacheRoot, trackerSource: root => sources.factory(root), roundDelayMs: 5, gcCycleMs: 60_000,
    onEvent: event => events.push(event), startBuild: input => { jobs.push({ repoRoot: input.repoRoot, job: input.job }); return startBuildProcess(input); }, ...options });
  owners.push(owner);
  return { owner, sources, events, jobs, jobsFor: (root: string) => jobs.filter(job => job.repoRoot === root).map(job => job.job) };
}

async function repo(dir: string, name: string): Promise<string> {
  const root = path.join(dir, name);
  await cp(fixturesRoot, root, { recursive: true });
  return realpath(root);
}

async function bound(ctx: Awaited<ReturnType<typeof openOwner>>, root: string) {
  const workspace = await ctx.owner.workspace(root);
  await until(() => ctx.owner.store.binding(workspace.workspaceId) && workspace.trackerStatus() === "FRESH" && !workspace.status().roundInFlight, `first binding ${root}`);
  return { workspace, binding: ctx.owner.store.binding(workspace.workspaceId)! };
}

function rounds(ctx: Awaited<ReturnType<typeof openOwner>>, workspaceId: string) {
  return ctx.events.filter((event): event is Extract<OwnerEvent, { type: "round" }> => event.type === "round" && event.workspaceId === workspaceId);
}

async function publications(owner: IndexOwner): Promise<SnapshotPublication[]> {
  const history = await readFile(path.join(owner.store.layout.root, PUBLICATION_HISTORY_FILE), "utf8");
  return history.trimEnd().split("\n").map(row => JSON.parse(row));
}

function digestOf(owner: IndexOwner, snapshotId: string): string {
  const db = openImmutableIndexDb(owner.store.snapshotPath(snapshotId));
  try { return logicalDigest(db).digest; } finally { close(db); }
}

async function addMethod(root: string, name: string): Promise<void> {
  const file = path.join(root, serviceRel);
  const text = await readFile(file, "utf8");
  await writeFile(file, text.replace(/}\s*$/, `  public String ${name}() { return "${name}"; }\n}\n`));
}

test("a clean worktree without the main checkout's empty roots binds the sibling's sealed snapshot", async t => {
  const { dir, owners } = await ownerFixture(t, "ilv2-owner-seed-");
  const main = await repo(dir, "main");
  const twin = path.join(dir, "twin");
  await mkdir(path.join(main, "empty-module"));
  await writeFile(path.join(main, "empty-module", "pom.xml"), "<project><artifactId>empty-module</artifactId></project>");
  const git = (...args: string[]) => execFileSync("git", ["-C", main, "-c", "core.hooksPath=/dev/null",
    "-c", "commit.gpgSign=false", "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args], { stdio: "pipe" });
  git("init");
  git("add", ".");
  git("commit", "-m", "Fixture");
  await mkdir(path.join(main, "empty-module", "src/main/java/deep"), { recursive: true });
  await mkdir(path.join(main, "empty-module", "src/main/resources"), { recursive: true });
  git("worktree", "add", "--detach", twin);
  assert.equal(existsSync(path.join(twin, "empty-module", "src")), false);
  const ctx = await openOwner(owners, path.join(dir, "cache"));
  const first = await bound(ctx, main);
  assert.deepEqual(ctx.jobsFor(main).map(job => job.kind), ["full"]);
  const second = await bound(ctx, twin);
  assert.equal(second.binding.snapshotId, first.binding.snapshotId, "the verified twin is bound to the same snapshot");
  assert.equal(second.binding.contentManifestId, first.binding.contentManifestId);
  assert.notEqual(second.workspace.workspaceId, first.workspace.workspaceId);
  assert.deepEqual(ctx.jobsFor(twin), [], "a zero-diff seed starts no builder");
  assert.deepEqual(await readdir(ctx.owner.store.layout.snapshots), [first.binding.snapshotId]);
  const round = rounds(ctx, second.workspace.workspaceId).at(-1)!;
  assert.deepEqual([round.outcome, round.kind, round.seedFrom, round.changed, round.deleted], ["noop", "seed-bind", first.binding.snapshotId, 0, 0]);
  const [built, seeded] = await publications(ctx.owner);
  assert.deepEqual([built.plannedMode, built.actualBuildMode, built.fullReason], ["full", "full", "no-base"]);
  assert.deepEqual([seeded.plannedMode, seeded.actualBuildMode, seeded.comparisonBaseSnapshotId, seeded.cloneBaseSnapshotId],
    ["seed-bind", "none", first.binding.snapshotId, undefined]);
});

test("an exact twin of the latest sibling seed-binds after the candidate limit is exceeded", async t => {
  const { dir, owners } = await ownerFixture(t, "ilv2-owner-seed-");
  const ctx = await openOwner(owners, path.join(dir, "cache"));
  const siblings: Array<{ root: string } & Awaited<ReturnType<typeof bound>>> = [];
  for (let index = 0; index <= MAX_SEED_CANDIDATES; index += 1) {
    const root = await repo(dir, `candidate-${index}`);
    await addMethod(root, `onlyCandidate${index}`);
    siblings.push({ root, ...await bound(ctx, root) });
  }
  const snapshotIds = new Set(siblings.map(sibling => sibling.binding.snapshotId));
  assert.equal(snapshotIds.size, MAX_SEED_CANDIDATES + 1, "every sibling keeps a distinct bound snapshot");
  assert.equal(ctx.jobs.filter(({ job }) => job.kind === "full").length, 1, "only the first sibling needs a cold build");

  const latest = siblings.at(-1)!;
  const twinPath = path.join(dir, "latest-twin");
  await cp(latest.root, twinPath, { recursive: true });
  const twin = await realpath(twinPath);
  const workspace = await ctx.owner.workspace(twin);
  const candidates = ctx.owner.store.seedCandidates(workspace.workspaceId, latest.binding.buildKey);
  assert.equal(candidates.length, MAX_SEED_CANDIDATES + 1, "the twin has more real candidates than one bounded scan accepts");
  assert.ok(candidates.includes(latest.binding.snapshotId));

  const second = await bound(ctx, twin);
  assert.deepEqual(ctx.jobsFor(twin), [], "the latest exact-content sibling must avoid a builder even beyond the candidate limit");
  assert.equal(second.binding.snapshotId, latest.binding.snapshotId);
  assert.equal(second.binding.contentManifestId, latest.binding.contentManifestId);
  const round = rounds(ctx, second.workspace.workspaceId).at(-1)!;
  assert.deepEqual([round.outcome, round.kind, round.seedFrom, round.changed, round.deleted],
    ["noop", "seed-bind", latest.binding.snapshotId, 0, 0]);
  for (const sibling of siblings) {
    assert.equal(ctx.owner.store.binding(sibling.workspace.workspaceId)?.snapshotId, sibling.binding.snapshotId,
      "older sibling bindings remain available throughout candidate selection");
  }
  const oldest = siblings.at(0);
  assert.ok(oldest);
  const oldPath = path.join(dir, "oldest-twin");
  await cp(oldest.root, oldPath, { recursive: true });
  const oldTwin = await realpath(oldPath);
  const match = await bound(ctx, oldTwin);
  assert.deepEqual(ctx.jobsFor(oldTwin), [], "an exact manifest match outside the recent scan must avoid a needless delta");
  assert.equal(match.binding.snapshotId, oldest.binding.snapshotId);
  assert.equal((await readdir(ctx.owner.store.layout.snapshots)).length, snapshotIds.size, "the twins create no new snapshots");

  await ctx.owner.stop();
  let unblock: () => void = () => {};
  const hold = new Promise<void>(resolve => { unblock = resolve; });
  let firstLease = true;
  const cold = await openOwner(owners, path.join(dir, "cache"), { faultAt: async step => {
    if (step !== "query-leased" || !firstLease) return;
    firstLease = false;
    await hold;
  } });
  const reads = t.mock.method(cold.owner, "query");
  const leases = [...snapshotIds].map(id => cold.owner.store.acquire(id, "candidate-scan"));
  try {
    const pending = cold.owner.content(oldest.binding.snapshotId);
    for (const lease of leases.slice(1)) await cold.owner.content(lease.snapshotId);
    const again = cold.owner.content(oldest.binding.snapshotId);
    unblock();
    await Promise.all([pending, again]);
    const manifests = () => reads.mock.calls.filter(call => call.arguments[1].op === "contentEntries").length;
    assert.equal(manifests(), snapshotIds.size, "16 other completed candidates must not evict an in-flight read");
    for (const id of snapshotIds) await cold.owner.content(id);
    assert.ok(manifests() > snapshotIds.size, "completed results still respect the 16 snapshot limit");
  } finally {
    unblock();
    for (const lease of leases) lease.release();
  }
});

test("S5d shares pending content failures without caching a cancellation or deadline", async () => {
  const contents = new SnapshotContents();
  for (const code of ["CANCELLED", "DEADLINE_EXCEEDED"]) {
    const error = Object.assign(new Error(code), { code });
    const first = contents.read("快照", () => Promise.reject(error));
    const joined = contents.read("快照", () => assert.fail("duplicated a pending read"));
    assert.equal(joined, first);
    await assert.rejects(joined, error);
    assert.equal(contents.has("快照"), false);
  }
});

test("S5d shares a seed census with its next bound round and retries failed reads", async t => {
  const { dir, owners } = await ownerFixture(t, "s5d-owner-");
  const cacheRoot = path.join(dir, "cache");
  const initial = await openOwner(owners, cacheRoot);
  const { binding } = await bound(initial, await repo(dir, "主仓"));
  await initial.owner.stop();
  let fail = true;
  const ctx = await openOwner(owners, cacheRoot, { faultAt: point => {
    if (point === "query-leased" && fail) {
      fail = false;
      throw new Error("first read failed");
    }
  } });
  const lease = ctx.owner.store.acquire(binding.snapshotId, "candidate-scan");
  try {
    await assert.rejects(ctx.owner.content(binding.snapshotId));
  } finally {
    lease.release();
  }
  const reads = t.mock.method(ctx.owner, "query");
  const root = await repo(dir, "副本");
  const twin = await bound(ctx, root);
  assert.equal(twin.binding.snapshotId, binding.snapshotId);
  ctx.sources.emit(root, serviceRel);
  await until(() => rounds(ctx, twin.workspace.workspaceId).length >= 2, "bound round after seed");
  assert.equal(rounds(ctx, twin.workspace.workspaceId).at(-1)?.outcome, "noop");
  const operations = reads.mock.calls.map(call => call.arguments[1].op);
  assert.equal(operations.filter(op => op === "contentEntries").length, 1);
  assert.equal(operations.filter(op => op === "status").length, 1);
  assert.equal(operations.filter(op => op === "buildInputs").length, 1);
});

test("a worktree one file away seeds a delta from the sibling's base: only that file is rebuilt, and the result equals its own full", async t => {
  const { dir, owners } = await ownerFixture(t, "ilv2-owner-seed-");
  const main = await repo(dir, "main");
  const branch = await repo(dir, "branch");
  await addMethod(branch, "seededOnlyHere");
  const ctx = await openOwner(owners, path.join(dir, "cache"));
  const first = await bound(ctx, main);
  const second = await bound(ctx, branch);
  assert.notEqual(second.binding.snapshotId, first.binding.snapshotId);
  assert.deepEqual(ctx.jobsFor(branch), [{ kind: "refresh", generation: 2, changed: [serviceRel], deleted: [], buildKey: first.binding.buildKey }]);
  const round = rounds(ctx, second.workspace.workspaceId).at(-1)!;
  assert.deepEqual([round.outcome, round.kind, round.seedFrom, round.changed], ["published", "delta", first.binding.snapshotId, 1]);
  // The sibling keeps its own snapshot; the seed did not supersede it.
  assert.equal(ctx.owner.store.binding(first.workspace.workspaceId)?.snapshotId, first.binding.snapshotId);
  assert.ok(existsSync(path.join(ctx.owner.store.layout.snapshots, first.binding.snapshotId)));
  // An independent full of the same tree (another store) is logically equal to the seeded delta.
  const independent = await openOwner(owners, path.join(dir, "cache-full"));
  const full = await bound(independent, branch);
  assert.deepEqual(independent.jobsFor(branch).map(job => job.kind), ["full"]);
  assert.equal(second.binding.contentManifestId, full.binding.contentManifestId);
  assert.equal(digestOf(ctx.owner, second.binding.snapshotId), digestOf(independent.owner, full.binding.snapshotId));
});

test("a mapper XML edit is a path delta of that file, not a census rescan, and equals its own full", async t => {
  const { dir, owners } = await ownerFixture(t, "ilv2-owner-seed-");
  const main = await repo(dir, "main");
  const ctx = await openOwner(owners, path.join(dir, "cache"));
  const first = await bound(ctx, main);
  const xmlRel = "src/main/resources/mapper/ItemMapper.xml";
  const file = path.join(main, xmlRel);
  await writeFile(file, (await readFile(file, "utf8")).replace("</mapper>", `  <select id="findActive" resultType="demomybatis.ItemEntity">select * from items where active</select>\n</mapper>`));
  ctx.sources.emit(main, xmlRel);
  await until(() => rounds(ctx, first.workspace.workspaceId).some(round => round.outcome === "published" && round.kind !== "full"), "xml delta");
  assert.deepEqual(ctx.jobsFor(main).slice(1), [{ kind: "refresh", generation: 2, changed: [xmlRel], deleted: [], buildKey: first.binding.buildKey }]);
  assert.equal(rounds(ctx, first.workspace.workspaceId).at(-1)!.kind, "delta");
  const published = ctx.owner.store.binding(first.workspace.workspaceId)!;
  const independent = await openOwner(owners, path.join(dir, "cache-full"));
  const full = await bound(independent, main);
  assert.equal(published.contentManifestId, full.binding.contentManifestId);
  assert.equal(digestOf(ctx.owner, published.snapshotId), digestOf(independent.owner, full.binding.snapshotId));
});

test("K21: after a sealed seed, an XML-only edit and delete in the twin serve the twin's own content", async t => {
  const { dir, owners } = await ownerFixture(t, "ilv2-owner-seed-");
  const main = await repo(dir, "main");
  const twin = await repo(dir, "twin");
  const ctx = await openOwner(owners, path.join(dir, "cache"));
  const first = await bound(ctx, main);
  const seeded = await bound(ctx, twin);
  assert.equal(seeded.binding.snapshotId, first.binding.snapshotId, "the twin starts from the sibling's sealed snapshot");
  assert.deepEqual(ctx.jobsFor(twin), []);
  const xmlRel = "src/main/resources/mapper/ItemMapper.xml";
  const resourceHash = (snapshotId: string) => {
    const db = openImmutableIndexDb(ctx.owner.store.snapshotPath(snapshotId));
    try { return (db.prepare("SELECT content_hash AS hash FROM mybatis_resource WHERE path=?").get(xmlRel) as { hash: string } | undefined)?.hash; }
    finally { close(db); }
  };
  const mainHash = resourceHash(first.binding.snapshotId);
  assert.ok(mainHash);
  const twinRounds = () => rounds(ctx, seeded.workspace.workspaceId).filter(round => round.outcome === "published");
  const sameAsOwnFull = async (label: string) => {
    const published = ctx.owner.store.binding(seeded.workspace.workspaceId)!;
    const independent = await openOwner(owners, path.join(dir, `cache-full-${label}`));
    const full = await bound(independent, twin);
    assert.equal(published.contentManifestId, full.binding.contentManifestId, `${label}: the twin's capture`);
    assert.equal(digestOf(ctx.owner, published.snapshotId), digestOf(independent.owner, full.binding.snapshotId), `${label}: equals the twin's own full`);
    await independent.owner.stop();
    return published;
  };

  // Modify: only the XML changes; the Java of both worktrees stays identical.
  const file = path.join(twin, xmlRel);
  const text = (await readFile(file, "utf8")).replace("</mapper>", `  <select id="findTwinOnly" resultType="demomybatis.ItemEntity">select * from items where twin</select>\n</mapper>`);
  await writeFile(file, text);
  ctx.sources.emit(twin, xmlRel);
  await until(() => twinRounds().length === 1 && !seeded.workspace.status().roundInFlight, "xml modify");
  assert.deepEqual(ctx.jobsFor(twin), [{ kind: "refresh", generation: 2, changed: [xmlRel], deleted: [], buildKey: first.binding.buildKey }]);
  const modified = await sameAsOwnFull("modify");
  assert.notEqual(modified.snapshotId, first.binding.snapshotId);
  assert.equal(resourceHash(modified.snapshotId), createHash("sha256").update(text).digest("hex"), "the twin's XML, not the sibling's");

  // Delete the XML.
  await rm(file);
  ctx.sources.emit(twin, xmlRel);
  await until(() => twinRounds().length === 2 && !seeded.workspace.status().roundInFlight, "xml delete");
  assert.deepEqual(ctx.jobsFor(twin).at(-1), { kind: "refresh", generation: 3, changed: [], deleted: [xmlRel], buildKey: first.binding.buildKey });
  const deleted = await sameAsOwnFull("delete");
  assert.equal(resourceHash(deleted.snapshotId), undefined);

  // The sibling keeps its own binding and content throughout.
  assert.equal(ctx.owner.store.binding(first.workspace.workspaceId)!.snapshotId, first.binding.snapshotId);
  assert.equal(resourceHash(first.binding.snapshotId), mainHash);
});

test("a sibling under another buildKey is never a seed base: the worktree builds its own full", async t => {
  const { dir, owners } = await ownerFixture(t, "ilv2-owner-seed-");
  const main = await repo(dir, "main");
  const other = await repo(dir, "other-build");
  for (const [root, version] of [[main, "17"], [other, "21"]]) {
    const moduleDir = path.join(root, "empty-module");
    await mkdir(moduleDir);
    await writeFile(path.join(moduleDir, "pom.xml"),
      `<project><properties><maven.compiler.release>${version}</maven.compiler.release></properties></project>`);
  }
  const ctx = await openOwner(owners, path.join(dir, "cache"));
  const first = await bound(ctx, main);
  const second = await bound(ctx, other);
  assert.notEqual(second.binding.buildKey, first.binding.buildKey);
  assert.deepEqual(ctx.jobsFor(other).map(job => job.kind), ["full"]);
  const round = rounds(ctx, second.workspace.workspaceId).at(-1)!;
  assert.deepEqual([round.kind, round.seedFrom], ["full", undefined]);
});

test("a worktree with an old build key uses a compatible sibling while the full slot is busy", async t => {
  const { dir, owners } = await ownerFixture(t, "ilv2-owner-seed-");
  const main = await repo(dir, "main");
  const exact = await repo(dir, "exact");
  const edited = await repo(dir, "edited");
  const blocker = await repo(dir, "blocker");
  const pom = path.join(main, "pom.xml");
  const currentPom = (await readFile(pom, "utf8")).replace("</project>", "  <!-- current configuration -->\n</project>");
  await writeFile(pom, currentPom);
  await writeFile(path.join(blocker, "pom.xml"), currentPom.replace("current configuration", "different configuration"));
  const ctx = await openOwner(owners, path.join(dir, "cache"), { startBuild: input => {
    ctx.jobs.push({ repoRoot: input.repoRoot, job: input.job });
    if (input.repoRoot !== blocker) return startBuildProcess(input);
    return { child: spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" }),
      result: new Promise(() => {}) };
  } });
  const seed = await bound(ctx, main);
  const oldExact = await bound(ctx, exact);
  const oldEdited = await bound(ctx, edited);
  const exactBuilds = ctx.jobsFor(exact).length;
  const editedBuilds = ctx.jobsFor(edited).length;
  assert.notEqual(oldExact.binding.buildKey, seed.binding.buildKey);
  await ctx.owner.workspace(blocker);
  await until(() => ctx.owner.scheduler.status().full === 1, "full slot occupied");
  await addMethod(edited, "onlyInWorktree");
  for (const root of [exact, edited]) {
    await writeFile(path.join(root, "pom.xml"), currentPom);
    ctx.sources.emit(root, "pom.xml");
  }
  const oldLease = ctx.owner.store.acquire(oldEdited.binding.snapshotId, "request");
  try {
    assert.equal(ctx.owner.store.binding(oldEdited.workspace.workspaceId)?.snapshotId, oldEdited.binding.snapshotId);
    const nextExact = await bound(ctx, exact);
    const nextEdited = await bound(ctx, edited);
    assert.equal(nextExact.binding.snapshotId, seed.binding.snapshotId);
    assert.equal(nextEdited.binding.buildKey, seed.binding.buildKey);
    assert.notEqual(nextEdited.binding.snapshotId, seed.binding.snapshotId);
    assert.ok(existsSync(oldLease.dbPath), "an outstanding request can still read the old snapshot");
    assert.equal(ctx.owner.scheduler.status().full, 1);
    const schedulerEvents = ctx.events.flatMap(e => e.type === "scheduler" ? [e.event as BuildSchedulerEvent] : [])
      .filter(e => e.workspaceId === oldEdited.workspace.workspaceId);
    const dispatched = schedulerEvents.filter(e => e.type === "dispatched").at(-1);
    const result = schedulerEvents.filter(e => e.type === "result").at(-1);
    assert.equal(dispatched?.kind, "delta");
    assert.equal(result?.ok, true);
    assert.deepEqual(ctx.jobsFor(exact).slice(exactBuilds), []);
    assert.deepEqual(ctx.jobsFor(edited).slice(editedBuilds).map(job => job.kind), ["refresh"]);
    const records = await publications(ctx.owner);
    const rebound = records.find(r => r.workspaceId === oldExact.workspace.workspaceId && r.snapshotId === nextExact.binding.snapshotId);
    const delta = records.find(r => r.workspaceId === oldEdited.workspace.workspaceId && r.snapshotId === nextEdited.binding.snapshotId);
    assert.deepEqual([rebound?.plannedMode, rebound?.comparisonBaseSnapshotId, rebound?.cloneBaseSnapshotId],
      ["seed-bind", seed.binding.snapshotId, undefined]);
    assert.deepEqual([delta?.actualBuildMode, delta?.comparisonBaseSnapshotId, delta?.cloneBaseSnapshotId],
      ["delta", seed.binding.snapshotId, seed.binding.snapshotId]);
    const deltaRound = rounds(ctx, oldEdited.workspace.workspaceId).at(-1);
    t.diagnostic(JSON.stringify({ dispatched, result, exact: rounds(ctx, oldExact.workspace.workspaceId).at(-1)?.timings,
      delta: deltaRound?.timings }));
    // The next edit must reuse the newly bound sibling's census, even after a build-key switch.
    const current = await ctx.owner.content(seed.binding.snapshotId);
    const contentCalls = t.mock.method(ctx.owner, "content");
    await addMethod(exact, "afterRebind");
    ctx.sources.emit(exact, serviceRel);
    const changedExact = await bound(ctx, exact);
    assert.notEqual(changedExact.binding.snapshotId, seed.binding.snapshotId);
    assert.ok(contentCalls.mock.calls.some(({ arguments: [id, entries] }) =>
      id === seed.binding.snapshotId && entries === current.entries));
  } finally { oldLease.release(); }
});

test("a snapshot bound by a seeded twin survives its first workspace's next publish and every sweep", async t => {
  const { dir, owners } = await ownerFixture(t, "ilv2-owner-seed-");
  const main = await repo(dir, "main");
  const twin = await repo(dir, "twin");
  const ctx = await openOwner(owners, path.join(dir, "cache"));
  const first = await bound(ctx, main);
  const second = await bound(ctx, twin);
  assert.equal(second.binding.snapshotId, first.binding.snapshotId);
  await addMethod(main, "movedOn");
  ctx.sources.emit(main, serviceRel);
  await until(() => ctx.owner.store.binding(first.workspace.workspaceId)!.snapshotId !== first.binding.snapshotId
    && first.workspace.trackerStatus() === "FRESH" && !first.workspace.status().roundInFlight, "main publishes");
  await ctx.owner.reclaim();
  await ctx.owner.sweep();
  await ctx.owner.sweep();
  assert.equal(ctx.owner.store.binding(second.workspace.workspaceId)?.snapshotId, first.binding.snapshotId);
  assert.ok(existsSync(path.join(ctx.owner.store.layout.snapshots, first.binding.snapshotId, "index.sqlite")), "the twin's bound snapshot is kept");
});

test("a bound workspace whose build-file bytes changed (same layout) gets a new buildKey from a rescan delta on its own base", async t => {
  const { dir, owners } = await ownerFixture(t, "ilv2-owner-seed-");
  const main = await repo(dir, "main");
  const ctx = await openOwner(owners, path.join(dir, "cache"));
  const first = await bound(ctx, main);
  const pom = path.join(main, "pom.xml");
  await writeFile(pom, (await readFile(pom, "utf8")).replace("</project>", "  <!-- changed build input -->\n</project>"));
  ctx.sources.emit(main, "pom.xml");
  await until(() => ctx.owner.store.binding(first.workspace.workspaceId)!.snapshotId !== first.binding.snapshotId
    && first.workspace.trackerStatus() === "FRESH" && !first.workspace.status().roundInFlight, "main republishes");
  const jobs = ctx.jobsFor(main);
  assert.deepEqual(jobs.map(job => job.kind), ["full", "reconcile"], "a dependency or comment edit is not a full rebuild");
  assert.equal(jobs[1]!.buildInputsMoved, true, "the builder is told its base was published under another buildKey");
  const round = rounds(ctx, first.workspace.workspaceId).at(-1)!;
  assert.deepEqual([round.outcome, round.kind], ["published", "rescan"]);
  assert.ok(round.timings?.cloneMs !== undefined, "the own base was cloned");
  // The buildKey still moves: JDT and the router learn of the build change from this publish (buildKeyChanged).
  assert.notEqual(ctx.owner.store.binding(first.workspace.workspaceId)!.buildKey, first.binding.buildKey);
  const published = (await publications(ctx.owner)).at(-1)!;
  assert.deepEqual([published.fullReason, published.comparisonBaseSnapshotId, published.cloneBaseSnapshotId],
    [undefined, first.binding.snapshotId, first.binding.snapshotId]);
});

test("a bound workspace whose build inputs moved its layout gets an explicit full on an empty job, never a rescan delta", async t => {
  const { dir, owners } = await ownerFixture(t, "ilv2-owner-seed-");
  const main = await repo(dir, "main");
  const ctx = await openOwner(owners, path.join(dir, "cache"));
  const first = await bound(ctx, main);
  // A new active source root changes the layout fingerprint the base recorded: its facts (source roots,
  // modules) no longer describe the workspace, so the owner decides the full before cloning anything.
  const testRel = "src/test/java/demospring/OrderServiceTest.java";
  await mkdir(path.join(main, path.dirname(testRel)), { recursive: true });
  await writeFile(path.join(main, testRel), "package demospring;\n\nclass OrderServiceTest {}\n");
  const pom = path.join(main, "pom.xml");
  await writeFile(pom, (await readFile(pom, "utf8")).replace("</project>", "  <!-- changed build input -->\n</project>"));
  ctx.sources.emit(main, testRel);
  ctx.sources.emit(main, "pom.xml");
  await until(() => ctx.owner.store.binding(first.workspace.workspaceId)!.snapshotId !== first.binding.snapshotId
    && first.workspace.trackerStatus() === "FRESH" && !first.workspace.status().roundInFlight, "main republishes");
  assert.deepEqual(ctx.jobsFor(main).map(job => job.kind), ["full", "full"]);
  assert.ok(ctx.jobsFor(main).every(job => !job.buildInputsMoved));
  const round = rounds(ctx, first.workspace.workspaceId).at(-1)!;
  assert.deepEqual([round.outcome, round.kind, round.timings?.cloneMs], ["published", "full", undefined], "no base clone for an explicit full");
  const published = (await publications(ctx.owner)).at(-1)!;
  assert.deepEqual([published.fullReason, published.comparisonBaseSnapshotId, published.cloneBaseSnapshotId],
    ["build-key-changed", first.binding.snapshotId, undefined]);
});

test("a reopened workspace whose binding carries a later generation keeps publishing: the new tracker starts at that generation", async t => {
  const { dir, owners } = await ownerFixture(t, "ilv2-owner-seed-");
  const main = await repo(dir, "main");
  const ctx = await openOwner(owners, path.join(dir, "cache"));
  const first = await bound(ctx, main);
  const pom = path.join(main, "pom.xml");
  await writeFile(pom, (await readFile(pom, "utf8")).replace("</project>", "  <!-- changed build input -->\n</project>"));
  ctx.sources.emit(main, "pom.xml");
  await until(() => ctx.owner.store.binding(first.workspace.workspaceId)!.workspaceGeneration === 2
    && first.workspace.trackerStatus() === "FRESH" && !first.workspace.status().roundInFlight, "the build-input change publishes at generation 2");
  // Idle retirement and a daemon restart both start a new tracker for the same root.
  await ctx.owner.retire(main);
  const reopened = await bound(ctx, main);
  const before = ctx.owner.store.binding(reopened.workspace.workspaceId)!;
  await addMethod(main, "afterReopen");
  ctx.sources.emit(main, serviceRel);
  await until(() => ctx.owner.store.binding(reopened.workspace.workspaceId)!.snapshotId !== before.snapshotId
    && reopened.workspace.trackerStatus() === "FRESH" && !reopened.workspace.status().roundInFlight, "the reopened workspace publishes the edit", 60_000);
  assert.equal(rounds(ctx, first.workspace.workspaceId).filter(round => round.outcome === "failed").length, 0, "no round is refused for a generation below the binding's");
  assert.equal(ctx.owner.store.binding(reopened.workspace.workspaceId)!.workspaceGeneration, 2);
});

test("a delta that ran out its job deadline is followed by a full, not by the same delta again", async t => {
  const { dir, owners } = await ownerFixture(t, "ilv2-owner-seed-");
  const main = await repo(dir, "main");
  let failed = 0;
  const ctx = await openOwner(owners, path.join(dir, "cache"), { startBuild: input => {
    ctx.jobs.push({ repoRoot: input.repoRoot, job: input.job });
    if (input.job.kind !== "refresh" || failed > 0) return startBuildProcess(input);
    failed += 1;
    // The scheduler's own deadline message, without waiting the real 60 s.
    return { child: spawn(process.execPath, ["-e", "setTimeout(() => {}, 100)"], { stdio: "ignore" }), result: Promise.reject(new Error("delta build deadline exceeded")) };
  } });
  const first = await bound(ctx, main);
  await addMethod(main, "afterDeadline");
  ctx.sources.emit(main, serviceRel);
  await until(() => ctx.owner.store.binding(first.workspace.workspaceId)!.snapshotId !== first.binding.snapshotId
    && first.workspace.trackerStatus() === "FRESH" && !first.workspace.status().roundInFlight, "main publishes after the failed delta");
  assert.deepEqual(ctx.jobsFor(main).map(job => job.kind), ["full", "refresh", "full"]);
  assert.deepEqual(rounds(ctx, first.workspace.workspaceId).filter(round => round.kind !== "noop").map(round => [round.kind, round.outcome]),
    [["full", "published"], ["delta", "failed"], ["full", "published"]]);
  const history = await publications(ctx.owner);
  assert.equal(history.length, 2);
  assert.equal(history[1]?.fullReason, "delta-deadline");
});

test("a delta whose base clone fails is followed by a full build with fullReason clone-failed", async t => {
  const { dir, owners } = await ownerFixture(t, "ilv2-owner-seed-");
  const main = await repo(dir, "main");
  const ctx = await openOwner(owners, path.join(dir, "cache"));
  const first = await bound(ctx, main);
  const cloneBase = t.mock.method(ctx.owner.store, "cloneBase", async () => {
    throw new Error("native APFS_REQUIRED (errno 45); move the index cache to an APFS volume to enable copy-on-write delta clones");
  });
  await addMethod(main, "afterCloneFailure");
  ctx.sources.emit(main, serviceRel);
  const second = await until(() => {
    const binding = ctx.owner.store.binding(first.workspace.workspaceId);
    return binding && binding.snapshotId !== first.binding.snapshotId
      && first.workspace.trackerStatus() === "FRESH" && !first.workspace.status().roundInFlight ? binding : undefined;
  }, "main publishes via full build after failed delta clone");
  assert.equal(cloneBase.mock.callCount(), 1, "the fallback full build must not retry cloneBase");
  assert.deepEqual(ctx.jobsFor(main).map(job => job.kind), ["full", "full"]);
  const workspaceRounds = rounds(ctx, first.workspace.workspaceId).filter(round => round.kind !== "noop");
  assert.deepEqual(workspaceRounds.map(round => [round.kind, round.outcome]),
    [["full", "published"], ["delta", "failed"], ["full", "published"]]);
  assert.match(workspaceRounds[1]?.error ?? "", /APFS_REQUIRED.*APFS/);
  const history = await publications(ctx.owner);
  assert.equal(history.length, 2);
  assert.equal(history[1]?.snapshotId, second.snapshotId);
  assert.equal(history[1]?.fullReason, "clone-failed");
  assert.equal(history[1]?.cloneBaseSnapshotId, undefined);
});

test("publication history reports a full builder that escalated after cloning the comparison base", async t => {
  const { dir, owners } = await ownerFixture(t, "ilv2-owner-seed-");
  const main = await repo(dir, "main");
  const ctx = await openOwner(owners, path.join(dir, "cache"), { startBuild: input => {
    if (input.job.kind !== "refresh") return startBuildProcess(input);
    return {
      child: spawn(process.execPath, ["-e", ""], { stdio: "ignore" }),
      result: Promise.resolve({ kind: "needs-full", captures: [], reason: "delta escalated to full: dependency closure 401 > 400 files" })
    };
  } });
  const first = await bound(ctx, main);
  await addMethod(main, "afterEscalation");
  ctx.sources.emit(main, serviceRel);
  const second = await until(() => {
    const binding = ctx.owner.store.binding(first.workspace.workspaceId);
    return binding && binding.snapshotId !== first.binding.snapshotId && !first.workspace.status().roundInFlight && binding;
  }, "full publication after escalation");
  const [initial, published] = await publications(ctx.owner);
  assert.equal(initial.indexedGeneration, 1);
  assert.deepEqual({ ...published, at: undefined }, {
    at: undefined, workspaceId: second.workspaceId, bindingVersion: second.bindingVersion, snapshotId: second.snapshotId,
    indexedGeneration: 2, plannedMode: "delta", actualBuildMode: "full", fullReason: "closure-limit",
    comparisonBaseSnapshotId: first.binding.snapshotId, cloneBaseSnapshotId: first.binding.snapshotId, bindingResult: "bound"
  });
});

test("a divergent builder census publishes usable content but owes a full hash before confirming freshness", async t => {
  let race = false;
  let hold = false;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const extra = "src/main/java/demospring/Late.java";
  const children: ReturnType<typeof startBuildProcess>["child"][] = [];
  // Release a paused follow-up before the owner's after hook waits for it.
  t.after(release);
  const { dir, owners } = await ownerFixture(t, "ilv2-owner-seed-");
  const main = await repo(dir, "main");
  const ctx = await openOwner(owners, path.join(dir, "cache"), {
    faultAt: async stage => { if (hold && stage === "round-full-hash") await gate; },
    startBuild: input => {
      ctx.jobs.push({ repoRoot: input.repoRoot, job: input.job });
      if (race) {
        race = false;
        hold = true;
        const file = path.join(main, serviceRel);
        writeFileSync(file, readFileSync(file, "utf8").replace(/}\s*$/, "  public void capturedLater() {}\n}\n"));
        writeFileSync(path.join(main, extra), "package demospring; public class Late {}\n");
        // No native hint: the observed census disagreement itself must schedule the rescan.
      }
      const attempt = startBuildProcess(input);
      children.push(attempt.child);
      return attempt;
    }
  });
  const first = await bound(ctx, main);
  const confirmed = first.workspace.tracker.diagnostics().confirmed;
  await addMethod(main, "dispatchEdit");
  race = true;
  ctx.sources.emit(main, serviceRel);
  const event = await until(() => rounds(ctx, first.workspace.workspaceId).find(round => round.censusDiverged), "divergent publish");
  try {
    assert.equal(event.outcome, "published");
    assert.notEqual(ctx.owner.store.binding(first.workspace.workspaceId)!.snapshotId, first.binding.snapshotId);
    assert.equal(first.workspace.trackerStatus(), "STALE", "the builder census cannot confirm a different verified census");
    assert.equal(first.workspace.status().view, "STALE");
    assert.deepEqual(first.workspace.tracker.diagnostics().confirmed, confirmed, "no confirmation watermark advances");
    assert.equal(first.workspace.tracker.diagnostics().pending, 1, "the dispatched hint is still owed");
    assert.ok(first.workspace.tracker.diagnostics().fullHashThrough > ctx.owner.store.binding(first.workspace.workspaceId)!.coveredThroughSeq);
    const content = await readSnapshotContent(ctx.owner.store.layout, event.snapshotId!);
    assert.equal(content.entries.get(serviceRel)!.hash, createHash("sha256").update(await readFile(path.join(main, serviceRel))).digest("hex"),
      "the usable binding records the bytes the real builder captured");
    assert.equal(content.entries.has(extra), false, "the delta did not pretend to capture an unplanned member");
  } finally { hold = false; release(); }
  await until(() => first.workspace.trackerStatus() === "FRESH" && !first.workspace.status().roundInFlight, "rescan converges");
  const final = ctx.owner.store.binding(first.workspace.workspaceId)!;
  assert.ok((await readSnapshotContent(ctx.owner.store.layout, final.snapshotId)).entries.has(extra));
  assert.equal(first.workspace.tracker.diagnostics().pending, 0);
  assert.equal(rounds(ctx, first.workspace.workspaceId).at(-1)!.mode, "full-hash");
  assert.ok(children.length >= 3);
  assert.ok(children.every(child => child.exitCode === 0), "every real builder exited before its round settled");
});

test("a builder that reads a later build key is refused without clearing hints, then retries the stable environment", async t => {
  let race = false;
  let hold = false;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const children: ReturnType<typeof startBuildProcess>["child"][] = [];
  t.after(release);
  const { dir, owners } = await ownerFixture(t, "ilv2-owner-seed-");
  const main = await repo(dir, "main");
  const ctx = await openOwner(owners, path.join(dir, "cache"), {
    faultAt: async stage => { if (hold && stage.startsWith("round-")) await gate; },
    startBuild: input => {
      ctx.jobs.push({ repoRoot: input.repoRoot, job: input.job });
      if (race) {
        race = false;
        hold = true;
        const pom = path.join(main, "pom.xml");
        writeFileSync(pom, `${readFileSync(pom, "utf8")}<!-- after dispatch -->\n`);
      }
      const attempt = startBuildProcess(input);
      children.push(attempt.child);
      return attempt;
    }
  });
  const first = await bound(ctx, main);
  const confirmed = first.workspace.tracker.diagnostics().confirmed;
  await addMethod(main, "keyRace");
  race = true;
  ctx.sources.emit(main, serviceRel);
  const failed = await until(() => rounds(ctx, first.workspace.workspaceId).find(round => round.outcome === "failed"), "build key refusal");
  try {
    // The builder reads the later key at start and refuses before spending the build (the publish check is the backstop).
    assert.match(failed.error!, /buildKey changed before build/);
    assert.deepEqual(ctx.owner.store.binding(first.workspace.workspaceId), first.binding, "the safe refusal preserves the old binding");
    assert.equal(first.workspace.trackerStatus(), "STALE");
    assert.deepEqual(first.workspace.tracker.diagnostics().confirmed, confirmed);
    assert.equal(first.workspace.tracker.diagnostics().pending, 1);
  } finally { hold = false; release(); }
  await until(() => first.workspace.trackerStatus() === "FRESH" && !first.workspace.status().roundInFlight, "stable key retry");
  const final = ctx.owner.store.binding(first.workspace.workspaceId)!;
  assert.notEqual(final.buildKey, first.binding.buildKey);
  assert.equal(final.workspaceGeneration, first.binding.workspaceGeneration + 1);
  assert.equal(first.workspace.tracker.diagnostics().pending, 0);
  // The stable key's retry: the pom edit (a comment) keeps the layout the base recorded, so a rescan delta on it.
  assert.equal(rounds(ctx, first.workspace.workspaceId).at(-1)!.kind, "rescan");
  assert.equal(ctx.jobsFor(main).at(-1)!.buildInputsMoved, true);
  assert.ok(children.length >= 3);
  assert.ok(children.every(child => child.exitCode === 0), "the refused and successful real builders were reaped");
});

test("a delta publish is verified in the background; a FAILED verdict takes the workspace out of service until a full rebuild", async t => {
  const { dir, owners } = await ownerFixture(t, "ilv2-owner-seed-");
  const main = await repo(dir, "main");
  const ctx = await openOwner(owners, path.join(dir, "cache"), { verifyDelayMs: 300 });
  const first = await bound(ctx, main);
  const id = first.workspace.workspaceId;
  assert.equal(first.workspace.status().verified, true, "a full seal is verified before it is bound");
  const verdicts = () => ctx.events.filter((event): event is Extract<OwnerEvent, { type: "verification" }> => event.type === "verification");
  const publishOf = async (name: string, corrupt?: (file: string) => Promise<void>) => {
    const previous = ctx.owner.store.binding(id)!.snapshotId;
    let published: string | undefined;
    // Inside the quiet delay, before the background check reads the file.
    const off = ctx.owner.onPublished(event => { if (event.workspaceId === id) void (corrupt ? corrupt(ctx.owner.store.snapshotPath(event.snapshotId)) : Promise.resolve()).then(() => { published = event.snapshotId; }); });
    await addMethod(main, name);
    ctx.sources.emit(main, serviceRel);
    // Polling keeps the event loop alive: the owner's own timers are unref'd.
    const snapshotId = await until(() => published, `publish ${name}`);
    off();
    assert.notEqual(snapshotId, previous);
    return snapshotId;
  };
  const delta = await publishOf("verifiedLater");
  assert.equal(rounds(ctx, id).at(-1)!.kind, "delta");
  assert.equal(ctx.owner.store.isVerified(delta), false, "bound before its full check");
  await until(() => verdicts().some(event => event.snapshotId === delta && event.outcome === "verified"), "background verdict");
  assert.equal(first.workspace.status().verified, true);
  // A corrupt row the delta did not write: past the pre-publish check, caught by the background one.
  const broken = await publishOf("brokenLater", async file => {
    const dir = path.dirname(file);
    await chmod(dir, 0o755); await chmod(file, 0o644);
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(file);
    try {
      const changed = db.prepare(`UPDATE kg_edge SET kind_sym=999999999 WHERE id=(SELECT max(id) FROM kg_edge WHERE id NOT IN
        (SELECT edge_id FROM kg_edge_owner WHERE owner_sym=(SELECT id FROM sym WHERE text=?)))`).run(serviceRel).changes;
      assert.equal(Number(changed), 1);
    }
    finally { db.close(); }
    await chmod(file, 0o444); await chmod(dir, 0o555);
  });
  const failed = await until(() => verdicts().find(event => event.snapshotId === broken && event.outcome !== "skipped"), "failed verdict");
  assert.equal(failed.outcome, "failed", JSON.stringify(failed));
  assert.deepEqual(failed.quarantined, [id]);
  const rebuilt = await until(() => {
    const binding = ctx.owner.store.binding(id);
    return binding && binding.snapshotId !== broken && !first.workspace.status().roundInFlight && binding;
  }, "full rebuild after the failed verdict");
  assert.equal(rounds(ctx, id).at(-1)!.kind, "full");
  assert.equal(ctx.owner.store.isVerified(rebuilt.snapshotId), true);
  assert.equal(rebuilt.bindingVersion, ctx.owner.store.bindingVersionOf(id));
  assert.equal((await publications(ctx.owner)).at(-1)?.fullReason, "verification-failed");
});

test("owner teardown stops trackers before removing their cache directory", async t => {
  const { dir, owners } = await ownerFixture(t, "ilv2-owner-seed-");
  const cacheRoot = path.join(dir, "cache");
  let cachePresentAtStop = false;
  const ctx = await openOwner(owners, cacheRoot, { trackerSource: () => async () => ({
    epoch: randomBytes(16).toString("hex"), fence: async () => {}, closed: new Promise<void>(() => undefined),
    stop: async () => { cachePresentAtStop = existsSync(cacheRoot); }
  }) });
  await bound(ctx, await repo(dir, "main"));
  t.after(() => {
    assert.equal(cachePresentAtStop, true);
    assert.equal(existsSync(dir), false);
  });
});

test("S5a multi-candidate probing reads only the verified cold exact sibling and skips a warm manifest", async t => {
  const { dir, owners } = await ownerFixture(t, "ilv2-owner-probe-");
  const cache = path.join(dir, "cache");
  const ctx = await openOwner(owners, cache);
  const exact = await bound(ctx, await repo(dir, "源代码"));
  const other = await repo(dir, "other");
  await addMethod(other, "onlyOther");
  const changed = await bound(ctx, other);
  assert.notEqual(exact.binding.snapshotId, changed.binding.snapshotId);
  await ctx.owner.stop();
  const cold = await openOwner(owners, cache);
  const store = cold.owner.store;
  assert.equal(store.isVerified(exact.binding.snapshotId), true);
  const prefetch = t.mock.method(store, "prefetchSeed");
  for (const name of ["冷", "热"]) {
    const twin = await repo(dir, name);
    const result = await bound(cold, twin);
    assert.equal(result.binding.snapshotId, exact.binding.snapshotId);
    assert.equal(cold.jobsFor(twin).length, 0);
    assert.equal(prefetch.mock.callCount(), 1, "a cached content map leaves no scan to overlap");
    assert.equal(prefetch.mock.calls[0]?.arguments[0], exact.binding.snapshotId);
  }
  const probe = new SeedProbe(store);
  probe.start(exact.binding.snapshotId);
  probe.select(changed.binding.snapshotId);
  assert.equal(probe.result(exact.binding.snapshotId), undefined);
  await probe.close();
});

test("S5b rejects a stale worktree notice before dispatch and coalesces the current first query", async t => {
  const { dir, owners } = await ownerFixture(t, "s5b-root-");
  const root = await repo(dir, "linked");
  const ctx = await openOwner(owners, path.join(dir, "cache"));
  const id = workspaceIdFor(await rootIdentityOf(root));
  await assert.rejects(ctx.owner.workspace(root, id + "x"), /workspace identity/);
  assert.equal(ctx.owner.peek(root), undefined);
  const [early, demand] = await Promise.all([ctx.owner.workspace(root, id), ctx.owner.workspace(root)]);
  assert.equal(early, demand);
  await waitForFirst(early);
  assert.equal(early.trackerStatus(), "FRESH");
  assert.equal(rounds(ctx, id).length, 1);
  assert.equal(ctx.jobsFor(root).length, 1);
  assert.equal(ctx.events.filter(e => e.type === "worktree-handoff" && e.outcome === "adopted").length, 1);
});

function waitForFirst(workspace: Awaited<ReturnType<IndexOwner["workspace"]>>): Promise<void> {
  return DeadlineBudget.fromTimeout(30_000).race("first round", workspace.firstRoundSettled());
}

test("S5b invalidation before the first dispatch releases admission and a replacement gets a new tracker", async t => {
  const { dir, owners } = await ownerFixture(t, "s5b-replace-");
  const root = await repo(dir, "linked");
  const ctx = await openOwner(owners, path.join(dir, "cache"));
  const initialId = workspaceIdFor(await rootIdentityOf(root));
  const initial = await ctx.owner.workspace(root, initialId);
  renameSync(root, path.join(dir, "old"));
  initial.tracker.onNativeSignal(FSEVENT_FLAGS.RootChanged, root);
  await waitForFirst(initial);
  assert.equal(initial.trackerStatus(), "INVALID_ROOT");
  assert.equal(ctx.owner.store.binding(initialId), undefined);
  await repo(dir, "linked");
  const id = workspaceIdFor(await rootIdentityOf(root));
  const [first, second] = await Promise.all([ctx.owner.workspace(root), ctx.owner.workspace(root)]);
  assert.equal(first, second);
  assert.notEqual(initialId, id);
  assert.equal(first.workspaceId, id);
  await waitForFirst(first);
  assert.equal(first.trackerStatus(), "FRESH");
});

test("S5b an unqueried cold root cannot occupy the full slot or retry on a new signal", async t => {
  const verify = t.mock.method(WorkspaceTracker.prototype, "verify");
  const { dir, owners } = await ownerFixture(t, "s5b-unused-");
  const root = await repo(dir, "unused");
  const other = await repo(dir, "queried");
  const ctx = await openOwner(owners, path.join(dir, "cache"));
  const id = workspaceIdFor(await rootIdentityOf(root));
  const index = await ctx.owner.workspace(root, id);
  await waitForFirst(index);
  assert.equal(index.trackerStatus(), "STALE");
  assert.equal(verify.mock.callCount(), 0, "no compatible candidate: no speculative census");
  const skipped = ctx.events.find(e => e.type === "worktree-capture" && e.workspaceId === id);
  assert.ok(skipped?.type === "worktree-capture" && skipped.outcome === "no-candidate");
  assert.deepEqual([skipped.hashed, skipped.sourceBytes], [0, 0]);
  ctx.sources.emit(root, serviceRel);
  const foreground = await bound(ctx, other);
  assert.equal(ctx.jobsFor(other).length, 1);
  assert.equal(ctx.jobsFor(root).length, 0);
  assert.equal(ctx.owner.store.binding(id), undefined);
  const adopted = await bound(ctx, root);
  assert.equal(adopted.workspace, index);
  assert.equal(adopted.binding.snapshotId, foreground.binding.snapshotId);
});

test("P0 two first callers adopt one unbound census and reselect a newly published exact seed", async t => {
  const { dir, owners } = await ownerFixture(t, "p0-handoff-");
  const ctx = await openOwner(owners, path.join(dir, "cache"), { verifyDelayMs: 1 });
  const primary = await repo(dir, "main");
  await bound(ctx, primary);
  const root = await repo(dir, "工作区");
  await addMethod(root, "newMethod");
  const id = workspaceIdFor(await rootIdentityOf(root));
  const verify = t.mock.method(WorkspaceTracker.prototype, "verify");
  const warm = await ctx.owner.workspace(root, id);
  await waitForFirst(warm);
  assert.equal(warm.waitingForDemand, true);
  assert.equal(warm.roundInFlight, false);
  assert.equal(warm.trackerStatus(), "STALE");
  assert.equal(ctx.owner.store.binding(id), undefined);
  assert.equal(verify.mock.callCount(), 1);
  const twin = await repo(dir, "later");
  await addMethod(twin, "newMethod");
  const fresh = await bound(ctx, twin);
  await until(() => ctx.owner.store.isVerified(fresh.binding.snapshotId), "verified hot candidate");
  await ctx.owner.content(fresh.binding.snapshotId);
  assert.equal(ctx.owner.store.seedCandidates(id, fresh.binding.buildKey).length, 2);
  const prefetch = t.mock.method(ctx.owner.store, "prefetchSeed");
  const before = verify.mock.callCount();
  const [left, right] = await Promise.all([bound(ctx, root), bound(ctx, root)]);
  assert.equal(prefetch.mock.callCount(), 0, "a hot exact sibling among multiple candidates has no scan to overlap");
  assert.equal(left.workspace, warm);
  assert.equal(right.binding.snapshotId, fresh.binding.snapshotId);
  assert.deepEqual(ctx.jobsFor(root), []);
  assert.equal(verify.mock.callCount(), before, "adoption must not hash the same checkout twice");
  const captures = ctx.events.filter(e => e.type === "worktree-capture" && e.workspaceId === id);
  assert.equal(captures.length, 1);
  const captured = captures[0];
  assert.ok(captured.type === "worktree-capture" && captured.hashed === 29 && captured.sourceBytes);
  const handoffs = ctx.events.filter((e): e is Extract<OwnerEvent, { type: "worktree-handoff" }> =>
    e.type === "worktree-handoff" && e.workspaceId === id);
  assert.deepEqual(handoffs.map(e => e.outcome), ["deferred", "adopted", "reused"]);
  assert.ok(handoffs.every(e => e.captureId === captured.captureId));
  assert.equal(handoffs.at(-1)?.reusedBytes, captured.sourceBytes);
});

test("P0 handoff prefetches a sole newly verified exact candidate", async t => {
  const { dir, owners } = await ownerFixture(t, "p0-verified-");
  const ctx = await openOwner(owners, path.join(dir, "cache"), { verifyDelayMs: 1 });
  const primary = await repo(dir, "primary");
  const first = await bound(ctx, primary);
  const root = await repo(dir, "linked");
  await addMethod(root, "newMethod");
  const id = workspaceIdFor(await rootIdentityOf(root));
  await waitForFirst(await ctx.owner.workspace(root, id));
  await addMethod(primary, "newMethod");
  ctx.sources.emit(primary, serviceRel);
  const store = ctx.owner.store;
  const exact = await until(() => {
    const latest = store.binding(first.workspace.workspaceId);
    return latest && latest.snapshotId !== first.binding.snapshotId && store.isVerified(latest.snapshotId) && latest;
  }, "updated seed verification");
  assert.deepEqual(store.seedCandidates(id, exact.buildKey), [exact.snapshotId]);
  const prefetch = t.mock.method(store, "prefetchSeed");
  assert.equal((await bound(ctx, root)).binding.snapshotId, exact.snapshotId);
  assert.deepEqual(prefetch.mock.calls.map(call => call.arguments[0]), [exact.snapshotId]);
});

for (const change of ["stable", "edit", "dropped", "resume", "build-key", "new-epoch"] as const) {
  test("P0 deferred verification rechecks the original cut before delta: " + change, async t => {
    const { dir, owners } = await ownerFixture(t, "p0-recheck-");
    const ctx = await openOwner(owners, path.join(dir, "cache"));
    await bound(ctx, await repo(dir, "main"));
    const root = await repo(dir, "worktree");
    await addMethod(root, "prewarmEdit");
    const id = workspaceIdFor(await rootIdentityOf(root));
    const verify = t.mock.method(WorkspaceTracker.prototype, "verify");
    const warm = await ctx.owner.workspace(root, id);
    await waitForFirst(warm);
    assert.equal(verify.mock.callCount(), 1);
    assert.deepEqual(ctx.jobsFor(root), []);
    const prefetch = t.mock.method(ctx.owner.store, "prefetchSeed");
    if (change === "edit") {
      await addMethod(root, "afterPrewarm");
      ctx.sources.emit(root, serviceRel);
    }
    if (change === "dropped") warm.tracker.onNativeSignal(FSEVENT_FLAGS.UserDropped, root);
    if (change === "resume") warm.tracker.resume();
    if (change === "build-key") await writeFile(path.join(root, "pom.xml"), "<project><name>changed</name></project>");
    if (change === "new-epoch") await warm.tracker.restartStream();
    const first = await bound(ctx, root);
    assert.equal(verify.mock.callCount(), change === "stable" ? 1 : 2);
    if (change === "stable") assert.equal(prefetch.mock.callCount(), 0, "a known different snapshot needs no second digest");
    assert.equal(first.workspace, warm);
    assert.equal(ctx.jobsFor(root).length, 1);
    assert.equal(ctx.jobsFor(root)[0].kind, change === "build-key" ? "full" : "refresh");
    assert.equal(rounds(ctx, id)[0].actualBuildMode, change === "build-key" ? "full" : "delta");
    const content = await readSnapshotContent(ctx.owner.store.layout, first.binding.snapshotId);
    assert.equal(content.entries.get(serviceRel)?.hash, createHash("sha256").update(await readFile(path.join(root, serviceRel))).digest("hex"));
  });
}

for (const mutation of ["edit", "branch", "replace"] as const) {
  test("S5b blocks a checkout change before initial binding rename: " + mutation, async t => {
    const { dir, owners } = await ownerFixture(t, "s5b-stale-");
    const main = await repo(dir, "main");
    const root = await repo(dir, "linked");
    let armed = false;
    const ctx = await openOwner(owners, path.join(dir, "cache"), { faultAt: async point => {
      if (!armed || point !== "binding-tmp-written") return;
      armed = false;
      if (mutation === "replace") {
        renameSync(root, path.join(dir, "old"));
        await repo(dir, "linked");
      } else if (mutation === "edit") {
        await addMethod(root, "newCheckout");
        ctx.sources.emit(root, serviceRel);
      } else {
        const current = ctx.owner.peek(root);
        assert.ok(current);
        current.tracker.onNativeSignal(FSEVENT_FLAGS.MustScanSubDirs, root);
      }
    } });
    const baseline = await bound(ctx, main);
    const id = workspaceIdFor(await rootIdentityOf(root));
    armed = true;
    const prewarm = await ctx.owner.workspace(root, id);
    await waitForFirst(prewarm);
    assert.equal(armed, false);
    assert.equal(ctx.owner.store.binding(id), undefined);
    assert.equal(rounds(ctx, id).length, 1);
    const demanded = await bound(ctx, root);
    if (mutation === "replace") assert.notEqual(demanded.workspace.workspaceId, id);
    if (mutation === "edit") assert.notEqual(demanded.binding.snapshotId, baseline.binding.snapshotId);
    assert.equal(demanded.workspace.trackerStatus(), "FRESH");
  });
}

test("S5b a foreground build after cold prewarm publishes its cut and keeps a later edit pending", async t => {
  const { dir, owners } = await ownerFixture(t, "s5b-adopt-");
  const root = await repo(dir, "linked");
  let edited = false;
  const ctx = await openOwner(owners, path.join(dir, "cache"), { faultAt: async point => {
    if (!edited && point === "binding-tmp-written") {
      edited = true;
      await addMethod(root, "duringBuild");
      ctx.sources.emit(root, serviceRel);
    }
  } });
  const id = workspaceIdFor(await rootIdentityOf(root));
  const warm = await ctx.owner.workspace(root, id);
  await waitForFirst(warm);
  assert.equal(ctx.jobsFor(root).length, 0);
  let atPublication: string | undefined;
  warm.onPublished(() => { atPublication ??= warm.trackerStatus(); });
  const first = await bound(ctx, root);
  assert.equal(first.workspace, warm);
  assert.equal(edited, true);
  assert.equal(rounds(ctx, id)[0].outcome, "published");
  assert.equal(atPublication, "STALE");
  assert.equal(first.workspace.trackerStatus(), "FRESH");
});

test("a prewarmed checkout batches the first save but independently verifies a later signal", async t => {
  const { dir, owners } = await ownerFixture(t, "checkout-save-");
  const ctx = await openOwner(owners, path.join(dir, "cache"), { roundDelayMs: undefined });
  await bound(ctx, await repo(dir, "main"));
  const root = await repo(dir, "worktree");
  const id = workspaceIdFor(await rootIdentityOf(root));
  const workspace = await ctx.owner.workspace(root, id);
  await waitForFirst(workspace);
  await bound(ctx, root);
  const before = rounds(ctx, id).length;
  ctx.sources.emit(root, ".git/index");
  await addMethod(root, "firstSave");
  ctx.sources.emit(root, serviceRel);
  ctx.sources.emit(root, serviceRel);
  await bound(ctx, root);
  assert.equal(ctx.jobsFor(root).length, 1);
  const observed = () => rounds(ctx, id).slice(before).map(e => [e.outcome, e.hashed]);
  assert.deepEqual(observed(), [["published", 1]]);
  ctx.sources.emit(root, serviceRel);
  await bound(ctx, root);
  assert.equal(ctx.jobsFor(root).length, 1);
  assert.deepEqual(observed(), [["published", 1], ["noop", 1]]);
});

test("a repeated path hint after delta publication reuses the committed mac3 identity", async t => {
  const { dir, owners } = await ownerFixture(t, "ilv2-owner-seed-");
  const main = await repo(dir, "main");
  const ctx = await openOwner(owners, path.join(dir, "cache"));
  const first = await bound(ctx, main);
  await addMethod(main, "sameContents");
  ctx.sources.emit(main, serviceRel);
  const edit = await bound(ctx, main);
  assert.notEqual(edit.binding.snapshotId, first.binding.snapshotId);
  const { MemberManifest } = await import("./member-manifest.js");
  const values = t.mock.method(MemberManifest.prototype, "values");
  ctx.sources.emit(main, serviceRel);
  const repeated = await bound(ctx, main);
  assert.ok(repeated.binding.bindingVersion > edit.binding.bindingVersion);
  assert.equal(repeated.binding.snapshotId, edit.binding.snapshotId);
  assert.equal(repeated.binding.contentManifestId, edit.binding.contentManifestId);
  assert.equal(values.mock.callCount(), 0);
});

test("owner reuses a closed delta job's process across roots and reaps it on shutdown", async t => {
  const { dir, owners } = await ownerFixture(t, "w7-builder-");
  const ctx = await openOwner(owners, path.join(dir, "cache"), { startBuild: undefined });
  const pids: number[] = [];
  for (const name of ["甲", "乙"]) {
    const root = await repo(dir, name);
    const { workspace, binding } = await bound(ctx, root);
    await addMethod(root, "edit" + name);
    ctx.sources.emit(root, serviceRel);
    const next = await until(() => {
      const current = ctx.owner.store.binding(workspace.workspaceId);
      return current && current.snapshotId !== binding.snapshotId && workspace.trackerStatus() === "FRESH" && current;
    }, "delta publication");
    const content = await readSnapshotContent(ctx.owner.store.layout, next.snapshotId);
    assert.equal(content.entries.get(serviceRel)?.hash, createHash("sha256").update(await readFile(path.join(root, serviceRel))).digest("hex"));
    const last = ctx.events.flatMap(e => e.type === "scheduler" ? [e.event as BuildSchedulerEvent] : [])
      .filter(e => e.type === "dispatched" && e.workspaceId === workspace.workspaceId).at(-1);
    assert.ok(last?.type === "dispatched" && last.kind === "delta" && last.pid);
    pids.push(last.pid);
  }
  assert.equal(pids[0], pids[1]);
  await ctx.owner.stop();
  for (const pid of pids) assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
});
