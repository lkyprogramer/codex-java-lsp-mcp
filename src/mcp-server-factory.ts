// input: One shared JavaLspApplication and transport policy.
// output: A fresh MCP protocol server exposing the public read-only Java tools.
// pos: Protocol-instance factory; never owns or closes the shared application lifecycle.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CallToolRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { JavaLspApplication } from "./application.js";
import { readRuntimeBuild } from "./build-info.js";
import type { ManagedToolContext } from "./repo-runtime-manager.js";
import type { RequestOptionsInput } from "./runtime/request-context.js";
import type { RepoSelector } from "./repo-resolver.js";
import { JavaIntelligenceError, type JavaIntelligenceErrorCode } from "./runtime/intelligence-error.js";
import { IndexNotReadyError, withIndexReadiness } from "./runtime/index-readiness.js";
import type { RequestContext } from "./runtime/request-context.js";
import { diagnosticsSchema, javaDiagnostics } from "./tools/diagnostics.js";
import { JAVA_IMPACT_TOOL_DESCRIPTION, impactSchema, prepareJavaImpact } from "./tools/impact.js";
import { javaRuntime, runtimeSchemaFor, type RuntimeArgs } from "./tools/runtime.js";
import { isDiagnosticDetail, resolveDetail, type CanonicalDetail } from "./tools/shared.js";
import { javaStatusFromMemory, statusSchema, summarizeResourceStatus } from "./tools/status.js";
import { experimentalSymbolOpsFromEnvironment, prepareJavaSymbol, STATIC_QUERY_LIMIT_DESCRIPTION, symbolSchemaFor } from "./tools/symbol.js";
import { logToolFailure } from "./log.js";
import { noteTelemetryRequest, recordToolInvocation, withTelemetryRequestScope } from "./telemetry/impact-telemetry.js";

export type McpTransportMode = "stdio" | "streamable_http";

/** Public MCP tool surface. java_impact is the current compact chain. The legacy java_context handler was removed in M3 T12 (single main line). */
export const PUBLIC_JAVA_TOOLS = [
  "java_status",
  "java_impact",
  "java_symbol",
  "java_diagnostics",
  "java_runtime"
] as const;

export type PublicJavaTool = (typeof PUBLIC_JAVA_TOOLS)[number];

export type McpServerFactoryOptions = {
  transportMode: McpTransportMode;
  /** java_symbol operation=outline|evidence; defaults to JAVA_LSP_EXPERIMENTAL_SYMBOL_OPS=1 in the owner's env. */
  experimentalSymbolOps: boolean;
};

const SYMBOL_DESCRIPTION_HEAD = "operation=query: static discovery over the on-disk index. " + STATIC_QUERY_LIMIT_DESCRIPTION + ". Use code words, terms, module/sourceSet, or Owner#method(Type,...). searchMode=exact excludes fuzzy/table fallback. preview=head|window|none. detail=compact keeps symbolId for follow-ups, locate omits IDs. Both use v2: fileIndex indexes files from zero; same-file evidence inherits path/hash. PARTIAL or NOT_READY cannot prove absence. ";
const SYMBOL_DESCRIPTION_EXPERIMENTAL = "operation=evidence (explicit): hash-verified source units for a located Java type/method (file/line/column or symbolId): its declaration (whole method, or head plus a window around the line when large) and linked MyBatis XML, max 8 units/80 lines/16000 bytes; complete describes a source unit, not task coverage; no JDT. operation=outline: file (+ optional nearLine, limit 1..20 default 8) returns type/constructor/method/field declarations with public identities, line ranges and compact signatures. Selects nearest to nearLine, then returns in source order. detail=diagnostic adds preparation time and omission counts; no JDT. ";
const SYMBOL_DESCRIPTION_TAIL = "backend=jdt and operations position and references are retired. Use java_impact for static candidates.";

/** java_symbol tools/list text: outline/evidence are described only when they are registered. */
export function javaSymbolDescription(experimentalOps: boolean): string {
  return SYMBOL_DESCRIPTION_HEAD + (experimentalOps ? SYMBOL_DESCRIPTION_EXPERIMENTAL : "") + SYMBOL_DESCRIPTION_TAIL;
}

