// input: java_symbol query, outline, evidence or legacy semantic request.
// output: Static symbol discovery and source evidence, or a retired operation error.
// pos: Public symbol tool.
import { z } from "zod";
import { JAVA_LAYOUT_SOURCE_SETS } from "../layout-probe.js";
import { JavaIntelligenceError, rethrowIfTerminal } from "../runtime/intelligence-error.js";
import { DISCOVERY_DEFAULT_LIMIT, DISCOVERY_MAX_LIMIT, runStaticDiscovery, type DiscoveryResult } from "../discovery/query.js";
import { runEvidenceUnit, type EvidenceUnitResult } from "../discovery/evidence-unit.js";
import { OUTLINE_DEFAULT_LIMIT, OUTLINE_MAX_LIMIT, OUTLINE_WIRE_MAX_BYTES, fitOutlineWire, requireOutlineLimit, requireOutlineNearLine, runOutline,
  type OutlineDiagnostic, type OutlineInternalResult, type PublicOutlineEntry } from "../discovery/outline.js";
import type { JavaIndexClientApi } from "../java-index/java-index-client-api.js";
import type { DeadlineBudget } from "../runtime/deadline-budget.js";
import type { RequestContext } from "../runtime/request-context.js";
import { declarationStability, formatSymbolId, type DeclarationIdentity } from "../java-index/symbol-identity.js";
import type { ToolContext } from "./context.js";
import { isSymbolIdLike, locateSymbol } from "./symbol-target.js";
import { CANONICAL_DETAIL_VALUES, isDiagnosticDetail, type ResponseDetail } from "./shared.js";

// Accept the old schema ceiling for retired requests while discovery validates its own smaller limit.
export const SYMBOL_LIMIT_MAX = 300;
export const STATIC_QUERY_LIMIT_DESCRIPTION =
  `limit 1..${DISCOVERY_MAX_LIMIT} (default ${DISCOVERY_DEFAULT_LIMIT}; larger is rejected; selectionLimited=true means more matched)`;
const SYMBOL_QUERY_EXAMPLE =
  'Example: {"operation":"query","query":"OrderService#create"} or {"operation":"query","query":"OrderService","module":"order"}.';
const SYMBOL_EVIDENCE_EXAMPLE =
  'Example: {"operation":"evidence","file":"src/main/java/com/example/OrderService.java","line":12,"column":15} or {"operation":"evidence","symbolId":"jsym:mac1:..."}.';

export const symbolSchema = {
  projectId: z.string().min(1).optional(),
  repoRoot: z.string().min(1).optional(),
  operation: z.enum(["query", "position", "references", "evidence", "outline"]).optional()
    .describe("Defaults to query when query is provided. Position and references are retired."),
  query: z.string().min(1).max(512).refine(value => value.trim().length > 0, "discovery query must be 1..512 code units").optional(),
  symbolId: z.string().min(1).max(4096).optional()
    .describe("A declaration.symbolId from an earlier query for operation=evidence or a legacy request."),
  file: z.string().optional(),
  line: z.number().int().positive().optional(),
  nearLine: z.number().int().positive().optional()
    .describe(`operation=outline: prefer declarations containing or nearest this 1-based line (limit 1..${OUTLINE_MAX_LIMIT}, default ${OUTLINE_DEFAULT_LIMIT}).`),
  column: z.number().int().positive().optional(),
  limit: z.number().int().positive().max(SYMBOL_LIMIT_MAX).optional()
    .describe(`1..${DISCOVERY_MAX_LIMIT} for static query/outline (default ${DISCOVERY_DEFAULT_LIMIT}); 1..${SYMBOL_LIMIT_MAX} accepted for legacy requests.`),
  semanticTimeoutMs: z.number().int().positive().max(10000).default(3000),
  includeDeclaration: z.boolean().default(false),
  positionsPerFile: z.number().int().positive().max(20).default(3),
  module: z.string().min(1).optional(),
  layer: z.string().min(1).optional(),
  sourceSet: z.enum(JAVA_LAYOUT_SOURCE_SETS).optional(),
  backend: z.enum(["static", "jdt"]).optional().describe("Static is the default. The JDT backend is retired."),
  searchMode: z.enum(["auto", "exact", "text"]).optional(),
  terms: z.array(z.string().min(1).max(64).refine(value => value.trim().length > 0, "discovery terms must be non-empty strings")).max(6).optional(),
  // Static query previews: head (default, short declaration heads under a
  // small per-request cap), window (12-line windows) or none (locators only).
  preview: z.enum(["none", "head", "window"]).optional(),
  detail: z.enum([...CANONICAL_DETAIL_VALUES, "locate"]).optional()
    .describe("compact (v2+symbolId on static query), summary (default), diagnostic, locate (static query v2).")
};

