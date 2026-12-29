import assert from "node:assert/strict";
import test from "node:test";
import type { JavaFileBundle, JavaMethodFacts, JavaTypeFacts } from "../java-index/index-types.js";
import type { MyBatisMapperResourceFacts } from "../java-index/mybatis-types.js";
import {
  buildMyBatisSearchDocuments,
  buildSearchDocuments,
  indexMyBatisResourcesByNamespace,
  type MyBatisResourcesByNamespace
} from "./search-document.js";

function makeBundle(index: number, options: { fqn?: string; methodName?: string; path?: string } = {}): JavaFileBundle {
  const fqn = "fqn" in options ? options.fqn : `com.example.Mapper${index}`;
  const simpleName = fqn ? fqn.slice(fqn.lastIndexOf(".") + 1) : `Anon${index}`;
  const relativePath = options.path ?? `modA/src/main/java/com/example/${simpleName}.java`;
  const fileId = `file:${relativePath}`;
  const typeId = `type:${relativePath}:${simpleName}`;
  const methodName = options.methodName ?? "findById";
  const methodId = `${typeId}#${methodName}(long)`;
  const range = { start: { line: 2, column: 1 }, end: { line: 4, column: 1 } };
  const methodRange = { start: { line: 3, column: 3 }, end: { line: 3, column: 28 } };
  const longRef = { text: "long", simpleName: "long", typeArguments: [], arrayDepth: 0, resolution: { state: "UNRESOLVED" as const } };
  const stringRef = { text: "String", simpleName: "String", typeArguments: [], arrayDepth: 0, resolution: { state: "UNRESOLVED" as const } };
  const type: JavaTypeFacts = {
    typeId,
    fileId,
    simpleName,
    ...(fqn ? { fqn } : {}),
    kind: "interface",
    modifiers: ["public"],
    annotations: [],
    typeParameters: [],
    extends: [],
    implements: [],
    permits: [],
    fieldIds: [],
    methodIds: [methodId],
    confidence: 1,
    range,
    capturedSignature: `public interface ${simpleName}`
  };
  const method: JavaMethodFacts = {
    methodId,
    ownerTypeId: typeId,
    name: methodName,
    constructor: false,
    signatureKey: `${methodName}(long)`,
    modifiers: ["public"],
    annotations: [],
    typeParameters: [],
    parameters: [{ name: "id", type: longRef, varargs: false, annotations: [], range: methodRange }],
    returnType: stringRef,
    throws: [],
    callSites: [],
    localTypes: [],
    range: methodRange,
    capturedSignature: `String ${methodName}(long id);`
  };
  return {
    file: {
      fileId,
      relativePath,
      sourceRoot: "modA/src/main/java",
      module: "modA",
      sourceSet: "main",
      contentHash: `hash-java-${index}`,
      size: 64,
      packageName: "com.example",
      imports: [],
      topLevelTypeIds: [typeId],
      allTypeIds: [typeId],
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

function makeResource(index: number, options: { namespace?: string; path?: string; methodName?: string } = {}): MyBatisMapperResourceFacts {
  const namespace = options.namespace ?? `com.example.Mapper${index}`;
  const relativePath = options.path ?? `modA/src/main/resources/mappers/Mapper${index}.xml`;
  const methodName = options.methodName ?? "findById";
  return {
    resourceId: `mybatis-resource:${relativePath}`,
    relativePath,
    namespace,
    statements: [{
      statementId: `mybatis-statement:${namespace}.${methodName}`,
      namespace,
      id: methodName,
      kind: "select",
      range: { start: { line: 5, column: 3 }, end: { line: 7, column: 12 } }
    }],
    resultMaps: [],
    includes: [],
    contentHash: `hash-xml-${index}`,
    generation: 1,
    parseState: "COMPLETE"
  };
}

test("indexed map and flat array produce identical search documents including ordering, filter, and non-ASCII", () => {
  const bundle = makeBundle(1, { fqn: "com.example.订单Mapper", methodName: "查询订单", path: "modA/src/main/java/com/example/订单Mapper.java" });
  const resources = [
    makeResource(1, { namespace: "com.example.订单Mapper", path: "modA/src/main/resources/a-订单.xml", methodName: "查询订单" }),
    makeResource(2, { namespace: "com.example.OtherMapper" }),
    makeResource(3, { namespace: "com.example.订单Mapper", path: "modB/src/main/resources/b-订单.xml", methodName: "查询订单" })
  ];
  const indexed = indexMyBatisResourcesByNamespace(resources);
  const bindsMyBatis = (resource: MyBatisMapperResourceFacts) => resource.relativePath.startsWith("modA/");

  assert.deepEqual(
    buildSearchDocuments({ bundle, myBatisResources: indexed }),
    buildSearchDocuments({ bundle, myBatisResources: resources })
  );
  assert.deepEqual(
    buildSearchDocuments({ bundle, myBatisResources: indexed, bindsMyBatis }),
    buildSearchDocuments({ bundle, myBatisResources: resources, bindsMyBatis })
  );
  assert.deepEqual(
    buildMyBatisSearchDocuments({ bundle, myBatisResources: indexed, bindsMyBatis }),
    buildMyBatisSearchDocuments({ bundle, myBatisResources: resources, bindsMyBatis })
  );
  assert.equal(buildMyBatisSearchDocuments({ bundle, myBatisResources: indexed }).length, 2);
  assert.equal(buildMyBatisSearchDocuments({ bundle, myBatisResources: indexed, bindsMyBatis }).length, 1);
});

test("regression: buildSearchDocuments and buildMyBatisSearchDocuments never scan unrelated namespaces", () => {
  const bundle = makeBundle(42);
  const matching = makeResource(42);
  const poisoned = new Proxy(makeResource(99), {
    get() {
      throw new Error("unrelated MyBatis namespace must not be touched");
    }
  });
  const byNamespace = new Map<string, readonly MyBatisMapperResourceFacts[]>([
    ["com.example.Mapper42", [matching]],
    ["com.example.Mapper99", [poisoned]]
  ]);
  const guardedMap: MyBatisResourcesByNamespace = new Proxy(byNamespace, {
    get(target, prop, receiver) {
      if (prop === Symbol.iterator || prop === "values" || prop === "entries" || prop === "keys" || prop === "forEach") {
        throw new Error(`must not iterate full MyBatis map via ${String(prop)}`);
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    }
  });

  const docs = buildSearchDocuments({ bundle, myBatisResources: guardedMap });
  const myBatisDocs = buildMyBatisSearchDocuments({ bundle, myBatisResources: guardedMap });
  assert.equal(docs.filter(doc => doc.sourceKind === "framework-key").length, 1);
  assert.equal(myBatisDocs.length, 1);
  assert.equal(myBatisDocs[0]?.source.relativePath, matching.relativePath);
});

test("handles empty resources and bundles whose types have no FQN without indexing", () => {
  const noFqnBundle = makeBundle(1, { fqn: undefined });
  const poisoned = new Proxy(makeResource(1), {
    get() {
      throw new Error("resources must not be inspected when no type has an FQN");
    }
  });
  assert.deepEqual(buildMyBatisSearchDocuments({ bundle: noFqnBundle, myBatisResources: [poisoned] }), []);
  assert.equal(
    buildSearchDocuments({ bundle: noFqnBundle, myBatisResources: [poisoned] }).filter(doc => doc.sourceKind === "framework-key").length,
    0
  );
  assert.deepEqual(buildMyBatisSearchDocuments({ bundle: makeBundle(1), myBatisResources: [] }), []);
  assert.equal(indexMyBatisResourcesByNamespace([makeResource(1, { namespace: "" })]).size, 0);
});

test("instrumentation: namespace-indexed cold build scales O(Types + MyBatisResources) instead of O(Types * MyBatisResources)", () => {
  const typeCount = 200;
  const mapperCount = 150;
  const bundles = Array.from({ length: typeCount }, (_, i) => makeBundle(i));
  let namespaceReads = 0;
  const trackedResources = Array.from({ length: mapperCount }, (_, i) => {
    const raw = makeResource(i);
    return new Proxy(raw, {
      get(target, prop, receiver) {
        if (prop === "namespace") namespaceReads += 1;
        return Reflect.get(target, prop, receiver);
      }
    });
  });

  const indexed = indexMyBatisResourcesByNamespace(trackedResources);
  const readsAfterIndex = namespaceReads;
  let totalMyBatisDocs = 0;
  for (const bundle of bundles) {
    const docs = buildSearchDocuments({ bundle, myBatisResources: indexed });
    totalMyBatisDocs += docs.filter(doc => doc.sourceKind === "framework-key").length;
  }

  assert.equal(totalMyBatisDocs, mapperCount);
  // Indexing reads resource.namespace once per resource (or twice for truthiness + key),
  // and each matched mapper reads resource.namespace during verification + text emission —
  // strictly O(Types + Mappers) and far below the quadratic 200 * 150 = 30,000 flat scans.
  assert.ok(readsAfterIndex <= mapperCount * 3, `expected O(M) indexing reads, got ${readsAfterIndex}`);
  assert.ok(namespaceReads < typeCount * 4, `expected O(T + M) total namespace reads, got ${namespaceReads} (quadratic baseline would be >= ${typeCount * mapperCount})`);
});
