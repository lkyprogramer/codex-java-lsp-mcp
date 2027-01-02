import assert from "node:assert/strict";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { JavaLspApplication } from "./application.js";
import { readFileSync } from "node:fs";
import type { ImpactOptions, ImpactResult } from "./agent-types.js";
import { JAVA_IMPACT_TOOL_DESCRIPTION } from "./tools/impact.js";
import { createMcpServer, javaRuntimeDescription, javaSymbolDescription, PUBLIC_JAVA_TOOLS, type McpTransportMode } from "./mcp-server-factory.js";
import { experimentalSymbolOpsFromEnvironment } from "./tools/symbol.js";
import { AliasRegistry } from "./alias-registry.js";
import { RepoResolver } from "./repo-resolver.js";
import { repoHash } from "./path-utils.js";
import { resetImpactTelemetryForTests } from "./telemetry/impact-telemetry.js";
import { IndexOwner } from "./java-index/snapshot/index-owner.js";
import { parseEvidenceHandle } from "./java-index/symbol-identity.js";
import { FSEVENT_FLAGS } from "./java-index/snapshot/workspace-tracker.js";
import { RepoRuntimeManager } from "./repo-runtime-manager.js";
import { NoopCrossProcessLeaseStore } from "./cross-process-lease.js";
import { deferred } from "./test-support/deferred.test.js";

const expectedTools = [...PUBLIC_JAVA_TOOLS].sort();

test("PUBLIC_JAVA_TOOLS drops java_context after L1 kill and keeps java_impact", () => {
  const names: string[] = [...PUBLIC_JAVA_TOOLS];
  assert.deepEqual([...PUBLIC_JAVA_TOOLS].sort(), expectedTools);
  assert.equal(names.includes("java_context"), false);
  assert.equal(PUBLIC_JAVA_TOOLS.includes("java_impact"), true);
  assert.equal(PUBLIC_JAVA_TOOLS.length, 5);
});

test("production MCP factory, java_impact, and java_context do not read JAVA_LSP_ENGINE", () => {
  const root = path.resolve(import.meta.dirname, "..", "src");
  for (const relative of ["mcp-server-factory.ts", "tools/impact.ts", "application.ts"]) {
    const source = readFileSync(path.join(root, relative), "utf8");
    assert.equal(source.includes("JAVA_LSP_ENGINE"), false, relative);
  }
});

test("withContext notes repoHash for telemetry without putting it on the wire", () => {
  const source = readFileSync(path.resolve(import.meta.dirname, "..", "src", "mcp-server-factory.ts"), "utf8");
  assert.match(source, /withTelemetryRequestScope/);
  const manager = readFileSync(path.resolve(import.meta.dirname, "..", "src", "repo-runtime-manager.ts"), "utf8");
  assert.match(manager, /noteTelemetryRepoHash\(resolved\.repoHash\)/);
});

test("java_impact tools/list describes static evidence and the compatibility policy", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "java-lsp-factory-schema-"));
  await mkdir(path.join(root, "src", "main", "java"), { recursive: true });
  await writeFile(path.join(root, "pom.xml"), "<project></project>");
  const configPath = path.join(root, "projects.json");
  await writeFile(configPath, JSON.stringify({ aliases: [] }));
  const application = new JavaLspApplication({
    transportMode: "streamable_http",
    projectsConfigPath: configPath,
    resolverOptions: { cwdFallback: "reject" },
    cleanup: () => ({ scanned: 0, removed: 0, skipped: 0, failures: 0, removedDirs: [] })
  });
  await application.initialize();
  const session = await connect(application, "schema");
  try {
    const listed = await session.client.listTools();
    const status = listed.tools.find(tool => tool.name === "java_status");
    const instructions = session.client.getInstructions() ?? "";
    assert.match(instructions, /NOT_STARTED.*static query/);
    assert.match(instructions, /rg --files/);
    assert.match(instructions, /classpath:/);
    assert.match(instructions, /incoming callers.*owner type.*call expressions.*overload/);
    assert.match(status?.description ?? "", /NOT_STARTED.*static query/);
    const impact = listed.tools.find(tool => tool.name === "java_impact");
    const symbol = listed.tools.find(tool => tool.name === "java_symbol");
    assert.equal(impact?.description, JAVA_IMPACT_TOOL_DESCRIPTION);
    assert.match(impact?.description ?? "", /static index facts/);
    assert.match(symbol?.description ?? "", /static discovery over the on-disk index/);
    assert.match(symbol?.description ?? "", /backend=jdt/);
    // MAC-13: every input the descriptions teach exists in the schema.
    assert.match(impact?.description ?? "", /symbol/);
    assert.ok(impact?.inputSchema?.properties?.symbol, "java_impact schema has symbol");
    assert.match(symbol?.description ?? "", /symbolId/);
    assert.ok(symbol?.inputSchema?.properties?.symbolId, "java_symbol schema has symbolId");
    const policy = JSON.stringify(impact?.inputSchema?.properties?.semanticPolicy ?? {});
    assert.match(policy, /required is retired/);
    assert.match(policy, /semantic\.used=false/);
  } finally {
    await session.client.close();
    await application.close();
  }
});

