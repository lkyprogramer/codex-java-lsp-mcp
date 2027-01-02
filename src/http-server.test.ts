import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { request as httpRequest } from "node:http";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { JavaLspApplication } from "./application.js";
import { createServer } from "node:net";
import express from "express";
import {
  HTTP_BODY_LIMIT_BYTES,
  installDaemonSignalHandling,
  JavaLspHttpServer,
  listenLoopback,
  type JavaLspHttpServerAddress
} from "./http-server.js";
import { deferred } from "./test-support/deferred.test.js";

const EXPECTED_TOOLS = [
  "java_diagnostics",
  "java_impact",
  "java_runtime",
  "java_status",
  "java_symbol"
];

test("loopback HTTP host enforces security boundaries and isolates protocol clients", async t => {
  const fixture = await createApplicationFixture(t);
  const errors: unknown[] = [];
  const daemon = new JavaLspHttpServer({
    application: fixture.application,
    port: 0,
    instanceId: "http-server-test-instance",
    allowedOrigins: ["http://127.0.0.1:4123"],
    reportError: (_message, error) => { errors.push(error); }
  });
  const address = await daemon.start();
  t.after(() => daemon.shutdown().catch(() => undefined));
  const first = await connect(address, "first");
  const second = await connect(address, "second");
  t.after(() => Promise.allSettled([first.close(), second.close()]));

  assert.deepEqual(await toolNames(first), EXPECTED_TOOLS);
  assert.deepEqual(await toolNames(second), EXPECTED_TOOLS);
  await first.close();
  assert.equal(daemon.application.state().state, "ready");
  assert.deepEqual(await toolNames(second), EXPECTED_TOOLS);

  const status = await second.callTool({ name: "java_status", arguments: {} });
  assert.equal(status.isError, undefined);
  assert.match(toolText(status), /"transport":"streamable_http"/);

  const health = await fetch(`${origin(address)}/healthz`);
  assert.equal(health.status, 200);
  const healthPayload = await health.json() as { instanceId?: string };
  const healthText = JSON.stringify(healthPayload);
  assert.equal(healthPayload.instanceId, "http-server-test-instance");
  assert.equal(healthText.includes(fixture.root), false);
  assert.equal(healthText.includes("aliases"), false);

  const allowedOrigin = await fetch(`${origin(address)}/readyz`, {
    headers: { origin: "http://127.0.0.1:4123" }
  });
  assert.equal(allowedOrigin.status, 200);
  const hostileOrigin = await fetch(`${origin(address)}/readyz`, {
    headers: { origin: "https://evil.example" }
  });
  assert.equal(hostileOrigin.status, 403);
  assert.equal(await statusWithHost(address, "evil.example"), 403);

  for (const method of ["GET", "DELETE", "PUT"]) {
    const response = await fetch(address.url, { method });
    assert.equal(response.status, 405, `${method} /mcp must be rejected`);
    assert.equal(response.headers.get("allow"), "POST");
  }
  const unknown = await fetch(`${origin(address)}/other`);
  assert.equal(unknown.status, 404);
  for (const pathSuffix of ["/MCP", "/mcp/", "/mcp?unexpected=1"]) {
    assert.equal((await fetch(`${origin(address)}${pathSuffix}`)).status, 404, `${pathSuffix} must not route to MCP`);
  }

  const oversized = await fetch(address.url, {
    method: "POST",
    headers: {
      accept: "application/json, text/event-stream",
      "content-type": "application/json"
    },
    body: JSON.stringify({ payload: "x".repeat(HTTP_BODY_LIMIT_BYTES) })
  });
  assert.equal(oversized.status, 413);

  const malformed = await fetch(address.url, {
    method: "POST",
    headers: {
      accept: "application/json, text/event-stream",
      "content-type": "application/json"
    },
    body: "{"
  });
  assert.equal(malformed.status, 400);
  assert.ok(errors.length >= 1, "malformed JSON should be observable without logging its body");

  await daemon.shutdown();
  assert.equal(daemon.state().state, "closed");
  assert.equal(daemon.application.state().state, "closed");
});

