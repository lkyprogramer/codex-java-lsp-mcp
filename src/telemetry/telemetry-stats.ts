// input: The tool telemetry directory (impact-YYYYMMDD.jsonl written by impact-telemetry.ts) and a window.
// output: Per tool/operation/backend call counts, success rate, latency percentiles, error codes, index states,
//         java_impact plan return rate, cold paths apart from merely slow calls, live JDT use, and token cost over
//         the calls that reported one; plus the slowest calls; as text or JSON.
// pos: Read-only owner diagnostics behind `daemonctl.sh stats`. Never touches the daemon or the index.
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { parseRequestDiagnostics, parseSymbolQueryTelemetry, type RequestDiagnostics, type SymbolQueryTelemetry } from "./request-diagnostics.js";

const DAY_MS = 86400000;
const FILE_PATTERN = /^impact-(\d{4})(\d{2})(\d{2})\.jsonl$/;
const SLOWEST = 10;
const REQUEST_METRICS = [
  "prepareMs", "effectiveDeadlineMs", "handlerRemainingMs", "retireWaitMs", "seedCandidateCount"
] as const;
const IMPACT_METRICS = ["stageEntryRemainingMs", "rgSectionsSkipped", "rangeRequests"] as const;
const DIAGNOSTIC_CATEGORIES = [
  ["scopes", "scope", "scope"],
  ["deadlineSources", "deadlineSource", "deadline"],
  ["prepareOutcomes", "prepareOutcome", "prepare"],
  ["failureStages", "failureStage", "failureStage"],
  ["resultKinds", "resultKind", "result"],
  ["retireSteps", "retireStep", "retireStep"],
  ["prepareReasons", "prepareReason", "prepareReason"],
  ["seedStates", "seedState", "seedState"],
  ["requestedPolicies", "requestedPolicy", "requestedPolicy"],
  ["effectivePolicies", "effectivePolicy", "effectivePolicy"],
  ["details", "detail", "detail"],
  ["hadBinding", "hadBinding", "hadBinding"],
  ["sameRoundRepeat", "sameRoundRepeat", "sameRoundRepeat"]
] as const;

export type TelemetryRow = RequestDiagnostics & {
  ts: number; tool: string; operation: string; elapsedMs: number; ok: boolean;
  errorCode?: string; indexState?: string; start?: boolean; backend?: string; repoHash?: string;
  symbolQuery?: SymbolQueryTelemetry;
  /** coldPath: phase-evidenced cold work only; slow: over the recorder's threshold without that evidence. */
  coldPath?: boolean; slow?: boolean; semanticUsed?: boolean; estimatedTokens?: number;
};
/** Missing counts are relative to all calls in the group. */
type SampleSummary = { known: number; missing: number; p50?: number; p95?: number };
type RequestMetric = typeof REQUEST_METRICS[number] | typeof IMPACT_METRICS[number];
type CategoryCounts = Partial<Record<typeof DIAGNOSTIC_CATEGORIES[number][0], Record<string, number>>>;
type RequestDiagnosticsSummary = CategoryCounts & {
  repoHashKnown?: number;
  prepareP95Ms?: number;
  prepareKnown?: number;
  deadlineP50Ms?: number;
  deadlineKnown?: number;
  handlerRemainingP50Ms?: number;
  handlerRemainingKnown?: number;
  metrics: Partial<Record<RequestMetric, SampleSummary>>;
  /** Includes stages with at least one observed duration. */
  impactStages?: Record<string, SampleSummary>;
};
export type GroupStats = {
  tool: string; operation: string; backend?: string; calls: number; ok: number; okRate: number;
  okDenominator: number; okUnknown: number;
  p50Ms: number; p95Ms: number; maxMs: number;
  errorCodes: Record<string, number>; indexStates: Record<string, number>;
  requestDiagnostics?: RequestDiagnosticsSummary;
  symbolQuery?: { sampled: number; exact: Record<string, number>; candidatesP50: number; sourcePreviewsP50: number };
  /** Impact only. Rate excludes successful calls with an unknown result kind. */
  planOutcome?: { returned: number; noPlan: number; errors: number; unknown: number; denominator: number; rate?: number };
  /** Successful PLAN results only. Rate excludes plans without a recorded planDegraded flag. */
  planDegradation?: { degraded: number; full: number; unknown: number; denominator: number; rate?: number };
  /** tokensKnown: calls that reported a cost; tokensP50 is over those only (unknown is not zero). */
  startCalls?: number; coldPath?: number; slow?: number; semanticUsed?: number; tokensKnown?: number; tokensP50?: number;
};
export type TelemetrySummary = {
  since: string; until: string; rows: number; malformed: number; firstTs?: string; lastTs?: string;
  groups: GroupStats[];
  slowest: Array<{ ts: string; tool: string; operation: string; elapsedMs: number; errorCode?: string }>;
};

