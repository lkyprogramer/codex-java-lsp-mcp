// input: Ranked candidates, bounded shortlist, and exact anchor method IDs.
// output: One range request per shortlisted file, with indexed caller positions when available.
import type { CandidateFile, ImpactOptions, RouterPosition } from "../../agent-types.js";
import type { RouterIndex } from "../../java-index/router-java-index.js";
import { noteTelemetryRequest } from "../../telemetry/impact-telemetry.js";
import { rethrowIfTerminal } from "../../runtime/intelligence-error.js";
import type { IndexedCallerReadRange, IndexedReadRangeRequest, IndexedReadRangeResult } from "../../java-index/index-types.js";
import type { SourceRange } from "../../runtime/source-range.js";
import type { ReadPlanBuildResult } from "../read-plan.js";
import { selectedReadUnits } from "./read-unit-builder.js";
import type { MaterializedReadWindow, ReadUnit } from "./retrieval-types.js";
import { selectionUtility } from "./selection-utility.js";

const CALLER_QUERY_LIMIT = 32;
const CALLER_POSITIONS_PER_FILE = 8;

type LocateCandidatesInput = {
  readonly files: readonly CandidateFile[];
  readonly shortlist: readonly CandidateFile[];
  readonly callers: ReadonlyMap<string, CallerPositions>;
  readonly isAnchor: (file: CandidateFile) => boolean;
};

type CallerPositions = { ranges: SourceRange[]; confidence: number };
/** Count only bounded, indexed sites among the candidate files. No query or source in telemetry. */
export function noteCallerCoverage(callers: Map<string, CallerPositions>, selected: readonly ReadUnit[]): void {
  if (!callers.size) return;
  const windows = new Map(selected.map(unit => [unit.absolutePath, unit.mergedRanges]));
  let callerCandidates = 0, callerOmitted = 0;
  for (const [file, positions] of callers) for (const { start, end } of positions.ranges) {
    callerCandidates++;
    const last = end.column === 1 && end.line > start.line ? end.line - 1 : end.line;
    if (!windows.get(file)?.some(range => range.startLine <= start.line && range.endLine >= last)) callerOmitted++;
  }
  noteTelemetryRequest({ callerCandidates, callerOmitted });
}

type CallerPolicy = {
  readonly isReplaceable: (unit: ReadUnit) => boolean;
  readonly canInclude: (unit: ReadUnit, selected: ReadonlyMap<string, ReadUnit>, victim?: ReadUnit) => boolean;
  readonly preferCallers: boolean;
};

export function locateReadPlanCandidates(input: LocateCandidatesInput): {
  files: CandidateFile[];
  requests: IndexedReadRangeRequest[];
} {
  // Candidate ranking can retain multiple evidence positions for a single path.
  // Keep them even when shortlist capacity leaves only one representative.
  const shortlistedPaths = new Set(input.shortlist.map(file => file.absolutePath));
  const positionsByPath = new Map<string, RouterPosition[]>();
  for (const file of input.files) {
    if (!shortlistedPaths.has(file.absolutePath)) continue;
    const list = positionsByPath.get(file.absolutePath) ?? [];
    for (const position of file.positions) {
      if (!list.some(existing => samePosition(existing, position))) list.push(position);
    }
    positionsByPath.set(file.absolutePath, list);
  }
  const files = input.shortlist.map(file => {
    const callRanges = input.callers.get(file.absolutePath)?.ranges;
    if (!callRanges) return file;
    const callPositions = callRanges.map(range => range.start);
    const existing = positionsByPath.get(file.absolutePath) ?? file.positions;
    // Replace synthetic file-head positions, while preserving real anchors and other evidence.
    const keepHead = input.isAnchor(file);
    const positions = existing.filter(position =>
      (keepHead || position.line !== 1 || position.column !== 1)
      && !callPositions.some(call => samePosition(call, position)));
    positions.push(...callPositions);
    positionsByPath.set(file.absolutePath, positions);
    return { ...file, positions };
  });
  const requests = files.map(file => {
    const callerRanges = input.callers.get(file.absolutePath)?.ranges;
    return {
      file: file.absolutePath,
      positions: positionsByPath.get(file.absolutePath) ?? file.positions,
      ...(callerRanges ? { callerRanges } : {})
    };
  });
  return { files, requests };
}