test("java_impact preserves legacy anchorRole over the MCP wire without advertising it in tools/list", async t => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "java-lsp-factory-anchor-role-")));
  const repoRoot = path.join(root, "repo");
  await mkdir(path.join(repoRoot, "src", "main", "java"), { recursive: true });
  await writeFile(path.join(repoRoot, "pom.xml"), "<project></project>");
  const config = path.join(root, "projects.json");
  await writeFile(config, JSON.stringify({ aliases: [{ id: "sample", root: repoRoot, pinned: false }] }));
  const registry = new AliasRegistry(config);
  const resolver = new RepoResolver(registry, { cwdFallback: "reject" });
  const runtimes = new RepoRuntimeManager(resolver, { index: false },
    undefined, undefined, new NoopCrossProcessLeaseStore());
  const application = new JavaLspApplication({ transportMode: "streamable_http", registry, resolver, runtimes,
    cleanup: () => ({ scanned: 0, removed: 0, skipped: 0, failures: 0, removedDirs: [] }) });
  const seen: Array<{ anchors: Array<{ role?: string }>; profile?: string }> = [];
  await application.initialize();
  await runtimes.withContext({ repoRoot }, async ({ router, javaIndexClient }) => {
    if (javaIndexClient) {
      t.mock.method(javaIndexClient, "status", async () => ({
        state: "READY" as const,
        indexedGeneration: 1,
        files: 1,
        types: 1,
        methods: 1,
        edges: 0,
        snapshotBytes: 0,
        pendingForeground: 0,
        pendingBackground: 0,
        coverage: [],
        resourceCoverage: []
      }));
    }
    t.mock.method(router, "impact", async (options: ImpactOptions): Promise<ImpactResult> => {
      seen.push({ anchors: options.anchors, profile: options.profile });
      return {
        version: 6,
        target: {
          file: "src/main/java/Demo.java",
          symbol: "Demo",
          profile: options.profile ?? "auto",
          range: { start: { line: 1, column: 1 }, end: { line: 1, column: 1 } }
        },
        freshness: { requestGeneration: 0, indexedGeneration: 0, coverage: "COMPLETE", changedDuringRequest: false },
        semantic: { policy: "fast", used: false, completion: "COMPLETE" },
        files: [],
        readPlan: [],
        evidenceGaps: [],
        cost: { resultBytes: 0, readBytes: 0, estimatedTokens: 0, suppressedRawBytes: 0 }
      };
    });
  });
  const { client } = await connect(application, "legacy-anchor-role");
  try {
    const listed = await client.listTools();
    const impact = listed.tools.find(tool => tool.name === "java_impact");
    const props = (impact?.inputSchema?.properties ?? {}) as Record<string, { items?: { properties?: Record<string, unknown> } }>;
    assert.equal(Object.hasOwn(props, "anchorRole"), false);
    assert.equal(Object.hasOwn(props.anchors?.items?.properties ?? {}, "anchorRole"), false);

    const result = await client.callTool({
      name: "java_impact",
      arguments: {
        repoRoot,
        semanticPolicy: "fast",
        anchorRole: "service",
        anchors: [{ file: "src/main/java/Demo.java", line: 1, column: 1, anchorRole: "repository" }]
      }
    });
    assert.equal(result.isError, undefined, toolText(result));
    assert.equal(seen.length, 1);
    assert.equal(seen[0]?.profile, "service");
    assert.equal(seen[0]?.anchors[0]?.role, "repository");
  } finally {
    await client.close();
    await application.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("java_symbol hides outline/evidence by default and exposes them only behind the owner switch", async () => {
  assert.equal(experimentalSymbolOpsFromEnvironment({}), false);
  assert.equal(experimentalSymbolOpsFromEnvironment({ JAVA_LSP_EXPERIMENTAL_SYMBOL_OPS: "true" }), false, "only the literal 1 enables");
  assert.equal(experimentalSymbolOpsFromEnvironment({ JAVA_LSP_EXPERIMENTAL_SYMBOL_OPS: "1" }), true);
  const root = await mkdtemp(path.join(tmpdir(), "java-lsp-factory-symbol-ops-"));
  await mkdir(path.join(root, "src", "main", "java"), { recursive: true });
  await writeFile(path.join(root, "pom.xml"), "<project></project>");
  const configPath = path.join(root, "projects.json");
  await writeFile(configPath, JSON.stringify({ aliases: [] }));
  const application = new JavaLspApplication({
    transportMode: "streamable_http",
    projectsConfigPath: configPath,
    resolverOptions: { cwdFallback: "reject" },
    cleanup: () => ({ scanned: 0, removed: 0, skipped: 0, failures: 0, removedDirs: [] })
  });
  await application.initialize();
  const symbolTool = async (experimentalSymbolOps: boolean) => {
    const { client } = await connect(application, `symbol-ops-${experimentalSymbolOps}`, { experimentalSymbolOps });
    const tool = (await client.listTools()).tools.find(entry => entry.name === "java_symbol");
    return { client, tool };
  };
  try {
    const off = await symbolTool(false);
    const offOps = (off.tool?.inputSchema?.properties?.operation as { enum?: string[] } | undefined)?.enum;
    assert.deepEqual(offOps, ["query", "position", "references"]);
    assert.equal(off.tool?.inputSchema?.properties?.nearLine, undefined);
    assert.equal(off.tool?.description, javaSymbolDescription(false));
    assert.doesNotMatch(off.tool?.description ?? "", /operation=(outline|evidence)/);
    assert.doesNotMatch(JSON.stringify(off.tool?.inputSchema ?? {}), /outline|evidence\/references/);
    for (const operation of ["outline", "evidence"]) {
      const rejected = await off.client.callTool({ name: "java_symbol", arguments: { repoRoot: root, operation, file: "A.java", line: 1, column: 1 } });
      assert.equal(rejected.isError, true, `${operation} is not callable while hidden`);
      assert.match(toolText(rejected), /Input validation error/, `${operation} is rejected by the registered schema, not by the handler`);
    }
    const on = await symbolTool(true);
    const onOps = (on.tool?.inputSchema?.properties?.operation as { enum?: string[] } | undefined)?.enum;
    assert.deepEqual(onOps, ["query", "position", "references", "evidence", "outline"]);
    assert.ok(on.tool?.inputSchema?.properties?.nearLine, "nearLine is registered with outline");
    assert.equal(on.tool?.description, javaSymbolDescription(true));
    assert.match(on.tool?.description ?? "", /operation=evidence \(explicit\)[\s\S]*operation=outline/);
  } finally {
    await application.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("HTTP protocol factory refuses an application with cwd fallback", () => {
  const registry = new AliasRegistry("/path/that/does/not/exist");
  const application = new JavaLspApplication({
    transportMode: "streamable_http",
    resolver: new RepoResolver(registry, { cwdFallback: "allow" }),
    cleanup: () => ({ scanned: 0, removed: 0, skipped: 0, failures: 0, removedDirs: [] })
  });
  assert.throws(
    () => createMcpServer(application, { transportMode: "streamable_http" }),
    /cwdFallback=reject/
  );
});

test("protocol factory creates independent servers over one shared application", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "java-lsp-factory-"));
  await mkdir(path.join(root, "src", "main", "java"), { recursive: true });
  await writeFile(path.join(root, "pom.xml"), "<project></project>");
  const configPath = path.join(root, "projects.json");
  await writeFile(configPath, JSON.stringify({ aliases: [] }));
  const application = new JavaLspApplication({
    transportMode: "streamable_http",
    projectsConfigPath: configPath,
    resolverOptions: { cwdFallback: "reject" },
    cleanup: () => ({ scanned: 0, removed: 0, skipped: 0, failures: 0, removedDirs: [] })
  });
  await application.initialize();

  const first = await connect(application, "first");
  const second = await connect(application, "second");
  try {
    assert.deepEqual(await toolNames(first.client), expectedTools);
    assert.deepEqual(await toolNames(second.client), expectedTools);

    await first.client.close();
    assert.equal(application.state().state, "ready");
    assert.deepEqual(await toolNames(second.client), expectedTools);

    const status = await second.client.callTool({ name: "java_status", arguments: {} });
    assert.equal(status.isError, undefined);
    const payload = toolJson(status);
    assert.equal(payload.server.transport, "streamable_http");
    assert.equal(payload.server.runtimeCount, 0);
    assert.equal(JSON.stringify(payload).includes(root), false);
    assert.equal("aliases" in payload, false);
    assert.equal("activeRepos" in payload, false);

    const globalShutdown = await second.client.callTool({ name: "java_runtime", arguments: { action: "shutdown", all: true } });
    assert.equal(globalShutdown.isError, true);
    assert.match(toolText(globalShutdown), /not available on the shared daemon/);
    assert.deepEqual(globalShutdown._meta, { errorCode: "INVALID_INPUT" });

    const implicitQuery = await second.client.callTool({ name: "java_symbol", arguments: { query: "Demo" } });
    assert.equal(implicitQuery.isError, true);
    assert.match(toolText(implicitQuery), /requires an explicit repoRoot/);
    assert.deepEqual(implicitQuery._meta, { errorCode: "INVALID_INPUT" });
  } finally {
    await second.client.close();
    await application.close();
  }
});

test("cold-index errors carry actionable recovery and preserve the code; uncoded errors add no metadata", { timeout: 20000 }, async t => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "java-lsp-factory-codes-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repoRoot = path.join(root, "试卷 repo");
  await mkdir(repoRoot);
  await writeFile(path.join(repoRoot, "pom.xml"), "<project></project>");
  const config = path.join(root, "projects.json");
  await writeFile(config, JSON.stringify({ aliases: [{ id: "sample", root: repoRoot }] }));
  const registry = new AliasRegistry(config);
  const resolver = new RepoResolver(registry, { cwdFallback: "reject" });
  // index:false keeps every runtime on the NOT_READY index client.
  const runtimes = new RepoRuntimeManager(resolver, { index: false },
    undefined, undefined, new NoopCrossProcessLeaseStore());
  const application = new JavaLspApplication({ transportMode: "streamable_http", registry, resolver, runtimes,
    cleanup: () => ({ scanned: 0, removed: 0, skipped: 0, failures: 0, removedDirs: [] }) });
  await application.initialize();
  const { client } = await connect(application, "codes");
  try {
    const symbol = await client.callTool({ name: "java_symbol", arguments: { projectId: "sample", query: "Sample" } });
    assert.equal(symbol.isError, true);
    const symbolRecovery = JSON.parse(toolText(symbol));
    assert.equal(symbolRecovery.status, "INDEX_NOT_READY");
    assert.equal(symbolRecovery.repoRoot, repoRoot);
    assert.equal(symbolRecovery.preparation.state, "UNAVAILABLE");
    assert.equal(symbolRecovery.retryable, false);
    assert.deepEqual(symbolRecovery.nextAction, { tool: "java_status", arguments: { repoRoot, start: false } });
    assert.deepEqual(symbol._meta, { errorCode: "INDEX_PARTIAL" });

    const impact = await client.callTool({ name: "java_impact", arguments: { projectId: "sample", symbol: "demo.Sample" } });
    assert.equal(impact.isError, true);
    assert.deepEqual(JSON.parse(toolText(impact)), symbolRecovery);
    assert.deepEqual(impact._meta, { errorCode: "INDEX_PARTIAL" });

    for (const target of [
      { file: "src/main/java/demo/Sample.java", line: 1, column: 1 },
      { anchors: [{ file: "src/main/java/demo/Sample.java", line: 1, column: 1 }] }
    ]) {
      const targetImpact = await client.callTool({ name: "java_impact", arguments: { projectId: "sample", ...target } });
      assert.equal(targetImpact.isError, true, JSON.stringify(target));
      assert.deepEqual(JSON.parse(toolText(targetImpact)), symbolRecovery, JSON.stringify(target));
      assert.deepEqual(targetImpact._meta, { errorCode: "INDEX_PARTIAL" }, JSON.stringify(target));
    }

    for (const badSymbolArgs of [
      { repoRoot, query: "   " },
      { repoRoot, query: "Sample", terms: ["   "] },
      { repoRoot, query: "Sample", preview: "invalid" }
    ]) {
      const badSymbol = await client.callTool({ name: "java_symbol", arguments: badSymbolArgs });
      assert.equal(badSymbol.isError, true, JSON.stringify(badSymbolArgs));
      assert.deepEqual(badSymbol._meta, { errorCode: "INVALID_INPUT" }, JSON.stringify(badSymbolArgs));
    }

    const status = await client.callTool({ name: "java_status", arguments: { repoRoot, start: false } });
    assert.equal(status.isError, undefined);
    assert.equal(JSON.parse(toolText(status)).indexPreparation.state, "UNAVAILABLE");

    const missingSelector = await client.callTool({ name: "java_symbol", arguments: { query: "Sample" } });
    assert.equal(missingSelector.isError, true);
    assert.match(toolText(missingSelector), /requires an explicit repoRoot/);
    assert.deepEqual(missingSelector._meta, { errorCode: "INVALID_INPUT" });

    const outsideRepo = await client.callTool({ name: "java_symbol", arguments: { repoRoot, query: "Sample", file: "../outside.java" } });
    assert.equal(outsideRepo.isError, true);
    assert.match(toolText(outsideRepo), /outside resolved repo root/);
    assert.deepEqual(outsideRepo._meta, { errorCode: "OUTSIDE_REPO" });

    t.mock.method(runtimes, "statusOnly", async () => {
      throw new Error("unexpected internal failure");
    });
    const uncoded = await client.callTool({ name: "java_status", arguments: { repoRoot, start: false } });
    assert.equal(uncoded.isError, true);
    assert.equal(toolText(uncoded), "unexpected internal failure");
    assert.equal(uncoded._meta, undefined);
  } finally {
    await client.close();
    await application.close();
  }
});

