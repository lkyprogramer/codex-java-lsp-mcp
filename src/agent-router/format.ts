import type {
  CandidateFile,
  ImpactFreshnessV6,
  ImpactOptions,
  ImpactResult,
  ImpactVerbosity,
  ReadPlanItem,
  ResolvedAnchor
} from "../agent-types.js";
import type { Completion } from "../runtime/completion.js";
import { unique } from "./candidate-helpers.js";
import type { ImportGraphMetrics } from "./candidate-collectors.js";
import { EVIDENCE_GAP_DEFINITIONS, shortEvidenceGap } from "./evidence-gaps.js";
import type { SemanticMetrics } from "./impact-metrics.js";
import { toCompactImpact, type CompactImpact } from "./output-compact.js";
import { buildImpactFileV6, buildImpactTargetV6, withConvergedCostV6 } from "./output-v6.js";
import type { RgExecutionResult } from "./rg-execution.js";
import type { TypeReferenceMetrics } from "./type-reference.js";

type BuildImpactResultInput = {
  readonly startedAt: number;
  readonly phaseMs: Record<string, number>;
  readonly anchors: readonly ResolvedAnchor[];
  readonly options: ImpactOptions;
  readonly ranked: readonly CandidateFile[];
  readonly readPlan: { readonly items: readonly ReadPlanItem[]; readonly selectedPaths: readonly string[] };
  readonly rgExecution: RgExecutionResult;
  readonly suppressed: Record<string, number>;
  readonly evidenceGaps: string[];
  readonly compactPositionGaps: ReadonlyMap<string, string | null>;
  readonly freshness: ImpactFreshnessV6;
  readonly semanticCompletion: Completion;
  readonly semanticReadiness?: string;
  readonly metrics: {
    readonly semantic: SemanticMetrics;
    readonly typeReference: TypeReferenceMetrics;
    readonly importGraph: ImportGraphMetrics;
    readonly persistedSemantic: Record<string, unknown>;
    readonly cache: Record<string, unknown>;
    readonly rgCache: Record<string, unknown>;
    readonly sourceFacts: Record<string, unknown>;
    readonly javaIndex: Record<string, unknown>;
    readonly readPlan?: unknown;
    readonly framework?: Record<string, unknown>;
  };
};

export function buildImpactResult(input: BuildImpactResultInput): ImpactResult | CompactImpact {
  const verbosity = input.options.verbosity || "standard";
  // Both public projections need provider reasons before stripping diagnostic fields.
  const formattedFiles = input.ranked.map((file, index) => buildImpactFileV6(file, `F${index + 1}`, "diagnostic"));
  const ids = new Map(input.ranked.map((file, index) => [file.absolutePath, formattedFiles[index]!.id]));
  const readPlan = input.readPlan.items.map((item, index) => {
    const fileId = ids.get(input.readPlan.selectedPaths[index]!);
    if (!fileId) throw new Error("Selected read-plan file is missing from the impact result");
    return { ...item, fileId };
  });
  const framework = input.metrics.framework;
  const generatedCode = framework?.generatedCode as Record<string, unknown> | undefined;
  const generatedSemantics = generatedCode?.semantics as "OK" | "INCOMPLETE" | "NOT_DETECTED" | undefined;

  const payload: ImpactResult = {
    version: 6,
    target: buildImpactTargetV6(input.anchors[0]!),
    freshness: input.freshness,
    semantic: {
      policy: input.options.semanticPolicy,
      used: input.metrics.semantic.used,
      completion: input.semanticCompletion,
      readiness: input.semanticReadiness
    },
    files: formattedFiles,
    readPlan,
    evidenceGaps: unique(input.evidenceGaps),
    cost: {
      resultBytes: 0,
      readBytes: readPlanBytes(readPlan),
      estimatedTokens: 0,
      suppressedRawBytes: input.rgExecution.rawBytes
    },
    metrics: {
      routingVersion: 6,
      elapsedMs: Date.now() - input.startedAt,
      generatedSemantics,
      phaseMs: input.phaseMs,
      semantic: input.metrics.semantic,
      typeReference: input.metrics.typeReference,
      importGraph: input.metrics.importGraph,
      persistedSemantic: input.metrics.persistedSemantic,
      cache: input.metrics.cache,
      rgCache: input.metrics.rgCache,
      sourceFacts: input.metrics.sourceFacts,
      javaIndex: input.metrics.javaIndex,
      readPlan: input.metrics.readPlan as Record<string, unknown> | undefined,
      framework: input.metrics.framework,
      suppressed: input.suppressed
    }
  };
  if (verbosity === "diagnostic") {
    return withConvergedCostV6(payload, payload.cost.readBytes, payload.cost.suppressedRawBytes);
  }
  if (verbosity === "compact") {
    let summarized = 0;
    const gaps: string[] = [];
    for (const gap of payload.evidenceGaps) {
      const compact = input.compactPositionGaps.get(gap);
      if (compact === null) summarized += 1;
      else gaps.push(compact ?? shortEvidenceGap(gap));
    }
    if (summarized > 0) gaps.push(`Unselected candidates with uncovered positions: ${summarized}. See diagnostic for paths and lines.`);
    payload.evidenceGaps = gaps;
  } else {
    payload.evidenceGaps = publicEvidenceGaps(payload.evidenceGaps, 3);
  }
  return toCompactImpact(payload, verbosity);
}