export async function callerPositionsByPath(
  files: readonly CandidateFile[],
  javaIndex: Pick<RouterIndex, "queryCallers">,
  callerMethodIds: readonly string[] = []
): Promise<Map<string, CallerPositions>> {
  const positionsByPath = new Map<string, CallerPositions>();
  if (callerMethodIds.length === 0 || !javaIndex.queryCallers) return positionsByPath;
  const paths = new Map(files.flatMap(file => file.path ? [[file.path, file.absolutePath] as const] : []));
  if (paths.size === 0) return positionsByPath;
  for (const methodId of [...new Set(callerMethodIds)].sort()) {
    try {
      const references = await javaIndex.queryCallers(methodId, CALLER_QUERY_LIMIT, true);
      const bounded = references.slice(0, CALLER_QUERY_LIMIT);
      bounded.sort((left, right) => (right.confidence ?? 0) - (left.confidence ?? 0));
      for (const reference of bounded) {
        if (reference.kind !== "CALLS" || reference.targetId !== methodId || !reference.range) continue;
        const absolutePath = paths.get(reference.sourceFile);
        if (!absolutePath) continue;
        // Stored call ranges already use 1-based lines and UTF-16 columns.
        const range = reference.range;
        const positions = positionsByPath.get(absolutePath) ?? { ranges: [], confidence: 0 };
        if (positions.ranges.length >= CALLER_POSITIONS_PER_FILE || positions.ranges.some(item => samePosition(item.start, range.start))) continue;
        positions.ranges.push(range);
        positions.confidence = Math.max(positions.confidence, reference.confidence ?? 0);
        positionsByPath.set(absolutePath, positions);
      }
    } catch (error) {
      rethrowIfTerminal(error);
      // Optional caller positions leave the existing planner evidence usable on lookup failure.
    }
  }
  return positionsByPath;
}

const RANGE_REASONS = {
  method: "AST method range",
  type: "AST owner type header",
  "xml-statement": "MyBatis XML statement",
  "xml-resultMap": "MyBatis XML resultMap",
  fallback: "fixed-radius fallback"
} satisfies Record<IndexedReadRangeResult["ranges"][number]["kind"], string>;

export function materializeReadWindows(
  files: readonly CandidateFile[],
  results: readonly IndexedReadRangeResult[]
): MaterializedReadWindow[] {
  const byFile = new Map(results.map(result => [result.file, result]));
  return files.map(file => {
    const result = byFile.get(file.absolutePath);
    const workerRanges = result?.ranges ?? [];
    const ranges = workerRanges.map(range => ({
      startLine: range.startLine,
      endLine: range.endLine,
      reason: [...new Set((range.kinds ?? [range.kind]).map(kind => RANGE_REASONS[kind]))].join("; "),
      estimatedBytes: range.estimatedBytes
    }));
    return {
      file,
      ranges,
      coordinateRanges: workerRanges.map(range => range.range),
      bytes: ranges.reduce((sum, range) => sum + range.estimatedBytes, 0),
      extremeMethod: result?.extremeMethod === true,
      rangeKinds: workerRanges.map(range => range.kind)
    };
  });
}

export function isDeferredTest(
  file: Pick<CandidateFile, "sourceSet">,
  options: Pick<ImpactOptions, "testReadMode">
): boolean {
  return file.sourceSet === "test" && options.testReadMode === "defer";
}

function incidentalImporter(unit: ReadUnit): boolean {
  const { reasons } = unit.file;
  return reasons.includes("importGraph:reverse") && reasons.every(reason => reason === "importGraph:reverse"
    || reason.startsWith("rg:") || reason === "typeReference" || reason === "ANNOTATION_COLLABORATION" || reason === "PACKAGE_PROXIMITY");
}

