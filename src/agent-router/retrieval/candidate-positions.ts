// input: Ranked candidates, bounded shortlist, and optional exact anchor methods.
// output: One range request per shortlisted file, with indexed caller positions when available.
import type { CandidateFile, RouterPosition } from "../../agent-types.js";
import type { RouterIndex } from "../../java-index/router-java-index.js";
import { rethrowIfTerminal } from "../../runtime/intelligence-error.js";
import type { IndexedReadRangeRequest, IndexedReadRangeResult } from "../../java-index/index-types.js";
import type { SourceRange } from "../../runtime/source-range.js";
import type { ReadPlanBuildResult } from "../read-plan.js";
import type { ReadUnit } from "./retrieval-types.js";
import { selectionUtility } from "./selection-utility.js";

const CALLER_QUERY_LIMIT = 32;
const CALLER_POSITIONS_PER_FILE = 8;

type LocateCandidatesInput = {
  readonly files: readonly CandidateFile[];
  readonly shortlist: readonly CandidateFile[];
  readonly javaIndex: Pick<RouterIndex, "queryCallers">;
  readonly callerMethodIds?: readonly string[];
  readonly isAnchor: (file: CandidateFile) => boolean;
};

export async function locateReadPlanCandidates(input: LocateCandidatesInput): Promise<{
  files: CandidateFile[];
  requests: IndexedReadRangeRequest[];
}> {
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
  const callers = await callerPositionsByPath(input);
  const files = input.shortlist.map(file => {
    const callRanges = callers.get(file.absolutePath);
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
  const requests = files.map(file => ({
    file: file.absolutePath,
    positions: positionsByPath.get(file.absolutePath) ?? file.positions,
    ...(callers.has(file.absolutePath) ? { callerRanges: callers.get(file.absolutePath) } : {})
  }));
  return { files, requests };
}

async function callerPositionsByPath(input: LocateCandidatesInput): Promise<Map<string, SourceRange[]>> {
  const positionsByPath = new Map<string, SourceRange[]>();
  if (!input.callerMethodIds?.length || !input.javaIndex.queryCallers) return positionsByPath;
  const paths = new Map(input.shortlist.flatMap(file => file.path ? [[file.path, file.absolutePath] as const] : []));
  if (paths.size === 0) return positionsByPath;
  for (const methodId of [...new Set(input.callerMethodIds)].sort()) {
    try {
      const references = await input.javaIndex.queryCallers(methodId, CALLER_QUERY_LIMIT, true);
      for (const reference of references.slice(0, CALLER_QUERY_LIMIT)) {
        if (reference.kind !== "CALLS" || reference.targetId !== methodId || !reference.range) continue;
        const absolutePath = paths.get(reference.sourceFile);
        if (!absolutePath) continue;
        // Stored call ranges already use 1-based lines and UTF-16 columns.
        const range = reference.range;
        const positions = positionsByPath.get(absolutePath) ?? [];
        if (positions.length >= CALLER_POSITIONS_PER_FILE || positions.some(item => samePosition(item.start, range.start))) continue;
        positions.push(range);
        positionsByPath.set(absolutePath, positions);
      }
    } catch (error) {
      rethrowIfTerminal(error);
      // Optional caller positions leave the existing planner evidence usable on lookup failure.
    }
  }
  return positionsByPath;
}

/** Spend at most one remaining file slot on a fully priced call in the original shortlist. */
export function appendCallerFallback(
  result: Omit<ReadPlanBuildResult, "compactPositionGaps">,
  units: ReadUnit[],
  ranges: readonly IndexedReadRangeResult[],
  canAppend: (file: CandidateFile) => boolean
): void {
  const remainingBytes = result.maxReadBytes - result.totalBytes;
  if (result.budgetExceededByAnchor || result.items.length >= result.maxFiles || remainingBytes <= 0) return;
  const selected = new Set(result.selectedPaths);
  const callerRanges = new Map(ranges.filter(entry => entry.callerRanges?.length).map(entry => [entry.file, entry.callerRanges]));
  for (const [index, unit] of units.entries()) {
    if (selected.has(unit.absolutePath) || !canAppend(unit.file)) continue;
    const caller = callerRanges.get(unit.absolutePath)?.find(range => range.estimatedBytes <= remainingBytes);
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
    result.items.push({
      fileId: unit.fileId, ranges: spans, priority: unit.priority, estimatedBytes, reason,
      expectedEvidence: unit.evidenceKeys.slice(0, 4)
    });
    result.marginalUtilityBySelectedFile[unit.relativePath] = selectionUtility(fragment, units.filter(value => selected.has(value.absolutePath)));
    result.selectedPaths.push(unit.absolutePath);
    result.selectedCoordinateRangesByPath = new Map([...result.selectedCoordinateRangesByPath, [unit.absolutePath, fragment.coordinateRanges]]);
    result.totalBytes += estimatedBytes;
    return;
  }
}

function samePosition(left: RouterPosition, right: RouterPosition): boolean {
  return left.line === right.line && left.column === right.column;
}
