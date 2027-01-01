import assert from "node:assert/strict";
import test from "node:test";
import { extractJavaFile } from "../ast-extractor.js";
import { createJavaParserBackend } from "../java-parser-backend.js";
import type { JavaFileBundle, JavaMethodFacts, JavaTypeFacts, SourcePosition, SourceRange } from "../index-types.js";
import { extractMyBatisMapperFacts } from "../mybatis-xml-extractor.js";
import { javaReadRanges, readRangesFor } from "./sql-read-ranges.js";

const range = (startLine: number, endLine: number): SourceRange => ({
  start: { line: startLine, column: 1 },
  end: { line: endLine, column: 2 }
});

// A 422-line file whose single method spans lines 2..421 - the same shape as
// the C3 probe fixture, exercised through the real javaReadRanges logic.
function longMethodBundle(): JavaFileBundle {
  const file = "LongMethod.java";
  const type: JavaTypeFacts = {
    typeId: "type:long",
    fqn: "long.LongMethod",
    simpleName: "LongMethod",
    kind: "class",
    fileId: `file:${file}`,
    range: range(1, 422),
    modifiers: ["public"],
    annotations: [],
    typeParameters: [],
    extends: [],
    implements: [],
    permits: [],
    fieldIds: [],
    methodIds: ["method:long#action()"],
    confidence: 1
  };
  const method: JavaMethodFacts = {
    methodId: "method:long#action()",
    ownerTypeId: "type:long",
    name: "action",
    constructor: false,
    signatureKey: "action()",
    range: range(2, 421),
    bodyRange: range(2, 421),
    modifiers: ["private"],
    annotations: [],
    typeParameters: [],
    parameters: [],
    throws: [],
    callSites: [],
    localTypes: []
  };
  return {
    file: {
      fileId: `file:${file}`,
      relativePath: file,
      sourceRoot: "src",
      module: "root",
      sourceSet: "main",
      packageName: "long",
      imports: [],
      topLevelTypeIds: [type.typeId],
      allTypeIds: [type.typeId],
      contentHash: "fixture",
      size: 5000,
      parseState: "COMPLETE",
      parseErrorCount: 0,
      generation: 1
    },
    types: [type],
    fields: [],
    methods: [method],
    edges: []
  };
}

function covered(lines: number[], windows: Array<{ startLine: number; endLine: number }>): boolean {
  return lines.every(line => windows.some(w => w.startLine <= line && line <= w.endLine));
}

test("method windows prefer exact UTF-16 positions while preserving line-only selection", async () => {
  const declarationLine = "  void act(int value) {} /* 中文🚀 */ void act(String value) {";
  const content = ["class Overloads {", ...Array<string>(15).fill(""), declarationLine, "    String copy = value;", "  }", "}"].join("\n");
  const relativePath = "src/main/java/Overloads.java";
  const bundle = { ...extractJavaFile({
    repoRoot: "/repo", absolutePath: `/repo/${relativePath}`, relativePath, sourceRoot: "src/main/java",
    module: "", sourceSet: "main", content, size: Buffer.byteLength(content), contentHash: "fixture", generation: 1
  }, await createJavaParserBackend()), edges: [] };
  const [first, second] = bundle.methods;
  assert.ok(first && second);
  assert.equal(first.range.start.line, second.range.start.line);
  assert.equal(second.range.start.column, declarationLine.indexOf("void act(String") + 1, "AST columns count UTF-16 units");

  const precise = javaReadRanges(bundle, [second.range.start]).ranges.filter(item => item.kind === "method");
  assert.deepEqual(precise.map(item => [item.startLine, item.endLine]), [[second.range.start.line, second.range.end.line]]);
  const lineOnly = javaReadRanges(bundle, [{ line: first.range.start.line, column: 1 }]).ranges.filter(item => item.kind === "method");
  assert.deepEqual(lineOnly.map(item => [item.startLine, item.endLine]), [[first.range.start.line, first.range.end.line]]);
});

