import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import test from "node:test";
import { JavaLspApplication } from "./application.js";
import { repoHash } from "./path-utils.js";
import { warmupInstalledJdks } from "./project-jdk.js";

test("JavaLspApplication initialize opens the runtime lease store", async () => {
  let initialized = 0;
  const application = new JavaLspApplication({
    runtimes: {
      initialize: async () => { initialized += 1; },
      shutdownAll: async () => undefined
    } as never,
    cleanup: () => ({ scanned: 0, removed: 0, skipped: 0, failures: 0, removedDirs: [] })
  });
  await Promise.all([application.initialize(), application.initialize()]);
  assert.equal(initialized, 1);
  await application.close();
});

test("JavaLspApplication initializes and closes shared resources exactly once", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "java-lsp-application-"));
  const configPath = path.join(dir, "projects.json");
  await writeFile(configPath, JSON.stringify({ aliases: [] }));
  let cleanups = 0;
  let shutdowns = 0;
  const shutdownOptions: Array<{ releaseOwnership?: boolean; terminal?: boolean } | undefined> = [];
  const runtimes = {
    async shutdownAll(options?: { releaseOwnership?: boolean; terminal?: boolean }) {
      shutdowns += 1;
      shutdownOptions.push(options);
    }
  };
  const application = new JavaLspApplication({
    projectsConfigPath: configPath,
    runtimes: runtimes as never,
    cleanup: () => {
      cleanups += 1;
      return { scanned: 0, removed: 0, skipped: 0, failures: 0, removedDirs: [] };
    }
  });

  await Promise.all([application.initialize(), application.initialize()]);
  assert.equal(cleanups, 1);
  assert.equal(application.state().state, "ready");

  await Promise.all([application.close(), application.close()]);
  assert.equal(shutdowns, 1);
  assert.deepEqual(shutdownOptions, [{ releaseOwnership: true, terminal: true }]);
  assert.equal(application.state().state, "closed");
});

test("JavaLspApplication drain blocks new work and waits only for entered requests", async () => {
  const application = new JavaLspApplication({
    runtimes: { shutdownAll: async () => undefined } as never,
    cleanup: () => ({ scanned: 0, removed: 0, skipped: 0, failures: 0, removedDirs: [] })
  });
  await application.initialize();
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const request = application.runRequest(async () => held);

  const drain = application.drain(1000);
  await assert.rejects(() => application.runRequest(async () => undefined), /draining/);
  release();
  await Promise.all([request, drain]);
  assert.equal(application.state().activeRequests, 0);
});