/** java_runtime tools/list text: omits all=true on streamable_http where global shutdown is disallowed. */
export function javaRuntimeDescription(transportMode: McpTransportMode): string {
  return transportMode === "streamable_http"
    ? "Legacy restart, shutdown and clearCache controls are retired."
    : "Legacy restart, shutdown (including all=true) and clearCache controls are retired.";
}

type ToolResult = {
  content: Array<{ type: "text"; text: string }>;
  isError?: boolean;
  // Machine-readable failure code; clients that do not know it ignore _meta.
  _meta?: { errorCode: JavaIntelligenceErrorCode };
};

export function createMcpServer(
  application: JavaLspApplication,
  options: Partial<McpServerFactoryOptions> = {}
): McpServer {
  const transportMode = options.transportMode ?? application.transportMode;
  const experimentalSymbolOps = options.experimentalSymbolOps ?? experimentalSymbolOpsFromEnvironment();
  if (transportMode !== application.transportMode) {
    throw new Error(`MCP transport (${transportMode}) does not match application ownership mode (${application.transportMode}).`);
  }
  if (transportMode === "streamable_http" && application.resolver.cwdFallbackPolicy() !== "reject") {
    throw new Error("Streamable HTTP requires a RepoResolver with cwdFallback=reject.");
  }
  const server = new McpServer({
    name: "codex-java-lsp",
    version: "0.1.0"
  }, {
    instructions: "Use repoRoot directly. On NOT_STARTED run the static query; on retryable INDEX_NOT_READY follow retryAfterMs and nextAction. For incoming callers verify owner type, call expressions, receiver and overload via rg. For config use rg --files and follow classpath: within the module."
  });

  const { gitSha } = readRuntimeBuild();
  const registered: string[] = [];
  const toolHandlers = new Map<string, RegisteredToolHandler>();
  const track = (name: string): string => {
    registered.push(name);
    return name;
  };

  register(track("java_status"), {
    title: "Java Status",
    description: "Repo readiness. start=false reads memory only. On NOT_STARTED run the static query; follow retryAfterMs and nextAction during builds. start=true reports permanent JDT retirement.",
    inputSchema: statusSchema
  }, (args, signal) => javaStatusFor(args, signal));

  register(track("java_impact"), {
    title: "Java Impact",
    description: JAVA_IMPACT_TOOL_DESCRIPTION,
    // Omit legacy `anchorRole` and `verbosity` from tools/list properties while allowing them
    // through to readLegacyProfile / readLegacyAnchorRoles / readLegacyVerbosity in javaImpact.
    inputSchema: z.looseObject(impactSchema)
  }, async (args, signal) => {
    const handler = await validateRetiredSelector(args, () => prepareJavaImpact(args));
    return withContext(args, handler, {
      requestOptions: {
        mode: args.mode,
        semanticPolicy: args.semanticPolicy,
        deadlineMs: args.deadlineMs,
        deadlineSource: args.deadlineMs === undefined ? undefined : "explicit"
      },
      signal
    });
  });

  register(track("java_symbol"), {
    title: "Java Symbol",
    description: javaSymbolDescription(experimentalSymbolOps),
    inputSchema: symbolSchemaFor(experimentalSymbolOps)
  }, async (args, signal) => {
    const handler = await validateRetiredSelector(args, () => prepareJavaSymbol(args));
    return withContext(args, handler, {
      requestOptions: { mode: "balanced", semanticPolicy: "auto", deadlineMs: 15000 },
      signal
    });
  });

  register(track("java_diagnostics"), {
    title: "Java Diagnostics",
    description: "JDT diagnostics are retired. Use your project's build for compiler diagnostics.",
    inputSchema: diagnosticsSchema
  }, async args => {
    await application.resolver.validateSelector(args);
    return javaDiagnostics();
  });

  register(track("java_runtime"), {
    title: "Java Runtime",
    description: javaRuntimeDescription(transportMode),
    // On streamable_http, omit `all` from tools/list properties while allowing legacy `all: true`
    // through to the defensive guard in runtimeFor.
    inputSchema: transportMode === "streamable_http" ? z.looseObject(runtimeSchemaFor(false)) : runtimeSchemaFor(true)
  }, async args => runtimeFor(args));

  if (registered.join("\0") !== PUBLIC_JAVA_TOOLS.join("\0")) {
    throw new Error(`MCP registration drifted from PUBLIC_JAVA_TOOLS: ${registered.join(",")}`);
  }
  installValidatedCallToolHandler(server, toolHandlers);
  return server;

  async function javaStatusFor(args: z.infer<z.ZodObject<typeof statusSchema>>, signal?: AbortSignal): Promise<unknown> {
    const detail = resolveDetail(args.detail);
    const hasSelector = Boolean(args.projectId || args.repoRoot || args.file);
    if (!hasSelector && !args.start) {
      noteTelemetryRequest({ scope: "daemon" });
      if (transportMode === "streamable_http") {
        return daemonStatus(application, await application.runtimes.indexStatus(), gitSha, detail);
      }
      return stdioDaemonStatus(application, transportMode, detail);
    }
    return application.runtimes.statusOnly(args, async state => ({
      ...javaStatusFromMemory(state, args),
      ...(detail !== "compact" ? { resource: statusResources() } : {})
    }), { deadlineMs: args.start ? 15_000 : undefined, signal });

    function statusResources() {
      const resource = application.runtimes.resourceStatus();
      return isDiagnosticDetail(detail) ? resource : summarizeResourceStatus(resource);
    }
  }

  async function runtimeFor(args: RuntimeArgs): Promise<never> {
    if (args.all !== undefined && typeof args.all !== "boolean") {
      throw new JavaIntelligenceError("INVALID_INPUT", "java_runtime all must be a boolean.");
    }
    if (args.all) {
      noteTelemetryRequest({ scope: "daemon" });
      if (transportMode === "streamable_http") {
        throw new JavaIntelligenceError("INVALID_INPUT", "java_runtime(all=true) is not available on the shared daemon; select one worktree.");
      }
    } else {
      await application.resolver.validateSelector(args);
    }
    return javaRuntime();
  }

  async function validateRetiredSelector<T>(args: RepoSelector, prepare: () => T): Promise<T> {
    try {
      return prepare();
    } catch (error) {
      if (error instanceof JavaIntelligenceError && error.code === "JDT_REMOVED") {
        await application.resolver.validateSelector(args);
      }
      throw error;
    }
  }

  async function withContext<T>(
    args: RepoSelector,
    handler: (context: ManagedToolContext, request: RequestContext) => Promise<T>,
    options: { requestOptions: RequestOptionsInput; signal?: AbortSignal }
  ): Promise<T> {
    return application.runtimes.withContext(args,
      (context, request) => withIndexReadiness(context, () => handler(context, request)),
      { ...options, observeStaticRead: true });
  }

  function register<T extends z.ZodRawShape>(
    name: string,
    config: { title: string; description: string; inputSchema: T | z.ZodObject<T> },
    handler: (args: z.infer<z.ZodObject<T>>, signal?: AbortSignal) => Promise<unknown>
  ): void {
    const callback = (args: unknown, extra: { signal?: AbortSignal }): Promise<ToolResult> =>
      withTelemetryRequestScope(async () => {
        const started = performance.now();
        try {
          // Drain tracks the underlying work. Telemetry ends when the caller receives a result or cancellation.
          const operation = application.runRequest(() => handler(args as z.infer<z.ZodObject<T>>, extra.signal));
          void operation.catch(() => undefined);
          const value = await raceRequestAbort(operation, extra.signal);
          const endedAt = performance.now();
          const result = jsonResult(value);
          recordToolInvocation({
            tool: name,
            args,
            value,
            endedAt,
            elapsedMs: endedAt - started,
            error: false
          });
          return result;
        } catch (error) {
          const endedAt = performance.now();
          recordToolInvocation({
            tool: name,
            args,
            value: undefined,
            endedAt,
            elapsedMs: endedAt - started,
            error: true,
            failure: error
          });
          logToolFailure(name, error);
          return errorResult(error);
        }
      });
    server.registerTool(name, config as any, callback as any);
    const schema = config.inputSchema instanceof z.ZodObject ? config.inputSchema : z.object(config.inputSchema);
    toolHandlers.set(name, { schema, callback });
  }
}

