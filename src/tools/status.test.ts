import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";
import { DeadlineBudget } from "../runtime/deadline-budget.js";
import { JavaIntelligenceError } from "../runtime/intelligence-error.js";
import { javaStatus, javaStatusFromMemory, statusSchema } from "./status.js";
import type { ResolvedRepo } from "../repo-resolver.js";
import type { ToolContext } from "./context.js";

test("status summary and diagnostics expose cold-index preparation without probing the repo", () => {
  const repoRoot = "/repos/试卷 cold workspace";
  const resolved: ResolvedRepo = {
    repoRoot, repoHash: "cold", rootSource: "explicit", aliases: [], layoutProfile: "generic-java",
    lsp: { enabled: true, matchedBy: "direct-root", effectiveRepoRoot: repoRoot },
    worktree: { repoRoot, repoHash: "cold", isLinkedWorktree: false }
  };
  const preparation = { state: "RETRYING" as const, lastError: "capture failed", retryInMs: 5000 };
  for (const detail of [undefined, "diagnostic"] as const) {
    const result = javaStatusFromMemory({ resolved, labels: { state: "NOT_READY" }, indexPreparation: preparation }, { start: false, detail });
    const guidance = result.indexPreparation;
    assert.ok(guidance && typeof guidance === "object" && "instructions" in guidance);
    const { instructions, ...metadata } = guidance;
    assert.match(String(instructions), /original tool call/);
    assert.deepEqual(metadata, {
      ...preparation, retryAfterMs: 5000,
      nextAction: { tool: "java_status", arguments: { repoRoot, start: false } }
    });
    for (const phase of ["NOT_STARTED", "BUILDING", "SCHEDULED", "UNAVAILABLE"] as const) {
      const status = javaStatusFromMemory({ resolved, labels: { state: "NOT_READY" }, indexPreparation: { state: phase } }, { start: false, detail });
      const advice = status.indexPreparation;
      assert.ok(advice && typeof advice === "object" && "instructions" in advice, phase);
      if (phase === "BUILDING" || phase === "SCHEDULED") {
        assert.deepEqual("nextAction" in advice && advice.nextAction, { tool: "java_status", arguments: { repoRoot, start: false } });
        assert.equal("retryAfterMs" in advice && advice.retryAfterMs, 1000);
      } else {
        assert.equal("nextAction" in advice, false);
        assert.equal("retryAfterMs" in advice, false);
        assert.match(String(advice.instructions), phase === "NOT_STARTED" ? /java_symbol.*java_impact/ : /unavailable/);
      }
    }
    assert.equal(result.repoRoot, repoRoot);
    assert.equal(result.runtime, "NONE");
    assert.deepEqual(result.indexView, { state: "NOT_READY" });
  }
  const ready = javaStatusFromMemory({ resolved, labels: { state: "FRESH", snapshotId: "snapshot-held" } }, { start: false });
  assert.equal(Object.hasOwn(ready, "indexPreparation"), false);
  const explicitCompact = javaStatusFromMemory(
    { resolved, labels: { state: "FRESH", snapshotId: "snapshot-held" } },
    z.object(statusSchema).parse({ start: false, detail: "compact" })
  );
  assert.deepEqual(explicitCompact, ready);
  assert.equal(explicitCompact.version, 2);
  const explicitSummary = javaStatusFromMemory(
    { resolved, labels: { state: "FRESH", snapshotId: "snapshot-held" } },
    z.object(statusSchema).parse({ start: false, detail: "summary" })
  );
  assert.equal(Object.hasOwn(explicitSummary, "version"), false);
  assert.equal(explicitSummary.rootSource, "explicit");
});

test("java_status exposes runtime build and root source metadata in summary mode", async () => {
  const context = {
    repoRoot: "/tmp/demo",
    repoHash: "demo",
    aliases: ["demo"],
    layoutProfile: "generic-java",
    rootSource: "explicit",
    lsp: {
      enabled: true,
      matchedBy: "direct-root",
      effectiveRepoRoot: "/tmp/demo"
    },
    session: {
      status() {
        return testSessionStatus(false);
      }
    },
    router: {
      rgCacheStatus() {
        return { entries: 0 };
      }
    }
  } as unknown as ToolContext;

  const compactDefault = await javaStatus(context, { start: false });
  assert.equal(compactDefault.version, 2);
  assert.equal(Object.hasOwn(compactDefault, "rootSource"), false);
  assert.equal(Object.hasOwn(compactDefault, "runtimeBuild"), false);

  const result = await javaStatus(context, { start: false, detail: "summary" });

  assert.equal(result.rootSource, "explicit");
  assert.equal((result.layout as Record<string, unknown>).layoutProfile, "generic-java");
  assert.equal(typeof (result.runtimeBuild as Record<string, unknown>).generatedAt, "string");
  assert.equal(typeof (result.runtimeBuild as Record<string, unknown>).defaultsFingerprint, "string");
});

