// input: Ranked candidates and one batched JavaIndex range query.
// output: V6 multi-range plan constrained by file and exact UTF-8 byte budgets.
// pos: Token-aware ReadPlan planner; candidate source bytes stay in the index worker.
import path from "node:path";
import type {
  CandidateFile,
  ImpactMode,
  ImpactOptions,
  ReadPlanBudget,
  ReadPlanItemV6,
  ReadPriority,
  ReadRange,
  ResolvedImpactProfile
} from "../agent-types.js";
import type { IndexedReadRangeResult } from "../java-index/index-types.js";
import type { SourceRange } from "../runtime/source-range.js";
import { hasProtectedStructuralSignal } from "./ranking-signals.js";
import { selectWithEvidenceBudget } from "./read-plan-budget.js";
import { checkReadPlanRequest, queryReadPlanCallers, queryReadPlanRanges, type ReadPlanRequest } from "./read-plan-ranges.js";
import { evidenceKeys, hasNovelEvidence as fileHasNovelEvidence } from "./retrieval/evidence-features.js";
import {
  callerReplacement, noteCallerCoverage, includeCallerFragments, isDeferredTest, locateReadPlanCandidates, materializeReadWindows
} from "./retrieval/candidate-positions.js";
import { buildReadUnits, selectedReadUnits, windowsFromReadUnits } from "./retrieval/read-unit-builder.js";
import {
  retrievalBudgetFor,
  type MaterializedReadWindow,
  type ReadUnit
} from "./retrieval/retrieval-types.js";
import { retrievalBudgetOverflowGaps } from "./retrieval/selection-policy.js";
import { protectedSelectionUtility, selectionUtility, compareSelectionUtility } from "./retrieval/selection-utility.js";

export const READ_PLAN_BUDGETS = {
  minimal: { maxFiles: 4, maxReadBytes: 6 * 1024 },
  balanced: { maxFiles: 6, maxReadBytes: 14 * 1024 },
  precision: { maxFiles: 8, maxReadBytes: 20 * 1024 },
  recall: { maxFiles: 12, maxReadBytes: 32 * 1024 }
} as const satisfies Record<ImpactMode, ReadPlanBudget>;

const SHORTLIST_MULTIPLIER = 4;
const PROTECTED_CORE_KINDS = new Set([
  "IMPLEMENTS",
  "TYPE_RELATION",
  "TYPE_SYMMETRIC",
  "METHOD_RELATION",
  "IMPLEMENTATION_METHOD_TYPE",
  "CALLS",
  "implementation",
  "typeGraph:implementation-lookup",
  "SPRING_INJECTION",
  "SPRING_CALL_PATH",
  "MYBATIS_NAMESPACE",
  "MYBATIS_STATEMENT_METHOD"
]);

// A concrete class that directly implements or extends the anchor's type is
// the first actionable hop for an interface/port task. Its method parameter
// and return types are useful follow-up context, but must not consume the
// small protected core before the concrete alternatives themselves.
const FIRST_HOP_IMPLEMENTATION_KINDS = new Set([
  "IMPLEMENTS",
  "TYPE_RELATION"
]);
const SECOND_HOP_IMPLEMENTATION_KINDS = new Set(["IMPLEMENTATION_METHOD_TYPE"]);
const RESPONSE_WRAPPER_TYPE_NAMES = new Set([
  "CommonResult",
  "CommonsResult",
  "ResponseEntity",
  "ApiResponse"
]);
const BUCKET_RULES = {
  anchor: { min: 1, max: 1 },
  core: { min: 2, max: 4 },
  framework: { min: 0, max: 2 },
  support: { min: 0, max: 1 },
  lexical: { min: 0, max: 1 }
} as const;

type ReadPlanBucket = keyof typeof BUCKET_RULES;

// T08: the same plan can lose evidence in three structurally different ways.
// Classifying them keeps an absent index entry from being "solved" by more
// files, an evicted candidate from being confused with a missing window, and
// a range miss from being hidden inside a generic partial message.
export type EvidenceGapKind = "ENTRY_ABSENT" | "EVICTED" | "RANGE_MISS";

export type ClassifiedEvidenceGap = {
  readonly kind: EvidenceGapKind;
  readonly message: string;
};

function noteGap(ledger: ClassifiedEvidenceGap[], kind: EvidenceGapKind, message: string): void {
  ledger.push({ kind, message });
}

function uniqueByMessage(gaps: readonly ClassifiedEvidenceGap[]): ClassifiedEvidenceGap[] {
  const seen = new Set<string>();
  const out: ClassifiedEvidenceGap[] = [];
  for (const gap of gaps) {
    if (seen.has(gap.message)) continue;
    seen.add(gap.message);
    out.push(gap);
  }
  return out;
}

type BuildReadPlanInput = ReadPlanRequest & {
  readonly files: readonly CandidateFile[];
  readonly ids: ReadonlyMap<string, string>;
  readonly options: ImpactOptions;
  readonly protectedPaths?: ReadonlySet<string>;
  readonly callerMethodIds?: readonly string[];
};

type SelectReadPlanInput = {
  readonly files: readonly CandidateFile[];
  readonly options: ImpactOptions;
  readonly maxItems: number;
  readonly protectedPaths?: ReadonlySet<string>;
};

type CandidateWindow = MaterializedReadWindow;

function gapFilePath(file: CandidateFile): string {
  return file.path || path.basename(file.absolutePath);
}