type RegisteredToolHandler = {
  schema: z.ZodObject<z.ZodRawShape>;
  callback: (args: unknown, extra: { signal?: AbortSignal }) => Promise<ToolResult>;
};

function installValidatedCallToolHandler(
  server: McpServer,
  toolHandlers: ReadonlyMap<string, RegisteredToolHandler>
): void {
  server.server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const toolName = request.params.name;
    const tool = toolHandlers.get(toolName);
    if (!tool) {
      return errorResult(new JavaIntelligenceError("INVALID_INPUT", `Tool ${toolName} not found`));
    }
    const parsed = await tool.schema.safeParseAsync(request.params.arguments ?? {});
    if (!parsed.success) {
      const detail = parsed.error.issues.map(issue => `${issue.path.join(".") || "input"}: ${issue.message}`).join("; ");
      return errorResult(new JavaIntelligenceError("INVALID_INPUT", `Input validation error: Invalid arguments for tool ${toolName}: ${detail}`));
    }
    return tool.callback(parsed.data, { signal: extra.signal });
  });
}

function raceRequestAbort<T>(operation: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return operation;
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(new JavaIntelligenceError("CANCELLED", "MCP request was cancelled."));
    if (signal.aborted) {
      abort();
      return;
    }
    signal.addEventListener("abort", abort, { once: true });
    operation.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

function stdioDaemonStatus(
  application: JavaLspApplication,
  transportMode: McpTransportMode,
  detail: CanonicalDetail
): Record<string, unknown> {
  const aliases = application.registry.aliases();
  const activeRepos = application.runtimes.activeRepos();
  const server = {
    name: "codex-java-lsp",
    transport: transportMode,
    activeRepos: activeRepos.length
  };
  if (detail === "compact") {
    return {
      version: 2,
      server,
      aliasCount: aliases.length
    };
  }
  const resource = application.runtimes.resourceStatus();
  if (isDiagnosticDetail(detail)) {
    return {
      server,
      resource,
      runtimeBuild: readRuntimeBuild(),
      aliases,
      activeRepos
    };
  }
  return {
    server,
    resource: summarizeResourceStatus(resource),
    aliases,
    activeRepos
  };
}

function daemonStatus(
  application: JavaLspApplication,
  index: Awaited<ReturnType<JavaLspApplication["runtimes"]["indexStatus"]>>,
  buildSha: string,
  detail: CanonicalDetail
): Record<string, unknown> {
  const state = application.state();
  const resource = application.runtimes.resourceStatus();
  if (detail === "compact") {
    return {
      version: 2,
      server: {
        name: "codex-java-lsp",
        transport: "streamable_http",
        state: state.state,
        runtimeCount: resource.activeRepos
      },
      index: index && ("unavailable" in index ? index : {
        workspaceCount: index.workspaces.length,
        builders: index.scheduler.builders,
        queued: index.scheduler.queued
      })
    };
  }
  const server = {
    name: "codex-java-lsp",
    transport: "streamable_http",
    state: state.state,
    uptimeMs: state.uptimeMs,
    activeRequests: state.activeRequests,
    runtimeCount: resource.activeRepos,
    buildSha
  };
  if (isDiagnosticDetail(detail)) {
    return {
      server,
      resource,
      runtimeBuild: readRuntimeBuild(),
      index
    };
  }
  return {
    server,
    resource: summarizeResourceStatus(resource),
    index: index && ("unavailable" in index ? index : {
      workspaces: index.workspaces.map(workspace => ({ canonicalRoot: workspace.canonicalRoot, view: workspace.view, snapshotId: workspace.snapshotId,
        rounds: workspace.rounds, roundInFlight: workspace.roundInFlight })),
      builders: index.scheduler.builders,
      queued: index.scheduler.queued,
      queryWorkers: index.pool.workers,
      queryCounters: index.poolCounters
    })
  };
}

function jsonResult(value: unknown): ToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(value) }]
  };
}

function errorResult(error: unknown): ToolResult {
  const message = error instanceof IndexNotReadyError ? JSON.stringify(error.recovery) : error instanceof Error ? error.message : String(error);
  return {
    isError: true,
    content: [{ type: "text", text: message }],
    // Not structuredContent: some clients show that instead of the text.
    ...(error instanceof JavaIntelligenceError ? { _meta: { errorCode: error.code } } : {})
  };
}
