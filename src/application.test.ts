import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { deferred } from "./test-support/deferred.test.js";
import { JavaLspApplication } from "./application.js";
import { WORKTREE_IDLE_MS } from "./java-index/snapshot/worktree-idle.js";
import { repoHash } from "./path-utils.js";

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
  const shutdownOptions: Array<{ releaseOwnership?: boolean } | undefined> = [];
  const runtimes = {
    async shutdownAll(options?: { releaseOwnership?: boolean }) {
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
  assert.deepEqual(shutdownOptions, [{ releaseOwnership: true }]);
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
  const shutdownOptions: Array<{ releaseOwnership?: boolean }> = [];
  const application = new JavaLspApplication({
    runtimes: {
      async shutdownAll(options: { releaseOwnership?: boolean }) {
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
  assert.deepEqual(shutdownOptions, [{ releaseOwnership: true }]);
});

test("JavaLspApplication retains ownership when bounded drain times out", async () => {
  const shutdownOptions: Array<{ releaseOwnership?: boolean }> = [];
  const application = new JavaLspApplication({
    runtimes: {
      async shutdownAll(options: { releaseOwnership?: boolean }) {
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
  assert.deepEqual(shutdownOptions, [{ releaseOwnership: false }]);
  assert.equal(application.state().state, "closed");
  release();
  await request;
});

test("JavaLspApplication starts with legacy JDT environment variables", async t => {
  const variables = ["JDTLS_DATA_DIR", "JDTLS_LOG_DIR", "JDTLS_EXTRA_ARGS"] as const;
  const previous = Object.fromEntries(variables.map(name => [name, process.env[name]]));
  t.after(() => {
    for (const name of variables) {
      if (previous[name] === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = previous[name];
      }
    }
  });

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
    await application.initialize();
    assert.equal(cleanupCalled, true);
    assert.equal(application.state().state, "ready");
    await application.close();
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
      { id: "one-alias", root: first, pinned: true },
      { id: "skip", root: skipped, lspEnabled: true, pinned: false },
      { id: "two", root: second, lspEnabled: false, pinned: true }
    ]
  }));
  const events: string[] = [];
  let releaseFirst: () => void = () => undefined;
  const firstStarted = deferred<void>();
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
      prewarmRepo: async (selector: { projectId?: string }) => {
        events.push(`start:${selector.projectId}`);
        if (selector.projectId === "one") {
          firstStarted.resolve();
          await firstGate;
        }
        events.push(`end:${selector.projectId}`);
      }
    } as never
  });
  await application.initialize();
  const prewarm = application.startPinnedRepoPrewarm();
  await firstStarted.promise;
  assert.deepEqual(events, ["start:one"]);
  releaseFirst();
  await prewarm;
  assert.deepEqual(events, ["start:one", "end:one", "start:two", "end:two"]);
  await application.close();
});

test("HTTP application logs pinned prewarm progress", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "java-lsp-prewarm-hot-"));
  await writeFile(path.join(dir, "projects.json"), JSON.stringify({
    aliases: [
      { id: "lishuedu", root: path.join(dir, "lishuedu"), lspEnabled: true },
      { id: "cipherlink", root: path.join(dir, "cipherlink"), lspEnabled: true }
    ]
  }));
  const flags: Array<{ id?: string }> = [];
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
      prewarmRepo: async (selector: { projectId?: string }) => {
        flags.push({ id: selector.projectId });
      }
    } as never
  });
  try {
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
      prewarmRepo: async (selector: { projectId?: string }) => {
        events.push(selector.projectId || "");
        if (selector.projectId === "one") throw new Error("first pin failed");
      }
    } as never
  });
  try {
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

test("JavaLspApplication awaits async cleanup and prevents overlapping periodic janitor runs", async t => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  let inFlight = 0;
  let maxConcurrent = 0;
  let totalCalls = 0;
  const secondGate = deferred<void>();
  const secondStarted = deferred<void>();

  const application = new JavaLspApplication({
    runtimes: { shutdownAll: async () => undefined } as never,
    cacheJanitorIntervalMs: 10,
    cleanup: async () => {
      totalCalls += 1;
      inFlight += 1;
      maxConcurrent = Math.max(maxConcurrent, inFlight);
      try {
        if (totalCalls === 2) {
          secondStarted.resolve();
          await secondGate.promise;
        }
        return { scanned: 0, removed: 0, skipped: 0, failures: 0, removedDirs: [] };
      } finally {
        inFlight -= 1;
      }
    }
  });

  await application.initialize();
  assert.equal(totalCalls, 1);
  t.mock.timers.tick(10);
  await secondStarted.promise;
  t.mock.timers.tick(50);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(totalCalls, 2, "periodic timer must not start a third run while the second run is in flight");
  assert.equal(maxConcurrent, 1, "janitor cleanup runs must never overlap");
  secondGate.resolve();
  await application.close();
});

