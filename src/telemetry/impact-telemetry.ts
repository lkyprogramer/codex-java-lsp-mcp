// input: Public MCP tool name, args, handler result, and elapsed time.
// output: Local JSONL usage metadata under cache-base/telemetry (or an override dir).
// pos: Fail-open recorder; never throws into the tool path and never writes source text.
import { AsyncLocalStorage } from "node:async_hooks";
import { appendFileSync, mkdirSync, readdirSync, unlinkSync } from "node:fs";
import { constants } from "node:os";
import path from "node:path";
import { isCompactImpact } from "../agent-router/output-compact.js";
import { repoCacheBase } from "../repo-layout.js";
import { repoHash } from "../path-utils.js";
import type { DeadlineBudget } from "../runtime/deadline-budget.js";
import { JAVA_INTELLIGENCE_ERROR_CODES } from "../runtime/intelligence-error.js";
import type { ViewState } from "../java-index/snapshot/index-owner.js";
import {
  IMPACT_RESULT_KINDS, REQUESTED_POLICIES, parseRequestDiagnostics, symbolExactOutcome,
  type ImpactStage, type PrepareDiagnostics, type RetireStep, type SymbolQueryTelemetry, type RequestDiagnostics, type RequestStage
} from "./request-diagnostics.js";

type RequestFields = Omit<RequestDiagnostics, "failureStage" | "resultKind"> & {
  stage?: RequestStage;
  indexState?: ViewState;
};
type TelemetryRequestScope = {
  fields: RequestFields;
  repoHash?: string;
  hydratePhases?: Record<string, number>;
  now: () => number;
  recorded?: boolean;
  active?: { stage: ImpactStage; started: number };
  retiring?: { started: number; step: () => RetireStep };
  preparing?: { started: number; read: () => PrepareDiagnostics };
};
const requestScope = new AsyncLocalStorage<TelemetryRequestScope>();

export function withTelemetryRequestScope<T>(fn: () => T, now = () => performance.now()): T {
  return requestScope.run({ fields: {}, now }, fn);
}

export function noteTelemetryRepoHash(repoHashValue: string): void {
  const store = requestScope.getStore();
  if (store && !store.recorded && /^[a-f0-9]{12}$/.test(repoHashValue)) store.repoHash = repoHashValue;
}

export function noteTelemetryRequest(fields: RequestFields): void {
  const store = requestScope.getStore();
  if (store && !store.recorded) Object.assign(store.fields, fields);
}

export function addImpactCount(key: "rgSectionsSkipped" | "rangeRequests", count: number): void {
  const store = requestScope.getStore();
  if (!store || store.recorded || !Number.isSafeInteger(count) || count < 0) return;
  store.fields[key] = (store.fields[key] ?? 0) + count;
}

export function beginRetireWait(step: () => RetireStep): (succeeded: boolean) => void {
  const store = requestScope.getStore();
  if (!store || store.recorded) return () => {};
  const prior = store.fields.stage;
  store.fields.stage = "runtime.retire";
  store.retiring = { started: store.now(), step };
  return succeeded => {
    if (store.recorded || !store.retiring) return;
    const { retireWaitMs, retireStep } = retireSnapshot(store, store.now());
    Object.assign(store.fields, { retireWaitMs, retireStep });
    store.retiring = undefined;
    if (succeeded) store.fields.stage = prior;
  };
}

function retireSnapshot(store: TelemetryRequestScope, now: number): RequestFields {
  if (!store.retiring) return {};
  return { retireWaitMs: (store.fields.retireWaitMs ?? 0) + ms(now - store.retiring.started),
    retireStep: store.retiring.step() };
}

/** A shared round may outlive this request. Capture only its progress as of this wait. */
export function beginPrepareObservation(read: () => PrepareDiagnostics): () => void {
  const store = requestScope.getStore();
  if (!store || store.recorded) return () => {};
  store.preparing = { started: store.now(), read };
  return () => {
    if (store.recorded) return;
    Object.assign(store.fields, read());
    store.preparing = undefined;
  };
}

function impactDurations(store: TelemetryRequestScope, now: number) {
  const durations = { ...store.fields.impactStageMs };
  if (store.active) {
    const { stage, started } = store.active;
    durations[stage] = (durations[stage] ?? 0) + Math.max(0, now - started);
  }
  return durations;
}

