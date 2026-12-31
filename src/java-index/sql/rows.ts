import { deflateRawSync, inflateRawSync } from "node:zlib";
import type { SQLOutputValue } from "node:sqlite";
import type {
  JavaAnnotationFact,
  JavaCallSiteFact,
  JavaFieldFacts,
  JavaFileBundle,
  JavaFileFacts,
  JavaMethodFacts,
  JavaSourceSet,
  JavaTypeFacts,
  JavaTypeParameterFact,
  JavaTypeRef,
  SourceRange,
  StaticEdge,
  StaticEdgeKind,
  StaticEdgeResolutionKind,
  TypeResolutionStrategy
} from "../index-types.js";
import type { MyBatisMapperResourceFacts } from "../mybatis-types.js";
import { javaEdgeId } from "../stable-id.js";
import { repositoryEntityNames } from "../../java-knowledge/persistence-edge-builder.js";
import { BoundedCache } from "./bounded-cache.js";
import { onRollback, prepareCached, runInWriteTx, toSafeInt, type IndexDatabase } from "./driver.js";
import { FACT_MARKER_KIND, type FactMarkerKind } from "./schema.js";
import { internSym, internSymNullable, rememberSyms, symId } from "./sym.js";

export type FileRow = {
  path: string;
  contentHash: string;
  size: number | null;
  sourceRoot: string | null;
  module: string | null;
  sourceSet: JavaSourceSet;
  packageName: string | null;
  parseState: string | null;
  generation: number;
  facts: JavaFileFacts;
};

export type TypeRow = {
  typeId: string;
  fqn: string | null;
  simpleName: string;
  kind: string;
  ownerTypeId: string | null;
  facts: JavaTypeFacts;
};

export type FieldRow = {
  fieldId: string;
  ownerTypeId: string;
  name: string;
  facts: JavaFieldFacts;
};

export type MethodRow = {
  methodId: string;
  ownerTypeId: string;
  name: string;
  isCtor: number;
  arity: number;
  facts: JavaMethodFacts;
};

export type MyBatisRow = {
  path: string;
  namespace: string | null;
  contentHash: string | null;
  facts: MyBatisMapperResourceFacts;
};

export const STATIC_EDGE_SELECT = `SELECT e.sl AS sl, e.sc AS sc, e.el AS el, e.ec AS ec, e.confidence AS confidence,
  e.generation AS generation, ks.text AS kind, fs.text AS fromId, ts.text AS toId, rs.text AS resKind,
  ss.text AS resStrategy, f.path AS sourceFile, f.path AS path, f.module AS module
  FROM edge e
  JOIN file f ON f.id=e.file_id
  JOIN sym ks ON ks.id=e.kind_sym
  JOIN sym fs ON fs.id=e.from_sym
  JOIN sym ts ON ts.id=e.to_sym
  JOIN sym rs ON rs.id=e.res_kind_sym
  LEFT JOIN sym ss ON ss.id=e.res_strategy_sym`;

export function encodeFacts(value: unknown): Buffer {
  return deflateRawSync(Buffer.from(JSON.stringify(value), "utf8"));
}

export function decodeFacts<T>(value: SQLOutputValue): T {
  if (!(value instanceof Uint8Array)) throw new Error("expected facts blob");
  if (!decoded) return JSON.parse(inflateRawSync(value).toString("utf8")) as T;
  const key = Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString("latin1");
  const hit = decoded.get(key);
  if (hit !== undefined) return hit as T;
  const facts = JSON.parse(inflateRawSync(value).toString("utf8")) as T;
  decoded.set(key, facts);
  return facts;
}

// While any bundle memo is held, equal blobs decode once: a decoded value is a
// function of its bytes alone, so nothing invalidates it, on any connection.
// The same rows are decoded by every stage of a delta (snapshot, resolution,
// edges, graph); callers already share decoded facts as immutable.
const DECODED_LIMIT = 32_768;
let decoded: BoundedCache<string, unknown> | undefined;
let decodeScopes = 0;

