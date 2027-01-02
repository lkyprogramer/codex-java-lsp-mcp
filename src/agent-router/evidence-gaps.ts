import type { ImpactOptions, ResolvedAnchor } from "../agent-types.js";
import { unique } from "./candidate-helpers.js";

type EvidenceGapCategory = "operational" | "boilerplate";

type EvidenceGapDefinition = {
  readonly id: string;
  readonly full: string;
  readonly short: string;
  readonly category: EvidenceGapCategory;
  readonly preserveInCompact?: boolean;
};

export const EVIDENCE_GAP_DEFINITIONS = {
  COMPILE_TEST: {
    id: "COMPILE_TEST",
    full: "Run Gradle compile/test before claiming behavior.",
    short: "Run compile/test before claims.",
    category: "boilerplate"
  },
  FRAMEWORK_WIRING: {
    id: "FRAMEWORK_WIRING",
    full: "Framework wiring (e.g. Spring injection/call paths) is covered by JavaIndex facts where resolvable; use rg/runtime evidence for SQL/XML/YAML, logs, external config, and DB state.",
    short: "Check rg/runtime evidence for wiring and DB/config.",
    category: "boilerplate"
  },
  SOURCE_FACTS_FALLBACK: {
    id: "SOURCE_FACTS_FALLBACK",
    full: "Some source facts used the degraded fallback because JavaIndex facts were unavailable.",
    short: "Some source facts used fallback evidence.",
    category: "operational"
  },
  PERSISTENCE_CONFIG: {
    id: "PERSISTENCE_CONFIG",
    full: "Review persistence/config evidence in the returned files (role=config or framework) before changing behavior.",
    short: "Review persistence/config evidence.",
    category: "boilerplate"
  },
  TESTS_DEFERRED: {
    id: "TESTS_DEFERRED",
    full: "Tests are returned as lower-priority candidates; use testReadMode=priority when verification planning is the main task.",
    short: "Tests are lower-priority; use testReadMode=priority for verification.",
    category: "boilerplate"
  },
  LOMBOK_INCOMPLETE: {
    id: "LOMBOK_INCOMPLETE",
    full: "Static analysis may miss Lombok-generated members on types in scope. Verify with a build before assuming a member is absent.",
    short: "Static analysis may miss Lombok-generated members.",
    category: "operational",
    preserveInCompact: true
  }
} as const satisfies Record<string, EvidenceGapDefinition>;

const SHORT_GAP_BY_FULL = new Map<string, string>(
  Object.values(EVIDENCE_GAP_DEFINITIONS).map(entry => [entry.full, entry.short])
);

const BOILERPLATE_GAPS = new Set<string>(
  Object.values(EVIDENCE_GAP_DEFINITIONS)
    .filter(entry => entry.category === "boilerplate")
    .flatMap(entry => [entry.full, entry.short])
);

const SOURCE_FACT_FALLBACK_GAPS = new Set<string>([
  EVIDENCE_GAP_DEFINITIONS.SOURCE_FACTS_FALLBACK.full,
  EVIDENCE_GAP_DEFINITIONS.SOURCE_FACTS_FALLBACK.short
]);

const LOMBOK_GAPS = new Set<string>([
  EVIDENCE_GAP_DEFINITIONS.LOMBOK_INCOMPLETE.full,
  EVIDENCE_GAP_DEFINITIONS.LOMBOK_INCOMPLETE.short
]);

const PER_FILE_UNCOVERED_GAP_PATTERN = /^(?:Uncovered lines|Anchor lines) .+ in .+; (?:read-range planning did not complete|the plan is partial|read plan partial)\.$/;
const FILE_ONLY_OR_READ_PLAN_PATTERN = /file-only plan|read-range|read-plan|read plan|shortlist capacity|read file budget|readPlanMaxItems|uncovered lines|uncovered positions/i;
const PROVIDER_TIMEOUT_OR_FAILURE_PATTERN = /evidence partial|lexical search incomplete|\b(?:timed out|timeout|failed)\b/i;
const MAX_SUMMARY_PER_FILE_UNCOVERED_GAPS = 3;

export function shortEvidenceGap(gap: string): string {
  return SHORT_GAP_BY_FULL.get(gap) ?? gap;
}