test("java_symbol static discovery returns DISCOVERY_UNSUPPORTED and java_impact cold build returns retryable INDEX_NOT_READY through MCP", { timeout: 20000 }, async t => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "java-lsp-factory-discovery-codes-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repoRoot = path.join(root, "repo");
  await mkdir(repoRoot);
  await writeFile(path.join(repoRoot, "pom.xml"), "<project></project>");
  const config = path.join(root, "projects.json");
  await writeFile(config, JSON.stringify({ aliases: [{ id: "sample", root: repoRoot }] }));
  const registry = new AliasRegistry(config);
  const resolver = new RepoResolver(registry, { cwdFallback: "reject" });
  const runtimes = new RepoRuntimeManager(resolver, { index: false },
    undefined, undefined, new NoopCrossProcessLeaseStore());
  const application = new JavaLspApplication({ transportMode: "streamable_http", registry, resolver, runtimes,
    cleanup: () => ({ scanned: 0, removed: 0, skipped: 0, failures: 0, removedDirs: [] }) });
  await application.initialize();

  const readyStatus = { state: "READY" as const, indexedGeneration: 1, files: 1, types: 1, methods: 1, edges: 0, snapshotBytes: 0, pendingForeground: 0, pendingBackground: 0, coverage: [], resourceCoverage: [] };
  const readyClient = { status: async () => readyStatus };
  const originalWithContext = runtimes.withContext.bind(runtimes);
  t.mock.method(runtimes, "withContext", async (selector: Parameters<typeof runtimes.withContext>[0], handler: Parameters<typeof runtimes.withContext>[1], options?: Parameters<typeof runtimes.withContext>[2]) =>
    originalWithContext(selector, async (context, request) => {
      if (options?.requestOptions?.semanticPolicy === "auto") {
        return handler({ ...context, indexView: { state: "FRESH", workspaceId: "ws-1", snapshotId: "snap-1" }, indexPreparation: undefined, javaIndexClient: readyClient as never }, request);
      }
      return handler({ ...context, indexView: { state: "NOT_READY" }, indexPreparation: { state: "BUILDING", phase: "full" } }, request);
    }, options)
  );

  const { client } = await connect(application, "discovery-codes");
  try {
    for (const unsupportedArgs of [
      { repoRoot, query: "Map<String, V>", searchMode: "exact" },
      { repoRoot, query: "OrderService", searchMode: "exact", terms: ["refund"] }
    ]) {
      const res = await client.callTool({ name: "java_symbol", arguments: unsupportedArgs });
      assert.equal(res.isError, true, JSON.stringify(unsupportedArgs));
      assert.deepEqual(res._meta, { errorCode: "DISCOVERY_UNSUPPORTED" }, JSON.stringify(unsupportedArgs));
    }

    for (const target of [
      { file: "src/main/java/demo/Sample.java", line: 1, column: 1 },
      { anchors: [{ file: "src/main/java/demo/Sample.java", line: 1, column: 1 }] }
    ]) {
      const res = await client.callTool({ name: "java_impact", arguments: { repoRoot, semanticPolicy: "fast", ...target } });
      assert.equal(res.isError, true, JSON.stringify(target));
      assert.deepEqual(res._meta, { errorCode: "INDEX_PARTIAL" }, JSON.stringify(target));
      const recovery = JSON.parse(toolText(res));
      assert.equal(recovery.status, "INDEX_NOT_READY");
      assert.deepEqual(recovery.preparation, { state: "BUILDING", phase: "full" });
      assert.equal(recovery.retryable, true);
      assert.equal(recovery.retryAfterMs, 15000);
      assert.deepEqual(recovery.nextAction, { tool: "java_status", arguments: { repoRoot, start: false } });
      assert.match(recovery.instructions, /retryAfterMs/);
    }
  } finally {
    await client.close();
    await application.close();
  }
});

test("register wrapper records a counter line without changing java_status bytes", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "java-lsp-factory-tel-"));
  await mkdir(path.join(root, "src", "main", "java"), { recursive: true });
  await writeFile(path.join(root, "pom.xml"), "<project></project>");
  const configPath = path.join(root, "projects.json");
  await writeFile(configPath, JSON.stringify({ aliases: [] }));
  const telemetryDir = path.join(root, "telemetry");
  const previousDir = process.env.JAVA_LSP_TELEMETRY_DIR;
  const previousFlag = process.env.JAVA_LSP_TELEMETRY;
  process.env.JAVA_LSP_TELEMETRY_DIR = telemetryDir;
  delete process.env.JAVA_LSP_TELEMETRY;
  resetImpactTelemetryForTests();
  const application = new JavaLspApplication({
    transportMode: "streamable_http",
    projectsConfigPath: configPath,
    resolverOptions: { cwdFallback: "reject" },
    cleanup: () => ({ scanned: 0, removed: 0, skipped: 0, failures: 0, removedDirs: [] })
  });
  await application.initialize();
  const session = await connect(application, "telemetry");
  try {
    const on = await session.client.callTool({ name: "java_status", arguments: {} });
    const onText = toolText(on);
    const scoped = await session.client.callTool({ name: "java_status", arguments: { repoRoot: root } });
    assert.notEqual(scoped.isError, true);
    assert.equal(toolJson(scoped).repoHash, repoHash(root));
    const unresolved = await session.client.callTool({ name: "java_status", arguments: { projectId: "未知" } });
    assert.equal(unresolved.isError, true);
    const unresolvedImpact = await session.client.callTool({ name: "java_impact", arguments: {
      projectId: "未知", symbol: "私有符号", mode: "minimal", semanticPolicy: "fast", deadlineMs: 15_000
    } });
    assert.equal(unresolvedImpact.isError, true);
    resetImpactTelemetryForTests();
    const files = await readdir(telemetryDir);
    assert.equal(files.length, 1);
    const [line, scopedLine, unresolvedLine, impactLine, extra] = (await readFile(path.join(telemetryDir, files[0]!), "utf8")).trim().split("\n").map(row => JSON.parse(row));
    assert.equal(extra, undefined);
    assert.equal(line.tool, "java_status");
    assert.equal(typeof line.elapsedMs, "number");
    assert.equal(line.ok, true);
    assert.equal(line.start, false);
    assert.equal(scopedLine.repoHash, repoHash(root));
    assert.equal(line.scope, "daemon");
    assert.equal(line.repoHash, undefined);
    assert.equal(scopedLine.scope, "repo");
    assert.equal(scopedLine.indexState, "NOT_READY");
    assert.equal(scopedLine.effectiveDeadlineMs, 3000);
    assert.equal(scopedLine.deadlineSource, "default");
    assert.equal(unresolvedLine.scope, "repo");
    assert.equal(unresolvedLine.repoHash, undefined);
    assert.equal(unresolvedLine.indexState, undefined);
    assert.equal(unresolvedLine.failureStage, "status.resolve");
    assert.equal(unresolvedLine.errorCode, "INVALID_INPUT");
    assert.equal(impactLine.scope, "repo");
    assert.equal(impactLine.repoHash, "");
    assert.equal(impactLine.effectiveDeadlineMs, 15_000);
    assert.equal(impactLine.requestedPolicy, "fast");
    assert.equal(impactLine.effectivePolicy, "fast");
    assert.equal(impactLine.detail, "compact");
    assert.equal(impactLine.impactStageMs, undefined);
    assert.equal(impactLine.deadlineSource, "explicit");
    assert.equal(impactLine.failureStage, "runtime.repo-resolve");
    assert.equal(impactLine.errorCode, "INVALID_INPUT");
    assert.doesNotMatch(JSON.stringify([line, scopedLine, unresolvedLine, impactLine]), /未知|私有符号/);

    process.env.JAVA_LSP_TELEMETRY = "0";
    resetImpactTelemetryForTests();
    const off = await session.client.callTool({ name: "java_status", arguments: {} });
    assert.deepEqual(stableStatus(onText), stableStatus(toolText(off)));
  } finally {
    await session.client.close();
    await application.close();
    resetImpactTelemetryForTests();
    if (previousDir === undefined) delete process.env.JAVA_LSP_TELEMETRY_DIR;
    else process.env.JAVA_LSP_TELEMETRY_DIR = previousDir;
    if (previousFlag === undefined) delete process.env.JAVA_LSP_TELEMETRY;
    else process.env.JAVA_LSP_TELEMETRY = previousFlag;
  }
});