// Keep the full ledger, all selected gaps and up to three additional protected hints.
function uncoveredPositionGaps(
  files: readonly CandidateFile[],
  units: readonly ReadUnit[],
  options: ImpactOptions,
  protectedPaths: ReadonlySet<string>,
  fileOnly: boolean
): { gaps: string[]; compactPositionGaps: ReadonlyMap<string, string | null> } {
  const coverageByPath = new Map<string, Array<{ startLine: number; endLine: number }>>();
  for (const unit of units) {
    const windows = coverageByPath.get(unit.absolutePath) ?? [];
    for (const range of unit.mergedRanges) {
      windows.push({ startLine: range.startLine, endLine: range.endLine });
    }
    coverageByPath.set(unit.absolutePath, windows);
  }
  const gaps: string[] = [];
  const compactPositionGaps = new Map<string, string | null>();
  let protectedHints = 0;
  for (const file of files) {
    if (file.positions.length === 0) continue;
    const windows = coverageByPath.get(file.absolutePath) ?? [];
    const uncovered = [...new Set(file.positions.map(position => position.line))]
      .filter(line => !windows.some(window => window.startLine <= line && line <= window.endLine))
      .sort((a, b) => a - b);
    if (uncovered.length === 0) continue;
    const lines = uncovered.join(", ");
    const filePath = gapFilePath(file);
    const gap = fileOnly
      ? `Uncovered lines ${lines} in ${filePath}; read-range planning did not complete.`
      : `Anchor lines ${lines} in ${filePath} were dropped by read-plan budget trimming; the plan is partial.`;
    gaps.push(gap);
    if (options.verbosity === "compact") {
      const required = coverageByPath.has(file.absolutePath) || isAnchor(file, options);
      const hint = !required && (protectedPaths.has(file.absolutePath) || isProtectedCore(file, options)) && protectedHints++ < 3;
      compactPositionGaps.set(gap, required || hint ? `Uncovered lines ${lines} in ${filePath}; read plan partial.` : null);
    }
  }
  return { gaps, compactPositionGaps };
}

type ShortlistResult = {
  readonly files: CandidateFile[];
  readonly omittedProtected: number;
};

export type ReadPlanBuildResult = {
  items: ReadPlanItemV6[];
  /** Internal path identity used to re-key fileIds after output-tail truncation. */
  selectedPaths: string[];
  /** Benchmark-only exact coordinates. AgentRouter strips this before building public metrics. */
  selectedCoordinateRangesByPath: ReadonlyMap<string, readonly SourceRange[]>;
  totalBytes: number;
  maxReadBytes: number;
  maxFiles: number;
  budgetExceededByAnchor: boolean;
  evidenceGaps: string[];
  /** Compact-only rendering by original message. Null counts towards the ordinary-candidate summary. */
  compactPositionGaps: ReadonlyMap<string, string | null>;
  /** T08 structured view of evidenceGaps: ENTRY_ABSENT (no index entry),
   *  EVICTED (budget/capacity dropped it), RANGE_MISS (range planning was
   *  incomplete or selected windows missed required lines). Diagnostic-only. */
  evidenceGapLedger: readonly ClassifiedEvidenceGap[];
  /** Diagnostic-only selection trace; regular output consumers do not expose it. */
  marginalUtilityBySelectedFile: Record<string, number>;
};

/**
 * Shortlists at most four times the final file budget, then makes at most one
 * worker request for AST/XML windows and exact UTF-8 byte counts. This is the
 * hard boundary that keeps candidate-file I/O off the MCP request thread.
 */
