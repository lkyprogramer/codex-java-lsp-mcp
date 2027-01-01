import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { extractMyBatisMapperFacts, locateMapperElementRange } from "./mybatis-xml-extractor.js";

const dirname = import.meta.dirname;
const fixturesRoot = path.resolve(dirname, "..", "..", "fixtures", "framework-mybatis");

function extract(content: string, relativePath = "src/main/resources/mapper/OrderMapper.xml") {
  return extractMyBatisMapperFacts({ relativePath, content, contentHash: "test", generation: 1 });
}

test("extractMyBatisMapperFacts reads namespace, statements, resultMaps and includes from a real mapper file", () => {
  const relativePath = "src/main/resources/mapper/OrderMapper.xml";
  const content = readFileSync(path.join(fixturesRoot, relativePath), "utf8");

  const facts = extract(content, relativePath);

  assert.ok(facts);
  assert.equal(facts.namespace, "demo.OrderMapper");
  assert.equal(facts.resourceId, `mybatis-resource:${relativePath}`);
  assert.deepEqual(facts.statements.map(s => `${s.kind}:${s.id}`), ["select:findById", "insert:insert"]);
  assert.equal(facts.statements[0]?.statementId, "mybatis-statement:demo.OrderMapper.findById");
  assert.equal(facts.statements[0]?.parameterType, "java.lang.Long");
  assert.equal(facts.statements[0]?.resultMap, "OrderMap");
  assert.equal(facts.statements[1]?.parameterType, "demo.OrderEntity");
  assert.equal(facts.resultMaps[0]?.type, "demo.OrderEntity");
  assert.equal(facts.resultMaps[0]?.resultMapId, "mybatis-resultmap:demo.OrderMapper.OrderMap");
  assert.deepEqual(facts.includes, [{ fromStatementId: "mybatis-statement:demo.OrderMapper.findById", refid: "orderColumns" }]);
  assert.equal(facts.parseState, "COMPLETE");
});

test("extractMyBatisMapperFacts populates ranges located by scanning the original XML text", () => {
  const relativePath = "src/main/resources/mapper/OrderMapper.xml";
  const content = readFileSync(path.join(fixturesRoot, relativePath), "utf8");

  const facts = extract(content, relativePath);

  const findById = facts?.statements.find(s => s.id === "findById");
  assert.ok(findById?.range);
  assert.equal(content.slice(offsetOf(content, findById!.range!.start), offsetOf(content, findById!.range!.end)),
    content.slice(content.indexOf('<select id="findById"'), content.indexOf("</select>") + "</select>".length));

  assert.ok(facts?.resultMaps[0]?.range);
  const resultMapRange = facts!.resultMaps[0]!.range!;
  assert.equal(content.slice(offsetOf(content, resultMapRange.start), offsetOf(content, resultMapRange.end)),
    content.slice(content.indexOf('<resultMap id="OrderMap"'), content.indexOf("</resultMap>") + "</resultMap>".length));
});

function offsetOf(text: string, position: { line: number; column: number }): number {
  const lines = text.split("\n");
  let offset = 0;
  for (let i = 0; i < position.line - 1; i++) offset += lines[i]!.length + 1;
  return offset + position.column - 1;
}

test("a non-mapper root element yields undefined - not a MyBatis resource, never a FAILED fact", () => {
  const facts = extract('<?xml version="1.0"?><beans><bean id="x"/></beans>', "src/main/resources/beans.xml");
  assert.equal(facts, undefined);
});

test("malformed content under a <mapper> root returns FAILED and never throws", () => {
  assert.doesNotThrow(() => extract('<mapper><select id="x">no namespace, no close'));
  const noNamespace = extract('<mapper><select id="x">no namespace, no close');
  assert.equal(noNamespace?.parseState, "FAILED");
  assert.deepEqual(noNamespace?.statements, []);

  assert.doesNotThrow(() => extract('<mapper namespace="demo.X"><select id="x">oops<broken'));
  const unterminated = extract('<mapper namespace="demo.X"><select id="x">oops<broken');
  assert.equal(unterminated?.parseState, "FAILED");
});

test("a mapper with mismatched closing tags returns FAILED instead of trusted facts", () => {
  const facts = extract(`
<mapper namespace="demo.OrderMapper">
  <select id="findById"></insert>
</mapper>`);

  assert.equal(facts?.parseState, "FAILED");
  assert.deepEqual(facts?.statements, []);
});

test("extractMyBatisMapperFacts collects includes nested below dynamic statement elements", () => {
  const facts = extract(`
<mapper namespace="demo.OrderMapper">
  <select id="findById">
    <if test="enabled"><include refid="enabledColumns"/></if>
  </select>
</mapper>`);

  assert.deepEqual(facts?.includes, [{
    fromStatementId: "mybatis-statement:demo.OrderMapper.findById",
    refid: "enabledColumns"
  }]);
});