function asRowId(value: number | bigint): number {
  if (typeof value === "bigint" && value > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error(`unsafe rowid ${value}`);
  const rowId = typeof value === "bigint" ? Number(value) : value;
  if (!Number.isSafeInteger(rowId) || rowId <= 0) throw new Error(`invalid rowid ${String(value)}`);
  return rowId;
}

function rangeColumns(range: SourceRange | undefined): [number, number, number, number] {
  if (!range) return [-1, -1, -1, -1];
  return [range.start.line, range.start.column, range.end.line, range.end.column];
}

export function staticEdgeFromSqlRow(row: Record<string, SQLOutputValue>): StaticEdge {
  const sl = toSafeInt(row.sl);
  const sc = toSafeInt(row.sc);
  const el = toSafeInt(row.el);
  const ec = toSafeInt(row.ec);
  const range = sl === -1 && sc === -1 && el === -1 && ec === -1
    ? undefined
    : { start: { line: sl, column: sc }, end: { line: el, column: ec } };
  const kind = String(row.kind);
  const fromId = String(row.fromId);
  const toId = String(row.toId);
  const resStrategy = typeof row.resStrategy === "string" ? row.resStrategy : undefined;
  return {
    edgeId: javaEdgeId({ kind, fromId, toId, range }),
    fromId,
    toId,
    kind: kind as StaticEdgeKind,
    confidence: Number(row.confidence),
    ...(range ? { range } : {}),
    sourceFile: String(row.sourceFile),
    generation: toSafeInt(row.generation),
    resolution: {
      kind: String(row.resKind) as StaticEdgeResolutionKind,
      ...(resStrategy ? { typeStrategy: resStrategy as TypeResolutionStrategy } : {})
    }
  };
}

function insertOrTakeoverStaticEdge(
  db: IndexDatabase,
  fileId: number,
  entry: { edge: StaticEdge; key: [number, number, number, number, number, number, number]; resKind: number; resStrategy: number | null }
): boolean {
  const { edge, key, resKind, resStrategy } = entry;
  const inserted = prepareCached(
    db,
    `INSERT OR IGNORE INTO edge(kind_sym, from_sym, to_sym, file_id, sl, sc, el, ec, confidence, res_kind_sym, res_strategy_sym, generation)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    key[0], key[1], key[2], fileId, key[3], key[4], key[5], key[6],
    edge.confidence, resKind, resStrategy, edge.generation
  );
  if (Number(inserted.changes) > 0) return true;
  // Conflict on UNIQUE(kind_sym, from_sym, to_sym, sl, sc, el, ec):
  // another file may hold this row (duplicate FQNs), so drop its kept bundle before takeover.
  const holder = forgetEdgeHolder(db, key, fileId);
  prepareCached(
    db,
    `INSERT INTO edge(kind_sym, from_sym, to_sym, file_id, sl, sc, el, ec, confidence, res_kind_sym, res_strategy_sym, generation)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(kind_sym, from_sym, to_sym, sl, sc, el, ec) DO UPDATE SET
       file_id=excluded.file_id, confidence=excluded.confidence, res_kind_sym=excluded.res_kind_sym,
       res_strategy_sym=excluded.res_strategy_sym, generation=excluded.generation`
  ).run(
    key[0], key[1], key[2], fileId, key[3], key[4], key[5], key[6],
    edge.confidence, resKind, resStrategy, edge.generation
  );
  if (holder && edge.kind === "ANNOTATED_WITH" && edge.toId.startsWith("external:")) {
    // Several declarations in the previous file can contribute the same marker.
    prepareCached(db, `DELETE FROM fact_marker WHERE kind=? AND qualified_name=?
      AND file_id=(SELECT id FROM file WHERE path=?)
      AND NOT EXISTS (SELECT 1 FROM edge e WHERE e.file_id=fact_marker.file_id AND e.kind_sym=? AND e.to_sym=?)`
    ).run(FACT_MARKER_KIND.EDGE_ANNOTATION, edge.toId.slice("external:".length), holder, key[0], key[2]);
  }
  return false;
}

export function fileRow(bundle: JavaFileBundle): FileRow {
  const file = bundle.file;
  return {
    path: file.relativePath,
    contentHash: file.contentHash,
    size: file.size,
    sourceRoot: file.sourceRoot,
    module: file.module,
    sourceSet: file.sourceSet,
    packageName: file.packageName,
    parseState: file.parseState,
    generation: file.generation,
    facts: file
  };
}

export function typeRows(bundle: JavaFileBundle): TypeRow[] {
  return bundle.types.map(type => ({
    typeId: type.typeId,
    fqn: type.fqn ?? null,
    simpleName: type.simpleName,
    kind: type.kind,
    ownerTypeId: type.enclosingTypeId ?? null,
    facts: type
  }));
}

export function fieldRows(bundle: JavaFileBundle): FieldRow[] {
  return bundle.fields.map(field => ({
    fieldId: field.fieldId,
    ownerTypeId: field.ownerTypeId,
    name: field.name,
    facts: field
  }));
}

export function methodRows(bundle: JavaFileBundle): MethodRow[] {
  return bundle.methods.map(method => ({
    methodId: method.methodId,
    ownerTypeId: method.ownerTypeId,
    name: method.name,
    isCtor: method.constructor ? 1 : 0,
    arity: method.parameters.length,
    facts: method
  }));
}

export function myBatisRow(resource: MyBatisMapperResourceFacts): MyBatisRow {
  return {
    path: resource.relativePath,
    namespace: resource.namespace,
    contentHash: resource.contentHash,
    facts: resource
  };
}

export type WriteBundleOptions = {
  /** "keep" leaves an existing file's static edges for the resolve stage, which
   *  replaces them in the same transaction (replaceBundleEdges); the parser
   *  emits none, so writing the bundle's edges would delete and re-add them. */
  edges?: "replace" | "keep";
};

/**
 * Writes one parsed file. A file already indexed keeps its row id, so its
 * members, type-reference names and edges are reconciled row by row instead
 * of being cascade-deleted and re-inserted; unchanged rows are not written.
 */
export function writeBundle(db: IndexDatabase, bundle: JavaFileBundle, options: WriteBundleOptions = {}): number {
  bundle = uniqueMemberRows(bundle);
  const memo = memos.get(db);
  const previous = memo?.bundles.peek(bundle.file.relativePath);
  forgetBundle(db, bundle);
  return runInWriteTx(db, () => {
    const row = fileRow(bundle);
    const existing = prepareCached(db, "SELECT id FROM file WHERE path=?").get(row.path) as { id: number | bigint } | undefined;
    let id: number;
    const encodedFacts = encodeFacts(row.facts);
    if (existing) {
      id = asRowId(existing.id);
      prepareCached(
        db,
        `UPDATE file SET content_hash=?, size=?, source_root=?, module=?, source_set=?, package=?, parse_state=?, generation=?, facts=?
         WHERE id=? AND (content_hash IS NOT ? OR size IS NOT ? OR source_root IS NOT ? OR module IS NOT ? OR source_set IS NOT ? OR package IS NOT ?
           OR parse_state IS NOT ? OR facts IS NOT ?)`
      ).run(
        row.contentHash, row.size, row.sourceRoot, row.module, row.sourceSet, row.packageName, row.parseState, row.generation, encodedFacts,
        id, row.contentHash, row.size, row.sourceRoot, row.module, row.sourceSet, row.packageName, row.parseState, encodedFacts
      );
    } else {
      id = asRowId(prepareCached(
        db,
        `INSERT INTO file(path, path_order, content_hash, size, source_root, module, source_set, package, parse_state, generation, facts)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        // UTF-16BE bytes let SQLite compare paths in JavaScript UTF-16 code unit order.
        row.path, Buffer.from(row.path, "utf16le").swap16(), row.contentHash, row.size, row.sourceRoot,
        row.module, row.sourceSet, row.packageName, row.parseState, row.generation, encodedFacts
      ).lastInsertRowid);
    }
    if (existing) {
      // A rewrite mostly re-interns the ids and names its rows already hold.
      for (const sql of ["SELECT s.text AS text, s.id AS id FROM type m JOIN sym s ON s.id=m.sym WHERE m.file_id=?",
        "SELECT s.text AS text, s.id AS id FROM field m JOIN sym s ON s.id=m.sym WHERE m.file_id=?",
        "SELECT s.text AS text, s.id AS id FROM method m JOIN sym s ON s.id=m.sym WHERE m.file_id=?",
        "SELECT s.text AS text, s.id AS id FROM type_ref_name r JOIN sym s ON s.id=r.name_sym WHERE r.file_id=?"]) {
        rememberSyms(db, prepareCached(db, sql).all(id) as Array<{ text: unknown; id: unknown }>);
      }
    }
    const types = typeRows(bundle).map(type => ({ ...type, sym: internSym(db, type.typeId) }));
    const fields = fieldRows(bundle).map(field => ({ ...field, sym: internSym(db, field.fieldId) }));
    const methods = methodRows(bundle).map(method => ({ ...method, sym: internSym(db, method.methodId) }));
    if (existing) {
      dropMissingMembers(db, "type", id, types.map(type => type.sym));
      dropMissingMembers(db, "field", id, fields.map(field => field.sym));
      dropMissingMembers(db, "method", id, methods.map(method => method.sym));
    }
    const insertType = prepareCached(
      db,
      `INSERT INTO type(sym, file_id, fqn, simple_name, kind, owner_sym, facts)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(sym) DO UPDATE SET
         file_id=excluded.file_id, fqn=excluded.fqn, simple_name=excluded.simple_name,
         kind=excluded.kind, owner_sym=excluded.owner_sym, facts=excluded.facts
       WHERE type.file_id IS NOT excluded.file_id OR type.fqn IS NOT excluded.fqn OR type.simple_name IS NOT excluded.simple_name
         OR type.kind IS NOT excluded.kind OR type.owner_sym IS NOT excluded.owner_sym OR type.facts IS NOT excluded.facts`
    );
    for (const type of types) {
      insertType.run(type.sym, id, type.fqn, type.simpleName, type.kind, internSymNullable(db, type.ownerTypeId), encodeFacts(type.facts));
    }
    const insertField = prepareCached(
      db,
      `INSERT INTO field(sym, owner_sym, file_id, name, facts) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(sym) DO UPDATE SET
         owner_sym=excluded.owner_sym, file_id=excluded.file_id, name=excluded.name, facts=excluded.facts
       WHERE field.owner_sym IS NOT excluded.owner_sym OR field.file_id IS NOT excluded.file_id
         OR field.name IS NOT excluded.name OR field.facts IS NOT excluded.facts`
    );
    for (const field of fields) {
      insertField.run(field.sym, internSym(db, field.ownerTypeId), id, field.name, encodeFacts(field.facts));
    }
    const insertMethod = prepareCached(
      db,
      `INSERT INTO method(sym, owner_sym, file_id, name, is_ctor, arity, facts)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(sym) DO UPDATE SET
         owner_sym=excluded.owner_sym, file_id=excluded.file_id, name=excluded.name,
         is_ctor=excluded.is_ctor, arity=excluded.arity, facts=excluded.facts
       WHERE method.owner_sym IS NOT excluded.owner_sym OR method.file_id IS NOT excluded.file_id OR method.name IS NOT excluded.name
         OR method.is_ctor IS NOT excluded.is_ctor OR method.arity IS NOT excluded.arity OR method.facts IS NOT excluded.facts`
    );
    for (const method of methods) {
      insertMethod.run(method.sym, internSym(db, method.ownerTypeId), id, method.name, method.isCtor, method.arity, encodeFacts(method.facts));
    }
    const synced = existing && options.edges === "keep"
      ? undefined
      : syncStaticEdges(db, id, bundle.edges, existing !== undefined);
    syncTypeRefNames(db, id, bundle, existing !== undefined, existing !== undefined && options.edges === "keep");
    syncBundleFactMarkers(db, id, bundle, existing !== undefined);
    if (memo) {
      const edges = synced ? memoEdges(db, id, row.path, bundle.edges, synced, previous) : previous?.edges;
      if (edges) setMemoBundle(memo, row.path, cachedBundleFrom(bundle, edges));
    }
    return id;
  });
}