export async function buildReadPlan(input: BuildReadPlanInput): Promise<ReadPlanBuildResult> {
  checkReadPlanRequest(input);
  const configuredBudget = readPlanBudget(input.options);
  const protectedPaths = input.protectedPaths || new Set<string>();
  const anchorFileCount = new Set(input.files
    .filter(file => isAnchor(file, input.options))
    .map(file => file.absolutePath)).size;
  const selectionBudget = {
    ...configuredBudget,
    maxFiles: Math.max(configuredBudget.maxFiles, anchorFileCount)
  };
  const callers = await queryReadPlanCallers(input, input.files, input.callerMethodIds);
  checkReadPlanRequest(input);
  const shortlist = shortlistCandidates(input.files, input.options, selectionBudget.maxFiles, protectedPaths, callers);
  const located = locateReadPlanCandidates({
    files: input.files,
    shortlist: shortlist.files,
    callers,
    isAnchor: file => isAnchor(file, input.options)
  });
  const { rangeResults, rangeGap } = await queryReadPlanRanges(input, located.requests);
  checkReadPlanRequest(input);
  const windows = materializeReadWindows(located.files, rangeResults);
  const units = buildReadUnits({
    windows,
    ids: input.ids,
    options: input.options,
    priorityOf: v6ReadPriority
  });
  const retrievalBudget = retrievalBudgetFor(input.options.mode, selectionBudget);
  const supplement = rangeResults.some(entry => entry.callerRanges?.length)
    ? callerSupplement({ units, rangeResults, options: input.options, protectedPaths, maxTestUnits: retrievalBudget.maxTestUnits })
    : undefined;
  const result = rangeGap
    ? selectFileOnlyPlan(windows, input, selectionBudget, callers)
    : selectTokenAwarePlan(windowsFromReadUnits(units), input.ids, input.options, selectionBudget, protectedPaths, supplement);
  const selectedUnits = selectedReadUnits(units, result.selectedPaths);
  noteCallerCoverage(callers, selectedUnits);
  const capGaps = retrievalBudgetOverflowGaps(selectedUnits, retrievalBudget);
  const extraLedger: ClassifiedEvidenceGap[] = [];
  if (capGaps.length > 0) {
    result.evidenceGaps = [...new Set([...result.evidenceGaps, ...capGaps])];
    for (const message of capGaps) noteGap(extraLedger, "EVICTED", message);
  }
  const { gaps: positionGaps, compactPositionGaps } =
    uncoveredPositionGaps(located.files, selectedUnits, input.options, protectedPaths, rangeGap !== undefined);
  if (positionGaps.length > 0) {
    result.evidenceGaps = [...new Set([...positionGaps, ...result.evidenceGaps])];
    for (const message of positionGaps) noteGap(extraLedger, "RANGE_MISS", message);
  }
  if (shortlist.omittedProtected > 0) {
    const shortlistGap = `Protected candidates exceeded shortlist capacity; ${shortlist.omittedProtected} candidate(s) were not range-planned.`;
    result.evidenceGaps = [...new Set([shortlistGap, ...result.evidenceGaps])];
    noteGap(extraLedger, "EVICTED", shortlistGap);
  }
  if (anchorFileCount > configuredBudget.maxFiles) {
    result.maxFiles = configuredBudget.maxFiles;
    result.budgetExceededByAnchor = true;
    const anchorBudgetGap = `Anchor files exceeded the configured read file budget (${anchorFileCount} > ${configuredBudget.maxFiles}); all anchors were retained.`;
    result.evidenceGaps = [...new Set([anchorBudgetGap, ...result.evidenceGaps])];
    noteGap(extraLedger, "EVICTED", anchorBudgetGap);
  }
  if (rangeGap) {
    result.evidenceGaps.unshift(rangeGap);
    extraLedger.unshift({ kind: "RANGE_MISS", message: rangeGap });
  }
  checkReadPlanRequest(input);
  return {
    ...result,
    compactPositionGaps,
    evidenceGapLedger: uniqueByMessage([...result.evidenceGapLedger, ...extraLedger])
  };
}

function selectFileOnlyPlan(
  windows: readonly CandidateWindow[],
  input: BuildReadPlanInput,
  budget: ReadPlanBudget,
  callers: ReadonlyMap<string, { confidence: number }>
): Omit<ReadPlanBuildResult, "compactPositionGaps"> {
  // The shortlist already places anchors, exact caller sites and protected evidence first.
  const selected = windows.filter(({ file }) => isAnchor(file, input.options) || !isDeferredTest(file, input.options))
    .slice(0, budget.maxFiles);
  return {
    items: selected.map(window => {
      const item = toPlanItem(window, input.ids, input.options);
      if (callers.has(window.file.absolutePath)) {
        item.expectedEvidence = ["CALLS", ...item.expectedEvidence.filter(key => key !== "CALLS")].slice(0, 4);
      }
      return item;
    }),
    selectedPaths: selected.map(({ file }) => file.absolutePath),
    selectedCoordinateRangesByPath: new Map(selected.map(window => [window.file.absolutePath, window.coordinateRanges])),
    totalBytes: 0,
    ...budget,
    budgetExceededByAnchor: false,
    evidenceGaps: [],
    evidenceGapLedger: [],
    marginalUtilityBySelectedFile: Object.fromEntries(selected.map(({ file }) => [file.path || file.absolutePath, file.score]))
  };
}

export function readPlanBudget(options: Pick<ImpactOptions, "mode" | "readPlanMaxItems" | "readPlanMaxBytes">): ReadPlanBudget {
  const defaults = READ_PLAN_BUDGETS[options.mode];
  return {
    maxFiles: options.readPlanMaxItems ?? defaults.maxFiles,
    maxReadBytes: options.readPlanMaxBytes ?? defaults.maxReadBytes
  };
}

/** Retained for current ranking/shadow callers that need paths without a worker range batch. */
export function selectReadPlanFiles(input: SelectReadPlanInput): CandidateFile[] {
  const protectedPaths = input.protectedPaths || new Set<string>();
  const sorted = sortedByReadPriority(input.files, input.options);
  return selectWithEvidenceBudget(sorted, input.maxItems, protectedReadPlanPaths(sorted, protectedPaths, input.options))
    .map(file => ({ file, priority: readPriority(file, input.options) }))
    .sort((left, right) => priorityRank(left.priority) - priorityRank(right.priority) || right.file.score - left.file.score)
    .map(entry => entry.file);
}

export function legacyReadPlanSorted(files: readonly CandidateFile[], options: ImpactOptions): CandidateFile[] {
  return sortedByReadPriority(files, options);
}

export function protectedReadPlanPaths(
  files: readonly CandidateFile[],
  protectedPaths: ReadonlySet<string> = new Set<string>(),
  options: Pick<ImpactOptions, "anchors" | "profile" | "focusModules" | "testReadMode"> = {
    anchors: [],
    profile: "auto",
    focusModules: [],
    testReadMode: "defer"
  }
): Set<string> {
  const paths = new Set(protectedPaths);
  for (const file of files) {
    if (file.sourceSet === "test" && options.testReadMode === "defer") continue;
    if (hasProtectedStructuralSignal(file)
      || file.reasons.includes("implementation")) {
      paths.add(file.absolutePath);
    }
  }
  return paths;
}

