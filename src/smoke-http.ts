// input: One explicit loopback MCP URL and optional explicit repository root.
// output: Machine-readable HTTP initialize/tools/status smoke result.
// pos: Installer/doctor validation helper; never starts, stops, or registers a daemon.
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

type SmokeArguments = {
  url: URL;
  repoRoot?: string;
  projectId?: string;
  expectedBuildSha?: string;
  start: boolean;
  query?: string;
};

const expectedTools = [
  "java_diagnostics",
  "java_impact",
  "java_runtime",
  "java_status",
  "java_symbol"
];

const VALID_STATUS_STATES = new Set(["READY", "PREPARING", "NOT_STARTED", "UNAVAILABLE"]);

function assertServerStatus(result: unknown, expectRetirementNote: boolean, expectedBuildSha?: string): {
  server?: { transport?: string; buildSha?: string; state?: string };
} {
  const res = result as { isError?: boolean };
  if (res.isError) throw new Error(`java_status failed: ${toolText(result)}`);
  const payload = JSON.parse(toolText(result)) as {
    server?: { transport?: string; buildSha?: string; state?: string };
    note?: unknown;
  };
  if (payload.server?.transport !== "streamable_http") {
    throw new Error(`Unexpected MCP transport: ${payload.server?.transport ?? "missing"}`);
  }
  if (expectedBuildSha && payload.server?.buildSha !== expectedBuildSha) {
    throw new Error(`Unexpected daemon build SHA: ${payload.server?.buildSha ?? "missing"}`);
  }
  if (expectRetirementNote && !/permanently retired/.test(String(payload.note))) {
    throw new Error(`Expected selector-free java_status(start=true) retirement note: ${toolText(result)}`);
  }
  return payload;
}

function assertRepoStatus(result: unknown, start: boolean): void {
  const res = result as { isError?: boolean };
  if (res.isError) throw new Error(`repo-scoped java_status failed: ${toolText(result)}`);
  const payload = JSON.parse(toolText(result)) as {
    version?: unknown; state?: unknown; started?: unknown; lsp?: { reason?: unknown }; note?: unknown;
  };
  if (payload.version !== 3 || !VALID_STATUS_STATES.has(String(payload.state))) {
    throw new Error(`Expected repo-scoped java_status v3 state: ${toolText(result)}`);
  }
  if (start) {
    if (payload.started !== false || payload.lsp?.reason !== "JDT_REMOVED" || !/permanently retired/.test(String(payload.note))) {
      throw new Error(`Expected repo-scoped java_status(start=true) retirement metadata: ${toolText(result)}`);
    }
  } else if ("started" in payload || "lsp" in payload) {
    throw new Error(`Expected repo-scoped java_status(start=false) to omit legacy started/lsp: ${toolText(result)}`);
  }
}

async function main(): Promise<void> {
  const options = parseSmokeArguments(process.argv.slice(2));
  assertLoopbackUrl(options.url);
  const client = new Client({ name: "codex-java-lsp-http-smoke", version: "0.1.0" });
  const transport = new StreamableHTTPClientTransport(options.url);
  try {
    await client.connect(transport);
    const tools = (await client.listTools()).tools.map(tool => tool.name).sort();
    if (JSON.stringify(tools) !== JSON.stringify(expectedTools)) {
      throw new Error(`Unexpected HTTP MCP tool list: ${tools.join(", ")}`);
    }
    const payload = assertServerStatus(
      await client.callTool({ name: "java_status", arguments: {} }),
      false,
      options.expectedBuildSha
    );
    assertServerStatus(
      await client.callTool({ name: "java_status", arguments: { start: true } }),
      true,
      options.expectedBuildSha
    );
    const selector = options.repoRoot ? { repoRoot: options.repoRoot } :
      options.projectId ? { projectId: options.projectId } : undefined;
    if (selector) {
      assertRepoStatus(
        await client.callTool({ name: "java_status", arguments: { ...selector, start: options.start } }),
        options.start
      );
    }
    const retired = await client.callTool({
      name: "java_runtime",
      arguments: { ...(selector ?? { repoRoot: process.cwd() }), action: "shutdown" }
    });
    if (!retired.isError || retired._meta?.errorCode !== "JDT_REMOVED") {
      throw new Error(`java_runtime retirement smoke failed: ${toolText(retired)}`);
    }
    if (options.query) {
      await verifyStaticSmokeQuery(client, { ...selector, query: options.query });
    }
    process.stdout.write(`${JSON.stringify({
      ok: true,
      url: options.url.href,
      tools,
      buildSha: payload.server?.buildSha,
      state: payload.server?.state,
      repoScoped: Boolean(selector),
      started: false,
      retired: retired._meta.errorCode,
      ...(options.query ? { staticQuery: options.query } : {})
    })}\n`);
  } finally {
    await client.close().catch(() => undefined);
  }
}