function dropMissingMembers(db: IndexDatabase, table: "type" | "field" | "method", fileId: number, keep: readonly number[]): void {
  const wanted = new Set(keep);
  const drop = prepareCached(db, `DELETE FROM ${table} WHERE sym=?`);
  for (const stored of prepareCached(db, `SELECT sym FROM ${table} WHERE file_id=?`).all(fileId) as Array<{ sym: number }>) {
    if (!wanted.has(Number(stored.sym))) drop.run(stored.sym);
  }
}

type EdgeSync = { changed: boolean; allInserted: boolean };

/**
 * Makes one file's static edges exactly `edges`. An edge keeps its row while
 * its kind and endpoints are unchanged: a shifted range moves the row, only a
 * changed resolution rewrites it, and a rewrite alone (same facts, new
 * generation) writes nothing.
 */
function syncStaticEdges(db: IndexDatabase, fileId: number, edges: readonly StaticEdge[], existed: boolean): EdgeSync {
  let changed = false;
  const stale = new Map<string, { id: number; confidence: number; resKind: number; resStrategy: number | null }>();
  if (existed) {
    for (const row of prepareCached(
      db,
      `SELECT e.id AS id, kind_sym, from_sym, to_sym, sl, sc, el, ec, confidence, res_kind_sym, res_strategy_sym, fs.text AS from_text, ts.text AS to_text
       FROM edge e JOIN sym fs ON fs.id=e.from_sym JOIN sym ts ON ts.id=e.to_sym WHERE e.file_id=?`
    ).all(fileId) as Array<Record<string, number | string | null>>) {
      // The new edge set mostly repeats these endpoints.
      rememberSyms(db, [{ text: row.from_text, id: row.from_sym }, { text: row.to_text, id: row.to_sym }]);
      stale.set([row.kind_sym, row.from_sym, row.to_sym, row.sl, row.sc, row.el, row.ec].join(":"), {
        id: Number(row.id), confidence: Number(row.confidence), resKind: Number(row.res_kind_sym),
        resStrategy: row.res_strategy_sym == null ? null : Number(row.res_strategy_sym)
      });
    }
  }
  let allInserted = stale.size === 0;
  const update = prepareCached(db, "UPDATE edge SET confidence=?, res_kind_sym=?, res_strategy_sym=?, generation=? WHERE id=?");
  const unmatched: Array<{ edge: StaticEdge; key: [number, number, number, number, number, number, number]; resKind: number; resStrategy: number | null }> = [];
  for (const edge of edges) {
    const [sl, sc, el, ec] = rangeColumns(edge.range);
    const kindSym = internSym(db, edge.kind);
    const fromSym = internSym(db, edge.fromId);
    const toSym = internSym(db, edge.toId);
    const resKind = internSym(db, edge.resolution.kind);
    const resStrategy = internSymNullable(db, edge.resolution.typeStrategy);
    const key = [kindSym, fromSym, toSym, sl, sc, el, ec].join(":");
    const old = stale.get(key);
    if (old) {
      stale.delete(key);
      if (old.confidence !== edge.confidence || old.resKind !== resKind || old.resStrategy !== resStrategy) {
        update.run(edge.confidence, resKind, resStrategy, edge.generation, old.id);
        changed = true;
      }
      continue;
    }
    unmatched.push({ edge, key: [kindSym, fromSym, toSym, sl, sc, el, ec], resKind, resStrategy });
  }
  // An edit above an edge only shifts its range: the row keeps its id, so the endpoint and file
  // indexes are left alone and only the range index moves. Pairs keep both sides' order.
  const movable = new Map<string, { ids: number[]; next: number }>();
  for (const [key, old] of stale) {
    const loose = key.split(":", 3).join(":");
    const group = movable.get(loose);
    if (group) group.ids.push(old.id);
    else movable.set(loose, { ids: [old.id], next: 0 });
  }
  const taken = prepareCached(db, "SELECT 1 AS hit FROM edge WHERE kind_sym=? AND from_sym=? AND to_sym=? AND sl=? AND sc=? AND el=? AND ec=?");
  const move = prepareCached(db, "UPDATE edge SET sl=?, sc=?, el=?, ec=?, confidence=?, res_kind_sym=?, res_strategy_sym=?, generation=? WHERE id=?");
  const moved = new Set<number>();
  for (const entry of unmatched) {
    const { edge, key, resKind, resStrategy } = entry;
    const group = movable.get(key.slice(0, 3).join(":"));
    // The range is free unless another file holds it (duplicate FQNs) or a duplicate edge here took it: then upsert as before.
    if (group && group.next < group.ids.length && !taken.get(...key)) {
      const id = group.ids[group.next++]!;
      move.run(key[3], key[4], key[5], key[6], edge.confidence, resKind, resStrategy, edge.generation, id);
      moved.add(id);
      changed = true;
      continue;
    }
    if (!insertOrTakeoverStaticEdge(db, fileId, entry)) allInserted = false;
    changed = true;
  }
  for (const [key, old] of [...stale]) if (moved.has(old.id)) stale.delete(key);
  const drop = prepareCached(db, "DELETE FROM edge WHERE id=?");
  for (const old of stale.values()) drop.run(old.id);
  const edgeMarkersChanged = syncFileFactMarkers(
    db,
    fileId,
    FACT_MARKER_KIND.EDGE_ANNOTATION,
    collectEdgeAnnotationMarkers(edges),
    existed
  );
  return { changed: changed || stale.size > 0 || edgeMarkersChanged, allInserted };
}

