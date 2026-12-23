import type { SQLOutputValue } from "node:sqlite";
import type {
  AnchorFacts,
  IndexedReference,
  JavaAnnotationFact,
  JavaFieldFacts,
  JavaFileBundle,
  JavaFileFacts,
  JavaMethodFacts,
  JavaTypeFacts,
  JavaTypeLookupResult,
  JavaTypeRef,
  SourcePosition,
  SourceRange,
  StaticEdge,
  StaticEdgeKind
} from "../index-types.js";
import { javaFileId, javaMethodId, splitOwnerMemberKey } from "../stable-id.js";
import { JavaNameResolver, locationOfFile, type DeclarationLocation, type TypeRegistryView } from "../name-resolver.js";
import type { MyBatisMapperResourceFacts } from "../mybatis-types.js";
import { myBatisQualifiedId } from "../mybatis-types.js";
import { BoundedCache } from "./bounded-cache.js";
import { bindChunks, inClause, prepareCached, toSafeInt, type IndexDatabase } from "./driver.js";
import { decodeFacts, readBundle, STATIC_EDGE_SELECT, staticEdgeFromSqlRow } from "./rows.js";
import { internSym, rememberSyms, symId } from "./sym.js";

export { decodeFacts };

const LRU_LIMIT = 2048;
type CacheKind = "type" | "method" | "field" | "file" | "fqn" | "simple" | "owner" | "methodsOf";

export type PointLookup<V> = {
  get(key: string): V | undefined;
  has(key: string): boolean;
  readonly size: number;
};

export function asCount(row: Record<string, SQLOutputValue> | undefined): number {
  const value = row?.n;
  return typeof value === "number" ? value : typeof value === "bigint" ? Number(value) : 0;
}

function rangeContains(range: SourceRange, position: SourcePosition): boolean {
  const afterStart = position.line > range.start.line
    || (position.line === range.start.line && position.column >= range.start.column);
  const beforeEnd = position.line < range.end.line
    || (position.line === range.end.line && position.column <= range.end.column);
  return afterStart && beforeEnd;
}

function relativePathOfFileId(fileId: string): string {
  return fileId.startsWith("file:") ? fileId.slice("file:".length) : fileId;
}

function compareByLocation(fileIdA: string, rangeA: SourceRange, idA: string, fileIdB: string, rangeB: SourceRange, idB: string): number {
  const pathA = relativePathOfFileId(fileIdA);
  const pathB = relativePathOfFileId(fileIdB);
  if (pathA !== pathB) return pathA < pathB ? -1 : 1;
  if (rangeA.start.line !== rangeB.start.line) return rangeA.start.line - rangeB.start.line;
  if (rangeA.start.column !== rangeB.start.column) return rangeA.start.column - rangeB.start.column;
  return idA < idB ? -1 : idA > idB ? 1 : 0;
}

function compareTypes(a: JavaTypeFacts, b: JavaTypeFacts): number {
  return compareByLocation(a.fileId, a.range, a.typeId, b.fileId, b.range, b.typeId);
}

function compareReferences(a: IndexedReference, b: IndexedReference): number {
  const rangeA = a.range ?? { start: { line: 0, column: 0 }, end: { line: 0, column: 0 } };
  const rangeB = b.range ?? { start: { line: 0, column: 0 }, end: { line: 0, column: 0 } };
  return compareByLocation(javaFileId(a.sourceFile), rangeA, a.sourceId, javaFileId(b.sourceFile), rangeB, b.sourceId);
}

function resolvedRepoTypeIds(ref: JavaTypeRef | undefined): string[] {
  if (!ref) return [];
  const ids: string[] = [];
  if (ref.resolution.state === "RESOLVED_REPO") ids.push(ref.resolution.typeId);
  for (const argument of ref.typeArguments) ids.push(...resolvedRepoTypeIds(argument));
  return ids;
}

class PointMap<V> implements PointLookup<V> {
  constructor(
    private readonly load: (key: string) => V | undefined,
    private readonly countKeys: () => number
  ) {}
  get(key: string): V | undefined { return this.load(key); }
  has(key: string): boolean { return this.load(key) !== undefined; }
  get size(): number { return this.countKeys(); }
}