/** Spend a spare slot or replace weak context with worker-priced call lines. */
export function includeCallerFragments(
  result: Omit<ReadPlanBuildResult, "compactPositionGaps">,
  units: ReadUnit[],
  ranges: readonly IndexedReadRangeResult[],
  policy: CallerPolicy
): void {
  if (result.budgetExceededByAnchor) return;
  if (policy.preferCallers) {
    includeExplicitCallerFragments(result, units, ranges, policy);
    return;
  }
  const selected = new Map(selectedReadUnits(units, result.selectedPaths).map(unit => [unit.absolutePath, unit]));
  const callerRanges = new Map(ranges.filter(entry => entry.callerRanges?.length).map(entry => [entry.file, entry.callerRanges]));
  const coordinates = new Map(result.selectedCoordinateRangesByPath);
  const replaceable = [...selected.values()].reverse()
    .filter(unit => !callerRanges.has(unit.absolutePath) && policy.isReplaceable(unit));
  let usedSpareSlot = false;
  for (const [index, unit] of units.entries()) {
    const calls = callerRanges.get(unit.absolutePath);
    if (!calls) continue;
    const current = selected.get(unit.absolutePath);
    if (current) continue;
    const remainingBytes = result.maxReadBytes - result.totalBytes;
    const canAppend = result.items.length < result.maxFiles && !usedSpareSlot
      && policy.canInclude(unit, selected);
    const spare = !current && canAppend ? calls.find(range => range.estimatedBytes <= remainingBytes) : undefined;
    const victim = spare ? undefined : current ?? replaceable.find(candidate => selected.has(candidate.absolutePath)
      && calls.some(range => range.estimatedBytes <= remainingBytes + candidate.estimatedBytes)
      && policy.canInclude(unit, selected, candidate));
    const caller = spare ?? (victim && calls.find(range => range.estimatedBytes <= remainingBytes + victim.estimatedBytes));
    if (!caller) continue;
    const reason = "indexed caller lines";
    const { startLine, endLine, estimatedBytes } = caller;
    const spans = [{ startLine, endLine, estimatedBytes, reason }];
    const fragment = {
      ...unit,
      primaryRanges: spans,
      contextRanges: [],
      mergedRanges: spans,
      coordinateRanges: [caller.range],
      estimatedBytes,
      extremeMethod: false
    };
    units[index] = fragment;
    if (victim) {
      const at = result.selectedPaths.indexOf(victim.absolutePath);
      result.items.splice(at, 1);
      result.selectedPaths.splice(at, 1);
      delete result.marginalUtilityBySelectedFile[victim.relativePath];
      selected.delete(victim.absolutePath);
      coordinates.delete(victim.absolutePath);
      result.totalBytes -= victim.estimatedBytes;
    } else {
      usedSpareSlot = true;
    }
    result.items.push({
      fileId: unit.fileId, ranges: spans, priority: unit.priority, estimatedBytes, reason,
      expectedEvidence: ["CALLS", ...unit.evidenceKeys.filter(key => key !== "CALLS")].slice(0, 4)
    });
    result.marginalUtilityBySelectedFile[unit.relativePath] = selectionUtility(fragment, [...selected.values()]);
    result.selectedPaths.push(unit.absolutePath);
    selected.set(unit.absolutePath, fragment);
    coordinates.set(unit.absolutePath, fragment.coordinateRanges);
    result.totalBytes += estimatedBytes;
  }
  result.selectedCoordinateRangesByPath = coordinates;
}

/** Keep the first implementation and all concrete positions. A generic header
 * from a later lookup can yield its slot to an explicit incoming call. */
