// input: java_impact tool arguments, JavaIndex facts, and rg output.
// output: Compact V6 impact map, read plan, and evidence gaps.
// pos: Single agent-grade static router for Java navigation (Task 22: JavaIndex V2).
import { availableParallelism } from "node:os";
import type { RouterIndex } from "./java-index-router.js";
import type { FrameworkIndexView } from "./framework-index-view.js";
import { probeLayout, type LayoutContext } from "../layout-probe.js";
import { resolveFamilyRankPolicy, resolveRoutingPolicy, type RoutingPolicy } from "../routing-policy.js";
import { resolveAnchor } from "./anchor.js";
import { buildReadPlan } from "./read-plan.js";
import { isReadRangeTimeoutGap } from "./read-plan-ranges.js";
import { evidenceGaps } from "./evidence-gaps.js";
import {
  baselineReadPlanSafePaths,
  familyReadPlanProtectedPaths,
  boundReadPlanMaxItems,
  rankCandidatePool,
  rankedCandidateLimit,
  truncateRankedCandidatePool,
  type RankCandidatesContext
} from "./rank-candidates.js";
import { buildImpactResult } from "./format.js";
import type { CompactImpact } from "./output-compact.js";
import {
  createImportGraphMetrics,
  JavaIndexRpcTelemetryCollector,
  relationshipRpcSummary,
  createTypeReferenceMetrics,
  rgCacheDelta,
  sourceFactsDelta,
  updateCollectorElapsed
} from "./impact-metrics.js";
import { runRgSection } from "./rg-execution.js";
import { summaryFromSearchResult, type RgCommandSummary } from "./rg-plan.js";
import { noteImpactStage, noteTelemetryHydratePhases, noteTelemetryRequest } from "../telemetry/impact-telemetry.js";
import { DeadlineBudget } from "../runtime/deadline-budget.js";
import type { Completion } from "../runtime/completion.js";
import type { RequestContext } from "../runtime/request-context.js";
import type { SourceRange } from "../runtime/source-range.js";
import { GenerationRgCache } from "../search/rg-cache.js";
import { RgRunner } from "../search/rg-runner.js";
import type { SearchResult } from "../search/search-types.js";
import { positiveInteger, timed } from "./runtime.js";
import { JavaIntelligenceError } from "../runtime/intelligence-error.js";
import type { CandidateEvidence, ProviderInput, ProviderOutcome } from "./evidence.js";
import { EvidenceLedger } from "./evidence-ledger.js";
import {
  collectStaticStructureEvidence,
  collectTypeReferenceEvidence
} from "./providers/static-provider.js";
import { collectLexicalEvidence } from "./providers/lexical-provider.js";
import { collectSupportEvidence } from "./providers/support-provider.js";
import { collectRelationshipEvidence } from "./providers/relationship-provider.js";
import { collectFrameworkEvidence, FRAMEWORK_ADAPTERS } from "./providers/framework-provider.js";
import { lombokCompleteness } from "./framework/lombok-adapter.js";
import {
  type CandidateFile,
  type ImpactOptions,
  type ImpactResult,
  type ResolvedAnchor,
  type RgPlanSection
} from "../agent-types.js";

type RouterStatus = {
  enabled: boolean;
  entries: number;
  hits: number;
  misses: number;
  generation: number;
  ttlMs: number;
};

/** Request-local benchmark observer. It is intentionally absent from ImpactResultV6. */
export type ImpactInternalObserver = {
  readPlanCoordinates?(rangesByAbsolutePath: ReadonlyMap<string, readonly SourceRange[]>): void;
  productionRanking?(
    ranked: readonly CandidateEvidence[],
    selectedPaths: readonly string[]
  ): void;
};
const RG_CACHE_TTL_MS = positiveInteger(process.env.JAVA_LSP_RG_CACHE_TTL_MS, 300000);
const RG_CONCURRENCY = positiveInteger(process.env.JAVA_LSP_RG_CONCURRENCY, Math.min(4, availableParallelism()));
// Used only when a caller does not supply the request budget (benchmarks, tests).
const DEFAULT_ROUTER_DEADLINE_MS = positiveInteger(process.env.JAVA_LSP_ROUTER_DEADLINE_MS, 15000);
// Preserve request budget for the mandatory range batch and result assembly.
const FINALIZATION_RESERVE_MS = 500;