test("S3 MAC11 public symbol freezes STALE labels, suppresses repeated misses, then converges to FRESH", { timeout: 120000 }, async () => {
  const base = await realpath(await mkdtemp(path.join(tmpdir(), "ilv2-public-stale-")));
  const root = path.join(base, "repo");
  const relative = "src/main/java/com/acme/Ready.java";
  await mkdir(path.dirname(path.join(root, relative)), { recursive: true });
  await writeFile(path.join(root, "pom.xml"), "<project></project>");
  await writeFile(path.join(root, relative), "package com.acme; public class Ready {}\n");
  await writeFile(path.join(root, path.dirname(relative), "Retained.java"), "package com.acme; public class Retained {}\n");
  const configPath = path.join(base, "projects.json");
  await writeFile(configPath, JSON.stringify({ aliases: [] }));
  let emit!: (flags: number, file: string) => void;
  let hold = false;
  let entered = false;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const prepareOutcomes: string[] = [];
  const owner = await IndexOwner.open({ onEvent: event => {
    if (event.type === "prepare") prepareOutcomes.push(event.outcome);
  }, cacheRoot: path.join(base, "cache"), roundDelayMs: 5,
    trackerSource: () => async onSignal => {
      emit = onSignal;
      return { epoch: "a".repeat(32), fence: async () => {}, stop: async () => {}, closed: new Promise<void>(() => undefined) };
    },
    faultAt: async stage => { if (hold && stage.startsWith("round-")) { entered = true; await gate; } }
  });
  const application = new JavaLspApplication({ transportMode: "streamable_http", projectsConfigPath: configPath,
    resolverOptions: { cwdFallback: "reject" }, index: async () => owner,
    cleanup: () => ({ scanned: 0, removed: 0, skipped: 0, failures: 0, removedDirs: [] }) });
  let client: Client | undefined;
  const until = async (probe: () => boolean, label: string) => {
    const end = Date.now() + 60000;
    while (!probe()) { if (Date.now() > end) throw new Error(`Timed out: ${label}`); await delay(10); }
  };
  try {
    await application.initialize();
    client = (await connect(application, "mac11-stale", { experimentalSymbolOps: true })).client;
    const workspace = await owner.workspace(root);
    await until(() => workspace.trackerStatus() === "FRESH" && !workspace.status().roundInFlight, "initial FRESH");
    const before = owner.store.binding(workspace.workspaceId)!;
    const query = async (name: string) => {
      const result = await client!.callTool({ name: "java_symbol", arguments: { repoRoot: root, query: name, searchMode: "exact", preview: "none" } });
      assert.notEqual(result.isError, true, toolText(result));
      return toolJson(result);
    };
    const ready = await query("com.acme.Ready");
    assert.equal(ready.scopeState, "READY");
    assert.equal((ready.indexView as { state: string }).state, "FRESH");
    hold = true;
    await writeFile(path.join(root, relative), "package com.acme; public class Ready { public void addedMac11() {} }\n");
    emit(0x1000 | FSEVENT_FLAGS.ItemIsFile, path.join(root, relative));
    await until(() => entered, "held edit round");
    const started = performance.now();
    const stale = await query("com.acme.Ready#addedMac11()");
    const elapsedMs = performance.now() - started;
    assert.equal(stale.scopeState, "PARTIAL");
    assert.equal(stale.exact, undefined);
    assert.deepEqual(stale.candidates, []);
    const held = stale.indexView as { state: string; snapshotId: string; bindingVersion: number };
    assert.equal(held.state, "STALE");
    assert.equal(held.snapshotId, before.snapshotId);
    assert.equal(held.bindingVersion, before.bindingVersion);
    assert.ok(elapsedMs < 5000, `prepare must cap rather than wait for the held builder: ${elapsedMs}`);
    assert.equal(prepareOutcomes.at(-1), "capped");
    const repeat = await query("com.acme.Ready#addedMac11()");
    assert.equal(prepareOutcomes.at(-1), "repeat_capped");
    assert.equal(repeat.scopeState, "PARTIAL");
    assert.equal(repeat.exact, undefined);
    assert.deepEqual(repeat.candidates, []);
    assert.deepEqual(repeat.indexView, held);
    const retained = await query("com.acme.Retained");
    assert.equal(prepareOutcomes.at(-1), "repeat_capped");
    assert.ok(Array.isArray(retained.candidates) && retained.candidates.length > 0, "the stale view retains positive candidates");
    assert.deepEqual(retained.indexView, held);
    // Both static operations must keep the held view while the replacement round is paused.
    const [outline, evidence] = await Promise.all([
      { operation: "outline", file: relative },
      { operation: "evidence", file: relative, line: 1, column: 32 }
    ].map(async args => {
      const result = await client!.callTool({ name: "java_symbol", arguments: { repoRoot: root, ...args } });
      assert.notEqual(result.isError, true, toolText(result));
      return toolJson(result);
    }));
    for (const result of [outline!, evidence!]) {
      assert.equal(result.scopeState, "PARTIAL");
      assert.deepEqual(result.indexView, held);
      assert.ok((result.reasons as string[]).includes("ANCHOR_STALE"));
    }
    assert.deepEqual(outline!.entries, []);
    assert.deepEqual(evidence!.units, []);
    // MAC-13: java_impact(symbol=) on the held STALE view cannot call the new method absent.
    const staleImpact = await client!.callTool({ name: "java_impact", arguments: { repoRoot: root, symbol: "com.acme.Ready#addedMac11" } });
    assert.notEqual(staleImpact.isError, true, toolText(staleImpact));
    const staleMiss = toolJson(staleImpact) as { status?: string; indexView?: { state: string } };
    assert.equal(staleMiss.status, "NOT_READY");
    assert.equal(staleMiss.indexView?.state, "STALE");
    // The same for a symbolId minted by the newer snapshot: the held view misses it without proving it gone.
    const readyId = String(((ready.candidates as Array<{ declaration: { symbolId: string } }>)[0]!).declaration.symbolId);
    const [, , ws, encodedType] = readyId.split(":");
    const methodKey = `method:v3:${Buffer.from(encodedType!, "base64url").toString("utf8")}#addedMac11()`;
    const newerId = `jsym:mac1:${ws}:${Buffer.from(methodKey, "utf8").toString("base64url")}`;
    const staleById = toolJson(await client!.callTool({ name: "java_impact", arguments: { repoRoot: root, symbol: newerId } })) as { status?: string; indexView?: { state: string } };
    assert.equal(staleById.status, "NOT_READY", JSON.stringify(staleById).slice(0, 400));
    assert.equal(staleById.indexView?.state, "STALE");
    release(); hold = false;
    await until(() => workspace.trackerStatus() === "FRESH" && !workspace.status().roundInFlight
      && owner.store.binding(workspace.workspaceId)?.snapshotId !== before.snapshotId, "edit FRESH");
    const freshById = toolJson(await client!.callTool({ name: "java_impact", arguments: { repoRoot: root, symbol: newerId, verbosity: "compact" } })) as { status?: string };
    assert.equal(freshById.status, undefined, "the id resolves once its snapshot is published");
    const fresh = await query("com.acme.Ready#addedMac11()");
    assert.equal(fresh.scopeState, "READY");
    assert.equal(fresh.exact, "match");
    assert.equal((fresh.indexView as { state: string }).state, "FRESH");
    assert.equal(held.state, "STALE", "a later binding cannot relabel a completed response");
    if (process.env.ILV2_EVIDENCE_ROOT) {
      await writeFile(path.join(process.env.ILV2_EVIDENCE_ROOT, "stale-symbol.json"), JSON.stringify({
        fixture: "synthetic Java; deterministic held tracker round; real builder/query processes and MCP handler",
        elapsedMs, before: ready.indexView, stale: stale.indexView, repeat: repeat.indexView, after: fresh.indexView,
        staleScope: stale.scopeState, staleExact: stale.exact ?? null, freshExact: fresh.exact
      }, null, 2));
    }
  } finally {
    release();
    await client?.close();
    await application.close();
    await owner.stop();
    const writable = async (dir: string): Promise<void> => {
      await chmod(dir, 0o755);
      for (const entry of await readdir(dir, { withFileTypes: true })) if (entry.isDirectory()) await writable(path.join(dir, entry.name));
    };
    await writable(base);
    await rm(base, { recursive: true, force: true });
  }
});