test("HTTP drain returns 503 for new MCP calls and lets entered calls finish", async t => {
  const fixture = await createApplicationFixture(t);
  let entered!: () => void;
  let release!: () => void;
  const enteredPromise = new Promise<void>(resolve => { entered = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  const daemon = new JavaLspHttpServer({
    application: fixture.application,
    port: 0,
    reportError: () => undefined,
    protocolFactory: () => {
      const protocol = new McpServer({ name: "drain-test", version: "0.1.0" });
      protocol.registerTool("hold", { description: "Hold one request", inputSchema: {} }, async () => {
        entered();
        await held;
        return { content: [{ type: "text" as const, text: "released" }] };
      });
      return protocol;
    }
  });
  const address = await daemon.start();
  const client = await connect(address, "drain-client");
  t.after(async () => {
    release?.();
    await client.close().catch(() => undefined);
    await daemon.shutdown().catch(() => undefined);
  });

  const call = client.callTool({ name: "hold", arguments: {} });
  await enteredPromise;
  const drain = daemon.drain(1000);
  assert.equal(daemon.state().state, "draining");
  await assert.rejects(
    () => client.listTools(),
    error => error instanceof StreamableHTTPError && error.code === 503
  );
  release();
  const result = await call;
  assert.equal(toolText(result), "released");
  await drain;
  await daemon.shutdown();
  assert.equal(daemon.state().state, "closed");
});

test("a disconnected HTTP POST leaves the transport drain while its tool unwinds", { timeout: 2000 }, t =>
  exerciseDisconnectedRequest(t, "graceful"));

test("forced shutdown preserves runtime leases while a disconnected HTTP tool remains active", { timeout: 2000 }, t =>
  exerciseDisconnectedRequest(t, "forced"));

async function exerciseDisconnectedRequest(t: test.TestContext, shutdownMode: "graceful" | "forced"): Promise<void> {
  const { application } = await createApplicationFixture(t);
  const stopIndexOwner = t.mock.method(application.runtimes, "stopIndexOwner");
  const shutdownAll = t.mock.method(application.runtimes, "shutdownAll");
  const entered = deferred<void>();
  const cancelled = deferred<void>();
  const release = deferred<void>();
  const exited = deferred<void>();
  const disconnected = new AbortController();
  const errors: string[] = [];
  const daemon = new JavaLspHttpServer({
    application,
    port: 0,
    shutdownGraceMs: 500,
    reportError: message => { errors.push(message); },
    protocolFactory: () => {
      const protocol = new McpServer({ name: "disconnect-test", version: "0.1.0" });
      protocol.registerTool("hold", { description: "Hold one request", inputSchema: {} }, async (_args, { signal }) => {
        const result = await application.runRequest(async () => {
          entered.resolve();
          await once(signal, "abort", { signal: t.signal });
          cancelled.resolve();
          await release.promise;
          return { content: [{ type: "text" as const, text: "released" }] };
        });
        exited.resolve();
        return result;
      });
      return protocol;
    }
  });
  const address = await daemon.start();
  t.after(async () => {
    disconnected.abort();
    release.resolve();
    await daemon.shutdown().catch(() => undefined);
  });

  const call = fetch(address.url, {
    method: "POST",
    headers: {
      accept: "application/json, text/event-stream",
      "content-type": "application/json"
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "hold", arguments: {} } }),
    signal: AbortSignal.any([disconnected.signal, t.signal])
  });
  await Promise.race([
    entered.promise,
    call.then(response => { throw new Error(`MCP POST returned ${response.status} before the tool entered`); })
  ]);
  assert.equal(daemon.state().activeRequests, 1);
  assert.equal(application.state().activeRequests, 1);

  disconnected.abort();
  await assert.rejects(call, { name: "AbortError" });
  await cancelled.promise;
  const ready = await fetch(`${origin(address)}/readyz`, { signal: t.signal });
  assert.equal(ready.status, 200);
  assert.equal((await ready.json() as { activeRequests?: number }).activeRequests, 0);
  assert.equal(application.state().activeRequests, 1);

  if (shutdownMode === "forced") {
    const startedAt = performance.now();
    await daemon.shutdown(20);
    assert.ok(performance.now() - startedAt < 1000, "forced daemon shutdown must not await a non-cooperative tool");
    assert.equal(application.state().activeRequests, 1);
    assert.equal(stopIndexOwner.mock.callCount(), 1);
    assert.equal(shutdownAll.mock.callCount(), 0, "forced shutdown must keep the tool's runtime leases");
    assert.deepEqual(errors, ["[codex-java-lsp] HTTP drain deadline exceeded; aborting request transports"]);
  }

  release.resolve();
  await exited.promise;
  assert.equal(application.state().activeRequests, 0);
  if (shutdownMode === "graceful") {
    await daemon.shutdown();
    assert.deepEqual(errors, []);
  }
  assert.equal(daemon.state().state, "closed");
  assert.equal(application.state().state, "closed");
}

