// input: java_impact MCP request.
// output: V6 analysis. Continuation is not on the production path.
// pos: Public current-chain impact tool handler (single main line since M3 T12).
import { z } from "zod";
import { withConvergedCostV6 } from "../agent-router/output-v6.js";
import { createRequestContext, MAX_REQUEST_DEADLINE_MS, type RequestContext } from "../runtime/request-context.js";
import type { ViewLabels } from "../java-index/snapshot/request-view.js";
import { noteImpactStage, noteTelemetryRequest } from "../telemetry/impact-telemetry.js";
import { JavaIntelligenceError } from "../runtime/intelligence-error.js";
import type { ToolContext } from "./context.js";
import { detailSchema, type CanonicalDetail } from "./shared.js";
import { waitStaticIndexReady } from "./symbol.js";
import { locateSymbol } from "./symbol-target.js";
import type { ImpactAnchorInput, ImpactOptions, ImpactResult, ImpactVerbosity } from "../agent-types.js";

export const IMPACT_DEADLINE_MS_MAX = MAX_REQUEST_DEADLINE_MS;
export const IMPACT_READ_PLAN_MAX_ITEMS = 30;
export const IMPACT_DEADLINE_MS_ERROR =
  "java_impact deadlineMs maximum is 15000ms. Omit deadlineMs (default is 1.5–3s by mode and semanticPolicy) or pass an integer 1–15000.";
export const IMPACT_READ_PLAN_MAX_ITEMS_ERROR =
  "java_impact readPlanMaxItems maximum is 30. Omit readPlanMaxItems (default depends on mode, typically 6) or pass an integer 1–30.";

/** Agent-facing tools/list text. Does not change java_impact result bytes. */
export const JAVA_IMPACT_TOOL_DESCRIPTION =
  "Build a Java impact plan from static index facts, text search and framework evidence. Use symbol (a declaration.symbolId or Type#method), file/line/column, or anchors[]. AMBIGUOUS returns candidates. indexView.state reports FRESH, STALE or NOT_READY. Verify call sites in source. Generated code and dynamic dispatch may be incomplete.";

export const IMPACT_SEMANTIC_POLICY_DESCRIPTION =
  "auto (default) and fast use static candidates with semantic.used=false.";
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

/** Advertised tools/list input schema: narrows semanticPolicy to active static modes while call-time validation still accepts legacy `required`. */
export const impactAdvertisedSchema = {
  ...impactSchema,
  semanticPolicy: z.enum(["auto", "fast"]).default("auto")
    .describe(IMPACT_SEMANTIC_POLICY_DESCRIPTION)
};

type ImpactArgs = z.input<z.ZodObject<typeof impactSchema>> & {
  verbosity?: ImpactVerbosity;
};
type ParsedImpactArgs = z.infer<z.ZodObject<typeof impactSchema>>;

/** Validate target shape and reject the legacy required policy before preparing a workspace. */
export function prepareJavaImpact(args: ImpactArgs): (context: ToolContext, request?: RequestContext) => Promise<unknown> {
  const legacyProfile = readLegacyProfile(args);
  const parsed = z.object(impactSchema).parse(args);
  const verbosity = resolveImpactVerbosity(parsed.detail, readLegacyVerbosity(args));
  const symbol = parsed.symbol;
  if (symbol !== undefined &&
      (parsed.anchors?.length || parsed.file !== undefined || parsed.line !== undefined || parsed.column !== undefined)) {
    throw new JavaIntelligenceError("INVALID_INPUT", `java_impact takes symbol or anchors/file; pass only one target. ${IMPACT_TARGET_EXAMPLE}`);
  }
  const inputAnchors = symbol === undefined ? normalizeAnchors(parsed, readLegacyAnchorRoles(args), legacyProfile) : undefined;
  noteTelemetryRequest({ requestedPolicy: parsed.semanticPolicy, detail: verbosity === "standard" ? "summary" : verbosity });
  if (parsed.semanticPolicy === "required") {
    throw new JavaIntelligenceError("JDT_REMOVED", "Exact JDT impact analysis is permanently retired. Use semanticPolicy=fast for static candidates and verify call sites in source.");
  }

  noteTelemetryRequest({ effectivePolicy: "fast" });
  return async (context, request = createRequestContext({
    repoRoot: context.repoRoot,
    repoHash: context.repoHash ?? "",
    generation: 0,
    freshnessMode: "NORMAL",
    cacheReadAllowed: true,
    cacheWriteAllowed: true,
    negativeLookupAllowed: true,
    mode: parsed.mode,
    semanticPolicy: parsed.semanticPolicy,
    deadlineMs: parsed.deadlineMs
  })) => {
    if (symbol !== undefined) noteImpactStage("impact.symbol", request.budget);
    if (context.javaIndexClient) await waitStaticIndexReady(context.javaIndexClient, request.budget, "java_impact");
    let anchors = inputAnchors ?? [];
    if (symbol !== undefined) {
      const located = await locateSymbol(context, symbol, request);
      // Report a missing or ambiguous declaration with the candidates.
      if (!located.ok) return { ...located.miss, semantic: { used: false }, ...(context.indexView ? { indexView: context.indexView } : {}) };
      anchors = [{ file: located.target.relativePath, line: located.target.line, column: located.target.column, role: legacyProfile }];
    }

    const options: ImpactOptions = {
      anchors,
      mode: parsed.mode,
      profile: legacyProfile || parsed.profile,
      semanticPolicy: parsed.semanticPolicy,
      readPlanMaxItems: parsed.readPlanMaxItems,
      testReadMode: parsed.testReadMode,
      focusModules: parsed.focusModules,
      excludeModules: parsed.excludeModules,
      taskKeywords: parsed.taskKeywords,
      crossModulePolicy: parsed.crossModulePolicy,
      verbosity
    };
    const result = await context.router.impact(options, request);
    const response = withIndexView(result, verbosity, context.indexView);
    if (request.signal?.aborted) throw new JavaIntelligenceError("CANCELLED", "Impact request cancelled");
    request.budget.throwIfExpired("impact.finalize");
    return response;
  };
}

export async function javaImpact(context: ToolContext, args: ImpactArgs, request?: RequestContext): Promise<unknown> {
  return prepareJavaImpact(args)(context, request);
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
  return mappedDetail ?? legacyVerbosity ?? "compact";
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