test("MAC13 public symbolId survives an unrelated publish, misses after a signature change, and never guesses", { timeout: 120000 }, async () => {
  const base = await realpath(await mkdtemp(path.join(tmpdir(), "ilv2-public-identity-")));
  const root = path.join(base, "repo");
  const callerFile = "src/main/java/com/acme/NotifyClient.java";
  const callerLine = 104;
  const files: Record<string, string> = {
    "src/main/java/com/acme/NotifyService.java":
      "package com.acme; public class NotifyService { public void send(int n) {} public void send(String text) {} }\n",
    [callerFile]: [
      "package com.acme;",
      "public class NotifyClient {",
      "  private NotifyService notifier;",
      "  void dispatch() {",
      ...Array<string>(callerLine - 5).fill(""),
      '    String note = "提醒😀"; notifier.send(',
      '      "body");',
      ...Array<string>(240).fill(""),
      "  }",
      "}"
    ].join("\n"),
    "src/main/java/com/acme/Orders.java": "package com.acme; public class Orders { public void place(int n) {} public void place(String s) {} public void ship() {}"
      + " public void fill(String[] a) {} public void fill(String[][] a) {} public void log(String... lines) {}"
      + " public <T extends Number> void pick(T value) {} public void nest(Orders.Line line) {} public static class Line {} }\n",
    "src/main/java/com/acme/Maps.java": "package com.acme; import java.util.Map; public class Maps { public <T, U extends T> void entry(Map.Entry<String, String> e, U u) {} }\n",
    "src/main/java/com/acme/Dup.java": "package com.acme; public class Dup {}\n",
    "src/test/java/com/acme/Dup.java": "package com.acme; public class Dup {}\n",
    "src/main/java/com/acme/Other.java": "package com.acme; public class Other {}\n",
    "src/main/java/com/acme/Jobs.java": "package com.acme; public class Jobs { private int pending = 7; public void run() { class LocalStep {} new LocalStep(); } }\n",
    // A deep source path and a long signature: its mac1 symbolId passes 512 characters.
    [`src/main/java/com/acme/${"deeply/nested/".repeat(12)}Deep.java`]: `package com.acme.${"deeply.nested.".repeat(12)}x; public class Deep { public void handle(${Array.from({ length: 8 }, (_, i) => `java.util.Map<java.lang.String, java.lang.Object> argument${i}`).join(", ")}) {} }\n`
  };
  for (const [relative, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, relative)), { recursive: true });
    await writeFile(path.join(root, relative), text);
  }
  await writeFile(path.join(root, "pom.xml"), "<project></project>");
  const configPath = path.join(base, "projects.json");
  await writeFile(configPath, JSON.stringify({ aliases: [] }));
  let emit!: (flags: number, file: string) => void;
  const owner = await IndexOwner.open({ cacheRoot: path.join(base, "cache"), roundDelayMs: 5,
    trackerSource: () => async onSignal => {
      emit = onSignal;
      return { epoch: "b".repeat(32), fence: async () => {}, stop: async () => {}, closed: new Promise<void>(() => undefined) };
    }
  });
  const application = new JavaLspApplication({ transportMode: "streamable_http", projectsConfigPath: configPath,
    resolverOptions: { cwdFallback: "reject" }, index: async () => owner,
    cleanup: () => ({ scanned: 0, removed: 0, skipped: 0, failures: 0, removedDirs: [] }) });
  let client: Client | undefined;
  const until = async (probe: () => boolean, label: string) => {
    const end = Date.now() + 60000;
    while (!probe()) { if (Date.now() > end) throw new Error(`Timed out: ${label}`); await delay(10); }
  };
  type Declaration = { symbolId?: string; stability?: string; evidenceHandle?: string; sourceRoot?: string; [key: string]: unknown };
  try {
    await application.initialize();
    client = (await connect(application, "mac13-identity", { experimentalSymbolOps: true })).client;
    const workspace = await owner.workspace(root);
    const settled = () => workspace.trackerStatus() === "FRESH" && !workspace.status().roundInFlight;
    await until(settled, "initial FRESH");
    const call = async (name: string, args: Record<string, unknown>) => client!.callTool({ name, arguments: { repoRoot: root, ...args } });
    const ok = async (name: string, args: Record<string, unknown>) => {
      const result = await call(name, args);
      assert.notEqual(result.isError, true, toolText(result));
      return toolJson(result) as Record<string, unknown>;
    };
    const publish = async (relative: string, text: string) => {
      const before = owner.store.binding(workspace.workspaceId)!.snapshotId;
      await writeFile(path.join(root, relative), text);
      emit(0x1000 | FSEVENT_FLAGS.ItemIsFile, path.join(root, relative));
      await until(() => settled() && owner.store.binding(workspace.workspaceId)?.snapshotId !== before, `publish ${relative}`);
    };

    // Output: a named declaration carries its mac1 symbolId (no evidence handle); no internal key leaks.
    const found = await ok("java_symbol", { query: "com.acme.Orders#ship", searchMode: "exact", preview: "none" });
    const ship = (found.candidates as Array<{ declaration: Declaration }>)[0]!.declaration;
    assert.equal(Object.hasOwn(ship, "id"), false);
    assert.equal(ship.stability, "STABLE");
    assert.match(ship.symbolId!, /^jsym:mac1:/);
    assert.equal(Object.hasOwn(ship, "evidenceHandle"), false);
    const status = await ok("java_status", { start: false });
    assert.equal(status.repoRoot, root);
    assert.equal((status.indexView as { state: string }).state, "FRESH");
    assert.equal(Object.hasOwn(status, "resource"), false, "the ordinary read path omits host inventory");
    const verboseStatus = await ok("java_status", { start: false, detail: "summary" });
    assert.ok(verboseStatus.resource);
    assert.ok(JSON.stringify(status).length < JSON.stringify(verboseStatus).length);
    const compactQuery = { query: "com.acme.Orders#ship", searchMode: "exact", detail: "compact" };
    const brief = await ok("java_symbol", compactQuery);
    assert.equal(brief.schemaVersion, "java-discovery/v2");
    assert.equal(brief.detail, "compact");
    const [first] = brief.candidates as Array<{ declaration: Declaration; preview: string; evidenceRange: Record<string, unknown> }>;
    assert.ok(first);
    assert.equal(first.declaration.symbolId, ship.symbolId);
    assert.equal(first.declaration.relativePath, ship.relativePath);
    assert.deepEqual(first.declaration.selection, ship.selection);
    assert.equal(first.declaration.contentHash, ship.contentHash);
    assert.equal(first.evidenceRange.relativePath, undefined, "same-file evidence inherits the declaration path and hash");
    assert.equal(first.evidenceRange.contentHash, undefined);
    assert.ok(first.evidenceRange.startLine && first.preview);
    const locate = await ok("java_symbol", { ...compactQuery, detail: "locate" });
    assert.equal(locate.schemaVersion, "java-discovery/v2");
    assert.equal(locate.detail, "locate");
    assert.equal(JSON.stringify(locate).includes("method:v3:"), false);
    const [location] = locate.candidates as Array<{ declaration: Declaration }>;
    assert.ok(location);
    assert.equal(location.declaration.symbolId, undefined);
    assert.deepEqual(location.declaration.selection, ship.selection);
    assert.equal(locate.exact, "match");
    assert.equal(locate.truncated, false);
    assert.equal(locate.selectionLimited, false);
    assert.equal(locate.scopeState, "READY");
    assert.ok(JSON.stringify(locate).length < JSON.stringify(brief).length);
    assert.ok(JSON.stringify(brief).length < JSON.stringify(await ok("java_symbol", { ...compactQuery, detail: "summary" })).length);
    assert.equal((await call("java_symbol", { operation: "references", symbolId: ship.symbolId, detail: "locate" })).isError, true);
    const places = await ok("java_symbol", { query: "Orders#place", detail: "locate", preview: "none" });
    const choices = places.candidates as Array<{ declaration: Declaration; binding: string }>;
    assert.equal(places.exact, "ambiguous");
    assert.equal(choices.length, 2);
    assert.deepEqual(choices.map(c => c.declaration.signature).sort(), ["place(String)", "place(int)"]);
    assert.ok(choices.every(c => c.binding === "ambiguous" && c.declaration.fileIndex === 0 && !c.declaration.relativePath));
    const files = places.files as Array<{ relativePath: string; contentHash: string }>;
    assert.equal(files.length, 1);
    assert.equal(files[0]?.relativePath, ship.relativePath);
    assert.equal(files[0]?.contentHash, ship.contentHash);
    // A local declaration has no lasting identity: stability=SNAPSHOT and an evidence handle only.
    const local = (await ok("java_symbol", { query: "LocalStep", searchMode: "exact", preview: "none" })).candidates as Array<{ declaration: Declaration }>;
    assert.equal(local.length, 1, JSON.stringify(local).slice(0, 400));
    assert.equal(local[0]!.declaration.stability, "SNAPSHOT");
    assert.equal(Object.hasOwn(local[0]!.declaration, "symbolId"), false);
    assert.match(local[0]!.declaration.evidenceHandle!, /^jev:mac1:/);
    const jobs = "src/main/java/com/acme/Jobs.java";
    const outline = await ok("java_symbol", { operation: "outline", file: jobs });
    assert.equal(outline.scopeState, "READY");
    const entries = outline.entries as Declaration[];
    const localEntry = entries.find(entry => entry.kind === "type" && entry.name === "LocalStep");
    assert.ok(localEntry);
    assert.equal(localEntry.stability, "SNAPSHOT");
    assert.equal(Object.hasOwn(localEntry, "symbolId"), false);
    assert.equal(localEntry.evidenceHandle, local[0]!.declaration.evidenceHandle);
    const parsed = parseEvidenceHandle(localEntry.evidenceHandle!);
    assert.ok(parsed.ok);
    const view = outline.indexView as { snapshotId: string; contentManifestId: string };
    assert.equal(parsed.handle.snapshotId, view.snapshotId);
    assert.equal(parsed.handle.contentManifestId, view.contentManifestId);
    assert.equal(parsed.handle.relativePath, jobs);
    assert.equal(parsed.handle.sourceHash, outline.contentHash);
    const field = entries.find(entry => entry.kind === "field" && entry.name === "pending");
    assert.ok(field);
    assert.equal(field.signature, "int pending");
    assert.equal(field.stability, "STABLE");
    assert.match(field.symbolId!, /^jsym:mac1:/);
    assert.equal(Object.hasOwn(field, "evidenceHandle"), false);
    assert.ok(entries.every(entry => !Object.hasOwn(entry, "declarationKey")));
    assert.equal(ship.symbolId!.split(":")[2], workspace.workspaceId);
    const evidence = await ok("java_symbol", { operation: "evidence", symbolId: ship.symbolId });
    const anchor = evidence.anchor as Declaration;
    assert.equal(anchor.symbolId, ship.symbolId);
    assert.equal(Object.hasOwn(anchor, "declarationId"), false);

    // java_impact(symbol=): overloads and one FQN in two source roots list candidates; impact never runs on a guess.
    const overloads = await ok("java_impact", { symbol: "com.acme.Orders#place" });
    assert.equal(overloads.status, "AMBIGUOUS");
    const overloadIds = (overloads.candidates as Declaration[]).map(candidate => candidate.symbolId);
    assert.equal(overloadIds.length, 2);
    assert.equal(new Set(overloadIds).size, 2);
    for (const candidate of overloads.candidates as Declaration[]) assert.equal(Object.hasOwn(candidate, "id"), false);
    const dup = await ok("java_impact", { symbol: "com.acme.Dup" });
    assert.equal(dup.status, "AMBIGUOUS");
    assert.deepEqual((dup.candidates as Declaration[]).map(candidate => candidate.sourceRoot).sort(), ["src/main/java", "src/test/java"]);
    assert.equal((await ok("java_impact", { symbol: "com.acme.Missing" })).status, "NOT_FOUND");
    // A parameter list picks one overload; simple and qualified type names both match the erased key.
    for (const symbol of ["com.acme.Orders#place(int)", "com.acme.Orders#place(String s)", "com.acme.Orders#place(java.lang.String)"]) {
      const picked = await ok("java_impact", { symbol, verbosity: "compact" });
      assert.equal(picked.status, undefined, `${symbol}: ${JSON.stringify(picked).slice(0, 300)}`);
      assert.equal((picked.semantic as { used: boolean }).used, false);
    }
    const retiredControl = await call("java_runtime", { action: "restart", clearCache: true });
    assert.deepEqual(retiredControl._meta, { errorCode: "JDT_REMOVED" });
    assert.deepEqual((await ok("java_status", { start: false })).indexView, status.indexView);
    const callerAnchor = await ok("java_impact", {
      symbol: "com.acme.NotifyService#send(String)", semanticPolicy: "fast", verbosity: "compact"
    });
    const callerContexts = callerAnchor.contexts as Array<{ path: string; spans: Array<{ s: number; e: number }> }>;
    assert.equal((callerAnchor.semantic as { used: boolean }).used, false);
    assert.ok(callerContexts.find(context => context.path === callerFile)?.spans
      .some(span => span.s <= callerLine && span.e >= callerLine + 1), JSON.stringify(callerContexts));
    const switchOverload = await ok("java_impact", {
      symbol: "com.acme.NotifyService#send(int)", semanticPolicy: "fast", verbosity: "compact"
    });
    const otherContexts = switchOverload.contexts as typeof callerContexts;
    assert.ok(otherContexts.some(context => context.path === callerFile), JSON.stringify(otherContexts));
    assert.equal(otherContexts.find(context => context.path === callerFile)?.spans
      .some(span => span.s <= callerLine && span.e >= callerLine + 1), false);
    const callerDiagnostic = await ok("java_impact", {
      symbol: "com.acme.NotifyService#send(String)", semanticPolicy: "fast", verbosity: "diagnostic"
    });
    const callerFiles = callerDiagnostic.files as Array<{ id: string; path: string }>;
    const callerReadPlan = callerDiagnostic.readPlan as Array<{ fileId: string; ranges: Array<{ startLine: number; endLine: number }> }>;
    const callerFileId = callerFiles.find(file => file.path === callerFile)?.id;
    assert.ok(callerReadPlan.find(item => item.fileId === callerFileId)?.ranges
      .some(range => range.startLine <= callerLine && range.endLine >= callerLine + 1), JSON.stringify(callerReadPlan));
    assert.doesNotMatch(JSON.stringify([callerAnchor, callerDiagnostic]), /declaredMethodId/);

    const noOverload = await ok("java_impact", { symbol: "com.acme.Orders#place(long)" });
    assert.equal(noOverload.status, "NOT_FOUND");
    assert.match(String(noOverload.hint), /none has this parameter list/);
    // Arrays, varargs, a bounded type variable, nesting and annotation arguments are read from the parsed parameters.
    const fills = ((await ok("java_impact", { symbol: "com.acme.Orders#fill" })).candidates as Declaration[]).map(candidate => candidate.symbolId);
    assert.equal(fills.length, 2);
    const legacyArrayKey = Buffer.from(fills[0]!.split(":")[3]!, "base64url").toString("utf8")
      .replace(/^method:v3:/, "method:").replace(/#fill\(.*\)$/, "#fill(String[][])");
    const legacyArrayId = `jsym:mac1:${workspace.workspaceId}:${Buffer.from(legacyArrayKey).toString("base64url")}`;
    for (const [tool, args] of [["java_symbol", { operation: "evidence", symbolId: legacyArrayId }], ["java_impact", { symbol: legacyArrayId }]] as const) {
      const obsolete = await ok(tool, args);
      assert.equal(obsolete.status, "REJECTED");
      assert.equal(obsolete.reason, "MALFORMED");
      assert.match(String(obsolete.hint), /java_symbol/);
    }
    for (const symbol of ["com.acme.Orders#fill(String[])", "com.acme.Orders#fill(java.lang.String[][] grid)", "com.acme.Orders#log(String[])",
      "com.acme.Orders#log(@SuppressWarnings({\"a\", \"b\"}) String... lines)", "com.acme.Orders#pick(T)", "com.acme.Orders#pick(Number)",
      "com.acme.Orders#nest(Orders.Line)", "com.acme.Orders#nest(Orders$Line)", "com.acme.Orders#nest(com.acme.Orders.Line)"]) {
      const picked = await ok("java_impact", { symbol, verbosity: "compact" });
      assert.equal(picked.status, undefined, `${symbol}: ${JSON.stringify(picked).slice(0, 300)}`);
    }
    for (const symbol of ["com.acme.Orders#fill(String[][][])", "com.acme.Orders#log(String)", "com.acme.Orders#pick(Object)", "com.acme.Orders#nest(com.other.Line)"]) {
      assert.equal((await ok("java_impact", { symbol })).status, "NOT_FOUND", symbol);
    }
    // A partially qualified external type proves only its source spelling: a fuller name lists, never calls it absent.
    assert.equal((await ok("java_impact", { symbol: "com.acme.Maps#entry(Map.Entry, Object)", verbosity: "compact" })).status, undefined);
    const fuller = await ok("java_impact", { symbol: "com.acme.Maps#entry(java.util.Map.Entry, Object)" });
    assert.equal(fuller.status, "AMBIGUOUS", JSON.stringify(fuller).slice(0, 300));
    assert.equal((fuller.candidates as Declaration[]).length, 1);
    // A symbolId past 512 characters round-trips from java_symbol into java_impact.
    const deep = ((await ok("java_symbol", { query: "Deep#handle", searchMode: "exact", preview: "none" })).candidates as Array<{ declaration: Declaration }>)[0]!.declaration;
    assert.ok(deep.symbolId!.length > 512, String(deep.symbolId!.length));
    assert.equal((await ok("java_impact", { symbol: deep.symbolId, verbosity: "compact" })).status, undefined);
    for (const symbol of ["com.acme.Orders#ship", ship.symbolId!]) {
      const ran = await ok("java_impact", { symbol, verbosity: "diagnostic" });
      assert.equal(ran.status, undefined, JSON.stringify(ran).slice(0, 400));
      assert.equal((ran.indexView as { workspaceId: string }).workspaceId, workspace.workspaceId);
    }

    // Input: every pre-mac1 id shape and another workspace's id are rejected with a re-locate hint.
    for (const old of ["type:v2:src/main/java/com/acme/Orders.java#com.acme.Orders", "type-local:x", "method:com.acme.Orders#ship()", "field:com.acme.Orders#n", "file:x", "jsym:v0:x", "jev:v0:x"]) {
      const rejected = await ok("java_symbol", { operation: "evidence", symbolId: old });
      assert.equal(rejected.status, "REJECTED", old);
      assert.equal(rejected.reason, "PRE_MAC1_FORMAT", old);
      assert.match(String(rejected.hint), /java_symbol/);
    }
    const [, , ws, key] = ship.symbolId!.split(":");
    const handleAsId = await ok("java_symbol", { operation: "evidence", symbolId: local[0]!.declaration.evidenceHandle });
    assert.equal(handleAsId.status, "REJECTED");
    assert.equal(handleAsId.reason, "MALFORMED");
    assert.match(String(handleAsId.hint), /evidence handle, not a symbolId/);
    const foreign = await ok("java_symbol", { operation: "evidence", symbolId: `jsym:mac1:${ws!.split("").reverse().join("")}x:${key}` });
    assert.equal(foreign.status, "REJECTED");
    assert.equal(foreign.reason, "WORKSPACE_MISMATCH");

    // Mutually exclusive targets fail with a valid example.
    const both = await call("java_impact", { symbol: "com.acme.Orders#ship", file: "src/main/java/com/acme/Orders.java", line: 1, column: 1 });
    assert.equal(both.isError, true);
    assert.match(toolText(both), /"symbol":"com\.example\.OrderService#create"/);
    const neither = await call("java_impact", {});
    assert.equal(neither.isError, true);
    assert.match(toolText(neither), /"symbol":"com\.example\.OrderService#create"/);
    const mixed = await call("java_symbol", { operation: "evidence", symbolId: ship.symbolId, line: 1 });
    assert.equal(mixed.isError, true);
    assert.match(toolText(mixed), /"symbolId":"jsym:mac1:/);

    // An unrelated publish keeps the id; a signature change makes it a miss with a re-locate hint, not a rebind.
    await publish("src/main/java/com/acme/Other.java", "package com.acme; public class Other { int changed; }\n");
    const kept = await ok("java_symbol", { operation: "evidence", symbolId: ship.symbolId });
    assert.equal((kept.anchor as Declaration).symbolId, ship.symbolId);
    await publish("src/main/java/com/acme/Orders.java", "package com.acme; public class Orders { public void place(int n) {} public void place(String s) {} public void ship(int n) {} }\n");
    const changed = await ok("java_symbol", { operation: "evidence", symbolId: ship.symbolId });
    assert.equal(changed.status, "NOT_FOUND");
    assert.equal(changed.reason, "DECLARATION_CHANGED");
    assert.match(String(changed.hint), /java_symbol/);
    assert.equal((await ok("java_impact", { symbol: ship.symbolId })).status, "NOT_FOUND");
  } finally {
    await client?.close();
    await application.close();
    await owner.stop();
    const writable = async (dir: string): Promise<void> => {
      await chmod(dir, 0o755);
      for (const entry of await readdir(dir, { withFileTypes: true })) if (entry.isDirectory()) await writable(path.join(dir, entry.name));
    };
    await writable(base);
    await rm(base, { recursive: true, force: true });
  }
});