test("a startup failure after listen closes the listener so the failed daemon can exit (L13)", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "java-lsp-http-start-fail-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(path.join(root, "projects.json"), JSON.stringify({ aliases: [] }));
  const application = new JavaLspApplication({
    transportMode: "streamable_http",
    projectsConfigPath: path.join(root, "projects.json"),
    resolverOptions: { cwdFallback: "reject" },
    cacheJanitorIntervalMs: 0,
    cleanup: () => ({ scanned: 0, removed: 0, skipped: 0, failures: 0, removedDirs: [] }),
    runtimes: {
      initialize: async () => undefined,
      shutdownAll: async () => undefined,
      stopIndexOwner: async () => undefined,
      prewarmRepo: async () => undefined
    } as never
  });
  application.startPinnedRepoPrewarm = () => {
    throw new Error("injected failure after listen");
  };
  const port = await freePort();
  const daemon = new JavaLspHttpServer({ application, port, reportError: () => undefined });
  await assert.rejects(daemon.start(), /injected failure after listen/);
  await assert.rejects(fetch(`http://127.0.0.1:${port}/readyz`), "the listener must be closed");
});

test("a listener error after listen is reported, not thrown as uncaught (L11)", async t => {
  const reported: string[] = [];
  const server = await listenLoopback(express(), 0, message => reported.push(message));
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  assert.equal(server.emit("error", Object.assign(new Error("accept failed"), { code: "EMFILE" })), true);
  assert.deepEqual(reported, ["[codex-java-lsp] HTTP listener error"]);
  assert.equal(server.listening, true);
});

test("HTTP readyz does not wait for pinned repo prewarm", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "java-lsp-http-prewarm-ready-"));
  await writeFile(path.join(root, "projects.json"), JSON.stringify({
    aliases: [{ id: "pinned", root: path.join(root, "pinned"), lspEnabled: true }]
  }));
  let release: () => void = () => undefined;
  const hang = new Promise<void>(resolve => {
    release = resolve;
  });
  const application = new JavaLspApplication({
    transportMode: "streamable_http",
    projectsConfigPath: path.join(root, "projects.json"),
    resolverOptions: { cwdFallback: "reject" },
    cacheJanitorIntervalMs: 0,
    cleanup: () => ({ scanned: 0, removed: 0, skipped: 0, failures: 0, removedDirs: [] }),
    runtimes: {
      initialize: async () => undefined,
      shutdownAll: async () => undefined,
      stopIndexOwner: async () => undefined,
      prewarmRepo: async () => hang
    } as never
  });
  const daemon = new JavaLspHttpServer({ application, port: 0, reportError: () => undefined });
  const address = await daemon.start();
  t.after(async () => {
    release();
    await daemon.shutdown().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  });
  const health = await fetch(`http://${address.host}:${address.port}/readyz`);
  assert.equal(health.status, 200);
  assert.equal((await health.json() as { status?: string }).status, "ok");
});

