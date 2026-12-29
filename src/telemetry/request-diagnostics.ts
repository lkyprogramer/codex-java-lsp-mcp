// Optional request-level fields shared by the JSONL recorder and stats reader.
import { CANONICAL_DETAIL_VALUES, type CanonicalDetail } from "../tools/shared.js";

export const REQUEST_SCOPES = ["repo", "daemon"] as const;
export const REQUESTED_POLICIES = ["auto", "fast", "required"] as const;
export const DEADLINE_SOURCES = ["default", "explicit", "route"] as const;
export const PREPARE_OUTCOMES = ["none", "covered", "capped", "repeat_capped", "backoff", "aborted", "stopped"] as const;
const RETIRE_STEPS = ["router-dispose", "workspace-stop", "lease-release", "cache-flush"] as const;
const PREPARE_REASONS = ["ordinary-cap", "first-seed-cap", "seed-invalidated", "not-dispatched", "same-round-repeat", "backoff"] as const;
const SEED_STATES = ["pending", "no-candidates", "checking", "binding", "building"] as const;
const IMPACT_STAGES = [
  "impact.symbol", "impact.anchor", "impact.persisted", "impact.structure", "impact.lexical",
  "impact.type-reference", "impact.framework", "impact.relationship", "impact.semantic", "impact.support",
  "impact.rank", "impact.read-plan", "impact.finalize"
] as const;
export const REQUEST_STAGES = [
  "status.resolve", "status.view", "runtime.repo-resolve", "runtime.context", "runtime.retire", "runtime.index-owner",
  "request.resolve", "request.admit", "request.create", "request.prepare", "request.acquire", "request.handler",
  ...IMPACT_STAGES
] as const;
export const IMPACT_RESULT_KINDS = ["PLAN", "NOT_READY", "AMBIGUOUS", "NOT_FOUND", "REJECTED"] as const;

export type PrepareOutcome = typeof PREPARE_OUTCOMES[number];
export type RequestStage = typeof REQUEST_STAGES[number];
export type ImpactResultKind = typeof IMPACT_RESULT_KINDS[number];

export type ImpactStage = typeof IMPACT_STAGES[number];
export type RetireStep = typeof RETIRE_STEPS[number];
export type PrepareReason = typeof PREPARE_REASONS[number];
export type SeedState = typeof SEED_STATES[number];
export type PrepareDiagnostics = {
  prepareReason?: PrepareReason;
  hadBinding?: boolean;
  sameRoundRepeat?: boolean;
  seedState?: SeedState;
  seedCandidateCount?: number;
};

export type RequestDiagnostics = PrepareDiagnostics & {
  retireStep?: RetireStep;
  retireWaitMs?: number;
  impactStageMs?: Partial<Record<ImpactStage, number>>;
  stageEntryRemainingMs?: number;
  detail?: CanonicalDetail;
  rgSectionsSkipped?: number;
  rangeRequests?: number;
  planDegraded?: boolean;
  scope?: typeof REQUEST_SCOPES[number];
  requestedPolicy?: typeof REQUESTED_POLICIES[number];
  effectivePolicy?: "fast";
  effectiveDeadlineMs?: number;
  deadlineSource?: typeof DEADLINE_SOURCES[number];
  prepareMs?: number;
  prepareCapMs?: number;
  prepareOutcome?: PrepareOutcome;
  bindingVersion?: number;
  handlerRemainingMs?: number;
  callerCandidates?: number;
  callerOmitted?: number;
  failureStage?: RequestStage;
  resultKind?: ImpactResultKind;
};

function measured(value: unknown, max = Number.MAX_SAFE_INTEGER): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= max ? value : undefined;
}

function parseImpactStages(value: unknown): RequestDiagnostics["impactStageMs"] {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const result: Partial<Record<ImpactStage, number>> = {};
  for (const stage of IMPACT_STAGES) {
    const duration = measured((value as Record<string, unknown>)[stage]);
    if (duration !== undefined) result[stage] = duration;
  }
  return Object.keys(result).length ? result : undefined;
}

export function parseRequestDiagnostics(row: Record<string, unknown>): RequestDiagnostics & { repoHash?: string } {
  const oneOf = <T extends string>(key: string, values: readonly T[]): T | undefined => values.find(value => value === row[key]);
  const nonNegativeInt = (key: string, max?: number) => measured(row[key], max);
  const flag = (value: unknown) => typeof value === "boolean" ? value : undefined;
  const fields = {
    retireStep: oneOf("retireStep", RETIRE_STEPS),
    retireWaitMs: nonNegativeInt("retireWaitMs"),
    impactStageMs: parseImpactStages(row.impactStageMs),
    stageEntryRemainingMs: nonNegativeInt("stageEntryRemainingMs", 15_000),
    prepareReason: oneOf("prepareReason", PREPARE_REASONS),
    hadBinding: flag(row.hadBinding),
    sameRoundRepeat: flag(row.sameRoundRepeat),
    seedState: oneOf("seedState", SEED_STATES),
    seedCandidateCount: nonNegativeInt("seedCandidateCount"),
    detail: oneOf("detail", CANONICAL_DETAIL_VALUES),
    rgSectionsSkipped: nonNegativeInt("rgSectionsSkipped"),
    rangeRequests: nonNegativeInt("rangeRequests"),
    planDegraded: flag(row.planDegraded),
    scope: oneOf("scope", REQUEST_SCOPES),
    repoHash: typeof row.repoHash === "string" && /^[0-9a-f]{12}$/.test(row.repoHash) ? row.repoHash : undefined,
    requestedPolicy: oneOf("requestedPolicy", REQUESTED_POLICIES),
    effectivePolicy: oneOf("effectivePolicy", ["fast"] as const),
    effectiveDeadlineMs: nonNegativeInt("effectiveDeadlineMs", 15_000),
    deadlineSource: oneOf("deadlineSource", DEADLINE_SOURCES),
    prepareMs: nonNegativeInt("prepareMs"),
    prepareCapMs: nonNegativeInt("prepareCapMs", 15_000),
    prepareOutcome: oneOf("prepareOutcome", PREPARE_OUTCOMES),
    bindingVersion: nonNegativeInt("bindingVersion"),
    handlerRemainingMs: nonNegativeInt("handlerRemainingMs", 15_000),
    callerCandidates: nonNegativeInt("callerCandidates"),
    callerOmitted: nonNegativeInt("callerOmitted"),
    failureStage: oneOf("failureStage", REQUEST_STAGES),
    resultKind: oneOf("resultKind", IMPACT_RESULT_KINDS)
  };
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));
}

export type SymbolQueryTelemetry = {
  exact?: "match" | "miss" | "ambiguous";
  candidates: number;
  sourcePreviews: number;
};

export function symbolExactOutcome(value: unknown): SymbolQueryTelemetry["exact"] {
  return value === "match" || value === "miss" || value === "ambiguous" ? value : undefined;
}

export function parseSymbolQueryTelemetry(value: unknown): SymbolQueryTelemetry | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const row = value as Record<string, unknown>;
  const { candidates, sourcePreviews } = row;
  if (typeof candidates !== "number" || !Number.isSafeInteger(candidates) || candidates < 0
    || typeof sourcePreviews !== "number" || !Number.isSafeInteger(sourcePreviews) || sourcePreviews < 0
    || sourcePreviews > candidates) return undefined;
  const exact = symbolExactOutcome(row.exact);
  return { candidates, sourcePreviews, ...(exact !== undefined ? { exact } : {}) };
}