test("JavaLspApplication does not transition to ready when closed during async initialize cleanup", async () => {
  const initGate = deferred<void>();
  const cleanupStarted = deferred<void>();

  const application = new JavaLspApplication({
    runtimes: { shutdownAll: async () => undefined } as never,
    cacheJanitorIntervalMs: 10,
    cleanup: async () => {
      cleanupStarted.resolve();
      await initGate.promise;
      return { scanned: 0, removed: 0, skipped: 0, failures: 0, removedDirs: [] };
    }
  });

  const initPromise = application.initialize();
  await cleanupStarted.promise;
  const closePromise = application.close();
  initGate.resolve();
  await Promise.all([initPromise, closePromise]);
  assert.equal(application.state().state, "closed");
});

test("JavaLspApplication logs periodic cache janitor tick failures and keeps the interval active", async t => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  let cleanupCalls = 0;
  let reloadCalls = 0;
  const logged: string[] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => {
    logged.push(args.map(String).join(" "));
  };
  t.after(() => {
    console.error = originalError;
  });

  const application = new JavaLspApplication({
    runtimes: { shutdownAll: async () => undefined } as never,
    cacheJanitorIntervalMs: 10,
    cleanup: () => {
      cleanupCalls += 1;
      return { scanned: 0, removed: 0, skipped: 0, failures: 0, removedDirs: [] };
    }
  });
  await application.initialize();
  assert.equal(cleanupCalls, 1);

  application.registry.reloadIfChanged = async () => {
    reloadCalls += 1;
    if (reloadCalls === 1) {
      throw new Error("injected tick reload failure");
    }
  };

  t.mock.timers.tick(10);
  await new Promise<void>(resolve => setImmediate(resolve));
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(reloadCalls, 1);
  assert.equal(cleanupCalls, 1);
  assert.ok(logged.some(line => line.includes("cache janitor tick failed") && line.includes("injected tick reload failure")));

  t.mock.timers.tick(10);
  await new Promise<void>(resolve => setImmediate(resolve));
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(reloadCalls, 2);
  assert.equal(cleanupCalls, 2, "interval must remain active after a logged tick failure");

  await application.close();
});

