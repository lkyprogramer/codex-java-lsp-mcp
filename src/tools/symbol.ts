// input: java_symbol query, source position, reference lookup, or explicit evidence request.
// output: Symbol context, references, or bounded source units linked to a located declaration.
// pos: Public symbol tool handler. Folds the retired java_references tool in as
//      operation="references" (Task 31 Step 7 - measured 235 saved tokens on tools/list,
//      cleared the plan's savedTokens>=200 merge gate).
import { z } from "zod";
import { JAVA_LAYOUT_SOURCE_SETS } from "../layout-probe.js";
import { JavaIntelligenceError, rethrowIfTerminal } from "../runtime/intelligence-error.js";
import { clampLimit, normalizeRepoFile } from "../repo-layout.js";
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
import { CANONICAL_DETAIL_VALUES, compact, describeContainedLocations, describeFile, describeLocation, isDiagnosticDetail, normalizeHover, resolveDetail, symbolKindName, type ResponseDetail } from "./shared.js";

// R07: the static query limit contract comes from the one discovery/SQL
// constant. The schema field is shared with references/jdt (clamped at
// SYMBOL_LIMIT_MAX); a static query outside 1..DISCOVERY_MAX_LIMIT is
// rejected by discovery, never clamped, and the description says so.
export const SYMBOL_LIMIT_MAX = 300;
export const STATIC_QUERY_LIMIT_DESCRIPTION =
  `limit 1..${DISCOVERY_MAX_LIMIT} (default ${DISCOVERY_DEFAULT_LIMIT}; larger is rejected; selectionLimited=true means more matched)`;
const SYMBOL_QUERY_EXAMPLE =
  'Example: {"operation":"query","query":"OrderService#create"} or {"operation":"query","query":"OrderService","module":"order"}.';
const SYMBOL_TARGET_EXAMPLE =
  'Examples: {"operation":"query","query":"OrderService#create"}, {"operation":"position","file":"src/main/java/com/example/OrderService.java","line":12,"column":15}, {"operation":"position","symbolId":"jsym:mac1:..."}, or {"operation":"references","symbolId":"jsym:mac1:..."}.';
const SYMBOL_REFERENCES_EXAMPLE =
  'Example: {"operation":"references","file":"src/main/java/com/example/OrderService.java","line":12,"column":15} or {"operation":"references","symbolId":"jsym:mac1:..."}.';
const SYMBOL_EVIDENCE_EXAMPLE =
  'Example: {"operation":"evidence","file":"src/main/java/com/example/OrderService.java","line":12,"column":15} or {"operation":"evidence","symbolId":"jsym:mac1:..."}.';

export const symbolSchema = {
  projectId: z.string().min(1).optional(),
  repoRoot: z.string().min(1).optional(),
  operation: z.enum(["query", "position", "references", "evidence", "outline"]).optional(),
  query: z.string().min(1).max(512).refine(value => value.trim().length > 0, "discovery query must be 1..512 code units").optional(),
  symbolId: z.string().min(1).max(4096).optional()
    .describe("Instead of file/line/column for evidence/references/position: a declaration.symbolId from an earlier java_symbol query."),
  file: z.string().optional(),
  line: z.number().int().positive().optional(),
  nearLine: z.number().int().positive().optional()
    .describe(`operation=outline: prefer declarations containing or nearest this 1-based line (limit 1..${OUTLINE_MAX_LIMIT}, default ${OUTLINE_DEFAULT_LIMIT}).`),
  column: z.number().int().positive().optional(),
  limit: z.number().int().positive().max(SYMBOL_LIMIT_MAX).optional()
    .describe(`1..${DISCOVERY_MAX_LIMIT} for static query/outline (default ${DISCOVERY_DEFAULT_LIMIT}); 1..${SYMBOL_LIMIT_MAX} for JDT query/references.`),
  semanticTimeoutMs: z.number().int().positive().max(10000).default(3000),
  includeDeclaration: z.boolean().default(false),
  positionsPerFile: z.number().int().positive().max(20).default(3),
  module: z.string().min(1).optional(),
  layer: z.string().min(1).optional(),
  sourceSet: z.enum(JAVA_LAYOUT_SOURCE_SETS).optional(),
  // T06: operation=query defaults to the static discovery backend (on-disk
  // index, no JDT); backend=jdt keeps the legacy workspace-symbol channel.
  backend: z.enum(["static", "jdt"]).optional(),
  searchMode: z.enum(["auto", "exact", "text"]).optional(),
  terms: z.array(z.string().min(1).max(64).refine(value => value.trim().length > 0, "discovery terms must be non-empty strings")).max(6).optional(),
  // Static query previews: head (default, short declaration heads under a
  // small per-request cap), window (12-line windows) or none (locators only).
  preview: z.enum(["none", "head", "window"]).optional(),
  detail: z.enum([...CANONICAL_DETAIL_VALUES, "locate"]).optional()
    .describe("compact (default; v2+symbolId on static query), summary, diagnostic, locate (static query v2).")
};