test("read ranges stop at the last physical line and retain exact UTF-8 costs and UTF-16 bounds", () => {
  const lastLine = "// 中文😀";
  const source = ["package demo;", "", "class TextPriceClient {", "  String quote = \"é\";", "}", "", lastLine].join("\r\n");
  for (const newline of ["", "\r\n"]) {
    const content = source + newline;
    const { ranges } = readRangesFor(undefined, undefined, content, [
      { line: 1, column: 1 }, { line: 7, column: 4 }, { line: 80, column: 1 }
    ]);
    assert.deepEqual(ranges.map(({ startLine, endLine, range, estimatedBytes }) => ({ startLine, endLine, range, estimatedBytes })), [{
      startLine: 1,
      endLine: 7,
      range: { start: { line: 1, column: 1 }, end: newline ? { line: 8, column: 1 } : { line: 7, column: lastLine.length + 1 } },
      estimatedBytes: Buffer.byteLength(content, "utf8")
    }]);
  }
  assert.deepEqual(readRangesFor(undefined, undefined, "", []).ranges, []);
});

test("MyBatis windows distinguish adjacent same-line statements by UTF-16 position", () => {
  const sharedLine = '  </select><!-- 中文🚀 -->  <update id="second">';
  const content = [
    '<mapper namespace="demo.Mapper">',
    '  <select id="first">',
    sharedLine,
    '    update demo set value = 1',
    '  </update>',
    '</mapper>',
    ''
  ].join("\r\n");
  const resource = extractMyBatisMapperFacts({
    relativePath: "src/main/resources/Mapper.xml", content, contentHash: "fixture", generation: 1
  });
  assert.ok(resource);
  const second = resource.statements.find(statement => statement.id === "second")?.range;
  assert.ok(second);
  assert.equal(second.start.column, sharedLine.indexOf("<update") + 1);

  const precise = readRangesFor(undefined, resource, content, [second.start]).ranges;
  assert.deepEqual(precise.map(({ kind, startLine, endLine, estimatedBytes }) => [kind, startLine, endLine, estimatedBytes]),
    [["xml-statement", 3, 5, Buffer.byteLength(content.split("\r\n").slice(2, 5).join("\r\n") + "\r\n")]]);
  const lineOnly = readRangesFor(undefined, resource, content, [{ line: second.start.line, column: 1 }]).ranges;
  assert.deepEqual(lineOnly.map(({ kind, startLine, endLine }) => [kind, startLine, endLine]), [["xml-statement", 2, 3]]);
  const endExclusive = readRangesFor(undefined, resource, content, [second.end]).ranges;
  assert.deepEqual(endExclusive.map(({ kind }) => kind), ["fallback"]);
  const unknown = readRangesFor(undefined, resource, content, []).ranges;
  assert.deepEqual(unknown.map(({ kind, startLine, endLine }) => [kind, startLine, endLine]), [["fallback", 1, 6]]);
});

test("MyBatis statement and fallback limits count physical UTF-8 bytes at each boundary", () => {
  const open = '  <select id="byId">\r\n';
  const select = "    SELECT '订单' ";
  const close = "    FROM orders\r\n  </select>\r\n";
  const full = 14 * 1024;
  const window = 4 * 1024;
  for (const [statementBytes, headBytes, kind, endLine, expectedBytes] of [
    [full, window, "xml-statement", 5, full],
    [full + 1, window, "fallback", 3, window],
    [full + 1, window + 1, "fallback", 2, Buffer.byteLength(open)]
  ] as const) {
    const head = open + select + " ".repeat(headBytes - Buffer.byteLength(open + select + "\r\n")) + "\r\n";
    const statement = head + " ".repeat(statementBytes - headBytes - Buffer.byteLength(close)) + close;
    const content = '<mapper namespace="demo.Mapper">\r\n' + statement + "</mapper>\r\n";
    const resource = extractMyBatisMapperFacts({ relativePath: "Mapper.xml", content, contentHash: "fixture", generation: 1 });
    const position = resource?.statements[0]?.range?.start;
    assert.ok(resource && position);
    const { ranges } = readRangesFor(undefined, resource, content, [position]);
    assert.deepEqual(ranges.map(r => [r.kind, r.startLine, r.endLine, r.estimatedBytes]), [[kind, 2, endLine, expectedBytes]]);
  }
});

test("T03: an anchor at line 201 of an extreme method is covered by its own window", () => {
  const { ranges } = javaReadRanges(longMethodBundle(), [{ line: 201, column: 5 } as SourcePosition]);
  assert.ok(ranges.length > 0);
  assert.ok(covered([201], ranges), `line 201 must be inside a returned window, got ${JSON.stringify(ranges.map(w => [w.startLine, w.endLine]))}`);
});

