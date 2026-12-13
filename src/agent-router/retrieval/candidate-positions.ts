// input: Ranked candidates, bounded shortlist, and exact anchor method IDs.
// output: One range request per shortlisted file, with indexed caller positions when available.
import type { CandidateFile, ImpactOptions, RouterPosition } from "../../agent-types.js";
import type { RouterIndex } from "../../java-index/router-java-index.js";
import { rethrowIfTerminal } from "../../runtime/intelligence-error.js";
import type { IndexedReadRangeRequest, IndexedReadRangeResult } from "../../java-index/index-types.js";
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
  policy: {
    readonly isReplaceable: (unit: ReadUnit) => boolean;
    readonly canInclude: (unit: ReadUnit, selected: ReadonlyMap<string, ReadUnit>, victim?: ReadUnit) => boolean;
    readonly preferCallers: boolean;
  }
): void {
  if (result.budgetExceededByAnchor) return;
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
    if (current && !(policy.preferCallers && incidentalImporter(unit) && calls.length === 1
      && calls[0] && calls[0].estimatedBytes < current.estimatedBytes)) continue;
    const remainingBytes = result.maxReadBytes - result.totalBytes;
    const canAppend = result.items.length < result.maxFiles && (!usedSpareSlot || policy.preferCallers)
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

function samePosition(left: RouterPosition, right: RouterPosition): boolean {
  return left.line === right.line && left.column === right.column;
}