/** Owner env switch for operation=outline and operation=evidence (java-evidence-unit/v2); off by default. */
export const EXPERIMENTAL_SYMBOL_OPS_ENV = "JAVA_LSP_EXPERIMENTAL_SYMBOL_OPS";
export function experimentalSymbolOpsFromEnvironment(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[EXPERIMENTAL_SYMBOL_OPS_ENV] === "1";
}

/**
 * Advertised tools/list input schema for java_symbol.
 * Default mode advertises only active query parameters; experimental mode adds outline/evidence and
 * their active fields. Retired JDT fields are omitted from tools/list in both modes.
 */
export function symbolAdvertisedSchemaFor(experimentalOps: boolean): z.ZodRawShape {
  const base = {
    projectId: symbolSchema.projectId,
    repoRoot: symbolSchema.repoRoot,
    operation: experimentalOps
      ? z.enum(["query", "evidence", "outline"]).optional().describe("Defaults to query when query is provided.")
      : z.enum(["query"]).optional().describe("Defaults to query."),
    query: symbolSchema.query,
    limit: z.number().int().positive().max(DISCOVERY_MAX_LIMIT).optional()
      .describe(experimentalOps
        ? `1..${DISCOVERY_MAX_LIMIT} for static query/outline (default ${DISCOVERY_DEFAULT_LIMIT}).`
        : `1..${DISCOVERY_MAX_LIMIT} for static query (default ${DISCOVERY_DEFAULT_LIMIT}).`),
    module: symbolSchema.module,
    sourceSet: symbolSchema.sourceSet,
    searchMode: symbolSchema.searchMode,
    terms: symbolSchema.terms,
    preview: symbolSchema.preview,
    detail: symbolSchema.detail
  };
  if (!experimentalOps) return base;
  return {
    ...base,
    symbolId: z.string().min(1).max(4096).optional()
      .describe("A declaration.symbolId from an earlier query for operation=evidence."),
    file: symbolSchema.file,
    line: symbolSchema.line,
    nearLine: symbolSchema.nearLine,
    column: symbolSchema.column
  };
}

const defaultCallSymbolSchema = z.object({
  projectId: symbolSchema.projectId,
  repoRoot: symbolSchema.repoRoot,
  operation: z.enum(["query", "position", "references"]).optional(),
  query: symbolSchema.query,
  symbolId: symbolSchema.symbolId,
  file: symbolSchema.file,
  line: symbolSchema.line,
  column: symbolSchema.column,
  limit: symbolSchema.limit,
  semanticTimeoutMs: symbolSchema.semanticTimeoutMs,
  includeDeclaration: symbolSchema.includeDeclaration,
  positionsPerFile: symbolSchema.positionsPerFile,
  module: symbolSchema.module,
  layer: symbolSchema.layer,
  sourceSet: symbolSchema.sourceSet,
  backend: symbolSchema.backend,
  searchMode: symbolSchema.searchMode,
  terms: symbolSchema.terms,
  preview: symbolSchema.preview,
  detail: symbolSchema.detail
});

const experimentalCallSymbolSchema = z.object(symbolSchema);

/**
 * Call-time validation schema for java_symbol. With the switch off (default) outline/evidence are
 * not in the operation enum and nearLine is not a field, so hidden experimental operations fail
 * input validation before the handler while legacy JDT calls still reach retirement handlers.
 */
export function symbolCallSchemaFor(experimentalOps: boolean): typeof experimentalCallSymbolSchema | typeof defaultCallSymbolSchema {
  return experimentalOps ? experimentalCallSymbolSchema : defaultCallSymbolSchema;
}

type SymbolArgs = z.infer<z.ZodObject<typeof symbolSchema>>;
type SymbolRequest = Pick<RequestContext, "budget"> & Partial<Pick<RequestContext, "negativeLookupAllowed">>;