test("T03: anchors at lines 100 and 350 of an extreme method are both covered", () => {
  const { ranges } = javaReadRanges(longMethodBundle(), [
    { line: 100, column: 5 },
    { line: 350, column: 5 }
  ] as SourcePosition[]);
  assert.ok(covered([100, 350], ranges), `both anchors must survive, got ${JSON.stringify(ranges.map(w => [w.startLine, w.endLine]))}`);
});

test("T03: a position on the owning type's closing line still gets a window without losing method anchors", () => {
  const { ranges } = javaReadRanges(longMethodBundle(), [
    { line: 201, column: 5 },
    { line: 422, column: 1 }
  ] as SourcePosition[]);
  assert.ok(ranges.length > 0, "the request still produces windows");
  assert.ok(covered([201], ranges), `the in-method anchor keeps its window, got ${JSON.stringify(ranges.map(w => [w.startLine, w.endLine]))}`);
});
import { Buffer } from "node:buffer";
import { lineStartOffsets, sourceRangeForLines, utf8BytesForLines } from "./sql-read-ranges.js";

// T03: window costs and coordinates must be exact UTF-8 bytes on CRLF content
// with multibyte characters - never a character-count estimate.
test("T03: CRLF + emoji window bytes equal the real UTF-8 slice and ranges land on the right lines", () => {
  const content = [
    "package demo;",
    "public class EmojiService {",
    "    // emoji cost check: 🚀🚀🚀 (3 x 4 bytes)",
    "    int a = 1;",
    "    int b = 2;",
    "}",
    ""
  ].join("\r\n");
  const starts = lineStartOffsets(content);
  const bytes = utf8BytesForLines(content, starts, 2, 4);
  // Lines 2..4 end-exclusive at the start of line 5.
  const startOffset = starts[1]!;
  const endOffset = starts[4]!;
  assert.equal(bytes, Buffer.byteLength(content.slice(startOffset, endOffset), "utf8"), "reported cost must equal the real UTF-8 byte slice");
  assert.ok(bytes > endOffset - startOffset, "multibyte emoji + CRLF must cost more bytes than characters");
  const range = sourceRangeForLines(content, starts, 2, 4);
  assert.equal(range.start.line, 2);
  assert.equal(range.start.column, 1);
  // End-exclusive convention: covering lines 2..4 ends at the first column of line 5.
  assert.equal(range.end.line, 5);
  assert.equal(range.end.column, 1);
  const line3 = content.split("\r\n")[2]!;
  assert.ok(line3.includes("🚀"), "sanity: the window really contains the emoji line");
});


test("the worker prices complete indexed caller lines in UTF-8 without widening the normal ranges", () => {
  const source = 'first\r\n  调用(\r\n    "é😀"\r\n  );\r\nlast\n';
  const indexed = { start: { line: 2, column: 3 }, end: { line: 4, column: 4 } };
  const lineBoundary = { start: { line: 2, column: 3 }, end: { line: 4, column: 1 } };
  const eofBoundary = { start: { line: 5, column: 1 }, end: { line: 6, column: 1 } };
  const beyondEof = { start: { line: 5, column: 1 }, end: { line: 6, column: 2 } };
  const outside = { start: { line: 8, column: 1 }, end: { line: 8, column: 3 } };
  const positions = [{ line: 1, column: 1 }];
  const result = readRangesFor(undefined, undefined, source, positions, [indexed, lineBoundary, eofBoundary, beyondEof, outside]);
  assert.deepEqual(result.ranges, readRangesFor(undefined, undefined, source, positions).ranges);
  assert.deepEqual(result.callerRanges, [
    { startLine: 2, endLine: 4, range: { start: { line: 2, column: 1 }, end: { line: 5, column: 1 } },
      estimatedBytes: Buffer.byteLength('  调用(\r\n    "é😀"\r\n  );\r\n') },
    { startLine: 2, endLine: 3, range: { start: { line: 2, column: 1 }, end: { line: 4, column: 1 } },
      estimatedBytes: Buffer.byteLength('  调用(\r\n    "é😀"\r\n') },
    { startLine: 5, endLine: 5, range: { start: { line: 5, column: 1 }, end: { line: 6, column: 1 } },
      estimatedBytes: Buffer.byteLength("last\n") }
  ]);
});
