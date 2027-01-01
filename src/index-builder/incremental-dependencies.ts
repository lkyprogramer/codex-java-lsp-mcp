import type { JavaFileBundle, JavaMethodFacts, JavaTypeFacts } from "../java-index/index-types.js";
import { bindChunks, inClause, prepareCached, toSafeInt, type IndexDatabase } from "../java-index/sql/driver.js";
import { SqlFactsStore } from "../java-index/sql/facts-store.js";
import { decodeFacts } from "../java-index/sql/rows.js";
import { FACT_MARKER_KIND } from "../java-index/sql/schema.js";
import { symId } from "../java-index/sql/sym.js";
import { MAX_DISPATCH, dispatchMethodShape, dispatchTypeShape } from "../java-knowledge/call-resolver.js";
import { DELTA_INPUT_LIMIT } from "./build-scheduler.js";

export const LOCAL_DECLARATION = "local:";

type NameCandidate = {
  fileId: number;
  packageName: string;
  packages: Set<string>;
  repoWide: boolean;
  ctorNames: Set<string>;
};

function changedNamePackages(
  before: ReadonlyMap<string, string>,
  after: ReadonlyMap<string, string>,
  packages: ReadonlyMap<string, string>
): Map<string, Set<string>> {
  const visibleFrom = new Map<string, Set<string>>();
  const add = (key: string, simpleName: string): void => {
    const set = visibleFrom.get(simpleName) ?? new Set<string>();
    // Local types can only affect the repo-wide fallback.
    if (!key.startsWith(LOCAL_DECLARATION)) set.add(packages.get(key) ?? "");
    visibleFrom.set(simpleName, set);
  };
  for (const [key, simpleName] of before) if (!after.has(key)) add(key, simpleName);
  for (const [key, simpleName] of after) if (!before.has(key)) add(key, simpleName);
  return visibleFrom;
}

function collectNameCandidates(
  db: IndexDatabase,
  visibleFrom: ReadonlyMap<string, ReadonlySet<string>>,
  exclude: ReadonlySet<string>
): Map<string, NameCandidate> {
  const candidates = new Map<string, NameCandidate>();
  const query = prepareCached(db, `
    SELECT f.id AS fileId, f.path, f.package AS packageName, r.repo_wide AS repoWide, r.ctor
    FROM type_ref_name r JOIN file f ON f.id=r.file_id WHERE r.name_sym=?
  `);
  for (const [name, declaredIn] of visibleFrom) {
    const nameSym = symId(db, name);
    if (nameSym === undefined) continue;
    const rows = query.iterate(nameSym) as Iterable<{
      fileId: number | bigint;
      path: string;
      packageName: string | null;
      repoWide: number | bigint;
      ctor: number | bigint;
    }>;
    for (const row of rows) {
      if (exclude.has(row.path)) continue;
      const candidate = candidates.get(row.path) ?? {
        fileId: toSafeInt(row.fileId),
        packageName: row.packageName ?? "",
        packages: new Set<string>(),
        repoWide: false,
        ctorNames: new Set<string>()
      };
      for (const packageName of declaredIn) candidate.packages.add(packageName);
      if (toSafeInt(row.repoWide) !== 0) candidate.repoWide = true;
      if (toSafeInt(row.ctor) !== 0) candidate.ctorNames.add(name);
      candidates.set(row.path, candidate);
    }
  }
  return candidates;
}

/** Two untouched main declarations keep the repo-wide constructor fallback
 * ambiguous for every source set. Stored ambiguous type refs still need
 * updating because their candidate IDs may change. */
function stableConstructorAmbiguity(
  db: IndexDatabase, names: Iterable<string>, exclude: ReadonlySet<string>
): Set<string> {
  const stable = new Set<string>();
  const lookup = prepareCached(db, `
    SELECT f.path FROM type t JOIN file f ON f.id=t.file_id WHERE t.simple_name=? AND f.source_set='main'
  `);
  for (const name of names) {
    let count = 0;
    for (const { path } of lookup.iterate(name) as Iterable<{ path: string }>) {
      if (exclude.has(path)) continue;
      if (++count === 2) { stable.add(name); break; }
    }
  }
  return stable;
}