/** Owner env switch for operation=outline and operation=evidence (java-evidence-unit/v2); off by default. */
export const EXPERIMENTAL_SYMBOL_OPS_ENV = "JAVA_LSP_EXPERIMENTAL_SYMBOL_OPS";
export function experimentalSymbolOpsFromEnvironment(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[EXPERIMENTAL_SYMBOL_OPS_ENV] === "1";
}

/**
 * The registered java_symbol input. With the switch off (default) outline/evidence are not in the
 * operation enum and nearLine is not a field, so a hidden operation fails input validation before
 * the handler. The handler itself is unchanged.
 */
export function symbolSchemaFor(experimentalOps: boolean): typeof symbolSchema {
  if (experimentalOps) return symbolSchema;
  const { nearLine: _nearLine, ...shape } = symbolSchema;
  // Registration-only narrowing: the handler accepts the wider type, the wire only the narrower one.
  return {
    ...shape,
    operation: z.enum(["query", "position", "references"]).optional(),
    limit: z.number().int().positive().max(SYMBOL_LIMIT_MAX).optional()
      .describe(`1..${DISCOVERY_MAX_LIMIT} for static query (default ${DISCOVERY_DEFAULT_LIMIT}); 1..${SYMBOL_LIMIT_MAX} for JDT query/references.`),
    symbolId: z.string().min(1).max(4096).optional()
      .describe("Instead of file/line/column for references/position: a declaration.symbolId from an earlier java_symbol query.")
  } as unknown as typeof symbolSchema;
}

type SymbolArgs = z.infer<z.ZodObject<typeof symbolSchema>>;
type SymbolRequest = Pick<RequestContext, "budget"> & Partial<Pick<RequestContext, "negativeLookupAllowed">>;

/** T06: single JDT admission predicate shared by the public registration
 *  (mayStartLsp/requireLspEnabled) and the handler, so a static query can
 *  never be admitted by one layer and rejected by the other. */
export function symbolNeedsJdt(args: Pick<SymbolArgs, "operation" | "query" | "backend" | "detail">): boolean {
  const operation = args.operation ?? (args.query ? "query" : "position");
  const isStaticOnlyOp = operation === "evidence" || operation === "outline";
  const backend = args.backend ?? (operation === "query" ? "static" : "jdt");
  const needsJdt = !isStaticOnlyOp && (operation !== "query" || backend === "jdt");
  if (args.detail === "locate" && (needsJdt || operation !== "query")) {
    throw new JavaIntelligenceError("INVALID_INPUT", 'detail=locate is only supported for static operation=query; use detail="compact", "summary", or "diagnostic" instead.');
  }
  return needsJdt;
}