test("HTTP daemon configuration rejects unsafe ports and non-loopback origins", async () => {
  assert.throws(() => new JavaLspHttpServer({ port: 65536 }), /Invalid HTTP daemon port/);
  assert.throws(
    () => new JavaLspHttpServer({ port: 0, allowedOrigins: ["https://evil.example"] }),
    /exact loopback origins/
  );
  assert.throws(
    () => new JavaLspHttpServer({ port: 0, allowedOrigins: ["http://127.0.0.1:1234/"] }),
    /exact loopback origins/
  );
});

test("an idle HTTP daemon remains ready across the retired stdio server idle TTL", async t => {
  const previousIdleTtl = process.env.JAVA_LSP_SERVER_IDLE_TTL_MS;
  process.env.JAVA_LSP_SERVER_IDLE_TTL_MS = "100";
  const fixture = await createApplicationFixture(t);
  const daemon = new JavaLspHttpServer({ application: fixture.application, port: 0, reportError: () => undefined });
  const address = await daemon.start();
  t.after(async () => {
    await daemon.shutdown().catch(() => undefined);
    if (previousIdleTtl === undefined) delete process.env.JAVA_LSP_SERVER_IDLE_TTL_MS;
    else process.env.JAVA_LSP_SERVER_IDLE_TTL_MS = previousIdleTtl;
  });

  await new Promise(resolve => setTimeout(resolve, 350));
  const health = await fetch(`${origin(address)}/healthz`);
  assert.equal(health.status, 200);
  assert.equal(daemon.state().state, "ready");
  assert.equal(daemon.application.state().state, "ready");
});

test("forced HTTP shutdown is bounded when a tool ignores request cancellation", async t => {
  const fixture = await createApplicationFixture(t);
  const application = fixture.application;
  const originalRunRequest = application.runRequest.bind(application);
  let entered!: () => void;
  let release!: () => void;
  const enteredPromise = new Promise<void>(resolve => { entered = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  application.runRequest = operation => originalRunRequest(async () => {
    entered();
    await held;
    return operation();
  });
  const daemon = new JavaLspHttpServer({ application, port: 0, reportError: () => undefined });
  const address = await daemon.start();
  const client = await connect(address, "forced-shutdown-client");
  t.after(async () => {
    release?.();
    await client.close().catch(() => undefined);
    await daemon.shutdown().catch(() => undefined);
  });

  const callFailure = assert.rejects(client.callTool({ name: "java_status", arguments: {} }));
  await enteredPromise;
  const startedAt = Date.now();
  await daemon.shutdown(20);
  assert.ok(Date.now() - startedAt < 1000, "forced daemon shutdown must not await a non-cooperative tool");
  assert.equal(daemon.state().state, "closed");
  assert.equal(application.state().state, "closed");
  await assert.rejects(() => fetch(`${origin(address)}/healthz`));
  await callFailure;

  release();
});

test("HTTP daemon signal boundary exits nonzero after a forced index-owner shutdown failure", { timeout: 5000 }, async () => {
  const moduleUrl = new URL("./http-server.js", import.meta.url).href;
  const script = `
    import { installDaemonSignalHandling } from ${JSON.stringify(moduleUrl)};
    installDaemonSignalHandling({
      shutdown: async () => { throw new Error("injected force-stop failure"); }
    }, { shutdownGraceMs: 0 });
    setInterval(() => undefined, 1000);
    process.kill(process.pid, "SIGTERM");
  `;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
    stdio: ["ignore", "ignore", "pipe"]
  });
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", chunk => { stderr += chunk; });
  const [code, signal] = await once(child, "exit") as [number | null, NodeJS.Signals | null];
  assert.equal(signal, null);
  assert.equal(code, 1);
  assert.match(stderr, /HTTP daemon shutdown failed/);
  assert.match(stderr, /forced exit after shutdown deadline/);
});