/** Preserve the phase where the request budget ran out, even if a collector returns partial evidence. */
export function noteImpactStage(stage: ImpactStage, budget: DeadlineBudget): void {
  const store = requestScope.getStore();
  if (!store || store.recorded) return;
  const remaining = budget.remainingMs();
  if (remaining === 0) return;
  const now = store.now();
  store.fields.impactStageMs = impactDurations(store, now);
  store.fields.stage = stage;
  store.fields.stageEntryRemainingMs = remaining;
  store.active = { stage, started: now };
}

export function noteTelemetryHydratePhases(phases: Record<string, number>): void {
  const store = requestScope.getStore();
  if (!store || store.recorded || !phases) return;
  store.hydratePhases = { ...store.hydratePhases, ...phases };
}

const DAY_MS = 86400000;
const COLD_MS = 2000;

export type ToolCounterRecord = RequestDiagnostics & {
  ts: string; tool: string; elapsedMs: number; ok: boolean;
  repoHash?: string; start?: boolean; errorCode?: string;
  /** java_symbol operation as resolved by the tool (explicit, else query/position by `query`). */
  operation?: string;
  /** indexView.state of the answer (FRESH|STALE|NOT_READY) when the tool reported one. */
  indexState?: string;
  /** java_symbol requested backend. Legacy attempts remain visible as jdt. */
  backend?: "static" | "jdt";
};
export type ImpactDetailRecord = RequestDiagnostics & {
  ts: string; tool: string; repoHash: string; mode?: string; verbosity?: string;
  /** Absent when the answer carried no cost (a failure, or no real impact run): unknown, never zero. */
  phaseMs?: Record<string, number>;
  anchorsCount: number; readPlanItems: number; plannedSourceBytes?: number; estimatedTokens?: number;
  /** coldPath is true for phase-evidenced cold work and, flagged by coldPathHeuristic, for a slow call without it. */
  elapsedMs: number; coldPath: boolean; coldPathHeuristic?: boolean; error: boolean;
  errorCode?: string; indexState?: string;
  /** Requested semanticPolicy (default auto) and whether live JDT actually took part in the answer. */
  semanticPolicy: string; semanticUsed?: boolean;
};
export type TelemetrySink = { record(row: Record<string, unknown>): void; flush(): void };
export type ImpactTelemetryOptions = {
  dir?: string; now?: () => Date; appendFile?: (file: string, data: string) => void;
  enabled?: boolean; maxBuffer?: number; flushEveryMs?: number; env?: NodeJS.ProcessEnv;
  series?: "impact" | "worktree";
};

export function telemetryEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.JAVA_LSP_TELEMETRY !== "0";
}

export function telemetryDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.JAVA_LSP_TELEMETRY_DIR?.trim();
  return override ? path.resolve(override) : path.join(repoCacheBase(env), "telemetry");
}

export function buildToolCounter(input: {
  tool: string; elapsedMs: number; ok: boolean; now?: Date;
  repoHash?: string; start?: boolean; errorCode?: string; operation?: string; indexState?: string;
  backend?: "static" | "jdt";
}): ToolCounterRecord {
  return {
    ts: (input.now ?? new Date()).toISOString(),
    tool: input.tool,
    elapsedMs: ms(input.elapsedMs),
    ok: input.ok,
    ...(input.repoHash ? { repoHash: input.repoHash } : {}),
    ...(input.start !== undefined ? { start: input.start } : {}),
    ...(input.errorCode ? { errorCode: input.errorCode } : {}),
    ...(input.operation ? { operation: input.operation } : {}),
    ...(input.indexState ? { indexState: input.indexState } : {}),
    ...(input.backend ? { backend: input.backend } : {})
  };
}

function allowedPhaseCosts(phaseMs: Record<string, unknown>) {
  const costs: Record<string, number> = {};
  for (const name of ["resolveAnchors", "importGraph", "typeReference", "rg", "frameworkEvidence", "relationshipEvidence", "buildReadPlan"]) {
    const duration = known(phaseMs[name]);
    if (duration !== undefined && duration >= 0) costs[name] = ms(duration);
  }
  return Object.keys(costs).length ? { phaseMs: costs } : {};
}

