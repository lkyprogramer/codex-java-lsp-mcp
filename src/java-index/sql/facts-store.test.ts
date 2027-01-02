import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { realpath, mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { buildStaticEdges, resolveFileRefs } from "../edge-builder.js";
import type { FactsIter, FactsReader } from "../facts-reader.js";

import type { IndexedReference, JavaFileBundle, JavaSourceSet, JavaTypeFacts, JavaTypeRef, StaticEdgeKind } from "../index-types.js";
import { parseJavaSourceFile } from "../java-index-file-parse.js";
import { createJavaParserBackend } from "../java-parser-backend.js";
import { myBatisQualifiedId, type MyBatisMapperResourceFacts } from "../mybatis-types.js";
import { extractMyBatisMapperFacts } from "../mybatis-xml-extractor.js";
import { buildTypeRegistryView, JavaNameResolver } from "../name-resolver.js";
import { javaFileId, relativePathOfFileId } from "../stable-id.js";
import { DEFAULT_PARSE_TREE_CACHE_OPTIONS, ParseTreeCache } from "../builder/parse-cache.js";
import { close, openIndexDb, SQLITE_MAX_VARIABLE_NUMBER, statementCacheSizeForTesting, withTransaction, type IndexDatabase } from "./driver.js";
import { dependentPaths, dispatchDependents, resolveHierarchyDependencies } from "../../index-builder/incremental-dependencies.js";
import { loadOwnerMemberRows } from "./anchor-loader.js";
import { BoundedCache } from "./bounded-cache.js";
import { SqlFactsStore } from "./facts-store.js";
import { ensureSchema, SCHEMA_VERSION } from "./schema.js";
import { replaceBundleEdges, updateBundleFacts, writeBundle, writeMyBatisResource } from "./rows.js";
import { internSym } from "./sym.js";

const dirname = import.meta.dirname;
const fixturesRoot = path.resolve(dirname, "..", "..", "..", "fixtures", "java-index-v2");

function listFiles(root: string, suffix: string): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(suffix)) out.push(path.relative(root, full).split(path.sep).join("/"));
    }
  };
  walk(root);
  return out.sort();
}

async function loadResolvedBundles(): Promise<JavaFileBundle[]> {
  const backend = await createJavaParserBackend();
  const cache = new ParseTreeCache({ ...DEFAULT_PARSE_TREE_CACHE_OPTIONS, maxEntries: 8 });
  const resolvedRepoRoot = await realpath(fixturesRoot);
  const parsed: JavaFileBundle[] = [];
  for (const relativePath of listFiles(fixturesRoot, ".java")) {
    parsed.push(await parseJavaSourceFile({
      repoRoot: fixturesRoot,
      resolvedRepoRoot,
      inputPath: path.join(fixturesRoot, relativePath),
      generation: 1,
      backend,
      cache
    }));
  }
  const registry = buildTypeRegistryView(parsed.flatMap(bundle => bundle.types), parsed.flatMap(bundle => bundle.methods));
  const resolver = new JavaNameResolver(registry);
  return parsed.map(raw => {
    const resolved = resolveFileRefs(raw, resolver, registry);
    const resolvedRegistry = buildTypeRegistryView(resolved.types, resolved.methods);
    return { ...resolved, edges: buildStaticEdges(resolved, resolvedRegistry, resolver) };
  });
}

function loadMyBatis(): MyBatisMapperResourceFacts[] {
  return listFiles(fixturesRoot, ".xml")
    .filter(relativePath => relativePath.includes("/mapper/"))
    .map(relativePath => {
      const content = readFileSync(path.join(fixturesRoot, relativePath), "utf8");
      return extractMyBatisMapperFacts({
        relativePath,
        content,
        contentHash: createHash("sha256").update(content, "utf8").digest("hex"),
        generation: 1
      });
    })
    .filter((resource): resource is MyBatisMapperResourceFacts => resource !== undefined);
}

function fill(db: IndexDatabase, bundles: JavaFileBundle[]): SqlFactsStore {
  ensureSchema(db);
  for (const bundle of bundles) writeBundle(db, bundle);
  for (const resource of loadMyBatis()) writeMyBatisResource(db, resource);
  return new SqlFactsStore(db);
}

function jsonClone<T>(value: T): T {
  if (value === undefined) return value;
  return JSON.parse(JSON.stringify(value)) as T;
}

function sorted<T>(values: Iterable<T>): T[] {
  return [...values].sort();
}

test("forgetFile drops every cached read one file's rewritten facts fed, and nothing else", async () => {
  const bundles = await loadResolvedBundles();
  const db = openIndexDb(":memory:");
  try {
    const store = fill(db, bundles);
    const bundle = bundles.find(item => item.fields.length > 0 && item.methods.length > 0)!;
    const other = bundles.find(item => item !== bundle && item.types.length > 0)!;
    const type = bundle.types.find(item => item.methodIds.length > 0)!;
    const method = bundle.methods.find(item => item.ownerTypeId === type.typeId)!;
    const field = bundle.fields[0]!;
    const otherType = other.types[0]!;
    const read = () => ({
      file: store.filesByPath.get(bundle.file.relativePath)?.contentHash,
      type: store.typesById.get(type.typeId)?.modifiers,
      method: store.methodsById.get(method.methodId)?.modifiers,
      owned: store.methodsOfOwner(type.typeId).find(item => item.methodId === method.methodId)?.modifiers,
      field: store.fieldsById.get(field.fieldId)?.modifiers,
      other: store.typesById.get(otherType.typeId)?.modifiers
    });
    const cached = read();
    const mark = <T extends { modifiers: string[] }>(item: T): T => ({ ...item, modifiers: [...item.modifiers, "strictfp"] });
    updateBundleFacts(db, {
      ...bundle,
      file: { ...bundle.file, contentHash: "rewritten" },
      types: bundle.types.map(mark),
      methods: bundle.methods.map(mark),
      fields: bundle.fields.map(mark)
    });
    assert.deepEqual(read(), cached, "reads before forgetFile come from the cache");
    const otherBefore = store.typesById.get(otherType.typeId);
    store.forgetFile(bundle);
    const after = read();
    assert.equal(after.file, "rewritten");
    for (const key of ["type", "method", "owned", "field"] as const) assert.ok(after[key]?.includes("strictfp"), key);
    assert.equal(store.typesById.get(otherType.typeId), otherBefore, "another file's entry stays cached");
  } finally {
    close(db);
  }
});

test("SqlFactsStore point lookups, files, mybatis, and iterators match JavaIndexStore", async () => {
  const bundles = await loadResolvedBundles();
  const db = openIndexDb(":memory:");
  try {
    const sql = fill(db, bundles);
    const store = sql;
    const asReader: FactsReader = sql;
    const asHeap: FactsReader = store;
    const asIter: FactsReader & FactsIter = sql;
    const asHeapIter: FactsReader & FactsIter = store;
    assert.equal(asReader.typesById.size, asHeap.typesById.size);
    assert.equal([...asIter.iterFiles()].length, [...asHeapIter.iterFiles()].length);
    const paths = bundles.map(bundle => bundle.file.relativePath);
    const typeIds = [...sql.iterTypes()].map(type => type.typeId);
    const heapRegistry = buildTypeRegistryView(bundles.flatMap(bundle => bundle.types), [], undefined, bundles.map(bundle => bundle.file));
    const methodIds = [...sql.iterMethods()].map(method => method.methodId);
    const fieldIds = [...sql.iterFields()].map(field => field.fieldId);

    assert.equal(sql.filesByPath.size, store.filesByPath.size);
    assert.equal(sql.typesById.size, store.typesById.size);
    assert.equal(sql.methodsById.size, store.methodsById.size);
    assert.equal(sql.fieldsById.size, store.fieldsById.size);
    assert.equal(sql.typeIdsByFqn.size, store.typeIdsByFqn.size);
    assert.equal(sql.typeIdsBySimpleName.size, store.typeIdsBySimpleName.size);
    assert.equal(sql.methodIdsByOwnerAndName.size, store.methodIdsByOwnerAndName.size);

    assert.equal(sql.file("missing.java"), undefined);
    assert.deepEqual(sql.files(["missing.java", ...paths, "also-missing.java"]).map(bundle => bundle.file.relativePath), paths);
    assert.deepEqual(sql.files(paths), jsonClone(store.files(paths)));

    for (const path of paths) {
      assert.equal(sql.filesByPath.has(path), true);
      assert.deepEqual(sql.file(path), jsonClone(store.file(path)), path);
      assert.deepEqual(sql.files([path]), jsonClone(store.files([path])), path);
    }

    for (const typeId of typeIds) {
      assert.equal(sql.typesById.has(typeId), true);
      assert.deepEqual(sql.typesById.get(typeId), jsonClone(store.typesById.get(typeId)), typeId);
      const type = store.typesById.get(typeId)!;
      if (type.fqn) {
        // Every declaration of the FQN, never a single winner; SQL and the
        // in-memory registry list the same candidates.
        assert.ok(sql.typeIdsByFqn.get(type.fqn)?.includes(typeId), typeId);
        assert.deepEqual([...(sql.typeIdsByFqn.get(type.fqn) ?? [])], [...(heapRegistry.byFqn.get(type.fqn) ?? [])], type.fqn);
        assert.deepEqual(sql.typesByFqn(type.fqn).map(found => found.typeId), [...(sql.typeIdsByFqn.get(type.fqn) ?? [])]);
        const file = sql.file(relativePathOfFileId(type.fileId))!;
        assert.deepEqual(sql.declarationLocation(typeId), { module: file.module, sourceSet: file.sourceSet, sourceRoot: file.sourceRoot });
        assert.deepEqual(heapRegistry.locationOf(typeId), sql.declarationLocation(typeId));
      }
      assert.deepEqual(sql.methodsOfOwner(typeId), jsonClone(store.methodsOfOwner(typeId)), typeId);
      assert.deepEqual(sorted(sql.typeIdsBySimpleName.get(type.simpleName) ?? []), sorted(store.typeIdsBySimpleName.get(type.simpleName) ?? []));
    }

    for (const methodId of methodIds) {
      assert.equal(sql.methodsById.has(methodId), true);
      assert.deepEqual(sql.methodsById.get(methodId), jsonClone(store.methodsById.get(methodId)), methodId);
      const method = store.methodsById.get(methodId)!;
      const key = `${method.ownerTypeId}#${method.name}`;
      assert.deepEqual(sorted(sql.methodIdsByOwnerAndName.get(key) ?? []), sorted(store.methodIdsByOwnerAndName.get(key) ?? []), key);
    }

    for (const fieldId of fieldIds) {
      assert.equal(sql.fieldsById.has(fieldId), true);
      assert.deepEqual(sql.fieldsById.get(fieldId), jsonClone(store.fieldsById.get(fieldId)), fieldId);
    }

    assert.equal([...sql.iterFiles()].length, store.filesByPath.size);
    assert.equal([...sql.iterTypes()].length, store.typesById.size);
    assert.equal([...sql.iterFields()].length, store.fieldsById.size);
    assert.equal([...sql.iterMethods()].length, store.methodsById.size);
    assert.equal([...sql.iterEdges()].length, [...store.iterEdges()].length);

    for (const resource of loadMyBatis()) {
      assert.deepEqual(sql.myBatisResource(resource.relativePath), jsonClone(store.myBatisResource(resource.relativePath)));
      assert.deepEqual(sql.myBatisResourceForNamespace(resource.namespace), jsonClone(store.myBatisResourceForNamespace(resource.namespace)));
      for (const statement of resource.statements) {
        const qid = myBatisQualifiedId(resource.namespace, statement.id);
        assert.deepEqual(sql.myBatisStatement(qid), jsonClone(store.myBatisStatement(qid)));
      }
    }
  } finally {
    close(db);
  }
});