test("aborting an in-flight MCP request returns CANCELLED in _meta.errorCode", { timeout: 10000 }, async t => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "java-lsp-factory-cancel-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = path.join(root, "telemetry");
  const previous = { dir: process.env.JAVA_LSP_TELEMETRY_DIR, enabled: process.env.JAVA_LSP_TELEMETRY };
  resetImpactTelemetryForTests();
  process.env.JAVA_LSP_TELEMETRY_DIR = dir;
  process.env.JAVA_LSP_TELEMETRY = "1";
  t.after(() => {
    resetImpactTelemetryForTests();
    if (previous.dir === undefined) delete process.env.JAVA_LSP_TELEMETRY_DIR;
    else process.env.JAVA_LSP_TELEMETRY_DIR = previous.dir;
    if (previous.enabled === undefined) delete process.env.JAVA_LSP_TELEMETRY;
    else process.env.JAVA_LSP_TELEMETRY = previous.enabled;
  });
  const observed = async () => {
    resetImpactTelemetryForTests();
    const files = await readdir(dir);
    assert.equal(files.length, 1);
    return (await readFile(path.join(dir, files[0] ?? ""), "utf8")).trim().split("\n");
  };
  await writeFile(path.join(root, "pom.xml"), "<project></project>");
  const config = path.join(root, "projects.json");
  await writeFile(config, JSON.stringify({ aliases: [] }));
  const registry = new AliasRegistry(config);
  const resolver = new RepoResolver(registry, { cwdFallback: "reject" });
  const runtimes = new RepoRuntimeManager(resolver, { index: false },
    undefined, undefined, new NoopCrossProcessLeaseStore());
  const application = new JavaLspApplication({ transportMode: "streamable_http", registry, resolver, runtimes,
    cleanup: () => ({ scanned: 0, removed: 0, skipped: 0, failures: 0, removedDirs: [] }) });
  await application.initialize();

  const started = deferred<void>();
  const release = deferred<void>();
  const finished = deferred<void>();
  t.mock.method(runtimes, "statusOnly", async () => {
    started.resolve();
    try {
      await release.promise;
      return {};
    } finally {
      finished.resolve();
    }
  });

  type ToolCallback = (args: unknown, extra: { signal?: AbortSignal }) => Promise<{
    isError?: boolean;
    content: Array<{ type: "text"; text: string }>;
    _meta?: { errorCode?: string };
  }>;
  let statusCallback: ToolCallback | undefined;
  const originalRegister = McpServer.prototype.registerTool;
  t.mock.method(McpServer.prototype, "registerTool", function (this: McpServer, name: string, cfg: unknown, cb: ToolCallback) {
    if (name === "java_status") statusCallback = cb;
    return originalRegister.call(this, name, cfg as never, cb as never);
  });

  try {
    createMcpServer(application, { transportMode: "streamable_http" });
    assert.ok(statusCallback);
    const controller = new AbortController();
    const pending = statusCallback({ repoRoot: root, start: false }, { signal: controller.signal });
    await started.promise;
    controller.abort();
    const result = await pending;
    assert.equal(result.isError, true);
    assert.equal(toolText(result), "MCP request was cancelled.");
    assert.deepEqual(result._meta, { errorCode: "CANCELLED" });
    const first = await observed();
    assert.equal(first.length, 1);
    assert.match(first[0] ?? "", /"errorCode":"CANCELLED"/);
    release.resolve();
    await finished.promise;
    while (application.state().activeRequests > 0) await Promise.resolve();
    assert.deepEqual(await observed(), first);
  } finally {
    release.resolve();
    await finished.promise;
    while (application.state().activeRequests > 0) await Promise.resolve();
    await application.close();
  }
});