test("HTTP daemon signal boundary exits after a successful bounded shutdown even with a retained handle", { timeout: 5000 }, async () => {
  const moduleUrl = new URL("./http-server.js", import.meta.url).href;
  const script = `
    import { installDaemonSignalHandling } from ${JSON.stringify(moduleUrl)};
    installDaemonSignalHandling({
      shutdown: async () => undefined
    }, { shutdownGraceMs: 1000 });
    setInterval(() => undefined, 1000);
    process.kill(process.pid, "SIGTERM");
  `;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
    stdio: ["ignore", "ignore", "pipe"]
  });
  const [code, signal] = await once(child, "exit") as [number | null, NodeJS.Signals | null];
  assert.equal(signal, null);
  assert.equal(code, 0);
});

test("shutdown racing startup cannot leave a listening daemon", async t => {
  const fixture = await createApplicationFixture(t);
  let releaseCleanup!: () => void;
  const cleanupGate = new Promise<void>(resolve => { releaseCleanup = resolve; });
  const application = new JavaLspApplication({
    transportMode: "streamable_http",
    projectsConfigPath: path.join(fixture.root, "projects.json"),
    resolverOptions: { cwdFallback: "reject" },
    cacheJanitorIntervalMs: 0,
    cleanup: () => ({ scanned: 0, removed: 0, skipped: 0, failures: 0, removedDirs: [] })
  });
  // initialize() accepts a synchronous janitor, so delay the start at the application boundary.
  const originalInitialize = application.initialize.bind(application);
  application.initialize = async () => {
    await cleanupGate;
    return originalInitialize();
  };
  const daemon = new JavaLspHttpServer({ application, port: 0, reportError: () => undefined });
  const start = daemon.start();
  const shutdown = daemon.shutdown();
  releaseCleanup();
  const address = await start;
  await shutdown;
  assert.equal(daemon.state().state, "closed");
  assert.equal(application.state().state, "closed");
  await assert.rejects(() => fetch(`${origin(address)}/healthz`));
});