test("java_status returns compact v2 by default and honors summary and diagnostic modes", async () => {
  const context = {
    repoRoot: "/tmp/demo",
    repoHash: "demo",
    aliases: ["demo"],
    layoutProfile: "generic-java",
    rootSource: "explicit",
    lsp: {
      enabled: true,
      matchedBy: "direct-root",
      effectiveRepoRoot: "/tmp/demo"
    },
    session: {
      async ensureStarted() {
        return undefined;
      },
      status() {
        return {
          repoRoot: "/tmp/demo",
          dataDir: "/tmp/demo/.jdtls",
          logFile: "/tmp/demo/jdtls.log",
          jdtlsBin: "/opt/homebrew/bin/jdtls",
          state: "READY",
          started: true,
          restartBackoff: { consecutiveFailures: 0, blockedUntilExplicitReset: false },
          pid: 1234,
          knownDiagnostics: 0,
          openDocuments: 1,
          cache: {
            enabled: true,
            entries: 2,
            hits: 3,
            misses: 4,
            invalidations: 0
          },
          buildSystem: "maven",
          projectJdk: {
            requiredMajor: 21,
            primarySource: "maven",
            allSources: ["maven"],
            status: "resolved",
            candidates: ["21:/Library/Java/JavaVirtualMachines/jdk-21.jdk/Contents/Home"],
            notes: []
          },
          generatedCode: {
            lombok: {
              detected: true,
              agentEnabled: true,
              jar: "/tmp/lombok.jar",
              status: "enabled"
            },
            annotationProcessing: {
              detectedProcessors: ["lombok"],
              enabled: true,
              source: "auto"
            },
            generatedCodeSemantics: "ok"
          },
          progress: {
            active: 0,
            activeMessages: []
          }
        };
      }
    },
    router: {
      rgCacheStatus() {
        return {
          enabled: true,
          entries: 1,
          hits: 2,
          misses: 3,
          generation: 0,
          ttlMs: 300000
        };
      }
    }
  } as unknown as ToolContext;

  const defaultStart = await javaStatus(context, { start: true });
  const compactResult = await javaStatus(context, { start: true, detail: "compact" });
  const summary = await javaStatus(context, { start: false, detail: "summary" });
  const diagnostic = await javaStatus(context, { start: false, detail: "diagnostic" });

  assert.deepEqual(defaultStart, compactResult);
  assert.equal(compactResult.version, 2);
  assert.equal(compactResult.runtime, "ACTIVE");
  assert.equal(compactResult.state, "READY");
  assert.equal(compactResult.started, true);
  assert.deepEqual(compactResult.lsp, { enabled: true });
  assert.equal(Object.hasOwn(compactResult, "dataDir"), false);
  assert.equal(Object.hasOwn(compactResult, "rgCache"), false);
  assert.equal(Object.hasOwn(compactResult, "layout"), false);
  assert.equal(Object.hasOwn(compactResult, "runtimeBuild"), false);
  assert.equal(Object.hasOwn(compactResult, "projectJdk"), false);
  assert.equal(summary.started, true);
  assert.equal(Object.hasOwn(summary, "version"), false);
  assert.equal(Object.hasOwn(summary, "dataDir"), false);
  assert.equal(Object.hasOwn(summary, "logFile"), false);
  assert.equal(Object.hasOwn(summary, "rgCache"), false);
  assert.equal(Object.hasOwn(summary, "fileWatcher"), false);
  assert.equal(Object.hasOwn(summary.projectJdk as Record<string, unknown>, "candidates"), false);
  assert.equal(Object.hasOwn(summary.generatedCode as Record<string, unknown>, "jar"), false);
  assert.equal(diagnostic.dataDir, "/tmp/demo/.jdtls");
  assert.equal(Object.hasOwn(diagnostic, "fileWatcher"), false);
  assert.equal(Object.hasOwn(diagnostic, "rgCache"), true);
  // Task 35 Step 8 (Phase 5 KEEP_EXPLICIT decision): java_status must explain
  // why semanticPolicy=auto skips semantic work, not just that it did.
  assert.match(diagnostic.semanticAutoPolicy as string, /auto runs live JDT semantic lookups only for service-profile anchors/);
});

test("java_status disabled LSP path honors compact, summary, and diagnostic detail", async () => {
  const context = {
    repoRoot: "/tmp/demo",
    repoHash: "demo",
    aliases: ["demo"],
    layoutProfile: "generic-java",
    rootSource: "explicit",
    lsp: {
      enabled: false,
      matchedBy: "none",
      effectiveRepoRoot: "/tmp/demo",
      reason: "disabled in projects.json",
      enableHint: "Enable in projects.json"
    },
    session: { status: () => testSessionStatus(false) },
    router: { rgCacheStatus: () => ({ entries: 0 }) }
  } as never;

  const compactDisabled = await javaStatus(context, { start: true });
  const summaryDisabled = await javaStatus(context, { start: true, detail: "summary" });
  const diagnosticDisabled = await javaStatus(context, { start: true, detail: "diagnostic" });

  assert.equal(compactDisabled.version, 2);
  assert.equal(compactDisabled.started, false);
  assert.deepEqual(compactDisabled.lsp, { enabled: false, reason: "disabled in projects.json" });
  assert.equal(Object.hasOwn(compactDisabled, "layout"), false);
  assert.equal(Object.hasOwn(summaryDisabled, "version"), false);
  assert.equal(Object.hasOwn(summaryDisabled, "layout"), true);
  assert.equal(Object.hasOwn(diagnosticDisabled, "rootWarnings"), true);
});