export class SqlFactsStore {
  readonly typesById: PointLookup<JavaTypeFacts>;
  readonly methodsById: PointLookup<JavaMethodFacts>;
  readonly fieldsById: PointLookup<JavaFieldFacts>;
  readonly filesByPath: PointLookup<JavaFileFacts>;
  readonly typeIdsByFqn: PointLookup<readonly string[]>;
  readonly typeIdsBySimpleName: PointLookup<ReadonlySet<string>>;
  readonly methodIdsByOwnerAndName: PointLookup<ReadonlySet<string>>;
  private readonly db: IndexDatabase;
  // One LRU per kind, keyed by the id itself: an id string read from facts keeps its hash, a
  // "kind:" + id key was built and hashed again at every lookup (most of edge building's cost).
  private readonly lru = new Map<CacheKind, BoundedCache<string, unknown>>();

  constructor(db: IndexDatabase, private readonly options: { factsAreImmutable?: boolean } = {}) {
    this.db = db;
    this.typesById = new PointMap(id => this.cached("type", id, () => this.selectMemberFacts("type", id)), () => this.countTable("type"));
    this.methodsById = new PointMap(id => this.cached("method", id, () => this.selectMemberFacts("method", id)), () => this.countTable("method"));
    this.fieldsById = new PointMap(id => this.cached("field", id, () => this.selectMemberFacts("field", id)), () => this.countTable("field"));
    this.filesByPath = new PointMap(path => this.cached("file", path, () => this.selectFacts("file", "path", path)), () => this.countTable("file"));
    this.typeIdsByFqn = new PointMap(fqn => this.cached("fqn", fqn, () => {
      // Every declaration of the FQN (the same FQN can be declared in several
      // source roots). Which one a reference binds to is decided by the
      // resolver from the referring location, never here.
      const ids = prepareCached(
        this.db,
        "SELECT s.text AS id FROM type t JOIN sym s ON s.id=t.sym WHERE t.fqn=? ORDER BY s.text"
      ).all(fqn).map(row => row.id).filter((id): id is string => typeof id === "string");
      return ids.length > 0 ? ids : undefined;
    }), () => asCount(prepareCached(this.db, "SELECT count(DISTINCT fqn) AS n FROM type WHERE fqn IS NOT NULL").get()));
    this.typeIdsBySimpleName = new PointMap(
      name => this.loadIdSet("simple", name, "SELECT s.text AS id FROM type t JOIN sym s ON s.id=t.sym WHERE t.simple_name=?", name),
      () => asCount(prepareCached(this.db, "SELECT count(DISTINCT simple_name) AS n FROM type").get())
    );
    this.methodIdsByOwnerAndName = new PointMap(key => {
      // v2 owner ids embed their own "#" (path#fqn) - split on the owner
      // boundary, never on the first "#".
      const split = splitOwnerMemberKey(key);
      if (!split) return undefined;
      const owner = symId(this.db, split.owner);
      if (owner === undefined) return undefined;
      return this.loadIdSet(
        "owner",
        key,
        "SELECT s.text AS id FROM method m JOIN sym s ON s.id=m.sym WHERE m.owner_sym=? AND m.name=?",
        owner,
        split.member
      );
    }, () => asCount(prepareCached(this.db, "SELECT count(*) AS n FROM (SELECT 1 FROM method GROUP BY owner_sym, name)").get()));
  }

  clearRequestCache(): void { this.lru.clear(); }

  private clearIfMutable(): void {
    if (!this.options.factsAreImmutable) this.clearRequestCache();
  }

  private lruOf(kind: CacheKind): BoundedCache<string, unknown> {
    let cache = this.lru.get(kind);
    if (!cache) { cache = new BoundedCache(LRU_LIMIT); this.lru.set(kind, cache); }
    return cache;
  }

  /** Drops what one file's rows fed after its facts were rewritten in place
   * (updateBundleFacts): phase-1 resolution changes facts, never which
   * declarations exist, their names, owners or fqns. */
  forgetFile(bundle: JavaFileBundle): void {
    this.lru.get("file")?.delete(bundle.file.relativePath);
    for (const type of bundle.types) {
      this.lru.get("type")?.delete(type.typeId);
      this.lru.get("methodsOf")?.delete(type.typeId);
    }
    for (const method of bundle.methods) this.lru.get("method")?.delete(method.methodId);
    for (const field of bundle.fields) this.lru.get("field")?.delete(field.fieldId);
  }

  private cached<T>(kind: CacheKind, key: string, load: () => T | undefined): T | undefined {
    const cache = this.lruOf(kind);
    const hit = cache.get(key);
    if (hit !== undefined) return hit as T;
    const value = load();
    if (value !== undefined) cache.set(key, value);
    return value;
  }

  file(path: string): JavaFileFacts | undefined { return this.filesByPath.get(path); }

  files(paths: readonly string[]): JavaFileBundle[] {
    const results: JavaFileBundle[] = [];
    for (const path of paths) {
      const bundle = readBundle(this.db, path);
      if (bundle) results.push(bundle);
    }
    this.clearIfMutable();
    return results;
  }