test("locateMapperElementRange returns undefined for a duplicate (tag, id) pair rather than guessing", () => {
  const xml = '<mapper namespace="demo.X"><select id="dup">a</select><select id="dup">b</select></mapper>';
  assert.equal(locateMapperElementRange(xml, "select", "dup"), undefined);

  const facts = extract(xml, "d.xml");
  assert.deepEqual(facts?.statements.map(s => s.range), [undefined, undefined]);
});

test("locateMapperElementRange handles a self-closing statement element", () => {
  const xml = '<mapper namespace="demo.X"><select id="x" parameterType="Y"/></mapper>';
  const range = locateMapperElementRange(xml, "select", "x");
  assert.ok(range);
  assert.equal(xml.slice(offsetOf(xml, range!.start), offsetOf(xml, range!.end)), '<select id="x" parameterType="Y"/>');
});

test("locateMapperElementRange skips past nested same-shaped elements to the correct closing tag", () => {
  const xml = '<mapper namespace="demo.X"><select id="x"><where><if test="a">a=1</if></where></select></mapper>';
  const range = locateMapperElementRange(xml, "select", "x");
  assert.ok(range);
  assert.equal(xml.slice(offsetOf(xml, range!.start), offsetOf(xml, range!.end)),
    '<select id="x"><where><if test="a">a=1</if></where></select>');
});

test("locateMapperElementRange returns undefined when the element is never closed", () => {
  const xml = '<mapper namespace="demo.X"><select id="x">unterminated</mapper>';
  assert.equal(locateMapperElementRange(xml, "select", "x"), undefined);
});

test("single-pass range index matches locateMapperElementRange for duplicate ids, shared ids across tags, and self-closing elements", () => {
  const xml = [
    '<mapper namespace="demo.DupMapper">',
    '  <resultMap id="dupMap" type="demo.A"/>',
    '  <resultMap id="dupMap" type="demo.B"><id column="id" property="id"/></resultMap>',
    '  <resultMap id="shared" type="demo.Shared"/>',
    '  <select id="shared" parameterType="java.lang.Long"/>',
    '  <select id="dupStmt">SELECT 1</select>',
    '  <select id="dupStmt"/>',
    '  <update id="selfClosed" parameterType="demo.A"/>',
    "</mapper>"
  ].join("\n");

  const facts = extract(xml, "DupMapper.xml");
  assert.ok(facts);
  assert.equal(facts.parseState, "COMPLETE");

  for (const stmt of facts.statements) {
    assert.deepEqual(stmt.range, locateMapperElementRange(xml, stmt.kind, stmt.id));
  }
  for (const rm of facts.resultMaps) {
    assert.deepEqual(rm.range, locateMapperElementRange(xml, "resultMap", rm.id));
  }

  assert.equal(facts.statements.find(s => s.id === "dupStmt")?.range, undefined);
  assert.equal(facts.resultMaps.find(r => r.id === "dupMap")?.range, undefined);
  assert.ok(facts.statements.find(s => s.id === "shared")?.range);
  assert.ok(facts.resultMaps.find(r => r.id === "shared")?.range);
  const selfClosed = facts.statements.find(s => s.id === "selfClosed")?.range;
  assert.ok(selfClosed);
  assert.equal(
    xml.slice(offsetOf(xml, selfClosed.start), offsetOf(xml, selfClosed.end)),
    '<update id="selfClosed" parameterType="demo.A"/>'
  );
});

test("single-pass range index handles nested dynamic tags, comments, and CDATA blocks", () => {
  const xml = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<mapper namespace="demo.DynamicMapper">',
    '  <!-- <select id="findDynamic">fake in comment</select> -->',
    '  <select id="findDynamic" resultType="demo.Order">',
    "    SELECT * FROM orders",
    "    <where>",
    '      <choose>',
    '        <when test="minTotal != null"><![CDATA[ AND total >= #{minTotal} AND note <> \'</select>\' ]]></when>',
    '        <otherwise><if test="ids != null">',
    '          <foreach collection="ids" item="id" open="AND id IN (" separator="," close=")">#{id}</foreach>',
    "        </if></otherwise>",
    "      </choose>",
    "    </where>",
    "  </select>",
    '  <delete id="purgeOld">',
    '    <!-- <delete id="purgeOld"/> -->',
    '    <![CDATA[ DELETE FROM orders WHERE created_at < #{cutoff} ]]>',
    "  </delete>",
    "</mapper>"
  ].join("\n");

  const facts = extract(xml, "DynamicMapper.xml");
  assert.ok(facts);
  assert.equal(facts.parseState, "COMPLETE");
  assert.equal(facts.statements.length, 2);

  for (const stmt of facts.statements) {
    const expected = locateMapperElementRange(xml, stmt.kind, stmt.id);
    assert.ok(expected);
    assert.deepEqual(stmt.range, expected);
    if (stmt.range) {
      const slice = xml.slice(offsetOf(xml, stmt.range.start), offsetOf(xml, stmt.range.end));
      assert.ok(slice.startsWith(`<${stmt.kind} id="${stmt.id}"`));
      assert.ok(slice.endsWith(`</${stmt.kind}>`));
    }
  }
});