/**
 * Older rows have no operation: java_symbol becomes "unknown", other tools have none ("-").
 * Rows before 2026-11-19 folded slow calls into coldPath (flagged coldPathHeuristic) and wrote a failed
 * java_impact's missing cost as 0; both are read back as slow / unknown.
 */
export function parseTelemetryRow(line: string): TelemetryRow | undefined {
  let value: unknown;
  // A torn or foreign line is counted as malformed by the caller, never fatal.
  try { value = JSON.parse(line); } catch { return undefined; }
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const row = value as Record<string, unknown>;
  const ts = typeof row.ts === "string" ? Date.parse(row.ts) : Number.NaN;
  const elapsedMs = row.elapsedMs;
  if (!Number.isFinite(ts) || typeof row.tool !== "string" || !row.tool
    || typeof elapsedMs !== "number" || !Number.isFinite(elapsedMs)) return undefined;
  // Counter rows carry ok; java_impact detail rows carry error.
  const ok = typeof row.ok === "boolean" ? row.ok : typeof row.error === "boolean" ? !row.error : undefined;
  if (ok === undefined) return undefined;
  const text = (key: string): string | undefined => {
    const field = row[key];
    return typeof field === "string" && field ? field : undefined;
  };
  const operation = text("operation") ?? (row.tool === "java_symbol" ? "unknown" : "-");
  const backend = text("backend");

  return {
    ts, tool: row.tool, elapsedMs, ok,
    ...parseRequestDiagnostics(row),
    operation,
    ...readSymbolQuery(row, { ok, operation, backend }),
    ...(text("errorCode") ? { errorCode: text("errorCode") } : {}),
    ...(text("indexState") ? { indexState: text("indexState") } : {}),
    ...(typeof row.start === "boolean" ? { start: row.start } : {}),
    ...(backend ? { backend } : {}),
    ...(typeof row.coldPath === "boolean" ? { coldPath: row.coldPath && row.coldPathHeuristic !== true } : {}),
    ...(row.coldPathHeuristic === true ? { slow: true } : {}),
    ...(typeof row.semanticUsed === "boolean" ? { semanticUsed: row.semanticUsed } : {}),
    ...(knownTokens(row) !== undefined ? { estimatedTokens: knownTokens(row) } : {})
  };
}

function readSymbolQuery(
  row: Record<string, unknown>,
  context: { ok: boolean; operation: string; backend: string | undefined }
): Pick<TelemetryRow, "symbolQuery"> {
  if (!context.ok || row.tool !== "java_symbol" || context.operation !== "query" || context.backend !== "static") return {};
  const symbolQuery = parseSymbolQueryTelemetry(row.symbolQuery);
  return symbolQuery ? { symbolQuery } : {};
}

function knownTokens(row: Record<string, unknown>): number | undefined {
  const value = row.estimatedTokens;
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  // Legacy: a failed impact without a cost was written as 0.
  return value === 0 && row.error === true ? undefined : value;
}

