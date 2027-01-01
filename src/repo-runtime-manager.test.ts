import assert from "node:assert/strict";
import { once } from "node:events";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Worker } from "node:worker_threads";
import { RepoRuntimeManager, type IndexOwnerSource, type ManagedToolContext } from "./repo-runtime-manager.js";
import { JavaIntelligenceError } from "./runtime/intelligence-error.js";
import { isJavaIndexPrewarmReady } from "./java-index/java-index-client-api.js";
import { repoCacheRoot } from "./repo-layout.js";
import { deferred } from "./test-support/deferred.test.js";
import type { ResolvedRepo } from "./repo-resolver.js";
import type { RepoOwnershipLease, RepoOwnershipProvider } from "./repo-ownership-lease.js";
import {
  defaultLeaseClockDeps,
  FileCrossProcessLeaseStore,
  NoopCrossProcessLeaseStore,
  type CrossProcessLeaseStore,
  type LeaseHandle
} from "./cross-process-lease.js";
import { IndexOwner, type PublishEvent } from "./java-index/snapshot/index-owner.js";
import { FSEVENT_FLAGS } from "./java-index/snapshot/workspace-tracker.js";
import { ownerFixture } from "./test-support/owner-fixture.js";
import { startBuildProcess } from "./index-builder/build-process.js";
import { recordToolInvocation, withTelemetryRequestScope } from "./telemetry/impact-telemetry.js";

test("requests wait for overflow retirement before acquiring a replacement runtime", async t => {
  const owner = new FakeOwner();
  const manager = managerWith({ maxRuntimeEntries: 1 }, owner.source());
  const started = deferred<void>();
  const release = deferred<void>();
  const retire = owner.retire.bind(owner);
  owner.retire = async root => {
    started.resolve();
    await release.promise;
    await retire(root);
  };
  t.after(async () => {
    release.resolve();
    await manager.shutdownAll();
  });

  const selector = { repoRoot: "/repo-a" };
  owner.bindings.set("wsrepoa", { snapshotId: "snap-1" });
  await manager.prewarmRepo(selector);
  const victim = await manager.contextFor(selector);
  await manager.contextFor({ repoRoot: "/repo-b" });
  await started.promise;

  const timedOut = await recordRetirementRequest(selector, () =>
    manager.withContext(selector, async () => {}, {
      requestOptions: { mode: "balanced", semanticPolicy: "auto", deadlineMs: 50 }
    })
  );
  assert.ok(timedOut.failure instanceof JavaIntelligenceError);
  assert.match(timedOut.failure.message, /runtime\.retire/);
  assert.equal(timedOut.row.errorCode, "DEADLINE_EXCEEDED");
  assert.equal(timedOut.row.failureStage, "runtime.retire");
  assert.equal(timedOut.row.retireStep, "workspace-stop");
  assert.ok(typeof timedOut.row.retireWaitMs === "number" && timedOut.row.retireWaitMs > 0);

  release.resolve();
  assert.notEqual(await manager.contextFor(selector), victim);
  assert.equal(owner.retired[0], selector.repoRoot);
});

test("retirement waiters record shared progress independently when one request is cancelled", async t => {
  const selector = { repoRoot: "/repo-退出证据" };
  const owner = new FakeOwner();
  const workspaceStarted = deferred<void>();
  const workspaceRelease = deferred<void>();
  const leaseStarted = deferred<void>();
  const leaseRelease = deferred<void>();
  const cancel = new AbortController();
  const retire = owner.retire.bind(owner);
  owner.retire = async root => {
    workspaceStarted.resolve();
    await workspaceRelease.promise;
    await retire(root);
  };
  class BlockingLeaseStore extends NoopCrossProcessLeaseStore {
    override async acquireRuntime(): Promise<LeaseHandle> {
      return { ...fakeLeaseHandle(), async release() {
        leaseStarted.resolve();
        await leaseRelease.promise;
      } };
    }
  }
  const manager = new RepoRuntimeManager(fakeResolver(),
    { index: owner.source(), idleTtlMs: 0, pressureIntervalMs: 0 },
    fakeContext, recordingOwnership().provider, new BlockingLeaseStore());
  t.after(async () => {
    workspaceRelease.resolve();
    leaseRelease.resolve();
    cancel.abort();
    await manager.shutdownAll();
  });

  owner.bindings.set("wsrepo", { snapshotId: "snap-1" });
  await manager.prewarmRepo(selector);
  const previous = await manager.contextFor(selector);
  const retirement = manager.shutdown(selector.repoRoot);
  await workspaceStarted.promise;
  let background: Promise<ManagedToolContext> | undefined;
  const cancellation = recordRetirementRequest(selector, () => {
    background = manager.withContext(selector, async context => context, { signal: cancel.signal });
    return Promise.race([
      background,
      once(cancel.signal, "abort").then(() => { throw new JavaIntelligenceError("CANCELLED", selector.repoRoot); })
    ]);
  });
  const completion = recordRetirementRequest(selector, () => manager.contextFor(selector));
  // Let both requests reach the pending retirement before advancing the shared operation.
  await new Promise<void>(resolve => setImmediate(resolve));
  workspaceRelease.resolve();
  await leaseStarted.promise;
  cancel.abort();

  const cancelled = await cancellation;
  assert.equal(cancelled.row.errorCode, "CANCELLED");
  assert.equal(cancelled.row.failureStage, "runtime.retire");
  assert.equal(cancelled.row.retireStep, "lease-release");
  assert.ok(typeof cancelled.row.retireWaitMs === "number" && cancelled.row.retireWaitMs >= 0);
  assert.equal(JSON.stringify(cancelled.row).includes(selector.repoRoot), false);

  leaseRelease.resolve();
  await retirement;
  const completed = await completion;
  assert.ok(background);
  await assert.rejects(background, { code: "CANCELLED" });
  assert.equal(completed.failure, undefined);
  assert.ok(completed.value);
  assert.notEqual(completed.value, previous);
  assert.equal(completed.row.failureStage, undefined);
  assert.equal(completed.row.retireStep, "cache-flush");
  assert.ok(typeof completed.row.retireWaitMs === "number" && completed.row.retireWaitMs >= 0);
  assert.deepEqual(owner.retired, [selector.repoRoot]);
});

function recordRetirementRequest<T>(selector: { repoRoot: string }, operation: () => Promise<T>) {
  return withTelemetryRequestScope(async () => {
    let value: T | undefined;
    let failure: unknown;
    try {
      value = await operation();
    } catch (error) {
      failure = error;
    }
    const rows: Record<string, unknown>[] = [];
    recordToolInvocation({
      tool: "java_impact", args: selector, value, elapsedMs: 0, error: failure !== undefined, failure, env: {},
      sink: { record: row => rows.push(row), flush() {} }
    });
    const [row] = rows;
    assert.equal(rows.length, 1);
    assert.ok(row);
    return { row, value, failure };
  });
}

test("isJavaIndexPrewarmReady requires durable snapshot or complete coverage without background work", () => {
  const base = {
    state: "READY" as const,
    indexedGeneration: 1,
    files: 2,
    types: 1,
    methods: 1,
    edges: 0,
    snapshotBytes: 1,
    pendingForeground: 0,
    pendingBackground: 0,
    coverage: [{
      root: "src",
      generation: 1,
      state: "COMPLETE" as const,
      discoveredFiles: 2,
      indexedFiles: 2,
      failedFiles: 0,
      recoveredFiles: 0,
      extractorVersion: "test"
    }],
    resourceCoverage: []
  };
  assert.equal(isJavaIndexPrewarmReady({ ...base, pendingBackground: 1 }), false);
  assert.equal(isJavaIndexPrewarmReady({
    ...base,
    files: 0,
    coverage: [],
    snapshot: { state: "EMPTY" }
  }), false);
  assert.equal(isJavaIndexPrewarmReady({
    ...base,
    snapshot: { state: "DURABLE", durableGeneration: 1, durableManifestFingerprint: "m" }
  }), true);
  assert.equal(isJavaIndexPrewarmReady(base), true);
});

test("prewarmRepo opens only pinned repos", async () => {
  const manager = new RepoRuntimeManager(fakeResolver(false), {
    index: false, idleTtlMs: 100000, pressureIntervalMs: 0
  }, fakeContext, undefined, new NoopCrossProcessLeaseStore());
  await manager.prewarmRepo({ repoRoot: "/repo-a" });
  assert.equal(manager.activeRepos().length, 0);
  await manager.shutdownAll();
});

