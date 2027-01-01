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
import { lspDisabledError, type RepoSelector } from "./repo-resolver.js";
import { JavaIntelligenceError, type JavaIntelligenceErrorCode } from "./runtime/intelligence-error.js";
import { IndexNotReadyError, withIndexReadiness } from "./runtime/index-readiness.js";
import type { RequestContext } from "./runtime/request-context.js";
import { diagnosticsSchema, javaDiagnostics } from "./tools/diagnostics.js";
import { JAVA_IMPACT_TOOL_DESCRIPTION, impactSchema, javaImpact } from "./tools/impact.js";
import { javaRuntime, runtimeSchemaFor, type RuntimeArgs } from "./tools/runtime.js";
import { isDiagnosticDetail, resolveDetail, type CanonicalDetail } from "./tools/shared.js";
import { javaStatus, javaStatusFromMemory, statusSchema, summarizeResourceStatus } from "./tools/status.js";
import { experimentalSymbolOpsFromEnvironment, javaSymbol, STATIC_QUERY_LIMIT_DESCRIPTION, symbolNeedsJdt, symbolSchemaFor } from "./tools/symbol.js";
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
const SYMBOL_DESCRIPTION_TAIL = "Live JDT: backend=jdt workspace query, operation=position for hover/definition/implementation or references for grouped hits. Use file/line/column or symbolId.";

/** java_symbol tools/list text: outline/evidence are described only when they are registered. */
export function javaSymbolDescription(experimentalOps: boolean): string {
  return SYMBOL_DESCRIPTION_HEAD + (experimentalOps ? SYMBOL_DESCRIPTION_EXPERIMENTAL : "") + SYMBOL_DESCRIPTION_TAIL;
}