export async function javaSymbol(
  context: ToolContext,
  args: SymbolArgs,
  request?: SymbolRequest
): Promise<unknown> {
  const detail = resolveDetail(args.detail);
  const operation = args.operation ?? (args.query ? "query" : "position");
  if (detail === "locate" && (operation !== "query" || args.backend === "jdt")) {
    throw new JavaIntelligenceError("INVALID_INPUT", 'detail=locate is only supported for static operation=query; use detail="compact", "summary", or "diagnostic" instead.');
  }
  if (operation === "outline") return javaSymbolOutline(context, args, request);
  if (args.nearLine !== undefined) {
    throw new JavaIntelligenceError("INVALID_INPUT", "nearLine belongs to operation=outline only.");
  }
  if (args.symbolId !== undefined) {
    if (operation === "query" || args.file !== undefined || args.line !== undefined || args.column !== undefined) {
      throw new JavaIntelligenceError("INVALID_INPUT",
        'symbolId replaces file/line/column for operation=references|position (and evidence when enabled), e.g. {"operation":"references","symbolId":"jsym:mac1:..."}; it does not combine with query or a position.');
    }
    if (!isSymbolIdLike(args.symbolId)) {
      throw new JavaIntelligenceError("INVALID_INPUT", 'symbolId takes an id from java_symbol results; to look a name up use {"operation":"query","query":"OrderService#create"}.');
    }
    if (context.javaIndexClient) await waitStaticIndexReady(context.javaIndexClient, request?.budget);
    const located = await locateSymbol(context, args.symbolId, request);
    // A rejected, changed or deleted symbol is reported with a re-locate hint, never rebound.
    if (!located.ok) return { ...located.miss, ...(context.indexView ? { indexView: context.indexView } : {}) };
    return javaSymbol(context, { ...args, symbolId: undefined, operation, file: located.target.relativePath, line: located.target.line, column: located.target.column }, request);
  }
  if (operation === "evidence") {
    return javaSymbolEvidence(context, args, request);
  }
  if (operation === "references") {
    return javaSymbolReferences(context, args, request);
  }
  if (operation === "query") {
    if (!args.query) {
      throw new JavaIntelligenceError("INVALID_INPUT", `java_symbol operation=query requires query. ${SYMBOL_QUERY_EXAMPLE}`);
    }
    const backend = args.backend ?? "static";
    // Scope is a static-index contract: refuse what a backend would silently ignore.
    if (backend === "jdt" && (args.module !== undefined || args.layer !== undefined || args.sourceSet !== undefined)) {
      throw new JavaIntelligenceError("INVALID_INPUT",
        "java_symbol operation=query backend=jdt searches JDT workspace symbols and does not apply module/layer/sourceSet; drop them or use the default static backend.");
    }
    if (backend !== "jdt" && args.layer !== undefined) {
      throw new JavaIntelligenceError("INVALID_INPUT",
        "java_symbol operation=query (static) scopes by module and sourceSet only; layer filters operation=references.");
    }
    if (backend !== "jdt") {
      const client = context.javaIndexClient;
      if (!client) {
        throw new JavaIntelligenceError("INDEX_PARTIAL",
          'java_symbol operation=query backend=static requires the on-disk Java index, which is unavailable in this runtime. Check java_status(start=false) or pass {"operation":"query","backend":"jdt","query":"OrderService"} if JDT is enabled.');
      }
      // A cold repo may still be building its snapshot; the static route waits
      // for the index to become servable instead of answering "not open",
      // mirroring the router's lazy-open semantics for java_impact.
      await waitStaticIndexReady(client, request?.budget);
      // Static discovery consumes the shared index snapshot; it never touches
      // the LSP session, so no semantic timeout is projected onto it. The
      // request deadline (when present) bounds the query work instead.
      return staticResultForView(await withPublicIdentity(await runStaticDiscovery(client, {
        query: args.query,
        terms: args.terms,
        searchMode: args.searchMode,
        limit: args.limit,
        module: args.module,
        sourceSet: args.sourceSet,
        preview: args.preview,
        repoRoot: context.repoRoot,
        layout: context.layout,
        repoHash: context.repoHash,
        budget: request ? { remainingMs: () => request.budget.remainingMs() } : undefined,
        trace: isDiagnosticDetail(detail)
      }), context, request, detail === "locate"), context, request, detail);
    }
    const limit = clampLimit(args.limit);
    const result = await context.session.workspaceSymbols(args.query, limit, request?.budget ?? args.semanticTimeoutMs);
    // A workspace symbol whose only location is outside the repo is dropped
    // entirely: without a location it is not actionable evidence.
    const described = await Promise.all(result.items.map(async item => {
      const location = item.location
        ? await describeLocation(context.repoRoot, item.location, { detail })
        : undefined;
      if (item.location && !location) {
        return undefined;
      }
      return {
        name: item.name,
        kind: symbolKindName(item.kind),
        containerName: item.containerName,
        location
      };
    }));
    const items = described.filter((item): item is NonNullable<typeof item> => item !== undefined);
    return {
      mode: "query",
      query: args.query,
      limit,
      truncated: result.truncated,
      externalSymbolsSuppressed: described.length - items.length,
      items
    };
  }
  if (!args.file || !args.line || !args.column) {
    throw new JavaIntelligenceError("INVALID_INPUT",
      `java_symbol requires a target: query, file/line/column, or symbolId. ${SYMBOL_TARGET_EXAMPLE}`);
  }
  const file = normalizeRepoFile(context.repoRoot, args.file);
  // symbolContext() degrades every failure to an absent field: a closed semantic domain is reported, not hidden.
  context.session.assertSemanticAdmission?.();
  const result = await context.session.symbolContext(file, args.line, args.column, request?.budget ?? args.semanticTimeoutMs);
  throwIfJdtImporting(context);
  const [definitions, implementations] = await Promise.all([
    describeContainedLocations(context.repoRoot, result.definitions, detail),
    describeContainedLocations(context.repoRoot, result.implementations, detail)
  ]);
  return {
    mode: "position",
    file: isDiagnosticDetail(detail) ? file : describeFile(context.repoRoot, file).path,
    line: args.line,
    column: args.column,
    hover: normalizeHover(result.hover),
    definitions: definitions.items,
    externalDefinitionsSuppressed: definitions.externalSuppressed,
    implementations: implementations.items,
    externalImplementationsSuppressed: implementations.externalSuppressed
  };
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
  const resolvedDetail = resolveDetail(detail);
  const view = context.indexView;
  const brief = resolvedDetail === "compact" || resolvedDetail === "locate";
  const labels = view ? { indexView: brief ? compact({ state: view.state, workspaceId: view.workspaceId }) : view } : {};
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
  const discovery = brief ? compactDiscovery(result, resolvedDetail) : result;
  if (ready) return { ...discovery, ...labels };
  const { exact, emptyReason: _emptyReason, ...rest } = discovery;
  const stopReason = result.stopReason ?? (view?.state === "STALE" ? "source_changed" : "index_partial");
  return { ...rest, ...labels, scopeState, stopReason, ...(exact && exact !== "miss" ? { exact } : {}) };
}