function matchingPackageFileIds(db: IndexDatabase, packageName: string, fileIds: readonly number[]): Set<number> {
  const matched = new Set<number>();
  for (const chunk of bindChunks(fileIds, 3)) {
    // '/' immediately follows '.' in SQLite BINARY order, regardless of the package's Unicode text.
    const rows = db.prepare(`
      SELECT DISTINCT file_id AS fileId FROM fact_marker
      WHERE kind IN (${FACT_MARKER_KIND.IMPORT}, ${FACT_MARKER_KIND.ANNOTATION}, ${FACT_MARKER_KIND.QUALIFIED_REF})
      AND (qualified_name=? OR (qualified_name>=? AND qualified_name<?))
      AND file_id IN ${inClause(chunk.length)}
    `).iterate(packageName, `${packageName}.`, `${packageName}/`, ...chunk) as Iterable<{ fileId: number | bigint }>;
    for (const row of rows) matched.add(toSafeInt(row.fileId));
  }
  return matched;
}

/** Name postings cover missing edges on additions, unresolved refs and ambiguous refs.
 * Each selected path also records whether its existing facts need a graph rewrite
 * even when re-resolution leaves its type refs unchanged. */
export function nameDependentPaths(
  db: IndexDatabase,
  before: ReadonlyMap<string, string>,
  after: ReadonlyMap<string, string>,
  packages: ReadonlyMap<string, string>,
  exclude: ReadonlySet<string>
): Map<string, boolean> {
  const paths = new Map<string, boolean>();
  const visibleFrom = changedNamePackages(before, after, packages);
  if (visibleFrom.size === 0) return paths;
  const candidates = collectNameCandidates(db, visibleFrom, exclude);
  const ambiguous = candidates.size > DELTA_INPUT_LIMIT
    ? stableConstructorAmbiguity(db, visibleFrom.keys(), exclude)
    : new Set<string>();
  const remainingByPackage = new Map<string, Map<number, string>>();
  for (const [relativePath, candidate] of candidates) {
    if (candidate.packages.has(candidate.packageName) || candidate.packages.has("") || candidate.repoWide
      || [...candidate.ctorNames].some(name => !ambiguous.has(name))) {
      paths.set(relativePath, candidate.repoWide || candidate.ctorNames.size > 0);
      continue;
    }
    for (const packageName of candidate.packages) {
      const group = remainingByPackage.get(packageName) ?? new Map<number, string>();
      group.set(candidate.fileId, relativePath);
      remainingByPackage.set(packageName, group);
    }
  }
  for (const [packageName, group] of remainingByPackage) {
    const uncheckedIds = [...group].filter(([, relativePath]) => !paths.has(relativePath)).map(([fileId]) => fileId);
    for (const fileId of matchingPackageFileIds(db, packageName, uncheckedIds)) {
      const relativePath = group.get(fileId);
      if (relativePath === undefined) continue;
      const candidate = candidates.get(relativePath);
      if (candidate) paths.set(relativePath, candidate.ctorNames.size > 0);
    }
  }
  return paths;
}

/** What other files' resolution reads from a declaration: all but its body and positions. */
const INTERFACE_IGNORED = new Set(["range", "nameRange", "bodyRange", "argumentsStartLine", "capturedSignature", "leadingComments", "callSites", "localTypes"]);

// A method list change does not change the binding of the owner type. Direct
// method edges and receiverCallerPaths below cover changed overloads, including
// ambiguous sites without a method edge. Field changes still invalidate the owner.
const TYPE_EXPORT_IGNORED = new Set([...INTERFACE_IGNORED, "methodIds"]);

