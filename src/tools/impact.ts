// input: java_impact MCP request.
// output: V6 analysis. Continuation is not on the production path.
// pos: Public current-chain impact tool handler (single main line since M3 T12).
import { z } from "zod";
import { withConvergedCostV6 } from "../agent-router/output-v6.js";
import { DeadlineBudget } from "../runtime/deadline-budget.js";
import { defaultDeadlineMs, MAX_REQUEST_DEADLINE_MS, type RequestContext } from "../runtime/request-context.js";
import type { ViewLabels } from "../java-index/snapshot/request-view.js";
import { noteTelemetryRequest } from "../telemetry/impact-telemetry.js";
import { lspDisabledError } from "../repo-resolver.js";
import { JavaIntelligenceError } from "../runtime/intelligence-error.js";
import type { ToolContext } from "./context.js";
import { detailSchema, resolveDetail, type CanonicalDetail } from "./shared.js";
import { waitStaticIndexReady } from "./symbol.js";
import { locateSymbol } from "./symbol-target.js";
import type { ImpactAnchorInput, ImpactOptions, ImpactResult, ImpactVerbosity } from "../agent-types.js";

// Iteration A adapter: JDT calls still take a plain timeout, so the request-level
// absolute deadline is projected onto the single legacy stage timeout. Task 7
// replaces this by passing the budget itself down to every JDT call.
const SEMANTIC_STAGE_CAP_MS = 1500;

export const IMPACT_DEADLINE_MS_MAX = 15000;
export const IMPACT_READ_PLAN_MAX_ITEMS = 30;
export const IMPACT_DEADLINE_MS_ERROR =
  "java_impact deadlineMs maximum is 15000ms. Omit deadlineMs (default is 2–5s by mode/semanticPolicy) or pass an integer 1–15000.";
export const IMPACT_READ_PLAN_MAX_ITEMS_ERROR =
  "java_impact readPlanMaxItems maximum is 30. Omit readPlanMaxItems (default depends on mode, typically 6) or pass an integer 1–30.";

/** Agent-facing tools/list text. Does not change java_impact result bytes. */
export const JAVA_IMPACT_TOOL_DESCRIPTION =
  "Build a compact Java impact plan with JavaIndex routing, internal rg summary, optional bounded LSP enrichment, and read plan. Target: symbol (a java_symbol declaration.symbolId, or a name such as Type#method; an ambiguous name returns status=AMBIGUOUS candidates and runs nothing), file/line/column, or anchors[]. indexView.state is the index freshness (FRESH|STALE|NOT_READY). semanticPolicy=auto (default) uses live JDT only for service-profile anchors; pass required for exact implementations/references, or call java_symbol for a single position.";

/** Field hint for tools/list. Compact output only has semantic.used; this names the retry lever. */
export const IMPACT_SEMANTIC_POLICY_DESCRIPTION =
  "auto (default): live JDT only for service-profile anchors; controller/dto/mapper skip. fast: never. required: always, needs LSP. If semantic.used=false and you need exact implementations/references, retry with required or call java_symbol.";

export const IMPACT_SYMBOL_DESCRIPTION =
  "Instead of file/line/column: a symbolId from java_symbol, or a name (FQN, Type#method, Type#method(ParamType, ...)). An ambiguous name returns candidates, never a guess.";
export const IMPACT_TARGET_EXAMPLE =
  'Pass exactly one target, e.g. {"symbol":"com.example.OrderService#create"}, {"file":"src/main/java/com/example/OrderService.java","line":12,"column":15} or {"anchors":[{"file":"...","line":12,"column":15}]}.';

const IMPACT_PROFILES = ["auto", "controller", "service", "port", "repository", "parser", "dto", "entity", "mapper", "vo", "job", "listener"] as const;
const impactProfileSchema = z.enum(IMPACT_PROFILES);
const legacyVerbositySchema = z.enum(["compact", "standard", "diagnostic"]);

export const IMPACT_DETAIL_DESCRIPTION =
  "compact (default), summary, diagnostic. Spans {s:startLine,e:endLine,b:estimatedBytes}; roles TGT=target,COL=collaborator,IMP=implementation,REF=reference,CFG=config,FW=framework,REL=related. Empty spans=no read range.";