/** Resolve and validate the route before the runtime manager can start preparing an index. */
export function prepareJavaSymbol(
  args: SymbolArgs,
  options: { experimentalSymbolOps?: boolean } = {}
): (context: ToolContext, request?: SymbolRequest) => Promise<unknown> {
  const experimentalSymbolOps = options.experimentalSymbolOps ?? false;
  const operation = args.operation ?? (args.query ? "query" : "position");
  if (args.detail === "locate" && (operation !== "query" || args.backend === "jdt")) {
    throw new JavaIntelligenceError("INVALID_INPUT", 'detail=locate is only supported for static operation=query; use detail="compact", "summary", or "diagnostic" instead.');
  }
  if (operation === "outline") {
    const outline = validateOutlineArgs(args);
    if (args.backend === "jdt") throw retiredSymbolRequest();
    return (context, request) => javaSymbolOutline(context, outline, request);
  }
  if (args.nearLine !== undefined) {
    throw new JavaIntelligenceError("INVALID_INPUT", "nearLine belongs to operation=outline only.");
  }
  if (args.symbolId !== undefined) validateSymbolIdArg(args, operation, experimentalSymbolOps);
  if (operation === "query") {
    const query = validateQueryArgs(args, experimentalSymbolOps);
    return (context, request) => javaSymbolQuery(context, args, query, request);
  }
  if (args.symbolId === undefined && (!args.file || !args.line || !args.column)) {
    const example = operation === "evidence" ? SYMBOL_EVIDENCE_EXAMPLE : SYMBOL_QUERY_EXAMPLE;
    throw new JavaIntelligenceError("INVALID_INPUT", `java_symbol operation=${operation} requires file/line/column or symbolId. ${example}`);
  }
  if (operation !== "evidence" || args.backend === "jdt") throw retiredSymbolRequest();
  const foreign = (["query", "terms", "searchMode", "preview", "limit", "module", "layer", "sourceSet"] as const)
    .filter(key => args[key] !== undefined);
  if (foreign.length > 0) {
    throw new JavaIntelligenceError("INVALID_INPUT",
      `operation=evidence does not combine with ${foreign.join(", ")}. ${SYMBOL_EVIDENCE_EXAMPLE}`);
  }
  return (context, request) => javaSymbolEvidence(context, args, request);
}

function validateQueryArgs(args: SymbolArgs, experimentalSymbolOps: boolean): string {
  const query = args.query;
  if (!query) {
    throw new JavaIntelligenceError("INVALID_INPUT", `java_symbol operation=query requires query. ${SYMBOL_QUERY_EXAMPLE}`);
  }
  if (args.backend === "jdt") {
    if (args.module !== undefined || args.layer !== undefined || args.sourceSet !== undefined) {
      throw new JavaIntelligenceError("INVALID_INPUT",
        "java_symbol operation=query backend=jdt does not apply module/layer/sourceSet. Use the default static backend for module or sourceSet scope.");
    }
    throw retiredSymbolRequest();
  }
  if (args.line !== undefined || args.column !== undefined) {
    throw new JavaIntelligenceError("INVALID_INPUT", experimentalSymbolOps
      ? `line and column are for operation=evidence. Omit them from a text query. ${SYMBOL_QUERY_EXAMPLE}`
      : `line and column are not supported for operation=query. Omit them from a text query, or use java_impact for file/line/column analysis. ${SYMBOL_QUERY_EXAMPLE}`);
  }
  if (args.layer !== undefined) {
    throw new JavaIntelligenceError("INVALID_INPUT", "java_symbol operation=query scopes by module and sourceSet only.");
  }
  return query;
}

function validateSymbolIdArg(args: SymbolArgs, operation: "query" | "evidence" | "position" | "references", experimentalSymbolOps: boolean): void {
  if (operation === "query" || args.file !== undefined || args.line !== undefined || args.column !== undefined) {
    throw new JavaIntelligenceError("INVALID_INPUT", experimentalSymbolOps
      ? 'symbolId replaces file/line/column for evidence and legacy position/references. Example when enabled: {"operation":"evidence","symbolId":"jsym:mac1:..."}.'
      : 'symbolId is not supported for operation=query or with file/line/column. Use {"operation":"query","query":"OrderService#create"} or pass symbolId to java_impact symbol.');
  }
  if (!args.symbolId || !isSymbolIdLike(args.symbolId)) {
    throw new JavaIntelligenceError("INVALID_INPUT", 'symbolId takes an id from java_symbol results; to look a name up use {"operation":"query","query":"OrderService#create"}.');
  }
}