/** Compare the resolved interface of each declaration. */
export function changedExportIds(before: JavaFileBundle | undefined, after: JavaFileBundle | undefined): { oldIds: string[]; newIds: string[] } {
  const declarations = (bundle: JavaFileBundle | undefined) => new Map([
    ...(bundle?.types ?? []).map(type => [type.typeId, shapeOf(type, TYPE_EXPORT_IGNORED)] as const),
    ...(bundle?.methods ?? []).map(method => [method.methodId, shapeOf(method, INTERFACE_IGNORED)] as const),
    ...(bundle?.fields ?? []).map(field => [field.fieldId, shapeOf(field, INTERFACE_IGNORED)] as const)
  ]);
  const left = declarations(before), right = declarations(after);
  const moved = new Set([...left.keys(), ...right.keys()].filter(id => left.get(id) !== right.get(id)));
  return { oldIds: [...left.keys()].filter(id => moved.has(id)), newIds: [...right.keys()].filter(id => moved.has(id)) };
}

/** `star`/`names`: the type's resolved interface moved (all of it, or these
 * members). `dispatchStar`/`dispatchNames`: the part addCallEdges reads. */
export type TypeChange = {
  star: boolean;
  names: Set<string>;
  dispatchStar: boolean;
  dispatchNames: Set<string>;
  lookupKeys: Set<string>;
  parentsBefore: Set<string>;
  parentsAfter: Set<string>;
};
const TYPE_IGNORED = new Set([...INTERFACE_IGNORED, "methodIds", "fieldIds"]);
const shapeOf = (value: unknown, ignored: ReadonlySet<string>): string => JSON.stringify(value, (key, item) => ignored.has(key) ? undefined : item);
const repoParents = (type: JavaTypeFacts | undefined): Set<string> =>
  new Set((type ? [...type.extends, ...type.implements] : []).flatMap(ref => ref.resolution.state === "RESOLVED_REPO" ? [ref.resolution.typeId] : []));

/**
 * The declared types whose resolved interface differs between two versions
 * of one file: `star` when the type itself changed (added, removed,
 * modifiers, supertypes), otherwise the names of its changed members; the
 * dispatch fields keep only what call edges read (dispatchMethodShape).
 */
export function typeChanges(before: JavaFileBundle | undefined, after: JavaFileBundle | undefined): Map<string, TypeChange> {
  const pairs = new Map<string, [JavaTypeFacts | undefined, JavaTypeFacts | undefined]>();
  for (const type of before?.types ?? []) pairs.set(type.typeId, [type, undefined]);
  for (const type of after?.types ?? []) pairs.set(type.typeId, [pairs.get(type.typeId)?.[0], type]);
  const changes = new Map<string, TypeChange>();
  const changeOf = (typeId: string, star: boolean): TypeChange => {
    const found = changes.get(typeId);
    if (found) { found.star ||= star; return found; }
    const [left, right] = pairs.get(typeId) ?? [undefined, undefined];
    const created = { star, names: new Set<string>(), dispatchStar: false, dispatchNames: new Set<string>(), lookupKeys: new Set<string>(),
      parentsBefore: repoParents(left), parentsAfter: repoParents(right) };
    changes.set(typeId, created);
    return created;
  };
  for (const [typeId, [left, right]] of pairs) {
    if (left && right && shapeOf(left, TYPE_IGNORED) === shapeOf(right, TYPE_IGNORED)) continue;
    changeOf(typeId, true).dispatchStar ||= !left || !right || dispatchTypeShape(left) !== dispatchTypeShape(right);
  }
  trackChangedMembers(before, after, typeId => changeOf(typeId, false));
  return changes;
}

const callKey = (name: string, arity: number): string => `${name}/${arity}`;