function forgetEdgeHolder(db: IndexDatabase, key: readonly (number | null)[], fileId: number): string | undefined {
  const holder = prepareCached(db,
    "SELECT f.path AS path FROM edge e JOIN file f ON f.id=e.file_id WHERE e.kind_sym=? AND e.from_sym=? AND e.to_sym=? AND e.sl IS ? AND e.sc IS ? AND e.el IS ? AND e.ec IS ? AND e.file_id<>?"
  ).get(...key, fileId) as { path: string } | undefined;
  if (!holder) return;
  const memo = memos.get(db);
  if (memo) deleteMemoBundle(memo, holder.path);
  return holder.path;
}

/** Records that a resource XML (mapper or not) with this content was examined. Its stat lives in the workspace store. */
export function recordResourceScan(db: IndexDatabase, relativePath: string, contentHash: string): void {
  prepareCached(
    db,
    `INSERT INTO resource_scan(path, content_hash) VALUES (?, ?)
     ON CONFLICT(path) DO UPDATE SET content_hash=excluded.content_hash WHERE content_hash<>excluded.content_hash`
  ).run(relativePath, contentHash);
}

export function deleteResourceScan(db: IndexDatabase, relativePath: string): void {
  prepareCached(db, "DELETE FROM resource_scan WHERE path=?").run(relativePath);
}

const REF_IDENTIFIER = /[$\p{ID_Start}_][$\p{ID_Continue}_]*/gu;
const DOTTED_IDENTIFIER = /[$\p{ID_Start}_][$\p{ID_Continue}_]*(?:\.[$\p{ID_Start}_][$\p{ID_Continue}_]*)+/gu;

type TypeRefNameFlags = { repoWide: boolean; ctor: boolean };

function isRepoWideTypeRefResolution(resolution: JavaTypeRef["resolution"]): boolean {
  return resolution.state === "AMBIGUOUS"
    || resolution.state === "UNRESOLVED"
    || resolution.state === "TYPE_VARIABLE"
    || (resolution.state === "RESOLVED_REPO" && resolution.strategy === "REPO_UNIQUE_SIMPLE_NAME");
}