export function callerReplacement(
  units: ReadUnit[], paths: string[], prefer: boolean,
  match: { anchor(file: CandidateFile): boolean; signature(file: CandidateFile): boolean; implementation(kind: string): boolean }
): CallerPolicy["isReplaceable"] {
  const lookup = (file: CandidateFile) => file.reasons.includes("typeGraph:implementation-lookup");
  const first = prefer ? paths.find(path => units.some(unit => unit.absolutePath === path && lookup(unit.file))) : undefined;
  return ({ file, mergedRanges }) => {
    if (match.anchor(file)) return false;
    const head = file.positions.every(position => position.line === 1 && position.column === 1);
    if (lookup(file)) return prefer && file.absolutePath !== first && head && mergedRanges.every(range => range.startLine === 1);
    if (prefer) return !file.reasons.includes("implementation")
      && !file.plannerEvidence?.some(evidence => match.implementation(evidence.kind)
        || evidence.kind === "DEFINITION" || evidence.kind === "TYPEHIERARCHY");
    if (match.signature(file)) return mergedRanges.every(range => range.startLine === 1);
    return head && mergedRanges.every(range => range.startLine === 1 && range.reason === "fixed-radius fallback");
  };
}

type CallerPlan = Omit<ReadPlanBuildResult, "compactPositionGaps">;

function covers(
  spans: readonly { startLine: number; endLine: number }[],
  call: IndexedCallerReadRange
): boolean {
  return spans.some(span => span.startLine <= call.startLine && span.endLine >= call.endLine);
}

function callerLineUnit(
  unit: ReadUnit,
  calls: readonly IndexedCallerReadRange[],
  base?: ReadUnit
): ReadUnit {
  const spans = calls.map(({ startLine, endLine, estimatedBytes }) => ({
    startLine, endLine, estimatedBytes, reason: "indexed caller lines"
  }));
  const mergedRanges = [...(base?.mergedRanges ?? []), ...spans];
  return {
    ...unit,
    primaryRanges: [...(base?.primaryRanges ?? []), ...spans],
    contextRanges: base?.contextRanges ?? [],
    mergedRanges,
    coordinateRanges: [...(base?.coordinateRanges ?? []), ...calls.map(call => call.range)],
    estimatedBytes: mergedRanges.reduce((bytes, span) => bytes + span.estimatedBytes, 0),
    extremeMethod: base?.extremeMethod ?? false
  };
}

/** Explicit incoming-call requests can spend weak context slots on all priced invocations. */
function includeExplicitCallerFragments(
  result: CallerPlan,
  units: ReadUnit[],
  ranges: readonly IndexedReadRangeResult[],
  policy: CallerPolicy
): void {
  const selected = new Map(selectedReadUnits(units, result.selectedPaths).map(unit => [unit.absolutePath, unit]));
  const callers = new Map(ranges.filter(entry => entry.callerRanges?.length).map(entry => [entry.file, entry.callerRanges]));
  const coordinates = new Map(result.selectedCoordinateRangesByPath);
  const remove = (victim: ReadUnit) => {
    const at = result.selectedPaths.indexOf(victim.absolutePath);
    result.items.splice(at, 1);
    result.selectedPaths.splice(at, 1);
    delete result.marginalUtilityBySelectedFile[victim.relativePath];
    selected.delete(victim.absolutePath);
    coordinates.delete(victim.absolutePath);
    result.totalBytes -= victim.estimatedBytes;
  };
  // Recover selected files first so all later replacements see their actual cost.
  const ordered = [...units.entries()].sort((left, right) =>
    Number(selected.has(right[1].absolutePath)) - Number(selected.has(left[1].absolutePath)));
  for (const [index, unit] of ordered) {
    const calls = callers.get(unit.absolutePath);
    if (!calls?.length) continue;
    const current = selected.get(unit.absolutePath);
    const narrow = current && incidentalImporter(current) && policy.isReplaceable(current)
      && calls.reduce((bytes, call) => bytes + call.estimatedBytes, 0) < current.estimatedBytes;
    if (current && !narrow && calls.every(call => covers(current.mergedRanges, call))) continue;
    const base = current && !policy.isReplaceable(current) ? current : undefined;
    const needed = [...calls].sort((a, b) => a.startLine - b.startLine || b.endLine - a.endLine)
      .filter((call, i, orderedCalls) => !covers(base?.mergedRanges ?? [], call) && !covers(orderedCalls.slice(0, i), call));
    if (!needed.length) continue;
    const victims = [...selected.values()].reverse().filter(candidate =>
      candidate !== current && !callers.has(candidate.absolutePath) && policy.isReplaceable(candidate));
    const proposal = affordableCallerUnit({ unit, current, base, needed, victims, selected, result, policy });
    if (!proposal) continue;
    const { fragment, removed } = proposal;
    // Never trade away a previously covered invocation to fit a partial fragment.
    if (current && calls.some(call => covers(current.mergedRanges, call) && !covers(fragment.mergedRanges, call))) continue;
    const insertion = current ? result.selectedPaths.indexOf(current.absolutePath) : result.items.length;
    if (current) remove(current);
    for (const victim of removed) remove(victim);
    units[index] = fragment;
    result.items.splice(insertion, 0, {
      fileId: unit.fileId, ranges: fragment.mergedRanges, priority: unit.priority,
      estimatedBytes: fragment.estimatedBytes, reason: "indexed caller lines",
      expectedEvidence: ["CALLS", ...unit.evidenceKeys.filter(key => key !== "CALLS")].slice(0, 4)
    });
    result.marginalUtilityBySelectedFile[unit.relativePath] = selectionUtility(fragment, [...selected.values()]);
    result.selectedPaths.splice(insertion, 0, unit.absolutePath);
    selected.set(unit.absolutePath, fragment);
    coordinates.set(unit.absolutePath, fragment.coordinateRanges);
    result.totalBytes += fragment.estimatedBytes;
  }
  // Once actual calls are readable, an unrelated file head adds cost even when
  // there is a spare slot. Never trim an anchor, a real position or a caller.
  if ([...selected.values()].some(unit => callers.get(unit.absolutePath)?.some(call => covers(unit.mergedRanges, call)))) {
    for (const unit of selected.values()) {
      if (!callers.has(unit.absolutePath) && policy.isReplaceable(unit)
        && unit.file.positions.every(position => position.line === 1 && position.column === 1)
        && unit.mergedRanges.every(range => range.startLine === 1)) remove(unit);
    }
  }
  result.selectedCoordinateRangesByPath = coordinates;
}