function targetCount(args: Record<string, unknown>): number {
  if (Array.isArray(args.anchors)) return args.anchors.length;
  return typeof args.symbol === "string" || (typeof args.file === "string" && args.line != null) ? 1 : 0;
}

// Failed requests can still carry raw legacy values through the loose MCP schema.
function impactVerbosity({ detail, verbosity }: Record<string, unknown>): string | undefined {
  if (detail !== undefined && detail !== "compact" && detail !== "summary" && detail !== "diagnostic") return undefined;
  if (verbosity !== undefined && verbosity !== "compact" && verbosity !== "standard" && verbosity !== "diagnostic") return undefined;
  const mapped = detail === "summary" ? "standard" : detail;
  if (mapped !== undefined && verbosity !== undefined && mapped !== verbosity) return undefined;
  return mapped ?? verbosity ?? "compact";
}

export function buildImpactDetail(input: {
  args: unknown; value: unknown; elapsedMs: number; endedAt?: number; error: boolean; now?: Date; errorCode?: string;
}): ImpactDetailRecord {
  const args = obj(input.args);
  const value = obj(input.value);
  const cost = obj(value.cost);
  const phaseMs = {
    ...obj(obj(value.metrics).phaseMs),
    ...(requestScope.getStore()?.hydratePhases ?? {})
  };
  const elapsedMs = ms(input.elapsedMs);
  const phaseCold = Object.keys(phaseMs).some(key =>
    /hydrate|coldbuild|cold-build|cold_build|siblingcopy|reconcilewait/i.test(key)
  );
  const coldPathHeuristic = !phaseCold && elapsedMs > COLD_MS;
  const request = requestDiagnosticFields(input.error, input.endedAt);
  const indexState = indexStateOf(value) ?? request.indexState;
  const resultKind = input.error ? undefined : IMPACT_RESULT_KINDS.find(kind => kind === value.status)
    ?? (isCompactImpact(value) || value.version === 6 || value.version === 7 ? "PLAN" : undefined);
  const plannedSourceBytes = known(cost.readBytes ?? cost.plannedSourceBytes);
  const estimatedTokens = known(cost.estimatedTokens);
  const semanticUsed = obj(value.semantic).used;
  return {
    ts: (input.now ?? new Date()).toISOString(),
    tool: "java_impact",
    ...request,
    ...(resultKind ? { resultKind } : {}),
    repoHash: resolveRepoHash(args, value),
    mode: ["minimal", "balanced", "precision", "recall"].find(mode => mode === args.mode),
    verbosity: impactVerbosity(args),
    anchorsCount: targetCount(args),
    ...allowedPhaseCosts(phaseMs),
    readPlanItems: readPlanItemCount(value),
    ...(plannedSourceBytes !== undefined ? { plannedSourceBytes } : {}),
    ...(estimatedTokens !== undefined ? { estimatedTokens } : {}),
    elapsedMs,
    coldPath: phaseCold || coldPathHeuristic,
    ...(coldPathHeuristic ? { coldPathHeuristic: true } : {}),
    error: input.error,
    ...(input.errorCode ? { errorCode: input.errorCode } : {}),
    ...(indexState ? { indexState } : {}),
    semanticPolicy: REQUESTED_POLICIES.find(policy => policy === args.semanticPolicy) ?? "auto",
    ...(typeof semanticUsed === "boolean" ? { semanticUsed } : {})
  };
}

export function createImpactTelemetry(options: ImpactTelemetryOptions = {}): TelemetrySink {
  const env = options.env ?? process.env;
  const enabled = options.enabled ?? telemetryEnabled(env);
  const dir = options.dir ?? telemetryDir(env);
  const series = options.series ?? "impact";
  const now = options.now ?? (() => new Date());
  const append = options.appendFile ?? ((file, data) => {
    mkdirSync(path.dirname(file), { recursive: true });
    appendFileSync(file, data);
  });
  const maxBuffer = options.maxBuffer ?? 50;
  const buffer: string[] = [];
  let pendingFlush: NodeJS.Timeout | undefined;
  if (enabled) gcOldFiles(dir, now(), series);
  const flush = (): void => {
    if (pendingFlush) clearTimeout(pendingFlush);
    pendingFlush = undefined;
    if (!enabled || buffer.length === 0) return;
    const stamp = now();
    const file = path.join(dir, `${series}-${stamp.getUTCFullYear()}${pad(stamp.getUTCMonth() + 1)}${pad(stamp.getUTCDate())}.jsonl`);
    try { append(file, `${buffer.splice(0).join("\n")}\n`); } catch { /* drop */ }
  };
  const flushMs = options.flushEveryMs ?? 5000;
  if (enabled && flushMs > 0 && series === "impact") setInterval(flush, flushMs).unref();
  return {
    record(row: Record<string, unknown>): void {
      if (!enabled) return;
      try {
        buffer.push(JSON.stringify(row));
        if (buffer.length >= maxBuffer) flush();
        else if (series === "worktree" && flushMs > 0 && !pendingFlush) pendingFlush = setTimeout(flush, flushMs).unref();
      } catch { /* drop */ }
    },
    flush
  };
}