function readPlanBytes(readPlan: ReadPlanItem[]): number {
  return readPlan.reduce((sum, item) => sum + item.estimatedBytes, 0);
}

/**
 * Diagnostic mode returns every metrics section as collected. Standard/compact
 * keep only generatedSemantics (Task 29's Lombok completeness signal must
 * survive every verbosity - it is not a diagnostic-only detail) alongside the
 * two bookkeeping fields already present at every verbosity pre-V6.
 */
export function applyVerbosity(payload: ImpactResult, verbosity: ImpactVerbosity): void {
  const metrics = payload.metrics!;
  if (verbosity === "diagnostic") {
    return;
  }
  payload.files = payload.files.map(file => {
    const { reasons: _reasons, verifiedBy: _verifiedBy, scoreBreakdown: _scoreBreakdown, ...publicFile } = file;
    return publicFile;
  });
  payload.readPlan = payload.readPlan.map(item => ({
    ...item,
    ranges: item.ranges.map(({ reason: _reason, ...publicRange }) => publicRange)
  }));
  payload.evidenceGaps = publicEvidenceGaps(payload.evidenceGaps, verbosity === "compact" ? 2 : 3);
  payload.metrics = {
    routingVersion: metrics.routingVersion,
    elapsedMs: metrics.elapsedMs,
    ...(metrics.generatedSemantics === undefined ? {} : { generatedSemantics: metrics.generatedSemantics })
  };
}

function publicEvidenceGaps(gaps: string[], limit: number): string[] {
  const preserved = gaps.filter(isLombokCompletenessGap);
  const ordinary = gaps.filter(gap => !isLombokCompletenessGap(gap));
  return [...preserved, ...ordinary].slice(0, limit).map(shortEvidenceGap);
}

/**
 * Produces a wire-ready verbosity projection from one diagnostic result.
 * The canonical object is never mutated, so payload attribution can compare
 * compact/standard/diagnostic without a second provider/rank/read-plan run.
 */
export function projectImpactResultV6(
  canonicalDiagnostic: Readonly<ImpactResult>,
  verbosity: ImpactVerbosity
): ImpactResult {
  const payload = structuredClone(canonicalDiagnostic) as ImpactResult;
  applyVerbosity(payload, verbosity);
  return withConvergedCostV6(payload, payload.cost.readBytes, payload.cost.suppressedRawBytes);
}

function isLombokCompletenessGap(gap: string): boolean {
  return gap === EVIDENCE_GAP_DEFINITIONS.LOMBOK_INCOMPLETE.full || gap === EVIDENCE_GAP_DEFINITIONS.LOMBOK_INCOMPLETE.short;
}