/**
 * Carries only the legacy planner's already-selected high-confidence exact
 * facts into V6's bounded protected core. This is deliberately a union, not
 * a second ranking path: buildReadPlan still applies its normal file and byte
 * limits when choosing which protected files can fit.
 */
export function readPlanProtectedPaths(
  rankedPool: readonly CandidateFile[],
  familyProtectedPaths: ReadonlySet<string>,
  context: RankCandidatesContext
): ReadonlySet<string> {
  return new Set([...familyProtectedPaths, ...baselineReadPlanSafePaths(rankedPool, context)]);
}

export class AgentRouter {
  private readonly rgCache = new GenerationRgCache(RG_CACHE_TTL_MS);
  private rgHits = 0;
  private rgMisses = 0;
  private rgGeneration = 0;

  constructor(
    private readonly repoRoot: string,
    // Every real caller passes a RouterJavaIndex, which implements both -
    // a separate constructor param for the same underlying object would
    // just be two names for one instance. See evidence.ts's ProviderInput
    // comment for why providers still see these as two distinct fields.
    private readonly javaIndex: RouterIndex & FrameworkIndexView,
    private readonly layoutContext: LayoutContext = probeLayout(repoRoot),
    private readonly routingPolicy: RoutingPolicy = resolveRoutingPolicy(repoRoot),
    private readonly rgRunner: RgRunner = new RgRunner(),
    // V3.2-29 benchmark-only ablation override; production callers never pass this.
    private readonly frameworkAdapters: typeof FRAMEWORK_ADAPTERS = FRAMEWORK_ADAPTERS
  ) {}

  rgCacheStatus(): RouterStatus {
    this.rgCache.evictExpired();
    return {
      enabled: RG_CACHE_TTL_MS > 0,
      entries: this.rgCache.size,
      hits: this.rgHits,
      misses: this.rgMisses,
      generation: this.rgGeneration,
      ttlMs: RG_CACHE_TTL_MS
    };
  }

  clearRgCache(): void {
    this.rgCache.clear();
  }

  dispose(): void {
    this.clearRgCache();
  }

  /** Drop cache entries taken before the current generation. */
  invalidateGeneration(generation: number): void {
    this.rgGeneration = Math.max(this.rgGeneration, generation);
    this.rgCache.invalidateBefore(this.rgGeneration);
  }

  async impact(
    options: ImpactOptions & { verbosity: "diagnostic" },
    request?: RequestContext,
    internalObserver?: ImpactInternalObserver
  ): Promise<ImpactResult>;
  async impact(
    options: ImpactOptions,
    request?: RequestContext,
    internalObserver?: ImpactInternalObserver
  ): Promise<CompactImpact>;
  async impact(
    options: ImpactOptions,
    request?: RequestContext,
    internalObserver?: ImpactInternalObserver
  ): Promise<ImpactResult | CompactImpact>;
  async impact(
    options: ImpactOptions,
    request?: RequestContext,
    internalObserver?: ImpactInternalObserver
  ): Promise<ImpactResult | CompactImpact> {
    const budget = request?.budget ?? DeadlineBudget.fromTimeout(DEFAULT_ROUTER_DEADLINE_MS);
    checkRequest(budget, request?.signal);
    const javaIndexTelemetry = options.verbosity === "diagnostic"
      ? new JavaIndexRpcTelemetryCollector()
      : undefined;
    const execute = () => this.impactWithinRequest(options, request, budget, javaIndexTelemetry, internalObserver);
    return this.javaIndex.withRequestOptions
      ? this.javaIndex.withRequestOptions({ budget, telemetry: javaIndexTelemetry, ...(request?.signal ? { signal: request.signal } : {}) }, execute)
      : execute();
  }