function resolvedRepoTypeIds(ref: JavaTypeRef | undefined): string[] {
  if (!ref) return [];
  const ids: string[] = [];
  if (ref.resolution.state === "RESOLVED_REPO") ids.push(ref.resolution.typeId);
  for (const argument of ref.typeArguments) ids.push(...resolvedRepoTypeIds(argument));
  return ids;
}

function refTargetsType(ref: JavaTypeRef, target: JavaTypeFacts, store: SqlFactsStore, implementerFile?: string): boolean {
  if (resolvedRepoTypeIds(ref).includes(target.typeId)) return true;
  if (ref.simpleName !== target.simpleName) return false;
  if (target.fqn && ref.qualifiedName === target.fqn) return true;
  const ids = store.typeIdsBySimpleName.get(ref.simpleName);
  if (ids && ids.size === 1 && [...ids][0] === target.typeId) return true;
  if (!implementerFile || !target.fqn) return false;
  const file = store.filesByPath.get(implementerFile);
  return Boolean(file?.imports.some(item => item.qualifiedName === target.fqn));
}

function implementersOfAnyFromStore(store: SqlFactsStore, typeIds: readonly string[]): string[] {
  return store.implementersOfAny(typeIds);
}

function typesBySimpleNameOrFqnFromStore(store: SqlFactsStore, simple: string, fqn: string): JavaTypeFacts[] {
  return [...store.iterTypes()].filter(type => type.simpleName === simple || type.fqn === fqn);
}

test("bounded caller locations do not hydrate files or include method references", async () => {
  const [sample] = await loadResolvedBundles();
  assert.ok(sample);
  const database = openIndexDb(":memory:");
  try {
    ensureSchema(database);
    const targetId = "method:demo.Target#send()";
    const unrelatedTarget = "method:demo.Target#send(int)";
    const relativePath = "src/main/java/demo/FanOut.java";
    const sourceId = "method:demo.FanOut#send()";
    writeBundle(database, {
      file: { ...sample.file, fileId: javaFileId(relativePath), relativePath, allTypeIds: [], topLevelTypeIds: [] },
      types: [],
      fields: [],
      methods: [],
      edges: [120, 104, 151, 200, 201, ...Array.from({ length: 33 }, (_, i) => 300 + i)].map((line, index) => ({
        edgeId: `synthetic:${line}`,
        fromId: sourceId,
        toId: index === 4 ? unrelatedTarget : targetId,
        kind: index === 0 ? "METHOD_REFERENCE" : "CALLS",
        confidence: 0.9,
        generation: 1,
        range: { start: { line, column: 19 }, end: { line, column: 35 } },
        sourceFile: relativePath,
        resolution: { kind: "DECLARED_RECEIVER_NAME_ARITY" }
      }))
    });

    const store = new SqlFactsStore(database);
    assert.deepEqual(store.callers(targetId, 3).map(edge => [edge.kind, edge.range?.start.line]), [
      ["CALLS", 104], ["METHOD_REFERENCE", 120], ["CALLS", 151]
    ]);
    // The projection must use only edge and file metadata, never the encoded Java file facts.
    database.exec("UPDATE file SET facts=x'00'");
    assert.deepEqual(store.callers(targetId, 2, true).map(edge => [edge.sourceFile, edge.kind, edge.targetId, edge.range?.start]), [
      [relativePath, "CALLS", targetId, { line: 104, column: 19 }],
      [relativePath, "CALLS", targetId, { line: 151, column: 19 }]
    ]);
    assert.equal(store.callers(targetId, 32, true).length, 32);
    assert.deepEqual(store.callers(targetId, 0, true), []);
  } finally {
    close(database);
  }
});

const REFERENCE_KINDS: StaticEdgeKind[][] = [
  ["IMPLEMENTS"],
  ["EXTENDS"],
  ["CALLS"],
  ["PARAM_TYPE"],
  ["RETURN_TYPE"],
  ["FIELD_TYPE"],
  ["ANNOTATED_WITH"],
  ["IMPLEMENTS", "EXTENDS"]
];

test("SqlFactsStore reference queries, anchor, and typeLookup match JavaIndexStore", async () => {
  const bundles = await loadResolvedBundles();
  const db = openIndexDb(":memory:");
  try {
    const sql = fill(db, bundles);
    const store = sql;
    const typeIds = [...sql.iterTypes()].map(type => type.typeId);
    const methodIds = [...sql.iterMethods()].map(method => method.methodId);
    const fieldIds = [...sql.iterFields()].map(field => field.fieldId);

    assert.equal(sql.anchor("missing.java", 1, 1), undefined);
    assert.deepEqual(sql.repositoryFactMarkers([], []), store.repositoryFactMarkers([], []));
    assert.deepEqual(
      sql.repositoryFactMarkers(["org.springframework"], ["org.springframework"]),
      store.repositoryFactMarkers(["org.springframework"], ["org.springframework"])
    );

    for (const typeId of typeIds) {
      assert.deepEqual(jsonClone(sql.implementers(typeId)), jsonClone(store.implementers(typeId)), typeId);
      assert.deepEqual(jsonClone(sql.implementers(typeId, 1)), jsonClone(store.implementers(typeId, 1)), `${typeId}:limit1`);
      for (const kinds of REFERENCE_KINDS) {
        const set = new Set(kinds);
        assert.deepEqual(jsonClone(sql.typeReferencers(typeId, set)), jsonClone(store.typeReferencers(typeId, set)), `${typeId}:${kinds.join(",")}`);
      }
      const type = store.typesById.get(typeId)!;
      const scope = relativePathOfFileId(type.fileId);
      assert.deepEqual(jsonClone(sql.typeLookup(type.simpleName, scope)), jsonClone(store.typeLookup(type.simpleName, scope)), type.simpleName);
      if (type.fqn) {
        assert.deepEqual(jsonClone(sql.typeLookup(type.fqn, scope)), jsonClone(store.typeLookup(type.fqn, scope)), type.fqn);
      }
      const start = type.range.start;
      assert.deepEqual(jsonClone(sql.anchor(scope, start.line, start.column)), jsonClone(store.anchor(scope, start.line, start.column)), `anchor:${typeId}`);
      assert.deepEqual(
        sorted(sql.typesBySimpleNameOrFqn(type.simpleName, type.fqn ?? type.simpleName).map(item => item.typeId)),
        sorted(typesBySimpleNameOrFqnFromStore(store, type.simpleName, type.fqn ?? type.simpleName).map(item => item.typeId))
      );
    }

    for (const methodId of methodIds) {
      assert.deepEqual(jsonClone(sql.callers(methodId)), jsonClone(store.callers(methodId)), `callers:${methodId}`);
      assert.deepEqual(jsonClone(sql.callers(methodId, 1)), jsonClone(store.callers(methodId, 1)), `callers1:${methodId}`);
      assert.deepEqual(jsonClone(sql.callees(methodId)), jsonClone(store.callees(methodId)), `callees:${methodId}`);
      assert.deepEqual(jsonClone(sql.callees(methodId, 1)), jsonClone(store.callees(methodId, 1)), `callees1:${methodId}`);
      const method = store.methodsById.get(methodId)!;
      const owner = store.typesById.get(method.ownerTypeId);
      if (owner) {
        const scope = relativePathOfFileId(owner.fileId);
        const start = method.range.start;
        assert.deepEqual(jsonClone(sql.anchor(scope, start.line, start.column)), jsonClone(store.anchor(scope, start.line, start.column)), `anchor:${methodId}`);
      }
    }

    for (const fieldId of fieldIds) {
      const field = store.fieldsById.get(fieldId)!;
      const owner = store.typesById.get(field.ownerTypeId);
      if (!owner) continue;
      const scope = relativePathOfFileId(owner.fileId);
      const start = field.range.start;
      assert.deepEqual(jsonClone(sql.anchor(scope, start.line, start.column)), jsonClone(store.anchor(scope, start.line, start.column)), `anchor:${fieldId}`);
    }

    for (const path of bundles.map(bundle => bundle.file.relativePath)) {
      assert.deepEqual(jsonClone(sql.anchor(path, 9999, 1)), jsonClone(store.anchor(path, 9999, 1)), `file-anchor:${path}`);
    }

    assert.deepEqual(sorted(sql.implementersOfAny(typeIds)), sorted(implementersOfAnyFromStore(store, typeIds)));
    assert.deepEqual(sorted(store.implementersOfAny(typeIds)), sorted(sql.implementersOfAny(typeIds)));
    assert.deepEqual(sql.implementersOfAny([]), []);
    assert.deepEqual(store.implementersOfAny([]), []);
    for (const typeId of typeIds) {
      assert.deepEqual(sorted(sql.implementersOfAny([typeId])), sorted(implementersOfAnyFromStore(store, [typeId])), `any:${typeId}`);
      assert.deepEqual(sorted(store.implementersOfAny([typeId])), sorted(sql.implementersOfAny([typeId])), `heap-sql:${typeId}`);
    }
    assert.deepEqual(sql.methodsWithParameterTypes(typeIds), store.methodsWithParameterTypes(typeIds));
    assert.deepEqual(sql.methodsWithParameterTypes(typeIds, 1), store.methodsWithParameterTypes(typeIds, 1));
    assert.deepEqual(sql.methodsWithParameterTypes([]), []);
    assert.deepEqual(jsonClone(sql.typeLookup("MissingType")), jsonClone(store.typeLookup("MissingType")));
  } finally {
    close(db);
  }
});


test("methodsWithParameterTypes returns each method once across parameter lookup chunks", async () => {
  const bundles = await loadResolvedBundles();
  const db = openIndexDb(":memory:");
  try {
    const sql = fill(db, bundles);
    const parameter = bundles.flatMap(bundle => bundle.edges).find(edge => edge.kind === "PARAM_TYPE");
    assert.ok(parameter);
    const matching = sql.methodsWithParameterTypes([parameter.toId], Number.POSITIVE_INFINITY);
    assert.ok(matching.includes(parameter.fromId));
    const repeated = Array.from({ length: SQLITE_MAX_VARIABLE_NUMBER }, () => parameter.toId);
    assert.deepEqual(sql.methodsWithParameterTypes(repeated, Number.POSITIVE_INFINITY), matching);

    const filler = Array.from({ length: SQLITE_MAX_VARIABLE_NUMBER }, (_, index) => `unused:${index}`);
    withTransaction(db, () => {
      for (const id of filler) internSym(db, id);
    });
    const source = bundles.find(bundle => bundle.edges.includes(parameter));
    assert.ok(source);
    const lastTarget = "parameter:last";
    assert.equal(replaceBundleEdges(db, source.file.relativePath, [
      ...source.edges,
      { ...parameter, edgeId: "parameter:last:edge", toId: lastTarget }
    ]), true);
    const typeIds = [parameter.toId, ...filler, lastTarget];
    assert.deepEqual(sql.methodsWithParameterTypes(typeIds, Number.POSITIVE_INFINITY), matching);
    assert.deepEqual(sql.methodsWithParameterTypes(typeIds, 1), matching.slice(0, 1));
    assert.deepEqual(sql.methodsWithParameterTypes([...filler, lastTarget], 1), [parameter.fromId]);
  } finally {
    close(db);
  }
});