function isBoilerplateGap(gap: string): boolean {
  return BOILERPLATE_GAPS.has(gap);
}

/**
 * Severity rank for summary-mode warning ordering (lower is higher priority):
 * 0: provider timeouts and failures
 * 1: file-only fallback and read-plan caps / range misses / other operational warnings
 * 2: Lombok and source-fact fallbacks
 * 3: static boilerplate reminders
 */
function evidenceGapSeverity(gap: string): number {
  if (isBoilerplateGap(gap)) return 3;
  if (LOMBOK_GAPS.has(gap) || gap.includes("Lombok") || SOURCE_FACT_FALLBACK_GAPS.has(gap)) return 2;
  if (PER_FILE_UNCOVERED_GAP_PATTERN.test(gap)) return 1;
  if (PROVIDER_TIMEOUT_OR_FAILURE_PATTERN.test(gap)) return 0;
  if (FILE_ONLY_OR_READ_PLAN_PATTERN.test(gap)) return 1;
  return 1;
}

/**
 * Orders evidence gaps by severity, preserves distinct operational degradation
 * warnings without silent drops (summarizing excess per-file uncovered-position
 * notices so file-only fallbacks stay bounded), fills remaining slots up to
 * `limit` with boilerplate reminders, and reports how many entries were clipped.
 */
export function selectSummaryEvidenceGaps(
  gaps: readonly string[],
  limit: number
): { gaps: string[]; omitted: number } {
  const shortened = unique(gaps.map(shortEvidenceGap));
  const sorted = shortened
    .map((gap, index) => ({ gap, index, severity: evidenceGapSeverity(gap) }))
    .sort((left, right) => left.severity - right.severity || left.index - right.index);
  const rawOperational = sorted.filter(item => item.severity < 3).map(item => item.gap);
  const boilerplate = sorted.filter(item => item.severity === 3).map(item => item.gap);

  const operational: string[] = [];
  let perFileUncovered = 0;
  let collapsedPerFileUncovered = 0;
  for (const gap of rawOperational) {
    if (PER_FILE_UNCOVERED_GAP_PATTERN.test(gap)) {
      perFileUncovered += 1;
      if (perFileUncovered <= MAX_SUMMARY_PER_FILE_UNCOVERED_GAPS) {
        operational.push(gap);
      } else {
        collapsedPerFileUncovered += 1;
      }
    } else {
      operational.push(gap);
    }
  }
  if (collapsedPerFileUncovered > 0) {
    operational.push(
      `Additional files with uncovered positions: ${collapsedPerFileUncovered}. See diagnostic for paths and lines.`
    );
  }

  const remainingSlots = Math.max(0, limit - operational.length);
  const visibleBoilerplate = boilerplate.slice(0, remainingSlots);
  const visible = [...operational, ...visibleBoilerplate];
  const omitted = collapsedPerFileUncovered + (boilerplate.length - visibleBoilerplate.length);
  return {
    gaps: visible,
    omitted
  };
}

export function evidenceGaps(anchors: readonly ResolvedAnchor[], options: ImpactOptions, lombokIncomplete: boolean): string[] {
  const includeAdvice = options.verbosity !== "compact";
  const gaps: string[] = includeAdvice ? [
    EVIDENCE_GAP_DEFINITIONS.COMPILE_TEST.full,
    EVIDENCE_GAP_DEFINITIONS.FRAMEWORK_WIRING.full
  ] : [];
  if (anchors.some(anchor => anchor.factSource === "fallback")) {
    gaps.push(EVIDENCE_GAP_DEFINITIONS.SOURCE_FACTS_FALLBACK.full);
  }
  if (includeAdvice && anchors.some(anchor => anchor.profile === "repository" || anchor.profile === "port")) {
    gaps.push(EVIDENCE_GAP_DEFINITIONS.PERSISTENCE_CONFIG.full);
  }
  if (includeAdvice && options.testReadMode === "defer") {
    gaps.push(EVIDENCE_GAP_DEFINITIONS.TESTS_DEFERRED.full);
  }
  if (lombokIncomplete) {
    gaps.push(EVIDENCE_GAP_DEFINITIONS.LOMBOK_INCOMPLETE.full);
  }
  return gaps;
}