test("two HTTP clients share one static runtime per root and isolate linked worktrees", async t => {
  const fixtureBase = await mkdtemp(path.join(tmpdir(), "java-lsp-http-worktrees-"));
  const source = path.join(fixtureBase, "source");
  const firstRoot = path.join(fixtureBase, "worktree-one");
  const secondRoot = path.join(fixtureBase, "worktree-two");
  const cacheBase = path.join(fixtureBase, "cache");
  const ownershipBase = path.join(fixtureBase, "ownership");
  await mkdir(source, { recursive: true });
  git(source, "init", "-q");
  await mkdir(path.join(source, "src", "main", "java", "demo"), { recursive: true });
  await writeFile(path.join(source, "pom.xml"), "<project><properties><maven.compiler.release>17</maven.compiler.release></properties></project>\n");
  await writeFile(path.join(source, "src", "main", "java", "demo", "Demo.java"), "package demo; class Demo {}\n");
  git(source, "add", ".");
  git(source, "-c", "user.name=Codex Test", "-c", "user.email=codex@example.invalid", "commit", "-qm", "fixture");
  git(source, "worktree", "add", "-q", "-b", "http-worktree-one", firstRoot);
  git(source, "worktree", "add", "-q", "-b", "http-worktree-two", secondRoot);
  const previousCache = process.env.JAVA_LSP_CACHE_BASE;
  const previousOwnership = process.env.JAVA_LSP_OWNERSHIP_BASE;
  process.env.JAVA_LSP_CACHE_BASE = cacheBase;
  process.env.JAVA_LSP_OWNERSHIP_BASE = ownershipBase;
  const restoreFixtureEnvironment = async (): Promise<void> => {
    if (previousCache === undefined) delete process.env.JAVA_LSP_CACHE_BASE;
    else process.env.JAVA_LSP_CACHE_BASE = previousCache;
    if (previousOwnership === undefined) delete process.env.JAVA_LSP_OWNERSHIP_BASE;
    else process.env.JAVA_LSP_OWNERSHIP_BASE = previousOwnership;
    await rm(fixtureBase, { recursive: true, force: true });
  };

  const projectsConfigPath = path.join(fixtureBase, "projects.json");
  await writeFile(projectsConfigPath, JSON.stringify({
    aliases: [
      { id: "http-worktree-one", root: firstRoot, layoutProfile: "maven-reactor" },
      { id: "http-worktree-two", root: secondRoot, layoutProfile: "maven-reactor" }
    ]
  }));
  const application = new JavaLspApplication({
    transportMode: "streamable_http",
    projectsConfigPath,
    resolverOptions: { cwdFallback: "reject" },
    cacheJanitorIntervalMs: 0,
    // Use the NOT_READY static path to observe runtime creation without starting owner workers.
    index: false,
    cleanup: () => ({ scanned: 0, removed: 0, skipped: 0, failures: 0, removedDirs: [] })
  });
  const daemon = new JavaLspHttpServer({ application, port: 0, reportError: () => undefined });
  const address = await daemon.start();
  const firstClient = await connect(address, "same-root-one");
  const secondClient = await connect(address, "same-root-two");
  t.after(async () => {
    await Promise.allSettled([firstClient.close(), secondClient.close()]);
    await daemon.shutdown().catch(() => undefined);
    await restoreFixtureEnvironment();
  });

  const retired = await firstClient.callTool({
    name: "java_symbol", arguments: { repoRoot: firstRoot, operation: "references", file: "src/main/java/demo/Demo.java", line: 1, column: 20 }
  });
  assert.equal(retired.isError, true);
  assert.equal(retired._meta?.errorCode, "JDT_REMOVED");
  assert.equal(application.runtimes.activeRepos().length, 0);

  const staticQuery = (client: Client, repoRoot: string) => client.callTool({
    name: "java_symbol", arguments: { repoRoot, query: "Demo" }
  });
  const sameRoot = await Promise.all([staticQuery(firstClient, firstRoot), staticQuery(secondClient, firstRoot)]);
  for (const result of sameRoot) assert.equal(result._meta?.errorCode, "INDEX_PARTIAL");
  assert.equal(application.runtimes.activeRepos().length, 1);
  const otherRoot = await staticQuery(secondClient, secondRoot);
  assert.equal(otherRoot._meta?.errorCode, "INDEX_PARTIAL");

  const active = application.runtimes.activeRepos();
  assert.equal(active.length, 2);
  assert.notEqual(active[0]?.repoHash, active[1]?.repoHash);
  assert.notEqual(active[0]?.repoRoot, active[1]?.repoRoot);

  const control = await firstClient.callTool({
    name: "java_runtime", arguments: { action: "shutdown", repoRoot: firstRoot }
  });
  assert.equal(control._meta?.errorCode, "JDT_REMOVED");
  assert.equal(daemon.state().state, "ready");
  assert.equal(application.runtimes.activeRepos().length, 2);

  const status = await secondClient.callTool({
    name: "java_status", arguments: { repoRoot: secondRoot, start: true }
  });
  assert.equal(status.isError, undefined);
  assert.equal(toolJson(status).started, false);
});