  private async impactWithinRequest(
    options: ImpactOptions,
    request: RequestContext | undefined,
    budget: DeadlineBudget,
    javaIndexTelemetry?: JavaIndexRpcTelemetryCollector,
    internalObserver?: ImpactInternalObserver
  ): Promise<ImpactResult | CompactImpact> {
    // A generation of 0 with reads/writes allowed reproduces the pre-freshness
    // behavior for callers (benchmarks/tests) that do not build a RequestContext.
    const freshness = request ?? {
      generation: 0,
      cacheReadAllowed: true,
      cacheWriteAllowed: true,
      freshnessMode: "NORMAL" as const,
      indexOpenSource: undefined as RequestContext["indexOpenSource"]
    };
    const generation = freshness.generation;
    const startedAt = Date.now();
    const phaseMs: Record<string, number> = {};
    noteImpactStage("impact.anchor", budget);
    const sourceBefore = await timed(phaseMs, "sourceStatusBefore", async () => this.javaIndex.routerStatus());
    const rgBefore = await timed(phaseMs, "rgCacheBefore", async () => this.rgCacheStatus());
    const typeReference = createTypeReferenceMetrics();
    const importGraph = createImportGraphMetrics();
    const anchors = await timed(phaseMs, "resolveAnchors", async () => Promise.all(options.anchors.map((anchor, index) => resolveAnchor({
      repoRoot: this.repoRoot,
      javaIndex: this.javaIndex,
      input: anchor,
      requested: options.profile,
      id: `A${index + 1}`,
      primary: index === 0,
      generation,
      indexNotReady: freshness.freshnessMode === "WATCHER_NOT_READY"
    }))));

    const signal = request?.signal;
    const enrichment = budget.forStage(Number.MAX_SAFE_INTEGER, FINALIZATION_RESERVE_MS);
    const providerInputBase: Omit<ProviderInput, "existingCandidatePaths"> = {
      repoRoot: this.repoRoot,
      anchors,
      options,
      javaIndex: this.javaIndex,
      frameworkIndex: this.javaIndex,
      routingPolicy: this.routingPolicy,
      layoutContext: this.layoutContext,
      generation,
      budget: enrichment,
      parentBudget: budget,
      signal,
      phaseMs,
      concurrency: RG_CONCURRENCY,
      loadRgSummary: (section, currentOptions, currentAnchors) => this.rgSummary(section, currentOptions, currentAnchors, enrichment, freshness, signal),
      metrics: { typeReference, importGraph }
    };
    const anchorPaths = anchors.map(anchor => anchor.absolutePath);
    const evidenceLedger = new EvidenceLedger(this.repoRoot, anchorPaths);

    const lexicalOutcome = await collectInitialEvidence(providerInputBase, evidenceLedger);
    const normalizedStaticEvidence = [...evidenceLedger.normalized().values()]
      .filter(candidate => candidate.signals.some(signal => signal.family === "STATIC_STRUCTURE"));
    noteImpactStage("impact.framework", budget);
    const frameworkResult = await timed(phaseMs, "frameworkEvidence", () =>
      inStage(providerInputBase, () => collectFrameworkEvidence({
        ...providerInputBase, existingCandidatePaths: evidenceLedger.paths()
      }, this.frameworkAdapters, normalizedStaticEvidence)));
    const frameworkOutcome = frameworkResult.outcome;
    evidenceLedger.append(frameworkOutcome);

    const familyRankPolicy = resolveFamilyRankPolicy(this.routingPolicy);
    // Static CALLS and METHOD_RELATION evidence shape the protected plan.
    noteImpactStage("impact.relationship", budget);
    const relationshipCandidates = await rankCandidatePool(evidenceLedger.normalized(), {
      anchors,
      options,
      suppressed: { deferredTests: 0, crossModuleConsumers: 0, excludedModules: 0 },
      repoRoot: this.repoRoot,
      familyRankPolicy
    });
    const relationshipOutcome = await timed(phaseMs, "relationshipEvidence", () => optionalEvidence(
      providerInputBase, "relationship", () => collectRelationshipEvidence({
        ...providerInputBase,
        existingCandidatePaths: relationshipCandidates.map(candidate => candidate.absolutePath),
        allCandidates: relationshipCandidates,
        staticVerifiedCandidates: relationshipCandidates.filter(candidate =>
          (candidate.verifiedBy || []).some(source => source === "typeGraph" || source === "typeReference"))
      })));
    evidenceLedger.append(relationshipOutcome);
    const protectedReadPlanPaths = await timed(phaseMs, "nonLspReadPlan", async () => familyReadPlanProtectedPaths(
      evidenceLedger.normalized(),
      {
        anchors,
        options,
        suppressed: { deferredTests: 0, crossModuleConsumers: 0, excludedModules: 0 },
        repoRoot: this.repoRoot,
        familyRankPolicy
      }
    ));

    noteImpactStage("impact.support", budget);
    evidenceLedger.append(await optionalEvidence(providerInputBase, "support", () =>
      collectSupportEvidence({ ...providerInputBase, existingCandidatePaths: evidenceLedger.paths() })));
    const timedOut = evidenceLedger.outcomes().filter(item => item.completion === "PARTIAL_TIMEOUT").map(item => item.providerId);

    noteImpactStage("impact.rank", budget);
    const normalized = evidenceLedger.normalized();

    const suppressed = {
      deferredTests: 0,
      crossModuleConsumers: 0,
      excludedModules: 0
    };
    let productionRankedEvidence: readonly CandidateEvidence[] = [];
    const rankContext: RankCandidatesContext = {
      anchors,
      options,
      suppressed,
      repoRoot: this.repoRoot,
      familyRankPolicy,
      onRankedEvidence(rankedEvidence) {
        productionRankedEvidence = rankedEvidence;
      }
    };
    const rankedPool = await timed(phaseMs, "familyRank", async () => rankCandidatePool(normalized, rankContext));
    noteImpactStage("impact.read-plan", budget);
    const plannerProtectedPaths = readPlanProtectedPaths(rankedPool, protectedReadPlanPaths, rankContext);
    const poolIdByPath = new Map(rankedPool.map((file, index) => [file.absolutePath, `P${index + 1}`]));
    const readPlanBound = boundReadPlanMaxItems(options, rankedCandidateLimit(rankContext));
    const readPlanResult = await timed(phaseMs, "buildReadPlan", async () => buildReadPlan({
      files: rankedPool,
      budget, signal,
      ids: poolIdByPath,
      options: readPlanBound.options,
      javaIndex: this.javaIndex,
      protectedPaths: plannerProtectedPaths,
      callerMethodIds: anchors.flatMap(anchor => anchor.declaredMethodId ? [anchor.declaredMethodId] : []),
      generation
    }));
    internalObserver?.readPlanCoordinates?.(readPlanResult.selectedCoordinateRangesByPath);
    internalObserver?.productionRanking?.(productionRankedEvidence, readPlanResult.selectedPaths);
    const {
      selectedCoordinateRangesByPath: _selectedCoordinateRangesByPath,
      compactPositionGaps,
      ...publicReadPlanMetrics
    } = readPlanResult;
    noteImpactStage("impact.finalize", budget);
    const ranked = truncateRankedCandidatePool(rankedPool, rankContext, new Set(readPlanResult.selectedPaths));
    const rgAfter = await timed(phaseMs, "rgCacheAfter", async () => this.rgCacheStatus());
    // The result-level Lombok gap is about the files this request will expose
    // to the agent, not only the anchor declaration.  A service can call a
    // Lombok-generated getter on a selected DTO/entity without carrying any
    // Lombok annotation itself.
    const lombokScopePaths = [...new Set([
      ...anchorPaths,
      ...readPlanResult.selectedPaths
    ])];
    const lombok = await timed(phaseMs, "lombokCompleteness", () =>
      inStage(providerInputBase, () => lombokCompleteness(lombokScopePaths, this.javaIndex, generation, enrichment)));
    if (enrichment.expired()) timedOut.push("lombok");
    const outcomes = evidenceLedger.outcomes();
    const { completion, planDegraded } = aggregateImpactCompletion({
      timedOut,
      rangeTimedOut: readPlanResult.evidenceGaps.some(isReadRangeTimeoutGap),
      hasReadPlanGaps: readPlanResult.evidenceGapLedger.length > 0,
      hasReadPlanBoundGap: readPlanBound.gap !== undefined,
      outcomes,
      lexicalCompletion: lexicalOutcome.completion,
      hasFallbackAnchor: anchors.some(anchor => anchor.factSource === "fallback"),
      lombokTaskGapDetected: lombok.taskGapDetected
    });
    noteTelemetryRequest({ planDegraded });
    // Earlier request-scoped status consumers share sourceBefore. Force the
    // final probe after every request-time JavaIndex consumer (including
    // Lombok completeness) so generation/coverage changes remain observable.
    const sourceAfter = await timed(phaseMs, "sourceStatusAfter", async () => this.javaIndex.routerStatus(true));

    checkRequest(budget, signal);
    noteTelemetryHydratePhases(phaseMs);
    const result = buildImpactResult({
      startedAt,
      phaseMs,
      anchors,
      options,
      ranked,
      readPlan: readPlanResult,
      rgExecution: lexicalOutcome.rgExecution,
      suppressed,
      completion,
      planDegraded,
      evidenceGaps: [
        ...(timedOut.length ? [`${[...new Set(timedOut)].join(", ")} evidence partial; time reserved for the read plan.`] : []),
        ...(lexicalOutcome.completion === "FAILED" || lexicalOutcome.completion === "PARTIAL_LIMIT"
          ? [`lexical search incomplete (${lexicalOutcome.completion}). Verify matches in source.`] : []),
        ...readPlanResult.evidenceGaps,
        ...(readPlanBound.gap ? [readPlanBound.gap] : []),
        ...evidenceGaps(anchors, options, lombok.taskGapDetected)
      ],
      compactPositionGaps,
      freshness: {
        requestGeneration: freshness.generation,
        indexedGeneration: sourceAfter.javaIndex.indexedGeneration,
        coverage: coverageV6(sourceAfter.coverage),
        changedDuringRequest: sourceAfter.javaIndex.indexedGeneration !== sourceBefore.javaIndex.indexedGeneration
      },
      metrics: {
        typeReference,
        importGraph,
        rgCache: rgCacheDelta(rgBefore, rgAfter),
        sourceFacts: sourceFactsDelta(sourceBefore, sourceAfter, anchors),
        javaIndex: {
          state: sourceAfter.javaIndex.state,
          files: sourceAfter.javaIndex.files,
          coverage: sourceAfter.coverage,
          openSource: sourceAfter.openSource,
          ...(javaIndexTelemetry ? {
            rpc: javaIndexTelemetry.snapshot(),
            relationshipRpc: relationshipRpcSummary(javaIndexTelemetry.snapshot(), anchors.length)
          } : {})
        },
        readPlan: publicReadPlanMetrics,
        framework: {
          metadata: frameworkResult.metadata,
          diagnostics: frameworkResult.diagnostics,
          completion: frameworkOutcome.completion,
          generatedCode: { semantics: lombok.semantics, taskGapDetected: lombok.taskGapDetected }
        }
      }
    });
    checkRequest(budget, signal);
    return result;
  }