function trackChangedMembers(
  before: JavaFileBundle | undefined,
  after: JavaFileBundle | undefined,
  changeOf: (typeId: string) => TypeChange
): void {
  type Member = { owner: string; name: string; shape: string; dispatch?: string; invocation?: { key: string; shape: string } };
  const members = (bundle: JavaFileBundle | undefined) => new Map<string, Member>([
    ...(bundle?.methods ?? []).map(method => {
      const dispatch = dispatchMethodShape(method);
      // Exact overload matching can distinguish raw from parameterized types with the same erased signature.
      const parameterized = method.parameters.some(parameter => parameter.type.typeArguments.length > 0);
      const invocation = method.constructor ? undefined : { key: callKey(method.name, method.parameters.length), shape: `${dispatch}/${parameterized}` };
      return [method.methodId, { owner: method.ownerTypeId, name: method.name, shape: shapeOf(method, INTERFACE_IGNORED), dispatch, invocation }] as const;
    }),
    ...(bundle?.fields ?? []).map(field => [field.fieldId, { owner: field.ownerTypeId, name: field.name, shape: shapeOf(field, INTERFACE_IGNORED) }] as const)
  ]);
  const trackMember = (member: Member | undefined, dispatchMoved: boolean, invocationMoved: boolean): void => {
    if (!member) return;
    const change = changeOf(member.owner);
    change.names.add(member.name);
    if (dispatchMoved && member.dispatch !== undefined) change.dispatchNames.add(member.name);
    if (invocationMoved && member.invocation) change.lookupKeys.add(member.invocation.key);
  };
  const left = members(before), right = members(after);
  for (const id of new Set([...left.keys(), ...right.keys()])) {
    const was = left.get(id), now = right.get(id);
    if (was && now && was.shape === now.shape && was.owner === now.owner) continue;
    const ownerMoved = was?.owner !== now?.owner;
    const dispatchMoved = ownerMoved || was?.dispatch !== now?.dispatch;
    const invocationMoved = ownerMoved || was?.invocation?.shape !== now?.invocation?.shape;
    trackMember(was, dispatchMoved, invocationMoved);
    trackMember(now, dispatchMoved, invocationMoved);
  }
}

/** A formerly ambiguous call has no method edge. Start at the recorded receiver type references. */
function receiverCallerPaths(
  db: IndexDatabase,
  parents: ReadonlyMap<number, ReadonlySet<number>>,
  changes: ReadonlyMap<number, ReadonlySet<string> | "*">,
  exclude: ReadonlySet<string>
): string[] {
  const receiverKeys = new Map<number, Set<string> | "*">();
  for (const receiver of new Set([...changes.keys(), ...parents.keys()])) {
    const keys = new Set<string>();
    const pending = new Set([receiver]);
    for (const owner of pending) {
      const moved = changes.get(owner);
      if (moved === "*") { receiverKeys.set(receiver, "*"); break; }
      for (const key of moved ?? []) keys.add(key);
      for (const ancestor of parents.get(owner) ?? []) pending.add(ancestor);
    }
    if (keys.size > 0 && !receiverKeys.has(receiver)) receiverKeys.set(receiver, keys);
  }
  // Only the sites are needed. Loading the whole bundle holds all unrelated edges
  // and declarations of every consumer until this delta finishes.
  const methods = prepareCached(db, "SELECT m.facts FROM method m JOIN file f ON f.id=m.file_id WHERE f.path=?");
  const affected = (site: JavaMethodFacts["callSites"][number]) => {
    const resolution = site.receiverDeclaredType?.resolution;
    if (resolution?.state !== "RESOLVED_REPO" || (site.kind !== "METHOD_INVOCATION" && site.kind !== "METHOD_REFERENCE")) return false;
    const receiver = symId(db, resolution.typeId);
    const keys = receiver === undefined ? undefined : receiverKeys.get(receiver);
    if (!keys || keys === "*") return keys === "*";
    // Method references require a unique name even across different arities.
    return site.kind === "METHOD_REFERENCE"
      ? [...keys].some(key => key.startsWith(`${site.name}/`))
      : keys.has(callKey(site.name, site.arity));
  };
  return dependentPathsForSymbols(db, [...receiverKeys.keys()], exclude).filter(relativePath => {
    for (const row of methods.iterate(relativePath)) {
      if (row.facts === undefined) throw new Error("missing method facts");
      if (decodeFacts<JavaMethodFacts>(row.facts).callSites.some(affected)) return true;
    }
    return false;
  });
}

