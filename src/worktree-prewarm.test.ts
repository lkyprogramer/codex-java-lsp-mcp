import assert from "node:assert/strict";
import { readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { JavaLspApplication } from "./application.js";
import { JavaLspHttpServer } from "./http-server.js";
import { IndexOwner } from "./java-index/snapshot/index-owner.js";
import { DeadlineBudget } from "./runtime/deadline-budget.js";
import { ownerEndpointFile } from "./stdio-owner-proxy.js";
import { deferred } from "./test-support/deferred.test.js";
import { createGitWorktreeFamily } from "./test-support/git-worktree.test.js";
import { javaStatusFromMemory } from "./tools/status.js";
import type { WorktreePrewarmEvent } from "./worktree-prewarm-telemetry.js";

test("S5b advertises a private per-owner capability and rejects unsigned and browser worktree requests", async t => {
  const { primary, linked } = await createGitWorktreeFamily();
  const root = path.dirname(primary);
  const before = process.env.JAVA_LSP_CACHE_BASE;
  process.env.JAVA_LSP_CACHE_BASE = path.join(root, "cache");
  const config = path.join(root, "projects.json");
  await writeFile(config, JSON.stringify({ aliases: [{ id: "main", root: primary }] }));
  const events: WorktreePrewarmEvent[] = [];
  const application = new JavaLspApplication({ projectsConfigPath: config, transportMode: "streamable_http", index: false,
    onWorktreePrewarmEvent: event => { events.push(event); } });
  const origin = "http://127.0.0.1:4123";
  const server = new JavaLspHttpServer({ application, port: 0, allowedOrigins: [origin] });
  t.after(async () => {
    await server.shutdown();
    if (before === undefined) delete process.env.JAVA_LSP_CACHE_BASE;
    else process.env.JAVA_LSP_CACHE_BASE = before;
    await rm(root, { recursive: true, force: true });
  });
  const { url } = await server.start();
  const file = ownerEndpointFile();
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  const record = JSON.parse(await readFile(file, "utf8"));
  assert.match(record.worktreeToken ?? "", /^[0-9a-f]{64}$/);
  const { worktreeNotice } = await import("./worktree-prewarm.js");
  const notice = await worktreeNotice(linked);
  assert.ok(notice);
  const route = new URL("/internal/worktree-ready", url);
  const auth = { authorization: "Bearer " + record.worktreeToken };
  const post = async (headers: Record<string, string>, body: object = notice, suffix = "") =>
    (await fetch(route.href + suffix, { method: "POST", headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify(body) })).status;
  const control = new URL("/internal/worktree-checkout", url);
  const create = (headers: Record<string, string>, body: object) => fetch(control, { method: "POST",
    headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(body) });
  const abandon = { operation: "abandon", ticket: "a".repeat(64) };
  assert.equal((await create({}, abandon)).status, 403);
  assert.equal((await create({ ...auth, origin }, abandon)).status, 403);
  assert.equal((await create(auth, { ...abandon, path: linked })).status, 400);
  assert.deepEqual(await (await create(auth, abandon)).json(), { accepted: false, reason: "unknown-ticket" });
  assert.equal(await post({}), 403);
  assert.equal(await post({ authorization: "Bearer wrong" }), 403);
  assert.equal(await post({ ...auth, origin }), 403);
  assert.equal(await post(auth, notice, "?unexpected"), 404);
  assert.equal(await post(auth, { ...notice, slot: "../bad" }), 400);
  assert.equal(await post(auth, { ...notice, repoRoot: linked }), 400);
  assert.equal(await post(auth, { ...notice, familyHash: "f".repeat(12) }), 204);
  assert.deepEqual(events.map(event => {
    const { type, source, workspaceId, outcome } = event;
    return { type, source, workspaceId, outcome, reason: "reason" in event ? event.reason : undefined };
  }), [
    { type: "worktree-notice", source: "creator", workspaceId: notice.workspaceId, outcome: "rejected", reason: "ineligible-checkout" }
  ]);
  assert.equal(JSON.stringify(events).includes(linked), false);
  assert.equal(JSON.stringify(events).includes(record.worktreeToken), false);
  assert.equal(application.runtimes.retainedRepoRoots().size, 0);
  await server.drain();
  assert.equal(await post(auth), 503);
});

test("S5b notification requires matching checkout identity, live registration, checked-out Java and current aliases", async t => {
  const { primary, linked } = await createGitWorktreeFamily();
  t.after(() => rm(path.dirname(primary), { recursive: true, force: true }));
  const { registeredWorktree, worktreeNotice, worktreeNoticeSchema } = await import("./worktree-prewarm.js");
  const { AliasRegistry } = await import("./alias-registry.js");
  const root = await stat(linked);
  assert.equal(await worktreeNotice(linked, "1:1"), undefined);
  const notice = await worktreeNotice(linked, root.dev + ":" + root.ino);
  assert.ok(notice);
  assert.equal(await worktreeNotice(primary), undefined);
  for (const slot of ["", "..", "/etc", "x/y", "x\\y", "x".repeat(256)]) {
    assert.equal(worktreeNoticeSchema.safeParse({ ...notice, slot }).success, false);
  }
  assert.equal(worktreeNoticeSchema.safeParse({ ...notice, extra: "unexpected" }).success, false);
  assert.equal(worktreeNoticeSchema.safeParse({ ...notice, slot: "汉".repeat(255) }).success, true);
  const config = path.join(primary, "projects.json");
  const registry = new AliasRegistry(config);
  assert.equal(await registeredWorktree(registry, notice), undefined);
  const valid = JSON.stringify({ aliases: [{ id: "main", root: primary, pinned: false }] });
  await writeFile(config, valid);
  assert.equal(await registeredWorktree(registry, notice), linked);
  assert.deepEqual(registry.pinnedAliases(), []);
  assert.equal(await registeredWorktree(registry, { ...notice, workspaceId: "w-" + "a".repeat(40) }), undefined);
  await writeFile(config, "{");
  assert.equal(await registeredWorktree(registry, notice), undefined);
  await writeFile(config, valid + "\n");
  await rm(path.join(linked, "src/main/java/demo/A.java"));
  assert.equal(await worktreeNotice(linked), undefined);
  assert.equal(await registeredWorktree(registry, notice), undefined);
  await rm(path.join(primary, ".git/worktrees", notice.slot, "gitdir"));
  assert.equal(await registeredWorktree(registry, notice), undefined);
});

test("S5b a verified checkout refreshes a path cached before registration", async t => {
  const { primary, linked } = await createGitWorktreeFamily();
  const { rename } = await import("node:fs/promises");
  const { worktreeNotice } = await import("./worktree-prewarm.js");
  const config = path.join(primary, "aliases.json");
  await writeFile(config, JSON.stringify({ aliases: [{ id: "primary", root: primary }] }));
  const app = new JavaLspApplication({ transportMode: "streamable_http", projectsConfigPath: config, index: false });
  t.after(async () => {
    await app.close();
    await rm(path.dirname(primary), { recursive: true, force: true });
  });
  await app.initialize();
  await rename(linked, linked + "-before");
  const selector = { repoRoot: linked };
  assert.equal((await app.resolver.resolve(selector)).worktree.isLinkedWorktree, false);
  await rename(linked + "-before", linked);
  const notice = await worktreeNotice(linked);
  assert.ok(notice);
  await app.runtimes.prewarmRepo(selector, notice.workspaceId);
  const current = (await app.resolver.resolve(selector)).worktree;
  assert.equal(current.familyHash, notice.familyHash);
  assert.equal(current.isLinkedWorktree, true);
});

for (const failFence of [false, true]) test(failFence ? "P0 failed dispatch records failed instead of unbound" : "S5b status directs a query after cold speculative preparation settles without a binding", async t => {
  const { primary, linked } = await createGitWorktreeFamily();
  const root = path.dirname(primary);
  const cache = path.join(root, "cache");
  const config = path.join(root, "projects.json");
  const before = process.env.JAVA_LSP_CACHE_BASE;
  process.env.JAVA_LSP_CACHE_BASE = cache;
  const { worktreeNotice } = await import("./worktree-prewarm.js");
  const settled = deferred<void>();
  const events: WorktreePrewarmEvent[] = [];
  let application: JavaLspApplication | undefined;
  let owner: IndexOwner | undefined;
  t.after(async () => {
    try { await application?.close(); } finally {
      if (before === undefined) delete process.env.JAVA_LSP_CACHE_BASE;
      else process.env.JAVA_LSP_CACHE_BASE = before;
      await owner?.stop();
    }
    await rm(root, { recursive: true, force: true });
  });
  await writeFile(config, JSON.stringify({ aliases: [{ id: "primary", root: primary, pinned: false }] }));
  const notice = await worktreeNotice(linked);
  assert.ok(notice);
  const opened = await IndexOwner.open({ cacheRoot: cache, trackerSource: () => async () => ({
    epoch: "a".repeat(32), fence: async () => { if (failFence) throw new Error("dispatch failure"); }, stop: async () => {}, closed: new Promise<void>(() => undefined)
  }) });
  owner = opened;
  application = new JavaLspApplication({ projectsConfigPath: config, transportMode: "streamable_http", index: async () => opened,
    onWorktreePrewarmEvent: event => {
      events.push(event);
      if (event.type === "worktree-prewarm-settled") settled.resolve();
    } });
  await application.initialize();
  const selector = { repoRoot: linked };
  assert.equal(await application.prewarmWorktree(notice), true);
  await DeadlineBudget.fromTimeout(30_000).race("speculative preparation", settled.promise);
  const workspace = opened.peek(linked);
  assert.ok(workspace);
  assert.deepEqual(events.map(event => [event.type, event.outcome, event.attemptId, event.workspaceId]), [
    ["worktree-notice", "accepted", 1, notice.workspaceId],
    ["worktree-admission", "admitted", 1, notice.workspaceId],
    ["worktree-prewarm-settled", failFence ? "failed" : "unbound", 1, notice.workspaceId]
  ]);
  const completion = events[2];
  assert.equal(completion.type === "worktree-prewarm-settled" && completion.trackerEpoch, workspace.trackerEpoch);
  assert.equal(workspace.roundInFlight, false);
  assert.equal(opened.store.binding(notice.workspaceId), undefined);
  if (failFence) {
    assert.equal(workspace.status().lastRound?.outcome, "failed");
    return;
  }
  for (const start of [false, true]) {
    const result: ReturnType<typeof javaStatusFromMemory> = await application.runtimes.statusOnly(
      selector, async state => javaStatusFromMemory(state, { start }));
    assert.deepEqual(result.indexView, { state: "NOT_READY" });
    const preparation = result.indexPreparation;
    assert.ok(preparation && typeof preparation === "object" && "state" in preparation && "instructions" in preparation);
    assert.equal(preparation.state, "NOT_STARTED");
    assert.match(String(preparation.instructions), /Run the intended static query now.*java_symbol.*java_impact/);
    assert.equal("nextAction" in preparation, false);
    assert.equal("retryAfterMs" in preparation, false);
  }
  await application.runtimes.shutdown(linked);
  assert.equal(opened.peek(linked), undefined);
  assert.equal(await application.prewarmWorktree(notice), false);
  const duplicate = events.at(-1);
  assert.ok(duplicate?.type === "worktree-notice" && duplicate.outcome === "rejected");
  assert.equal(duplicate.reason, "duplicate");
  assert.equal(opened.peek(linked), undefined);
});

test("S5b a foreground request arriving while the owner opens takes priority without waiting for prewarm", async t => {
  const { primary, linked } = await createGitWorktreeFamily();
  const root = path.dirname(primary);
  const config = path.join(root, "projects.json");
  const before = process.env.JAVA_LSP_CACHE_BASE;
  process.env.JAVA_LSP_CACHE_BASE = path.join(root, "cache");
  const opened = await IndexOwner.open({ cacheRoot: process.env.JAVA_LSP_CACHE_BASE, gc: false });
  const opening = deferred<void>();
  const releaseOwner = deferred<void>();
  const releaseForeground = deferred<void>();
  const admission = deferred<WorktreePrewarmEvent>();
  const application = new JavaLspApplication({ projectsConfigPath: config, transportMode: "streamable_http",
    index: async () => {
      opening.resolve();
      await releaseOwner.promise;
      return opened;
    },
    onWorktreePrewarmEvent: event => {
      if (event.type === "worktree-admission") admission.resolve(event);
    } });
  t.after(async () => {
    releaseOwner.resolve();
    releaseForeground.resolve();
    try { await application.close(); } finally {
      if (before === undefined) delete process.env.JAVA_LSP_CACHE_BASE;
      else process.env.JAVA_LSP_CACHE_BASE = before;
      await opened.stop();
      await rm(root, { recursive: true, force: true });
    }
  });
  await writeFile(config, JSON.stringify({ aliases: [{ id: "primary", root: primary }] }));
  const { worktreeNotice } = await import("./worktree-prewarm.js");
  const notice = await worktreeNotice(linked);
  assert.ok(notice);
  await application.initialize();
  assert.equal(await application.prewarmWorktree(notice), true);
  const budget = DeadlineBudget.fromTimeout(30_000);
  await budget.race("owner opening", opening.promise);
  const foreground = application.runRequest(() => releaseForeground.promise);
  try {
    releaseOwner.resolve();
    const decision = await budget.race("runtime admission", admission.promise);
    assert.ok(decision.type === "worktree-admission" && decision.outcome === "skipped");
    assert.equal(decision.reason, "foreground-busy");
    assert.equal(opened.peek(linked), undefined);
  } finally {
    releaseForeground.resolve();
    await foreground;
  }
});