function retiredSymbolRequest(): JavaIntelligenceError {
  return new JavaIntelligenceError("JDT_REMOVED",
    "JDT symbol lookups are permanently retired. Use java_symbol query and java_impact for static candidates. Verify call sites in source.");
}

export async function javaSymbol(context: ToolContext, args: SymbolArgs, request?: SymbolRequest): Promise<unknown> {
  return prepareJavaSymbol(args)(context, request);
}

async function javaSymbolQuery(context: ToolContext, args: SymbolArgs, query: string, request?: SymbolRequest): Promise<unknown> {
  const client = context.javaIndexClient;
  if (!client) {
    throw new JavaIntelligenceError("INDEX_PARTIAL",
      "java_symbol operation=query requires the on-disk Java index, which is unavailable in this runtime. Check java_status(start=false) for index readiness.");
  }
  await waitStaticIndexReady(client, request?.budget);
  return staticResultForView(await withPublicIdentity(await runStaticDiscovery(client, {
    query,
    terms: args.terms,
    searchMode: args.searchMode,
    limit: args.limit,
    module: args.module,
    sourceSet: args.sourceSet,
    preview: args.preview,
    repoRoot: context.repoRoot,
    layout: context.layout,
    repoHash: context.repoHash,
    budget: request ? { remainingMs: () => request.budget.remainingMs() } : undefined
  }), context, request, args.detail === "locate"), context, request, args.detail);
}

/**
 * Public identity (§2.8): a declaration key never leaves the server. A named declaration is
 * returned as its workspace-bound mac1 symbolId; a position-keyed one only as stability=SNAPSHOT
 * with an evidence handle of the held snapshot, when the view can mint it. A named declaration
 * gets no handle: its symbolId plus evidenceRange.contentHash already pin it, and a handle would
 * repeat the view, path and hash in every candidate (MAC-13 dev eval: +46% payload).
 */
async function withPublicIdentity<T extends DiscoveryResult | EvidenceUnitResult | OutlineInternalResult>(result: T, context: ToolContext, request?: SymbolRequest, locateOnly = false): Promise<T> {
  const view = context.indexView;
  const keys = "entries" in result ? result.entries.map(entry => entry.declarationKey)
    : "units" in result ? (result.anchor ? [result.anchor.declarationId] : []) : result.candidates.map(candidate => candidate.declaration.id);
  const snapshotKeys = [...new Set(keys.filter(key => declarationStability(key) !== "STABLE"))];
  const minted = new Map<string, DeclarationIdentity>();
  if (!locateOnly && snapshotKeys.length > 0 && view?.workspaceId && view.contentManifestId && context.javaIndexClient?.declarationIdentities) {
    const identities = await context.javaIndexClient.declarationIdentities(view.workspaceId, view.contentManifestId, snapshotKeys, request ? { budget: request.budget } : undefined)
      .catch((error: unknown) => {
        rethrowIfTerminal(error);
        // A verified location remains useful without a snapshot handle.
        return undefined;
      });
    identities?.forEach((identity, index) => minted.set(snapshotKeys[index]!, identity));
  }
  const identity = (key: string): DeclarationIdentity => {
    const handled = minted.get(key);
    if (handled) return handled;
    const stability = declarationStability(key);
    if (locateOnly || stability !== "STABLE" || !view?.workspaceId) return { stability };
    try { return { stability, symbolId: formatSymbolId(view.workspaceId, key) }; } catch { return { stability }; }
  };
  if ("entries" in result) {
    // Same single identity mapping; the declaration key never reaches the wire.
    return { ...result, entries: result.entries.map(({ declarationKey, ...entry }) => ({ ...entry, ...identity(declarationKey) })) } as unknown as T;
  }
  if ("units" in result) {
    if (!result.anchor) return result;
    const { declarationId, ...anchor } = result.anchor;
    return { ...result, anchor: { ...anchor, ...identity(declarationId) } } as unknown as T;
  }
  // Same result shape for the view labeling below; only the declaration's id is swapped.
  return {
    ...result,
    candidates: result.candidates.map(candidate => {
      const { id, ...declaration } = candidate.declaration;
      return { ...candidate, declaration: { ...declaration, ...identity(id) } };
    })
  } as unknown as T;
}