test("JavaLspApplication shutdown drains entered requests before releasing ownership", async () => {
  const shutdownOptions: Array<{ releaseOwnership?: boolean; terminal?: boolean }> = [];
  const application = new JavaLspApplication({
    runtimes: {
      async shutdownAll(options: { releaseOwnership?: boolean; terminal?: boolean }) {
        shutdownOptions.push(options);
      }
    } as never,
    cleanup: () => ({ scanned: 0, removed: 0, skipped: 0, failures: 0, removedDirs: [] })
  });
  await application.initialize();
  let release!: () => void;
  let entered!: () => void;
  const enteredPromise = new Promise<void>(resolve => { entered = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  const request = application.runRequest(async () => {
    entered();
    await held;
  });
  await enteredPromise;

  const shutdown = application.shutdown(1000);
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.deepEqual(shutdownOptions, [], "runtime shutdown must wait for the entered request");
  release();
  await Promise.all([request, shutdown]);
  assert.deepEqual(shutdownOptions, [{ releaseOwnership: true, terminal: true }]);
});

test("JavaLspApplication retains ownership when bounded drain times out", async () => {
  const shutdownOptions: Array<{ releaseOwnership?: boolean; terminal?: boolean }> = [];
  const application = new JavaLspApplication({
    runtimes: {
      async shutdownAll(options: { releaseOwnership?: boolean; terminal?: boolean }) {
        shutdownOptions.push(options);
      }
    } as never,
    cleanup: () => ({ scanned: 0, removed: 0, skipped: 0, failures: 0, removedDirs: [] })
  });
  await application.initialize();
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const request = application.runRequest(async () => held);

  await assert.rejects(() => application.shutdown(10), /Timed out draining 1 MCP request/);
  assert.deepEqual(shutdownOptions, [{ releaseOwnership: false, terminal: true }]);
  assert.equal(application.state().state, "closed");
  release();
  await request;
});

test("JavaLspApplication daemon preflight rejects every unsafe path override before cleanup", async t => {
  const variables = ["JDTLS_DATA_DIR", "JDTLS_LOG_DIR", "JDTLS_EXTRA_ARGS"] as const;
  const previous = Object.fromEntries(variables.map(name => [name, process.env[name]]));
  const previousIsolation = process.env.JAVA_LSP_ISOLATED_VALIDATION;
  t.after(() => {
    for (const name of variables) {
      if (previous[name] === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = previous[name];
      }
    }
    if (previousIsolation === undefined) {
      delete process.env.JAVA_LSP_ISOLATED_VALIDATION;
    } else {
      process.env.JAVA_LSP_ISOLATED_VALIDATION = previousIsolation;
    }
  });
  // Isolated validation injects private JDTLS_* dirs as harness plumbing.
  // Production HTTP daemon rejection is only meaningful without that marker.
  delete process.env.JAVA_LSP_ISOLATED_VALIDATION;
  for (const name of variables) delete process.env[name];

  for (const [name, value] of [
    ["JDTLS_DATA_DIR", "/tmp/shared-jdtls-data"],
    ["JDTLS_LOG_DIR", "/tmp/shared-jdtls-logs"],
    ["JDTLS_EXTRA_ARGS", "-data /tmp/shared-jdtls-data"]
  ] as const) {
    process.env[name] = value;
    let cleanupCalled = false;
    const application = new JavaLspApplication({
      transportMode: "streamable_http",
      runtimes: { shutdownAll: async () => undefined } as never,
      cleanup: () => {
        cleanupCalled = true;
        return { scanned: 0, removed: 0, skipped: 0, failures: 0, removedDirs: [] };
      }
    });
    await assert.rejects(
      () => application.initialize(),
      name === "JDTLS_EXTRA_ARGS" ? /must not override -data/ : /rejects JDTLS_DATA_DIR\/JDTLS_LOG_DIR/
    );
    assert.equal(cleanupCalled, false);
    delete process.env[name];
  }
});

test("JavaLspApplication runs cache janitor periodically with retained roots and stops it on drain", async () => {
  const retained = new Set(["/repo-retained"]);
  const cleanupRoots: string[][] = [];
  let cleanupCalls = 0;
  const application = new JavaLspApplication({
    runtimes: {
      retainedRepoRoots: () => retained,
      shutdownAll: async () => undefined
    } as never,
    cacheJanitorIntervalMs: 15,
    cleanup: options => {
      cleanupCalls += 1;
      cleanupRoots.push([...(options.protectedCacheDirNames || [])]);
      return { scanned: 0, removed: 0, skipped: 0, failures: 0, removedDirs: [] };
    }
  });

  await application.initialize();
  await new Promise(resolve => setTimeout(resolve, 55));
  assert.ok(cleanupCalls >= 3, `expected startup plus periodic cleanup, got ${cleanupCalls}`);
  assert.ok(cleanupRoots.every(dirs => dirs.includes(repoHash("/repo-retained"))));

  await application.drain(100);
  const callsAtDrain = cleanupCalls;
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(cleanupCalls, callsAtDrain);
  await application.close();
});

test("JavaLspApplication degrades cache janitor failures without failing startup", async () => {
  const originalError = console.error;
  const errors: unknown[][] = [];
  console.error = (...args: unknown[]) => { errors.push(args); };
  try {
    const application = new JavaLspApplication({
      runtimes: { shutdownAll: async () => undefined } as never,
      cacheJanitorIntervalMs: 0,
      cleanup: () => { throw new Error("janitor failure"); }
    });
    const result = await application.initialize();
    assert.deepEqual(result, { scanned: 0, removed: 0, skipped: 0, failures: 1, removedDirs: [], reclaimedFiles: 0 });
    assert.equal(application.state().state, "ready");
    assert.equal(errors.length, 1);
    await application.close();
  } finally {
    console.error = originalError;
  }
});

test("HTTP application prewarms pinned repos serially and skips unpinned or duplicate roots", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "java-lsp-prewarm-"));
  const first = path.join(dir, "one");
  const second = path.join(dir, "two");
  const skipped = path.join(dir, "skip");
  await writeFile(path.join(dir, "projects.json"), JSON.stringify({
    aliases: [
      { id: "one", root: first, lspEnabled: true },
      { id: "one-alias", root: first, lspEnabled: true },
      { id: "skip", root: skipped, lspEnabled: false },
      { id: "two", root: second, lspEnabled: true }
    ]
  }));
  const events: string[] = [];
  let releaseFirst: () => void = () => undefined;
  const firstGate = new Promise<void>(resolve => {
    releaseFirst = resolve;
  });
  const application = new JavaLspApplication({
    transportMode: "streamable_http",
    projectsConfigPath: path.join(dir, "projects.json"),
    resolverOptions: { cwdFallback: "reject" },
    cacheJanitorIntervalMs: 0,
    cleanup: () => ({ scanned: 0, removed: 0, skipped: 0, failures: 0, removedDirs: [] }),
    runtimes: {
      initialize: async () => undefined,
      shutdownAll: async () => undefined,
      forceTerminateOwnedJdtls: async () => undefined,
      prewarmRepo: async (selector: { projectId?: string }, options?: { hydrate?: boolean }) => {
        events.push(`start:${selector.projectId}:${options?.hydrate ? "hot" : "cold"}`);
        if (selector.projectId === "one") await firstGate;
        events.push(`end:${selector.projectId}`);
      }
    } as never
  });
  await warmupInstalledJdks();
  await application.initialize();
  const prewarm = application.startPinnedRepoPrewarm();
  for (let attempt = 0; attempt < 200 && !events.includes("start:one:cold"); attempt += 1) {
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.deepEqual(events, ["start:one:cold"]);
  releaseFirst();
  await prewarm;
  assert.deepEqual(events, ["start:one:cold", "end:one", "start:two:cold", "end:two"]);
  await application.close();
});

