import { readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { anchorWindows } from "../../discovery/anchor-windows.js";
import { sourceRangeContainsPosition } from "../../runtime/source-range.js";
import { resolvedPathWithinRepo } from "../java-index-file-parse.js";
import type {
  IndexedCallerReadRange,
  IndexedReadRange,
  IndexedReadRangeRequest,
  IndexedReadRangeResult,
  JavaCallSiteFact,
  JavaFileBundle,
  JavaMethodFacts,
  SourcePosition,
  SourceRange
} from "../index-types.js";
import type { FactsReader } from "../facts-reader.js";
import type { MyBatisMapperResourceFacts } from "../mybatis-types.js";

type JavaReadRangeSubject = Pick<JavaFileBundle, "types" | "methods">;

export type ReadRangeDeps = {
  store: FactsReader;
  repoRoot: string;
  toRelative(inputPath: string): string;
};

const EXTREME_METHOD_LINES = 300;
const EXTREME_METHOD_WINDOW_LINES = 40;
const EXTREME_METHOD_TAIL_LINES = 5;
const ANCHOR_WINDOW_RADIUS = 16;
const READ_RANGE_MERGE_GAP_LINES = 3;
const METHODLESS_TYPE_MAX_LINES = 80;
const SIBLING_CALLEE_MAX = 2;
const SIBLING_CALLEE_NEAR_LINES = 80;
// A statement this large alone exceeds the default balanced source budget.
const OVERSIZED_XML_STATEMENT_BYTES = 14 * 1024;
const XML_STATEMENT_WINDOW_BYTES = 4 * 1024;

type UnlocatedReadRange = Omit<IndexedReadRange, "range">;

function relativePathOf(deps: ReadRangeDeps, inputPath: string): string {
  return deps.toRelative(inputPath) || inputPath.replaceAll("\\", "/");
}

export async function queryReadRanges(
  deps: ReadRangeDeps,
  requests: IndexedReadRangeRequest[]
): Promise<IndexedReadRangeResult[]> {
  const resolvedRepoRoot = await realpath(deps.repoRoot).catch(() => path.resolve(deps.repoRoot));
  return Promise.all(requests.map(async request => {
    try {
      const relative = relativePathOf(deps, request.file);
      const absolute = path.resolve(deps.repoRoot, relative);
      const readablePath = await resolvedPathWithinRepo(absolute, resolvedRepoRoot);
      if (!readablePath) return { file: request.file, ranges: [] };
      const content = await readFile(readablePath, "utf8");
      const bundle = relative.endsWith(".java") ? readJavaFacts(deps.store, relative) : undefined;
      const resource = bundle ? undefined : deps.store.myBatisResource(relative);
      return { ...readRangesFor(bundle, resource, content, request.positions, request.callerRanges), file: request.file };
    } catch {
      return { file: request.file, ranges: [] };
    }
  }));
}

function readJavaFacts(store: FactsReader, relative: string): JavaReadRangeSubject | undefined {
  return store.readRangeFacts ? store.readRangeFacts(relative) : store.files([relative])[0];
}

/** Plans the ranges of one file from its facts and the given content (which the caller has already read). */
export function readRangesFor(
  bundle: JavaReadRangeSubject | undefined,
  resource: MyBatisMapperResourceFacts | undefined,
  content: string,
  requested: SourcePosition[],
  indexedCalls?: readonly SourceRange[]
): Omit<IndexedReadRangeResult, "file"> {
  const positions = requested.length > 0 ? requested : [{ line: 1, column: 1 }];
  const java = bundle ? javaReadRanges(bundle, positions) : { ranges: [] as UnlocatedReadRange[], extremeMethod: false, anchorLines: [] as number[] };
  const starts = lineStartOffsets(content);
  // A trailing newline adds an exclusive EOF position, with no additional readable line.
  const lastLine = starts.length - Number(starts.at(-1) === content.length);
  const xmlRanges = !bundle && resource ? xmlReadRanges(resource, positions, content, starts) : [];
  const unmerged = java.ranges.length > 0 || xmlRanges.length > 0
    ? [...java.ranges, ...xmlRanges]
    : positions.map(position => fallbackReadRange(position));
  const ranges = mergeWorkerReadRanges(unmerged, lastLine).map(range => ({
    ...range,
    range: sourceRangeForLines(content, starts, range.startLine, range.endLine),
    estimatedBytes: utf8BytesForLines(content, starts, range.startLine, range.endLine)
  }));
  // Report anchors whose window was dropped.
  const uncoveredAnchorLines = [...new Set(java.anchorLines)]
    .filter(line => !ranges.some(range => range.startLine <= line && line <= range.endLine))
    .sort((a, b) => a - b);
  return {
    ranges,
    ...(indexedCalls?.length ? { callerRanges: projectCallerRanges(content, starts, lastLine, indexedCalls) } : {}),
    ...(java.extremeMethod ? { extremeMethod: true } : {}),
    ...(uncoveredAnchorLines.length > 0 ? { uncoveredAnchorLines } : {})
  };
}

function projectCallerRanges(
  content: string,
  starts: readonly number[],
  lastLine: number,
  indexedCalls: readonly SourceRange[]
): IndexedCallerReadRange[] {
  return indexedCalls.flatMap(({ start, end }) => {
    const startLine = start.line;
    // Stored calls are end-exclusive; column 1 belongs to the next line.
    const endLine = end.line - Number(end.column === 1);
    if (startLine < 1 || endLine < startLine || endLine > lastLine) return [];
    const estimatedBytes = utf8BytesForLines(content, starts, startLine, endLine);
    return estimatedBytes > 0
      ? [{ startLine, endLine, estimatedBytes, range: sourceRangeForLines(content, starts, startLine, endLine) }]
      : [];
  });
}

export function javaReadRanges(bundle: JavaReadRangeSubject, positions: SourcePosition[]): { ranges: UnlocatedReadRange[]; extremeMethod: boolean; anchorLines: number[] } {
  const ranges: UnlocatedReadRange[] = [];
  const headerTypes = new Set<string>();
  const emittedMethods = new Set<string>();
  let extremeMethod = false;
  // Collect each method's positions before emitting its windows.
  const anchorsByMethodId = new Map<string, number[]>();
  const selectedMethods: JavaMethodFacts[] = [];
  const emitMethod = (method: JavaMethodFacts, anchors: readonly number[]): void => {
    if (emittedMethods.has(method.methodId)) return;
    emittedMethods.add(method.methodId);
    const endLine = methodRangeEnd(method.range, method.bodyRange);
    if (endLine - method.range.start.line + 1 > EXTREME_METHOD_LINES) {
      extremeMethod = true;
      // Keep the signature, closing brace and windows centered at explicit anchors.
      ranges.push({
        startLine: method.range.start.line,
        endLine: Math.min(endLine, method.range.start.line + EXTREME_METHOD_WINDOW_LINES - 1),
        kind: "method",
        estimatedBytes: 0
      });
      if (anchors.length > 0) {
        for (const window of anchorWindows(method.range.start.line, endLine, anchors, ANCHOR_WINDOW_RADIUS)) {
          ranges.push({ startLine: window.startLine, endLine: window.endLine, kind: "method", estimatedBytes: 0 });
        }
      }
      const tailStart = Math.max(
        method.range.start.line + EXTREME_METHOD_WINDOW_LINES,
        endLine - (anchors.length > 0 ? EXTREME_METHOD_TAIL_LINES : EXTREME_METHOD_WINDOW_LINES) + 1
      );
      ranges.push({ startLine: tailStart, endLine, kind: "method", estimatedBytes: 0 });
    } else {
      ranges.push({ startLine: method.range.start.line, endLine, kind: "method", estimatedBytes: 0 });
    }
    const owner = bundle.types.find(type => type.typeId === method.ownerTypeId);
    if (owner && !headerTypes.has(owner.typeId)) {
      ranges.push(typeHeaderRange(owner.range));
      headerTypes.add(owner.typeId);
    }
  };
  for (const position of positions) {
    const methods = bundle.methods.filter(item => rangeContainsLine(item.range, position.line));
    // Column 1 is also the line-only sentinel. Other columns are 1-based UTF-16, with an exclusive end.
    const precise = position.column === 1 ? undefined : methods
      .filter(item => sourceRangeContainsPosition(item.range, position))
      .sort((left, right) => right.range.start.line - left.range.start.line
        || right.range.start.column - left.range.start.column)[0];
    const method = precise ?? methods.sort((left, right) => right.range.start.line - left.range.start.line)[0];
    if (method) {
      const anchors = anchorsByMethodId.get(method.methodId) ?? [];
      anchors.push(position.line);
      anchorsByMethodId.set(method.methodId, anchors);
      if (!selectedMethods.some(item => item.methodId === method.methodId)) selectedMethods.push(method);
      continue;
    }
    const owner = bundle.types
      .filter(type => rangeContainsLine(type.range, position.line))
      .sort((left, right) => right.range.start.line - left.range.start.line)[0];
    if (owner) {
      ranges.push(typeReadRange(bundle, owner));
      headerTypes.add(owner.typeId);
    } else {
      ranges.push(fallbackReadRange(position));
    }
  }
  for (const method of selectedMethods) {
    emitMethod(method, anchorsByMethodId.get(method.methodId) ?? []);
    for (const sibling of sameOwnerCallees(bundle, method)) emitMethod(sibling, []);
  }
  const anchorLines = [...anchorsByMethodId.values()].flat();
  return { ranges, extremeMethod, anchorLines };
}

function sameOwnerCallees(bundle: JavaReadRangeSubject, method: JavaMethodFacts): JavaMethodFacts[] {
  const selectedEnd = methodRangeEnd(method.range, method.bodyRange);
  const siblings = bundle.methods.filter(item =>
    item.methodId !== method.methodId
    && item.ownerTypeId === method.ownerTypeId
    && !item.constructor
    && item.range.start.line > method.range.start.line
    && item.range.start.line - selectedEnd <= SIBLING_CALLEE_NEAR_LINES
  );
  const callees: JavaMethodFacts[] = [];
  for (const site of method.callSites) {
    if (!isUnqualifiedOrThisCall(site)) continue;
    const matches = siblings.filter(item => item.name === site.name && item.parameters.length === site.arity);
    if (matches.length !== 1) continue;
    const callee = matches[0]!;
    if (!callees.some(item => item.methodId === callee.methodId)) callees.push(callee);
    if (callees.length >= SIBLING_CALLEE_MAX) break;
  }
  return callees;
}

function isUnqualifiedOrThisCall(site: JavaCallSiteFact): boolean {
  if (site.kind !== "METHOD_INVOCATION") return false;
  const receiver = site.receiverText?.trim();
  return !receiver || receiver === "this";
}

function xmlReadRanges(
  resource: MyBatisMapperResourceFacts,
  positions: SourcePosition[],
  content: string,
  starts: readonly number[]
): UnlocatedReadRange[] {
  const ranges: UnlocatedReadRange[] = [];
  for (const position of positions) {
    const statement = resource.statements.find(item => item.range && sourceRangeContainsPosition(item.range, position));
    if (statement?.range) {
      ranges.push(xmlStatementReadRange(statement.range, position, content, starts));
      continue;
    }
    const resultMap = resource.resultMaps.find(item => item.range && sourceRangeContainsPosition(item.range, position));
    if (resultMap?.range) {
      ranges.push({
        startLine: resultMap.range.start.line,
        endLine: resultMap.range.end.line,
        kind: "xml-resultMap",
        estimatedBytes: 0
      });
      continue;
    }
    ranges.push(fallbackReadRange(position));
  }
  return ranges;
}

function xmlStatementReadRange(
  range: SourceRange,
  position: SourcePosition,
  content: string,
  starts: readonly number[]
): UnlocatedReadRange {
  const { start, end } = range;
  if (utf8BytesForLines(content, starts, start.line, end.line) <= OVERSIZED_XML_STATEMENT_BYTES) {
    return { startLine: start.line, endLine: end.line, kind: "xml-statement", estimatedBytes: 0 };
  }
  // Large statements get a partial, whole-line window starting at the requested position.
  const fallback = fallbackReadRange(position);
  const lastLine = Math.min(fallback.endLine, end.line);
  let endLine = position.line;
  let bytes = utf8BytesForLines(content, starts, endLine, endLine);
  while (endLine < lastLine) {
    const nextLine = endLine + 1;
    bytes += utf8BytesForLines(content, starts, nextLine, nextLine);
    if (bytes > XML_STATEMENT_WINDOW_BYTES) break;
    endLine = nextLine;
  }
  return { ...fallback, startLine: position.line, endLine };
}

function methodRangeEnd(range: SourceRange, bodyRange: SourceRange | undefined): number {
  return Math.max(range.end.line, bodyRange?.end.line ?? 0);
}

function typeReadRange(bundle: JavaReadRangeSubject, owner: JavaReadRangeSubject["types"][number]): UnlocatedReadRange {
  const instanceMethods = bundle.methods.filter(method => method.ownerTypeId === owner.typeId && !method.constructor);
  if (instanceMethods.length === 0) {
    return {
      startLine: owner.range.start.line,
      endLine: Math.min(Math.max(owner.range.end.line, owner.range.start.line), owner.range.start.line + METHODLESS_TYPE_MAX_LINES - 1),
      kind: "type",
      estimatedBytes: 0
    };
  }
  return typeHeaderRange(owner.range);
}

function rangeContainsLine(range: SourceRange, line: number): boolean {
  return range.start.line <= line && line <= range.end.line;
}

function typeHeaderRange(range: SourceRange): UnlocatedReadRange {
  return {
    startLine: range.start.line,
    endLine: Math.min(range.end.line, range.start.line + 12),
    kind: "type",
    estimatedBytes: 0
  };
}

function fallbackReadRange(position: SourcePosition): UnlocatedReadRange {
  return {
    startLine: Math.max(1, position.line - 10),
    endLine: Math.max(1, position.line + 22),
    kind: "fallback",
    estimatedBytes: 0
  };
}

function mergeWorkerReadRanges(ranges: UnlocatedReadRange[], lastLine: number): UnlocatedReadRange[] {
  const merged: UnlocatedReadRange[] = [];
  for (const range of [...ranges].sort((left, right) => left.startLine - right.startLine || left.endLine - right.endLine)) {
    const startLine = Math.max(1, range.startLine);
    const endLine = Math.min(lastLine, range.endLine);
    if (startLine > endLine) continue;
    const current = { ...range, startLine, endLine };
    const previous = merged.at(-1);
    if (previous && current.startLine <= previous.endLine + READ_RANGE_MERGE_GAP_LINES + 1) {
      previous.endLine = Math.max(previous.endLine, current.endLine);
      previous.kind = previous.kind === "method" || current.kind !== "method" ? previous.kind : current.kind;
      previous.kinds = [...new Set([...(previous.kinds ?? [previous.kind]), ...(current.kinds ?? [current.kind])])];
    } else {
      merged.push({ ...current, kinds: [...new Set(current.kinds ?? [current.kind])] });
    }
  }
  return merged;
}

export function lineStartOffsets(content: string): number[] {
  const starts = [0];
  for (let index = 0; index < content.length; index += 1) {
    if (content.charCodeAt(index) === 10) starts.push(index + 1);
  }
  return starts;
}

export function utf8BytesForLines(content: string, starts: readonly number[], startLine: number, endLine: number): number {
  const start = starts[Math.min(Math.max(startLine - 1, 0), starts.length - 1)]!;
  const end = endLine < starts.length ? starts[endLine]! : content.length;
  return Buffer.byteLength(content.slice(start, Math.max(start, end)), "utf8");
}

export function sourceRangeForLines(content: string, starts: readonly number[], startLine: number, endLine: number): SourceRange {
  const startOffset = starts[Math.min(Math.max(startLine - 1, 0), starts.length - 1)]!;
  const endOffset = endLine < starts.length ? starts[endLine]! : content.length;
  return {
    start: sourcePositionAtOffset(starts, startOffset),
    end: sourcePositionAtOffset(starts, Math.max(startOffset, endOffset))
  };
}

function sourcePositionAtOffset(starts: readonly number[], offset: number): SourcePosition {
  let low = 0;
  let high = starts.length - 1;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (starts[middle]! <= offset) low = middle;
    else high = middle - 1;
  }
  return { line: low + 1, column: offset - starts[low]! + 1 };
}