/** Nearest-rank percentile of an ascending array; 0 for an empty one. */
export function percentile(sorted: readonly number[], fraction: number): number {
  if (sorted.length === 0) return 0;
  const rank = Math.min(sorted.length, Math.max(1, Math.ceil(fraction * sorted.length)));
  return sorted[rank - 1] ?? 0;
}

export function summarizeTelemetry(rows: readonly TelemetryRow[], window: { since: number; until: number }, malformed = 0): TelemetrySummary {
  const inWindow = rows.filter(row => row.ts >= window.since && row.ts <= window.until).sort((a, b) => a.ts - b.ts);
  const byGroup = new Map<string, TelemetryRow[]>();
  for (const row of inWindow) {
    const key = `${row.tool}\u0000${row.operation}\u0000${row.backend ?? ""}`;
    const bucket = byGroup.get(key);
    if (bucket) bucket.push(row); else byGroup.set(key, [row]);
  }
  const groups = [...byGroup.values()].map(groupStats).sort((a, b) => b.calls - a.calls || a.tool.localeCompare(b.tool)
    || a.operation.localeCompare(b.operation) || (a.backend ?? "").localeCompare(b.backend ?? ""));
  const slowest = [...inWindow].sort((a, b) => b.elapsedMs - a.elapsedMs).slice(0, SLOWEST)
    .map(row => ({ ts: new Date(row.ts).toISOString(), tool: row.tool, operation: row.operation, elapsedMs: row.elapsedMs, ...(row.errorCode ? { errorCode: row.errorCode } : {}) }));
  const first = inWindow[0];
  const last = inWindow[inWindow.length - 1];
  return {
    since: new Date(window.since).toISOString(), until: new Date(window.until).toISOString(),
    rows: inWindow.length, malformed,
    ...(first ? { firstTs: new Date(first.ts).toISOString() } : {}),
    ...(last ? { lastTs: new Date(last.ts).toISOString() } : {}),
    groups, slowest
  };
}

function groupStats(rows: TelemetryRow[]): GroupStats {
  const first = rows[0];
  const latencies = rows.map(row => row.elapsedMs).sort((a, b) => a - b);
  const ok = rows.filter(row => row.ok).length;
  const stats: GroupStats = {
    tool: first?.tool ?? "", operation: first?.operation ?? "",
    ...(first?.backend ? { backend: first.backend } : {}),
    calls: rows.length, ok, okRate: rows.length === 0 ? 0 : ok / rows.length,
    okDenominator: rows.length, okUnknown: 0,
    p50Ms: percentile(latencies, 0.5), p95Ms: percentile(latencies, 0.95), maxMs: latencies[latencies.length - 1] ?? 0,
    errorCodes: count(rows.map(row => row.errorCode)), indexStates: count(rows.map(row => row.indexState))
  };
  const impact = stats.tool === "java_impact";
  const requestDiagnostics = summarizeRequestDiagnostics(rows, impact);
  if (requestDiagnostics) stats.requestDiagnostics = requestDiagnostics;
  if (impact) Object.assign(stats, summarizeImpactOutcomes(rows, ok));
  const symbolQueries = rows.flatMap(row => row.symbolQuery === undefined ? [] : [row.symbolQuery]);
  if (symbolQueries.length > 0) stats.symbolQuery = summarizeSymbolQueries(symbolQueries);
  const starts = rows.filter(row => row.start === true).length;
  if (starts > 0) stats.startCalls = starts;
  if (rows.some(row => row.coldPath !== undefined)) {
    stats.coldPath = rows.filter(row => row.coldPath === true).length;
    stats.slow = rows.filter(row => row.slow === true).length;
  }
  if (rows.some(row => row.semanticUsed !== undefined)) stats.semanticUsed = rows.filter(row => row.semanticUsed === true).length;
  const tokens = rows.flatMap(row => row.estimatedTokens === undefined ? [] : [row.estimatedTokens]).sort((a, b) => a - b);
  if (tokens.length > 0) {
    stats.tokensKnown = tokens.length;
    stats.tokensP50 = percentile(tokens, 0.5);
  }
  return stats;
}