  /** Every declaration of `fqn`, id order. */
  typesByFqn(fqn: string): JavaTypeFacts[] {
    return (this.typeIdsByFqn.get(fqn) ?? [])
      .map(id => this.typesById.get(id))
      .filter((type): type is JavaTypeFacts => type !== undefined);
  }

  /** Compilation location of a declaration, from its file's layout facts. */
  declarationLocation(typeId: string): DeclarationLocation | undefined {
    const type = this.typesById.get(typeId);
    const file = type ? this.filesByPath.get(relativePathOfFileId(type.fileId)) : undefined;
    return file ? locationOfFile(file) : undefined;
  }

  nestedTypeId(ownerTypeId: string, simpleName: string): string | undefined {
    const owner = symId(this.db, ownerTypeId);
    if (owner === undefined) return undefined;
    const row = prepareCached(this.db, "SELECT s.text AS id FROM type t JOIN sym s ON s.id=t.sym WHERE t.owner_sym=? AND t.simple_name=?").get(owner, simpleName);
    return typeof row?.id === "string" ? row.id : undefined;
  }

  /** Call resolution asks this once per call site; the list lives as long as its type's facts. */
  methodsOfOwner(typeId: string): JavaMethodFacts[] {
    return this.cached("methodsOf", typeId, () => {
      const type = this.typesById.get(typeId);
      if (!type) return [];
      const methods: JavaMethodFacts[] = [];
      for (const methodId of type.methodIds) {
        const method = this.methodsById.get(methodId);
        if (method) methods.push(method);
      }
      return methods;
    }) ?? [];
  }

  /** methodsOfOwner(typeId) named `name`, in order. Method ids are
   * `method:v3:<owner>#<name>(...)` (`<init>` for constructors), so only those
   * facts are decoded. */
  methodsNamed(typeId: string, name: string): JavaMethodFacts[] {
    const type = this.typesById.get(typeId);
    if (!type) return [];
    // Every id in type.methodIds already belongs to this type. Comparing its
    // long path/owner prefix again at every call site dominated edge building.
    const memberOffset = javaMethodId(typeId, "").length;
    const named = `${name}(`, constructors = "<init>(";
    const methods: JavaMethodFacts[] = [];
    for (const methodId of type.methodIds) {
      if (!methodId.startsWith(named, memberOffset) && !methodId.startsWith(constructors, memberOffset)) continue;
      const method = this.methodsById.get(methodId);
      if (method?.name === name) methods.push(method);
    }
    return methods;
  }

  myBatisResource(path: string): MyBatisMapperResourceFacts | undefined {
    const row = prepareCached(this.db, "SELECT facts FROM mybatis_resource WHERE path=?").get(path);
    return row ? decodeFacts<MyBatisMapperResourceFacts>(row.facts) : undefined;
  }

  myBatisResourceForNamespace(ns: string): MyBatisMapperResourceFacts | undefined {
    const rows = prepareCached(this.db, "SELECT path FROM mybatis_resource WHERE namespace=?").all(ns);
    if (rows.length !== 1 || typeof rows[0]?.path !== "string") return undefined;
    return this.myBatisResource(rows[0].path);
  }

  myBatisStatement(qid: string): MyBatisMapperResourceFacts["statements"][number] | undefined {
    for (const row of prepareCached(this.db, "SELECT facts FROM mybatis_resource").iterate()) {
      const resource = decodeFacts<MyBatisMapperResourceFacts>(row.facts);
      const hit = resource.statements.find(statement =>
        myBatisQualifiedId(resource.namespace, statement.id) === qid || statement.statementId === qid
      );
      if (hit) return hit;
    }
    return undefined;
  }

  implementers(typeId: string, limit = 40): JavaTypeFacts[] {
    // Range lives in zlib facts, so ORDER BY/LIMIT cannot match compareTypes; sort then slice.
    const results: JavaTypeFacts[] = [];
    const seen = new Set<string>();
    const toSym = symId(this.db, typeId);
    const kindIds = this.existingSymIds(["IMPLEMENTS", "EXTENDS"]);
    if (toSym === undefined || kindIds.length === 0) {
      this.clearIfMutable();
      return [];
    }
    for (const row of prepareCached(
      this.db,
      `SELECT DISTINCT fs.text AS id FROM edge e JOIN sym fs ON fs.id=e.from_sym
       WHERE e.to_sym=? AND e.kind_sym IN ${inClause(kindIds.length)}`
    ).all(toSym, ...kindIds)) {
      if (typeof row.id !== "string" || seen.has(row.id)) continue;
      const type = this.typesById.get(row.id);
      if (!type) continue;
      seen.add(row.id);
      results.push(type);
    }
    results.sort(compareTypes);
    this.clearIfMutable();
    return results.slice(0, limit);
  }