test("HTTP application prewarms pinned aliases without a hydrate hot-set", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "java-lsp-prewarm-hot-"));
  await writeFile(path.join(dir, "projects.json"), JSON.stringify({
    aliases: [
      { id: "lishuedu", root: path.join(dir, "lishuedu"), lspEnabled: true },
      { id: "cipherlink", root: path.join(dir, "cipherlink"), lspEnabled: true }
    ]
  }));
  const flags: Array<{ id?: string; hydrate?: boolean }> = [];
  const originalError = console.error;
  const errors: string[] = [];
  console.error = (...args: unknown[]) => {
    errors.push(args.map(String).join(" "));
  };
  const application = new JavaLspApplication({
    transportMode: "streamable_http",
    projectsConfigPath: path.join(dir, "projects.json"),
    resolverOptions: { cwdFallback: "reject" },
    cacheJanitorIntervalMs: 0,
    cleanup: () => ({ scanned: 0, removed: 0, skipped: 0, failures: 0, removedDirs: [] }),
    runtimes: {
      initialize: async () => undefined,
      shutdownAll: async () => undefined,
      forceTerminateOwnedJdtls: async () => undefined,
      prewarmRepo: async (selector: { projectId?: string }) => {
        flags.push({ id: selector.projectId });
      }
    } as never
  });
  try {
    await warmupInstalledJdks();
    await application.initialize();
    await application.startPinnedRepoPrewarm();
    assert.deepEqual(flags, [
      { id: "lishuedu" },
      { id: "cipherlink" }
    ]);
    assert.ok(errors.some(line => /pinned repo prewarm begin lishuedu/.test(line)));
    assert.ok(errors.some(line => /pinned repo prewarm finished pins=2/.test(line)));
    await application.close();
  } finally {
    console.error = originalError;
  }
});

test("HTTP application continues pinned prewarm after a per-repo failure", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "java-lsp-prewarm-fail-"));
  await writeFile(path.join(dir, "projects.json"), JSON.stringify({
    aliases: [
      { id: "one", root: path.join(dir, "one"), lspEnabled: true },
      { id: "two", root: path.join(dir, "two"), lspEnabled: true }
    ]
  }));
  const events: string[] = [];
  const originalError = console.error;
  console.error = () => undefined;
  const application = new JavaLspApplication({
    transportMode: "streamable_http",
    projectsConfigPath: path.join(dir, "projects.json"),
    resolverOptions: { cwdFallback: "reject" },
    cacheJanitorIntervalMs: 0,
    cleanup: () => ({ scanned: 0, removed: 0, skipped: 0, failures: 0, removedDirs: [] }),
    runtimes: {
      initialize: async () => undefined,
      shutdownAll: async () => undefined,
      forceTerminateOwnedJdtls: async () => undefined,
      prewarmRepo: async (selector: { projectId?: string }) => {
        events.push(selector.projectId || "");
        if (selector.projectId === "one") throw new Error("first pin failed");
      }
    } as never
  });
  try {
    await warmupInstalledJdks();
    await application.initialize();
    await application.startPinnedRepoPrewarm();
    assert.deepEqual(events, ["one", "two"]);
    await application.close();
  } finally {
    console.error = originalError;
  }
});