export const impactSchema = {
  projectId: z.string().min(1).optional(),
  repoRoot: z.string().min(1).optional(),
  anchors: z.array(z.looseObject({
    file: z.string(),
    line: z.number().int().positive(),
    column: z.number().int().positive(),
    role: z.string().optional()
  })).min(1).max(5).optional(),
  symbol: z.string().min(1).max(4096).optional().describe(IMPACT_SYMBOL_DESCRIPTION),
  file: z.string().optional(),
  line: z.number().int().positive().optional(),
  column: z.number().int().positive().optional(),
  mode: z.enum(["minimal", "balanced", "precision", "recall"]).default("balanced"),
  profile: impactProfileSchema.default("auto"),
  semanticPolicy: z.enum(["auto", "fast", "required"]).default("auto")
    .describe(IMPACT_SEMANTIC_POLICY_DESCRIPTION),
  deadlineMs: z.number().int().positive().max(IMPACT_DEADLINE_MS_MAX, IMPACT_DEADLINE_MS_ERROR).optional()
    .describe("Request deadline ms (1..15000; omit for default)."),
  readPlanMaxItems: z.number().int().positive().max(IMPACT_READ_PLAN_MAX_ITEMS, IMPACT_READ_PLAN_MAX_ITEMS_ERROR).optional()
    .describe("Read-plan file cap (1..30; omit for default)."),
  testReadMode: z.enum(["defer", "include", "priority"]).default("defer"),
  focusModules: z.array(z.string().min(1)).max(10).default([]),
  excludeModules: z.array(z.string().min(1)).max(20).default([]),
  taskKeywords: z.array(z.string().min(1)).max(20).default([]),
  crossModulePolicy: z.enum(["auto", "focused", "all"]).default("auto"),
  detail: detailSchema.describe(IMPACT_DETAIL_DESCRIPTION)
};

type ImpactArgs = z.input<z.ZodObject<typeof impactSchema>> & {
  verbosity?: ImpactVerbosity;
};
type ParsedImpactArgs = z.infer<z.ZodObject<typeof impactSchema>>;

export async function javaImpact(
  context: ToolContext,
  args: ImpactArgs,
  request?: RequestContext
): Promise<unknown> {
  const legacyProfile = readLegacyProfile(args);
  const legacyVerbosity = readLegacyVerbosity(args);
  const parsed = z.object(impactSchema).parse(args);
  const verbosity = resolveImpactVerbosity(parsed.detail, legacyVerbosity);
  if (parsed.semanticPolicy === "required" && context.lsp && !context.lsp.enabled) {
    throw lspDisabledError(context.lsp);
  }
  const semanticPolicy = context.lsp?.enabled ? parsed.semanticPolicy : "fast";
  let anchors: ImpactAnchorInput[];
  if (parsed.symbol !== undefined) {
    if (parsed.anchors?.length || parsed.file !== undefined || parsed.line !== undefined || parsed.column !== undefined) {
      throw new JavaIntelligenceError("INVALID_INPUT", `java_impact takes symbol or anchors/file, not both. ${IMPACT_TARGET_EXAMPLE}`);
    }
    noteTelemetryRequest({ stage: "impact.symbol" });
    if (context.javaIndexClient) await waitStaticIndexReady(context.javaIndexClient, request?.budget, "java_impact");
    const located = await locateSymbol(context, parsed.symbol, request);
    // No single declaration: report it with the candidates; impact never runs on a guess.
    if (!located.ok) return { ...located.miss, ...(context.indexView ? { indexView: context.indexView } : {}) };
    anchors = [{ file: located.target.relativePath, line: located.target.line, column: located.target.column, role: legacyProfile }];
  } else {
    anchors = normalizeAnchors(parsed, readLegacyAnchorRoles(args), legacyProfile);
    if (context.javaIndexClient) await waitStaticIndexReady(context.javaIndexClient, request?.budget, "java_impact");
  }
  // The runtime manager's freshness barrier owns the request budget and
  // generation. Fall back to a local budget only when called without one.
  const budget = request?.budget ?? DeadlineBudget.fromTimeout(Math.min(
    MAX_REQUEST_DEADLINE_MS,
    parsed.deadlineMs ?? defaultDeadlineMs(parsed.mode, semanticPolicy)
  ));
  const options: ImpactOptions = {
    anchors,
    mode: parsed.mode,
    profile: legacyProfile || parsed.profile,
    semanticPolicy,
    semanticTimeoutMs: budget.remainingMs(SEMANTIC_STAGE_CAP_MS),
    readPlanMaxItems: parsed.readPlanMaxItems,
    testReadMode: parsed.testReadMode,
    focusModules: parsed.focusModules,
    excludeModules: parsed.excludeModules,
    taskKeywords: parsed.taskKeywords,
    crossModulePolicy: parsed.crossModulePolicy,
    verbosity
  };
  const result = await context.router.impact(options, request);
  return withIndexView(result, verbosity, context.indexView);
}