test("two concurrent contextFor calls share one runtime", async () => {
  let contextCalls = 0;
  const manager = new RepoRuntimeManager(
    fakeResolver(),
    { index: false, idleTtlMs: 100000, pressureIntervalMs: 0, requestTimeoutMs: 5000 },
    resolved => { contextCalls += 1; return fakeContext(resolved); },
    undefined,
    new NoopCrossProcessLeaseStore()
  );

  const [a, b] = await Promise.all([
    manager.contextFor({ repoRoot: "/repo-a" }),
    manager.contextFor({ repoRoot: "/repo-a" })
  ]);

  assert.equal(a, b, "both callers receive the same context");
  assert.equal(contextCalls, 1, "the runtime is created once");
});

test("request-path cache stamps (sync meta I/O) run once per interval, not per request", async t => {
  const base = mkdtempSync(path.join(tmpdir(), "runtime-touch-"));
  const repoRoot = realpathSync(mkdtempSync(path.join(tmpdir(), "runtime-touch-repo-")));
  const previousBase = process.env.JAVA_LSP_CACHE_BASE;
  process.env.JAVA_LSP_CACHE_BASE = base;
  t.after(() => {
    if (previousBase === undefined) delete process.env.JAVA_LSP_CACHE_BASE; else process.env.JAVA_LSP_CACHE_BASE = previousBase;
    rmSync(base, { recursive: true, force: true });
    rmSync(repoRoot, { recursive: true, force: true });
  });
  const manager = new RepoRuntimeManager(
    fakeResolver(),
    { index: false, idleTtlMs: 100000, pressureIntervalMs: 0, requestTimeoutMs: 5000 },
    fakeContext,
    undefined,
    new NoopCrossProcessLeaseStore()
  );
  const meta = path.join(repoCacheRoot(repoRoot), "repo-meta.json");
  await manager.contextFor({ repoRoot });
  assert.equal(typeof JSON.parse(readFileSync(meta, "utf8")).lastRequestAt, "string", "the first request stamps the cache");
  rmSync(meta);
  for (let index = 0; index < 5; index += 1) await manager.contextFor({ repoRoot });
  assert.equal(existsSync(meta), false, "later requests within the interval do not rewrite the stamp");
});

test("the first runtime creator honors its deadline without cancelling shared creation", async () => {
  const leaseGate = deferred<LeaseHandle>();
  let acquireCalls = 0;
  class BlockingRuntimeLeaseStore extends NoopCrossProcessLeaseStore {
    override async acquireRuntime(): Promise<LeaseHandle> {
      acquireCalls += 1;
      return leaseGate.promise;
    }
  }
  const manager = new RepoRuntimeManager(
    fakeResolver(),
    { index: false, idleTtlMs: 100000, pressureIntervalMs: 0, requestTimeoutMs: 5000 },
    fakeContext,
    undefined,
    new BlockingRuntimeLeaseStore()
  );

  const short = manager.withContext(
    { repoRoot: "/repo-a" },
    async () => "short",
    { requestOptions: { mode: "balanced", semanticPolicy: "auto", deadlineMs: 20 } }
  );
  await delay(5);
  const long = manager.withContext(
    { repoRoot: "/repo-a" },
    async () => "long",
    { requestOptions: { mode: "balanced", semanticPolicy: "auto", deadlineMs: 500 } }
  );
  let leaseReleased = false;
  const releaseTimer = setTimeout(() => {
    leaseReleased = true;
    leaseGate.resolve(fakeLeaseHandle());
  }, 80);

  await assert.rejects(
    () => short,
    (error: unknown) => error instanceof JavaIntelligenceError
      && error.code === "DEADLINE_EXCEEDED"
      && /runtime\.create/.test(error.message)
      && leaseReleased === false
  );
  assert.equal(await long, "long", "the shared creation continues for a caller with budget remaining");
  clearTimeout(releaseTimer);
  assert.equal(acquireCalls, 1, "both callers share the same runtime creation");

  await manager.shutdownAll();
});

test("a runtime creation hard-cap retires a stuck lease singleflight so a later request can recover", async () => {
  let acquireCalls = 0;
  class OneStuckRuntimeLeaseStore extends NoopCrossProcessLeaseStore {
    override async acquireRuntime(): Promise<LeaseHandle> {
      acquireCalls += 1;
      if (acquireCalls === 1) return new Promise<LeaseHandle>(() => undefined);
      return fakeLeaseHandle();
    }
  }
  const manager = new RepoRuntimeManager(
    fakeResolver(),
    { index: false, idleTtlMs: 100000, pressureIntervalMs: 0, requestTimeoutMs: 30 },
    fakeContext,
    undefined,
    new OneStuckRuntimeLeaseStore()
  );

  await assert.rejects(
    () => manager.withContext(
      { repoRoot: "/repo-a" },
      async () => undefined,
      { requestOptions: { mode: "balanced", semanticPolicy: "auto", deadlineMs: 20 } }
    ),
    (error: unknown) => error instanceof JavaIntelligenceError && error.code === "DEADLINE_EXCEEDED"
  );
  await delay(30);

  const recovered = await manager.withContext(
    { repoRoot: "/repo-a" },
    async () => "recovered",
    { requestOptions: { mode: "balanced", semanticPolicy: "auto", deadlineMs: 200 } }
  );
  assert.equal(recovered, "recovered");
  assert.equal(acquireCalls, 2, "the expired shared creation is removed before the retry");

  await manager.shutdownAll();
});

test("initialize() singleflights lease store opening and a degraded store still leaves the fast path usable", async () => {
  let openCalls = 0;
  const degradedLeaseStore: CrossProcessLeaseStore = {
    async open() {
      openCalls += 1;
      throw new Error("disk full");
    },
    async acquireRuntime() { throw new Error("not used by this test"); },
    async acquireSweep() { throw new Error("not used by this test"); },
    async acquireBuild() { throw new Error("not used by this test"); },
    async activeRuntimeCount() { return 0; },
    async status() {
      return {
        opened: false, configuredSweepSlots: 0,
        requestedSweepSlots: 0, capacityConflict: false,
        runtimeLeases: 0, claimedSweepSlots: 0,
        claimedBuildSlots: 0,
        staleLeaseReclaims: 0
      };
    }
  };
  const manager = new RepoRuntimeManager(
    fakeResolver(),
    { index: false, idleTtlMs: 100000, pressureIntervalMs: 0, requestTimeoutMs: 5000 },
    fakeContext,
    undefined,
    degradedLeaseStore
  );

  await Promise.all([manager.initialize(), manager.initialize()]);
  assert.equal(openCalls, 1, "open() runs once even under concurrent initialize() calls");

  const status = await manager.leaseStatus();
  assert.match(status.initError ?? "", /disk full/);

  let handlerRan = false;
  await manager.withContext({ repoRoot: "/repo-a" }, async () => { handlerRan = true; }, {});
  assert.equal(handlerRan, true, "a degraded lease store does not block the fast/lexical path");
});

test("a live runtime holds a runtime lease so activeRuntimeCount reflects it, and shutdown releases it", async () => {
  const leaseRoot = mkdtempSync(path.join(tmpdir(), "runtime-lease-"));
  const leaseStore = new FileCrossProcessLeaseStore(leaseRoot, defaultLeaseClockDeps());
  await leaseStore.open({ sweepSlots: 1 });
  const manager = new RepoRuntimeManager(
    fakeResolver(),
    { index: false, idleTtlMs: 100000, pressureIntervalMs: 0, requestTimeoutMs: 5000 },
    fakeContext,
    undefined,
    leaseStore
  );

  await manager.withContext({ repoRoot: "/repo-a" }, async () => undefined, {});
  assert.equal(await leaseStore.activeRuntimeCount(), 1, "the live runtime registered a runtime lease");

  await manager.shutdown("/repo-a");
  assert.equal(await leaseStore.activeRuntimeCount(), 0, "shutdown released the runtime lease");
});

test("fully stopped idle runtimes are removed from the runtime map beyond the retention bound", async () => {
  const manager = managerWith({ maxRetainedStoppedRepos: 2 });

  for (const repo of ["/repo-a", "/repo-b", "/repo-c"]) {
    await manager.withContext({ repoRoot: repo }, async () => undefined);
    await manager.shutdown(repo);
  }

  assert.equal(manager.activeRepos().length, 2, "only the bound's worth of stopped repos are retained");
  assert.equal(manager.hasRuntime("/repo-a"), false, "the oldest stopped repo is evicted");
  assert.equal(manager.hasRuntime("/repo-b"), true);
  assert.equal(manager.hasRuntime("/repo-c"), true);
});

type FakeWorkspace = { workspaceId: string; canonicalRoot: string; viewState: () => "STALE"; tracker: { latestLayout: () => undefined } };