  private async rgSummary(
    section: RgPlanSection,
    options: ImpactOptions,
    anchors: readonly ResolvedAnchor[],
    budget: DeadlineBudget,
    freshness: RouterFreshness,
    signal?: AbortSignal
  ): Promise<RgCommandSummary> {
    this.rgCache.evictExpired();
    const generation = freshness.generation;
    const key = JSON.stringify({ repoRoot: this.repoRoot, section, focusModules: options.focusModules, excludeModules: options.excludeModules });
    const score = (result: SearchResult): RgCommandSummary => summaryFromSearchResult({
      policy: this.routingPolicy,
      repoRoot: this.repoRoot,
      section,
      result,
      anchors,
      options
    });

    const cached = freshness.cacheReadAllowed ? this.rgCache.get(key, generation) : undefined;
    if (cached) {
      this.rgHits += 1;
      return { ...score(cached), cacheHit: true };
    }
    this.rgMisses += 1;
    const result = await runRgSection({
      repoRoot: this.repoRoot,
      section,
      budget,
      signal,
      runner: this.rgRunner
    });
    // GenerationRgCache drops anything that is not COMPLETE; a dirty/degraded
    // request additionally forbids writes so a stale generation is never stored.
    if (freshness.cacheWriteAllowed) {
      this.rgCache.set(key, generation, result);
    }
    return score(result);
  }
}