let defaultSink: TelemetrySink | undefined;
let beforeExitBound = false;

export function resetImpactTelemetryForTests(): void {
  defaultSink?.flush();
  defaultSink = undefined;
}

export function recordToolInvocation(input: {
  tool: string; args: unknown; value: unknown; elapsedMs: number; endedAt?: number; error: boolean;
  sink?: TelemetrySink; env?: NodeJS.ProcessEnv; now?: Date; failure?: unknown;
}): void {
  const store = requestScope.getStore();
  if (store?.recorded) return;
  if (store) store.recorded = true;
  try {
    const env = input.env ?? process.env;
    if (!telemetryEnabled(env)) return;
    const errorCode = input.error ? toolErrorCode(input.failure, input.value) : undefined;
    const args = obj(input.args);
    const operation = input.tool === "java_symbol" ? symbolOperation(args) : undefined;
    const backend = input.tool === "java_symbol" ? symbolBackend(args) : undefined;
    const value = obj(input.value);
    const symbolQuery = !input.error && operation === "query" && backend === "static" ? summarizeSymbolQuery(value) : undefined;
    const row = input.tool === "java_impact"
      ? buildImpactDetail({ ...input, errorCode })
      : { ...requestDiagnosticFields(input.error, input.endedAt), ...buildToolCounter({
        tool: input.tool,
        elapsedMs: input.elapsedMs,
        ok: !input.error,
        now: input.now,
        repoHash: requestScope.getStore()?.repoHash,
        ...(input.tool === "java_status" ? { start: args.start === true } : {}),
        operation,
        backend,
        indexState: indexStateOf(value),
        errorCode
      }), ...(symbolQuery !== undefined ? { symbolQuery } : {}) };
    // First-use directory maintenance must not extend the last request stage.
    (input.sink ?? defaultSinkFor(env)).record(row);
  } catch { /* Telemetry failures must not affect the tool response. */ }
  finally {
    if (store) {
      store.preparing = undefined;
      store.retiring = undefined;
      store.active = undefined;
    }
  }
}

function summarizeSymbolQuery(value: Record<string, unknown>): SymbolQueryTelemetry | undefined {
  if ((value.schemaVersion !== "java-discovery/v1" && value.schemaVersion !== "java-discovery/v2") || !Array.isArray(value.candidates)) return undefined;
  const exact = symbolExactOutcome(value.exact);
  const sourcePreviews = value.candidates.filter(candidate => {
    const item = obj(candidate);
    return item.previewKind === "source" && str(item.preview) !== undefined;
  }).length;
  return { ...(exact !== undefined ? { exact } : {}), candidates: value.candidates.length, sourcePreviews };
}

function defaultSinkFor(env: NodeJS.ProcessEnv): TelemetrySink {
  if (!defaultSink) {
    defaultSink = createImpactTelemetry({ env });
    if (!beforeExitBound) {
      beforeExitBound = true;
      // "exit", not "beforeExit": the daemon ends with process.exit, which skips beforeExit; append is sync.
      process.once("exit", () => defaultSink?.flush());
    }
  }
  return defaultSink;
}

function gcOldFiles(dir: string, now: Date, series: NonNullable<ImpactTelemetryOptions["series"]>): void {
  try {
    mkdirSync(dir, { recursive: true });
    const cutoff = now.getTime() - 30 * DAY_MS;
    for (const name of readdirSync(dir)) {
      const match = name.match(/^(impact|worktree)-(\d{8})\.jsonl$/);
      if (match?.[1] !== series) continue;
      const stamp = match[2];
      const fileTime = Date.UTC(Number(stamp.slice(0, 4)), Number(stamp.slice(4, 6)) - 1, Number(stamp.slice(6, 8)));
      if (fileTime < cutoff) unlinkSync(path.join(dir, name));
    }
  } catch { /* drop */ }
}