function summarizeImpactOutcomes(rows: readonly TelemetryRow[], ok: number): Required<Pick<GroupStats, "planOutcome" | "planDegradation">> {
  const plans = rows.filter(row => row.ok && row.resultKind === "PLAN");
  const returned = plans.length;
  const unknown = rows.filter(row => row.ok && row.resultKind === undefined).length;
  const classified = rows.length - unknown;
  const knownDegradations = plans.filter(row => row.planDegraded !== undefined);
  const denominator = knownDegradations.length;
  const degraded = knownDegradations.filter(row => row.planDegraded === true).length;
  return {
    planOutcome: {
      returned, noPlan: ok - returned - unknown, errors: rows.length - ok, unknown, denominator: classified,
      ...(classified > 0 ? { rate: returned / classified } : {})
    },
    planDegradation: {
      degraded, full: denominator - degraded, unknown: returned - denominator, denominator,
      ...(denominator > 0 ? { rate: degraded / denominator } : {})
    }
  };
}

function summarizeSymbolQueries(samples: SymbolQueryTelemetry[]): NonNullable<GroupStats["symbolQuery"]> {
  const metric = (key: "candidates" | "sourcePreviews") => percentile(samples.map(sample => sample[key]).sort((a, b) => a - b), 0.5);
  return {
    sampled: samples.length,
    exact: count(samples.map(sample => sample.exact)),
    candidatesP50: metric("candidates"),
    sourcePreviewsP50: metric("sourcePreviews")
  };
}

function summarizeRequestDiagnostics(rows: readonly TelemetryRow[], impact: boolean): RequestDiagnosticsSummary | undefined {
  const categories: CategoryCounts = {};
  for (const [name, field] of DIAGNOSTIC_CATEGORIES) {
    const counts = count(rows.map(row => row[field]));
    if (Object.keys(counts).length > 0) categories[name] = counts;
  }
  const metricNames = impact ? [...REQUEST_METRICS, ...IMPACT_METRICS] : REQUEST_METRICS;
  const metrics: RequestDiagnosticsSummary["metrics"] = {};
  for (const metric of metricNames) {
    const samples = summarizeSamples(rows.map(row => row[metric]));
    if (impact || samples.known > 0) metrics[metric] = samples;
  }
  if (!impact && !Object.keys(categories).length && !Object.keys(metrics).length) return undefined;
  const prepare = metrics.prepareMs;
  const deadline = metrics.effectiveDeadlineMs;
  const handlerRemaining = metrics.handlerRemainingMs;
  return {
    ...categories, metrics,
    ...(impact ? { impactStages: summarizeImpactStages(rows) } : {}),
    ...(categories.scopes?.repo ? { repoHashKnown: rows.filter(row => row.scope === "repo" && row.repoHash).length } : {}),
    ...(prepare?.known ? { prepareKnown: prepare.known, prepareP95Ms: prepare.p95 } : {}),
    ...(deadline?.known ? { deadlineKnown: deadline.known, deadlineP50Ms: deadline.p50 } : {}),
    ...(handlerRemaining?.known ? {
      handlerRemainingKnown: handlerRemaining.known, handlerRemainingP50Ms: handlerRemaining.p50
    } : {})
  };
}

function summarizeImpactStages(rows: readonly TelemetryRow[]): Record<string, SampleSummary> {
  const stageSamples = new Map<string, number[]>();
  for (const row of rows) {
    for (const [stage, value] of Object.entries(row.impactStageMs ?? {})) {
      if (value === undefined) continue;
      const samples = stageSamples.get(stage);
      if (samples) samples.push(value); else stageSamples.set(stage, [value]);
    }
  }
  return Object.fromEntries([...stageSamples].map(([stage, samples]) => [stage, summarizeSamples(samples, rows.length)]));
}