export function dependentPaths(db: IndexDatabase, ids: readonly string[], exclude: ReadonlySet<string>): string[] {
  const syms = ids.map(id => symId(db, id)).filter((sym): sym is number => sym !== undefined);
  return dependentPathsForSymbols(db, syms, exclude);
}

function dependentPathsForSymbols(db: IndexDatabase, syms: readonly number[], exclude: ReadonlySet<string>): string[] {
  const paths = new Set<string>();
  for (const chunk of bindChunks(syms, 0)) {
    const rows = db.prepare(
      `SELECT DISTINCT f.path AS path FROM edge e JOIN file f ON f.id=e.file_id WHERE e.to_sym IN ${inClause(chunk.length)}`
    ).all(...chunk) as Array<{ path: string }>;
    for (const row of rows) {
      if (!exclude.has(row.path)) paths.add(row.path);
    }
  }
  return [...paths];
}

/** Resolved EXTENDS/IMPLEMENTS edges of transitively affected subtypes from the previous index. */
function descendants(db: IndexDatabase, roots: readonly number[], parents?: Map<number, Set<number>>): Set<string> {
  const kinds = ["EXTENDS", "IMPLEMENTS"].map(kind => symId(db, kind)).filter((sym): sym is number => sym !== undefined);
  let frontier = roots;
  const seen = new Set(frontier);
  const paths = new Set<string>();
  if (kinds.length === 0) return paths;
  while (frontier.length > 0) {
    const next: number[] = [];
    for (const chunk of bindChunks(frontier, kinds.length)) {
      const rows = db.prepare(
        `SELECT e.from_sym AS sym, e.to_sym AS parent, f.path AS path FROM edge e JOIN file f ON f.id=e.file_id
         WHERE e.to_sym IN ${inClause(chunk.length)} AND e.kind_sym IN ${inClause(kinds.length)}`
      ).all(...chunk, ...kinds) as Array<{ sym: number | bigint; parent: number | bigint; path: string }>;
      for (const row of rows) {
        paths.add(row.path);
        const sym = toSafeInt(row.sym);
        if (parents) {
          const links = parents.get(sym) ?? new Set<number>();
          links.add(toSafeInt(row.parent));
          parents.set(sym, links);
        }
        if (!seen.has(sym)) { seen.add(sym); next.push(sym); }
      }
    }
    frontier = next;
  }
  return paths;
}

/** Files with a static edge to a method of `typeId` named in `names` ("*": any of its methods). */
function callerPaths(db: IndexDatabase, typeId: string, names: ReadonlySet<string> | "*", exclude: ReadonlySet<string>): string[] {
  const owner = typeof typeId === "string" ? symId(db, typeId) : undefined;
  if (owner === undefined || names !== "*" && names.size === 0) return [];
  const paths = new Set<string>();
  const collect = (rows: Array<{ path: string }>) => { for (const row of rows) if (!exclude.has(row.path)) paths.add(row.path); };
  const sql = "SELECT DISTINCT f.path AS path FROM method m JOIN edge e ON e.to_sym=m.sym JOIN file f ON f.id=e.file_id WHERE m.owner_sym=?";
  if (names === "*") collect(prepareCached(db, sql).all(owner) as Array<{ path: string }>);
  else for (const chunk of bindChunks([...names], 1)) collect(db.prepare(`${sql} AND m.name IN ${inClause(chunk.length)}`).all(owner, ...chunk) as Array<{ path: string }>);
  return [...paths];
}