export function readPriority(file: CandidateFile, options: ImpactOptions): ReadPriority {
  if (file.sourceSet === "test") return options.testReadMode === "priority" ? "P1" : "P2";
  if (file.categories.includes("config") || file.categories.includes("nonJava")) return "P2";
  if (isPureIndexRecall(file)) return "P2";
  if (file.reasons.includes("target")
    || (file.reasons.includes("implementation") && file.sourceSet === "main")) return "P0";
  return file.sourceSet === "main" ? "P1" : "P2";
}

export function defaultReadPlanMax(mode: ImpactMode): number {
  return READ_PLAN_BUDGETS[mode].maxFiles;
}

export function candidateLimit(mode: ImpactMode, profile?: ResolvedImpactProfile): number {
  if (mode === "minimal") return 18;
  if (mode === "precision") return 45;
  if (mode === "recall") return 70;
  if (profile === "port") return 20;
  if (profile === "parser") return 18;
  if (profile === "controller") return 16;
  if (profile === "dto") return 24;
  return 26;
}

export function priorityRank(priority: ReadPriority): number {
  return priority === "P0" ? 0 : priority === "P1" ? 1 : 2;
}

function shortlistCandidates(
  files: readonly CandidateFile[],
  options: ImpactOptions,
  maxFiles: number,
  protectedPaths: ReadonlySet<string>,
  callers: ReadonlyMap<string, { confidence: number }>
): ShortlistResult {
  const limit = Math.max(1, maxFiles * SHORTLIST_MULTIPLIER);
  const ordered = sortedForV6Shortlist(files, options);
  const calledPorts = calledPortPaths(ordered);
  const shortlisted: CandidateFile[] = [];
  const selected = new Set<string>();
  const add = (file: CandidateFile): void => {
    if (shortlisted.length < limit && !selected.has(file.absolutePath)) {
      shortlisted.push(file);
      selected.add(file.absolutePath);
    }
  };
  // Reserve at most one plan's worth of slots for exact calls. Otherwise
  // framework-only candidates can consume every slot before range pricing.
  ordered.filter(file => isAnchor(file, options)).forEach(add);
  const protectedCandidates = coverageFirst(ordered
    .filter(file => !isAnchor(file, options)
      && !isDeferredTest(file, options)
      && (isProtectedCore(file, options) || protectedPaths.has(file.absolutePath)))
    .sort((left, right) =>
      protectedCorePriority(right, options, calledPorts) - protectedCorePriority(left, options, calledPorts)
      || right.score - left.score
      || left.absolutePath.localeCompare(right.absolutePath)), file => file, options);
  if (callers.size > 0) {
    ordered.filter(file => callers.has(file.absolutePath) && !isDeferredTest(file, options))
      .sort((left, right) => (callers.get(right.absolutePath)?.confidence ?? 0) - (callers.get(left.absolutePath)?.confidence ?? 0))
      .slice(0, maxFiles).forEach(add);
  }
  protectedCandidates.forEach(add);
  const omittedProtected = protectedCandidates.filter(file => !selected.has(file.absolutePath)).length;
  // Preserve early representation for each evidence bucket, but never force
  // a representative into the final budgeted plan.
  for (const bucket of Object.keys(BUCKET_RULES) as ReadPlanBucket[]) {
    const representative = ordered.find(file =>
      bucketOf(file, options, protectedPaths) === bucket
      && !selected.has(file.absolutePath)
      && !isAnchor(file, options));
    if (representative) add(representative);
  }
  ordered.forEach(add);
  return { files: shortlisted, omittedProtected };
}

type ReadPlanSupplement = (plan: Omit<ReadPlanBuildResult, "compactPositionGaps">) => void;

function callerSupplement(input: {
  units: ReadUnit[];
  rangeResults: readonly IndexedReadRangeResult[];
  options: ImpactOptions;
  protectedPaths: ReadonlySet<string>;
  maxTestUnits: number;
}): ReadPlanSupplement {
  const { units, rangeResults, options, protectedPaths, maxTestUnits } = input;
  const preferCallers = options.taskKeywords.some(keyword =>
    /^(?:callers?|call[ -]?sites?|调用方|调用者|调用点)$/i.test(keyword.trim()));
  const isCore = (file: CandidateFile) => bucketOf(file, options, protectedPaths) === "core";
  return result => includeCallerFragments(result, units, rangeResults, {
    preferCallers,
    isReplaceable: callerReplacement(units, result.selectedPaths, preferCallers, {
      anchor: file => isAnchor(file, options),
      signature: file => isSignatureOnly(file, options),
      implementation: kind => FIRST_HOP_IMPLEMENTATION_KINDS.has(kind)
    }),
    canInclude: (unit, selected, victim) => {
      if (isDeferredTest(unit.file, options)) return false;
      const retained = [...selected.values()].filter(value => value !== victim);
      return (preferCallers || !isCore(unit.file) || retained.filter(value => isCore(value.file)).length < BUCKET_RULES.core.max)
        && (unit.sourceSet !== "test" || retained.filter(value => value.sourceSet === "test").length < maxTestUnits);
    }
  });
}

function isSignatureOnly(file: CandidateFile, options: ImpactOptions): boolean {
  const evidence = (file.plannerEvidence ?? []).filter(item => isProtectedCoreEvidence(item, options));
  return evidence.length > 0 && evidence.every(item => item.kind === "METHOD_RELATION" || SECOND_HOP_IMPLEMENTATION_KINDS.has(item.kind));
}