test("HTTP java_status, /healthz, and /readyz surface active projects.json reload errors without leaking aliases or paths", async t => {
  const fixture = await createApplicationFixture(t);
  const projectsConfigPath = path.join(fixture.root, "projects.json");
  const secretAliasId = "secret-alias-name";
  const secretRoot = path.join(fixture.root, "secret-repo");
  await writeFile(projectsConfigPath, JSON.stringify({
    aliases: [{ id: secretAliasId, root: secretRoot, lspEnabled: false }]
  }));

  const originalError = console.error;
  const logged: string[] = [];
  console.error = (...args: unknown[]) => {
    logged.push(args.map(String).join(" "));
  };
  t.after(() => {
    console.error = originalError;
  });

  const daemon = new JavaLspHttpServer({
    application: fixture.application,
    port: 0,
    reportError: () => undefined
  });
  const address = await daemon.start();
  const client = await connect(address, "reload-error-client");
  t.after(async () => {
    await client.close().catch(() => undefined);
    await daemon.shutdown().catch(() => undefined);
  });

  // Healthy state omits reload error fields.
  const healthyStatus = toolJson(await client.callTool({ name: "java_status", arguments: {} }));
  assert.equal("registry" in healthyStatus, false);
  for (const endpoint of ["/healthz", "/readyz"]) {
    const response = await fetch(`${origin(address)}${endpoint}`);
    assert.equal(response.status, 200);
    const payload = await response.json() as Record<string, unknown>;
    assert.equal("configReloadError" in payload, false);
    assert.equal("lastReloadErrorAt" in payload, false);
  }

  // Trigger a post-startup schema error (Zod error message mentions "aliases" internally).
  await writeFile(projectsConfigPath, JSON.stringify({
    aliases: [{ id: secretAliasId, root: "relative/path", lspEnabled: false }]
  }));
  await fixture.application.registry.reloadIfChanged();
  assert.ok(logged.some(line => line.includes("failed to reload")));

  const degradedStatus = toolJson(await client.callTool({ name: "java_status", arguments: {} }));
  const registry = degradedStatus.registry as { lastReloadError?: string; lastReloadErrorAt?: string } | undefined;
  assert.ok(registry?.lastReloadError, "daemon java_status must report active lastReloadError");
  assert.ok(registry?.lastReloadErrorAt, "daemon java_status must report lastReloadErrorAt");

  for (const endpoint of ["/healthz", "/readyz"]) {
    const response = await fetch(`${origin(address)}${endpoint}`);
    assert.equal(response.status, 200, `${endpoint} must remain HTTP 200 while serving last-known-good`);
    const payload = await response.json() as Record<string, unknown>;
    const text = JSON.stringify(payload);
    assert.equal(payload.configReloadError, true, `${endpoint} must report configReloadError`);
    assert.equal(payload.lastReloadErrorAt, registry.lastReloadErrorAt, `${endpoint} must report lastReloadErrorAt`);
    assert.equal(text.includes(fixture.root), false, `${endpoint} must not expose local filesystem paths`);
    assert.equal(text.includes(secretAliasId), false, `${endpoint} must not expose raw alias names`);
    assert.equal(text.includes("aliases"), false, `${endpoint} must not expose aliases field`);
  }

  // Recovering projects.json clears the error fields across all status endpoints.
  await writeFile(projectsConfigPath, JSON.stringify({
    aliases: [{ id: secretAliasId, root: secretRoot, lspEnabled: false }]
  }));
  await fixture.application.registry.reloadIfChanged();

  const recoveredStatus = toolJson(await client.callTool({ name: "java_status", arguments: {} }));
  assert.equal("registry" in recoveredStatus, false);
  for (const endpoint of ["/healthz", "/readyz"]) {
    const response = await fetch(`${origin(address)}${endpoint}`);
    assert.equal(response.status, 200);
    const payload = await response.json() as Record<string, unknown>;
    assert.equal("configReloadError" in payload, false);
    assert.equal("lastReloadErrorAt" in payload, false);
  }
});