/** Intern repeated file metadata. A separate XML or changed hash must never inherit a Java locator. */
function compactDiscovery(result: DiscoveryResult, detail: "compact" | "locate") {
  const { droppedUnlocatable, droppedStale, scope, candidates, ...rest } = result;
  const files: Array<{ relativePath: string; contentHash: string; module: string; sourceRoot: string }> = [];
  const counts = new Map<string, number>();
  const keys = candidates.map(({ declaration: d }) => {
    const key = JSON.stringify([d.relativePath, d.contentHash, d.module, d.sourceRoot]);
    counts.set(key, (counts.get(key) ?? 0) + 1);
    return key;
  });
  const indices = new Map<string, number>();
  const items = candidates.map(({ declaration, evidenceRange: range, ...other }, index) => {
    const { relativePath, contentHash, module, sourceRoot, signature, ...symbol } = declaration;
    const file = { relativePath, contentHash, module, sourceRoot };
    const key = keys[index];
    if (key !== undefined && (counts.get(key) ?? 0) > 1 && !indices.has(key)) indices.set(key, files.push(file) - 1);
    const fileIndex = key === undefined ? undefined : indices.get(key);
    const evidenceRange = range && range.relativePath === relativePath && range.contentHash === contentHash
      ? { startLine: range.startLine, endLine: range.endLine } : range;
    return { ...other, evidenceRange, declaration: {
      ...symbol, ...(signature === symbol.fqn ? {} : { signature }), ...(fileIndex === undefined ? file : { fileIndex })
    } };
  });
  return {
    ...rest, schemaVersion: "java-discovery/v2", detail, candidates: items,
    ...(files.length ? { files } : {}),
    ...(droppedUnlocatable ? { droppedUnlocatable } : {}),
    ...(droppedStale ? { droppedStale } : {}),
    ...(scope.state === "UNSCOPED" ? {} : { scope })
  };
}

/** Snapshot coverage describes its build; freshness belongs to this request's held view. */
function staticResultForView(result: DiscoveryResult | EvidenceUnitResult | OutlineInternalResult, context: ToolContext, request?: SymbolRequest, detail?: ResponseDetail): unknown {
  const view = context.indexView;
  const brief = detail === "compact" || detail === "locate";
  const labels = view ? { indexView: brief ? { state: view.state, workspaceId: view.workspaceId } : view } : {};
  const ready = (!view || view.state === "FRESH") && request?.negativeLookupAllowed !== false;
  // No verified binding of this workspace: say so instead of a partial answer.
  const scopeState = view?.state === "NOT_READY" ? "NOT_READY" : "PARTIAL";
  if ("units" in result || "entries" in result) {
    if (ready) return { ...result, ...labels };
    const reason = view && view.state !== "FRESH" ? `INDEX_VIEW_${view.state}` : "INDEX_COVERAGE_INCOMPLETE";
    // An outline already NOT_READY (file not in the snapshot yet) stays NOT_READY.
    const state = "entries" in result && result.scopeState === "NOT_READY" ? "NOT_READY" : scopeState;
    return { ...result, ...labels, scopeState: state, reasons: [...new Set([...result.reasons, reason])] };
  }
  // Positive locators remain useful after their source hash check. A miss or an
  // empty vocabulary cannot establish absence while the workspace is changing.
  // A STALE view is behind edits on disk (source_changed); NOT_READY or a caller
  // that disallows negatives has no complete coverage (index_partial).
  const discovery = brief ? compactDiscovery(result, detail) : result;
  if (ready) return { ...discovery, ...labels };
  const { exact, emptyReason: _emptyReason, ...rest } = discovery;
  const stopReason = result.stopReason ?? (view?.state === "STALE" ? "source_changed" : "index_partial");
  return { ...rest, ...labels, scopeState, stopReason, ...(exact && exact !== "miss" ? { exact } : {}) };
}

async function javaSymbolEvidence(context: ToolContext, args: SymbolArgs, request?: SymbolRequest): Promise<unknown> {
  if (args.symbolId !== undefined) {
    if (context.javaIndexClient) await waitStaticIndexReady(context.javaIndexClient, request?.budget);
    const located = await locateSymbol(context, args.symbolId, request);
    // A rejected, changed or deleted symbol is reported with a re-locate hint, never rebound.
    if (!located.ok) return { ...located.miss, ...(context.indexView ? { indexView: context.indexView } : {}) };
    return javaSymbolEvidence(context, {
      ...args, symbolId: undefined, file: located.target.relativePath, line: located.target.line, column: located.target.column
    }, request);
  }
  if (!args.file || !args.line || !args.column) {
    throw new JavaIntelligenceError("INVALID_INPUT", `java_symbol operation=evidence requires file/line/column. ${SYMBOL_EVIDENCE_EXAMPLE}`);
  }
  const client = context.javaIndexClient;
  if (!client) {
    throw new JavaIntelligenceError("INDEX_PARTIAL",
      "java_symbol operation=evidence requires the on-disk Java index, which is unavailable in this runtime. Check java_status(start=false) for index readiness.");
  }
  await waitStaticIndexReady(client, request?.budget);
  return staticResultForView(await withPublicIdentity(await runEvidenceUnit(client, {
    repoRoot: context.repoRoot,
    file: args.file,
    line: args.line,
    column: args.column,
    budget: request?.budget
  }), context, request), context, request);
}