function selectTokenAwarePlan(
  windows: readonly CandidateWindow[],
  ids: ReadonlyMap<string, string>,
  options: ImpactOptions,
  budget: ReadPlanBudget,
  protectedPaths: ReadonlySet<string>,
  supplement?: ReadPlanSupplement
): Omit<ReadPlanBuildResult, "compactPositionGaps"> {
  const anchors = windows.filter(window => isAnchor(window.file, options));
  const selected: CandidateWindow[] = [];
  const selectedPaths = new Set<string>();
  const bucketCounts: Record<ReadPlanBucket, number> = { anchor: 0, core: 0, framework: 0, support: 0, lexical: 0 };
  const marginalUtilityBySelectedFile: Record<string, number> = {};
  const gapLedger: ClassifiedEvidenceGap[] = [];
  const evidenceGaps: string[] = [];
  const note = (kind: EvidenceGapKind, message: string, index = evidenceGaps.length): void => {
    gapLedger.splice(index, 0, { kind, message });
    evidenceGaps.splice(index, 0, message);
  };
  let totalBytes = 0;
  let budgetExceededByAnchor = false;
  const add = (window: CandidateWindow, utility: number): void => {
    selected.push(window);
    selectedPaths.add(window.file.absolutePath);
    totalBytes += window.bytes;
    bucketCounts[bucketOf(window.file, options, protectedPaths)] += 1;
    marginalUtilityBySelectedFile[window.file.path || window.file.absolutePath] = utility;
    if (window.extremeMethod) {
      note("RANGE_MISS", `Extreme method range was bounded for ${gapFilePath(window.file)}; inspect omitted middle body if needed.`);
    }
    if (window.ranges.length === 0) {
      note("ENTRY_ABSENT", `No indexed read range was available for ${gapFilePath(window.file)}.`);
    }
  };

  for (const anchor of anchors) {
    add(anchor, anchor.file.score);
    if (anchor.ranges.length === 0) {
      note("ENTRY_ABSENT", `Read range unavailable for anchor ${gapFilePath(anchor.file)}.`);
    }
  }
  if (totalBytes > budget.maxReadBytes) {
      budgetExceededByAnchor = true;
      note("EVICTED", "Anchor range exceeded the read byte budget; no additional file was forced into the plan.");
  }

  // Keep deferred tests in discovery and range materialization. Removing them
  // earlier reshapes the bounded shortlist and can displace unrelated main
  // evidence. They are ineligible only when consuming a read-plan slot.
  const readableWindows = windows.filter(window => window.ranges.length > 0);
  for (const window of windows) {
    if (!isAnchor(window.file, options) && window.ranges.length === 0) {
      note("ENTRY_ABSENT", `Read range unavailable for ${gapFilePath(window.file)}; candidate was omitted.`);
    }
  }

  const fitsPlanBudget = (window: CandidateWindow): boolean =>
    !selectedPaths.has(window.file.absolutePath)
    && selected.length < budget.maxFiles
    && !budgetExceededByAnchor
    && totalBytes + window.bytes <= budget.maxReadBytes;
  const canAdd = (window: CandidateWindow): boolean => {
    const bucket = bucketOf(window.file, options, protectedPaths);
    return !isDeferredTest(window.file, options)
      && fitsPlanBudget(window)
      && bucketCounts[bucket] < BUCKET_RULES[bucket].max;
  };
  // Core is a hard maximum: quota release may fill missing framework/support/
  // lexical slots, but must not dilute the bounded exact-evidence core.
  const canAddAfterQuotaRelease = (window: CandidateWindow): boolean => {
    const bucket = bucketOf(window.file, options, protectedPaths);
    return !isDeferredTest(window.file, options)
      && fitsPlanBudget(window)
      && (bucket !== "core" || bucketCounts.core < BUCKET_RULES.core.max);
  };
  const core = readableWindows
    .filter(window => (isProtectedCore(window.file, options) || protectedPaths.has(window.file.absolutePath))
      && !isAnchor(window.file, options)
      && !isDeferredTest(window.file, options));
  const coreUsesByteDensity = byteBudgetCanConstrainSelection(
    core,
    totalBytes,
    budget,
    Math.min(budget.maxFiles - selected.length, BUCKET_RULES.core.max - bucketCounts.core)
  );
  const calledPorts = calledPortPaths(windows.map(window => window.file));
  core.sort((left, right) =>
    protectedCorePriority(right.file, options, calledPorts) - protectedCorePriority(left.file, options, calledPorts)
    || compareSelectionUtility(protectedUtility(left), left.bytes, protectedUtility(right), right.bytes, coreUsesByteDensity)
    || left.file.absolutePath.localeCompare(right.file.absolutePath));
  if (options.anchors.length > 1) {
    const uncovered = new Set(stableAnchorEntries(options).map(entry => entry.id));
    while (uncovered.size > 0) {
      let best: CandidateWindow | undefined;
      let bestCoverage = 0;
      for (const window of core) {
        if (!canAdd(window)) continue;
        const coverage = [...protectedAnchorIds(window.file, options)].filter(id => uncovered.has(id)).length;
        if (coverage > bestCoverage) {
          best = window;
          bestCoverage = coverage;
        }
      }
      if (!best) break;
      add(best, protectedUtility(best));
      for (const id of protectedAnchorIds(best.file, options)) uncovered.delete(id);
    }
  }
  for (const window of core) {
    if (canAdd(window)) add(window, protectedUtility(window));
  }
  let coreGapIndex = evidenceGaps.length;
  const remaining = readableWindows.filter(window => !selectedPaths.has(window.file.absolutePath));
  const nextByMarginalUtility = (
    canSelect: (window: CandidateWindow) => boolean,
    requireNovelEvidence = false
  ): { window: CandidateWindow; utility: number } | undefined =>
    {
      const eligible = remaining
      .filter(window => canSelect(window) && (!requireNovelEvidence || hasNovelEvidence(window.file, selected)))
      .map(window => ({ window, utility: marginalUtility(window, selected) }));
      const preferDensity = byteBudgetCanConstrainSelection(
        eligible.map(item => item.window),
        totalBytes,
        budget,
        budget.maxFiles - selected.length
      );
      return eligible.sort((left, right) =>
        compareSelectionUtility(left.utility, left.window.bytes, right.utility, right.window.bytes, preferDensity)
        || right.window.file.score - left.window.file.score
        || left.window.file.absolutePath.localeCompare(right.window.file.absolutePath))[0];
    };
  while (true) {
    const next = nextByMarginalUtility(canAdd);
    if (!next) break;
    add(next.window, next.utility);
    remaining.splice(remaining.indexOf(next.window), 1);
  }
  // Bucket caps create representation, not dead capacity. Once the bounded
  // pass is exhausted, unavailable bucket capacity is released to the best
  // remaining non-core evidence while retaining every hard file/byte limit.
  while (true) {
    const next = nextByMarginalUtility(canAddAfterQuotaRelease, true);
    if (!next) break;
    add(next.window, next.utility);
    remaining.splice(remaining.indexOf(next.window), 1);
  }

  const result = {
    items: selected.map(window => toPlanItem(window, ids, options)),
    selectedPaths: selected.map(window => window.file.absolutePath),
    selectedCoordinateRangesByPath: new Map(selected.map(window => [window.file.absolutePath, window.coordinateRanges])),
    totalBytes,
    maxReadBytes: budget.maxReadBytes,
    maxFiles: budget.maxFiles,
    budgetExceededByAnchor,
    evidenceGaps, evidenceGapLedger: gapLedger,
    marginalUtilityBySelectedFile
  };
  supplement?.(result);
  if (options.anchors.length > 1) {
    for (const anchor of stableAnchorEntries(options)) {
      const attributed = core.filter(window => protectedAnchorIds(window.file, options).has(anchor.id));
      if (attributed.length > 0 && !attributed.some(window => result.selectedCoordinateRangesByPath.has(window.file.absolutePath))) {
        const resolved = anchors.find(({ file }) => anchor.file === file.absolutePath || anchor.file === file.path);
        note("EVICTED", `Protected core coverage omitted for anchor ${resolved ? gapFilePath(resolved.file) : anchor.id}: read-plan limits.`, coreGapIndex++);
      }
    }
  }
  if (core.some(window => !result.selectedCoordinateRangesByPath.has(window.file.absolutePath))) {
    note("EVICTED", "Protected core exceeded read-plan limits; lower-value core files were omitted.", coreGapIndex);
  }
  return { ...result, evidenceGaps: [...new Set(evidenceGaps)], evidenceGapLedger: uniqueByMessage(gapLedger) };
}