export function resolveHierarchyDependencies(
  db: IndexDatabase,
  moved: ReadonlyArray<{ path: string; changes: ReadonlyMap<string, TypeChange> }>,
  rewritten: ReadonlySet<string>,
  gone: ReadonlySet<string>
): { changedTypes: ReadonlyMap<string, string>; hierarchyPaths: string[]; receiverPaths: string[] } {
  const changedTypes = new Map<string, string>();
  const hierarchyRoots: number[] = [];
  const lookupChanges = new Map<number, ReadonlySet<string> | "*">();
  for (const item of moved) for (const [typeId, change] of item.changes) {
    changedTypes.set(typeId, item.path);
    const symbol = symId(db, typeId);
    if (symbol === undefined) continue;
    hierarchyRoots.push(symbol);
    if (change.dispatchStar || JSON.stringify([...change.parentsBefore]) !== JSON.stringify([...change.parentsAfter])) lookupChanges.set(symbol, "*");
    else if (change.lookupKeys.size > 0) lookupChanges.set(symbol, change.lookupKeys);
  }
  const parentLinks = lookupChanges.size > 0 ? new Map<number, Set<number>>() : undefined;
  const hierarchyPaths = [...descendants(db, hierarchyRoots, parentLinks)].filter(relativePath => !gone.has(relativePath));
  const receiverPaths = parentLinks
    ? receiverCallerPaths(db, parentLinks, lookupChanges, new Set([...gone, ...rewritten, ...hierarchyPaths]))
    : [];
  return { changedTypes, hierarchyPaths, receiverPaths };
}

/**
 * Files whose call edges read a method or type that moved (addCallEdges):
 * the call kind and DISPATCHES_TO set of a call read the callee, its owner
 * type, and the methods of the owner's first MAX_DISPATCH direct
 * implementers by typeId. So callers of a changed type's dispatch-relevant
 * members re-graph, and so do callers of each direct supertype that the
 * type joins, leaves or keeps with changed members - only while it ranks
 * among that supertype's first MAX_DISPATCH implementers before or after the
 * job: the first MAX_DISPATCH of a set can only move with a member that
 * ranks there. Run after edges are rebuilt, so implementer sets are final;
 * the job-start sets are those minus joiners plus leavers.
 */
export function dispatchDependents(db: IndexDatabase, changes: ReadonlyArray<Map<string, TypeChange>>, exclude: ReadonlySet<string>): Set<string> {
  const store = new SqlFactsStore(db, { factsAreImmutable: true });
  const joined = new Map<string, Set<string>>(), left = new Map<string, Set<string>>();
  const note = (map: Map<string, Set<string>>, parent: string, typeId: string) => map.set(parent, (map.get(parent) ?? new Set()).add(typeId));
  for (const fileChanges of changes) for (const [typeId, change] of fileChanges) {
    for (const parent of change.parentsAfter) if (!change.parentsBefore.has(parent)) note(joined, parent, typeId);
    for (const parent of change.parentsBefore) if (!change.parentsAfter.has(parent)) note(left, parent, typeId);
  }
  const sets = new Map<string, { before: string[]; after: string[] }>();
  const implementerSets = (parent: string) => {
    let found = sets.get(parent);
    if (!found) {
      const after = store.implementers(parent, Number.POSITIVE_INFINITY).map(type => type.typeId);
      const joiners = joined.get(parent) ?? new Set<string>();
      found = { before: [...after.filter(typeId => !joiners.has(typeId)), ...(left.get(parent) ?? [])], after };
      sets.set(parent, found);
    }
    return found;
  };
  // addCallEdges orders implementers by JS string comparison of typeIds.
  const ranks = (members: readonly string[], typeId: string) => members.filter(other => other !== typeId && other < typeId).length < MAX_DISPATCH;
  const paths = new Set<string>();
  const callers = (typeId: string, names: ReadonlySet<string> | "*") => { for (const relativePath of callerPaths(db, typeId, names, exclude)) paths.add(relativePath); };
  for (const fileChanges of changes) for (const [typeId, change] of fileChanges) {
    callers(typeId, change.dispatchStar ? "*" : change.dispatchNames);
    for (const parent of new Set([...change.parentsBefore, ...change.parentsAfter])) {
      const was = change.parentsBefore.has(parent), is = change.parentsAfter.has(parent);
      const { before, after } = implementerSets(parent);
      if (!(was && ranks(before, typeId)) && !(is && ranks(after, typeId))) continue;
      callers(parent, was !== is ? "*" : change.dispatchNames);
    }
  }
  return paths;
}