function collectTypeRefNameEntries(bundle: JavaFileBundle): Map<string, TypeRefNameFlags> {
  const entries = new Map<string, TypeRefNameFlags>();
  const touch = (name: string, repoWide: boolean, ctor: boolean): void => {
    const existing = entries.get(name);
    if (existing) {
      if (repoWide) existing.repoWide = true;
      if (ctor) existing.ctor = true;
      return;
    }
    entries.set(name, { repoWide, ctor });
  };
  const addText = (text: string | undefined): void => {
    if (!text) return;
    // Case-sensitive, as Java names are: a `scope` receiver is not type `Scope`.
    for (const match of text.matchAll(REF_IDENTIFIER)) touch(match[0], false, false);
  };
  const visitTypeRef = (ref: JavaTypeRef): void => {
    addText(ref.text);
    addText(ref.simpleName);
    if (ref.simpleName.length > 0 && isRepoWideTypeRefResolution(ref.resolution)) {
      touch(ref.simpleName, true, false);
    }
    for (const arg of ref.typeArguments) visitTypeRef(arg);
  };
  const visitTypeParams = (params: readonly JavaTypeParameterFact[]): void => {
    for (const param of params) {
      for (const bound of param.bounds) visitTypeRef(bound);
    }
  };
  const visitAnnotations = (annotations: readonly JavaAnnotationFact[]): void => {
    for (const annotation of annotations) {
      addText(annotation.name);
      if (annotation.qualifiedName === undefined && annotation.name.length > 0) {
        touch(annotation.name, true, false);
      }
    }
  };
  const visitCallSite = (site: JavaCallSiteFact): void => {
    addText(site.receiverText);
    // `new N()` binds N from its text when edges are built.
    if (site.kind === "CONSTRUCTOR_INVOCATION" && site.name.length > 0) {
      addText(site.name);
      touch(site.name, false, true);
    }
    if (site.receiverDeclaredType) visitTypeRef(site.receiverDeclaredType);
    for (const hint of site.argumentTypeHints) visitTypeRef(hint);
  };

  for (const entry of bundle.file.imports) addText(entry.qualifiedName);
  for (const type of bundle.types) {
    visitAnnotations(type.annotations);
    visitTypeParams(type.typeParameters);
    for (const ref of type.extends) visitTypeRef(ref);
    for (const ref of type.implements) visitTypeRef(ref);
    for (const ref of type.permits) visitTypeRef(ref);
  }
  for (const field of bundle.fields) {
    visitAnnotations(field.annotations);
    visitTypeRef(field.type);
  }
  for (const method of bundle.methods) {
    visitAnnotations(method.annotations);
    visitTypeParams(method.typeParameters);
    if (method.returnType) visitTypeRef(method.returnType);
    for (const parameter of method.parameters) {
      visitAnnotations(parameter.annotations);
      visitTypeRef(parameter.type);
    }
    for (const ref of method.throws) visitTypeRef(ref);
    for (const ref of method.localTypes) visitTypeRef(ref);
    for (const site of method.callSites) visitCallSite(site);
  }
  for (const name of repositoryEntityNames(bundle)) {
    if (name.length > 0) touch(name, true, false);
  }
  return entries;
}

/**
 * Identifiers a file uses where a type name can appear: every
 * type reference (text, simple and qualified name, type arguments), import,
 * call receiver text and annotation name. Over-approximate on purpose: the
 * set only decides which files an incremental refresh re-resolves.
 */
export function typeReferenceNames(bundle: JavaFileBundle): string[] {
  return [...collectTypeRefNameEntries(bundle).keys()].sort();
}

function syncTypeRefNames(
  db: IndexDatabase,
  fileId: number,
  bundle: JavaFileBundle,
  existed: boolean,
  preserveExistingFlags = false
): boolean {
  let changed = false;
  const wanted = new Map<number, { repoWide: number; ctor: number }>();
  for (const [name, flags] of collectTypeRefNameEntries(bundle)) {
    wanted.set(internSym(db, name), { repoWide: flags.repoWide ? 1 : 0, ctor: flags.ctor ? 1 : 0 });
  }
  if (existed) {
    const deleteRefName = prepareCached(db, "DELETE FROM type_ref_name WHERE name_sym=? AND file_id=?");
    const updateRefName = prepareCached(db, "UPDATE type_ref_name SET repo_wide=?, ctor=? WHERE name_sym=? AND file_id=?");
    const stored = prepareCached(
      db,
      "SELECT name_sym AS sym, repo_wide AS repoWide, ctor AS ctor FROM type_ref_name WHERE file_id=?"
    ).all(fileId) as Array<{ sym: SQLOutputValue; repoWide: SQLOutputValue; ctor: SQLOutputValue }>;
    for (const row of stored) {
      const sym = toSafeInt(row.sym);
      const next = wanted.get(sym);
      if (!next) {
        deleteRefName.run(sym, fileId);
        changed = true;
        continue;
      }
      wanted.delete(sym);
      if (!preserveExistingFlags && (toSafeInt(row.repoWide) !== next.repoWide || toSafeInt(row.ctor) !== next.ctor)) {
        updateRefName.run(next.repoWide, next.ctor, sym, fileId);
        changed = true;
      }
    }
  }
  if (wanted.size === 0) return changed;
  const insertRefName = prepareCached(
    db,
    `INSERT INTO type_ref_name(name_sym, file_id, repo_wide, ctor) VALUES (?, ?, ?, ?)
     ON CONFLICT(name_sym, file_id) DO UPDATE SET repo_wide=excluded.repo_wide, ctor=excluded.ctor
     WHERE type_ref_name.repo_wide<>excluded.repo_wide OR type_ref_name.ctor<>excluded.ctor`
  );
  for (const [sym, flags] of wanted) {
    if (Number(insertRefName.run(sym, fileId, flags.repoWide, flags.ctor).changes) > 0) changed = true;
  }
  return changed;
}

function fileIdByPath(db: IndexDatabase, path: string): number {
  const row = prepareCached(db, "SELECT id FROM file WHERE path=?").get(path);
  if (!row) throw new Error(`file not found: ${path}`);
  return asRowId(row.id as number | bigint);
}

/** Rewrites one file's facts in place; true when any row changed. */
export function updateBundleFacts(db: IndexDatabase, bundle: JavaFileBundle): boolean {
  bundle = uniqueMemberRows(bundle);
  const memo = memos.get(db);
  const previous = memo?.bundles.peek(bundle.file.relativePath);
  forgetBundle(db, bundle);
  return runInWriteTx(db, () => {
    const id = fileIdByPath(db, bundle.file.relativePath);
    const row = fileRow(bundle);
    // A dependent whose resolution did not change re-encodes the same bytes;
    // the guards keep such a refresh from writing any page.
    const facts = encodeFacts(row.facts);
    let changes = 0;
    const count = (result: { changes: number | bigint }) => { changes += Number(result.changes); };
    count(prepareCached(db, "UPDATE file SET facts=?, source_set=?, parse_state=?, generation=? WHERE id=? AND (facts IS NOT ? OR source_set IS NOT ? OR parse_state IS NOT ?)").run(
      facts,
      row.sourceSet,
      row.parseState,
      row.generation,
      id,
      facts,
      row.sourceSet,
      row.parseState
    ));
    const updateType = prepareCached(db, "UPDATE type SET facts=?, fqn=? WHERE sym=? AND (facts IS NOT ? OR fqn IS NOT ?)");
    for (const type of typeRows(bundle)) {
      const blob = encodeFacts(type.facts);
      count(updateType.run(blob, type.fqn, internSym(db, type.typeId), blob, type.fqn));
    }
    const updateField = prepareCached(db, "UPDATE field SET facts=? WHERE sym=? AND facts IS NOT ?");
    for (const field of fieldRows(bundle)) {
      const blob = encodeFacts(field.facts);
      count(updateField.run(blob, internSym(db, field.fieldId), blob));
    }
    const updateMethod = prepareCached(db, "UPDATE method SET facts=?, arity=? WHERE sym=? AND (facts IS NOT ? OR arity IS NOT ?)");
    for (const method of methodRows(bundle)) {
      const blob = encodeFacts(method.facts);
      count(updateMethod.run(blob, method.arity, internSym(db, method.methodId), blob, method.arity));
    }
    const refNamesChanged = syncTypeRefNames(db, id, bundle, true);
    const markersChanged = syncBundleFactMarkers(db, id, bundle, true);
    if (memo) {
      if (previous) {
        setMemoBundle(memo, row.path, cachedBundleFrom(bundle, previous.edges));
      } else if (bundle.edges.length === 0) {
        const hasEdges = prepareCached(db, "SELECT 1 FROM edge WHERE file_id=? LIMIT 1").get(id) !== undefined;
        if (!hasEdges) setMemoBundle(memo, row.path, cachedBundleFrom(bundle, []));
      }
    }
    return changes > 0 || refNamesChanged || markersChanged;
  });
}

