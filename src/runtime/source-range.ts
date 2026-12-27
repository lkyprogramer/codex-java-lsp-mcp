// input: Positions produced by JDT LS and the Tree-sitter JavaIndex.
// output: One persisted range convention shared by every module.
// pos: 1-based line, 1-based UTF-16 code-unit column, end exclusive.
export type SourcePosition = { line: number; column: number };
export type SourceRange = { start: SourcePosition; end: SourcePosition };

/** Column 1 is also the line-only sentinel. Other columns are 1-based UTF-16, with an exclusive end. */
export function sourceRangeContainsPosition(range: SourceRange, position: SourcePosition): boolean {
  const { start, end } = range;
  return start.line <= position.line && position.line <= end.line && (position.column === 1
    || ((position.line !== start.line || position.column >= start.column)
      && (position.line !== end.line || position.column < end.column)));
}

export function sourceRangesEqual(left: SourceRange | undefined, right: SourceRange): boolean {
  return left !== undefined
    && left.start.line === right.start.line
    && left.start.column === right.start.column
    && left.end.line === right.end.line
    && left.end.column === right.end.column;
}