function readLegacyVerbosity(args: unknown): ImpactVerbosity | undefined {
  if (!args || typeof args !== "object" || !("verbosity" in args)) return undefined;
  const raw = (args as { verbosity?: unknown }).verbosity;
  if (raw === undefined) return undefined;
  const parsed = legacyVerbositySchema.safeParse(raw);
  if (!parsed.success) {
    throw new JavaIntelligenceError("INVALID_INPUT", 'Invalid verbosity; use detail="compact"|"summary"|"diagnostic".');
  }
  return parsed.data;
}

function resolveImpactVerbosity(detail?: CanonicalDetail, legacyVerbosity?: ImpactVerbosity): ImpactVerbosity {
  const mappedDetail: ImpactVerbosity | undefined = detail === "summary" ? "standard" : detail;
  if (mappedDetail !== undefined && legacyVerbosity !== undefined && mappedDetail !== legacyVerbosity) {
    throw new JavaIntelligenceError("INVALID_INPUT", 'Conflicting detail and legacy verbosity values; pass only detail="compact"|"summary"|"diagnostic".');
  }
  if (legacyVerbosity !== undefined) {
    return legacyVerbosity;
  }
  const resolved = resolveDetail(detail);
  return resolved === "summary" ? "standard" : resolved;
}

function readLegacyProfile(args: unknown): z.infer<typeof impactProfileSchema> | undefined {
  if (!args || typeof args !== "object" || !("anchorRole" in args)) return undefined;
  const parsed = impactProfileSchema.safeParse((args as { anchorRole?: unknown }).anchorRole);
  return parsed.success ? parsed.data : undefined;
}

function readLegacyAnchorRoles(args: unknown): Array<string | undefined> {
  if (!args || typeof args !== "object" || !("anchors" in args)) return [];
  const raw = (args as { anchors?: unknown }).anchors;
  if (!Array.isArray(raw)) return [];
  return raw.map(entry => {
    if (!entry || typeof entry !== "object" || !("anchorRole" in entry)) return undefined;
    const value = (entry as { anchorRole?: unknown }).anchorRole;
    return typeof value === "string" && value.length > 0 ? value : undefined;
  });
}

function normalizeAnchors(
  args: Pick<ParsedImpactArgs, "anchors" | "file" | "line" | "column">,
  legacyAnchorRoles: ReadonlyArray<string | undefined>,
  legacyProfile?: string
): ImpactAnchorInput[] {
  if (args.anchors && args.anchors.length > 0) {
    return args.anchors.map((anchor, index) => ({
      ...anchor,
      role: legacyAnchorRoles[index] || anchor.role
    }));
  }
  if (args.file && args.line && args.column) {
    return [{ file: args.file, line: args.line, column: args.column, role: legacyProfile }];
  }
  throw new JavaIntelligenceError("INVALID_INPUT", `java_impact requires symbol, anchors[] or file/line/column. ${IMPACT_TARGET_EXAMPLE}`);
}

function withIndexView(result: unknown, verbosity: ImpactVerbosity, indexView?: ViewLabels): unknown {
  if (!result || typeof result !== "object") {
    return result;
  }
  // The labels this request's one snapshot acquire froze (§2.7): identity and indexFreshness (state).
  // Added before the cost converges, so resultBytes counts them.
  const labels = indexView && verbosity === "compact" ? { state: indexView.state } : indexView;
  const payload = (labels ? { ...result, indexView: labels } : result) as ImpactResult;
  return withConvergedCostV6(payload, payload.cost.readBytes, payload.cost.suppressedRawBytes);
}
