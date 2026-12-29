import { readSourceRootCounts } from "../../index-builder/progress.js";
import type { JavaIndexStatus, JavaTypeLookupResult, SourceRootCoverage } from "../index-types.js";
import { prepareCached, type IndexDatabase } from "./driver.js";

export function readCoverageRows(db: IndexDatabase): SourceRootCoverage[] {
  const rows = prepareCached(
    db,
    "SELECT root AS root, state AS state, generation AS generation FROM source_root_coverage"
  ).all() as Array<{
    root: string;
    state: string;
    generation: number | bigint;
  }>;
  const counts = readSourceRootCounts(db);
  return rows.map(row => ({
    root: row.root,
    generation: Number(row.generation),
    state: row.state as SourceRootCoverage["state"],
    discoveredFiles: counts[row.root]?.discoveredFiles ?? 0,
    indexedFiles: counts[row.root]?.indexedFiles ?? 0,
    failedFiles: counts[row.root]?.failedFiles ?? 0,
    recoveredFiles: counts[row.root]?.recoveredFiles ?? 0,
    extractorVersion: counts[row.root]?.extractorVersion ?? ""
  }));
}

export function coverageStateFor(
  coverage: readonly SourceRootCoverage[],
  indexedGeneration: number,
  root: string
): SourceRootCoverage["state"] {
  const entry = coverage.find(candidate => candidate.root === root);
  if (!entry) return "UNKNOWN";
  if (entry.state === "COMPLETE" && entry.generation !== indexedGeneration) return "DEGRADED";
  return entry.state;
}

export function worstTypeLookupCoverage(
  coverage: readonly SourceRootCoverage[],
  indexedGeneration: number
): "COMPLETE" | "PARTIAL" | "DEGRADED" {
  const rank = (state: "COMPLETE" | "PARTIAL" | "DEGRADED"): number =>
    state === "COMPLETE" ? 0 : state === "PARTIAL" ? 1 : 2;
  let worst: "COMPLETE" | "PARTIAL" | "DEGRADED" = coverage.length === 0 ? "DEGRADED" : "COMPLETE";
  for (const entry of coverage) {
    const mapped: "COMPLETE" | "PARTIAL" | "DEGRADED" = entry.generation !== indexedGeneration
      ? "DEGRADED"
      : entry.state === "COMPLETE"
        ? "COMPLETE"
        : entry.state === "BUILDING"
          ? "PARTIAL"
          : "DEGRADED";
    if (rank(mapped) > rank(worst)) worst = mapped;
  }
  return worst;
}

export function withUnresolvedCoverage(
  result: JavaTypeLookupResult,
  coverage: readonly SourceRootCoverage[],
  indexedGeneration: number
): JavaTypeLookupResult {
  return result.state === "UNRESOLVED"
    ? { ...result, coverage: worstTypeLookupCoverage(coverage, indexedGeneration) }
    : result;
}

export function emptyStatus(state: JavaIndexStatus["state"] = "NEW"): JavaIndexStatus {
  return {
    state,
    indexedGeneration: 0,
    files: 0,
    types: 0,
    methods: 0,
    edges: 0,
    snapshotBytes: 0,
    pendingForeground: 0,
    pendingBackground: 0,
    coverage: [],
    resourceCoverage: []
  };
}