  callers(methodId: string, limit = 80, callSitesOnly = false): IndexedReference[] {
    return callSitesOnly
      ? this.boundedCallSites(methodId, limit)
      : this.references("to", methodId, ["CALLS", "METHOD_REFERENCE"], limit);
  }

  private boundedCallSites(methodId: string, limit: number): IndexedReference[] {
    const target = symId(this.db, methodId);
    const kind = symId(this.db, "CALLS");
    if (target === undefined || kind === undefined || limit <= 0) return [];
    // The index cursor reads at most limit rowids before joining file metadata.
    // Sorting the prefix by rowid avoids scanning every caller of a high fan-out method.
    const sql = `SELECT e.sl, e.sc, e.el, e.ec, e.confidence, e.generation, f.path, f.module, fs.text AS sourceId
      FROM edge e JOIN file f ON f.id=e.file_id JOIN sym fs ON fs.id=e.from_sym
      WHERE e.id IN (
        SELECT id FROM edge INDEXED BY edge_to_kind WHERE to_sym=? AND kind_sym=? ORDER BY id LIMIT ?
      ) ORDER BY e.id`;
    const results: IndexedReference[] = [];
    for (const row of prepareCached(this.db, sql).iterate(target, kind, limit)) {
      const start = { line: toSafeInt(row.sl), column: toSafeInt(row.sc) };
      const end = { line: toSafeInt(row.el), column: toSafeInt(row.ec) };
      if (start.line < 1 || start.column < 1 || end.line < 1 || end.column < 1) continue;
      results.push({
        sourceId: String(row.sourceId),
        targetId: methodId,
        sourceFile: String(row.path),
        sourceModule: String(row.module ?? ""),
        sourceSet: "unknown",
        kind: "CALLS",
        confidence: Number(row.confidence),
        range: { start, end },
        generation: toSafeInt(row.generation)
      });
    }
    return results;
  }

  callees(methodId: string, limit = 80): IndexedReference[] {
    return this.references("from", methodId, ["CALLS", "CONSTRUCTS", "METHOD_REFERENCE"], limit);
  }

  typeReferencers(typeId: string, kinds: ReadonlySet<StaticEdgeKind>, limit = 80): IndexedReference[] {
    return this.references("to", typeId, [...kinds], limit);
  }

  methodsWithParameterTypes(typeIds: readonly string[], limit = 64): string[] {
    if (typeIds.length === 0) return [];
    const paramKind = symId(this.db, "PARAM_TYPE");
    const toIds = this.existingSymIds(typeIds);
    if (paramKind === undefined || toIds.length === 0) {
      this.clearIfMutable();
      return [];
    }
    const rows: Array<Record<string, unknown>> = [];
    for (const chunk of bindChunks(toIds, 1)) {
      rows.push(
        ...prepareCached(
          this.db,
          `SELECT DISTINCT fs.text AS id FROM edge e
           JOIN sym fs ON fs.id=e.from_sym
           WHERE e.kind_sym=? AND e.to_sym IN ${inClause(chunk.length)}
             AND EXISTS (SELECT 1 FROM method m WHERE m.sym=e.from_sym)`
        ).all(paramKind, ...chunk)
      );
    }
    const methods = rows
      .map(row => typeof row.id === "string" ? this.methodsById.get(row.id) : undefined)
      .filter((method): method is JavaMethodFacts => method !== undefined)
      .sort((left, right) => compareByLocation(
        this.typesById.get(left.ownerTypeId)?.fileId ?? "",
        left.range,
        left.methodId,
        this.typesById.get(right.ownerTypeId)?.fileId ?? "",
        right.range,
        right.methodId
      ));
    this.clearIfMutable();
    return methods.slice(0, Math.max(0, limit)).map(method => method.methodId);
  }