function requestDiagnosticFields(error: boolean, endedAt?: number): RequestDiagnostics & { indexState?: ViewState } {
  const store = requestScope.getStore();
  if (!store) return {};
  const now = endedAt ?? store.now();
  const fields = { ...store.fields, ...retireSnapshot(store, now) };
  if (store.preparing) Object.assign(fields, store.preparing.read(), { prepareMs: ms(now - store.preparing.started) });
  if (store.active) {
    fields.impactStageMs = Object.fromEntries(Object.entries(impactDurations(store, now)).map(([stage, duration]) => [stage, ms(duration)]));
  }
  const diagnostics = parseRequestDiagnostics({ ...fields, failureStage: error ? fields.stage : undefined });
  return fields.indexState ? { ...diagnostics, indexState: fields.indexState } : diagnostics;
}

function resolveRepoHash(args: Record<string, unknown>, value: Record<string, unknown>): string {
  const scope = requestScope.getStore();
  if (scope?.repoHash) return scope.repoHash;
  if (scope?.fields.scope === "repo") return "";
  if (typeof value.repoHash === "string" && /^[a-f0-9]{12}$/.test(value.repoHash)) return value.repoHash;
  const repoRoot = typeof args.repoRoot === "string" ? args.repoRoot : "";
  return repoRoot ? repoHash(repoRoot) : "";
}

function readPlanItemCount(value: Record<string, unknown>): number {
  if (Array.isArray(value.readPlan)) return value.readPlan.length;
  const contexts = value.contexts;
  if (!Array.isArray(contexts)) return 0;
  let count = 0;
  for (const item of contexts) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const spans = (item as { spans?: unknown }).spans;
    if (Array.isArray(spans) && spans.length > 0) count += 1;
  }
  return count;
}

function toolErrorCode(failure: unknown, value: unknown): string | undefined {
  if (failure && typeof failure === "object" && "code" in failure && isErrorCode(failure.code)) {
    return failure.code;
  }
  const message = failure instanceof Error ? failure.message : typeof failure === "string" ? failure : "";
  if (/requires anchors|file\/line\/column/i.test(message)) return "INVALID_INPUT";
  if (/deadline exceeded|timed out/i.test(message)) return "DEADLINE_EXCEEDED";
  if (/INDEX_PARTIAL|VACUUM INTO|Java index client is not open/i.test(message)) return "INDEX_PARTIAL";
  const record = obj(value);
  if (isErrorCode(record.errorCode)) return record.errorCode;
  return message ? "QUERY_FAILED" : undefined;
}

const RECORDED_ERROR_CODES = new Set<string>([
  ...JAVA_INTELLIGENCE_ERROR_CODES, "STALE_SESSION", "QUERY_FAILED", ...Object.keys(constants.errno)
]);

function isErrorCode(value: unknown): value is string {
  return typeof value === "string" && RECORDED_ERROR_CODES.has(value);
}

function symbolOperation(args: Record<string, unknown>): string | undefined {
  if (args.operation === undefined) return args.query ? "query" : "position";
  return ["query", "position", "references", "outline", "evidence"].find(name => name === args.operation);
}

/** Classify the requested route, including legacy requests that will be rejected. */
export function symbolBackend(args: Record<string, unknown>): "static" | "jdt" {
  const operation = symbolOperation(args);
  return args.backend === "jdt" || operation === "position" || operation === "references" ? "jdt" : "static";
}

function indexStateOf(value: Record<string, unknown>): string | undefined {
  const state = obj(value.indexView).state;
  return state === "FRESH" || state === "STALE" || state === "NOT_READY" ? state : undefined;
}

function pad(value: number): string { return String(value).padStart(2, "0"); }
function ms(value: number): number { return Math.max(0, Math.round(value)); }
function obj(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
function str(value: unknown): string | undefined { return typeof value === "string" && value ? value : undefined; }
function known(value: unknown): number | undefined { return typeof value === "number" && Number.isFinite(value) ? value : undefined; }