test("stdio application does not prewarm pinned repos", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "java-lsp-prewarm-stdio-"));
  await writeFile(path.join(dir, "projects.json"), JSON.stringify({
    aliases: [{ id: "one", root: path.join(dir, "one"), lspEnabled: true }]
  }));
  let prewarms = 0;
  const application = new JavaLspApplication({
    projectsConfigPath: path.join(dir, "projects.json"),
    cacheJanitorIntervalMs: 0,
    cleanup: () => ({ scanned: 0, removed: 0, skipped: 0, failures: 0, removedDirs: [] }),
    runtimes: {
      initialize: async () => undefined,
      shutdownAll: async () => undefined,
      prewarmRepo: async () => {
        prewarms += 1;
      }
    } as never
  });
  await application.initialize();
  await application.startPinnedRepoPrewarm();
  assert.equal(prewarms, 0);
  await application.close();
});

test("JavaLspApplication bounds janitor intervals to the Node timer range", async () => {
  let cleanupCalls = 0;
  const application = new JavaLspApplication({
    runtimes: { shutdownAll: async () => undefined } as never,
    cacheJanitorIntervalMs: 2_147_483_648,
    cleanup: () => {
      cleanupCalls += 1;
      return { scanned: 0, removed: 0, skipped: 0, failures: 0, removedDirs: [] };
    }
  });

  await application.initialize();
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(cleanupCalls, 1, "an overflowing interval must not become a 1ms timer");
  await application.close();
});

test("JavaLspApplication default janitor runs off the main event loop", async t => {
  const cacheBase = await mkdtemp(path.join(tmpdir(), "java-lsp-app-offthread-cache-"));
  const repoBase = await mkdtemp(path.join(tmpdir(), "java-lsp-app-offthread-repos-"));
  const previousCacheBase = process.env.JAVA_LSP_CACHE_BASE;
  const previousTtl = process.env.JAVA_LSP_WORKTREE_CACHE_TTL_DAYS;
  process.env.JAVA_LSP_CACHE_BASE = cacheBase;
  process.env.JAVA_LSP_WORKTREE_CACHE_TTL_DAYS = "2";
  t.after(async () => {
    if (previousCacheBase === undefined) delete process.env.JAVA_LSP_CACHE_BASE;
    else process.env.JAVA_LSP_CACHE_BASE = previousCacheBase;
    if (previousTtl === undefined) delete process.env.JAVA_LSP_WORKTREE_CACHE_TTL_DAYS;
    else process.env.JAVA_LSP_WORKTREE_CACHE_TTL_DAYS = previousTtl;
    await Promise.all([
      rm(cacheBase, { recursive: true, force: true }),
      rm(repoBase, { recursive: true, force: true })
    ]);
  });

  const now = Date.now();
  const entries = 20;
  const filesPerEntry = 150;
  for (let i = 0; i < entries; i += 1) {
    const repoRoot = path.join(repoBase, `repo-${i}`);
    await mkdir(repoRoot, { recursive: true });
    const cacheName = i.toString(16).padStart(12, "0");
    const cacheDir = path.join(cacheBase, cacheName);
    const dataDir = path.join(cacheDir, "data");
    await mkdir(dataDir, { recursive: true });
    const isExpired = i < 4;
    await writeFile(path.join(cacheDir, "repo-meta.json"), JSON.stringify({
      schemaVersion: 2,
      repoRoot,
      lastRequestAt: new Date(now - (isExpired ? 4 : 0.25) * 86400000).toISOString()
    }));
    await Promise.all(
      Array.from({ length: filesPerEntry }, (_, fileIndex) =>
        writeFile(path.join(dataDir, `f-${fileIndex}.txt`), "payload\n")
      )
    );
  }

  const application = new JavaLspApplication({
    runtimes: { shutdownAll: async () => undefined } as never,
    cacheJanitorIntervalMs: 0
  });
  const monitor = monitorEventLoopDelay({ resolution: 5 });
  monitor.enable();
  let heartbeatTicks = 0;
  const heartbeat = setInterval(() => {
    heartbeatTicks += 1;
  }, 5);
  try {
    const result = await application.initialize();
    assert.equal(result.scanned, entries);
    assert.equal(result.removed, 4);
    assert.equal(result.failures, 0);
    assert.ok(heartbeatTicks >= 2, `expected event loop heartbeats during default janitor sweep, got ${heartbeatTicks}`);
    const maxDelayMs = monitor.max / 1e6;
    assert.ok(maxDelayMs < 50, `expected main event loop delay < 50ms during default janitor sweep, got ${maxDelayMs.toFixed(2)}ms`);
  } finally {
    clearInterval(heartbeat);
    monitor.disable();
    await application.close();
  }
});

