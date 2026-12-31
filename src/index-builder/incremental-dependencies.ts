import type {
  JavaAnnotationFact,
  JavaCallSiteFact,
  JavaFileBundle,
  JavaMethodFacts,
  JavaTypeFacts,
  JavaTypeParameterFact,
  JavaTypeRef
} from "../java-index/index-types.js";
import { bindChunks, inClause, prepareCached, toSafeInt, type IndexDatabase } from "../java-index/sql/driver.js";
import { prefixUpperBound, SqlFactsStore } from "../java-index/sql/facts-store.js";
import { decodeFacts } from "../java-index/sql/rows.js";
import { FACT_MARKER_KIND } from "../java-index/sql/schema.js";
import { symId } from "../java-index/sql/sym.js";
import { MAX_DISPATCH, dispatchMethodShape, dispatchTypeShape } from "../java-knowledge/call-resolver.js";
import { repositoryEntityNames } from "../java-knowledge/persistence-edge-builder.js";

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

const NAME_DEPENDENT_MARKER_KINDS = [
  FACT_MARKER_KIND.IMPORT,
  FACT_MARKER_KIND.ANNOTATION,
  FACT_MARKER_KIND.QUALIFIED_REF
] as const;

/** Candidate file IDs whose indexed fact_marker rows reference `packageName` (prefix `packageName.` or exact `packageName`). */
export function factMarkerMatchesPackage(
  db: IndexDatabase,
  packageName: string,
  fileIds: readonly number[]
): Set<number> {
  const matched = new Set<number>();
  if (fileIds.length === 0) return matched;
  const prefix = `${packageName}.`;
  const upper = prefixUpperBound(prefix);
  const recordRows = (rows: Array<{ fileId: unknown }>): void => {
    for (const row of rows) matched.add(toSafeInt(row.fileId as number | bigint));
  };
  for (const kind of NAME_DEPENDENT_MARKER_KINDS) {
    const remaining = matched.size === 0 ? fileIds : fileIds.filter(id => !matched.has(id));
    if (remaining.length === 0) break;
    const prefixExtraBinds = upper === undefined ? 2 : 3;
    for (const chunk of bindChunks(remaining, prefixExtraBinds)) {
      const sql = upper === undefined
        ? `SELECT DISTINCT file_id AS fileId FROM fact_marker WHERE kind=? AND qualified_name>=? AND file_id IN ${inClause(chunk.length)}`
        : `SELECT DISTINCT file_id AS fileId FROM fact_marker WHERE kind=? AND qualified_name>=? AND qualified_name<? AND file_id IN ${inClause(chunk.length)}`;
      const rows = (upper === undefined
        ? db.prepare(sql).all(kind, prefix, ...chunk)
        : db.prepare(sql).all(kind, prefix, upper, ...chunk)) as Array<{ fileId: unknown }>;
      recordRows(rows);
    }
    const afterPrefix = remaining.filter(id => !matched.has(id));
    if (afterPrefix.length === 0) continue;
    for (const chunk of bindChunks(afterPrefix, 2)) {
      const rows = db.prepare(
        `SELECT DISTINCT file_id AS fileId FROM fact_marker WHERE kind=? AND qualified_name=? AND file_id IN ${inClause(chunk.length)}`
      ).all(kind, packageName, ...chunk) as Array<{ fileId: unknown }>;
      recordRows(rows);
    }
  }
  return matched;
}

function isRepoWideTypeRef(ref: JavaTypeRef, name: string): boolean {
  if (ref.simpleName === name) {
    const { resolution } = ref;
    // Graph builders look up anything not bound in the repo or outside it by its simple name.
    if (
      resolution.state === "AMBIGUOUS"
      || resolution.state === "UNRESOLVED"
      || resolution.state === "TYPE_VARIABLE"
      || (resolution.state === "RESOLVED_REPO" && resolution.strategy === "REPO_UNIQUE_SIMPLE_NAME")
    ) {
      return true;
    }
  }
  for (const arg of ref.typeArguments) {
    if (isRepoWideTypeRef(arg, name)) return true;
  }
  return false;
}

function hasRepoWideTypeRef(refs: readonly JavaTypeRef[], name: string): boolean {
  for (const ref of refs) {
    if (isRepoWideTypeRef(ref, name)) return true;
  }
  return false;
}

function hasRepoWideTypeParams(params: readonly JavaTypeParameterFact[], name: string): boolean {
  for (const param of params) {
    if (hasRepoWideTypeRef(param.bounds, name)) return true;
  }
  return false;
}

function hasUnqualifiedAnnotation(annotations: readonly JavaAnnotationFact[], name: string): boolean {
  for (const annotation of annotations) {
    if (annotation.name === name && annotation.qualifiedName === undefined) return true;
  }
  return false;
}

function hasRepoWideCallSite(callSites: readonly JavaCallSiteFact[], name: string, constructorAmbiguous: boolean): boolean {
  for (const site of callSites) {
    // `new N()` is resolved from its text when edges are built; the facts keep no resolution for it.
    if (!constructorAmbiguous && site.kind === "CONSTRUCTOR_INVOCATION" && site.name === name) return true;
    if (site.receiverDeclaredType && isRepoWideTypeRef(site.receiverDeclaredType, name)) return true;
    if (hasRepoWideTypeRef(site.argumentTypeHints, name)) return true;
  }
  return false;
}

/** Whether `bundle` binds `name` by a repo-wide simple-name lookup, or not at all: any declaration of `name` can change that. */
export function bindsByRepoWideName(bundle: JavaFileBundle | undefined, name: string, constructorAmbiguous = false): boolean {
  if (!bundle) return false;
  for (const type of bundle.types) {
    if (
      hasUnqualifiedAnnotation(type.annotations, name)
      || hasRepoWideTypeParams(type.typeParameters, name)
      || hasRepoWideTypeRef(type.extends, name)
      || hasRepoWideTypeRef(type.implements, name)
      || hasRepoWideTypeRef(type.permits, name)
    ) {
      return true;
    }
  }
  for (const field of bundle.fields) {
    if (hasUnqualifiedAnnotation(field.annotations, name) || isRepoWideTypeRef(field.type, name)) return true;
  }
  for (const method of bundle.methods) {
    if (
      hasUnqualifiedAnnotation(method.annotations, name)
      || hasRepoWideTypeParams(method.typeParameters, name)
      || (method.returnType !== undefined && isRepoWideTypeRef(method.returnType, name))
      || hasRepoWideTypeRef(method.throws, name)
      || hasRepoWideTypeRef(method.localTypes, name)
      || hasRepoWideCallSite(method.callSites, name, constructorAmbiguous)
    ) {
      return true;
    }
    for (const parameter of method.parameters) {
      if (hasUnqualifiedAnnotation(parameter.annotations, name) || isRepoWideTypeRef(parameter.type, name)) return true;
    }
  }
  return repositoryEntityNames(bundle).includes(name);
}