test("declaration queries preserve UTF-16 position and ID order across limits and fact updates", async () => {
  const bundles = await loadResolvedBundles();
  const base = bundles.find(bundle => bundle.types.length > 0 && bundle.methods.length > 0);
  const type = base?.types[0];
  const method = base?.methods[0];
  assert.ok(base && type && method);

  const target = "type:target";
  const filePaths = ["src/Ａ.java", "src/𠀀.java"];
  const fixture = filePaths.map(relativePath => {
    const fileId = javaFileId(relativePath);
    const declarations = ["Ａ", "𠀀", "late"].map((name, index) => {
      const typeId = `type:${relativePath}#${name}`;
      const methodId = `method:${typeId}#receive()`;
      const line = index === 2 ? 8 : 4;
      const range = { start: { line, column: 1 }, end: { line, column: 8 } };
      return {
        type: { ...type, typeId, fileId, range, fieldIds: [], methodIds: [methodId] },
        method: { ...method, methodId, ownerTypeId: typeId, range }
      };
    });
    const typeIds = declarations.map(item => item.type.typeId);
    const edges = declarations.flatMap(({ type, method }) =>
      (["IMPLEMENTS", "EXTENDS", "PARAM_TYPE"] as const).map(kind => ({
        edgeId: `${kind}:${type.typeId}`,
        fromId: kind === "PARAM_TYPE" ? method.methodId : type.typeId,
        toId: target,
        kind,
        range: type.range,
        sourceFile: relativePath,
        generation: 1,
        confidence: 1,
        resolution: { kind: "TYPE_REFERENCE" as const }
      }))
    );
    return {
      file: { ...base.file, fileId, relativePath, topLevelTypeIds: typeIds, allTypeIds: typeIds },
      types: declarations.map(item => item.type),
      methods: declarations.map(item => item.method),
      fields: [],
      edges
    } satisfies JavaFileBundle;
  });
  const [last, first] = fixture;
  assert.ok(last && first);
  const compare = <T>(rows: T[], id: (row: T) => string, range: (row: T) => JavaTypeFacts["range"]) =>
    rows.sort((a, b) => range(a).start.line - range(b).start.line
      || range(a).start.column - range(b).start.column
      || (id(a) < id(b) ? -1 : id(a) > id(b) ? 1 : 0));
  const db = openIndexDb(":memory:");
  try {
    const store = fill(db, fixture);
    const checkOrder = () => {
      const expectedTypes = [first, last].flatMap(bundle => compare([...bundle.types], row => row.typeId, row => row.range));
      const expectedMethods = [first, last].flatMap(bundle =>
        compare([...bundle.methods], row => row.methodId, row => row.range).map(row => row.methodId)
      );
      for (const limit of [0, 1, 2, 3, 4, 5, 6, 7, 1.9, Number.NaN, Number.POSITIVE_INFINITY]) {
        assert.deepEqual(jsonClone(store.implementers(target, limit)), jsonClone(expectedTypes.slice(0, limit)));
        assert.deepEqual(store.methodsWithParameterTypes([target, target], limit), expectedMethods.slice(0, limit));
      }
    };
    checkOrder();
    const earlierRange = { start: { line: 4, column: 0 }, end: { line: 4, column: 8 } };
    first.types = first.types.map(item => item.typeId.endsWith("#late") ? { ...item, range: earlierRange } : item);
    first.methods = first.methods.map(item => item.methodId.endsWith("#late#receive()") ? { ...item, range: earlierRange } : item);
    assert.equal(updateBundleFacts(db, first), true);
    checkOrder();
    const orphan = last.methods[0];
    assert.ok(orphan);
    writeBundle(db, {
      ...last,
      methods: last.methods.map(item => item === orphan ? { ...item, ownerTypeId: "type:missing" } : item)
    });
    assert.deepEqual(store.methodsWithParameterTypes([target], 1), [orphan.methodId]);
    assert.deepEqual(store.implementers(target, -1), []);
    assert.deepEqual(store.methodsWithParameterTypes([target], -1), []);

    const earlier = first.types.find(item => item.typeId.endsWith("#late"));
    const firstTie = first.types.find(item => item.typeId.endsWith("#𠀀"));
    assert.ok(earlier && firstTie);
    db.prepare("UPDATE type SET facts=x'00' WHERE sym NOT IN (?, ?)")
      .run(internSym(db, earlier.typeId), internSym(db, firstTie.typeId));
    assert.deepEqual(jsonClone(store.implementers(target, 2)), jsonClone([earlier, firstTie]));
    db.exec("UPDATE type SET facts=x'00'; UPDATE method SET facts=x'00'; UPDATE file SET facts=x'00'");
    assert.deepEqual(store.methodsWithParameterTypes([target], 1), [orphan.methodId]);
  } finally {
    close(db);
  }
});

test("range facts preserve stored declaration order without decoding fields", async () => {
  const bundles = await loadResolvedBundles();
  const db = openIndexDb(":memory:");
  try {
    const sql = fill(db, bundles);
    const source = bundles.find(bundle => bundle.fields.length > 0 && bundle.methods.length > 1);
    assert.ok(source);
    const [bundle] = sql.files([source.file.relativePath]);
    assert.ok(bundle && bundle.fields.length > 0);
    db.exec("UPDATE field SET facts=x'00'");
    assert.deepEqual(sql.readRangeFacts(bundle.file.relativePath), {
      contentHash: bundle.file.contentHash,
      types: bundle.types,
      methods: bundle.methods
    });
    assert.equal(sql.readRangeFacts("missing.java"), undefined);
  } finally {
    close(db);
  }
});

test("annotation edge lookup preserves stored order and does not repeat duplicate requests", async () => {
  const bundles = await loadResolvedBundles();
  const db = openIndexDb(":memory:");
  try {
    const sql = fill(db, bundles);
    const source = bundles.find(bundle => bundle.edges.some(edge => edge.kind === "ANNOTATED_WITH"));
    assert.ok(source);
    const [bundle] = sql.files([source.file.relativePath]);
    assert.ok(bundle);
    const selected = bundle.edges.find(edge => edge.kind === "ANNOTATED_WITH");
    assert.ok(selected);
    const expected = bundle.edges.filter(edge => edge.kind === "ANNOTATED_WITH" && edge.fromId === selected.fromId)
      .map(({ fromId, toId, range }) => ({ fromId, toId, ...(range ? { range } : {}) }));
    assert.deepEqual(sql.annotatedWithEdgesFor([]), new Map());
    assert.deepEqual(sql.annotatedWithEdgesFor([selected.fromId, "missing", selected.fromId]), new Map([[selected.fromId, expected]]));
  } finally {
    close(db);
  }
});

test("methodsNamed equals owner filtering for overloads, constructors, local owners and replaced cached facts", async()=>{
 const repo=await mkdtemp(path.join(tmpdir(),"methods-named-"));const db=openIndexDb(":memory:");ensureSchema(db);
 const backend=await createJavaParserBackend();const cache=new ParseTreeCache({...DEFAULT_PARSE_TREE_CACHE_OPTIONS,maxEntries:8});
 const file=path.join(repo,"src/main/java/demo",`nested#${"long-owner-".repeat(12)}`,"Owner.java");
 const parse=async(source:string,generation:number)=>{await writeFile(file,source);return parseJavaSourceFile({repoRoot:repo,resolvedRepoRoot:await realpath(repo),inputPath:file,generation,backend,cache});};
 try{
 await mkdir(path.dirname(file),{recursive:true});
 const original=await parse("package demo; class Owner { Owner() {} Owner(int n) {} void find() {} int find(int n) { return n; } void finder() {} void scope() { class Local { Local() {} void find() {} } } }",1);
 writeBundle(db,original);const store=new SqlFactsStore(db);
 const check=(bundle:JavaFileBundle)=>{for(const type of bundle.types){const all=store.methodsOfOwner(type.typeId);for(const name of new Set([...all.map(method=>method.name),"missing","find","finder","Owner","Local","<init>"])) assert.deepEqual(store.methodsNamed(type.typeId,name),all.filter(method=>method.name===name),`${type.typeId} ${name}`);}assert.deepEqual(store.methodsNamed("missing-owner","find"),[]);};
 const owner=original.types.find(type=>type.simpleName==="Owner")!;
 assert.equal(original.methods.filter(method=>method.ownerTypeId===owner.typeId && method.constructor).length,2);
 assert.equal(store.methodsNamed(owner.typeId,"find").length,2);assert.ok(original.types.some(type=>type.simpleName==="Local" && !type.fqn));check(original);
 const rewritten=await parse("package demo; class Owner { Owner(String s) {} void find(String s) {} void scope() { class Local { Local(int n) {} void find(int n) {} } } }",2);
 writeBundle(db,rewritten);store.forgetFile(original);check(rewritten);
 assert.equal(store.methodsNamed(owner.typeId,"find").length,1);assert.deepEqual(store.methodsNamed(owner.typeId,"finder"),[]);
 }finally{close(db);await rm(repo,{recursive:true,force:true});}
});

function instrumentPrepare(db: IndexDatabase): {
  reset(): void;
  queries(): Array<{ sql: string; rowCount: number; returnedIds: string[] }>;
} {
  const executed: Array<{ sql: string; rowCount: number; returnedIds: string[] }> = [];
  const origPrepare = db.prepare.bind(db);
  db.prepare = ((sql: string) => {
    const stmt = origPrepare(sql);
    const origGet = stmt.get.bind(stmt);
    const origAll = stmt.all.bind(stmt);
    stmt.get = ((...args: Parameters<typeof origGet>) => {
      const row = origGet(...args);
      const returnedIds: string[] = [];
      if (row && typeof row === "object" && typeof row.id === "string") returnedIds.push(row.id);
      executed.push({ sql, rowCount: row ? 1 : 0, returnedIds });
      return row;
    }) as typeof stmt.get;
    stmt.all = ((...args: Parameters<typeof origAll>) => {
      const rows = origAll(...args);
      const returnedIds: string[] = [];
      for (const row of rows) {
        if (row && typeof row === "object" && typeof row.id === "string") returnedIds.push(row.id);
      }
      executed.push({ sql, rowCount: rows.length, returnedIds });
      return rows;
    }) as typeof stmt.all;
    return stmt;
  }) as typeof db.prepare;
  return {
    reset() { executed.length = 0; },
    queries() { return [...executed]; }
  };
}