test("JavaLspApplication prevents overlapping periodic cache janitor runs", async () => {
  let calls = 0;
  let inFlight = 0;
  let maxConcurrent = 0;
  let secondStarted!: () => void;
  let releaseSecond!: () => void;
  let thirdStarted!: () => void;
  const secondStartedPromise = new Promise<void>(resolve => { secondStarted = resolve; });
  const secondGate = new Promise<void>(resolve => { releaseSecond = resolve; });
  const thirdStartedPromise = new Promise<void>(resolve => { thirdStarted = resolve; });

  const application = new JavaLspApplication({
    runtimes: { shutdownAll: async () => undefined } as never,
    cacheJanitorIntervalMs: 10,
    cleanup: async () => {
      calls += 1;
      inFlight += 1;
      maxConcurrent = Math.max(maxConcurrent, inFlight);
      try {
        if (calls === 2) {
          secondStarted();
          await secondGate;
        } else if (calls === 3) {
          thirdStarted();
        }
        return { scanned: 0, removed: 0, skipped: 0, failures: 0, removedDirs: [] };
      } finally {
        inFlight -= 1;
      }
    }
  });

  const keepAlive = setInterval(() => undefined, 50);
  try {
    await application.initialize();
    assert.equal(calls, 1);
    await secondStartedPromise;
    // Wait several interval ticks while the second sweep is still in flight.
    await new Promise<void>(resolve => {
      let ticks = 0;
      const timer = setInterval(() => {
        ticks += 1;
        if (ticks >= 4) {
          clearInterval(timer);
          resolve();
        }
      }, 10);
    });
    assert.equal(calls, 2, "overlapping periodic ticks must not start concurrent janitor runs");
    assert.equal(maxConcurrent, 1);

    releaseSecond();
    await thirdStartedPromise;
    assert.equal(maxConcurrent, 1);
  } finally {
    clearInterval(keepAlive);
    releaseSecond();
    await application.close();
  }
});

test("JavaLspApplication drain, close, and forceClose settle cleanly while a periodic janitor is active", async t => {
  const cacheBase = await mkdtemp(path.join(tmpdir(), "java-lsp-shutdown-janitor-"));
  const previousCacheBase = process.env.JAVA_LSP_CACHE_BASE;
  process.env.JAVA_LSP_CACHE_BASE = cacheBase;
  t.after(async () => {
    if (previousCacheBase === undefined) delete process.env.JAVA_LSP_CACHE_BASE;
    else process.env.JAVA_LSP_CACHE_BASE = previousCacheBase;
    await rm(cacheBase, { recursive: true, force: true });
  });

  const keepAlive = setInterval(() => undefined, 50);
  try {
    for (const mode of ["drain", "close", "forceClose"] as const) {
      let periodicEntered!: () => void;
      const periodicEnteredPromise = new Promise<void>(resolve => { periodicEntered = resolve; });
      let releasePeriodic!: () => void;
      const periodicHold = new Promise<void>(resolve => { releasePeriodic = resolve; });
      let calls = 0;
      const application = new JavaLspApplication({
        runtimes: {
          shutdownAll: async () => undefined,
          forceTerminateOwnedJdtls: async () => undefined
        } as never,
        cacheJanitorIntervalMs: 10,
        cleanup: async () => {
          calls += 1;
          if (calls === 2) {
            periodicEntered();
            await periodicHold;
          }
          return { scanned: 0, removed: 0, skipped: 0, failures: 0, removedDirs: [] };
        }
      });

      await application.initialize();
      await periodicEnteredPromise;
      if (mode === "drain") {
        await application.drain(100);
        await application.close();
      } else if (mode === "close") {
        await application.close();
      } else {
        await application.forceClose(100);
      }
      const callsAtShutdown = calls;
      releasePeriodic();
      await new Promise<void>(resolve => {
        let ticks = 0;
        const timer = setInterval(() => {
          ticks += 1;
          if (ticks >= 3) {
            clearInterval(timer);
            resolve();
          }
        }, 10);
      });
      assert.equal(calls, callsAtShutdown, `${mode} must stop periodic janitor scheduling`);
    }

    // Also verify shutdown settles cleanly while a default off-thread worker is scheduled.
    const defaultApp = new JavaLspApplication({
      runtimes: {
        shutdownAll: async () => undefined,
        forceTerminateOwnedJdtls: async () => undefined
      } as never,
      cacheJanitorIntervalMs: 10
    });
    await defaultApp.initialize();
    await defaultApp.drain(100);
    await defaultApp.forceClose(100);
  } finally {
    clearInterval(keepAlive);
  }
});
