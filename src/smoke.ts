// input: Built MCP server artifact and an optional explicit repository selector.
// output: MCP tool inventory, retired requests and a static query over a private fixture.
// pos: Local stdio compatibility check through a dedicated owner on a throwaway cache.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { AliasRegistry } from "./alias-registry.js";
import { verifyStaticSmokeQuery } from "./smoke-http.js";

type OwnerDaemon = { relayEnv: Record<string, string>; stop(): Promise<void> };
type OwnerDaemonModule = { startOwnerDaemon(options: {
  serverJs: string;
  cacheRoot: string;
  env: NodeJS.ProcessEnv;
  ephemeralCache: boolean;
  projects?: { aliases: Array<{ id: string; root: string; pinned: false; layoutProfile?: string }>; defaults: Record<string, never> };
}): Promise<OwnerDaemon> };

const projectDir = path.resolve(import.meta.dirname, "..");
const expectedTools = ["java_diagnostics", "java_impact", "java_runtime", "java_status", "java_symbol"];
const VALID_STATUS_STATES = new Set(["READY", "PREPARING", "NOT_STARTED", "UNAVAILABLE"]);
const serverJs = path.join(projectDir, "dist", "server.js");

const { startOwnerDaemon } = await import(pathToFileURL(path.join(projectDir, "scripts", "owner-daemon.mjs")).href) as OwnerDaemonModule;
const fixture = mkdtempSync(path.join(os.tmpdir(), "java-lsp-stdio-smoke-"));
let owner: OwnerDaemon | undefined;
const client = new Client({ name: "codex-java-lsp-smoke", version: "0.1.0" });

try {
  const repoRoot = path.join(fixture, "repo");
  const sourceDir = path.join(repoRoot, "src/main/java");
  mkdirSync(sourceDir, { recursive: true });
  writeFileSync(path.join(sourceDir, "StaticSmoke.java"), "class StaticSmoke {}\n");
  const selectedRoot = process.env.JAVA_LSP_SMOKE_REPO_ROOT;
  const projectId = process.env.JAVA_LSP_SMOKE_PROJECT_ID;
  if (selectedRoot && projectId) throw new Error("Smoke repoRoot and projectId are mutually exclusive.");
  const projects: NonNullable<Parameters<OwnerDaemonModule["startOwnerDaemon"]>[0]["projects"]> = { aliases: [], defaults: {} };
  if (projectId) {
    const registry = new AliasRegistry();
    await registry.reloadIfChanged();
    const alias = registry.findById(projectId);
    if (!alias) throw new Error(`Unknown smoke project alias: ${projectId}`);
    projects.aliases.push({ id: alias.id, root: alias.root, layoutProfile: alias.layoutProfile, pinned: false });
  }
  owner = await startOwnerDaemon({ serverJs, cacheRoot: path.join(fixture, "cache"), env: process.env, ephemeralCache: true, projects });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [serverJs], cwd: repoRoot, env: owner.relayEnv, stderr: "inherit" }));

  const names = (await client.listTools()).tools.map(tool => tool.name).sort();
  if (JSON.stringify(names) !== JSON.stringify(expectedTools)) {
    throw new Error(`Unexpected tools: ${names.join(", ")}`);
  }

  const statusSelector = projectId ? { projectId } : { repoRoot: selectedRoot && selectedRoot !== "." ? selectedRoot : repoRoot };
  const status = await client.callTool({ name: "java_status", arguments: { ...statusSelector, start: false } });
  if (status.isError) {
    throw new Error(`java_status smoke failed: ${JSON.stringify(status.content)}`);
  }
  const statusPayload = toolPayload(status);
  if (statusPayload.version !== 3 || !VALID_STATUS_STATES.has(String(statusPayload.state))
    || "started" in statusPayload || "lsp" in statusPayload) {
    throw new Error(`java_status v3 smoke failed: ${JSON.stringify(status.content)}`);
  }
  const serverStart = await client.callTool({ name: "java_status", arguments: { start: true } });
  if (serverStart.isError) {
    throw new Error(`java_status selector-free start=true smoke failed: ${JSON.stringify(serverStart.content)}`);
  }
  const serverStartPayload = toolPayload(serverStart);
  if (!serverStartPayload.server || !/permanently retired/.test(String(serverStartPayload.note))) {
    throw new Error(`java_status selector-free start=true smoke failed: ${JSON.stringify(serverStart.content)}`);
  }
  const retiredStart = await client.callTool({ name: "java_status", arguments: { repoRoot, start: true } });
  if (retiredStart.isError) {
    throw new Error(`java_status start=true smoke failed: ${JSON.stringify(retiredStart.content)}`);
  }
  const startPayload = toolPayload(retiredStart);
  const startLsp = startPayload.lsp as { enabled?: unknown; reason?: unknown } | undefined;
  if (startPayload.version !== 3 || !VALID_STATUS_STATES.has(String(startPayload.state))
    || startPayload.started !== false || startLsp?.reason !== "JDT_REMOVED"
    || !/permanently retired/.test(String(startPayload.note))) {
    throw new Error(`java_status start=true smoke failed: ${JSON.stringify(retiredStart.content)}`);
  }
  const shutdown = await client.callTool({ name: "java_runtime", arguments: { repoRoot, action: "shutdown" } });
  if (!shutdown.isError || shutdown._meta?.errorCode !== "JDT_REMOVED") {
    throw new Error(`java_runtime retirement smoke failed: ${JSON.stringify(shutdown.content)}`);
  }
  const query = await verifyStaticSmokeQuery(client, { repoRoot, query: "StaticSmoke" });
  console.log(JSON.stringify({ tools: names, status: status.content, retiredStart: retiredStart.content, shutdown: shutdown._meta, query }, null, 2));
} finally {
  try { await client.close(); }
  finally {
    await owner?.stop();
    rmSync(fixture, { recursive: true, force: true });
  }
}

function toolPayload(result: Record<string, unknown>): Record<string, unknown> {
  const item = Array.isArray(result.content) ? result.content[0] : undefined;
  if (item?.type !== "text" || typeof item.text !== "string") {
    throw new Error("Expected text in MCP tool result.");
  }
  return JSON.parse(item.text);
}