  anchor(path: string, line: number, column: number): AnchorFacts | undefined {
    const loadedFile = this.loadFileForAnchor(path);
    if (!loadedFile) return undefined;
    const { file } = loadedFile;
    const position: SourcePosition = { line, column };
    type Candidate = {
      range: SourceRange;
      isMember: boolean;
      isName: boolean;
      depth: number;
      symbolKind: AnchorFacts["symbolKind"];
      symbolId: string;
      symbolName: string;
      type?: JavaTypeFacts;
      method?: JavaMethodFacts;
      field?: JavaFieldFacts;
    };
    const { types, symById } = this.loadTypesForAnchor(path, file, loadedFile.rowId);
    const containingTypes = types.filter(type => rangeContains(type.range, position));
    const candidates: Candidate[] = [];
    if (containingTypes.length > 0) {
      const typesByIdLocal = new Map(types.map(type => [type.typeId, type] as const));
      const fieldRowsById = this.loadOwnerMemberRows("field", containingTypes, symById);
      const methodRowsById = this.loadOwnerMemberRows("method", containingTypes, symById);
      for (const type of containingTypes) {
        let depth = 0;
        for (let owner = type.enclosingTypeId; owner; owner = (typesByIdLocal.get(owner) ?? this.typesById.get(owner))?.enclosingTypeId) {
          depth += 1;
        }
        candidates.push({
          range: type.range,
          isMember: false,
          isName: !!type.nameRange && rangeContains(type.nameRange, position),
          depth,
          symbolKind: "TYPE",
          symbolId: type.typeId,
          symbolName: type.simpleName,
          type
        });
        for (const fieldId of type.fieldIds) {
          const field = this.resolveAnchorMember("field", fieldId, fieldRowsById, this.fieldsById);
          if (field && rangeContains(field.range, position)) {
            candidates.push({
              range: field.range,
              isMember: true,
              isName: false,
              depth: depth + 1,
              symbolKind: "FIELD",
              symbolId: field.fieldId,
              symbolName: field.name,
              type,
              field
            });
          }
        }
        for (const methodId of type.methodIds) {
          const method = this.resolveAnchorMember("method", methodId, methodRowsById, this.methodsById);
          if (method && rangeContains(method.range, position)) {
            candidates.push({
              range: method.range,
              isMember: true,
              isName: !!method.nameRange && rangeContains(method.nameRange, position),
              depth: depth + 1,
              symbolKind: method.constructor ? "CONSTRUCTOR" : "METHOD",
              symbolId: method.methodId,
              symbolName: method.name,
              type,
              method
            });
          }
        }
      }
    }
    this.clearIfMutable();
    // A local class name sits inside an outer method range. The exact
    // declaration name wins there; body positions retain nearest-member rules.
    candidates.sort((a, b) => a.isName !== b.isName ? (a.isName ? -1 : 1)
      : a.isMember !== b.isMember ? (a.isMember ? -1 : 1) : b.depth - a.depth);
    const best = candidates[0];
    if (!best) {
      return {
        file,
        symbolId: file.fileId,
        symbolKind: "FILE",
        symbolName: file.relativePath,
        range: { start: position, end: position },
        coverage: "DEGRADED",
        confidence: 1
      };
    }
    return {
      file,
      symbolId: best.symbolId,
      symbolKind: best.symbolKind,
      symbolName: best.symbolName,
      range: best.range,
      ...(best.type ? { type: best.type } : {}),
      ...(best.method ? { method: best.method } : {}),
      ...(best.field ? { field: best.field } : {}),
      coverage: "DEGRADED",
      confidence: 1
    };
  }

  private loadFileForAnchor(path: string): { file: JavaFileFacts; rowId?: number } | undefined {
    const cached = this.lruOf("file").get(path);
    if (cached !== undefined) return { file: cached as JavaFileFacts };
    const row = prepareCached(this.db, "SELECT id, facts FROM file WHERE path=?").get(path);
    if (!row) return undefined;
    const file = decodeFacts<JavaFileFacts>(row.facts);
    this.lruOf("file").set(path, file);
    return { file, rowId: toSafeInt(row.id) };
  }

  private loadTypesForAnchor(
    path: string,
    file: JavaFileFacts,
    fileRowId: number | undefined
  ): { types: JavaTypeFacts[]; symById: Map<string, number> } {
    const cache = this.lruOf("type");
    const symById = new Map<string, number>();
    const rowsById = new Map<string, SQLOutputValue>();
    if (file.allTypeIds.some(id => cache.get(id) === undefined)) {
      let resolvedFileId = fileRowId;
      if (resolvedFileId === undefined) {
        const fileRow = prepareCached(this.db, "SELECT id FROM file WHERE path=?").get(path);
        if (fileRow) resolvedFileId = toSafeInt(fileRow.id);
      }
      if (resolvedFileId !== undefined) {
        const rows = prepareCached(
          this.db,
          "SELECT s.text AS id, t.sym AS sym, t.facts AS facts FROM type t JOIN sym s ON s.id=t.sym WHERE t.file_id=?"
        ).all(resolvedFileId);
        const syms: Array<{ text: unknown; id: unknown }> = [];
        for (const row of rows) {
          if (typeof row.id !== "string") continue;
          const sym = toSafeInt(row.sym);
          symById.set(row.id, sym);
          rowsById.set(row.id, row.facts);
          syms.push({ text: row.id, id: sym });
        }
        rememberSyms(this.db, syms);
      }
    }
    const types: JavaTypeFacts[] = [];
    for (const typeId of file.allTypeIds) {
      const cached = cache.get(typeId);
      if (cached !== undefined) {
        types.push(cached as JavaTypeFacts);
        continue;
      }
      const raw = rowsById.get(typeId);
      if (raw !== undefined) {
        const decoded = decodeFacts<JavaTypeFacts>(raw);
        cache.set(typeId, decoded);
        types.push(decoded);
        continue;
      }
      const fallback = this.typesById.get(typeId);
      if (fallback) types.push(fallback);
    }
    return { types, symById };
  }