test("health endpoints omit worktreeIdle without opening owner and expose it when available", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "java-lsp-http-worktree-idle-"));
  const projectsConfigPath = path.join(root, "projects.json");
  await writeFile(projectsConfigPath, JSON.stringify({ aliases: [] }));
  t.after(() => rm(root, { recursive: true, force: true }));

  let ownerOpens = 0;
  const application = new JavaLspApplication({
    transportMode: "streamable_http",
    projectsConfigPath,
    resolverOptions: { cwdFallback: "reject" },
    cacheJanitorIntervalMs: 0,
    index: async () => {
      ownerOpens += 1;
      throw new Error("health probe must not open IndexOwner");
    },
    cleanup: () => ({ scanned: 0, removed: 0, skipped: 0, failures: 0, removedDirs: [] })
  });
  const daemon = new JavaLspHttpServer({
    application,
    port: 0,
    reportError: () => undefined
  });
  const address = await daemon.start();
  t.after(() => daemon.shutdown().catch(() => undefined));

  for (const endpoint of ["/healthz", "/readyz"]) {
    const response = await fetch(`${origin(address)}${endpoint}`);
    assert.equal(response.status, 200);
    const payload = await response.json() as Record<string, unknown>;
    assert.equal("worktreeIdle" in payload, false, `${endpoint} should omit worktreeIdle before owner open`);
  }
  assert.equal(ownerOpens, 0, "health probes must not trigger owner startup");

  const expectedWorktreeIdle = {
    mode: "observe" as const,
    idleMs: 120_000,
    lastSweep: [{ workspaceId: "ws-observe", outcome: "eligible" }]
  };
  t.mock.getter(application.runtimes, "worktreeIdleStatus", () => expectedWorktreeIdle);

  for (const endpoint of ["/healthz", "/readyz"]) {
    const response = await fetch(`${origin(address)}${endpoint}`);
    assert.equal(response.status, 200);
    const payload = await response.json() as { worktreeIdle?: unknown };
    assert.deepEqual(payload.worktreeIdle, expectedWorktreeIdle);
  }
  assert.equal(ownerOpens, 0);
});

async function createApplicationFixture(t: test.TestContext): Promise<{
  root: string;
  application: JavaLspApplication;
}> {
  const root = await mkdtemp(path.join(tmpdir(), "java-lsp-http-host-"));
  const projectsConfigPath = path.join(root, "projects.json");
  await writeFile(projectsConfigPath, JSON.stringify({ aliases: [] }));
  t.after(() => rm(root, { recursive: true, force: true }));
  return {
    root,
    application: new JavaLspApplication({
      transportMode: "streamable_http",
      projectsConfigPath,
      resolverOptions: { cwdFallback: "reject" },
      cacheJanitorIntervalMs: 0,
      cleanup: () => ({ scanned: 0, removed: 0, skipped: 0, failures: 0, removedDirs: [] })
    })
  };
}

async function connect(address: JavaLspHttpServerAddress, name: string): Promise<Client> {
  const client = new Client({ name, version: "0.1.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(address.url)));
  return client;
}

async function toolNames(client: Client): Promise<string[]> {
  return (await client.listTools()).tools.map(tool => tool.name).sort();
}

function toolText(result: unknown): string {
  const payload = result as { content?: Array<{ type?: string; text?: string }> };
  const content = payload.content?.[0];
  if (content?.type !== "text" || typeof content.text !== "string") {
    throw new Error("Expected one text tool result.");
  }
  return content.text;
}

function toolJson(result: unknown): Record<string, unknown> {
  const parsed = JSON.parse(toolText(result));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Expected a JSON object tool result.");
  }
  return parsed as Record<string, unknown>;
}

function origin(address: JavaLspHttpServerAddress): string {
  return `http://${address.host}:${address.port}`;
}

function statusWithHost(address: JavaLspHttpServerAddress, host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const request = httpRequest({
      host: address.host,
      port: address.port,
      path: "/healthz",
      headers: { host }
    }, response => {
      response.resume();
      response.once("end", () => resolve(response.statusCode || 0));
    });
    request.once("error", reject);
    request.end();
  });
}

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", args, { cwd, stdio: "ignore" });
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      const port = address && typeof address === "object" ? address.port : 0;
      probe.close(() => (port > 0 ? resolve(port) : reject(new Error("no free port"))));
    });
  });
}