function toPlanItem(window: CandidateWindow, ids: ReadonlyMap<string, string>, options: ImpactOptions): ReadPlanItemV6 {
  const priority = v6ReadPriority(window.file, options);
  return {
    priority,
    fileId: ids.get(window.file.absolutePath) || "F?",
    ranges: window.ranges,
    reason: readReason(window.file, priority),
    expectedEvidence: evidenceKeys(window.file).slice(0, 4),
    estimatedBytes: window.bytes
  };
}

function protectedUtility(window: CandidateWindow): number {
  return protectedSelectionUtility({ file: window.file, estimatedBytes: window.bytes });
}

/**
 * The planner has two independent hard caps. Density breaks ties only while
 * the byte cap can actually exclude a feasible choice. When the active limit
 * is file count, favouring a cheap lower-value file would double-count byte
 * cost (marginalUtility already carries a bounded byte penalty) and starve a
 * stronger exact collaborator despite unused byte budget.
 */
function byteBudgetCanConstrainSelection(
  candidates: readonly CandidateWindow[],
  selectedBytes: number,
  budget: ReadPlanBudget,
  remainingSlots: number
): boolean {
  if (remainingSlots <= 0) return false;
  const maximumPotentialBytes = [...candidates]
    .map(candidate => candidate.bytes)
    .sort((left, right) => right - left)
    .slice(0, remainingSlots)
    .reduce((sum, bytes) => sum + bytes, 0);
  return selectedBytes + maximumPotentialBytes > budget.maxReadBytes;
}