test("single-pass range index preserves exact positions with CRLF newlines, non-ASCII text, and EOF without trailing newline", () => {
  const xml = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<mapper namespace="demo.CrlfMapper">',
    '  <!-- 订单查询 🚀 -->  <select id="findByName">SELECT * FROM 订单 WHERE name = #{name}</select>',
    '  <resultMap id="OrderMap" type="demo.Order"><id column="id" property="id"/></resultMap>',
    '  <insert id="save">INSERT INTO 订单 VALUES (#{id})</insert></mapper>'
  ].join("\r\n");

  const facts = extract(xml, "CrlfMapper.xml");
  assert.ok(facts);
  assert.equal(facts.parseState, "COMPLETE");

  for (const stmt of facts.statements) {
    const expected = locateMapperElementRange(xml, stmt.kind, stmt.id);
    assert.ok(expected);
    assert.deepEqual(stmt.range, expected);
    if (stmt.range) {
      const slice = xml.slice(offsetOf(xml, stmt.range.start), offsetOf(xml, stmt.range.end));
      assert.ok(slice.startsWith(`<${stmt.kind} id="${stmt.id}"`));
      assert.ok(slice.endsWith(`</${stmt.kind}>`));
    }
  }
  for (const rm of facts.resultMaps) {
    const expected = locateMapperElementRange(xml, "resultMap", rm.id);
    assert.ok(expected);
    assert.deepEqual(rm.range, expected);
  }
});

test("locateMapperElementRange returns undefined for mismatched inner closing tags and empty input", () => {
  assert.equal(locateMapperElementRange("", "select", "missing"), undefined);
  const mismatchedInner = '<mapper namespace="demo.X"><select id="x"><if test="a"></where></if></select></mapper>';
  assert.equal(locateMapperElementRange(mismatchedInner, "select", "x"), undefined);
  assert.equal(extract(mismatchedInner, "Mismatched.xml")?.parseState, "FAILED");
});

test("large mapper extraction achieves exact SourceRange parity with locateMapperElementRange", () => {
  const parts: string[] = ['<?xml version="1.0" encoding="UTF-8"?>', '<mapper namespace="demo.LargeMapper">'];
  const resultMapCount = 50;
  for (let i = 0; i < resultMapCount; i++) {
    parts.push(
      `  <resultMap id="Map${i}" type="demo.Entity${i}">`,
      '    <id column="id" property="id"/>',
      '    <result column="name" property="name"/>',
      "  </resultMap>"
    );
  }
  const statementKinds = ["select", "insert", "update", "delete"] as const;
  const statementCount = 450;
  for (let i = 0; i < statementCount; i++) {
    const kind = statementKinds[i % statementKinds.length] ?? "select";
    parts.push(
      `  <${kind} id="stmt${i}" parameterType="demo.Param${i}">`,
      `    SELECT * FROM t_${i}`,
      "    <where>",
      '      <if test="a != null">AND a = #{a}</if>',
      "    </where>",
      `  </${kind}>`
    );
  }
  parts.push("</mapper>");
  const xml = parts.join("\n");

  const facts = extract(xml, "LargeMapper.xml");
  if (!facts) {
    assert.fail("expected mapper facts");
  }
  const { statements, resultMaps } = facts;
  assert.equal(facts.parseState, "COMPLETE");
  assert.equal(statements.length, statementCount);
  assert.equal(resultMaps.length, resultMapCount);

  for (const stmt of statements) {
    assert.ok(stmt.range, `missing range for ${stmt.kind}:${stmt.id}`);
    const slice = xml.slice(offsetOf(xml, stmt.range.start), offsetOf(xml, stmt.range.end));
    assert.ok(slice.startsWith(`<${stmt.kind} id="${stmt.id}"`));
    assert.ok(slice.endsWith(`</${stmt.kind}>`));
  }
  for (const rm of resultMaps) {
    assert.ok(rm.range, `missing range for resultMap:${rm.id}`);
    const slice = xml.slice(offsetOf(xml, rm.range.start), offsetOf(xml, rm.range.end));
    assert.ok(slice.startsWith(`<resultMap id="${rm.id}"`));
    assert.ok(slice.endsWith("</resultMap>"));
  }

  // Exact parity against locateMapperElementRange across first, middle, and last elements.
  for (const idx of [0, 1, 112, 225, 337, statementCount - 1]) {
    const sample = statements[idx];
    assert.notEqual(sample, undefined);
    if (sample) {
      assert.deepEqual(sample.range, locateMapperElementRange(xml, sample.kind, sample.id));
    }
  }
  for (const idx of [0, Math.floor(resultMapCount / 2), resultMapCount - 1]) {
    const sample = resultMaps[idx];
    assert.notEqual(sample, undefined);
    if (sample) {
      assert.deepEqual(sample.range, locateMapperElementRange(xml, "resultMap", sample.id));
    }
  }
});