test("MCP schema contracts align with runtime behavior across stdio and streamable_http without budget regression", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "java-lsp-schema-contract-"));
  try {
    await mkdir(path.join(root, "src", "main", "java"), { recursive: true });
    await writeFile(path.join(root, "pom.xml"), "<project></project>");
    const configPath = path.join(root, "projects.json");
    await writeFile(configPath, JSON.stringify({ aliases: [] }));

    const BASELINE_DEFAULT_BYTES = 7902;
    const BASELINE_EXPERIMENTAL_BYTES = 8760;

    for (const transportMode of ["stdio", "streamable_http"] as const) {
      const runtimes = new RepoRuntimeManager(
        new RepoResolver(new AliasRegistry(configPath), { cwdFallback: transportMode === "streamable_http" ? "reject" : "allow" }),
        { index: false },
        undefined,
        undefined,
        new NoopCrossProcessLeaseStore()
      );
      const application = new JavaLspApplication({
        transportMode,
        projectsConfigPath: configPath,
        resolverOptions: { cwdFallback: transportMode === "streamable_http" ? "reject" : "allow" },
        runtimes,
        cleanup: () => ({ scanned: 0, removed: 0, skipped: 0, failures: 0, removedDirs: [] })
      });
      await application.initialize();
      const { client } = await connect(application, `contract-${transportMode}`, { transportMode });
      const { client: experimentalClient } = await connect(application, `contract-exp-${transportMode}`, { transportMode, experimentalSymbolOps: true });
      try {
        const listed = await client.listTools();
        const expListed = await experimentalClient.listTools();
        assert.equal(listed.tools.length, PUBLIC_JAVA_TOOLS.length);
        assert.ok(
          Buffer.byteLength(JSON.stringify(listed.tools), "utf8") <= BASELINE_DEFAULT_BYTES,
          `${transportMode} default tools/list must stay at or below baseline (${BASELINE_DEFAULT_BYTES} B)`
        );
        assert.ok(
          Buffer.byteLength(JSON.stringify(expListed.tools), "utf8") <= BASELINE_EXPERIMENTAL_BYTES,
          `${transportMode} experimental tools/list must stay at or below baseline (${BASELINE_EXPERIMENTAL_BYTES} B)`
        );

        for (const tool of listed.tools) {
          assert.equal(Object.hasOwn(tool.inputSchema, "oneOf"), false, `${tool.name} must stay flat (no top-level oneOf)`);
          assert.equal(Object.hasOwn(tool.inputSchema, "anyOf"), false, `${tool.name} must stay flat (no top-level anyOf)`);
        }

        const byName = new Map(listed.tools.map(tool => [tool.name, tool]));
        const runtime = byName.get("java_runtime");
        assert.ok(runtime, "java_runtime must be registered");
        assert.equal(runtime.description, javaRuntimeDescription(transportMode));
        const runtimeProps = runtime.inputSchema.properties as Record<string, { description?: string }>;
        if (transportMode === "streamable_http") {
          assert.equal(Object.hasOwn(runtimeProps, "all"), false);
          assert.doesNotMatch(runtime.description ?? "", /all=true/);
        } else {
          assert.equal(Object.hasOwn(runtimeProps, "all"), true);
          assert.match(runtime.description ?? "", /all=true/);
          const shutdownAll = await client.callTool({ name: "java_runtime", arguments: { action: "shutdown", all: true } });
          assert.equal(shutdownAll.isError, true, toolText(shutdownAll));
          assert.deepEqual(shutdownAll._meta, { errorCode: "JDT_REMOVED" });
        }

        for (const name of ["java_status", "java_impact", "java_diagnostics", "java_runtime", "java_symbol"] as const) {
          const tool = byName.get(name);
          assert.ok(tool, `${name} must be registered`);
          const props = tool.inputSchema.properties as Record<string, { description?: string; enum?: string[] }>;
          assert.ok(props.detail?.description && props.detail.description.length > 0, `${name}.detail must be described`);
          for (const value of ["compact", "summary", "diagnostic"]) {
            assert.ok(props.detail.enum?.includes(value), `${name}.detail enum must include ${value}`);
          }
        }

        const symbol = byName.get("java_symbol");
        assert.ok(symbol, "java_symbol must be registered");
        const symbolProps = symbol.inputSchema.properties as Record<string, { description?: string; enum?: string[] }>;
        assert.match(symbolProps.limit?.description ?? "", /1\.\.20[\s\S]*1\.\.300/);
        assert.ok(symbolProps.detail?.enum?.includes("locate"), "java_symbol.detail must still expose locate");

        const impact = byName.get("java_impact");
        assert.ok(impact, "java_impact must be registered");
        const impactProps = impact.inputSchema.properties as Record<string, Record<string, unknown>>;
        assert.equal(Object.hasOwn(impactProps, "action"), false);
        assert.equal(Object.hasOwn(impactProps, "anchorRole"), false);
        assert.equal(Object.hasOwn(impactProps, "verbosity"), false, "java_impact must omit legacy verbosity from tools/list");
        const anchorProps = (impactProps.anchors?.items as { properties?: Record<string, unknown> } | undefined)?.properties ?? {};
        assert.equal(Object.hasOwn(anchorProps, "role"), true);
        assert.equal(Object.hasOwn(anchorProps, "anchorRole"), false);
        const impactDetailDescription = String(impactProps.detail?.description ?? "");
        for (const token of ["s:startLine", "e:endLine", "b:estimatedBytes", "TGT", "COL", "IMP", "REF", "CFG", "FW", "REL"]) {
          assert.ok(impactDetailDescription.includes(token), `java_impact.detail must document ${token}`);
        }
        assert.doesNotMatch(JSON.stringify(impact), /\b(40|50|80|60000|120000)\b/);

        const statusCompact = await client.callTool({ name: "java_status", arguments: { repoRoot: root, start: false, detail: "compact" } });
        assert.equal(statusCompact.isError, undefined, toolText(statusCompact));
        const statusCompactJson = toolJson(statusCompact) as Record<string, unknown>;
        assert.equal(statusCompactJson.version, 3);
        assert.equal(statusCompactJson.state, "UNAVAILABLE");
        assert.equal(Object.hasOwn(statusCompactJson, "started"), false, "java_status(start=false) must omit legacy started");
        assert.equal(Object.hasOwn(statusCompactJson, "lsp"), false, "java_status(start=false) must omit legacy lsp");
        assert.equal(Object.hasOwn(statusCompactJson, "resource"), false, "java_status(start=false, detail=compact) must omit resource");

        // Retired calls are classified before a workspace can be created.
        for (const [name, args] of [
          ["java_symbol", { query: "OrderService", backend: "jdt" }],
          ["java_symbol", { file: "OrderService.java", line: 1, column: 1 }],
          ["java_symbol", { operation: "position", symbolId: "jsym:mac1:demo" }],
          ["java_symbol", { operation: "references", file: "OrderService.java", line: 1, column: 1 }],
          ["java_impact", { semanticPolicy: "required", symbol: "OrderService#create" }],
          ["java_diagnostics", { files: ["OrderService.java"] }],
          ["java_runtime", { action: "restart", clearCache: true }],
          ["java_runtime", { action: "shutdown" }]
        ] as const) {
          const retired = await client.callTool({ name, arguments: { repoRoot: root, ...args } });
          assert.equal(retired.isError, true, name);
          assert.deepEqual(retired._meta, { errorCode: "JDT_REMOVED" }, name);
          assert.doesNotMatch(toolText(retired), /retryAfterMs/);
          assert.equal(runtimes.activeRepos().length, 0, name);
        }
        for (const [name, args, errorCode] of [
          ["java_diagnostics", { repoRoot: root, files: ["../outside.java"] }, "OUTSIDE_REPO"],
          ["java_symbol", { repoRoot: root, operation: "references", file: "../outside.java", line: 1, column: 1 }, "OUTSIDE_REPO"],
          ["java_impact", { repoRoot: root, semanticPolicy: "required", anchors: [{ file: "../outside.java", line: 1, column: 1 }] }, "OUTSIDE_REPO"],
          ["java_runtime", { projectId: "unknown", action: "restart" }, "INVALID_INPUT"]
        ] as const) {
          const invalid = await client.callTool({ name, arguments: args });
          assert.deepEqual(invalid._meta, { errorCode }, name);
        }
        if (transportMode === "streamable_http") {
          for (const [name, args] of [
            ["java_runtime", { action: "restart" }],
            ["java_impact", { repoRoot: "relative", semanticPolicy: "required", symbol: "Foo" }],
            ["java_diagnostics", { repoRoot: root, projectId: "sample", files: ["Sample.java"] }],
            ["java_symbol", { file: "Sample.java", line: 1, column: 1 }],
            ["java_status", { start: true, repoRoot: "relative" }]
          ] as const) {
            const invalid = await client.callTool({ name, arguments: args });
            assert.deepEqual(invalid._meta, { errorCode: "INVALID_INPUT" }, name);
          }
        }
        assert.equal(runtimes.activeRepos().length, 0);

        const serverStart = await client.callTool({ name: "java_status", arguments: { start: true } });
        assert.equal(serverStart.isError, undefined, toolText(serverStart));
        const serverStartJson = toolJson(serverStart);
        assert.equal(serverStartJson.server.transport, transportMode);
        assert.match(String(serverStartJson.note), /permanently retired/);
        assert.equal("aliases" in serverStartJson, false);
        assert.equal("activeRepos" in serverStartJson, false);
        assert.equal(runtimes.activeRepos().length, 0);

        const start = await client.callTool({ name: "java_status", arguments: { repoRoot: root, start: true } });
        assert.equal(start.isError, undefined);
        const startJson = toolJson(start);
        assert.equal(startJson.version, 3);
        assert.equal(startJson.state, statusCompactJson.state);
        assert.equal(startJson.started, false);
        assert.deepEqual(startJson.lsp, { enabled: false, reason: "JDT_REMOVED" });
        assert.deepEqual(startJson.indexView, statusCompactJson.indexView);
        assert.deepEqual(startJson.indexPreparation, statusCompactJson.indexPreparation);
        assert.match(String(startJson.note), /permanently retired/);
        assert.equal(runtimes.activeRepos().length, 0);

        for (const [name, args] of [
          ["java_diagnostics", { files: [] }],
          ["java_diagnostics", { files: ["Sample.java"], waitMs: 10001 }],
          ["java_runtime", { action: "restart", clearCache: "yes" }],
          ["java_impact", { semanticPolicy: "required" }],
          ["java_symbol", { operation: "references", file: "Sample.java" }]
        ] as const) {
          const invalid = await client.callTool({ name, arguments: { repoRoot: root, ...args } });
          assert.deepEqual(invalid._meta, { errorCode: "INVALID_INPUT" }, name);
        }

        // Invalid detail=locate on JDT operations must fail fast with INVALID_INPUT and a recovery hint.
        for (const args of [
          { repoRoot: root, operation: "position", file: "A.java", line: 1, column: 1, detail: "locate" },
          { repoRoot: root, operation: "query", backend: "jdt", query: "Demo", detail: "locate" }
        ]) {
          const failed = await client.callTool({ name: "java_symbol", arguments: args });
          assert.equal(failed.isError, true, JSON.stringify(args));
          assert.deepEqual(failed._meta, { errorCode: "INVALID_INPUT" }, JSON.stringify(args));
          assert.match(toolText(failed), /detail=locate is only supported for static operation=query/);
        }
      } finally {
        await client.close();
        await experimentalClient.close();
        await application.close();
      }
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("stdio and streamable_http no-selector java_status share identical top-level schema without leaking aliases or paths", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "java-lsp-status-parity-"));
  const secretRoot = path.join(root, "secret-repo");
  const configPath = path.join(root, "projects.json");
  await writeFile(configPath, JSON.stringify({ aliases: [{ id: "secret-alias", root: secretRoot, lspEnabled: false }] }));
  t.after(() => rm(root, { recursive: true, force: true }));

  const payloads: Record<McpTransportMode, Record<string, unknown>> = {} as Record<McpTransportMode, Record<string, unknown>>;
  const startPayloads: Record<McpTransportMode, Record<string, unknown>> = {} as Record<McpTransportMode, Record<string, unknown>>;

  for (const transportMode of ["stdio", "streamable_http"] as const) {
    const owner = await IndexOwner.open({ cacheRoot: path.join(root, `cache-${transportMode}`), gc: false });
    const application = new JavaLspApplication({
      transportMode,
      projectsConfigPath: configPath,
      cacheJanitorIntervalMs: 0,
      index: async () => owner,
      cleanup: () => ({ scanned: 0, removed: 0, skipped: 0, failures: 0, removedDirs: [] })
    });
    t.mock.method(application.runtimes, "indexStatus", async () => owner.status());
    await application.initialize();
    const session = await connect(application, `parity-${transportMode}`, { transportMode });
    try {
      const status = await session.client.callTool({ name: "java_status", arguments: {} });
      assert.equal(status.isError, undefined, toolText(status));
      const json = toolJson(status);
      payloads[transportMode] = json;
      assert.equal(json.server.transport, transportMode);
      assert.equal(typeof json.server.buildSha, "string");
      assert.equal(typeof json.server.state, "string");
      assert.equal(typeof json.server.uptimeMs, "number");
      assert.equal(typeof json.server.activeRequests, "number");
      assert.equal(json.server.runtimeCount, 0);
      assert.equal("aliases" in json, false);
      assert.equal("activeRepos" in json, false);
      assert.equal("registry" in json, false);
      assert.equal(JSON.stringify(json).includes(secretRoot), false);
      assert.equal(JSON.stringify(json).includes("secret-alias"), false);

      const withStart = await session.client.callTool({ name: "java_status", arguments: { start: true } });
      assert.equal(withStart.isError, undefined, toolText(withStart));
      const startJson = toolJson(withStart);
      startPayloads[transportMode] = startJson;
      assert.equal(startJson.server.transport, transportMode);
      assert.match(String(startJson.note), /permanently retired/);
      assert.equal("aliases" in startJson, false);
      assert.equal("activeRepos" in startJson, false);
    } finally {
      await session.client.close();
      await application.close();
      await owner.stop();
    }
  }

  assert.deepEqual(Object.keys(payloads.stdio).sort(), Object.keys(payloads.streamable_http).sort());
  assert.deepEqual(Object.keys(payloads.stdio).sort(), ["index", "resource", "server"]);
  assert.deepEqual(Object.keys(startPayloads.stdio).sort(), Object.keys(startPayloads.streamable_http).sort());
  assert.deepEqual(Object.keys(startPayloads.stdio).sort(), ["index", "note", "resource", "server"]);
});