  private loadOwnerMemberRows(
    table: "field" | "method",
    types: readonly JavaTypeFacts[],
    symById: ReadonlyMap<string, number>
  ): Map<string, SQLOutputValue> {
    const cache = this.lruOf(table);
    const ownerSyms: number[] = [];
    const seenOwners = new Set<number>();
    for (const type of types) {
      const ids = table === "field" ? type.fieldIds : type.methodIds;
      if (!ids.some(id => cache.get(id) === undefined)) continue;
      const ownerSym = symById.get(type.typeId) ?? symId(this.db, type.typeId);
      if (ownerSym !== undefined && !seenOwners.has(ownerSym)) {
        seenOwners.add(ownerSym);
        ownerSyms.push(ownerSym);
      }
    }
    const rowsById = new Map<string, SQLOutputValue>();
    for (const chunk of bindChunks(ownerSyms, 0)) {
      const sql = `SELECT s.text AS id, m.facts AS facts FROM ${table} m JOIN sym s ON s.id=m.sym WHERE m.owner_sym IN ${inClause(chunk.length)}`;
      for (const row of prepareCached(this.db, sql).all(...chunk)) {
        if (typeof row.id === "string") rowsById.set(row.id, row.facts);
      }
    }
    return rowsById;
  }

  private resolveAnchorMember<T>(
    table: "field" | "method",
    id: string,
    rowsById: ReadonlyMap<string, SQLOutputValue>,
    fallback: PointLookup<T>
  ): T | undefined {
    const cache = this.lruOf(table);
    const cached = cache.get(id);
    if (cached !== undefined) return cached as T;
    const raw = rowsById.get(id);
    if (raw !== undefined) {
      const decoded = decodeFacts<T>(raw);
      cache.set(id, decoded);
      return decoded;
    }
    return fallback.get(id);
  }

  typeLookup(typeText: string, scopeFile?: string): JavaTypeLookupResult {
    const registry: TypeRegistryView = {
      byId: this.typesById as unknown as TypeRegistryView["byId"],
      byFqn: this.typeIdsByFqn,
      locationOf: typeId => this.declarationLocation(typeId),
      bySimpleName: this.typeIdsBySimpleName as unknown as TypeRegistryView["bySimpleName"],
      nestedByOwnerAndSimpleName: new Map(),
      methodsByOwnerTypeId: new Map()
    };
    const resolver = new JavaNameResolver(registry);
    const file = scopeFile ? this.filesByPath.get(scopeFile) : undefined;
    const resolution = resolver.resolveTypeText(typeText, {
      packageName: file?.packageName ?? "",
      imports: file?.imports ?? [],
      enclosingTypeIds: [],
      typeParameterNames: new Set(),
      ...(file ? { location: locationOfFile(file) } : {})
    }).resolution;
    let result: JavaTypeLookupResult;
    switch (resolution.state) {
      case "RESOLVED_REPO": {
        const type = this.typesById.get(resolution.typeId);
        result = type ? { state: "RESOLVED", type } : { state: "UNRESOLVED", coverage: "DEGRADED" };
        break;
      }
      case "AMBIGUOUS": {
        const candidates = resolution.candidates
          .map(id => this.typesById.get(id))
          .filter((type): type is JavaTypeFacts => type !== undefined);
        result = { state: "AMBIGUOUS", candidates };
        break;
      }
      default:
        result = { state: "UNRESOLVED", coverage: "DEGRADED" };
        break;
    }
    this.clearIfMutable();
    return result;
  }

