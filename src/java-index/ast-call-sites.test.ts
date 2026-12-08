import assert from "node:assert/strict";
import test from "node:test";
import { collectCallSites } from "./ast-call-sites.js";
import { buildTypeRef } from "./ast-fact-syntax.js";
import { buildStaticEdges, resolveFileRefs } from "./edge-builder.js";
import { JavaNameResolver, buildTypeRegistryView } from "./name-resolver.js";
import { extractFromParsedTree } from "./ast-extractor.js";
import { createJavaParserBackend } from "./java-parser-backend.js";

async function callsFrom(content: string) {
  const backend = await createJavaParserBackend();
  const tree = backend.parse(content);
  const relativePath = "src/main/java/demo/Review.java";
  const facts = extractFromParsedTree({
    repoRoot: "/demo", absolutePath: `/demo/${relativePath}`, relativePath, content,
    sourceRoot: "src/main/java", module: "demo", sourceSet: "main",
    size: Buffer.byteLength(content, "utf8"), contentHash: "test", generation: 1
  }, tree);
  assert.equal(facts.file.parseState, "COMPLETE");
  const method = facts.methods.find(item => item.name === "calls");
  const [declaration] = tree.rootNode.descendantsOfType(["method_declaration"]);
  const body = declaration?.childForFieldName("body");
  assert.ok(method && body);
  const result = collectCallSites(body, {
    source: content, fields: facts.fields, imports: facts.file.imports, enclosing: facts.types
  }, method.ownerTypeId, method.parameters);
  assert.deepEqual(result.callSites, method.callSites);
  return result.callSites;
}

test("call hints follow block and loop scope, with fields distinct from parameters and locals", async () => {
  const content = `
package demo;
class Review {
  String value;
  Receiver field;
  void calls(Object field) {
    { Object value = new Object(); capture(value); }
    capture(value);
    capture(field);
    this.field.work();
    capture(this.field);
    for (Object value = new Object(); condition(value); increment(value)) capture(value);
    capture(value);
    for (Object value : values(value)) capture(value);
    capture(value);
    String array[] = null;
    capture(array);
  }
}
`;
  const sites = await callsFrom(content);
  assert.deepEqual(sites.filter(site => site.arity === 1).map(site => [
    site.name, site.argumentTypeHints[0]?.text, site.argumentTypeHints[0]?.arrayDepth
  ]), [
    ["capture", "Object", 0], ["capture", "String", 0], ["capture", "Object", 0],
    ["capture", "Receiver", 0], ["condition", "Object", 0], ["increment", "Object", 0],
    ["capture", "Object", 0], ["capture", "String", 0], ["values", "String", 0],
    ["capture", "Object", 0], ["capture", "String", 0], ["capture", "String", 1]
  ]);
  assert.equal(sites.find(site => site.name === "work")?.receiverDeclaredType?.text, "Receiver");
});

test("calls respect scoped lambda, catch, and resource variable declarations", async () => {
  const content = `
package demo;
class Review {
  String value;
  void calls() {
    accept(value -> capture(value));
    accept((value) -> capture(value));
    accept((Object value) -> capture(value));
    try (var value = open(); Resource second = open(value)) {
      capture(value);
    } catch (First | Second value) {
      capture(value);
    } catch (Third value) {
      capture(value);
    } finally {
      capture(value);
    }
    capture(value);
  }
}
`;
  const sites = await callsFrom(content);
  assert.deepEqual(sites.filter(site => site.name === "capture" || site.name === "open" && site.arity === 1)
    .map(site => site.argumentTypeHints[0]?.text), ["", "", "Object", "", "", "", "Third", "String", "String"]);
});