test("stdio java_status attaches registry status only when a reload error is active", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "java-lsp-stdio-reload-err-"));
  const configPath = path.join(root, "projects.json");
  await writeFile(configPath, JSON.stringify({ aliases: [{ id: "demo", root, lspEnabled: false }] }));
  const application = new JavaLspApplication({
    transportMode: "stdio",
    projectsConfigPath: configPath,
    cacheJanitorIntervalMs: 0,
    cleanup: () => ({ scanned: 0, removed: 0, skipped: 0, failures: 0, removedDirs: [] })
  });
  const originalError = console.error;
  console.error = () => undefined;
  t.after(() => {
    console.error = originalError;
  });
  await application.initialize();
  const session = await connect(application, "stdio-reload-status", { transportMode: "stdio" });
  try {
    const healthy = toolJson(await session.client.callTool({ name: "java_status", arguments: {} }));
    assert.equal("registry" in healthy, false);

    await writeFile(configPath, "{broken");
    await application.registry.reloadIfChanged();
    const degraded = toolJson(await session.client.callTool({ name: "java_status", arguments: {} }));
    const registry = degraded.registry as { lastReloadError?: string; lastReloadErrorAt?: string } | undefined;
    assert.match(registry?.lastReloadError ?? "", /JSON/);
    assert.ok(registry?.lastReloadErrorAt);

    await writeFile(configPath, JSON.stringify({ aliases: [{ id: "demo", root, lspEnabled: false }] }));
    await application.registry.reloadIfChanged();
    const recovered = toolJson(await session.client.callTool({ name: "java_status", arguments: {} }));
    assert.equal("registry" in recovered, false);
  } finally {
    await session.client.close();
    await application.close();
    await rm(root, { recursive: true, force: true });
  }
});

async function connect(
  application: JavaLspApplication,
  name: string,
  options: { experimentalSymbolOps?: boolean; transportMode?: McpTransportMode } = {}
): Promise<{ client: Client }> {
  const server = createMcpServer(application, {
    transportMode: options.transportMode ?? "streamable_http",
    experimentalSymbolOps: options.experimentalSymbolOps ?? false
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name, version: "0.1.0" });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return { client };
}

async function toolNames(client: Client): Promise<string[]> {
  const tools = await client.listTools();
  return tools.tools.map(tool => tool.name).sort();
}

function toolText(result: unknown): string {
  const payload = result as { content?: Array<{ type?: string; text?: string }> };
  const content = payload.content?.[0];
  if (content?.type !== "text" || typeof content.text !== "string") {
    throw new Error("Expected one text tool result.");
  }
  return content.text;
}

function toolJson(result: unknown): {
  server: Record<string, unknown>;
  [key: string]: unknown;
} {
  return JSON.parse(toolText(result)) as { server: Record<string, unknown>; [key: string]: unknown };
}

function stableStatus(text: string): unknown {
  const payload = JSON.parse(text) as { server?: Record<string, unknown> };
  if (payload.server) {
    delete payload.server.uptimeMs;
    delete payload.server.activeRequests;
  }
  return payload;
}