test("JavaLspApplication normalizes JAVA_LSP_STATIC_WORKTREE_GC and warns on invalid values", async t => {
  const keys = ["JAVA_LSP_STATIC_WORKTREE_GC", "JAVA_LSP_STATIC_WORKTREE_IDLE_MS", "JAVA_LSP_WORKTREE_CACHE_TTL_DAYS"] as const;
  const saved = new Map<string, string | undefined>(keys.map(key => [key, process.env[key]]));
  const logged: string[] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => {
    logged.push(args.map(String).join(" "));
  };
  t.after(() => {
    console.error = originalError;
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const buildConfig = async (env: Partial<Record<(typeof keys)[number], string>>) => {
    logged.length = 0;
    for (const key of keys) {
      if (env[key] === undefined) delete process.env[key];
      else process.env[key] = env[key];
    }
    const app = new JavaLspApplication({
      index: false,
      cacheJanitorIntervalMs: 0,
      cleanup: () => ({ scanned: 0, removed: 0, skipped: 0, failures: 0, removedDirs: [] })
    });
    const runtimeOptions = Reflect.get(app.runtimes, "options") as {
      worktreeIdle?: { mode: "observe" | "enforce"; idleMs?: number };
    };
    const worktreeIdle = runtimeOptions.worktreeIdle;
    await app.close();
    return { worktreeIdle, warnings: [...logged] };
  };

  const observed = await buildConfig({ JAVA_LSP_STATIC_WORKTREE_GC: "  OBSERVE \t" });
  assert.equal(observed.worktreeIdle?.mode, "observe");
  assert.equal(observed.worktreeIdle?.idleMs, WORKTREE_IDLE_MS);
  assert.deepEqual(observed.warnings, []);

  const enforced = await buildConfig({ JAVA_LSP_STATIC_WORKTREE_GC: "EnForce" });
  assert.equal(enforced.worktreeIdle?.mode, "enforce");
  assert.equal(enforced.worktreeIdle?.idleMs, WORKTREE_IDLE_MS);
  assert.deepEqual(enforced.warnings, []);

  for (const disabledValue of ["", "   ", "off", " OFF "]) {
    const disabled = await buildConfig({ JAVA_LSP_STATIC_WORKTREE_GC: disabledValue });
    assert.equal(disabled.worktreeIdle, undefined);
    assert.deepEqual(disabled.warnings, []);
  }

  const invalid = await buildConfig({ JAVA_LSP_STATIC_WORKTREE_GC: "true" });
  assert.equal(invalid.worktreeIdle, undefined);
  assert.equal(invalid.warnings.length, 1);
  assert.match(invalid.warnings[0] ?? "", /\[codex-java-lsp\].*JAVA_LSP_STATIC_WORKTREE_GC/);
});

test("JavaLspApplication resolves static worktree idleMs with TTL fallback and startup warnings", async t => {
  const keys = ["JAVA_LSP_STATIC_WORKTREE_GC", "JAVA_LSP_STATIC_WORKTREE_IDLE_MS", "JAVA_LSP_WORKTREE_CACHE_TTL_DAYS"] as const;
  const saved = new Map<string, string | undefined>(keys.map(key => [key, process.env[key]]));
  const logged: string[] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => {
    logged.push(args.map(String).join(" "));
  };
  t.after(() => {
    console.error = originalError;
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const buildIdle = async (env: Partial<Record<(typeof keys)[number], string>>) => {
    logged.length = 0;
    for (const key of keys) {
      if (env[key] === undefined) delete process.env[key];
      else process.env[key] = env[key];
    }
    const app = new JavaLspApplication({
      index: false,
      cacheJanitorIntervalMs: 0,
      cleanup: () => ({ scanned: 0, removed: 0, skipped: 0, failures: 0, removedDirs: [] })
    });
    const runtimeOptions = Reflect.get(app.runtimes, "options") as {
      worktreeIdle?: { mode: "observe" | "enforce"; idleMs?: number };
    };
    const idleMs = runtimeOptions.worktreeIdle?.idleMs;
    await app.close();
    return { idleMs, warnings: [...logged] };
  };

  const explicit = await buildIdle({
    JAVA_LSP_STATIC_WORKTREE_GC: "observe",
    JAVA_LSP_STATIC_WORKTREE_IDLE_MS: " 90000 ",
    JAVA_LSP_WORKTREE_CACHE_TTL_DAYS: "5"
  });
  assert.equal(explicit.idleMs, 90_000);
  assert.deepEqual(explicit.warnings, []);

  const invalidIdleFallsBackToTtl = await buildIdle({
    JAVA_LSP_STATIC_WORKTREE_GC: "observe",
    JAVA_LSP_STATIC_WORKTREE_IDLE_MS: "0",
    JAVA_LSP_WORKTREE_CACHE_TTL_DAYS: "3"
  });
  assert.equal(invalidIdleFallsBackToTtl.idleMs, 3 * 24 * 60 * 60 * 1000);
  assert.equal(invalidIdleFallsBackToTtl.warnings.length, 1);
  assert.match(invalidIdleFallsBackToTtl.warnings[0] ?? "", /\[codex-java-lsp\].*JAVA_LSP_STATIC_WORKTREE_IDLE_MS/);

  const zeroTtlFallsBackToDefault = await buildIdle({
    JAVA_LSP_STATIC_WORKTREE_GC: "enforce",
    JAVA_LSP_WORKTREE_CACHE_TTL_DAYS: "0"
  });
  assert.equal(zeroTtlFallsBackToDefault.idleMs, WORKTREE_IDLE_MS);
  assert.deepEqual(zeroTtlFallsBackToDefault.warnings, []);

  const invalidTtlWarnsAndFallsBack = await buildIdle({
    JAVA_LSP_STATIC_WORKTREE_GC: "observe",
    JAVA_LSP_WORKTREE_CACHE_TTL_DAYS: "-1"
  });
  assert.equal(invalidTtlWarnsAndFallsBack.idleMs, WORKTREE_IDLE_MS);
  assert.equal(invalidTtlWarnsAndFallsBack.warnings.length, 1);
  assert.match(invalidTtlWarnsAndFallsBack.warnings[0] ?? "", /\[codex-java-lsp\].*JAVA_LSP_WORKTREE_CACHE_TTL_DAYS/);

  const floatIdleWarnsAndFallsBack = await buildIdle({
    JAVA_LSP_STATIC_WORKTREE_GC: "observe",
    JAVA_LSP_STATIC_WORKTREE_IDLE_MS: "1.9"
  });
  assert.equal(floatIdleWarnsAndFallsBack.idleMs, WORKTREE_IDLE_MS);
  assert.equal(floatIdleWarnsAndFallsBack.warnings.length, 1);
  assert.match(floatIdleWarnsAndFallsBack.warnings[0] ?? "", /\[codex-java-lsp\].*JAVA_LSP_STATIC_WORKTREE_IDLE_MS/);

  const maxSafeIdle = await buildIdle({
    JAVA_LSP_STATIC_WORKTREE_GC: "observe",
    JAVA_LSP_STATIC_WORKTREE_IDLE_MS: String(Number.MAX_SAFE_INTEGER)
  });
  assert.equal(maxSafeIdle.idleMs, Number.MAX_SAFE_INTEGER);
  assert.deepEqual(maxSafeIdle.warnings, []);

  const unsafeIdleWarnsAndFallsBack = await buildIdle({
    JAVA_LSP_STATIC_WORKTREE_GC: "observe",
    JAVA_LSP_STATIC_WORKTREE_IDLE_MS: "9007199254740992"
  });
  assert.equal(unsafeIdleWarnsAndFallsBack.idleMs, WORKTREE_IDLE_MS);
  assert.equal(unsafeIdleWarnsAndFallsBack.warnings.length, 1);
  assert.match(unsafeIdleWarnsAndFallsBack.warnings[0] ?? "", /\[codex-java-lsp\].*JAVA_LSP_STATIC_WORKTREE_IDLE_MS/);
});