test("known enclosing types qualify static calls unless shadowed by a value", async () => {
  const content = `
package demo;
class Review {
  class Nested {
    void calls() {
      Nested.own();
      Review.outer();
      { Other Review = null; Review.shadowed(); }
      Review.restored();
      missing.unknown();
      factory().chained();
    }
  }
}
`;
  const sites = await callsFrom(content);
  assert.deepEqual(sites.filter(site => site.receiverText).map(site => [site.name, site.receiverDeclaredType?.text]), [
    ["own", "demo.Review$Nested"], ["outer", "demo.Review"], ["shadowed", "Other"],
    ["restored", "demo.Review"], ["unknown", undefined], ["chained", undefined]
  ]);
});

test("array type facts retain dimensions and source offsets after non-ASCII text", async () => {
  const backend = await createJavaParserBackend();
  const source = "class Review { /* 中文😀 */ java.lang.String[][] value; }";
  const tree = backend.parse(source);
  const [node] = tree.rootNode.descendantsOfType(["array_type"]);
  assert.ok(node);
  const type = buildTypeRef(node, source);
  assert.equal(type.text, "java.lang.String[][]");
  assert.equal(type.simpleName, "String");
  assert.equal(type.arrayDepth, 2);
  assert.equal(type.range?.start.column, source.indexOf("java.lang.String") + 1);
});

test("ambiguous pattern bindings cannot become exact calls through same-named fields", async () => {
  const backend = await createJavaParserBackend();
  const content = `
package demo;
class Wrong { void ping() {} }
class Receiver { void ping() {} }
record Pair(String text, Receiver receiver) {}
class Parent { void m(Object x) {} }
class Child extends Parent {
  Object value;
  Wrong ref;
  void m(String x) {}
  void typePattern(Object obj, Object receiver) {
    if (obj instanceof String value && value.isEmpty()) m(value);
    if (receiver instanceof Receiver ref) ref.ping();
    m(this.value);
    this.ref.ping();
  }
  void recordPattern(Object obj) {
    if (obj instanceof Pair(String value, Receiver ref)) { m(value); ref.ping(); }
  }
  void switchPattern(Object obj) {
    switch (obj) {
      case String value when value.isEmpty() -> m(value);
      case Receiver ref -> ref.ping();
      default -> {}
    }
  }
  void ordinary() { m(value); ref.ping(); }
}
`;
  const relativePath = "src/main/java/demo/Child.java";
  const facts = extractFromParsedTree({
    repoRoot: "/demo", absolutePath: `/demo/${relativePath}`, relativePath, content,
    sourceRoot: "src/main/java", module: "demo", sourceSet: "main",
    size: Buffer.byteLength(content, "utf8"), contentHash: "test", generation: 1
  }, backend.parse(content));
  assert.equal(facts.file.parseState, "COMPLETE");
  const registry = buildTypeRegistryView(facts.types, facts.methods);
  const resolver = new JavaNameResolver(registry);
  const resolved = resolveFileRefs(facts, resolver, registry);
  const resolvedRegistry = buildTypeRegistryView(resolved.types, resolved.methods);
  const calls = buildStaticEdges(resolved, resolvedRegistry, resolver).filter(edge => edge.kind === "CALLS");
  const lines = content.split("\n");
  const methods = new Map(resolved.methods.map(method => [method.methodId, method]));
  assert.deepEqual(calls.map(edge => {
    const callee = methods.get(edge.toId);
    assert.ok(callee && edge.range);
    return [
      methods.get(edge.fromId)?.name,
      resolvedRegistry.byId.get(callee.ownerTypeId)?.simpleName,
      callee.signatureKey,
      lines[edge.range.start.line - 1]?.trim()
    ];
  }), [
    ["typePattern", "Parent", "m(Object)", "m(this.value);"],
    ["typePattern", "Wrong", "ping()", "this.ref.ping();"],
    ["ordinary", "Parent", "m(Object)", "void ordinary() { m(value); ref.ping(); }"],
    ["ordinary", "Wrong", "ping()", "void ordinary() { m(value); ref.ping(); }"]
  ]);
});