class FakeOwner {
  opens = 0;
  workspaceCalls = 0;
  admitRequest(): () => void { return () => {}; }
  stops = 0;
  readonly retired: string[] = [];
  readonly workspaces = new Map<string, FakeWorkspace>();
  readonly bindings = new Map<string, unknown>();
  private readonly listeners = new Set<(event: PublishEvent) => void>();
  readonly store = { binding: (workspaceId: string) => this.bindings.get(workspaceId) };

  source(): IndexOwnerSource {
    return async () => { this.opens += 1; return this as never; };
  }
  onPublished(listener: (event: PublishEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  async workspace(canonicalRoot: string): Promise<FakeWorkspace> {
    this.workspaceCalls += 1;
    let workspace = this.workspaces.get(canonicalRoot);
    if (!workspace) {
      workspace = { workspaceId: `ws${canonicalRoot.replace(/\W/g, "")}`, canonicalRoot, viewState: () => "STALE" as const,
        tracker: { latestLayout: () => undefined } };
      this.workspaces.set(canonicalRoot, workspace);
    }
    return workspace;
  }
  peek(canonicalRoot: string): FakeWorkspace | undefined { return this.workspaces.get(canonicalRoot); }
  acquireBound(): undefined { return undefined; }
  tryRetireIdle(canonicalRoot: string): Promise<void> { return this.retire(canonicalRoot); }
  async retire(canonicalRoot: string): Promise<void> {
    this.retired.push(canonicalRoot);
    this.workspaces.delete(canonicalRoot);
  }
  async stop(): Promise<void> { this.stops += 1; }
  publish(event: PublishEvent): void {
    for (const listener of [...this.listeners]) listener(event);
  }
}

function publishEvent(canonicalRoot: string, overrides: Partial<PublishEvent> = {}): PublishEvent {
  return {
    workspaceId: `ws${canonicalRoot.replace(/\W/g, "")}`,
    canonicalRoot,
    snapshotId: "snap-2",
    previousSnapshotId: "snap-1",
    indexedGeneration: 7,
    changed: [],
    deleted: [],
    buildKeyChanged: false,
    ...overrides
  };
}

test("status without start on an unknown repo opens no owner, creates no runtime and starts nothing", async () => {
  const owner = new FakeOwner();
  const manager = managerWith({}, owner.source());
  const state = await manager.statusOnly({ repoRoot: "/repo-a" }, async value => value);
  assert.equal(state.labels.state, "NOT_READY");
  assert.deepEqual(state.indexPreparation, { state: "NOT_STARTED" });
  assert.equal(state.context, undefined);
  assert.equal(manager.hasRuntime("/repo-a"), false, "status-only never creates a runtime entry");
  assert.equal(owner.opens, 0, "the index owner is not opened by status-only");
  assert.equal(owner.workspaceCalls, 0, "no workspace tracker or build is started");
  await manager.shutdownAll();
});

test("status without start on a known repo reads memory only and never starts its workspace", async () => {
  const owner = new FakeOwner();
  const manager = managerWith({}, owner.source());
  owner.bindings.set("wsrepob", { snapshotId: "snap-1" });
  await manager.prewarmRepo({ repoRoot: "/repo-b" });
  assert.equal(owner.opens, 1);
  owner.workspaces.delete("/repo-b");
  const before = owner.workspaceCalls;
  const state = await manager.statusOnly({ repoRoot: "/repo-b" }, async value => value);
  assert.equal(state.labels.state, "NOT_READY", "a repo whose workspace is not running is NOT_READY");
  assert.ok(state.context, "the existing runtime is reported");
  assert.equal(owner.workspaceCalls, before, "status-only did not start the workspace");
  await manager.shutdownAll();
});

test("status without start on a running repo stamps no cache: no meta I/O and no git spawn", async t => {
  const base = mkdtempSync(path.join(tmpdir(), "runtime-status-"));
  const repoRoot = realpathSync(mkdtempSync(path.join(tmpdir(), "runtime-status-repo-")));
  const previousBase = process.env.JAVA_LSP_CACHE_BASE;
  process.env.JAVA_LSP_CACHE_BASE = base;
  t.after(() => {
    if (previousBase === undefined) delete process.env.JAVA_LSP_CACHE_BASE; else process.env.JAVA_LSP_CACHE_BASE = previousBase;
    rmSync(base, { recursive: true, force: true });
    rmSync(repoRoot, { recursive: true, force: true });
  });
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const owner = new FakeOwner();
  const manager = managerWith({}, owner.source());
  owner.bindings.set(`ws${repoRoot.replace(/\W/g, "")}`, { snapshotId: "snap-1" });
  await manager.prewarmRepo({ repoRoot });
  const meta = path.join(repoCacheRoot(repoRoot), "repo-meta.json");
  assert.equal(existsSync(meta), true, "the prewarm request stamped the cache");
  rmSync(meta);
  // Past the stamp interval: a request would stamp again, status must not.
  t.mock.timers.tick(61_000);
  const state = await manager.statusOnly({ repoRoot }, async value => value);
  assert.equal(state.labels.state, "STALE", "status read the running workspace's labels");
  assert.equal(existsSync(meta), false, "status-only wrote no cache meta (and ran no git for it)");
  await manager.contextFor({ repoRoot });
  assert.equal(existsSync(meta), true, "a request after the interval stamps, so the clock did move");
  await manager.shutdownAll();
});

test("prewarmRepo waits for the repo's own verified binding", async () => {
  const owner = new FakeOwner();
  const manager = managerWith({}, owner.source());
  let returned = false;
  const done = manager.prewarmRepo({ repoRoot: "/repo-a" }).then(() => { returned = true; });
  await waitFor(() => owner.workspaceCalls === 1);
  await delay(300);
  assert.equal(returned, false, "no binding yet: prewarm is still waiting");
  owner.bindings.set("wsrepoa", { snapshotId: "snap-1" });
  await done;
  await manager.shutdownAll();
});

for (const initialProfile of ["generic-java", "maven-reactor"] as const) {
  test(`first fresh request sees Java and XML roots added at the fence (${initialProfile})`, { timeout: 60_000 }, async t => {
    const { dir, owners } = await ownerFixture(t, "runtime-layout-");
    const repoRoot = path.join(dir, "repo");
    const javaRoot = "new-module/src/main/java";
    const xmlRoot = "new-module/src/main/resources";
    const mapper = `${xmlRoot}/Mapper.xml`;
    mkdirSync(repoRoot);
    const previousBase = process.env.JAVA_LSP_CACHE_BASE;
    process.env.JAVA_LSP_CACHE_BASE = path.join(dir, "cache");
    t.after(() => {
      if (previousBase === undefined) delete process.env.JAVA_LSP_CACHE_BASE;
      else process.env.JAVA_LSP_CACHE_BASE = previousBase;
    });
    const sendToWorker = Worker.prototype.postMessage;
    const postMessage = t.mock.method(Worker.prototype, "postMessage");
    let firstFence = true;
    let signalChange: ((flags: number, file: string) => void) | undefined;
    const owner = await IndexOwner.open({
      cacheRoot: path.join(dir, "cache"),
      trackerSource: () => async onSignal => {
        signalChange = onSignal;
        return {
          epoch: "layout-test",
          async fence() {
            if (!firstFence) return;
            firstFence = false;
            mkdirSync(path.join(repoRoot, javaRoot), { recursive: true });
            mkdirSync(path.join(repoRoot, xmlRoot), { recursive: true });
            writeFileSync(path.join(repoRoot, javaRoot, "Mapper.java"), "package demo; public interface Mapper { int find(); }");
            writeFileSync(path.join(repoRoot, mapper), '<mapper namespace="demo.Mapper"><select id="find">SELECT 1</select></mapper>');
          },
          async stop() {},
          closed: new Promise<void>(() => undefined)
        };
      }
    });
    owners.push(owner);
    const resolver = fakeResolver();
    let layoutProfile: ResolvedRepo["layoutProfile"] = initialProfile;
    const manager = new RepoRuntimeManager({
      async resolve(selector) {
        return { ...await resolver.resolve(selector), layoutProfile };
      }
    },
      { index: async () => owner, idleTtlMs: 0, pressureIntervalMs: 0 },
      undefined, recordingOwnership().provider, new NoopCrossProcessLeaseStore());

    try {
      await manager.prewarmRepo({ repoRoot });
      const workspace = owner.peek(repoRoot);
      assert.ok(workspace);
      await workspace.firstRoundSettled();
      const beforeRequest = await manager.statusOnly({ repoRoot }, async value => value);
      assert.deepEqual(beforeRequest.layout?.resourceRoots, initialProfile === "generic-java" ? [xmlRoot] : undefined);
      await manager.withContext({ repoRoot }, async context => {
        assert.equal(context.indexView?.state, "FRESH");
        assert.deepEqual(context.layout?.sourceRoots.map(root => root.relativePath), [javaRoot]);
        assert.deepEqual(context.layout?.resourceRoots, [xmlRoot]);
        const resource = await context.javaIndexClient?.queryMyBatisResource(mapper);
        assert.equal(resource?.namespace, "demo.Mapper");
      });
      const status = await manager.statusOnly({ repoRoot }, async value => value);
      assert.deepEqual(status.layout?.resourceRoots, [xmlRoot]);
      const profiles = () => postMessage.mock.calls.flatMap(({ arguments: [message] }) =>
        typeof message === "object" && message !== null && "repoRoot" in message && message.repoRoot === repoRoot &&
        "layoutProfile" in message ? [message.layoutProfile] : []);
      const firstProbes = initialProfile === "generic-java" ? ["generic-java"] : ["generic-java", initialProfile];
      assert.deepEqual(profiles(), firstProbes);
      assert.ok(signalChange);
      const firstRouter = await manager.withContext({ repoRoot }, async context => context.router);
      signalChange(FSEVENT_FLAGS.ItemIsFile, path.join(repoRoot, "README.md"));
      for (let request = 0; request < 2; request += 1) {
        await manager.withContext({ repoRoot }, async context => {
          assert.equal(context.indexView?.state, "FRESH");
          assert.ok(context.router === firstRouter, "ignored changes must preserve the same snapshot router");
        });
      }
      const afterIgnored = await manager.statusOnly({ repoRoot }, async value => value);
      assert.deepEqual(afterIgnored.layout?.resourceRoots, [xmlRoot]);
      assert.deepEqual(profiles(), firstProbes);


      if (initialProfile !== "generic-java") {
        const emptyRoot = path.join(repoRoot, "docs/sql");
        mkdirSync(emptyRoot, { recursive: true });
        assert.ok(signalChange);
        signalChange(FSEVENT_FLAGS.ItemIsDir, emptyRoot);
        const staleStatus = await manager.statusOnly({ repoRoot }, async value => value);
        assert.equal(staleStatus.labels.state, "STALE");
        assert.equal(staleStatus.layout, undefined);
        await manager.withContext({ repoRoot }, async context => {
          assert.equal(context.indexView?.state, "FRESH");
          assert.equal(context.indexView?.snapshotId, status.labels.snapshotId);
          assert.notEqual(context.indexView?.bindingVersion, status.labels.bindingVersion);
          assert.deepEqual(context.layout?.resourceRoots, ["docs/sql", xmlRoot]);
        });
        const updatedStatus = await manager.statusOnly({ repoRoot }, async value => value);
        assert.deepEqual(updatedStatus.layout?.resourceRoots, ["docs/sql", xmlRoot]);
        assert.deepEqual(profiles(), [...firstProbes, "generic-java", initialProfile]);
        return;
      }

      layoutProfile = "maven-reactor";
      for (const code of ["CANCELLED", "DEADLINE_EXCEEDED"]) {
        await t.test(`a late standalone probe cannot handle or cache a ${code} request`, async phase => {
          if (code === "DEADLINE_EXCEEDED") phase.mock.timers.enable({ apis: ["setTimeout"] });
          const paused = deferred<() => Promise<void>>();
          postMessage.mock.mockImplementation(function (this: Worker, ...args: Parameters<Worker["postMessage"]>) {
            const [message] = args;
            if (message?.repoRoot !== repoRoot || message.layoutProfile !== layoutProfile) return sendToWorker.apply(this, args);
            paused.resolve(async () => {
              const replied = once(this, "message");
              sendToWorker.apply(this, args);
              await replied;
              await new Promise<void>(resolve => setImmediate(resolve));
            });
          });
          const controller = new AbortController();
          let called = false;
          const request = manager.withContext({ repoRoot }, async () => { called = true; }, {
            signal: controller.signal,
            requestOptions: { mode: "balanced", semanticPolicy: "auto", deadlineMs: 10_000 }
          });
          const release = await Promise.race([
            paused.promise,
            request.then(() => assert.fail("request finished before its layout probe"))
          ]);
          try {
            if (code === "CANCELLED") controller.abort();
            else phase.mock.timers.tick(10_000);
            await assert.rejects(request, { code });
          } finally {
            postMessage.mock.mockImplementation(sendToWorker);
            await release();
          }
          assert.equal(called, false);
          const stoppedStatus = await manager.statusOnly({ repoRoot }, async value => value);
          assert.equal(stoppedStatus.layout, undefined);
        });
      }
      await manager.withContext({ repoRoot }, async context => {
        assert.equal(context.indexView?.snapshotId, status.labels.snapshotId);
        assert.equal(context.layout?.layoutProfile, layoutProfile);
        assert.deepEqual(context.layout?.resourceRoots, [xmlRoot]);
      });
      const customStatus = await manager.statusOnly({ repoRoot }, async value => value);
      assert.equal(customStatus.layout?.layoutProfile, layoutProfile);
      assert.deepEqual(profiles(), ["generic-java", "maven-reactor", "maven-reactor", "maven-reactor"]);
    } finally {
      await manager.shutdownAll();
    }
  });
}

test("freemem pressure does not retire a pin while its prewarm is waiting", async () => {
  const owner = new FakeOwner();
  const manager = managerWith({ pressureIntervalMs: 15, freememPressureBytes: 1, freemem: () => 0 }, owner.source());
  const done = manager.prewarmRepo({ repoRoot: "/repo-a" });
  await waitFor(() => owner.workspaceCalls === 1);
  await delay(80);
  assert.equal(manager.retainedRepoRoots().has("/repo-a"), true, "an in-flight prewarm is not a pressure victim");
  assert.deepEqual(owner.retired, []);
  owner.bindings.set("wsrepoa", { snapshotId: "snap-1" });
  await done;
  await manager.shutdownAll();
});

test("a large publish invalidates the static router once at a monotonically increasing generation", async () => {
  const owner = new FakeOwner();
  const manager = managerWith({}, owner.source());
  owner.bindings.set("wsrepoa", { snapshotId: "snap-1" });
  await manager.prewarmRepo({ repoRoot: "/repo-a" });
  const { router } = await manager.contextFor({ repoRoot: "/repo-a" });
  const generations: number[] = [];
  router.invalidateGeneration = generation => { generations.push(generation); };

  owner.publish(publishEvent("/repo-a", { changed: Array.from({ length: 500 }, (_, index) => `src/main/java/demo/A${index}.java`) }));
  owner.publish(publishEvent("/repo-other"));
  owner.publish(publishEvent("/repo-a", { indexedGeneration: 6, buildKeyChanged: true }));
  assert.deepEqual(generations, [7, 8]);
  await manager.shutdownAll();
});

test("shutdown retires the repo's workspace and shutdownAll stops the owner", async () => {
  const owner = new FakeOwner();
  const manager = managerWith({}, owner.source());
  owner.bindings.set("wsrepoa", { snapshotId: "snap-1" });
  owner.bindings.set("wsrepob", { snapshotId: "snap-1" });
  await manager.prewarmRepo({ repoRoot: "/repo-a" });
  await manager.prewarmRepo({ repoRoot: "/repo-b" });
  await manager.shutdown("/repo-a");
  assert.deepEqual(owner.retired, ["/repo-a"]);
  assert.equal(owner.stops, 0);
  await manager.shutdownAll();
  assert.equal(owner.stops, 1);
});

test("idle TTL retires an unprotected runtime and its workspace but keeps a protected pin", async () => {
  const owner = new FakeOwner();
  const manager = new RepoRuntimeManager(fakeResolver(), {
    idleTtlMs: 40, pressureIntervalMs: 0, requestTimeoutMs: 1000, index: owner.source(),
    isProtectedRepo: repoRoot => repoRoot === "/repo-pin"
  }, fakeContext, undefined, new NoopCrossProcessLeaseStore());
  owner.bindings.set("wsrepowt", { snapshotId: "snap-1" });
  owner.bindings.set("wsrepopin", { snapshotId: "snap-1" });
  await manager.prewarmRepo({ repoRoot: "/repo-wt" });
  await manager.prewarmRepo({ repoRoot: "/repo-pin" });
  await delay(150);
  assert.equal(manager.retainedRepoRoots().has("/repo-wt"), false);
  assert.deepEqual(owner.retired, ["/repo-wt"]);
  assert.equal(manager.retainedRepoRoots().has("/repo-pin"), true, "a pin keeps its index runtime after idle");
  await manager.shutdownAll();
});

for (const trigger of ["idle TTL", "capacity", "memory pressure"] as const) {
  test(`S2 ${trigger} keeps a bound workspace available during an index round`, { timeout: 60_000 }, async t => {
    const fixture = await retirementFixture(t, trigger);
    const { manager, owner, selector, leases, trackerStarts, trackerStops } = fixture;
    try {
      const { workspace, binding } = await fixture.bind();
      if (trigger === "idle TTL") {
        // Register the next manager idle timer against the controlled clock.
        await manager.withContext(selector, async context => {
          assert.equal(context.indexView?.state, "FRESH");
          t.mock.timers.enable({ apis: ["setTimeout"] });
        });
      }
      if (trigger === "capacity") await manager.contextFor({ repoRoot: fixture.nextIdleRoot });
      await manager.contextFor({ repoRoot: fixture.protectedRoot });

      const pendingRound = fixture.pauseRound();
      if (trigger === "idle TTL") t.mock.timers.tick(10);
      await pendingRound;
      assert.equal(workspace.roundInFlight, true);
      const attempts = trigger === "idle TTL" ? t.mock.method(owner, "tryRetireIdle") : undefined;
      await fixture.triggerRetirement();
      if (attempts) {
        assert.equal(attempts.mock.callCount(), 1);
        await fixture.triggerRetirement();
        assert.equal(attempts.mock.callCount(), 2, "one new attempt at the next TTL while busy");
        t.mock.timers.reset();
      }

      const { row, value: view, failure } = await recordRetirementRequest(selector, () =>
        manager.withContext(selector, async context => context.indexView, {
          requestOptions: { mode: "balanced", semanticPolicy: "auto", deadlineMs: 3_000 }
        }));
      assert.equal(failure, undefined);
      assert.equal(row.prepareCapMs, 1_000);
      assert.equal(row.prepareOutcome, "capped");
      assert.equal(view?.state, "STALE");
      assert.equal(view?.snapshotId, binding.snapshotId);
      assert.equal(view?.bindingVersion, binding.bindingVersion);
      assert.equal(owner.peek(selector.repoRoot), workspace);
      assert.equal(workspace.roundInFlight, true);
      assert.equal(trackerStarts(), 1);
      assert.equal(trackerStops(), 0);
      assert.equal(leases.released.includes(selector.repoRoot), false);
      assert.equal(manager.retainedRepoRoots().has(fixture.protectedRoot), true);
      if (trigger === "capacity") {
        assert.deepEqual(leases.released, [fixture.nextIdleRoot], "overflow continues past the busy oldest entry");
      }
    } finally {
      await fixture.dispose();
    }
  });
}

test("S2 memory pressure keeps the first unbound build shared and returns NOT_READY", { timeout: 60_000 }, async t => {
  const fixture = await retirementFixture(t, "memory pressure", { blockFirstBuild: true });
  const { manager, owner, selector, leases, trackerStarts, trackerStops } = fixture;
  try {
    const initial = manager.withContext(selector, async context => context.indexView?.state);
    assert.equal(await initial, "NOT_READY");
    assert.equal(await fixture.enteredBuild, true, "the real builder was paused before it could exit");
    const workspace = owner.peek(selector.repoRoot);
    assert.ok(workspace);
    assert.equal(workspace.roundInFlight, true);

    await fixture.triggerRetirement();
    await manager.withContext(selector, async context => {
      assert.equal(context.indexView?.state, "NOT_READY");
      assert.equal(context.indexView?.snapshotId, undefined);
    });
    assert.equal(owner.peek(selector.repoRoot), workspace);
    assert.equal(fixture.buildStarts(), 1);
    assert.equal(owner.scheduler.status().builders, 1);
    assert.equal(trackerStarts(), 1);
    assert.equal(trackerStops(), 0);
    assert.deepEqual(leases.released, []);

    fixture.releaseRound();
    await workspace.firstRoundSettled();
    assert.ok(owner.store.binding(workspace.workspaceId));
    await fixture.triggerRetirement();
    await leases.firstRelease;
    assert.deepEqual(leases.released, [selector.repoRoot], "the next pressure sample can retire the settled workspace");
    assert.equal(trackerStops(), 1);
  } finally {
    await fixture.dispose();
  }
});

test("S2 accepted automatic retirement keeps one tracker and independently ends cancelled and expired waiters", { timeout: 60_000 }, async t => {
  const fixture = await retirementFixture(t, "memory pressure", { blockTrackerStop: true });
  const { manager, owner, selector, leases, trackerStarts, trackerStops } = fixture;
  const abort = new AbortController();
  try {
    const { workspace, binding } = await fixture.bind();
    await fixture.triggerRetirement();
    await fixture.enteredStop;
    assert.equal(owner.peek(selector.repoRoot), undefined);
    assert.equal(trackerStarts(), 1);
    assert.deepEqual(leases.released, []);

    const cancelled = assert.rejects(manager.withContext(selector, async () => assert.fail("cancelled waiter entered its handler"), {
      signal: abort.signal,
      requestOptions: { mode: "balanced", semanticPolicy: "auto", deadlineMs: 3_000 }
    }), { code: "CANCELLED" });
    const expired = assert.rejects(manager.withContext(selector, async () => assert.fail("expired waiter entered its handler"), {
      requestOptions: { mode: "balanced", semanticPolicy: "auto", deadlineMs: 50 }
    }), { code: "DEADLINE_EXCEEDED", message: /runtime\.retire/ });
    const survivors = Promise.allSettled([1, 2].map(() =>
      manager.withContext(selector, async context => context.indexView?.snapshotId, {
        requestOptions: { mode: "balanced", semanticPolicy: "auto", deadlineMs: 10_000 }
      })));
    await retirementTurn();
    abort.abort();
    await Promise.all([cancelled, expired]);
    assert.equal(trackerStarts(), 1, "no replacement starts before the original tracker finishes stopping");
    assert.deepEqual(leases.released, []);
    fixture.releaseTrackerStop();
    assert.deepEqual(await survivors, [1, 2].map(() => ({ status: "fulfilled", value: binding.snapshotId })));
    assert.notEqual(owner.peek(selector.repoRoot), workspace);
    assert.equal(trackerStarts(), 2);
    assert.equal(trackerStops(), 1);
    assert.deepEqual(leases.released, [selector.repoRoot]);
  } finally {
    abort.abort();
    await fixture.dispose();
  }
});

test("S2 failed automatic shutdown keeps the runtime lease and lets the same workspace serve again", { timeout: 60_000 }, async t => {
  const fixture = await retirementFixture(t, "memory pressure");
  const { manager, owner, selector, leases, trackerStarts, trackerStops } = fixture;
  const entered = deferred<void>();
  const fail = deferred<void>();
  try {
    const { workspace, binding } = await fixture.bind();
    const stop = workspace.stop.bind(workspace);
    workspace.stop = async () => {
      workspace.stop = stop;
      entered.resolve();
      await fail.promise;
      throw new Error("injected workspace stop failure");
    };
    await fixture.triggerRetirement();
    await entered.promise;
    const waiter = manager.withContext(selector, async context => context.indexView?.snapshotId);
    void waiter.catch(() => undefined);
    await retirementTurn();
    assert.deepEqual(leases.released, []);
    fail.resolve();
    assert.equal(await waiter, binding.snapshotId);
    assert.equal(owner.peek(selector.repoRoot), workspace);
    assert.deepEqual(leases.acquired, [selector.repoRoot]);
    assert.deepEqual(leases.released, []);
    assert.equal(trackerStarts(), 1);
    assert.equal(trackerStops(), 0);

    await fixture.triggerRetirement();
    await leases.firstRelease;
    assert.deepEqual(leases.released, [selector.repoRoot]);
    assert.equal(trackerStops(), 1);
  } finally {
    fail.resolve();
    await fixture.dispose();
  }
});

test("S2 an idle TTL retries a failed shutdown without requiring another request", { timeout: 60_000 }, async t => {
  const fixture = await retirementFixture(t, "idle TTL");
  const { manager, selector, leases } = fixture;
  try {
    const { workspace } = await fixture.bind();
    const stop = workspace.stop.bind(workspace);
    const attempts = t.mock.method(workspace, "stop", stop);
    attempts.mock.mockImplementationOnce(async () => { throw new Error("first stop failed"); });
    await manager.withContext(selector, async () => t.mock.timers.enable({ apis: ["setTimeout"] }));
    await fixture.triggerRetirement();
    assert.equal(attempts.mock.callCount(), 1);
    assert.deepEqual(leases.released, []);
    await fixture.triggerRetirement();
    assert.equal(attempts.mock.callCount(), 2);
    assert.deepEqual(leases.released, [selector.repoRoot]);
  } finally {
    t.mock.timers.reset();
    await fixture.dispose();
  }
});

test("S2 explicit retirement and owner shutdown wait for the running round and release once", { timeout: 60_000 }, async t => {
  const fixture = await retirementFixture(t, "explicit");
  const { manager, owner, selector, leases, trackerStarts, trackerStops } = fixture;
  try {
    const { workspace } = await fixture.bind();
    await fixture.pauseRound();
    const retired = manager.shutdown(selector.repoRoot);
    void retired.catch(() => undefined);
    await retirementTurn();
    assert.equal(owner.peek(selector.repoRoot), undefined, "explicit retirement claims even with a running round");
    const settled = Promise.allSettled([retired, manager.shutdownAll()]);
    await retirementTurn();
    assert.equal(workspace.roundInFlight, true);
    assert.equal(trackerStarts(), 1);
    assert.equal(trackerStops(), 0);
    assert.deepEqual(leases.released, []);
    fixture.releaseRound();
    assert.deepEqual(await settled, [{ status: "fulfilled", value: undefined }, { status: "fulfilled", value: undefined }]);
    assert.equal(trackerStops(), 1);
    assert.deepEqual(leases.released, [selector.repoRoot]);
  } finally {
    await fixture.dispose();
  }
});

type RetirementFixtureTrigger = "idle TTL" | "capacity" | "memory pressure" | "explicit";

async function retirementFixture(
  t: TestContext,
  trigger: RetirementFixtureTrigger,
  options: { blockFirstBuild?: boolean; blockTrackerStop?: boolean } = {}
) {
  const idleTtlMs = 20_000;
  const pressureIntervalMs = 50;
  // Workspace round timers are unref'd. Keep this fixture alive while it waits for dispatch.
  const keepAlive = setInterval(() => undefined, 1_000);
  const clearKeepAlive = clearInterval;
  t.after(() => clearKeepAlive(keepAlive));
  if (trigger === "memory pressure") t.mock.timers.enable({ apis: ["setInterval"] });
  const { dir, owners } = await ownerFixture(t, "runtime-retirement-");
  const repoRoot = path.join(dir, "仓库");
  const nextIdleRoot = path.join(dir, "next-idle");
  const protectedRoot = path.join(dir, "protected");
  const overflowRoot = path.join(dir, "overflow");
  const javaFile = path.join(repoRoot, "src/main/java/demo/Entry.java");
  mkdirSync(path.dirname(javaFile), { recursive: true });
  writeFileSync(javaFile, "package demo; public class Entry {}");
  for (const root of [nextIdleRoot, protectedRoot, overflowRoot]) mkdirSync(root);
  const previousBase = process.env.JAVA_LSP_CACHE_BASE;
  const cacheRoot = path.join(dir, "cache");
  process.env.JAVA_LSP_CACHE_BASE = cacheRoot;
  t.after(() => {
    if (previousBase === undefined) delete process.env.JAVA_LSP_CACHE_BASE;
    else process.env.JAVA_LSP_CACHE_BASE = previousBase;
  });

  const enteredRound = deferred<void>();
  const finishRound = deferred<void>();
  const enteredBuild = deferred<boolean>();
  const enteredStop = deferred<void>();
  const finishStop = deferred<void>();
  let blockRound = false;
  let roundReleased = false;
  let resumeBuild: (() => void) | undefined;
  const releaseRound = () => {
    roundReleased = true;
    resumeBuild?.();
    resumeBuild = undefined;
    finishRound.resolve();
  };
  let builds = 0;
  let starts = 0;
  let stops = 0;
  let emitDrop: (() => void) | undefined;
  const owner = await IndexOwner.open({
    cacheRoot, roundDelayMs: 5, verifyDelayMs: 60_000, minFreeBytes: 0,
    startBuild: input => {
      const attempt = startBuildProcess(input);
      builds += 1;
      if (options.blockFirstBuild && builds === 1 && !roundReleased) {
        // The owner scheduler fixture also pauses the real child before it can complete.
        const paused = attempt.child.kill("SIGSTOP");
        if (paused) {
          resumeBuild = () => { attempt.child.kill("SIGCONT"); };
          attempt.child.once("close", () => { resumeBuild = undefined; });
        }
        enteredBuild.resolve(paused);
      }
      return attempt;
    },
    trackerSource: () => async onSignal => {
      const epoch = `retirement-${++starts}`;
      emitDrop = () => onSignal(FSEVENT_FLAGS.UserDropped, repoRoot);
      return {
        epoch, fence: async () => {},
        async stop() {
          stops += 1;
          enteredStop.resolve();
          if (options.blockTrackerStop) await finishStop.promise;
        },
        closed: new Promise<void>(() => undefined)
      };
    },
    faultAt: async point => {
      if (!blockRound || !point.startsWith("round-")) return;
      blockRound = false;
      enteredRound.resolve();
      await finishRound.promise;
    }
  });
  owners.push(owner);

  let availableMemory = 1;
  const leases = new RetirementLeaseStore();
  const manager = new RepoRuntimeManager(fakeResolver(), {
    index: async () => owner,
    idleTtlMs: trigger === "idle TTL" ? idleTtlMs : 0,
    maxRuntimeEntries: trigger === "capacity" ? 3 : 10,
    pressureIntervalMs: trigger === "memory pressure" ? pressureIntervalMs : 0,
    freememPressureBytes: 1,
    freemem: () => availableMemory,
    isProtectedRepo: root => root === protectedRoot || root === overflowRoot
  }, fakeContext, recordingOwnership().provider, leases);
  const selector = { repoRoot };
  return {
    manager, owner, selector, nextIdleRoot, protectedRoot, leases, idleTtlMs,
    enteredBuild: enteredBuild.promise, enteredStop: enteredStop.promise,
    releaseRound, releaseTrackerStop: finishStop.resolve,
    buildStarts: () => builds, trackerStarts: () => starts, trackerStops: () => stops,
    async bind() {
      await manager.withContext(selector, async () => {});
      const workspace = owner.peek(repoRoot);
      assert.ok(workspace);
      await workspace.firstRoundSettled();
      const binding = owner.store.binding(workspace.workspaceId);
      assert.ok(binding);
      return { workspace, binding };
    },
    pauseRound() {
      blockRound = true;
      assert.ok(emitDrop);
      emitDrop();
      return enteredRound.promise;
    },
    async triggerRetirement() {
      if (trigger === "idle TTL") t.mock.timers.tick(idleTtlMs);
      if (trigger === "capacity") await manager.contextFor({ repoRoot: overflowRoot });
      if (trigger === "memory pressure") {
        availableMemory = 0;
        t.mock.timers.tick(pressureIntervalMs);
      }
      await retirementTurn();
    },
    async dispose() {
      releaseRound();
      finishStop.resolve();
      await manager.shutdownAll();
    }
  };
}

class RetirementLeaseStore extends NoopCrossProcessLeaseStore {
  readonly acquired: string[] = [];
  readonly released: string[] = [];
  private readonly first = deferred<void>();
  readonly firstRelease = this.first.promise;

  override async acquireRuntime(identity?: Parameters<CrossProcessLeaseStore["acquireRuntime"]>[0]): Promise<LeaseHandle> {
    assert.ok(identity);
    this.acquired.push(identity.repoRoot);
    return {
      ...fakeLeaseHandle(),
      release: async () => {
        this.released.push(identity.repoRoot);
        this.first.resolve();
      }
    };
  }
}

function retirementTurn(): Promise<void> {
  return new Promise(resolve => setImmediate(resolve));
}

test("an owner that fails to open leaves requests NOT_READY instead of failing them", async () => {
  const manager = managerWith({}, async () => { throw new Error("owner lock missing"); });
  const request = await manager.withContext({ repoRoot: "/repo-a" }, async (_context, value) => value);
  assert.equal(request.freshnessMode, "WATCHER_NOT_READY");
  assert.equal(request.negativeLookupAllowed, false);
  assert.equal(request.cacheReadAllowed, false);
  const status = await manager.indexStatus();
  assert.ok(status && "unavailable" in status && /owner lock missing/.test(status.unavailable));
  await manager.shutdownAll();
});

/** Same-process acquire() hands out another handle on the one per-repo lock, so the stub keys by lockPath. */
function recordingOwnership(lockPathFor: (repoRoot: string) => string = repoRoot => `${repoRoot}.lock`) {
  const released: string[] = [];
  const provider: RepoOwnershipProvider = {
    acquire(repoRoot) {
      const lockPath = lockPathFor(repoRoot);
      return { lockPath, metadata: {} as RepoOwnershipLease["metadata"], release() { released.push(lockPath); } };
    }
  };
  return { provider, released };
}

for (const mode of ["unused", "shared", "adopted", "shutdown-all"] as const) {
  test(`S5b checkout retirement preserves only ownership in use: ${mode}`, async t => {
    const base = mkdtempSync(path.join(tmpdir(), "checkout-retirement-"));
    const previous = process.env.JAVA_LSP_CACHE_BASE;
    process.env.JAVA_LSP_CACHE_BASE = base;
    const ownership = recordingOwnership(() => "/shared.lock");
    const resolver = fakeResolver(false);
    const manager = new RepoRuntimeManager({
      async resolve(selector) {
        const resolved = await resolver.resolve(selector);
        return { ...resolved, worktree: { ...resolved.worktree, isLinkedWorktree: true } };
      }
    }, { index: false, pressureIntervalMs: 0 }, fakeContext, ownership.provider, new NoopCrossProcessLeaseStore());
    t.after(async () => {
      try { await manager.shutdownAll(); } finally {
        if (previous === undefined) delete process.env.JAVA_LSP_CACHE_BASE;
        else process.env.JAVA_LSP_CACHE_BASE = previous;
        rmSync(base, { recursive: true, force: true });
      }
    });
    const repoRoot = "/未查询";
    const meta = path.join(repoCacheRoot(repoRoot), "repo-meta.json");
    if (mode === "shared") await manager.contextFor({ repoRoot: "/live" });
    await manager.prewarmRepo({ repoRoot }, "workspace-id");
    assert(manager.retainedRepoRoots().has(repoRoot));
    assert.equal(existsSync(meta), false);
    if (mode === "adopted") await manager.contextFor({ repoRoot });
    if (mode !== "shutdown-all") {
      await manager.shutdown(repoRoot);
      assert.deepEqual(ownership.released, mode === "unused" ? ["/shared.lock"] : []);
    }
    await manager.shutdownAll();
    assert.deepEqual(ownership.released, ["/shared.lock"]);
    assert.equal(existsSync(meta), mode === "adopted");
  });
}

test("a runtime creation that fails after taking ownership releases it", async () => {
  const ownership = recordingOwnership();
  const manager = new RepoRuntimeManager(fakeResolver(),
    { index: false, idleTtlMs: 100000, pressureIntervalMs: 0, requestTimeoutMs: 5000 },
    () => { throw new Error("injected runtime factory failure"); },
    ownership.provider, new NoopCrossProcessLeaseStore());

  await assert.rejects(manager.contextFor({ repoRoot: "/repo-a" }), /injected runtime factory failure/);
  assert.deepEqual(ownership.released, ["/repo-a.lock"], "no entry was registered, so shutdownAll could never release it");
  assert.equal(manager.hasRuntime("/repo-a"), false);
  await manager.shutdownAll();
  assert.deepEqual(ownership.released, ["/repo-a.lock"]);
});

test("a failed restart cannot strand ownership from the retained stopped runtime", async t => {
  const base = mkdtempSync(path.join(tmpdir(), "restart-ownership-"));
  const previous = process.env.JAVA_LSP_CACHE_BASE;
  process.env.JAVA_LSP_CACHE_BASE = base;
  const ownership = recordingOwnership();
  let attempts = 0;
  const manager = new RepoRuntimeManager(fakeResolver(),
    { index: false, pressureIntervalMs: 0, maxRetainedStoppedRepos: 1 }, fakeContext, {
      ...ownership.provider,
      async acquireAsync(root) {
        if (++attempts > 1) throw new Error("restart acquisition failed");
        return ownership.provider.acquire(root);
      }
    }, new NoopCrossProcessLeaseStore());
  t.after(async () => {
    try { await manager.shutdownAll(); } finally {
      if (previous === undefined) delete process.env.JAVA_LSP_CACHE_BASE;
      else process.env.JAVA_LSP_CACHE_BASE = previous;
      rmSync(base, { recursive: true, force: true });
    }
  });
  await manager.contextFor({ repoRoot: "/restart" });
  await manager.shutdown("/restart");
  assert.deepEqual(ownership.released, []);
  await assert.rejects(manager.contextFor({ repoRoot: "/restart" }), /restart acquisition failed/);
  await manager.shutdownAll();
  assert.deepEqual(ownership.released, ["/restart.lock"]);
});

for (const shared of [false, true]) {
  test(`evicting a stopped runtime releases only an unshared ownership lock (shared=${shared})`, async t => {
    const base = mkdtempSync(path.join(tmpdir(), "evicted-ownership-"));
    const previous = process.env.JAVA_LSP_CACHE_BASE;
    process.env.JAVA_LSP_CACHE_BASE = base;
    const ownership = recordingOwnership(() => "/evicted.lock");
    const manager = new RepoRuntimeManager(fakeResolver(),
      { index: false, pressureIntervalMs: 0, maxRetainedStoppedRepos: 0 },
      fakeContext, ownership.provider, new NoopCrossProcessLeaseStore());
    t.after(async () => {
      try { await manager.shutdownAll(); } finally {
        if (previous === undefined) delete process.env.JAVA_LSP_CACHE_BASE;
        else process.env.JAVA_LSP_CACHE_BASE = previous;
        rmSync(base, { recursive: true, force: true });
      }
    });

    await manager.contextFor({ repoRoot: "/evicted" });
    if (shared) await manager.contextFor({ repoRoot: "/retained" });
    await manager.shutdown("/evicted");
    assert.equal(manager.hasRuntime("/evicted"), false);
    assert.deepEqual(ownership.released, shared ? [] : ["/evicted.lock"]);

    await manager.shutdownAll();
    assert.deepEqual(ownership.released, ["/evicted.lock"]);
  });
}

for (const mode of ["pending", "earlier timeout", "silent provider"] as const) {
  test(`normal shutdown drains abandoned runtime lease acquisitions: ${mode}`, async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const ownership = recordingOwnership();
    const started = deferred<void>();
    const lease = deferred<LeaseHandle>();
    const releaseStarted = deferred<void>();
    const finishRelease = deferred<void>();
    let routerDisposed = false;
    class BlockingLeaseStore extends NoopCrossProcessLeaseStore {
      override async acquireRuntime(): Promise<LeaseHandle> {
        started.resolve();
        return lease.promise;
      }
    }
    const manager = new RepoRuntimeManager(fakeResolver(),
      { index: false, pressureIntervalMs: 0, requestTimeoutMs: 5000 },
      resolved => {
        const context = fakeContext(resolved);
        t.mock.method(context.router, "dispose", () => { routerDisposed = true; });
        return context;
      },
      ownership.provider, new BlockingLeaseStore());

    const timedOut = mode === "earlier timeout";
    const creating = assert.rejects(manager.contextFor({ repoRoot: "/repo-a" }),
      { code: timedOut ? "DEADLINE_EXCEEDED" : "CANCELLED" });
    await started.promise;
    if (timedOut) {
      t.mock.timers.tick(5000);
      await creating;
    }

    let closed = false;
    const shutdown = manager.shutdownAll().then(() => { closed = true; });
    await retirementTurn();
    assert.equal(closed, false);
    await creating;
    assert.deepEqual(ownership.released, ["/repo-a.lock"]);
    assert.equal(routerDisposed, true);
    assert.equal(manager.hasRuntime("/repo-a"), false);

    if (mode === "silent provider") {
      t.mock.timers.tick(1000);
      await shutdown;
    }
    lease.resolve({
      ...fakeLeaseHandle(),
      async release() {
        releaseStarted.resolve();
        await finishRelease.promise;
      }
    });
    await releaseStarted.promise;
    await retirementTurn();
    assert.equal(closed, mode === "silent provider");
    finishRelease.resolve();
    await shutdown;
  });
}

test("a failed runtime creation keeps an ownership lock that a live runtime shares", async () => {
  // Two selectors that canonicalise to one repository share one lock file.
  const ownership = recordingOwnership(() => "/shared.lock");
  const manager = new RepoRuntimeManager(fakeResolver(),
    { index: false, idleTtlMs: 100000, pressureIntervalMs: 0, requestTimeoutMs: 5000 },
    resolved => {
      if (resolved.repoRoot === "/repo-b") throw new Error("injected runtime factory failure");
      return fakeContext(resolved);
    },
    ownership.provider, new NoopCrossProcessLeaseStore());

  await manager.contextFor({ repoRoot: "/repo-a" });
  await assert.rejects(manager.contextFor({ repoRoot: "/repo-b" }), /injected runtime factory failure/);
  assert.deepEqual(ownership.released, [], "the live /repo-a runtime still owns the lock");
  await manager.shutdownAll();
  assert.deepEqual(ownership.released, ["/shared.lock"]);
});

test("runtime creation awaits acquireAsync with singleflight and releases late-acquired ownership on timeout", async () => {
  const released: string[] = [];
  let syncAcquireCalls = 0;
  let asyncAcquireCalls = 0;
  const gate = deferred<void>();
  const provider: RepoOwnershipProvider = {
    acquire() {
      syncAcquireCalls += 1;
      throw new Error("sync acquire should not be called when acquireAsync exists");
    },
    async acquireAsync(repoRoot) {
      asyncAcquireCalls += 1;
      await gate.promise;
      const lockPath = `${repoRoot}.async.lock`;
      return { lockPath, metadata: {} as RepoOwnershipLease["metadata"], release() { released.push(lockPath); } };
    }
  };

  const singleflightManager = new RepoRuntimeManager(fakeResolver(),
    { index: false, idleTtlMs: 100000, pressureIntervalMs: 0, requestTimeoutMs: 5000 },
    fakeContext,
    provider, new NoopCrossProcessLeaseStore());
  const first = singleflightManager.contextFor({ repoRoot: "/repo-async" });
  const second = singleflightManager.contextFor({ repoRoot: "/repo-async" });
  gate.resolve();
  const [ctxA, ctxB] = await Promise.all([first, second]);
  assert.equal(ctxA, ctxB);
  assert.equal(syncAcquireCalls, 0);
  assert.equal(asyncAcquireCalls, 1, "concurrent callers must share one acquireAsync call");
  await singleflightManager.shutdownAll();
  assert.deepEqual(released, ["/repo-async.async.lock"]);

  // Timeout during acquireAsync: late-settling lease must still be released.
  const lateLease = deferred<RepoOwnershipLease>();
  const lateReleased: string[] = [];
  const slowProvider: RepoOwnershipProvider = {
    acquire() { throw new Error("unexpected sync acquire"); },
    acquireAsync() {
      return lateLease.promise;
    }
  };
  const timeoutManager = new RepoRuntimeManager(fakeResolver(),
    { index: false, idleTtlMs: 100000, pressureIntervalMs: 0, requestTimeoutMs: 25 },
    fakeContext,
    slowProvider, new NoopCrossProcessLeaseStore());
  await assert.rejects(timeoutManager.contextFor({ repoRoot: "/repo-timeout" }), /Deadline exceeded during runtime\.ownership/);
  lateLease.resolve({
    lockPath: "/repo-timeout.lock",
    metadata: {} as RepoOwnershipLease["metadata"],
    release() { lateReleased.push("/repo-timeout.lock"); }
  });
  await Promise.resolve();
  assert.deepEqual(lateReleased, ["/repo-timeout.lock"]);
  await timeoutManager.shutdownAll();
});

test("a retry waits for timed-out ownership cleanup before taking the same lock", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const started = deferred<void>();
  const late = deferred<RepoOwnershipLease>();
  let acquisitionStarted = false;
  const ownership = recordingOwnership();
  const provider: RepoOwnershipProvider = {
    ...ownership.provider,
    async acquireAsync(root) {
      if (!acquisitionStarted) {
        acquisitionStarted = true;
        started.resolve();
        return late.promise;
      }
      assert.deepEqual(ownership.released, ["/retry.lock"], "the previous acquisition must be cleaned up first");
      return ownership.provider.acquire(root);
    }
  };
  const manager = new RepoRuntimeManager(fakeResolver(),
    { index: false, pressureIntervalMs: 0, requestTimeoutMs: 5000 },
    fakeContext, provider, new NoopCrossProcessLeaseStore());
  const first = manager.contextFor({ repoRoot: "/retry" });
  await started.promise;
  t.mock.timers.tick(5000);
  await assert.rejects(first, /Deadline exceeded during runtime\.ownership/);
  const retry = manager.contextFor({ repoRoot: "/retry" });
  await new Promise<void>(resolve => setImmediate(resolve));
  late.resolve(ownership.provider.acquire("/retry"));
  await retry;
  assert.deepEqual(ownership.released, ["/retry.lock"]);
  await manager.shutdownAll();
  assert.deepEqual(ownership.released, ["/retry.lock", "/retry.lock"]);
});