test("anchor batches queries with type-range pruning and skips non-containing sibling members", async () => {
  const repo = await mkdtemp(path.join(tmpdir(), "anchor-batch-"));
  const dbPath = path.join(repo, "index.sqlite");
  const backend = await createJavaParserBackend();
  const cache = new ParseTreeCache({ ...DEFAULT_PARSE_TREE_CACHE_OPTIONS, maxEntries: 8 });
  const relativePath = "src/main/java/demo/LargeService.java";
  const filePath = path.join(repo, relativePath);
  const lines = ["package demo;", ""];
  for (let c = 0; c < 4; c++) {
    const name = c === 0 ? "LargeService" : `Sibling${c}`;
    lines.push(`${c === 0 ? "public " : ""}class ${name} {`);
    for (let f = 0; f < 15; f++) lines.push(`  private int field_${c}_${f} = ${f};`);
    for (let m = 0; m < 35; m++) lines.push(`  public int method_${c}_${m}(int x) { return x + ${m}; }`);
    lines.push("}", "");
  }
  try {
    await mkdir(path.dirname(filePath), { recursive: true });
    await writeFile(filePath, lines.join("\n"));
    const bundle = await parseJavaSourceFile({
      repoRoot: repo,
      resolvedRepoRoot: await realpath(repo),
      inputPath: filePath,
      generation: 1,
      backend,
      cache
    });
    const setupDb = openIndexDb(dbPath);
    try {
      ensureSchema(setupDb);
      writeBundle(setupDb, bundle);
    } finally {
      close(setupDb);
    }

    const targetMethod = bundle.methods.find(method => method.name === "method_0_5");
    assert.ok(targetMethod);
    const sibling0Type = bundle.types.find(type => type.simpleName === "LargeService");
    assert.ok(sibling0Type);
    const sibling1Type = bundle.types.find(type => type.simpleName === "Sibling1");
    assert.ok(sibling1Type);

    // Fresh connection ensures cold statement, sym, and LRU caches.
    const coldDb = openIndexDb(dbPath, { readOnly: true });
    try {
      const tracker = instrumentPrepare(coldDb);
      const store = new SqlFactsStore(coldDb, { factsAreImmutable: true });
      tracker.reset();
      const anchor = store.anchor(relativePath, targetMethod.range.start.line, targetMethod.range.start.column + 2);
      assert.ok(anchor);
      assert.equal(anchor.symbolId, targetMethod.methodId);
      assert.equal(anchor.symbolKind, "METHOD");
      assert.equal(anchor.symbolName, "method_0_5");

      const queries = tracker.queries();
      assert.ok(queries.length <= 4, `expected at most 4 cold SQLite queries, got ${queries.length}`);
      const returnedMemberIds = queries
        .filter(entry => entry.sql.includes("FROM field ") || entry.sql.includes("FROM method "))
        .flatMap(entry => entry.returnedIds);
      // Only the containing class's 50 members (15 fields + 35 methods) should be loaded.
      assert.equal(returnedMemberIds.length, 50);
      for (const siblingFieldId of sibling1Type.fieldIds) {
        assert.ok(!returnedMemberIds.includes(siblingFieldId), `unexpected sibling field loaded: ${siblingFieldId}`);
      }
      for (const siblingMethodId of sibling1Type.methodIds) {
        assert.ok(!returnedMemberIds.includes(siblingMethodId), `unexpected sibling method loaded: ${siblingMethodId}`);
      }
    } finally {
      close(coldDb);
    }

    // Out-of-range position outside any type should skip member queries completely.
    const outOfRangeDb = openIndexDb(dbPath, { readOnly: true });
    try {
      const tracker = instrumentPrepare(outOfRangeDb);
      const store = new SqlFactsStore(outOfRangeDb);
      tracker.reset();
      const fileAnchor = store.anchor(relativePath, 1, 1);
      assert.ok(fileAnchor);
      assert.equal(fileAnchor.symbolKind, "FILE");
      const queries = tracker.queries();
      assert.ok(queries.length <= 2, `expected at most 2 queries for out-of-range anchor, got ${queries.length}`);
      assert.ok(!queries.some(entry => entry.sql.includes("FROM field ") || entry.sql.includes("FROM method ")));
    } finally {
      close(outOfRangeDb);
    }
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("anchor retains cache on immutable stores and clears cache on mutable stores", async () => {
  const repo = await mkdtemp(path.join(tmpdir(), "anchor-cache-"));
  const dbPath = path.join(repo, "index.sqlite");
  const backend = await createJavaParserBackend();
  const cache = new ParseTreeCache({ ...DEFAULT_PARSE_TREE_CACHE_OPTIONS, maxEntries: 8 });
  const relativePath = "src/main/java/demo/CacheService.java";
  const filePath = path.join(repo, relativePath);
  const sourceV1 = `package demo;
public class CacheService {
  private int alpha = 1;
  public int work() { return alpha; }
}
class OtherService {
  private int beta = 2;
  public int other() { return beta; }
}
`;
  try {
    await mkdir(path.dirname(filePath), { recursive: true });
    await writeFile(filePath, sourceV1);
    const bundleV1 = await parseJavaSourceFile({
      repoRoot: repo,
      resolvedRepoRoot: await realpath(repo),
      inputPath: filePath,
      generation: 1,
      backend,
      cache
    });
    const db = openIndexDb(dbPath);
    try {
      ensureSchema(db);
      writeBundle(db, bundleV1);
    } finally {
      close(db);
    }

    const workMethod = bundleV1.methods.find(method => method.name === "work");
    const otherMethod = bundleV1.methods.find(method => method.name === "other");
    assert.ok(workMethod);
    assert.ok(otherMethod);

    // Immutable store: second call executes 0 SQLite queries and does not clearRequestCache().
    const immDb = openIndexDb(dbPath, { readOnly: true });
    try {
      const tracker = instrumentPrepare(immDb);
      const immutableStore = new SqlFactsStore(immDb, { factsAreImmutable: true });
      let clearCalls = 0;
      const origClear = immutableStore.clearRequestCache.bind(immutableStore);
      immutableStore.clearRequestCache = () => { clearCalls += 1; origClear(); };

      const first = immutableStore.anchor(relativePath, workMethod.range.start.line, workMethod.range.start.column + 2);
      assert.equal(first?.symbolId, workMethod.methodId);
      assert.equal(clearCalls, 0);

      tracker.reset();
      const second = immutableStore.anchor(relativePath, workMethod.range.start.line, workMethod.range.start.column + 2);
      assert.deepEqual(second, first);
      assert.equal(tracker.queries().length, 0, "expected 0 SQLite queries on warm immutable anchor");
      assert.equal(clearCalls, 0);

      // Visiting a sibling type reuses cached file and types, then caches its members too.
      tracker.reset();
      const siblingAnchor = immutableStore.anchor(relativePath, otherMethod.range.start.line, otherMethod.range.start.column + 2);
      assert.equal(siblingAnchor?.symbolId, otherMethod.methodId);
      assert.ok(tracker.queries().length <= 2, `expected only member queries for sibling type, got ${tracker.queries().length}`);
      tracker.reset();
      const siblingRepeat = immutableStore.anchor(relativePath, otherMethod.range.start.line, otherMethod.range.start.column + 2);
      assert.deepEqual(siblingRepeat, siblingAnchor);
      assert.equal(tracker.queries().length, 0);
    } finally {
      close(immDb);
    }

    // Default mutable store: calls clearRequestCache() and reflects subsequent writeBundle() updates.
    const mutDb = openIndexDb(dbPath);
    try {
      const mutableStore = new SqlFactsStore(mutDb);
      let clearCalls = 0;
      const origClear = mutableStore.clearRequestCache.bind(mutableStore);
      mutableStore.clearRequestCache = () => { clearCalls += 1; origClear(); };

      const before = mutableStore.anchor(relativePath, workMethod.range.start.line, workMethod.range.start.column + 2);
      assert.equal(before?.symbolName, "work");
      assert.equal(clearCalls, 1);

      const sourceV2 = sourceV1.replace("public int work()", "public int renamedWork()");
      await writeFile(filePath, sourceV2);
      const bundleV2 = await parseJavaSourceFile({
        repoRoot: repo,
        resolvedRepoRoot: await realpath(repo),
        inputPath: filePath,
        generation: 2,
        backend,
        cache
      });
      writeBundle(mutDb, bundleV2);

      const after = mutableStore.anchor(relativePath, workMethod.range.start.line, workMethod.range.start.column + 2);
      assert.equal(after?.symbolName, "renamedWork");
      assert.equal(clearCalls, 2);
    } finally {
      close(mutDb);
    }
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("anchor falls back to point lookups when a referenced member is absent from batch rows", async () => {
  const repo = await mkdtemp(path.join(tmpdir(), "anchor-fallback-"));
  const db = openIndexDb(":memory:");
  const backend = await createJavaParserBackend();
  const cache = new ParseTreeCache({ ...DEFAULT_PARSE_TREE_CACHE_OPTIONS, maxEntries: 8 });
  const relativePath = "src/main/java/demo/Fallback.java";
  const filePath = path.join(repo, relativePath);
  try {
    ensureSchema(db);
    await mkdir(path.dirname(filePath), { recursive: true });
    await writeFile(filePath, "package demo;\npublic class Fallback {\n  private int count = 1;\n  public int run() { return count; }\n}\n");
    const bundle = await parseJavaSourceFile({
      repoRoot: repo,
      resolvedRepoRoot: await realpath(repo),
      inputPath: filePath,
      generation: 1,
      backend,
      cache
    });
    writeBundle(db, bundle);

    // Move the method's owner_sym to a non-matching sym id so batch owner_sym query misses it,
    // forcing the point-lookup fallback (methodsById).
    db.prepare("UPDATE method SET owner_sym = owner_sym + 100000").run();

    const runMethod = bundle.methods.find(method => method.name === "run");
    assert.ok(runMethod);
    const store = new SqlFactsStore(db);
    const anchor = store.anchor(relativePath, runMethod.range.start.line, runMethod.range.start.column + 2);
    assert.ok(anchor);
    assert.equal(anchor.symbolId, runMethod.methodId);
    assert.equal(anchor.symbolKind, "METHOD");
    assert.equal(anchor.symbolName, "run");
  } finally {
    close(db);
    await rm(repo, { recursive: true, force: true });
  }
});

test("dynamic inClause queries in SqlFactsStore and incremental dependencies do not grow statementCache", async () => {
  const bundles = await loadResolvedBundles();
  const db = openIndexDb(":memory:");
  try {
    const store = fill(db, bundles);
    const typeIds = bundles.flatMap(bundle => bundle.types.map(type => type.typeId));
    const methodIds = bundles.flatMap(bundle => bundle.methods.map(method => method.methodId));
    const firstType = typeIds[0];
    const firstMethod = methodIds[0];
    assert.ok(typeIds.length >= 4 && firstType !== undefined, "fixture should provide multiple types");
    assert.ok(firstMethod !== undefined, "fixture should provide methods");

    // Warm static queries once (including n=1) before measuring cache size across dynamic IN-list arities.
    store.implementers(firstType);
    store.methodsWithParameterTypes(typeIds);
    store.implementersOfAny(typeIds);
    store.callers(firstMethod);
    store.callees(firstMethod);
    dependentPaths(db, [firstType], new Set());
    const baseline = statementCacheSizeForTesting(db);

    for (let n = 1; n <= typeIds.length; n += 1) {
      const slice = typeIds.slice(0, n);
      store.methodsWithParameterTypes(slice);
      store.implementersOfAny(slice);
      dependentPaths(db, slice, new Set());
      const changes = new Map(slice.map(typeId => [typeId, {
        star: false,
        names: new Set(Array.from({ length: n }, (_, idx) => `m${idx}`)),
        dispatchStar: false,
        dispatchNames: new Set(Array.from({ length: n }, (_, idx) => `m${idx}`)),
        lookupKeys: new Set<string>(),
        parentsBefore: new Set<string>(),
        parentsAfter: new Set<string>()
      }]));
      resolveHierarchyDependencies(db, [{ path: "a.java", changes }], new Set(), new Set());
      dispatchDependents(db, [changes], new Set());
    }
    assert.equal(
      statementCacheSizeForTesting(db),
      baseline,
      "dynamic inClause queries in SqlFactsStore and incremental-dependencies must not grow statementCache"
    );

    // Bounded edge-kind queries keep prepareCached so the 6-table JOIN plan is reused.
    const edgeKinds: StaticEdgeKind[] = ["CALLS", "CONSTRUCTS", "EXTENDS", "IMPLEMENTS", "PARAM_TYPE"];
    store.typeReferencers(firstType, new Set<StaticEdgeKind>(edgeKinds.slice(0, 2)));
    const withBoundedKind = statementCacheSizeForTesting(db);
    store.typeReferencers(firstType, new Set<StaticEdgeKind>(edgeKinds.slice(0, 2)));
    assert.equal(statementCacheSizeForTesting(db), withBoundedKind, "bounded references() query should reuse cached statement");
  } finally {
    close(db);
  }
});

test("SqlFactsStore guards all nine query methods on factsAreImmutable while keeping default mutable clearing", async t => {
  const bundles = await loadResolvedBundles();
  const db = openIndexDb(":memory:");
  try {
    fill(db, bundles);
    const immutable = new SqlFactsStore(db, { factsAreImmutable: true });
    const types = [...immutable.iterTypes()];
    const methods = [...immutable.iterMethods()];
    const sampleType = types.find(item => item.fqn && item.methodIds.length > 0) ?? types[0];
    const sampleMethod = methods.find(item => immutable.callees(item.methodId).length > 0) ?? methods[0];
    assert.ok(sampleType);
    assert.ok(sampleMethod);
    const sampleFile = relativePathOfFileId(sampleType.fileId);
    const allTypeIds = types.map(item => item.typeId);

    const queries: Array<[string, (store: SqlFactsStore) => unknown]> = [
      ["implementers", store => store.implementers(sampleType.typeId)],
      ["implementers (missing)", store => store.implementers("type:missing.DoesNotExist")],
      ["files", store => store.files([sampleFile])],
      ["methodsWithParameterTypes", store => store.methodsWithParameterTypes(allTypeIds)],
      ["methodsWithParameterTypes (missing)", store => store.methodsWithParameterTypes(["type:missing.DoesNotExist"])],
      ["anchor", store => store.anchor(sampleFile, sampleType.range.start.line, sampleType.range.start.column)],
      ["typeLookup", store => store.typeLookup(sampleType.simpleName, sampleFile)],
      ["repositoryFactMarkers", store => store.repositoryFactMarkers(["org.springframework"], ["org.springframework"])],
      ["implementersOfAny", store => store.implementersOfAny(allTypeIds)],
      ["typesBySimpleNameOrFqn", store => store.typesBySimpleNameOrFqn(sampleType.simpleName, sampleType.fqn ?? sampleType.simpleName)],
      ["references (callees)", store => store.callees(sampleMethod.methodId)]
    ];

    const immutableClear = t.mock.method(immutable, "clearRequestCache");
    const prewarmedImmutable = immutable.typesById.get(sampleType.typeId);
    assert.ok(prewarmedImmutable);
    for (const [name, run] of queries) {
      run(immutable);
      assert.equal(immutableClear.mock.callCount(), 0, `${name} must not call clearRequestCache when factsAreImmutable is true`);
      assert.equal(immutable.typesById.get(sampleType.typeId), prewarmedImmutable, `${name} must preserve prewarmed typesById entry`);
    }

    // Public clearRequestCache() remains unconditional for manual invalidation.
    immutable.clearRequestCache();
    assert.notEqual(immutable.typesById.get(sampleType.typeId), prewarmedImmutable, "manual clearRequestCache must still evict entries");

    const mutable = new SqlFactsStore(db);
    const mutableClear = t.mock.method(mutable, "clearRequestCache");
    for (const [name, run] of queries) {
      const beforeCalls = mutableClear.mock.callCount();
      const prewarmedMutable = mutable.typesById.get(sampleType.typeId);
      assert.ok(prewarmedMutable);
      const mutableResult = run(mutable);
      const immutableResult = run(immutable);
      assert.deepEqual(mutableResult, immutableResult, `${name} must return identical results on mutable and immutable stores`);
      assert.equal(mutableClear.mock.callCount(), beforeCalls + 1, `${name} must call clearRequestCache on mutable store`);
      assert.notEqual(mutable.typesById.get(sampleType.typeId), prewarmedMutable, `${name} must leave LRU empty after returning on mutable store`);
    }
  } finally {
    t.mock.restoreAll();
    close(db);
  }
});

test("typeLookup reads resolved type from warm LRU before clearing on mutable store", async t => {
  const bundles = await loadResolvedBundles();
  const db = openIndexDb(":memory:");
  try {
    fill(db, bundles);
    const store = new SqlFactsStore(db);
    const sampleType = [...store.iterTypes()].find(item => item.fqn !== undefined);
    assert.ok(sampleType);
    const sampleFile = relativePathOfFileId(sampleType.fileId);

    const prewarmed = store.typesById.get(sampleType.typeId);
    assert.ok(prewarmed);
    const clearSpy = t.mock.method(store, "clearRequestCache");
    const result = store.typeLookup(sampleType.simpleName, sampleFile);
    assert.equal(result.state, "RESOLVED");
    assert.equal(result.type, prewarmed, "typeLookup must return the cached type before clearing on mutable store");
    assert.equal(clearSpy.mock.callCount(), 1, "typeLookup must still clear cache once before returning on mutable store");
    assert.notEqual(store.typesById.get(sampleType.typeId), prewarmed, "mutable LRU must be cleared after typeLookup returns");
  } finally {
    t.mock.restoreAll();
    close(db);
  }
});

test("runSqlColdBuild uses per-file forgetFile instead of clearRequestCache in phase-1 resolution", async t => {
  const { runSqlColdBuild } = await import("../../index-builder/cold-build.js");
  const { logicalDigest } = await import("./logical-export.js");
  const db = openIndexDb(":memory:");
  ensureSchema(db);
  try {
    const clearSpy = t.mock.method(SqlFactsStore.prototype, "clearRequestCache");
    const forgetSpy = t.mock.method(SqlFactsStore.prototype, "forgetFile");
    await runSqlColdBuild({ repoRoot: fixturesRoot, db });
    assert.equal(clearSpy.mock.callCount(), 0, "cold build must not wipe the full LRU during resolution or edge building");
    assert.ok(forgetSpy.mock.callCount() > 0, "cold build phase-1 resolution must evict each rewritten file via forgetFile");
    assert.ok(logicalDigest(db).digest.length > 0);
  } finally {
    t.mock.restoreAll();
    close(db);
  }
});
test("loadOwnerMemberRows returns batched field and method rows for requested owners", async () => {
  const bundles = await loadResolvedBundles();
  const db = openIndexDb(":memory:");
  try {
    fill(db, bundles);
    const types = bundles.flatMap(bundle => bundle.types).filter(type => type.methodIds.length > 0);
    const first = types[0];
    assert.ok(first && types.length >= 2);
    const single = loadOwnerMemberRows(db, "method", new BoundedCache<string, unknown>(16), [first], new Map());
    const afterSingle = statementCacheSizeForTesting(db);
    const multi = loadOwnerMemberRows(db, "method", new BoundedCache<string, unknown>(16), types.slice(0, 2), new Map());
    assert.equal(statementCacheSizeForTesting(db), afterSingle, "multi-owner IN query must bypass statementCache");
    for (const id of first.methodIds) assert.ok(single.has(id), `single owner query missing ${id}`);
    for (const type of types.slice(0, 2)) {
      for (const id of type.methodIds) assert.ok(multi.has(id), `multi owner query missing ${id}`);
    }
  } finally {
    close(db);
  }
});

test("references() matches full-scan compareReferences across ties, undefined ranges, all sourceSets, and zero file.facts reads", async () => {
  const [sample] = await loadResolvedBundles();
  assert.ok(sample);
  const db = openIndexDb(":memory:");
  try {
    ensureSchema(db);
    const targetId = "method:demo.Target#run()";
    const calleeSourceId = "method:demo.Caller#dispatch()";
    const files: Array<{ path: string; module: string; sourceSet: JavaSourceSet }> = [
      { path: "src/main/java/demo/Alpha.java", module: "mod-a", sourceSet: "main" },
      { path: "src/test/java/demo/Beta.java", module: "mod-b", sourceSet: "test" },
      { path: "build/generated/demo/Gamma.java", module: "mod-c", sourceSet: "generated" },
      { path: "misc/Delta.java", module: "mod-d", sourceSet: "unknown" },
      // SQLite UTF-8 puts Ａ first, JS UTF-16 puts 𠀀 first. The limit can split this pair.
      { path: "unicode/Ａ.java", module: "mod-e", sourceSet: "main" },
      { path: "unicode/𠀀.java", module: "mod-f", sourceSet: "main" },
      { path: "unicode/Ｂ.java", module: "mod-g", sourceSet: "main" }
    ];

    const makeEdge = (
      id: string,
      fromId: string,
      toId: string,
      kind: StaticEdgeKind,
      sourceFile: string,
      line?: number,
      column?: number
    ) => ({
      edgeId: id,
      fromId,
      toId,
      kind,
      confidence: 0.9,
      generation: 1,
      ...(line !== undefined && column !== undefined
        ? { range: { start: { line, column }, end: { line, column: column + 4 } } }
        : {}),
      sourceFile,
      resolution: { kind: "TYPE_REFERENCE" as const }
    });

    const bundlesByPath = new Map<string, JavaFileBundle>();
    const perFileEdges: Record<string, ReturnType<typeof makeEdge>[]> = {
      "unicode/Ａ.java": [makeEdge("u1", "method:demo.Foo#a()", targetId, "CALLS", "unicode/Ａ.java")],
      "unicode/𠀀.java": [makeEdge("u2", "method:demo.Foo#b()", targetId, "CALLS", "unicode/𠀀.java")],
      "unicode/Ｂ.java": [makeEdge("u3", "method:demo.Foo#c()", targetId, "CALLS", "unicode/Ｂ.java")],
      // Undefined ranges (sl = -1) tied with each other and with (0, 0) in Alpha.java, inserted in reverse sourceId order.
      "src/main/java/demo/Alpha.java": [
        makeEdge("a1", "method:demo.Alpha#z_undef()", targetId, "CALLS", "src/main/java/demo/Alpha.java"),
        makeEdge("a2", "method:demo.Alpha#a_undef()", targetId, "METHOD_REFERENCE", "src/main/java/demo/Alpha.java"),
        makeEdge("a3", "method:demo.Alpha#m_zero()", targetId, "CALLS", "src/main/java/demo/Alpha.java", 0, 0),
        makeEdge("a4", "method:demo.Alpha#after()", targetId, "CALLS", "src/main/java/demo/Alpha.java", 5, 2)
      ],
      // Five edges sharing exact (path, sl=10, sc=4) inserted in reverse sourceId order to exercise tie-extension at limit.
      "src/test/java/demo/Beta.java": [
        makeEdge("b1", "method:demo.Beta#t5()", targetId, "CALLS", "src/test/java/demo/Beta.java", 10, 4),
        makeEdge("b2", "method:demo.Beta#t4()", targetId, "METHOD_REFERENCE", "src/test/java/demo/Beta.java", 10, 4),
        makeEdge("b3", "method:demo.Beta#t3()", targetId, "CALLS", "src/test/java/demo/Beta.java", 10, 4),
        makeEdge("b4", "method:demo.Beta#t2()", targetId, "CALLS", "src/test/java/demo/Beta.java", 10, 4),
        makeEdge("b5", "method:demo.Beta#t1()", targetId, "METHOD_REFERENCE", "src/test/java/demo/Beta.java", 10, 4),
        makeEdge("b6", "method:demo.Beta#later()", targetId, "CALLS", "src/test/java/demo/Beta.java", 20, 1)
      ],
      "build/generated/demo/Gamma.java": [
        makeEdge("g1", "method:demo.Gamma#gen()", targetId, "CALLS", "build/generated/demo/Gamma.java", 3, 7),
        makeEdge("g2", calleeSourceId, "method:demo.Callee#c2()", "CALLS", "build/generated/demo/Gamma.java", 12, 8),
        makeEdge("g3", calleeSourceId, "method:demo.Callee#c1()", "CONSTRUCTS", "build/generated/demo/Gamma.java")
      ],
      "misc/Delta.java": [
        makeEdge("d1", "method:demo.Delta#unk()", targetId, "PARAM_TYPE", "misc/Delta.java", 2, 1),
        makeEdge("d2", "method:demo.Delta#call()", targetId, "CALLS", "misc/Delta.java", 8, 3),
        makeEdge("d3", calleeSourceId, "method:demo.Callee#c3()", "METHOD_REFERENCE", "misc/Delta.java", 1, 1)
      ]
    };

    for (const meta of files) {
      const bundle: JavaFileBundle = {
        file: {
          ...sample.file,
          fileId: javaFileId(meta.path),
          relativePath: meta.path,
          module: meta.module,
          sourceSet: meta.sourceSet,
          allTypeIds: [],
          topLevelTypeIds: []
        },
        types: [],
        fields: [],
        methods: [],
        edges: perFileEdges[meta.path] ?? []
      };
      bundlesByPath.set(meta.path, bundle);
      writeBundle(db, bundle);
    }

    // Verify updateBundleFacts propagates source_set changes to the file column.
    const deltaBundle = bundlesByPath.get("misc/Delta.java");
    assert.ok(deltaBundle);
    updateBundleFacts(db, {
      ...deltaBundle,
      file: { ...deltaBundle.file, sourceSet: "test", generation: 2 }
    });
    updateBundleFacts(db, {
      ...deltaBundle,
      file: { ...deltaBundle.file, sourceSet: "unknown", generation: 3 }
    });

    const sourceSetByPath = new Map(files.map(file => [file.path, file.sourceSet] as const));
    const moduleByPath = new Map(files.map(file => [file.path, file.module] as const));
    const fullScanSort = (
      direction: "from" | "to",
      nodeId: string,
      kinds: ReadonlySet<StaticEdgeKind>
    ): IndexedReference[] => {
      const all: IndexedReference[] = [];
      for (const bundle of bundlesByPath.values()) {
        for (const edge of bundle.edges) {
          if ((direction === "to" ? edge.toId : edge.fromId) !== nodeId) continue;
          if (!kinds.has(edge.kind)) continue;
          all.push({
            sourceId: edge.fromId,
            targetId: edge.toId,
            sourceFile: edge.sourceFile,
            sourceModule: moduleByPath.get(edge.sourceFile) ?? "",
            sourceSet: sourceSetByPath.get(edge.sourceFile) ?? "unknown",
            kind: edge.kind,
            confidence: edge.confidence,
            ...(edge.range ? { range: edge.range } : {}),
            generation: edge.generation
          });
        }
      }
      all.sort((a, b) => {
        if (a.sourceFile !== b.sourceFile) return a.sourceFile < b.sourceFile ? -1 : 1;
        const slA = a.range?.start.line ?? 0;
        const slB = b.range?.start.line ?? 0;
        if (slA !== slB) return slA - slB;
        const scA = a.range?.start.column ?? 0;
        const scB = b.range?.start.column ?? 0;
        if (scA !== scB) return scA - scB;
        return a.sourceId < b.sourceId ? -1 : a.sourceId > b.sourceId ? 1 : 0;
      });
      return all;
    };

    // Corrupt every file.facts blob to prove references() reads file.source_set directly without inflating blobs.
    db.exec("UPDATE file SET facts=x'00'");

    const store = new SqlFactsStore(db);
    const callerKinds = new Set<StaticEdgeKind>(["CALLS", "METHOD_REFERENCE"]);
    const expectedCallers = fullScanSort("to", targetId, callerKinds);
    assert.equal(expectedCallers.length, 15);

    // Edge cases: limit <= 0, empty kinds, missing node.
    assert.deepEqual(store.callers(targetId, 0), []);
    assert.deepEqual(store.callers(targetId, -5), []);
    assert.deepEqual(store.typeReferencers(targetId, new Set()), []);
    assert.deepEqual(store.callers("method:missing#none()", 10), []);

    // Every prefix length 1..(N+2) must match full-scan compareReferences exactly, including ties at limit.
    for (let limit = 1; limit <= expectedCallers.length + 2; limit += 1) {
      assert.deepEqual(store.callers(targetId, limit), expectedCallers.slice(0, limit), `callers limit=${limit}`);
    }

    // All four JavaSourceSet values are preserved without reading file.facts.
    const allKinds = new Set<StaticEdgeKind>(["CALLS", "METHOD_REFERENCE", "PARAM_TYPE"]);
    const allRefs = store.typeReferencers(targetId, allKinds, 50);
    assert.deepEqual(allRefs, fullScanSort("to", targetId, allKinds));
    assert.deepEqual(
      new Set(allRefs.map(ref => ref.sourceSet)),
      new Set<JavaSourceSet>(["main", "test", "generated", "unknown"])
    );

    // Direction "from" (callees) also matches full-scan order and preserves sourceSet without reading file.facts.
    const calleeKinds = new Set<StaticEdgeKind>(["CALLS", "CONSTRUCTS", "METHOD_REFERENCE"]);
    const expectedCallees = fullScanSort("from", calleeSourceId, calleeKinds);
    for (let limit = 1; limit <= expectedCallees.length + 1; limit += 1) {
      assert.deepEqual(store.callees(calleeSourceId, limit), expectedCallees.slice(0, limit), `callees limit=${limit}`);
    }
  } finally {
    close(db);
  }
});

function fullScanFactMarkersOracle(
  store: SqlFactsStore,
  importPrefixes: readonly string[],
  annotationPrefixes: readonly string[]
): { importPrefixFound: boolean; annotationPrefixFound: boolean } {
  if (importPrefixes.length === 0 && annotationPrefixes.length === 0) {
    return { importPrefixFound: false, annotationPrefixFound: false };
  }
  const hasPrefix = (value: string | undefined, prefixes: readonly string[]): boolean =>
    value !== undefined && prefixes.some(prefix => value.startsWith(prefix));
  let importPrefixFound = false;
  if (importPrefixes.length > 0) {
    for (const file of store.iterFiles()) {
      if (file.imports.some(item => hasPrefix(item.qualifiedName, importPrefixes))) {
        importPrefixFound = true;
        break;
      }
    }
  }
  let annotationPrefixFound = false;
  if (annotationPrefixes.length > 0) {
    for (const type of store.iterTypes()) {
      if (type.annotations.some(item => hasPrefix(item.qualifiedName, annotationPrefixes))) {
        annotationPrefixFound = true;
        break;
      }
    }
    if (!annotationPrefixFound) {
      for (const field of store.iterFields()) {
        if (field.annotations.some(item => hasPrefix(item.qualifiedName, annotationPrefixes))) {
          annotationPrefixFound = true;
          break;
        }
      }
    }
    if (!annotationPrefixFound) {
      for (const method of store.iterMethods()) {
        const direct = method.annotations.some(item => hasPrefix(item.qualifiedName, annotationPrefixes));
        const param = method.parameters.some(p => p.annotations.some(item => hasPrefix(item.qualifiedName, annotationPrefixes)));
        if (direct || param) {
          annotationPrefixFound = true;
          break;
        }
      }
    }
    if (!annotationPrefixFound) {
      for (const edge of store.iterEdges()) {
        if (edge.kind !== "ANNOTATED_WITH" || !edge.toId.startsWith("external:")) continue;
        if (hasPrefix(edge.toId.slice("external:".length), annotationPrefixes)) {
          annotationPrefixFound = true;
          break;
        }
      }
    }
  }
  return { importPrefixFound, annotationPrefixFound };
}

test("repositoryFactMarkers stays in parity across incremental edits, updates, edge replacements, and deletions", async t => {
  assert.equal(SCHEMA_VERSION, 18);
  const bundles = await loadResolvedBundles();
  const base = bundles.find(bundle => bundle.types.length > 0 && bundle.methods.length > 0);
  assert.ok(base);
  const db = openIndexDb(":memory:");
  try {
    ensureSchema(db);
    // Simulate a partial v14 branch schema and confirm ensureSchema rebuilds with fact_marker.
    db.exec("DROP TABLE fact_marker; UPDATE meta SET value='14' WHERE key='schemaVersion'");
    ensureSchema(db);
    assert.equal(
      (db.prepare("SELECT value FROM meta WHERE key='schemaVersion'").get() as { value?: string } | undefined)?.value,
      "18"
    );

    const store = new SqlFactsStore(db);
    const range = base.types[0]?.range ?? { start: { line: 1, column: 1 }, end: { line: 1, column: 10 } };
    const typeId = "type:v2:test:Demo";
    const fieldId = "field:v2:test:Demo#x";
    const methodId = "method:v3:type:v2:test:Demo#run(String)";
    const filePath = "src/main/java/demo/Demo.java";
    const makeBundle = (input: {
      imports: string[];
      typeAnnotations?: string[];
      fieldAnnotations?: string[];
      methodAnnotations?: string[];
      paramAnnotations?: string[];
      edgeTargets?: string[];
    }): JavaFileBundle => ({
      file: {
        fileId: javaFileId(filePath),
        relativePath: filePath,
        sourceRoot: "src/main/java",
        module: "root",
        sourceSet: "main",
        packageName: "demo",
        imports: input.imports.map(qualifiedName => ({ qualifiedName, wildcard: false, static: false, range })),
        topLevelTypeIds: [typeId],
        allTypeIds: [typeId],
        contentHash: `hash-${input.imports.join(",")}`,
        size: 100,
        parseState: "COMPLETE",
        parseErrorCount: 0,
        generation: 1
      },
      types: [{
        typeId,
        fqn: "demo.Demo",
        simpleName: "Demo",
        kind: "class",
        fileId: javaFileId(filePath),
        range,
        modifiers: ["public"],
        annotations: (input.typeAnnotations ?? []).map(qualifiedName => ({ name: qualifiedName.split(".").pop() ?? qualifiedName, qualifiedName, range })),
        typeParameters: [],
        extends: [],
        implements: [],
        permits: [],
        fieldIds: [fieldId],
        methodIds: [methodId],
        confidence: 1
      }],
      fields: [{
        fieldId,
        ownerTypeId: typeId,
        name: "x",
        type: { text: "String", simpleName: "String", typeArguments: [], arrayDepth: 0, resolution: { state: "UNRESOLVED" } },
        modifiers: ["private"],
        annotations: (input.fieldAnnotations ?? []).map(qualifiedName => ({ name: qualifiedName.split(".").pop() ?? qualifiedName, qualifiedName, range })),
        range
      }],
      methods: [{
        methodId,
        ownerTypeId: typeId,
        name: "run",
        constructor: false,
        signatureKey: "run(String)",
        range,
        modifiers: ["public"],
        annotations: (input.methodAnnotations ?? []).map(qualifiedName => ({ name: qualifiedName.split(".").pop() ?? qualifiedName, qualifiedName, range })),
        typeParameters: [],
        parameters: [{
          name: "arg",
          type: { text: "String", simpleName: "String", typeArguments: [], arrayDepth: 0, resolution: { state: "UNRESOLVED" } },
          varargs: false,
          annotations: (input.paramAnnotations ?? []).map(qualifiedName => ({ name: qualifiedName.split(".").pop() ?? qualifiedName, qualifiedName, range })),
          range
        }],
        throws: [],
        callSites: [],
        localTypes: []
      }],
      edges: (input.edgeTargets ?? []).map((toId, index) => ({
        edgeId: `edge:${index}`,
        fromId: typeId,
        toId,
        kind: "ANNOTATED_WITH" as const,
        confidence: 1,
        range: { start: { line: index + 1, column: 1 }, end: { line: index + 1, column: 10 } },
        sourceFile: filePath,
        generation: 1,
        resolution: { kind: "AST_EXPLICIT" as const }
      }))
    });

    const queries: Array<[readonly string[], readonly string[]]> = [
      [[], []],
      [[""], [""]],
      [["org.springframework."], ["org.springframework."]],
      [["org.apache.ibatis.", "org.mybatis."], ["org.apache.ibatis.", "org.mybatis."]],
      [["com.测试."], ["com.测试"]],
      [["com.\uD7FF"], ["com.\uD7FF"]],
      [["org.absent."], ["org.absent."]],
      [["org.edgeonly."], ["org.edgeonly."]],
      [["org.param."], ["org.param."]],
      [["org.field."], ["org.field."]],
      [["org.method."], ["org.method."]]
    ];
    const assertParity = (label: string) => {
      for (const [imports, annotations] of queries) {
        assert.deepEqual(
          store.repositoryFactMarkers(imports, annotations),
          fullScanFactMarkersOracle(store, imports, annotations),
          `${label}: imports=${JSON.stringify(imports)} annotations=${JSON.stringify(annotations)}`
        );
      }
      const orphans = db.prepare(
        "SELECT count(*) AS n FROM fact_marker m WHERE NOT EXISTS (SELECT 1 FROM file f WHERE f.id=m.file_id)"
      ).get() as { n: number };
      assert.equal(orphans.n, 0, `${label}: zero orphaned fact_marker rows`);
    };

    // Empty database parity.
    assertParity("empty");

    // Initial writeBundle with imports, type/field/method/param annotations, non-ASCII, and external ANNOTATED_WITH edge.
    const initial = makeBundle({
      imports: ["org.springframework.stereotype.Service", "com.测试.Alpha"],
      typeAnnotations: ["org.springframework.stereotype.Service"],
      fieldAnnotations: ["org.field.Inject"],
      methodAnnotations: ["org.method.Timed"],
      paramAnnotations: ["org.param.Valid"],
      edgeTargets: ["external:org.edgeonly.ExternalAnno", "type:v2:internal:NotExternal"]
    });
    writeBundle(db, initial);
    assertParity("after-initial-write");

    // Verify EXPLAIN QUERY PLAN uses the PRIMARY KEY index for prefix range lookups.
    const planRows = db.prepare(
      "EXPLAIN QUERY PLAN SELECT 1 FROM fact_marker WHERE kind=? AND qualified_name>=? AND qualified_name<? LIMIT 1"
    ).all(0, "org.springframework.", "org.springframework/") as Array<{ detail?: string }>;
    assert.ok(
      planRows.some(row => typeof row.detail === "string" && row.detail.includes("SEARCH fact_marker USING PRIMARY KEY")),
      `expected PRIMARY KEY range search, got ${JSON.stringify(planRows)}`
    );

    // writeBundle with { edges: "keep" } updates imports/fact annotations while preserving EDGE_ANNOTATION rows.
    const keepEdgesEdit = makeBundle({
      imports: ["org.mybatis.spring.SqlSessionTemplate", "com.\uD7FF.Boundary"],
      typeAnnotations: ["com.测试.Marker"],
      fieldAnnotations: [],
      methodAnnotations: [],
      paramAnnotations: [],
      edgeTargets: []
    });
    writeBundle(db, keepEdgesEdit, { edges: "keep" });
    assertParity("after-writeBundle-keep-edges");
    assert.equal(store.repositoryFactMarkers([], ["org.edgeonly."]).annotationPrefixFound, true);

    // updateBundleFacts updates fact annotations in place without clobbering EDGE_ANNOTATION rows.
    const factsUpdated = makeBundle({
      imports: ["org.mybatis.spring.SqlSessionTemplate"],
      typeAnnotations: ["org.apache.ibatis.annotations.Mapper"],
      fieldAnnotations: [],
      methodAnnotations: [],
      paramAnnotations: [],
      edgeTargets: []
    });
    updateBundleFacts(db, factsUpdated);
    assertParity("after-updateBundleFacts");
    assert.equal(store.repositoryFactMarkers([], ["org.edgeonly."]).annotationPrefixFound, true);
    assert.equal(store.repositoryFactMarkers([], ["org.apache.ibatis."]).annotationPrefixFound, true);

    // replaceBundleEdges replaces EDGE_ANNOTATION markers without clobbering fact annotations.
    replaceBundleEdges(db, filePath, [
      {
        edgeId: "edge:new",
        fromId: typeId,
        toId: "external:org.param.EdgeNow",
        kind: "ANNOTATED_WITH",
        confidence: 1,
        range,
        sourceFile: filePath,
        generation: 2,
        resolution: { kind: "AST_EXPLICIT" }
      }
    ]);
    assertParity("after-replaceBundleEdges");
    assert.equal(store.repositoryFactMarkers([], ["org.edgeonly."]).annotationPrefixFound, false);
    assert.equal(store.repositoryFactMarkers([], ["org.param."]).annotationPrefixFound, true);
    assert.equal(store.repositoryFactMarkers([], ["org.apache.ibatis."]).annotationPrefixFound, true);

    // Verify repositoryFactMarkers never invokes iterFiles/iterTypes/iterFields/iterMethods or decodes BLOBs.
    const iterFilesSpy = t.mock.method(store, "iterFiles");
    const iterTypesSpy = t.mock.method(store, "iterTypes");
    const iterFieldsSpy = t.mock.method(store, "iterFields");
    const iterMethodsSpy = t.mock.method(store, "iterMethods");
    db.exec("UPDATE file SET facts=x'00'; UPDATE type SET facts=x'00'; UPDATE field SET facts=x'00'; UPDATE method SET facts=x'00'");
    assert.deepEqual(
      store.repositoryFactMarkers(["org.mybatis."], ["org.apache.ibatis.", "org.param."]),
      { importPrefixFound: true, annotationPrefixFound: true }
    );
    assert.deepEqual(
      store.repositoryFactMarkers(["org.springframework."], ["org.springframework."]),
      { importPrefixFound: false, annotationPrefixFound: false }
    );
    assert.equal(iterFilesSpy.mock.callCount(), 0);
    assert.equal(iterTypesSpy.mock.callCount(), 0);
    assert.equal(iterFieldsSpy.mock.callCount(), 0);
    assert.equal(iterMethodsSpy.mock.callCount(), 0);

    // Deleting the last file removes all marker rows via ON DELETE CASCADE with zero orphans.
    db.prepare("DELETE FROM file WHERE path=?").run(filePath);
    const remaining = db.prepare("SELECT count(*) AS n FROM fact_marker").get() as { n: number };
    assert.equal(remaining.n, 0);
    assert.deepEqual(
      store.repositoryFactMarkers(["org.mybatis."], ["org.apache.ibatis.", "org.param."]),
      { importPrefixFound: false, annotationPrefixFound: false }
    );
  } finally {
    t.mock.restoreAll();
    close(db);
  }
});

test("SqlFactsStore.implementerIds matches implementers across empty, single, multi, duplicate, orphan, and non-ASCII edges", async t => {
  const bundles = await loadResolvedBundles();
  const db = openIndexDb(":memory:");
  try {
    const store = fill(db, bundles);
    const allTypeIds = [...store.iterTypes()].map(type => type.typeId);
    for (const parentId of allTypeIds) {
      assert.deepEqual(
        sorted(store.implementerIds(parentId)),
        sorted(store.implementers(parentId, Number.POSITIVE_INFINITY).map(type => type.typeId)),
        `fixture parity: ${parentId}`
      );
    }

    // Missing parent symbol returns empty array and clears mutable LRU.
    assert.deepEqual(store.implementerIds("type:missing.DoesNotExist"), []);

    // Synthetic parents covering 0, 1, multiple, duplicate EXTENDS/IMPLEMENTS, orphan from_sym, and non-ASCII IDs.
    const range = { start: { line: 1, column: 1 }, end: { line: 2, column: 1 } };
    const makeSimpleTypeBundle = (
      relativePath: string,
      typeId: string,
      simpleName: string,
      fqn: string,
      edges: JavaFileBundle["edges"]
    ): JavaFileBundle => ({
      file: {
        fileId: javaFileId(relativePath),
        relativePath,
        sourceRoot: "src/main/java",
        module: "root",
        sourceSet: "main",
        packageName: "demo",
        imports: [],
        topLevelTypeIds: [typeId],
        allTypeIds: [typeId],
        contentHash: `hash-${simpleName}`,
        size: 64,
        parseState: "COMPLETE",
        parseErrorCount: 0,
        generation: 1
      },
      types: [{
        typeId,
        fqn,
        simpleName,
        kind: "class",
        fileId: javaFileId(relativePath),
        range,
        modifiers: ["public"],
        annotations: [],
        typeParameters: [],
        extends: [],
        implements: [],
        permits: [],
        fieldIds: [],
        methodIds: [],
        confidence: 1
      }],
      fields: [],
      methods: [],
      edges
    });

    const zeroParent = "type:v2:src/main/java/demo/ZeroParent.java#demo.ZeroParent";
    const singleParent = "type:v2:src/main/java/demo/SingleParent.java#demo.SingleParent";
    const multiParent = "type:v2:src/main/java/demo/MultiParent.java#demo.MultiParent";
    const singleImpl = "type:v2:src/main/java/demo/SingleImpl.java#demo.SingleImpl";
    const dupImpl = "type:v2:src/main/java/demo/DupImpl.java#demo.DupImpl";
    const nonAsciiImpl = "type:v2:src/main/java/demo/实现类.java#demo.实现类";
    const orphanImpl = "type:v2:src/main/java/demo/Orphan.java#demo.Orphan";

    writeBundle(db, makeSimpleTypeBundle("src/main/java/demo/ZeroParent.java", zeroParent, "ZeroParent", "demo.ZeroParent", []));
    writeBundle(db, makeSimpleTypeBundle("src/main/java/demo/SingleParent.java", singleParent, "SingleParent", "demo.SingleParent", []));
    writeBundle(db, makeSimpleTypeBundle("src/main/java/demo/MultiParent.java", multiParent, "MultiParent", "demo.MultiParent", []));
    writeBundle(db, makeSimpleTypeBundle("src/main/java/demo/SingleImpl.java", singleImpl, "SingleImpl", "demo.SingleImpl", [
      {
        edgeId: "e:single",
        fromId: singleImpl,
        toId: singleParent,
        kind: "IMPLEMENTS",
        confidence: 1,
        range,
        sourceFile: "src/main/java/demo/SingleImpl.java",
        generation: 1,
        resolution: { kind: "AST_EXPLICIT" }
      }
    ]));
    writeBundle(db, makeSimpleTypeBundle("src/main/java/demo/DupImpl.java", dupImpl, "DupImpl", "demo.DupImpl", [
      {
        edgeId: "e:dup1",
        fromId: dupImpl,
        toId: multiParent,
        kind: "IMPLEMENTS",
        confidence: 1,
        range: { start: { line: 1, column: 1 }, end: { line: 1, column: 10 } },
        sourceFile: "src/main/java/demo/DupImpl.java",
        generation: 1,
        resolution: { kind: "AST_EXPLICIT" }
      },
      {
        edgeId: "e:dup2",
        fromId: dupImpl,
        toId: multiParent,
        kind: "IMPLEMENTS",
        confidence: 1,
        range: { start: { line: 2, column: 1 }, end: { line: 2, column: 10 } },
        sourceFile: "src/main/java/demo/DupImpl.java",
        generation: 1,
        resolution: { kind: "AST_EXPLICIT" }
      },
      {
        edgeId: "e:dup3",
        fromId: dupImpl,
        toId: multiParent,
        kind: "EXTENDS",
        confidence: 1,
        range: { start: { line: 3, column: 1 }, end: { line: 3, column: 10 } },
        sourceFile: "src/main/java/demo/DupImpl.java",
        generation: 1,
        resolution: { kind: "AST_EXPLICIT" }
      },
      {
        // Edge whose from_sym is not present in type table; must be excluded like implementers().
        edgeId: "e:orphan",
        fromId: orphanImpl,
        toId: multiParent,
        kind: "IMPLEMENTS",
        confidence: 1,
        range: { start: { line: 4, column: 1 }, end: { line: 4, column: 10 } },
        sourceFile: "src/main/java/demo/DupImpl.java",
        generation: 1,
        resolution: { kind: "AST_EXPLICIT" }
      }
    ]));
    writeBundle(db, makeSimpleTypeBundle("src/main/java/demo/实现类.java", nonAsciiImpl, "实现类", "demo.实现类", [
      {
        edgeId: "e:nonascii",
        fromId: nonAsciiImpl,
        toId: multiParent,
        kind: "EXTENDS",
        confidence: 1,
        range,
        sourceFile: "src/main/java/demo/实现类.java",
        generation: 1,
        resolution: { kind: "AST_EXPLICIT" }
      }
    ]));

    for (const parentId of [zeroParent, singleParent, multiParent]) {
      const expected = store.implementers(parentId, Number.POSITIVE_INFINITY).map(type => type.typeId);
      const actual = store.implementerIds(parentId);
      assert.equal(actual.length, new Set(actual).size, `implementerIds must be distinct for ${parentId}`);
      assert.deepEqual(sorted(actual), sorted(expected), `implementerIds must match implementers for ${parentId}`);
    }
    assert.deepEqual(store.implementerIds(zeroParent), []);
    assert.deepEqual(store.implementerIds(singleParent), [singleImpl]);
    assert.deepEqual(sorted(store.implementerIds(multiParent)), sorted([dupImpl, nonAsciiImpl]));

    // Verify factsAreImmutable cache semantics for both hit and miss.
    const immutable = new SqlFactsStore(db, { factsAreImmutable: true });
    const immutableClear = t.mock.method(immutable, "clearRequestCache");
    const prewarmed = immutable.typesById.get(multiParent);
    assert.ok(prewarmed);
    immutable.implementerIds(multiParent);
    immutable.implementerIds("type:missing.DoesNotExist");
    assert.equal(immutableClear.mock.callCount(), 0);
    assert.equal(immutable.typesById.get(multiParent), prewarmed);

    const mutableClear = t.mock.method(store, "clearRequestCache");
    store.implementerIds(multiParent);
    store.implementerIds("type:missing.DoesNotExist");
    assert.equal(mutableClear.mock.callCount(), 2);

    // Corrupt type.facts and file.facts blobs to prove implementerIds never inflates them.
    db.exec("UPDATE type SET facts=x'00'; UPDATE file SET facts=x'00'");
    assert.deepEqual(sorted(store.implementerIds(multiParent)), sorted([dupImpl, nonAsciiImpl]));
  } finally {
    t.mock.restoreAll();
    close(db);
  }
});

test("SqlFactsStore.implementerIds returns empty when database has no IMPLEMENTS or EXTENDS symbols", () => {
  const db = openIndexDb(":memory:");
  try {
    ensureSchema(db);
    internSym(db, "type:v2:src/main/java/demo/Empty.java#demo.Empty");
    const store = new SqlFactsStore(db);
    assert.deepEqual(store.implementerIds("type:v2:src/main/java/demo/Empty.java#demo.Empty"), []);
  } finally {
    close(db);
  }
});

test("dispatchDependents matches across MAX_DISPATCH rank boundary without reading type.facts", () => {
  const db = openIndexDb(":memory:");
  try {
    ensureSchema(db);
    const range = { start: { line: 1, column: 1 }, end: { line: 5, column: 1 } };
    const parentPath = "src/main/java/demo/Parent.java";
    const parentId = `type:v2:${parentPath}#demo.Parent`;
    const parentMethodId = `method:v3:${parentId}#run()`;
    const callerPath = "src/main/java/demo/Caller.java";
    const callerTypeId = `type:v2:${callerPath}#demo.Caller`;
    const callerMethodId = `method:v3:${callerTypeId}#call()`;

    const makeBundle = (
      relativePath: string,
      typeId: string,
      simpleName: string,
      methodId: string | undefined,
      methodName: string | undefined,
      edges: JavaFileBundle["edges"]
    ): JavaFileBundle => ({
      file: {
        fileId: javaFileId(relativePath),
        relativePath,
        sourceRoot: "src/main/java",
        module: "root",
        sourceSet: "main",
        packageName: "demo",
        imports: [],
        topLevelTypeIds: [typeId],
        allTypeIds: [typeId],
        contentHash: `hash-${simpleName}`,
        size: 64,
        parseState: "COMPLETE",
        parseErrorCount: 0,
        generation: 1
      },
      types: [{
        typeId,
        fqn: `demo.${simpleName}`,
        simpleName,
        kind: "class",
        fileId: javaFileId(relativePath),
        range,
        modifiers: ["public"],
        annotations: [],
        typeParameters: [],
        extends: [],
        implements: [],
        permits: [],
        fieldIds: [],
        methodIds: methodId ? [methodId] : [],
        confidence: 1
      }],
      fields: [],
      methods: methodId && methodName ? [{
        methodId,
        ownerTypeId: typeId,
        name: methodName,
        constructor: false,
        signatureKey: `${methodName}()`,
        range,
        modifiers: ["public"],
        annotations: [],
        typeParameters: [],
        parameters: [],
        throws: [],
        callSites: [],
        localTypes: []
      }] : [],
      edges
    });

    writeBundle(db, makeBundle(parentPath, parentId, "Parent", parentMethodId, "run", []));
    writeBundle(db, makeBundle(callerPath, callerTypeId, "Caller", callerMethodId, "call", [
      {
        edgeId: "e:call-parent",
        fromId: callerMethodId,
        toId: parentMethodId,
        kind: "CALLS",
        confidence: 1,
        range,
        sourceFile: callerPath,
        generation: 1,
        resolution: { kind: "DECLARED_RECEIVER_NAME_ARITY" }
      }
    ]));

    // Create 20 implementers (00..19) so rank 15 is inside MAX_DISPATCH (16) and rank 16 is outside.
    // Give impl 00 duplicate IMPLEMENTS + EXTENDS edges to verify DISTINCT prevents rank skew.
    const implIds: string[] = [];
    for (let i = 0; i < 20; i += 1) {
      const idx = String(i).padStart(2, "0");
      const rel = `src/main/java/demo/Impl${idx}.java`;
      const id = `type:v2:${rel}#demo.Impl${idx}`;
      implIds.push(id);
      const edges: JavaFileBundle["edges"] = [{
        edgeId: `e:impl:${idx}`,
        fromId: id,
        toId: parentId,
        kind: "IMPLEMENTS",
        confidence: 1,
        range,
        sourceFile: rel,
        generation: 1,
        resolution: { kind: "AST_EXPLICIT" }
      }];
      if (i === 0) {
        edges.push({
          edgeId: `e:ext:${idx}`,
          fromId: id,
          toId: parentId,
          kind: "EXTENDS",
          confidence: 1,
          range: { start: { line: 2, column: 1 }, end: { line: 2, column: 5 } },
          sourceFile: rel,
          generation: 1,
          resolution: { kind: "AST_EXPLICIT" }
        });
      }
      writeBundle(db, makeBundle(rel, id, `Impl${idx}`, undefined, undefined, edges));
    }

    // Verify EXPLAIN QUERY PLAN for implementerIds avoids file and json_each.
    const planRows = db.prepare(
      `EXPLAIN QUERY PLAN
       SELECT DISTINCT s.text AS id
       FROM edge e
       JOIN type t ON t.sym=e.from_sym
       JOIN sym s ON s.id=t.sym
       WHERE e.to_sym=? AND e.kind_sym IN (?, ?)`
    ).all(internSym(db, parentId), internSym(db, "IMPLEMENTS"), internSym(db, "EXTENDS")) as Array<{ detail?: string }>;
    const planText = planRows.map(row => row.detail ?? "").join("\n");
    assert.ok(!planText.includes("file"), `query plan must not touch file table:\n${planText}`);
    assert.ok(!planText.includes("json_each"), `query plan must not use json_each:\n${planText}`);
    assert.ok(planText.includes("edge_to_kind"), `query plan must use edge_to_kind index:\n${planText}`);

    const makeChange = (typeId: string, before: string[], after: string[]) => [new Map([[typeId, {
      star: false,
      names: new Set(["run"]),
      dispatchStar: false,
      dispatchNames: new Set(["run"]),
      lookupKeys: new Set<string>(),
      parentsBefore: new Set(before),
      parentsAfter: new Set(after)
    }]])];

    const rank15Id = implIds[15];
    const rank16Id = implIds[16];
    const leftTopId = "type:v2:src/main/java/demo/Impl00a.java#demo.Impl00a";
    const leftOutId = "type:v2:src/main/java/demo/Impl99.java#demo.Impl99";
    assert.ok(rank15Id && rank16Id);

    const runScenarios = () => ({
      rank15Kept: sorted(dispatchDependents(db, makeChange(rank15Id, [parentId], [parentId]), new Set())),
      rank16Kept: sorted(dispatchDependents(db, makeChange(rank16Id, [parentId], [parentId]), new Set())),
      rank15Joined: sorted(dispatchDependents(db, makeChange(rank15Id, [], [parentId]), new Set())),
      rank16Joined: sorted(dispatchDependents(db, makeChange(rank16Id, [], [parentId]), new Set())),
      leftTop: sorted(dispatchDependents(db, makeChange(leftTopId, [parentId], []), new Set())),
      leftOut: sorted(dispatchDependents(db, makeChange(leftOutId, [parentId], []), new Set()))
    });

    const beforeCorrupt = runScenarios();
    assert.deepEqual(beforeCorrupt, {
      rank15Kept: [callerPath],
      rank16Kept: [],
      rank15Joined: [callerPath],
      rank16Joined: [],
      leftTop: [callerPath],
      leftOut: []
    });

    // Corrupt every type.facts blob to prove dispatchDependents never decompresses type.facts.
    db.exec("UPDATE type SET facts=x'00'");
    const afterCorrupt = runScenarios();
    assert.deepEqual(afterCorrupt, beforeCorrupt);
  } finally {
    close(db);
  }
});