function addAnnotationMarkers(
  annotationsTarget: Set<string>,
  qualifiedRefsTarget: Set<string>,
  annotations: readonly JavaAnnotationFact[] | undefined
): void {
  if (!annotations) return;
  for (const item of annotations) {
    if (typeof item.qualifiedName === "string") {
      annotationsTarget.add(item.qualifiedName);
    } else if (item.name.includes(".")) {
      qualifiedRefsTarget.add(item.name);
    }
  }
}

function addDottedText(target: Set<string>, text: string | undefined): void {
  if (!text || !text.includes(".")) return;
  for (const match of text.matchAll(DOTTED_IDENTIFIER)) target.add(match[0]);
}

function addQualifiedTypeRefMarkers(target: Set<string>, ref: JavaTypeRef): void {
  addDottedText(target, ref.text);
  if (ref.qualifiedName && ref.qualifiedName.includes(".")) {
    const qualifiedResolution = ref.resolution.state === "RESOLVED_REPO" || ref.resolution.state === "EXTERNAL"
      ? ref.resolution.strategy === "QUALIFIED"
      : true;
    if (qualifiedResolution) target.add(ref.qualifiedName);
  }
  for (const arg of ref.typeArguments) addQualifiedTypeRefMarkers(target, arg);
}

function addQualifiedTypeParamMarkers(target: Set<string>, params: readonly JavaTypeParameterFact[]): void {
  for (const param of params) {
    for (const bound of param.bounds) addQualifiedTypeRefMarkers(target, bound);
  }
}

function collectBundleFactMarkers(bundle: JavaFileBundle): {
  imports: Set<string>;
  annotations: Set<string>;
  qualifiedRefs: Set<string>;
} {
  const imports = new Set<string>();
  for (const item of bundle.file.imports) {
    if (typeof item.qualifiedName === "string") imports.add(item.qualifiedName);
  }
  const annotations = new Set<string>();
  const qualifiedRefs = new Set<string>();
  for (const type of bundle.types) {
    addAnnotationMarkers(annotations, qualifiedRefs, type.annotations);
    addQualifiedTypeParamMarkers(qualifiedRefs, type.typeParameters);
    for (const ref of type.extends) addQualifiedTypeRefMarkers(qualifiedRefs, ref);
    for (const ref of type.implements) addQualifiedTypeRefMarkers(qualifiedRefs, ref);
    for (const ref of type.permits) addQualifiedTypeRefMarkers(qualifiedRefs, ref);
  }
  for (const field of bundle.fields) {
    addAnnotationMarkers(annotations, qualifiedRefs, field.annotations);
    addQualifiedTypeRefMarkers(qualifiedRefs, field.type);
  }
  for (const method of bundle.methods) {
    addAnnotationMarkers(annotations, qualifiedRefs, method.annotations);
    addQualifiedTypeParamMarkers(qualifiedRefs, method.typeParameters);
    if (method.returnType) addQualifiedTypeRefMarkers(qualifiedRefs, method.returnType);
    for (const parameter of method.parameters) {
      addAnnotationMarkers(annotations, qualifiedRefs, parameter.annotations);
      addQualifiedTypeRefMarkers(qualifiedRefs, parameter.type);
    }
    for (const ref of method.throws) addQualifiedTypeRefMarkers(qualifiedRefs, ref);
    for (const ref of method.localTypes) addQualifiedTypeRefMarkers(qualifiedRefs, ref);
    for (const site of method.callSites) {
      addDottedText(qualifiedRefs, site.receiverText);
      if (site.receiverDeclaredType) addQualifiedTypeRefMarkers(qualifiedRefs, site.receiverDeclaredType);
      for (const hint of site.argumentTypeHints) addQualifiedTypeRefMarkers(qualifiedRefs, hint);
    }
  }
  return { imports, annotations, qualifiedRefs };
}

function collectEdgeAnnotationMarkers(edges: readonly StaticEdge[]): Set<string> {
  const annotations = new Set<string>();
  for (const edge of edges) {
    if (edge.kind === "ANNOTATED_WITH" && edge.toId.startsWith("external:")) {
      annotations.add(edge.toId.slice("external:".length));
    }
  }
  return annotations;
}

function syncFileFactMarkers(
  db: IndexDatabase,
  fileId: number,
  kind: FactMarkerKind,
  wanted: Set<string>,
  existed: boolean
): boolean {
  let changed = false;
  if (existed) {
    const remove = prepareCached(db, "DELETE FROM fact_marker WHERE kind=? AND qualified_name=? AND file_id=?");
    const stored = prepareCached(db, "SELECT qualified_name AS name FROM fact_marker WHERE file_id=? AND kind=?").all(fileId, kind) as Array<{ name: string }>;
    for (const row of stored) {
      if (!wanted.delete(row.name)) {
        remove.run(kind, row.name, fileId);
        changed = true;
      }
    }
  }
  if (wanted.size === 0) return changed;
  const insert = prepareCached(db, "INSERT OR IGNORE INTO fact_marker(kind, qualified_name, file_id) VALUES (?, ?, ?)");
  for (const name of wanted) {
    if (Number(insert.run(kind, name, fileId).changes) > 0) changed = true;
  }
  return changed;
}