for (const mode of ["normal", "normal with silent acquisition", "forced"] as const) {
  test(`${mode} shutdown handles pending ownership acquisition without registering a runtime`, async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const started = deferred<void>();
    const late = deferred<RepoOwnershipLease>();
    const ownership = recordingOwnership();
    const provider: RepoOwnershipProvider = {
      ...ownership.provider,
      acquireAsync() {
        started.resolve();
        return late.promise;
      }
    };
    const manager = new RepoRuntimeManager(fakeResolver(),
      { index: false, pressureIntervalMs: 0, requestTimeoutMs: 5000 },
      fakeContext, provider, new NoopCrossProcessLeaseStore());
    const creating = assert.rejects(manager.contextFor({ repoRoot: "/closing" }), { code: "CANCELLED" });
    await started.promise;

    let closed = false;
    const shutdown = (mode === "forced" ? manager.stopIndexOwner() : manager.shutdownAll()).then(() => { closed = true; });
    await retirementTurn();
    assert.equal(closed, mode === "forced");
    await creating;

    if (mode === "normal with silent acquisition") {
      t.mock.timers.tick(1000);
      await shutdown;
      assert.deepEqual(ownership.released, []);
    }
    late.resolve(ownership.provider.acquire("/closing"));
    await shutdown;
    if (mode !== "normal") await retirementTurn();
    assert.equal(manager.hasRuntime("/closing"), false);
    assert.deepEqual(ownership.released, ["/closing.lock"]);
  });
}