function summarizeSamples(values: readonly (number | undefined)[], total = values.length): SampleSummary {
  const sorted = values.filter(value => value !== undefined).sort((a, b) => a - b);
  const known = sorted.length;
  return { known, missing: total - known, ...(known ? { p50: percentile(sorted, 0.5), p95: percentile(sorted, 0.95) } : {}) };
}

function count(values: ReadonlyArray<string | boolean | undefined>): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const value of values) {
    if (value === undefined || value === "") continue;
    const key = String(value);
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return counts;
}

/** Reads only day files that can hold rows at or after `since` (file days are UTC, as written). */
export async function readTelemetryDir(dir: string, since: number): Promise<{ rows: TelemetryRow[]; malformed: number; files: number }> {
  const sinceDay = Math.floor(since / DAY_MS) * DAY_MS;
  const names = (await readdir(dir)).filter(name => {
    const match = FILE_PATTERN.exec(name);
    return match !== null && Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])) >= sinceDay;
  }).sort();
  const rows: TelemetryRow[] = [];
  let malformed = 0;
  for (const name of names) {
    for (const line of (await readFile(path.join(dir, name), "utf8")).split("\n")) {
      if (!line.trim()) continue;
      const row = parseTelemetryRow(line);
      if (row) rows.push(row); else malformed += 1;
    }
  }
  return { rows, malformed, files: names.length };
}

export function formatSummary(summary: TelemetrySummary): string {
  const lines = [
    `window ${summary.since} .. ${summary.until}; ${summary.rows} calls${summary.firstTs ? ` (first ${summary.firstTs}, last ${summary.lastTs})` : ""}; malformed lines ${summary.malformed}`,
    "",
    ["tool", "operation", "calls", "ok%", "p50ms", "p95ms", "maxms", "errors", "indexState", "extra"].join("\t")
  ];
  for (const group of summary.groups) {
    const plan = group.planOutcome;
    const degradation = group.planDegradation;
    const symbol = group.symbolQuery;
    const extra = [
      `ok=${group.ok}/${group.okDenominator} okUnknown=${group.okUnknown}`,
      plan ? `plan%=${formatRate(plan.rate)}(${plan.returned}/${plan.denominator}) noPlan=${plan.noPlan} errors=${plan.errors} unknown=${plan.unknown}` : "",
      degradation ? `degraded%=${formatRate(degradation.rate)}(${degradation.degraded}/${degradation.denominator}) full=${degradation.full} unknown=${degradation.unknown}` : "",
      group.startCalls !== undefined ? `start=${group.startCalls}` : "",
      group.coldPath !== undefined ? `cold=${group.coldPath} slow=${group.slow ?? 0}` : "",
      group.semanticUsed !== undefined ? `jdtUsed=${group.semanticUsed}` : "",
      group.tokensP50 !== undefined ? `tokensP50=${group.tokensP50}(n=${group.tokensKnown ?? 0})` : "",
      symbol ? `symbolQuery=${symbol.sampled} exact=${pairs(symbol.exact)} candidatesP50=${symbol.candidatesP50} sourcePreviewsP50=${symbol.sourcePreviewsP50}` : "",
      formatRequestDiagnostics(group.requestDiagnostics)
    ].filter(Boolean).join(" ");
    lines.push([group.tool, group.backend ? `${group.operation}/${group.backend}` : group.operation, group.calls, (group.okRate * 100).toFixed(1), group.p50Ms, group.p95Ms, group.maxMs,
      pairs(group.errorCodes), pairs(group.indexStates), extra || "-"].join("\t"));
  }
  lines.push("", `slowest ${summary.slowest.length}:`);
  for (const row of summary.slowest) lines.push(`  ${row.ts}\t${row.tool}\t${row.operation}\t${row.elapsedMs}ms${row.errorCode ? `\t${row.errorCode}` : ""}`);
  return `${lines.join("\n")}\n`;
}