function protectedCorePriority(
  file: CandidateFile,
  options: Pick<ImpactOptions, "anchors">,
  calledPorts: ReadonlySet<string> = new Set()
): number {
  const kinds = new Set(file.plannerEvidence?.map(evidence => evidence.kind) || [
    ...file.reasons,
    ...(file.verifiedBy || [])
  ]);
  // A concrete anchor's directly declared interface/parent is its public
  // contract, not a downstream expansion. Keep this inverse type edge ahead
  // of implementation alternatives and field context when the bounded core
  // must choose.
  if (kinds.has("TYPE_SYMMETRIC")) {
    return 2.75;
  }
  // Close a hop the anchor already opened: the implementer of a called port
  // outranks other implementers. It must stay below sibling CALLS (2.5);
  // raising all IMPLEMENTS to 2.65 evicted first-hop collaborators.
  if ([...kinds].some(kind => FIRST_HOP_IMPLEMENTATION_KINDS.has(kind)
    || kind === "typeGraph:implementation-lookup"
    || kind === "implementation")) {
    // A listed non-@Primary alternative stays a first-hop implementer but
    // yields the tie to the runtime-preferred bean (S1).
    const alternative = file.plannerEvidence?.some(evidence => evidence.implementationRole === "alternative") ? 0.01 : 0;
    return (closesCalledPort(file, calledPorts) ? 2.45 : 2.4) - alternative;
  }
  if (kinds.has("METHOD_RELATION")) {
    return 2;
  }
  // An anchor-body call has stronger locality than an implementation merely
  // related to the anchor's declared type: it proves the exact receiver used
  // by this task. Syntax nesting alone does not weaken that fact (response
  // wrappers commonly contain the real receiver call). One-hop continuation
  // calls intentionally remain below the first implementation alternatives,
  // because they are downstream context.
  // Transport envelopes (CommonResult.success, ResponseEntity.ok) are still
  // CALLS, but they are not the task receiver and must not evict a first-hop
  // implementer from the bounded core.
  if (file.plannerEvidence?.some(evidence => evidence.kind === "CALLS"
    && (evidence.callOrigin === "anchor" || (evidence.callOrigin === undefined && evidence.callDepth === 0))
    && (evidence.callDepth ?? Infinity) <= 1)) {
    return isResponseWrapperFile(file) ? 1.25 : 2.5;
  }
  if (file.plannerEvidence?.some(evidence => evidence.kind === "CALLS" && evidence.callDepth === 1)) {
    return 1.75;
  }
  if ([...kinds].some(kind => SECOND_HOP_IMPLEMENTATION_KINDS.has(kind))) {
    return 1.5;
  }
  // Framework inference may reserve a core slot, but never ranks ahead of a
  // resolved call or method-local implementation dependency.
  if (kinds.has("SPRING_INJECTION")) {
    return 1;
  }
  return 0;
}

function marginalUtility(candidate: CandidateWindow, selected: readonly CandidateWindow[]): number {
  return selectionUtility(
    { file: candidate.file, estimatedBytes: candidate.bytes },
    selected.map(window => ({ file: window.file, estimatedBytes: window.bytes }))
  );
}

function hasNovelEvidence(candidate: CandidateFile, selected: readonly CandidateWindow[]): boolean {
  return fileHasNovelEvidence(candidate, selected.map(window => window.file));
}

function calledPortPaths(files: readonly CandidateFile[]): Set<string> {
  const paths = new Set<string>();
  for (const file of files) {
    if (file.plannerEvidence?.some(evidence => evidence.kind === "CALLS"
      && (evidence.callOrigin === "anchor" || (evidence.callOrigin === undefined && (evidence.callDepth ?? 0) === 0)))) {
      paths.add(file.absolutePath);
    }
  }
  return paths;
}

function implementedTypePath(file: CandidateFile): string | undefined {
  const evidence = file.plannerEvidence?.find(item => item.kind === "IMPLEMENTS"
    || item.kind === "TYPE_RELATION"
    || item.kind === "typeGraph:implementation-lookup");
  if (!evidence) return undefined;
  const arrow = evidence.sourceTarget.lastIndexOf("->");
  if (arrow < 0) return undefined;
  const target = evidence.sourceTarget.slice(arrow + 2);
  return target.includes("/") ? target : undefined;
}

function closesCalledPort(file: CandidateFile, calledPorts: ReadonlySet<string>): boolean {
  const implemented = implementedTypePath(file);
  return Boolean(implemented && calledPorts.has(implemented));
}

function isResponseWrapperFile(file: CandidateFile): boolean {
  const base = (file.path || file.absolutePath).replace(/\\/g, "/").split("/").pop()?.replace(/\.java$/i, "");
  return Boolean(base && RESPONSE_WRAPPER_TYPE_NAMES.has(base));
}

function isAnchor(
  file: CandidateFile,
  options: Pick<ImpactOptions, "anchors">
): boolean {
  return file.reasons.includes("target")
    || options.anchors.some(anchor => anchor.file === file.absolutePath || anchor.file === file.path);
}

function isProtectedCore(file: CandidateFile, options: Pick<ImpactOptions, "testReadMode" | "anchors">): boolean {
  if (file.sourceSet === "test" && options.testReadMode === "defer") return false;
  // Planner evidence retains the source of framework links.  A Spring call
  // discovered while expanding a structural seed is useful framework context,
  // but is not a call on this request's anchor path and therefore must not
  // consume the bounded protected-core quota.  Legacy candidates without the
  // structured projection retain their compatibility fallback below.
  if ((file.plannerEvidence?.length ?? 0) > 0) {
    return file.plannerEvidence!.some(evidence => isProtectedCoreEvidence(evidence, options));
  }
  if (file.reasons.some(reason => PROTECTED_CORE_KINDS.has(reason))
    || (file.verifiedBy || []).some(reason => PROTECTED_CORE_KINDS.has(reason))) return true;
  return (file.scoreBreakdown || []).some(item => item.delta > 0 && (
    item.id === "finalize.type-relation"
    || item.id === "finalize.method-relation"
    || item.id === "finalize.structural.type-symmetric"
  ));
}