type RouterFreshness = {
  generation: number;
  cacheReadAllowed: boolean;
  cacheWriteAllowed: boolean;
  freshnessMode: RequestContext["freshnessMode"];
  indexOpenSource?: RequestContext["indexOpenSource"];
};

function coverageV6(coverage: "complete" | "partial" | "degraded"): "COMPLETE" | "PARTIAL" | "DEGRADED" {
  return coverage.toUpperCase() as "COMPLETE" | "PARTIAL" | "DEGRADED";
}

function aggregateImpactCompletion(input: {
  readonly timedOut: readonly string[];
  readonly rangeTimedOut: boolean;
  readonly hasReadPlanGaps: boolean;
  readonly hasReadPlanBoundGap: boolean;
  readonly outcomes: readonly ProviderOutcome[];
  readonly lexicalCompletion: Completion;
  readonly hasFallbackAnchor: boolean;
  readonly lombokTaskGapDetected: boolean;
}): { completion: Completion; planDegraded: boolean } {
  const hasIncompleteOutcome = input.outcomes.some(
    outcome => outcome.completion !== "COMPLETE" || outcome.degradation !== undefined
  );
  const planDegraded = input.timedOut.length > 0
    || input.hasReadPlanGaps
    || input.hasReadPlanBoundGap
    || hasIncompleteOutcome
    || input.hasFallbackAnchor
    || input.lombokTaskGapDetected;
  if (!planDegraded) {
    return { completion: "COMPLETE", planDegraded: false };
  }
  if (input.lexicalCompletion === "FAILED" || input.outcomes.some(outcome => outcome.completion === "FAILED")) {
    return { completion: "FAILED", planDegraded: true };
  }
  if (
    input.timedOut.length > 0
    || input.rangeTimedOut
    || input.outcomes.some(outcome => outcome.completion === "PARTIAL_TIMEOUT")
  ) {
    return { completion: "PARTIAL_TIMEOUT", planDegraded: true };
  }
  return { completion: "PARTIAL_LIMIT", planDegraded: true };
}