test("java_status exposes db and builder fields in summary mode without requiring diagnostic detail", async () => {
  const context = {
    repoRoot: "/tmp/demo",
    session: { status: () => testSessionStatus(false) },
    router: { rgCacheStatus: () => ({ entries: 0 }) },
    javaIndexClient: {
      async status() {
        return {
          state: "READY",
          indexedGeneration: 7,
          files: 12,
          types: 12,
          methods: 4,
          edges: 3,
          snapshotBytes: 1024,
          pendingForeground: 0,
          pendingBackground: 2,
          coverage: [{
            root: "src/main/java",
            generation: 7,
            state: "COMPLETE",
            discoveredFiles: 12,
            indexedFiles: 12,
            failedFiles: 0,
            recoveredFiles: 0,
            extractorVersion: "test"
          }],
          db: { bytes: 4096, cacheKb: 32768 },
          builder: { state: "idle", queued: 0, pid: 4242 }
        };
      }
    }
  } as unknown as ToolContext;

  const compactResult = await javaStatus(context, { start: false });
  const compactIndex = compactResult.javaIndex as Record<string, unknown>;
  assert.equal(compactResult.version, 2);
  assert.equal(compactIndex.files, 12);
  assert.equal(Object.hasOwn(compactIndex, "db"), false);

  const result = await javaStatus(context, { start: false, detail: "summary" });
  const javaIndex = result.javaIndex as Record<string, unknown>;
  assert.equal(javaIndex.files, 12);
  assert.deepEqual(javaIndex.db, { bytes: 4096, cacheKb: 32768 });
  assert.deepEqual(javaIndex.builder, { state: "idle", queued: 0, pid: 4242 });
});

test("java_status forwards the request absolute budget to JavaIndex status", async () => {
  const budget = DeadlineBudget.fromTimeout(250);
  let observedBudget: DeadlineBudget | undefined;
  const context = {
    repoRoot: "/tmp/demo",
    session: { status: () => testSessionStatus(false) },
    router: { rgCacheStatus: () => ({ entries: 0 }) },
    javaIndexClient: {
      async status(options?: { budget?: DeadlineBudget }) {
        observedBudget = options?.budget;
        return undefined;
      }
    }
  } as unknown as ToolContext;

  await javaStatus(context, { start: false }, { budget } as never);

  assert.equal(observedBudget, budget);
});

test("java_status start consumes the same absolute request budget", async () => {
  const budget = DeadlineBudget.fromTimeout(250);
  let observedBudget: DeadlineBudget | undefined;
  const context = {
    repoRoot: "/tmp/demo",
    lsp: { enabled: true },
    session: {
      async ensureStarted(received?: DeadlineBudget) {
        observedBudget = received;
      },
      status: () => testSessionStatus(true)
    },
    router: { rgCacheStatus: () => ({ entries: 0 }) }
  } as unknown as ToolContext;

  await javaStatus(context, { start: true }, { budget } as never);

  assert.equal(observedBudget, budget);
});

for (const code of ["DEADLINE_EXCEEDED", "JDT_SERVER_ERROR"] as const) {
  test(`java_status handles ${code} by code rather than deadline message`, async () => {
    const failure = new JavaIntelligenceError(code, "Deadline exceeded at jdtls.project.import after 120000ms");
    const context = {
      repoRoot: "/tmp/demo",
      session: {
        async ensureStarted() { throw failure; },
        status: () => testSessionStatus(false)
      },
      router: { rgCacheStatus: () => ({ entries: 0 }) }
    } as unknown as ToolContext;
    if (code === "DEADLINE_EXCEEDED") {
      assert.equal((await javaStatus(context, { start: true })).started, false);
    } else {
      await assert.rejects(javaStatus(context, { start: true }), error => error === failure);
    }
  });
}

function testSessionStatus(started: boolean): Record<string, unknown> {
  return {
    repoRoot: "/tmp/demo",
    dataDir: "/tmp/demo/.jdtls",
    logFile: "/tmp/demo/jdtls.log",
    jdtlsBin: "/opt/homebrew/bin/jdtls",
    state: started ? "READY" : "NEW",
    started,
    restartBackoff: { consecutiveFailures: 0, blockedUntilExplicitReset: false },
    knownDiagnostics: 0,
    openDocuments: 0,
    cache: {
      enabled: true,
      entries: 0,
      hits: 0,
      misses: 0,
      invalidations: 0
    },
    buildSystem: "unknown",
    projectJdk: {
      primarySource: "missing",
      allSources: [],
      status: "missing",
      candidates: [],
      notes: []
    },
    generatedCode: {
      lombok: {
        detected: false,
        agentEnabled: false,
        status: "not-detected"
      },
      annotationProcessing: {
        detectedProcessors: [],
        enabled: false,
        source: "not-detected"
      },
      generatedCodeSemantics: "not-detected"
    },
    progress: {
      active: 0,
      activeMessages: []
    }
  };
}