  repositoryFactMarkers(importPrefixes: readonly string[], annotationPrefixes: readonly string[]): {
    importPrefixFound: boolean;
    annotationPrefixFound: boolean;
  } {
    if (importPrefixes.length === 0 && annotationPrefixes.length === 0) {
      return { importPrefixFound: false, annotationPrefixFound: false };
    }
    const hasPrefix = (value: string | undefined, prefixes: readonly string[]) =>
      value !== undefined && prefixes.some(prefix => value.startsWith(prefix));
    const annotationsMatch = (items: readonly JavaAnnotationFact[] | undefined): boolean =>
      (items ?? []).some(item => hasPrefix(item.qualifiedName, annotationPrefixes));
    let importPrefixFound = false;
    if (importPrefixes.length > 0) {
      for (const file of this.iterFiles()) {
        if (file.imports.some(item => hasPrefix(item.qualifiedName, importPrefixes))) {
          importPrefixFound = true;
          break;
        }
      }
    }
    let annotationPrefixFound = false;
    if (annotationPrefixes.length > 0) {
      for (const type of this.iterTypes()) {
        if (annotationsMatch(type.annotations)) {
          annotationPrefixFound = true;
          break;
        }
      }
      if (!annotationPrefixFound) {
        for (const field of this.iterFields()) {
          if (annotationsMatch(field.annotations)) {
            annotationPrefixFound = true;
            break;
          }
        }
      }
      if (!annotationPrefixFound) {
        for (const method of this.iterMethods()) {
          if (annotationsMatch(method.annotations) || method.parameters.some(parameter => annotationsMatch(parameter.annotations))) {
            annotationPrefixFound = true;
            break;
          }
        }
      }
      if (!annotationPrefixFound) {
        const annotated = symId(this.db, "ANNOTATED_WITH");
        for (const row of annotated === undefined ? [] : prepareCached(
          this.db,
          `SELECT s.text AS id FROM edge e JOIN sym s ON s.id=e.to_sym WHERE e.kind_sym=?`
        ).iterate(annotated)) {
          const toId = typeof row.id === "string" ? row.id : "";
          const name = toId.startsWith("external:") ? toId.slice("external:".length) : undefined;
          if (hasPrefix(name, annotationPrefixes)) {
            annotationPrefixFound = true;
            break;
          }
        }
      }
    }
    this.clearIfMutable();
    return { importPrefixFound, annotationPrefixFound };
  }

  implementersOfAny(typeIds: readonly string[]): string[] {
    if (typeIds.length === 0) return [];
    const targets = typeIds.map(id => this.typesById.get(id)).filter((type): type is JavaTypeFacts => type !== undefined);
    if (targets.length === 0) return [];
    const kindIds = this.existingSymIds(["IMPLEMENTS", "EXTENDS"]);
    const toIds = this.existingSymIds(typeIds);
    if (kindIds.length === 0 || toIds.length === 0) {
      this.clearIfMutable();
      return [];
    }
    const rows: Array<Record<string, unknown>> = [];
    for (const chunk of bindChunks(toIds, kindIds.length)) {
      rows.push(
        ...prepareCached(
          this.db,
          `SELECT DISTINCT fs.text AS id FROM edge e JOIN sym fs ON fs.id=e.from_sym
           WHERE e.kind_sym IN ${inClause(kindIds.length)} AND e.to_sym IN ${inClause(chunk.length)}`
        ).all(...kindIds, ...chunk)
      );
    }
    const hits: string[] = [];
    for (const row of rows) {
      if (typeof row.id !== "string") continue;
      const type = this.typesById.get(row.id);
      if (!type) continue;
      const refs = [...type.implements, ...type.extends];
      const implementerFile = relativePathOfFileId(type.fileId);
      if (targets.some(target => refs.some(ref => this.refTargetsType(ref, target, implementerFile)))) hits.push(type.typeId);
    }
    this.clearIfMutable();
    return hits;
  }

  typesBySimpleNameOrFqn(simple: string, fqn: string): JavaTypeFacts[] {
    const rows = prepareCached(this.db, "SELECT facts FROM type WHERE simple_name=? OR fqn=?").all(simple, fqn);
    const hits = rows.map(row => decodeFacts<JavaTypeFacts>(row.facts)).filter(type => type.simpleName === simple || type.fqn === fqn);
    this.clearIfMutable();
    return hits;
  }

  *iterTypes(): IterableIterator<JavaTypeFacts> { yield* this.iterFacts("type"); }
  *iterFields(): IterableIterator<JavaFieldFacts> { yield* this.iterFacts("field"); }
  *iterMethods(): IterableIterator<JavaMethodFacts> { yield* this.iterFacts("method"); }
  *iterEdges(): IterableIterator<StaticEdge> {
    for (const row of prepareCached(this.db, `${STATIC_EDGE_SELECT} ORDER BY e.id`).iterate()) {
      yield staticEdgeFromSqlRow(row);
    }
  }
  *iterFiles(): IterableIterator<JavaFileFacts> { yield* this.iterFacts("file"); }