function syncBundleFactMarkers(db: IndexDatabase, fileId: number, bundle: JavaFileBundle, existed: boolean): boolean {
  const markers = collectBundleFactMarkers(bundle);
  const importsChanged = syncFileFactMarkers(db, fileId, FACT_MARKER_KIND.IMPORT, markers.imports, existed);
  const annotationsChanged = syncFileFactMarkers(db, fileId, FACT_MARKER_KIND.ANNOTATION, markers.annotations, existed);
  const qualifiedRefsChanged = syncFileFactMarkers(db, fileId, FACT_MARKER_KIND.QUALIFIED_REF, markers.qualifiedRefs, existed);
  return importsChanged || annotationsChanged || qualifiedRefsChanged;
}

/** Replaces one file's static edges by difference; true when any row changed. */
export function replaceBundleEdges(db: IndexDatabase, filePath: string, edges: readonly StaticEdge[]): boolean {
  const memo = memos.get(db);
  const previous = memo?.bundles.peek(filePath);
  return runInWriteTx(db, () => {
    const fileId = fileIdByPath(db, filePath);
    const synced = syncStaticEdges(db, fileId, edges, true);
    if (memo) {
      if (previous) {
        memo.bundles.set(filePath, { ...previous, edges: memoEdges(db, fileId, filePath, edges, synced, previous) });
      } else if (previous === null) {
        memo.bundles.delete(filePath);
      }
    }
    return synced.changed;
  });
}

/**
 * One job's reads of a file's bundle, kept until a write touches the rows it
 * was read from: the file row and its edges (by path), and its members (by
 * id, since a member row can move between files). A rollback drops it all.
 * Callers treat bundles as immutable, so a kept one is shared.
 */
const DEFAULT_BUNDLE_MEMO_LIMIT = 4_096;
type BundleMemo = { bundles: BoundedCache<string, JavaFileBundle | null>; memberPaths: Map<string, string> };
const memos = new WeakMap<IndexDatabase, BundleMemo>();
const memoRollbackHooked = new WeakSet<IndexDatabase>();

function normalizeStaticEdge(filePath: string, edge: StaticEdge): StaticEdge {
  const range = edge.range
    ? { start: { line: edge.range.start.line, column: edge.range.start.column }, end: { line: edge.range.end.line, column: edge.range.end.column } }
    : undefined;
  return {
    edgeId: javaEdgeId({ kind: edge.kind, fromId: edge.fromId, toId: edge.toId, range }),
    fromId: edge.fromId,
    toId: edge.toId,
    kind: edge.kind,
    confidence: edge.confidence,
    ...(range ? { range } : {}),
    sourceFile: filePath,
    generation: edge.generation,
    resolution: {
      kind: edge.resolution.kind,
      ...(edge.resolution.typeStrategy ? { typeStrategy: edge.resolution.typeStrategy } : {})
    }
  };
}

function memoEdges(
  db: IndexDatabase,
  fileId: number,
  path: string,
  edges: readonly StaticEdge[],
  synced: EdgeSync,
  previous: JavaFileBundle | null | undefined
): StaticEdge[] {
  if (!synced.changed && previous) return previous.edges;
  if (edges.length === 0) return [];
  // Only fresh inserts guarantee input order and generation. Reused rows retain
  // their ids, and unchanged edges retain their original generation.
  if (synced.allInserted) return edges.map(edge => normalizeStaticEdge(path, edge));
  return readStoredEdges(db, fileId);
}

// SQLite upserts by symbol. An in-progress edit can declare the same member
// twice, so only the final declaration may contribute facts or markers.
function uniqueMemberRows(bundle: JavaFileBundle): JavaFileBundle {
  const latest = <T>(items: T[], id: (item: T) => string): T[] => {
    if (items.length < 2) return items;
    const rows = new Map<string, T>();
    for (const item of items) rows.set(id(item), item);
    return rows.size === items.length ? items : [...rows.values()];
  };
  const types = latest(bundle.types, type => type.typeId);
  const fields = latest(bundle.fields, field => field.fieldId);
  const methods = latest(bundle.methods, method => method.methodId);
  if (types === bundle.types && fields === bundle.fields && methods === bundle.methods) return bundle;
  return { ...bundle, types, fields, methods };
}

function cachedBundleFrom(bundle: JavaFileBundle, edges: StaticEdge[]): JavaFileBundle {
  // The parser interleaves nested methods with their enclosing type's
  // methods. A database read follows the owning declarations instead.
  const { file, types, fields, methods } = bundle;
  let fieldIndex = 0;
  let methodIndex = 0;
  const ordered = file.allTypeIds.length === types.length && types.every((type, index) =>
    type.typeId === file.allTypeIds[index]
    && type.fieldIds.every(id => fields[fieldIndex++]?.fieldId === id)
    && type.methodIds.every(id => methods[methodIndex++]?.methodId === id));
  if (ordered && fieldIndex === fields.length && methodIndex === methods.length) {
    return { file, types, fields, methods, edges };
  }
  const byType = new Map(types.map(type => [type.typeId, type]));
  const byField = new Map(fields.map(field => [field.fieldId, field]));
  const byMethod = new Map(methods.map(method => [method.methodId, method]));
  return assembleBundle(file, id => byType.get(id), id => byField.get(id), id => byMethod.get(id), edges);
}

function unlinkMemberPaths(memberPaths: Map<string, string>, path: string, bundle: JavaFileBundle): void {
  for (const id of memberIdsOf(bundle)) {
    if (memberPaths.get(id) === path) memberPaths.delete(id);
  }
}

function deleteMemoBundle(memo: BundleMemo, path: string): void {
  const existing = memo.bundles.peek(path);
  if (existing) unlinkMemberPaths(memo.memberPaths, path, existing);
  memo.bundles.delete(path);
}

function setMemoBundle(memo: BundleMemo, path: string, bundle: JavaFileBundle | undefined): void {
  const existing = memo.bundles.peek(path);
  if (existing) unlinkMemberPaths(memo.memberPaths, path, existing);
  memo.bundles.set(path, bundle ?? null);
  if (bundle) {
    for (const id of memberIdsOf(bundle)) memo.memberPaths.set(id, path);
  }
}

/** Keeps readBundle's results on this connection until endBundleMemo. Only the
 * connection's writer may hold one: other writers' rows are not seen. */