/** Type-reference reinforcement consumes the paths already nominated by the lexical phase. */
async function collectInitialEvidence(
  input: Omit<ProviderInput, "existingCandidatePaths">,
  ledger: EvidenceLedger
): ReturnType<typeof collectLexicalEvidence> {
  noteImpactStage("impact.structure", input.parentBudget ?? input.budget);
  ledger.append(await optionalEvidence(input, "static", () =>
    collectStaticStructureEvidence({ ...input, existingCandidatePaths: ledger.paths() })));
  noteImpactStage("impact.lexical", input.parentBudget ?? input.budget);
  const lexical = await collectLexicalEvidence({ ...input, existingCandidatePaths: ledger.paths() });
  ledger.append(lexical);
  noteImpactStage("impact.type-reference", input.parentBudget ?? input.budget);
  ledger.append(await optionalEvidence(input, "static", () =>
    collectTypeReferenceEvidence({ ...input, existingCandidatePaths: ledger.paths() })));
  const { typeReference, importGraph } = input.metrics;
  updateCollectorElapsed(input.phaseMs, typeReference, importGraph);
  return lexical;
}

type StageInput = Omit<ProviderInput, "existingCandidatePaths">;

function checkRequest(parent: DeadlineBudget, signal?: AbortSignal): void {
  if (signal?.aborted) throw new JavaIntelligenceError("CANCELLED", "Impact request cancelled");
  parent.throwIfExpired("impact");
}

async function inStage<T>(input: StageInput, operation: () => Promise<T>): Promise<T> {
  const { javaIndex, budget, parentBudget = budget, signal } = input;
  checkRequest(parentBudget, signal);
  try {
    return await (javaIndex.withRequestOptions
      ? javaIndex.withRequestOptions({ budget, ...(signal ? { signal } : {}) }, operation)
      : operation());
  } finally {
    checkRequest(parentBudget, signal);
  }
}

async function optionalEvidence(input: StageInput, providerId: string, collect: () => Promise<ProviderOutcome>): Promise<ProviderOutcome> {
  const started = performance.now();
  checkRequest(input.parentBudget ?? input.budget, input.signal);
  if (!input.budget.expired()) {
    try {
      return await inStage(input, collect);
    } catch (error) {
      // A local expiry can leave a usable anchor. The parent's errors retain their identity.
      if (!input.budget.ownsExpiry(error)) throw error;
    }
  }
  return { providerId, providerVersion: "1", evidence: [], completion: "PARTIAL_TIMEOUT", elapsedMs: performance.now() - started };
}