  private *iterFacts<T>(table: string): IterableIterator<T> {
    for (const row of prepareCached(this.db, `SELECT facts FROM ${table} ORDER BY rowid`).iterate()) {
      yield decodeFacts<T>(row.facts);
    }
  }

  private selectFacts<T>(table: string, column: string, key: string): T | undefined {
    const row = prepareCached(this.db, `SELECT facts FROM ${table} WHERE ${column}=?`).get(key);
    return row ? decodeFacts<T>(row.facts) : undefined;
  }

  private selectMemberFacts<T>(table: "type" | "field" | "method", id: string): T | undefined {
    const sym = symId(this.db, id);
    if (sym === undefined) return undefined;
    const row = prepareCached(this.db, `SELECT facts FROM ${table} WHERE sym=?`).get(sym);
    return row ? decodeFacts<T>(row.facts) : undefined;
  }

  private existingSymIds(texts: readonly string[]): number[] {
    const ids: number[] = [];
    for (const text of texts) {
      const id = symId(this.db, text);
      if (id !== undefined) ids.push(id);
    }
    return ids;
  }

  private countTable(table: string): number {
    return asCount(prepareCached(this.db, `SELECT count(*) AS n FROM ${table}`).get());
  }

  private loadIdSet(kind: CacheKind, key: string, sql: string, ...params: Array<string | number>): ReadonlySet<string> | undefined {
    return this.cached(kind, key, () => {
      const ids = new Set<string>();
      for (const row of prepareCached(this.db, sql).all(...params)) {
        if (typeof row.id === "string") ids.add(row.id);
      }
      return ids.size === 0 ? undefined : ids;
    });
  }

  private references(column: "from" | "to", nodeId: string, kinds: readonly string[], limit: number): IndexedReference[] {
    if (kinds.length === 0) return [];
    const node = symId(this.db, nodeId);
    const kindIds = this.existingSymIds(kinds);
    if (node === undefined || kindIds.length === 0) return [];
    const side = column === "from" ? "e.from_sym" : "e.to_sym";
    const sql = `${STATIC_EDGE_SELECT} WHERE ${side}=? AND e.kind_sym IN ${inClause(kindIds.length)} ORDER BY f.path`;
    const collected: Array<{ edge: StaticEdge; path: string; module: string }> = [];
    let boundPath: string | undefined;
    let extraPath: string | undefined;
    for (const row of prepareCached(this.db, sql).iterate(node, ...kindIds)) {
      const path = typeof row.path === "string" ? row.path : "";
      if (limit > 0 && boundPath !== undefined && path !== boundPath) {
        if (extraPath === undefined) extraPath = path;
        else if (path !== extraPath) break;
      }
      collected.push({
        edge: staticEdgeFromSqlRow(row),
        path,
        module: typeof row.module === "string" ? row.module : ""
      });
      if (limit > 0 && boundPath === undefined && collected.length >= limit) boundPath = path;
    }
    const results: IndexedReference[] = [];
    for (const row of collected) {
      results.push({
        sourceId: row.edge.fromId,
        targetId: row.edge.toId,
        sourceFile: row.edge.sourceFile,
        sourceModule: row.module,
        sourceSet: "unknown",
        kind: row.edge.kind,
        confidence: row.edge.confidence,
        ...(row.edge.range ? { range: row.edge.range } : {}),
        generation: row.edge.generation
      });
    }
    results.sort(compareReferences);
    const sliced = results.slice(0, limit);
    for (const item of sliced) {
      item.sourceSet = this.filesByPath.get(item.sourceFile)?.sourceSet ?? "unknown";
    }
    this.clearIfMutable();
    return sliced;
  }

  private refTargetsType(ref: JavaTypeRef, target: JavaTypeFacts, implementerFile?: string): boolean {
    if (resolvedRepoTypeIds(ref).includes(target.typeId)) return true;
    if (ref.simpleName !== target.simpleName) return false;
    if (target.fqn && ref.qualifiedName === target.fqn) return true;
    const ids = this.typeIdsBySimpleName.get(ref.simpleName);
    if (ids && ids.size === 1 && [...ids][0] === target.typeId) return true;
    if (!implementerFile || !target.fqn) return false;
    const file = this.filesByPath.get(implementerFile);
    return Boolean(file?.imports.some(item => item.qualifiedName === target.fqn));
  }
}