/**
 * operation=outline (post-ILV2 Q03): bounded declarations of one indexed file, static only.
 * Accepts file, nearLine, limit and detail; anything that names another route is refused.
 */
function validateOutlineArgs(args: SymbolArgs) {
  const foreign = (["query", "terms", "symbolId", "line", "column", "searchMode", "preview", "module", "layer", "sourceSet"] as const)
    .filter(key => args[key] !== undefined);
  if (foreign.length > 0) {
    throw new JavaIntelligenceError("INVALID_INPUT",
      `operation=outline takes file with optional nearLine/limit/detail; it does not combine with ${foreign.join(", ")}. Example: {"operation":"outline","file":"src/main/java/demo/OrderService.java","nearLine":120}`);
  }
  if (!args.file) throw new JavaIntelligenceError("INVALID_INPUT", "java_symbol operation=outline requires file.");
  const limit = requireOutlineLimit(args.limit);
  requireOutlineNearLine(args.nearLine);
  return {
    file: args.file,
    limit,
    nearLine: args.nearLine,
    detail: args.detail
  };
}

async function javaSymbolOutline(context: ToolContext, args: ReturnType<typeof validateOutlineArgs>, request?: SymbolRequest): Promise<unknown> {
  const client = context.javaIndexClient;
  if (!client) {
    throw new JavaIntelligenceError("INDEX_PARTIAL",
      "java_symbol operation=outline requires the on-disk Java index, which is unavailable in this runtime. Check java_status(start=false) for index readiness.");
  }
  const started = isDiagnosticDetail(args.detail) ? performance.now() : undefined;
  const indexNotReady = context.indexView?.state === "NOT_READY";
  if (!indexNotReady) await waitStaticIndexReady(client, request?.budget);
  const outline = await runOutline(client, {
    repoRoot: context.repoRoot,
    file: args.file,
    limit: args.limit,
    indexNotReady,
    ...(args.nearLine !== undefined ? { nearLine: args.nearLine } : {}),
    ...(request?.budget ? { budget: request.budget } : {})
  });
  const response = staticResultForView(await withPublicIdentity(outline, context, request), context, request) as {
    entries: PublicOutlineEntry[]; omittedSymbols: number; reasons: string[]; scopeState: string; diagnostic?: OutlineDiagnostic };
  if (started !== undefined) {
    response.diagnostic = {
      elapsedMs: Math.round(performance.now() - started),
      omissions: { limitEntries: outline.omittedSymbols, wireEntries: 0, wireSignatures: 0 }
    };
  }
  const fitted = fitOutlineWire(response, args.nearLine);
  if (!fitted) {
    throw new JavaIntelligenceError("INVALID_INPUT", `operation=outline cannot fit even an entry-less response into ${OUTLINE_WIRE_MAX_BYTES} bytes for this file.`);
  }
  return fitted;
}

export async function waitStaticIndexReady(
  client: JavaIndexClientApi,
  budget?: DeadlineBudget,
  tool: "java_symbol" | "java_impact" = "java_symbol"
): Promise<void> {
  try {
    const status = await client.status();
    if (status.state !== "BUILDING") return; // READY/DEGRADED serve the current snapshot; discovery reports its coverage
  } catch (error) {
    rethrowIfTerminal(error);
    // Client not opened yet (cold repository).
  }
  try {
    await client.awaitPrewarmReady(budget ? { budget } : undefined);
  } catch (error) {
    rethrowIfTerminal(error);
    // Keep the classified index failure and its cause for recovery.
    throw new JavaIntelligenceError(error instanceof JavaIntelligenceError ? error.code : "INDEX_PARTIAL",
      `${tool} static query requires the on-disk Java index, which is not ready yet (repository still building or index unavailable). Retry once the index is READY.`,
      error);
  }
}