function isProtectedCoreEvidence(
  evidence: NonNullable<CandidateFile["plannerEvidence"]>[number],
  options: Pick<ImpactOptions, "anchors">
): boolean {
  if (!PROTECTED_CORE_KINDS.has(evidence.kind)) return false;
  // A CALLS edge receives a protected slot only when relationship-provider
  // retained an exact, shallow anchor path. Native edge IDs without that
  // call-site metadata may still rank normally, but cannot turn a deep
  // getter or generic wrapper into protected core merely by sharing CALLS.
  if (evidence.kind === "CALLS") {
    return (evidence.callDepth ?? Infinity) <= 1;
  }
  if (evidence.kind !== "SPRING_CALL_PATH") return true;
  const arrow = evidence.sourceTarget.indexOf("->");
  if (arrow <= 0) return false;
  const source = evidence.sourceTarget.slice(0, arrow);
  return options.anchors.some((anchor, index) => source === `A${index + 1}:${anchor.file}`);
}

function protectedAnchorIds(
  file: CandidateFile,
  options: Pick<ImpactOptions, "anchors">
): Set<string> {
  const valid = new Set(options.anchors.map((_, index) => `A${index + 1}`));
  return new Set((file.plannerEvidence ?? [])
    .filter(evidence => isProtectedCoreEvidence(evidence, options))
    .map(evidence => /^(A[1-9]\d*)(?=:|->)/.exec(evidence.sourceTarget)?.[1])
    .filter((id): id is string => id !== undefined && valid.has(id)));
}

function stableAnchorEntries(options: Pick<ImpactOptions, "anchors">): Array<{ id: string; file: string }> {
  return options.anchors
    .map((anchor, index) => ({ id: `A${index + 1}`, ...anchor }))
    .sort((left, right) => left.file.localeCompare(right.file)
      || left.line - right.line
      || left.column - right.column
      || (left.role ?? "").localeCompare(right.role ?? ""));
}

function coverageFirst<T>(
  values: readonly T[],
  fileOf: (value: T) => CandidateFile,
  options: Pick<ImpactOptions, "anchors">
): T[] {
  if (options.anchors.length <= 1) return [...values];
  const remainingAnchors = new Set(stableAnchorEntries(options).map(anchor => anchor.id));
  const remainingValues = [...values];
  const selected: T[] = [];
  while (remainingAnchors.size > 0) {
    let bestIndex = -1;
    let bestCoverage = 0;
    for (let index = 0; index < remainingValues.length; index += 1) {
      const coverage = [...protectedAnchorIds(fileOf(remainingValues[index]!), options)]
        .filter(id => remainingAnchors.has(id)).length;
      if (coverage > bestCoverage) {
        bestIndex = index;
        bestCoverage = coverage;
      }
    }
    if (bestIndex < 0) break;
    const [next] = remainingValues.splice(bestIndex, 1);
    selected.push(next!);
    for (const id of protectedAnchorIds(fileOf(next!), options)) remainingAnchors.delete(id);
  }
  return [...selected, ...remainingValues];
}

function bucketOf(file: CandidateFile, options: ImpactOptions, protectedPaths: ReadonlySet<string>): ReadPlanBucket {
  if (isAnchor(file, options)) return "anchor";
  if (file.sourceSet === "test" && options.testReadMode === "defer") return "support";
  if (isProtectedCore(file, options) || protectedPaths.has(file.absolutePath)) return "core";
  if (file.categories.includes("framework") || file.reasons.some(reason => reason.startsWith("SPRING_") || reason.startsWith("MYBATIS_") || reason.startsWith("MAPSTRUCT_"))) return "framework";
  if (file.sourceSet === "test" || file.categories.some(category => category === "config" || category === "persistence" || category === "nonJava")) return "support";
  return "lexical";
}

function sortedByReadPriority(files: readonly CandidateFile[], options: ImpactOptions): CandidateFile[] {
  return [...files]
    .map(file => ({ file, priority: readPriority(file, options) }))
    .sort((left, right) => priorityRank(left.priority) - priorityRank(right.priority) || right.file.score - left.file.score)
    .map(entry => entry.file);
}

function sortedForV6Shortlist(files: readonly CandidateFile[], options: ImpactOptions): CandidateFile[] {
  return [...files].sort((left, right) =>
    Number(isAnchor(right, options)) - Number(isAnchor(left, options))
    || right.score - left.score
    || left.absolutePath.localeCompare(right.absolutePath));
}

function v6ReadPriority(file: CandidateFile, options: ImpactOptions): ReadPriority {
  if (file.sourceSet === "test") return options.testReadMode === "priority" ? "P1" : "P2";
  if (file.categories.includes("config") || file.categories.includes("nonJava")) return "P2";
  if (isPureIndexRecall(file)) return "P2";
  if (file.reasons.includes("target") || (file.reasons.includes("implementation") && file.sourceSet === "main")) return "P0";
  return file.sourceSet === "main" ? "P1" : "P2";
}

const INDEX_RECALL_REASONS = new Set(["typeReference", "importGraph", "importGraph:reverse"]);

function isPureIndexRecall(file: CandidateFile): boolean {
  return file.reasons.length > 0 && file.reasons.every(reason => INDEX_RECALL_REASONS.has(reason));
}

function readReason(file: CandidateFile, priority: ReadPriority): string {
  if (file.reasons.includes("target")) return "anchor symbol and local behavior";
  if (file.reasons.includes("implementation")) return "main implementation candidate";
  if (file.categories.includes("persistence")) return "persistence or migration evidence";
  if (file.sourceSet === "test") return priority === "P1" ? "priority verification candidate" : "deferred verification candidate";
  return "ranked candidate from static Java index and rg evidence";
}