function formatRate(rate: number | undefined): string {
  return rate === undefined ? "n/a" : (rate * 100).toFixed(1);
}

function formatRequestDiagnostics(diagnostics?: RequestDiagnosticsSummary): string {
  if (!diagnostics) return "";
  const categories = DIAGNOSTIC_CATEGORIES.flatMap(([key, , name]) => {
    const counts = diagnostics[key];
    return counts ? [`${name}=${pairs(counts)}`] : [];
  });
  const metrics = [
    ["prepareP95ms", diagnostics.prepareP95Ms, diagnostics.prepareKnown],
    ["deadlineP50ms", diagnostics.deadlineP50Ms, diagnostics.deadlineKnown],
    ["handlerRemainingP50ms", diagnostics.handlerRemainingP50Ms, diagnostics.handlerRemainingKnown]
  ] as const;
  return [
    ...categories,
    ...metrics.flatMap(([name, value, samples]) => value === undefined ? [] : [`${name}=${value}(n=${samples})`]),
    ...Object.entries(diagnostics.metrics).map(([name, samples]) => formatSamples(name, samples)),
    ...Object.entries(diagnostics.impactStages ?? {}).map(([name, samples]) => formatSamples(name, samples)),
    diagnostics.repoHashKnown === undefined ? "" : `repoHashKnown=${diagnostics.repoHashKnown}`
  ].filter(Boolean).join(" ");
}

function formatSamples(name: string, samples: SampleSummary): string {
  const quantiles = samples.known > 0 ? `,p50=${samples.p50},p95=${samples.p95}` : "";
  return `${name}(n=${samples.known},missing=${samples.missing}${quantiles})`;
}

function pairs(counts: Record<string, number>): string {
  const entries = Object.entries(counts).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  return entries.length === 0 ? "-" : entries.map(([key, value]) => `${key}=${value}`).join(",");
}

export function parseStatsArgs(argv: readonly string[]): { dir: string; sinceDays: number; json: boolean } {
  let values: { dir?: string; since?: string; json: boolean };
  try {
    ({ values } = parseArgs({
      args: [...argv],
      options: {
        dir: { type: "string" },
        since: { type: "string" },
        json: { type: "boolean", default: false }
      },
      strict: true,
      allowPositionals: false
    }));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    const message = error instanceof Error ? error.message : String(error);
    if (code === "ERR_PARSE_ARGS_INVALID_OPTION_VALUE") {
      if (message.includes("--since")) throw new Error("--since must be 1d..365d", { cause: error });
      if (message.includes("--dir")) throw new Error("--dir <absolute telemetry directory> is required", { cause: error });
    }
    throw new Error(`unknown argument: ${message}`, { cause: error });
  }
  let sinceDays = 7;
  if (values.since !== undefined) {
    const match = /^(\d{1,3})d$/.exec(values.since);
    const days = match ? Number(match[1]) : 0;
    if (days < 1 || days > 365) throw new Error("--since must be 1d..365d");
    sinceDays = days;
  }
  const { dir, json } = values;
  if (!dir || !path.isAbsolute(dir)) throw new Error("--dir <absolute telemetry directory> is required");
  return { dir, sinceDays, json };
}

export async function runStats(argv: readonly string[], now = Date.now()): Promise<string> {
  const options = parseStatsArgs(argv);
  const since = now - options.sinceDays * DAY_MS;
  const { rows, malformed } = await readTelemetryDir(options.dir, since);
  const summary = summarizeTelemetry(rows, { since, until: now }, malformed);
  return options.json ? `${JSON.stringify(summary, null, 2)}\n` : formatSummary(summary);
}

if (process.argv[1]?.endsWith("/telemetry-stats.js")) {
  runStats(process.argv.slice(2)).then(output => { process.stdout.write(output); }, (error: unknown) => {
    console.error(`[codex-java-lsp] stats failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 2;
  });
}