export function beginBundleMemo(db: IndexDatabase, limit = DEFAULT_BUNDLE_MEMO_LIMIT): void {
  if (!memos.has(db) && decodeScopes++ === 0) decoded = new BoundedCache(DECODED_LIMIT);
  const memberPaths = new Map<string, string>();
  const bundles = new BoundedCache<string, JavaFileBundle | null>(limit, (evictedPath, evictedValue) => {
    if (evictedValue) unlinkMemberPaths(memberPaths, evictedPath, evictedValue);
  });
  memos.set(db, { bundles, memberPaths });
  if (memoRollbackHooked.has(db)) return;
  memoRollbackHooked.add(db);
  onRollback(db, () => {
    const memo = memos.get(db);
    memo?.bundles.clear();
    memo?.memberPaths.clear();
  });
}

export function endBundleMemo(db: IndexDatabase): void {
  if (memos.delete(db) && --decodeScopes === 0) decoded = undefined;
}

/** Drops the kept bundle of a path about to be written or deleted, and of every file holding one of `bundle`'s members. */
export function forgetBundle(db: IndexDatabase, target: string | JavaFileBundle): void {
  const memo = memos.get(db);
  if (!memo) return;
  if (typeof target === "string") { deleteMemoBundle(memo, target); return; }
  deleteMemoBundle(memo, target.file.relativePath);
  for (const id of memberIdsOf(target)) {
    const holder = memo.memberPaths.get(id);
    if (holder !== undefined) deleteMemoBundle(memo, holder);
  }
}

function memberIdsOf(bundle: JavaFileBundle): string[] {
  return [...bundle.types.map(type => type.typeId), ...bundle.fields.map(field => field.fieldId), ...bundle.methods.map(method => method.methodId)];
}

export function readBundle(db: IndexDatabase, path: string): JavaFileBundle | undefined {
  const memo = memos.get(db);
  const cached = memo?.bundles.get(path);
  if (cached !== undefined) return cached ?? undefined;
  let foreign = false;
  const bundle = readBundleRows(db, path, () => { foreign = true; });
  // A member read by id from another file's rows is not tracked: not kept.
  if (memo && !foreign) setMemoBundle(memo, path, bundle);
  return bundle;
}

function readBundleRows(db: IndexDatabase, path: string, onForeign: () => void): JavaFileBundle | undefined {
  const file = prepareCached(db, "SELECT id, facts FROM file WHERE path=?").get(path);
  if (!file) return undefined;
  const fileId = asRowId(file.id as number | bigint);
  const fileFacts = decodeFacts<JavaFileFacts>(file.facts);
  // One read per member table of the rows this file owns, by id text (sym is
  // unique per text). An id stored under another file is still read by id.
  const owned = (table: "type" | "field" | "method") => new Map((prepareCached(db,
    `SELECT s.text AS id, m.facts AS facts FROM ${table} m JOIN sym s ON s.id=m.sym WHERE m.file_id=?`).all(fileId) as Array<{ id: string; facts: SQLOutputValue }>)
    .map(row => [row.id, row.facts] as const));
  const rows = { type: owned("type"), field: owned("field"), method: owned("method") };
  const member = <T>(table: "type" | "field" | "method", id: string): T | undefined =>
    rows[table].has(id) ? decodeFacts<T>(rows[table].get(id)!) : (onForeign(), lookupMemberFacts<T>(db, table, id));
  return assembleBundle(fileFacts,
    id => member<JavaTypeFacts>("type", id),
    id => member<JavaFieldFacts>("field", id),
    id => member<JavaMethodFacts>("method", id),
    readStoredEdges(db, fileId));
}

function assembleBundle(
  fileFacts: JavaFileFacts,
  typeById: (id: string) => JavaTypeFacts | undefined,
  fieldById: (id: string) => JavaFieldFacts | undefined,
  methodById: (id: string) => JavaMethodFacts | undefined,
  edges: StaticEdge[]
): JavaFileBundle {
  const types: JavaTypeFacts[] = [];
  const fields: JavaFieldFacts[] = [];
  const methods: JavaMethodFacts[] = [];
  const seenField = new Set<string>();
  const seenMethod = new Set<string>();
  for (const typeId of fileFacts.allTypeIds) {
    const type = typeById(typeId);
    if (!type) continue;
    types.push(type);
    for (const fieldId of type.fieldIds) {
      if (seenField.has(fieldId)) continue;
      const field = fieldById(fieldId);
      if (field) {
        seenField.add(fieldId);
        fields.push(field);
      }
    }
    for (const methodId of type.methodIds) {
      if (seenMethod.has(methodId)) continue;
      const method = methodById(methodId);
      if (method) {
        seenMethod.add(methodId);
        methods.push(method);
      }
    }
  }
  return { file: fileFacts, types, fields, methods, edges };
}

function readStoredEdges(db: IndexDatabase, fileId: number): StaticEdge[] {
  return prepareCached(db, `${STATIC_EDGE_SELECT} WHERE e.file_id=? ORDER BY e.id`).all(fileId).map(staticEdgeFromSqlRow);
}

function lookupMemberFacts<T>(db: IndexDatabase, table: "type" | "field" | "method", id: string): T | undefined {
  const sym = symId(db, id);
  if (sym === undefined) return undefined;
  const row = prepareCached(db, `SELECT facts FROM ${table} WHERE sym=?`).get(sym);
  return row ? decodeFacts<T>(row.facts) : undefined;
}

export function writeMyBatisResource(db: IndexDatabase, resource: MyBatisMapperResourceFacts): void {
  const row = myBatisRow(resource);
  prepareCached(
    db,
    `INSERT INTO mybatis_resource(path, namespace, content_hash, facts) VALUES (?, ?, ?, ?)
     ON CONFLICT(path) DO UPDATE SET namespace=excluded.namespace, content_hash=excluded.content_hash, facts=excluded.facts`
  ).run(row.path, row.namespace, row.contentHash, encodeFacts(row.facts));
}

export function readMyBatisResource(db: IndexDatabase, path: string): MyBatisMapperResourceFacts | undefined {
  const row = prepareCached(db, "SELECT facts FROM mybatis_resource WHERE path=?").get(path);
  if (!row) return undefined;
  return decodeFacts<MyBatisMapperResourceFacts>(row.facts);
}