function affordableCallerUnit(input: {
  unit: ReadUnit;
  current?: ReadUnit;
  base?: ReadUnit;
  needed: IndexedCallerReadRange[];
  victims: ReadUnit[];
  selected: ReadonlyMap<string, ReadUnit>;
  result: CallerPlan;
  policy: CallerPolicy;
}): { fragment: ReadUnit; removed: ReadUnit[] } | undefined {
  const { unit, current, base, needed, victims, selected, result, policy } = input;
  const retained = new Map(selected);
  if (current) retained.delete(current.absolutePath);
  let available = result.maxReadBytes - result.totalBytes + (current?.estimatedBytes ?? 0);
  const removed: ReadUnit[] = [];
  const all = callerLineUnit(unit, needed, base);
  const canInclude = () => retained.size < result.maxFiles && policy.canInclude(unit, retained);
  for (const victim of victims) {
    if (all.estimatedBytes <= available && canInclude()) break;
    removed.push(victim);
    retained.delete(victim.absolutePath);
    available += victim.estimatedBytes;
  }
  if (!canInclude()) return undefined;
  const affordable: IndexedCallerReadRange[] = [];
  let remaining = available - (base?.estimatedBytes ?? 0);
  for (const call of needed) {
    if (call.estimatedBytes > remaining) continue;
    affordable.push(call);
    remaining -= call.estimatedBytes;
  }
  if (!affordable.length) return undefined;
  const fragment = callerLineUnit(unit, affordable, base);
  // Return unnecessary victims if only a subset of calls could fit.
  while (removed.length > 0) {
    const last = removed.at(-1);
    if (!last || fragment.estimatedBytes > available - last.estimatedBytes) break;
    retained.set(last.absolutePath, last);
    if (!canInclude()) break;
    removed.pop();
    available -= last.estimatedBytes;
  }
  return { fragment, removed };
}

function samePosition(left: RouterPosition, right: RouterPosition): boolean {
  return left.line === right.line && left.column === right.column;
}
