import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { realpath, mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { buildStaticEdges, resolveFileRefs } from "../edge-builder.js";
import type { FactsIter, FactsReader } from "../facts-reader.js";

import type { JavaFileBundle, JavaTypeFacts, JavaTypeRef, StaticEdgeKind } from "../index-types.js";
import { parseJavaSourceFile } from "../java-index-file-parse.js";
import { createJavaParserBackend } from "../java-parser-backend.js";
import { myBatisQualifiedId, type MyBatisMapperResourceFacts } from "../mybatis-types.js";
import { extractMyBatisMapperFacts } from "../mybatis-xml-extractor.js";
import { buildTypeRegistryView, JavaNameResolver } from "../name-resolver.js";
import { javaFileId } from "../stable-id.js";
import { DEFAULT_PARSE_TREE_CACHE_OPTIONS, ParseTreeCache } from "../builder/parse-cache.js";
import { close, openIndexDb, type IndexDatabase } from "./driver.js";
import { SqlFactsStore } from "./facts-store.js";
import { ensureSchema } from "./schema.js";
import { updateBundleFacts, writeBundle, writeMyBatisResource } from "./rows.js";

const dirname = path.dirname(fileURLToPath(import.meta.url));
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

function relativePathOfFileId(fileId: string): string {
  return fileId.startsWith("file:") ? fileId.slice("file:".length) : fileId;
}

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

test("repositoryFactMarkers uses indexed markers without decompressing facts blobs and preserves LRU cache", async () => {
  const [sample] = await loadResolvedBundles();
  assert.ok(sample);
  const db = openIndexDb(":memory:");
  try {
    ensureSchema(db);
    const rel = "src/main/java/demo/Preflight.java";
    const fileId = javaFileId(rel);
    const typeId = `type:v2:${rel}#demo.Preflight`;
    const fieldId = `field:v3:${typeId}#dep`;
    const methodId = `method:v3:${typeId}#run(java.lang.String)`;
    const range = { start: { line: 1, column: 1 }, end: { line: 1, column: 12 } };
    const typeRef: JavaTypeRef = {
      text: "String",
      simpleName: "String",
      qualifiedName: "java.lang.String",
      typeArguments: [],
      arrayDepth: 0,
      resolution: { state: "EXTERNAL", qualifiedName: "java.lang.String", strategy: "JAVA_LANG" }
    };
    const buildBundle = (opts: {
      imports: string[];
      typeAnn?: string;
      fieldAnn?: string;
      methodAnn?: string;
      paramAnn?: string;
      externalEdgeAnn?: string;
      generation: number;
    }): JavaFileBundle => ({
      file: {
        ...sample.file,
        fileId,
        relativePath: rel,
        imports: opts.imports.map((qualifiedName, idx) => ({
          qualifiedName,
          wildcard: false,
          static: false,
          range: { start: { line: 2 + idx, column: 1 }, end: { line: 2 + idx, column: 20 } }
        })),
        topLevelTypeIds: [typeId],
        allTypeIds: [typeId],
        generation: opts.generation
      },
      types: [{
        typeId,
        fqn: "demo.Preflight",
        simpleName: "Preflight",
        kind: "class",
        fileId,
        range,
        modifiers: ["public"],
        annotations: opts.typeAnn ? [{ name: "T", qualifiedName: opts.typeAnn, range }] : [],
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
        name: "dep",
        type: typeRef,
        modifiers: ["private"],
        annotations: opts.fieldAnn ? [{ name: "F", qualifiedName: opts.fieldAnn, range }] : [],
        range
      }],
      methods: [{
        methodId,
        ownerTypeId: typeId,
        name: "run",
        constructor: false,
        signatureKey: "run(java.lang.String)",
        range,
        modifiers: ["public"],
        annotations: opts.methodAnn ? [{ name: "M", qualifiedName: opts.methodAnn, range }] : [],
        typeParameters: [],
        returnType: typeRef,
        parameters: [{
          name: "arg",
          type: typeRef,
          varargs: false,
          annotations: opts.paramAnn ? [{ name: "P", qualifiedName: opts.paramAnn, range }] : [],
          range
        }],
        throws: [],
        callSites: [],
        localTypes: []
      }],
      edges: opts.externalEdgeAnn ? [{
        edgeId: "synthetic:annotated",
        fromId: typeId,
        toId: `external:${opts.externalEdgeAnn}`,
        kind: "ANNOTATED_WITH",
        confidence: 1,
        range,
        sourceFile: rel,
        generation: opts.generation,
        resolution: { kind: "AST_EXPLICIT" }
      }] : []
    });

    const store = new SqlFactsStore(db);

    // Empty database returns false even for empty string prefixes.
    assert.deepEqual(store.repositoryFactMarkers([], []), { importPrefixFound: false, annotationPrefixFound: false });
    assert.deepEqual(store.repositoryFactMarkers([""], [""]), { importPrefixFound: false, annotationPrefixFound: false });

    // Write bundle with imports, type/field/method/parameter annotations, non-ASCII, and \uFFFF edge cases.
    writeBundle(db, buildBundle({
      imports: ["org.springframework.stereotype.Service", "pkg.\uFFFFtail", "pkg.😀emoji"],
      typeAnn: "org.springframework.stereotype.Service",
      fieldAnn: "javax.inject.Inject",
      methodAnn: "org.apache.ibatis.annotations.Select",
      paramAnn: "org.apache.ibatis.annotations.Param",
      externalEdgeAnn: "com.external.only.EdgeMarker",
      generation: 1
    }));

    assert.deepEqual(store.repositoryFactMarkers(["org.springframework."], ["org.springframework."]), {
      importPrefixFound: true,
      annotationPrefixFound: true
    });
    assert.deepEqual(store.repositoryFactMarkers(["org.mybatis."], ["javax.inject."]), {
      importPrefixFound: false,
      annotationPrefixFound: true
    });
    assert.deepEqual(store.repositoryFactMarkers([], ["org.apache.ibatis.annotations.Select"]), {
      importPrefixFound: false,
      annotationPrefixFound: true
    });
    assert.deepEqual(store.repositoryFactMarkers([], ["org.apache.ibatis.annotations.Param"]), {
      importPrefixFound: false,
      annotationPrefixFound: true
    });
    // ANNOTATED_WITH external: edge fallback works when no annotation marker matches.
    assert.deepEqual(store.repositoryFactMarkers([], ["com.external.only."]), {
      importPrefixFound: false,
      annotationPrefixFound: true
    });
    // Empty string prefix matches when any marker of that kind exists.
    assert.deepEqual(store.repositoryFactMarkers([""], [""]), {
      importPrefixFound: true,
      annotationPrefixFound: true
    });
    // UTF-16 boundary (\uFFFF) and surrogate pair (non-ASCII) prefixes match accurately.
    assert.deepEqual(store.repositoryFactMarkers(["pkg.\uFFFF"], []), {
      importPrefixFound: true,
      annotationPrefixFound: false
    });
    assert.deepEqual(store.repositoryFactMarkers(["pkg.😀"], []), {
      importPrefixFound: true,
      annotationPrefixFound: false
    });
    assert.deepEqual(store.repositoryFactMarkers(["pkg.\uFFFFnope", "pkg.😎"], []), {
      importPrefixFound: false,
      annotationPrefixFound: false
    });

    // Populate LRU cache, then corrupt facts blobs in SQLite:
    // 1) If repositoryFactMarkers decoded any facts blob, inflateRawSync would throw.
    // 2) If repositoryFactMarkers cleared the LRU cache, reading the cached file/type afterwards would hit the corrupted DB blob and throw.
    const cachedFile = store.filesByPath.get(rel);
    const cachedType = store.typesById.get(typeId);
    assert.ok(cachedFile);
    assert.ok(cachedType);

    db.exec("UPDATE file SET facts=x'00'; UPDATE type SET facts=x'00'; UPDATE field SET facts=x'00'; UPDATE method SET facts=x'00';");

    // Absent prefixes: zero blob decompressions.
    assert.deepEqual(store.repositoryFactMarkers(["org.mybatis."], ["org.mybatis."]), {
      importPrefixFound: false,
      annotationPrefixFound: false
    });
    // Present prefixes: zero blob decompressions.
    assert.deepEqual(store.repositoryFactMarkers(["org.springframework."], ["org.apache.ibatis."]), {
      importPrefixFound: true,
      annotationPrefixFound: true
    });
    // LRU cache entries remain intact (still return the previously cached objects without touching corrupted DB blobs).
    assert.equal(store.filesByPath.get(rel), cachedFile);
    assert.equal(store.typesById.get(typeId), cachedType);

    // Re-write clean bundle via updateBundleFacts and verify updated markers.
    const updated = buildBundle({
      imports: ["java.util.List"],
      typeAnn: "org.mybatis.spring.annotation.MapperScan",
      generation: 2
    });
    assert.equal(updateBundleFacts(db, updated), true);
    assert.deepEqual(store.repositoryFactMarkers(["org.springframework."], ["org.springframework."]), {
      importPrefixFound: false,
      annotationPrefixFound: false
    });
    assert.deepEqual(store.repositoryFactMarkers(["java.util."], ["org.mybatis."]), {
      importPrefixFound: true,
      annotationPrefixFound: true
    });

    // Deleting the file cascades marker removal so prefixes no longer match.
    db.prepare("DELETE FROM file WHERE path=?").run(rel);
    assert.deepEqual(store.repositoryFactMarkers(["java.util."], ["org.mybatis.", "com.external.only."]), {
      importPrefixFound: false,
      annotationPrefixFound: false
    });
  } finally {
    close(db);
  }
});