const STATIC_QUERY_TIMEOUT_MS = 30_000;

/** A new smoke workspace can need more than one foreground preparation window. */
export async function verifyStaticSmokeQuery(client: Client, args: { repoRoot?: string; projectId?: string; query: string }): Promise<unknown> {
  const deadline = performance.now() + STATIC_QUERY_TIMEOUT_MS;
  const request = { name: "java_symbol", arguments: { ...args, searchMode: "exact" } };
  for (;;) {
    const timeout = Math.max(1, Math.ceil(deadline - performance.now()));
    const result = await client.callTool(request, undefined, { timeout });
    const text = toolText(result);
    if (!result.isError && (JSON.parse(text) as { exact?: unknown }).exact === "match") {
      return result.content;
    }
    const retryMs = result.isError ? staticSmokeRetryDelay(result._meta?.errorCode, text) : undefined;
    if (retryMs === undefined || retryMs >= deadline - performance.now()) {
      throw new Error(`Static query smoke failed: ${text}`);
    }
    await delay(retryMs);
    if (performance.now() >= deadline) throw new Error(`Static query smoke timed out: ${text}`);
  }
}

export function staticSmokeRetryDelay(code: unknown, text: string): number | undefined {
  if (code !== "INDEX_PARTIAL" && code !== "INDEX_NOT_READY") return undefined;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    // A malformed response has no safe retry advice.
    return undefined;
  }
  if (!value || typeof value !== "object" || !("retryable" in value) || value.retryable !== true
    || !("retryAfterMs" in value) || typeof value.retryAfterMs !== "number"
    || !Number.isSafeInteger(value.retryAfterMs) || value.retryAfterMs <= 0) return undefined;
  return value.retryAfterMs;
}

export function parseSmokeArguments(args: string[]): SmokeArguments {
  let urlValue: string | undefined;
  let repoRoot: string | undefined;
  let projectId: string | undefined;
  let expectedBuildSha: string | undefined;
  let start = false;
  let query: string | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const value = args[index];
    if (value === "--url") urlValue = requiredValue(args, ++index, value);
    else if (value === "--repo-root") repoRoot = requiredValue(args, ++index, value);
    else if (value === "--project-id") projectId = requiredValue(args, ++index, value);
    else if (value === "--expect-build") expectedBuildSha = requiredValue(args, ++index, value);
    else if (value === "--query") query = requiredValue(args, ++index, value);
    else if (value === "--start") start = true;
    else throw new Error(`Unknown argument: ${value}`);
  }
  if (!urlValue) throw new Error("--url is required.");
  if (repoRoot && projectId) throw new Error("--repo-root and --project-id are mutually exclusive.");
  if ((start || query) && !repoRoot && !projectId) throw new Error("--start and --query require a repository selector.");
  return { url: new URL(urlValue), repoRoot, projectId, expectedBuildSha, start, query };
}

function requiredValue(args: string[], index: number, option: string): string {
  const value = args[index];
  if (!value) throw new Error(`${option} requires a value.`);
  return value;
}

function assertLoopbackUrl(url: URL): void {
  if (url.protocol !== "http:"
    || !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)
    || url.pathname !== "/mcp"
    || url.search
    || url.hash
    || url.username
    || url.password) {
    throw new Error(`HTTP smoke only accepts an exact loopback /mcp URL: ${url.href}`);
  }
}

function toolText(result: unknown): string {
  const payload = result as { content?: Array<{ type?: string; text?: string }> };
  const content = payload.content?.[0];
  if (content?.type !== "text" || typeof content.text !== "string") {
    throw new Error("Expected one text MCP tool result.");
  }
  return content.text;
}

if (process.argv[1]?.endsWith("/smoke-http.js")) {
  main().catch(error => {
    console.error("[codex-java-lsp] HTTP smoke failed", error);
    process.exitCode = 1;
  });
}