/** java_runtime tools/list text: omits all=true on streamable_http where global shutdown is disallowed. */
export function javaRuntimeDescription(transportMode: McpTransportMode): string {
  return transportMode === "streamable_http"
    ? "action=restart: restart JDT LS (clearCache=true also clears cache). action=shutdown: stop JDT LS for the selected repo."
    : "action=restart: restart JDT LS (clearCache=true also clears cache). action=shutdown: stop JDT LS (all=true stops every active repo).";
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

  const registered: string[] = [];
  const toolHandlers = new Map<string, RegisteredToolHandler>();
  const track = (name: string): string => {
    registered.push(name);
    return name;
  };

  register(track("java_status"), {
    title: "Java Status",
    description: "Repo readiness. start=false reads memory only. On NOT_STARTED run the static query; follow retryAfterMs and nextAction during builds. start=true starts JDT LS.",
    inputSchema: statusSchema
  }, (args, signal) => javaStatusFor(args, signal));

  register(track("java_impact"), {
    title: "Java Impact",
    description: JAVA_IMPACT_TOOL_DESCRIPTION,
    // Omit legacy `anchorRole` and `verbosity` from tools/list properties while allowing them
    // through to readLegacyProfile / readLegacyAnchorRoles / readLegacyVerbosity in javaImpact.
    inputSchema: z.looseObject(impactSchema)
  }, (args, signal) => withContext(args, (context, request) => javaImpact(context, args, request), {
    observeStaticRead: true,
    mayStartLsp: args.semanticPolicy !== "fast",
    requireLspEnabled: args.semanticPolicy === "required",
    requestOptions: {
      mode: args.mode,
      semanticPolicy: args.semanticPolicy,
      deadlineMs: args.deadlineMs,
      deadlineSource: args.deadlineMs === undefined ? undefined : "explicit"
    },
    signal
  }));

  register(track("java_symbol"), {
    title: "Java Symbol",
    description: javaSymbolDescription(experimentalSymbolOps),
    inputSchema: symbolSchemaFor(experimentalSymbolOps)
  }, (args, signal) => {
    // T06: the JDT admission predicate is computed per request and must match
    // the handler's own route, or a static query would be rejected by the
    // outer policy (or worse, start JDT the handler never uses).
    const needsJdt = symbolNeedsJdt(args);
    return withContext(args, (context, request) => javaSymbol(context, args, request), {
      observeStaticRead: true,
      mayStartLsp: needsJdt,
      requireLspEnabled: needsJdt,
      requestOptions: {
        mode: "balanced",
        semanticPolicy: needsJdt ? "required" : "auto",
        deadlineMs: needsJdt ? args.semanticTimeoutMs : 15000
      },
      signal
    });
  });

  register(track("java_diagnostics"), {
    title: "Java Diagnostics",
    description: "JDT diagnostics by file.",
    inputSchema: diagnosticsSchema
  }, (args, signal) => withContext(args, (context, request) => javaDiagnostics(context, args, request), {
    mayStartLsp: true,
    requireLspEnabled: true,
    requestOptions: {
      mode: "balanced",
      semanticPolicy: "required",
      deadlineMs: Math.min(15000, Math.max(10000, args.waitMs + 5000))
    },
    signal
  }));

  register(track("java_runtime"), {
    title: "Java Runtime",
    description: javaRuntimeDescription(transportMode),
    // On streamable_http, omit `all` from tools/list properties while allowing legacy `all: true`
    // through to the defensive guard in runtimeFor.
    inputSchema: transportMode === "streamable_http" ? z.looseObject(runtimeSchemaFor(false)) : runtimeSchemaFor(true)
  }, (args, signal) => runtimeFor(args, signal));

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
        return daemonStatus(application, await application.runtimes.indexStatus(), detail);
      }
      await application.registry.reloadIfChanged();
      return stdioDaemonStatus(application, transportMode, detail);
    }
    if (!args.start) {
      // Contract §2.6: status without start reads memory only. It creates no runtime entry, starts no
      // workspace tracker, scans nothing and starts neither JDT nor a build.
      return application.runtimes.statusOnly(args, async state => ({ ...javaStatusFromMemory(state, args),
        ...(detail !== "compact" ? { resource: statusResources() } : {}),
        ...semanticAdmission(application) }), { signal });
    }
    function statusResources() {
      const resource = application.runtimes.resourceStatus();
      return isDiagnosticDetail(detail) ? resource : summarizeResourceStatus(resource);
    }
    const resourceView = statusResources();
    return withContext(args, async (context, request) => ({
      ...await javaStatus(context, args, request),
      ...(detail !== "compact" ? { resource: resourceView } : {}),
      ...semanticAdmission(application)
    }), {
      mayStartLsp: true,
      requestOptions: {
        mode: "balanced",
        semanticPolicy: "required",
        deadlineMs: 15000
      },
      signal
    });
  }

  async function runtimeFor(args: RuntimeArgs, signal?: AbortSignal): Promise<unknown> {
    if (args.action === "shutdown" && args.all) {
      noteTelemetryRequest({ scope: "daemon" });
      if (transportMode === "streamable_http") {
        throw new JavaIntelligenceError("INVALID_INPUT", "java_runtime(all=true) is not available on the shared daemon; select one worktree.");
      }
      const activeRepos = application.runtimes.activeRepos();
      await application.runtimes.stopAllSessions(signal);
      return { stoppedRepos: activeRepos };
    }
    return withContext(args, context => javaRuntime(context, args), {
      control: true,
      mayStartLsp: args.action === "restart",
      requireLspEnabled: args.action === "restart",
      signal
    });
  }

  async function withContext<T>(
    args: RepoSelector,
    handler: (context: ManagedToolContext, request: RequestContext) => Promise<T>,
    contextOptions: {
      mayStartLsp?: boolean;
      requireLspEnabled?: boolean;
      control?: boolean;
      observeStaticRead?: boolean;
      requestOptions?: RequestOptionsInput;
      signal?: AbortSignal;
    } = {}
  ): Promise<T> {
    const route = contextOptions.control ? "withControl" : contextOptions.mayStartLsp ? "withQuery" : "withContext";
    return application.runtimes[route](args, async (context, request) => {
      if (contextOptions.requireLspEnabled && !context.lsp.enabled) {
        throw lspDisabledError(context.lsp);
      }
      return withIndexReadiness(context, () => handler(context, request));
    }, { mayStartLsp: contextOptions.mayStartLsp, observeStaticRead: contextOptions.observeStaticRead,
      requestOptions: contextOptions.requestOptions, signal: contextOptions.signal });
  }

  function register<T extends z.ZodRawShape>(
    name: string,
    config: { title: string; description: string; inputSchema: T | z.ZodObject<T> },
    handler: (args: z.infer<z.ZodObject<T>>, signal?: AbortSignal) => Promise<unknown>
  ): void {
    const callback = async (args: unknown, extra: { signal?: AbortSignal }): Promise<ToolResult> => {
      const operation = application.runRequest(() => withTelemetryRequestScope(async () => {
        const started = performance.now();
        try {
          // The signal reaches the request view: cancelling stops its waits and kills its query worker.
          const value = await handler(args as z.infer<z.ZodObject<T>>, extra.signal);
          const elapsedMs = performance.now() - started;
          const result = jsonResult(value);
          recordToolInvocation({
            tool: name,
            args,
            value,
            elapsedMs,
            error: false
          });
          return result;
        } catch (error) {
          recordToolInvocation({
            tool: name,
            args,
            value: undefined,
            elapsedMs: performance.now() - started,
            error: true,
            failure: error
          });
          logToolFailure(name, error);
          throw error;
        }
      }));
      void operation.catch(() => undefined);
      try {
        return await raceRequestAbort(operation, extra.signal);
      } catch (error) {
        return errorResult(error);
      }
    };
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

/** Static/semantic admission (contract §2.1), kept apart from index freshness and coverage. */
function semanticAdmission(application: JavaLspApplication): { semantic?: ReturnType<JavaLspApplication["runtimes"]["semanticStatus"]> } {
  const semantic = application.runtimes.semanticStatus?.();
  return semantic ? { semantic } : {};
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
        runtimeCount: resource.activeRepos,
        activeJdtlsCount: resource.activeJdtlsPids.length
      },
      ...semanticAdmission(application),
      index: index && ("unavailable" in index ? index : {
        workspaceCount: index.workspaces.length,
        builders: index.scheduler.builders,
        queued: index.scheduler.queued
      })
    };
  }
  const build = readRuntimeBuild();
  const server = {
    name: "codex-java-lsp",
    transport: "streamable_http",
    state: state.state,
    uptimeMs: state.uptimeMs,
    activeRequests: state.activeRequests,
    runtimeCount: resource.activeRepos,
    activeJdtlsCount: resource.activeJdtlsPids.length,
    buildSha: build.gitSha
  };
  if (isDiagnosticDetail(detail)) {
    return {
      server,
      resource,
      runtimeBuild: build,
      ...semanticAdmission(application),
      index
    };
  }
  return {
    server,
    resource: {
      maxActiveRepos: resource.maxActiveRepos,
      idleTtlMs: resource.idleTtlMs,
      importConcurrency: resource.importConcurrency,
      workspaceRetainedOnShutdown: resource.workspaceRetainedOnShutdown
    },
    ...semanticAdmission(application),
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