async function javaSymbolEvidence(context: ToolContext, args: SymbolArgs, request?: SymbolRequest): Promise<unknown> {
  const detail = resolveDetail(args.detail);
  if (!args.file || !args.line || !args.column) {
    throw new JavaIntelligenceError("INVALID_INPUT",
      `java_symbol operation=evidence requires file/line/column or symbolId of a located Java type or method. ${SYMBOL_EVIDENCE_EXAMPLE}`);
  }
  if (args.backend === "jdt") {
    throw new JavaIntelligenceError("INVALID_INPUT",
      `java_symbol operation=evidence uses the static index, not backend=jdt; omit backend or pass backend="static". ${SYMBOL_EVIDENCE_EXAMPLE}`);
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
  }), context, request), context, request, detail);
}

/**
 * operation=outline (post-ILV2 Q03): bounded declarations of one indexed file, static only.
 * Accepts file, nearLine, limit and detail; anything that names another route is refused.
 */
async function javaSymbolOutline(context: ToolContext, args: SymbolArgs, request?: SymbolRequest): Promise<unknown> {
  const detail = resolveDetail(args.detail);
  const foreign: string[] = (["query", "terms", "symbolId", "line", "column", "searchMode", "preview", "module", "layer", "sourceSet"] as const)
    .filter(key => args[key] !== undefined);
  if (args.backend === "jdt") foreign.push("backend=jdt");
  if (foreign.length > 0) {
    throw new JavaIntelligenceError("INVALID_INPUT",
      `operation=outline takes file with optional nearLine/limit/detail; it does not combine with ${foreign.join(", ")}. Example: {"operation":"outline","file":"src/main/java/demo/OrderService.java","nearLine":120}`);
  }
  if (!args.file) throw new JavaIntelligenceError("INVALID_INPUT", "java_symbol operation=outline requires file.");
  const limit = requireOutlineLimit(args.limit);
  requireOutlineNearLine(args.nearLine);
  const client = context.javaIndexClient;
  if (!client) {
    throw new JavaIntelligenceError("INDEX_PARTIAL",
      "java_symbol operation=outline requires the on-disk Java index, which is unavailable in this runtime. Check java_status(start=false) for index readiness.");
  }
  const started = isDiagnosticDetail(detail) ? performance.now() : undefined;
  const indexNotReady = context.indexView?.state === "NOT_READY";
  if (!indexNotReady) await waitStaticIndexReady(client, request?.budget);
  const outline = await runOutline(client, {
    repoRoot: context.repoRoot,
    file: args.file,
    limit,
    indexNotReady,
    ...(args.nearLine !== undefined ? { nearLine: args.nearLine } : {}),
    ...(request?.budget ? { budget: request.budget } : {})
  });
  const response = staticResultForView(await withPublicIdentity(outline, context, request), context, request, detail) as {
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

function throwIfJdtImporting(context: ToolContext, cause?: unknown): void {
  if (context.session.status().state === "STARTING") {
    throw new JavaIntelligenceError("JDT_NOT_READY",
      "JDT startup/project import is in progress. Poll java_status(start=false) until state=READY, then retry this semantic request; import continues in the background.", cause);
  }
}

export async function waitStaticIndexReady(
  client: JavaIndexClientApi,
  budget?: DeadlineBudget,
  tool: "java_symbol" | "java_impact" = "java_symbol"
): Promise<void> {
  try {
    const status = await client.status();
    if (status.state !== "BUILDING") return; // READY/DEGRADED serve the current snapshot; discovery reports its coverage
  } catch {
    // Client not opened yet (cold repository).
  }
  try {
    await client.awaitPrewarmReady(budget ? { budget } : undefined);
  } catch (error) {
    // Keep the classified code (NOT_READY is INDEX_PARTIAL; a request deadline stays DEADLINE_EXCEEDED) and the cause.
    throw new JavaIntelligenceError(error instanceof JavaIntelligenceError ? error.code : "INDEX_PARTIAL",
      `${tool} static query requires the on-disk Java index, which is not ready yet (repository still building or index unavailable). Retry once the index is READY.`,
      error);
  }
}

async function javaSymbolReferences(
  context: ToolContext,
  args: SymbolArgs,
  request?: Pick<RequestContext, "budget">
): Promise<unknown> {
  const detail = resolveDetail(args.detail);
  if (!args.file || !args.line || !args.column) {
    throw new JavaIntelligenceError("INVALID_INPUT",
      `java_symbol operation=references requires file/line/column or symbolId. ${SYMBOL_REFERENCES_EXAMPLE}`);
  }
  const file = normalizeRepoFile(context.repoRoot, args.file);
  const limit = clampLimit(args.limit);
  let result;
  try {
    result = await context.session.references(
      file,
      args.line,
      args.column,
      args.includeDeclaration,
      request?.budget ?? args.semanticTimeoutMs
    );
  } catch (error) {
    if (error instanceof JavaIntelligenceError && error.code === "DEADLINE_EXCEEDED") {
      throwIfJdtImporting(context, error);
    }
    throw error;
  }
  // describeContainedLocations drops hits outside this repo (jars, JDK
  // sources) and reports how many were suppressed.
  const { items: contained, externalSuppressed: externalReferencesSuppressed } =
    await describeContainedLocations(context.repoRoot, result.items, detail);
  const matched = contained
    .filter(item => !args.module || item.module === args.module)
    .filter(item => !args.layer || item.layer === args.layer)
    .filter(item => !args.sourceSet || item.sourceSet === args.sourceSet);
  const filtered = matched.slice(0, limit);
  const grouped = groupReferences(filtered, args.positionsPerFile);
  return {
    totalReferences: result.totalReferences,
    matchedReferences: matched.length,
    returnedReferences: filtered.length,
    externalReferencesSuppressed,
    truncated: result.truncated || matched.length > filtered.length || grouped.positionsTruncated,
    groups: grouped.groups
  };
}

function groupReferences(
  items: Array<Record<string, unknown>>,
  positionsPerFile: number
): { groups: Array<Record<string, unknown>>; positionsTruncated: boolean } {
  const groups = new Map<string, Record<string, unknown> & {
    files: Map<string, Record<string, unknown> & { positions: unknown[]; referenceCount: number; positionsTruncated?: true }>;
  }>();
  let positionsTruncated = false;
  for (const item of items) {
    const groupKey = `${item.module || "unknown"}/${item.layer || "unknown"}`;
    const fileKey = String(item.path || item.relativePath || item.absolutePath || item.uri);
    let group = groups.get(groupKey);
    if (!group) {
      group = {
        module: item.module,
        layer: item.layer,
        referenceCount: 0,
        files: new Map()
      };
      groups.set(groupKey, group);
    }
    group.referenceCount = Number(group.referenceCount || 0) + 1;
    let file = group.files.get(fileKey);
    if (!file) {
      file = {
        path: item.path || item.relativePath || item.absolutePath,
        sourceSet: item.sourceSet,
        referenceCount: 0,
        positions: []
      };
      group.files.set(fileKey, file);
    }
    file.referenceCount += 1;
    if (file.positions.length < positionsPerFile) {
      file.positions.push(compact({ line: item.line, column: item.column, range: item.range }));
    } else {
      file.positionsTruncated = true;
      positionsTruncated = true;
    }
  }
  return {
    positionsTruncated,
    groups: [...groups.values()].map(group => ({
      module: group.module,
      layer: group.layer,
      referenceCount: group.referenceCount,
      files: [...group.files.values()]
    }))
  };
}