test("normal shutdown drains earlier timed-out ownership cleanup", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const started = deferred<void>();
  const late = deferred<RepoOwnershipLease>();
  const ownership = recordingOwnership();
  const manager = new RepoRuntimeManager(fakeResolver(),
    { index: false, pressureIntervalMs: 0, requestTimeoutMs: 5000 },
    fakeContext, {
      ...ownership.provider,
      acquireAsync() {
        started.resolve();
        return late.promise;
      }
    }, new NoopCrossProcessLeaseStore());
  const creating = assert.rejects(manager.contextFor({ repoRoot: "/closing" }), { code: "DEADLINE_EXCEEDED" });
  await started.promise;
  t.mock.timers.tick(5000);
  await creating;

  let closed = false;
  const shutdown = manager.shutdownAll().then(() => { closed = true; });
  await retirementTurn();
  assert.equal(closed, false);
  late.resolve(ownership.provider.acquire("/closing"));
  await shutdown;
  assert.deepEqual(ownership.released, ["/closing.lock"]);
});

async function waitFor(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 200 && !condition(); attempt += 1) {
    await delay(5);
  }
  assert.equal(condition(), true, "condition never became true");
}

function fakeResolver(pinned = true): { resolve(selector: { repoRoot?: string }): Promise<ResolvedRepo> } {
  return {
    async resolve(selector) {
      const repoRoot = selector.repoRoot || "/repo";
      const repoHash = repoRoot.replace(/\W/g, "");
      return {
        repoRoot,
        repoHash,
        rootSource: "explicit",
        aliases: [],
        layoutProfile: "generic-java",
        pinned,
        worktree: { repoRoot, repoHash, isLinkedWorktree: false }
      };
    }
  };
}

function fakeLeaseHandle(): LeaseHandle {
  return {
    kind: "RUNTIME",
    path: "/tmp/fake-runtime-lease",
    owner: {
      ownerToken: "test-runtime-owner",
      pid: process.pid,
      repoRoot: "/repo-a",
      repoHash: "repoa",
      acquiredAt: new Date(0).toISOString(),
      heartbeatAt: new Date(0).toISOString()
    },
    async heartbeat() {},
    async release() {}
  };
}

function managerWith(
  options: ConstructorParameters<typeof RepoRuntimeManager>[1],
  index: IndexOwnerSource = false
): RepoRuntimeManager {
  return new RepoRuntimeManager(
    fakeResolver(),
    { idleTtlMs: 100000, pressureIntervalMs: 0, requestTimeoutMs: 5000, index, ...options },
    fakeContext,
    undefined,
    new NoopCrossProcessLeaseStore()
  );
}

function fakeContext(resolved: ResolvedRepo): ManagedToolContext {
  return {
    ...resolved,
    router: {
      invalidateGeneration() {},
      dispose() {}
    } as never,
    javaIndex: {} as never
  };
}
