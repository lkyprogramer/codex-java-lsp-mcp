// input: JavaFileBundle (raw facts + static edges) from JavaIndexClient.queryFiles.
// output: Plain-data, framework-agnostic declaration projection with resolved
//         annotation/type FQNs joined in, for adapter packs (Task 27 Slice C/D)
//         to read without touching JavaFileBundle/JavaTypeRef/StaticEdge directly.
// pos: Task 27 Slice B - deliberately has no framework-specific vocabulary
//      (no "spring" anywhere): that belongs to the adapter packs this feeds.
import { sourceRangesEqual, type SourceRange } from "../runtime/source-range.js";
import type {
  IndexedReference,
  JavaAnnotationFact,
  JavaCallSiteKind,
  JavaFieldFacts,
  JavaFileBundle,
  JavaImportFact,
  JavaMethodFacts,
  JavaSourceSet,
  JavaTypeFacts,
  JavaTypeKind,
  JavaTypeRef,
  StaticEdge,
  TypeResolutionStrategy
} from "../java-index/index-types.js";
import type { MyBatisMapperResourceFacts } from "../java-index/mybatis-types.js";
import { javaParameterId, METHOD_ID_PREFIX, splitOwnerMemberKey } from "../java-index/stable-id.js";

export type FrameworkAnnotation = {
  name: string;
  /**
   * Only set when the name resolved to a RESOLVED_REPO or EXTERNAL target -
   * an ambiguous or unimported annotation has no resolvedFqn and must not be
   * treated as an exact signal by a consumer (per the resolver's existing
   * "no guessing" contract, reused unchanged from Task 17/18 here).
   */
  resolvedFqn?: string;
  argumentsText?: string;
};

export type FrameworkTypeRef = {
  text: string;
  resolvedFqn?: string;
  /** Only set alongside resolvedFqn - a QUALIFIED/EXPLICIT_IMPORT/SAME_PACKAGE/ENCLOSING_TYPE/JAVA_LANG resolution is high-confidence; WILDCARD_IMPORT/REPO_UNIQUE_SIMPLE_NAME is a fallback strategy a consumer may want to discount. */
  strategy?: TypeResolutionStrategy;
  typeArguments: FrameworkTypeRef[];
  arrayDepth: number;
};

export type FrameworkImport = Pick<JavaImportFact, "qualifiedName" | "wildcard" | "static">;

export type FrameworkParameter = {
  name: string;
  type: FrameworkTypeRef;
  varargs: boolean;
  annotations: FrameworkAnnotation[];
};

export type FrameworkCallSite = {
  kind: JavaCallSiteKind;
  name: string;
  arity: number;
  receiverText?: string;
  receiverDeclaredType?: FrameworkTypeRef;
  /** Aligned by index with the call's argument list - see JavaCallSiteFact.argumentTypeHints. */
  argumentTypeHints: FrameworkTypeRef[];
  range: SourceRange;
};

export type FrameworkMethodDeclaration = {
  methodId: string;
  ownerTypeId: string;
  /** Repo-relative path of the file this method is declared in - declarationsById's point lookups (e.g. resolvedCallees' targets) have no other way to name the file an EvidenceSignal.candidateFile must point at. */
  relativePath: string;
  name: string;
  constructor: boolean;
  /** Full declaration/body range, used to confine method-level adapter evidence to a method anchor. */
  range: SourceRange;
  annotations: FrameworkAnnotation[];
  parameters: FrameworkParameter[];
  /** Absent for void methods and constructors - mirrors JavaMethodFacts.returnType's own "no entry for void" convention, so a caller can gate on presence alone. */
  returnType?: FrameworkTypeRef;
  callSites: FrameworkCallSite[];
};

export type FrameworkFieldDeclaration = {
  fieldId: string;
  ownerTypeId: string;
  relativePath: string;
  name: string;
  type: FrameworkTypeRef;
  annotations: FrameworkAnnotation[];
};

export type FrameworkTypeDeclaration = {
  typeId: string;
  fqn?: string;
  relativePath: string;
  simpleName: string;
  kind: JavaTypeKind;
  annotations: FrameworkAnnotation[];
  methodIds: string[];
  fieldIds: string[];
  /** The extends clause's type ref(s) - a class has at most one, an interface may have several. Each ref's own resolvedFqn/typeArguments resolve independently (e.g. an external generic base with a repo-resolved type argument), same as any other FrameworkTypeRef. */
  extends: FrameworkTypeRef[];
  implements: FrameworkTypeRef[];
};

export type FrameworkDeclarations = {
  types: FrameworkTypeDeclaration[];
  methods: FrameworkMethodDeclaration[];
  fields: FrameworkFieldDeclaration[];
  /** Ids that were requested but could not be resolved to a declaration. Always empty for frameworkFactsFor's whole-file result. */
  missingIds: string[];
  /**
   * True when declarationsById was asked for more ids than
   * MAX_DECLARATION_IDS allows and the excess were never looked up at all -
   * distinct from missingIds, which means "looked up, not found". Always
   * false for frameworkFactsFor's whole-file result (nothing was capped).
   */
  truncated: boolean;
};

export type FrameworkFileFacts = FrameworkDeclarations & {
  relativePath: string;
  module: string;
  sourceSet: JavaSourceSet;
  packageName: string;
  imports: FrameworkImport[];
  /**
   * COMPLETE for a clean parse, PARTIAL for a recovered one, DEGRADED when
   * no facts could be trusted. Derived from this file's own parseState only
   * - it does NOT detect a sibling-worktree-seeded RELINK_ONLY window
   * (index-store.ts's dropOwnedEdges), where this file's own facts parsed
   * cleanly but its cross-file ANNOTATED_WITH edges were dropped pending
   * re-resolution, so every annotation here would join to no edge and look
   * indistinguishable from "genuinely has no resolvable annotation". A
   * caller that needs to trust an absence (not just use a presence) must
   * additionally check the request-level FrameworkIndexStatus.coverage
   * (RouterIndexStatus.coverage's existing root-generation invalidation
   * already covers this window) rather than relying on this field alone.
   */
  coverage: "COMPLETE" | "PARTIAL" | "DEGRADED";
};

export type FrameworkCallees = {
  callees: IndexedReference[];
  /** True when index-store.ts's callees() cap (80) may have hidden further callees - a caller relying on uniqueness (e.g. "exactly one resolved call target") must not trust a positive result when this is true. */
  truncated: boolean;
};

export type FrameworkIndexStatus = {
  coverage: "complete" | "partial" | "degraded";
};

/**
 * A type named in framework source text (a resolved FQN, an annotation class literal, MyBatis XML), as
 * the file `scopeFile` sees it. Adapters name targets this way instead of building lookup ids.
 */
export type FrameworkTypeName = { fqn: string; scopeFile?: string };

/** The one declaration a FrameworkTypeName resolves to. */
export type FrameworkTypeTarget = { typeId: string; relativePath: string };

export type FrameworkRepositoryFactMarkers = {
  importPrefixFound: boolean;
  annotationPrefixFound: boolean;
};

/**
 * Bounded, read-only, framework-agnostic view over JavaIndex facts. Adapter
 * packs (Slice D) read through this instead of RouterIndex/JavaIndexClient
 * directly, so they never see worker/snapshot internals and never issue an
 * unbounded query.
 */
export interface FrameworkIndexView {
  frameworkFactsFor(file: string, generation?: number): Promise<FrameworkFileFacts>;
  frameworkFactsForFiles(files: readonly string[], generation?: number): Promise<FrameworkFileFacts[]>;
  declarationsById(ids: readonly string[]): Promise<FrameworkDeclarations>;
  /**
   * Each name resolved from its scope file's module/source set (the resolver's visibility order), aligned
   * by index: undefined when no declaration, or more than one equally visible, answers it - never a guess.
   * At most MAX_DECLARATION_IDS_PER_CALL names per call; the rest come back undefined.
   */
  typesByName(names: readonly FrameworkTypeName[]): Promise<Array<FrameworkTypeTarget | undefined>>;
  resolvedCallees(methodId: string, limit?: number): Promise<FrameworkCallees>;
  resolvedCalleesFor(methodIds: readonly string[], limit?: number): Promise<Map<string, FrameworkCallees>>;
  repositoryMarkers(relativePaths: readonly string[]): Promise<Map<string, string>>;
  repositoryFactMarkers(input: { importPrefixes: readonly string[]; annotationPrefixes: readonly string[] }): Promise<FrameworkRepositoryFactMarkers>;
  methodsWithParameterTypes(typeFqns: readonly string[], limit?: number): Promise<FrameworkMethodDeclaration[]>;
  /** One MyBatis mapper resource per requested namespace - a namespace with no indexed resource, or resolved to a repo without any mapper XML, is simply absent from the returned map (not an error). */
  myBatisResourcesByNamespaces(namespaces: readonly string[]): Promise<Map<string, MyBatisMapperResourceFacts>>;
  frameworkStatus(): Promise<FrameworkIndexStatus>;
}

export const CALLEES_LIMIT_DEFAULT = 80;
export const MAX_FRAMEWORK_FACT_FILES = 200;
export const MAX_FRAMEWORK_CALLEE_METHODS = 512;
export const MAX_FRAMEWORK_MYBATIS_NAMESPACES = 256;

/**
 * declarationsById's own per-call cap (mirrors findTypeDefinitions' existing
 * `.slice(0, 64)` convention) - exported so a caller that expects to name
 * more than this many ids in one request (e.g. an adapter batching every
 * evidence target across up to MAX_FRAMEWORK_TRAVERSAL_FILES candidate
 * files) can chunk its own calls instead of silently losing ids past the
 * cap, the same way CALLEES_LIMIT_DEFAULT lets a caller reuse the router's
 * own bound rather than duplicating the number.
 */
export const MAX_DECLARATION_IDS_PER_CALL = 64;

/** The owning type id embedded in a "type:v2:"/"type-local:" id (itself) or a "field:"/"method:" id (the owner prefix before the member separator). v2 owner ids ("type:v2:<path>#<fqn>") embed one "#", so a member id carries a second "#" before its signature/name. undefined for anything else, including a pre-v2 "type:<fqn>" owner and a parameter id (declarationsById does not resolve those; parameters are reached via their owning method). */
export function ownerTypeIdOf(id: string): string | undefined {
  if (id.startsWith("type:v2:") || id.startsWith("type-local:")) return id;
  for (const prefix of ["field:", METHOD_ID_PREFIX]) {
    if (!id.startsWith(prefix)) continue;
    const split = splitOwnerMemberKey(id.slice(prefix.length));
    // A parameter id (method:<owner>#<sig>#p<N>, see javaParameterId) has a
    // "#" after the owner/member split - reject rather than resolve to the
    // enclosing method's owner type, since declarationsById only hydrates
    // types/methods/fields, not standalone parameters.
    if (!split || split.member.includes("#")) return undefined;
    return split.owner;
  }
  return undefined;
}

/** The repo-relative path embedded in a "type:v2:<path>#<fqn>" id, or undefined for any other id. */
export function relativePathOfNamedTypeId(typeId: string): string | undefined {
  if (!typeId.startsWith("type:v2:")) return undefined;
  const hash = typeId.indexOf("#");
  if (hash === -1) return undefined;
  try {
    return decodeURIComponent(typeId.slice("type:v2:".length, hash));
  } catch {
    return undefined;
  }
}

const TYPE_LOCAL_PATTERN = /^type-local:(.+):(\d+):(\d+)$/;

/** The repo-relative path embedded in a "type-local:<path>:<line>:<col>" id, or undefined for a "type:<fqn>" id (which carries no path - callers resolve those via a name lookup instead). */
export function relativePathOfLocalTypeId(typeId: string): string | undefined {
  const match = TYPE_LOCAL_PATTERN.exec(typeId);
  return match ? match[1] : undefined;
}

/** The bare fqn embedded in a "type:v2:<path>#<fqn>" id (escaped, decoded) or a legacy "type:<fqn>" id, or undefined for a "type-local:…" id. */
export function fqnOfTypeId(typeId: string): string | undefined {
  if (typeId.startsWith("type:v2:")) {
    const hash = typeId.indexOf("#");
    if (hash === -1) return undefined;
    try {
      return decodeURIComponent(typeId.slice(hash + 1));
    } catch {
      return undefined;
    }
  }
  return typeId.startsWith("type:") ? typeId.slice("type:".length) : undefined;
}

function resolvedFqnOfRef(ref: JavaTypeRef): string | undefined {
  if (ref.resolution.state === "EXTERNAL") return ref.resolution.qualifiedName;
  if (ref.resolution.state === "RESOLVED_REPO") return fqnOfTypeId(ref.resolution.typeId);
  return undefined;
}

function strategyOfRef(ref: JavaTypeRef): TypeResolutionStrategy | undefined {
  if (ref.resolution.state === "EXTERNAL" || ref.resolution.state === "RESOLVED_REPO") return ref.resolution.strategy;
  return undefined;
}

function toFrameworkTypeRef(ref: JavaTypeRef): FrameworkTypeRef {
  const resolvedFqn = resolvedFqnOfRef(ref);
  const strategy = strategyOfRef(ref);
  return {
    text: ref.text,
    ...(resolvedFqn ? { resolvedFqn } : {}),
    ...(strategy ? { strategy } : {}),
    typeArguments: ref.typeArguments.map(toFrameworkTypeRef),
    arrayDepth: ref.arrayDepth
  };
}

/** external:<fqn> / type:<fqn> edge targets both resolve to a plain fqn string here - type-local: targets (an annotation type that is itself a local/anonymous declaration) are left unresolved rather than guessed, consistent with the resolver's existing contract. */
function resolvedFqnOfAnnotatedWithTarget(toId: string): string | undefined {
  if (toId.startsWith("external:")) return toId.slice("external:".length);
  return fqnOfTypeId(toId);
}

/** Deduplicates and bounds requested declaration ids and their addressable relative paths. */
export function planDeclarationLookup(ids: readonly string[], maxPaths: number): {
  boundedIds: string[];
  overflowIds: string[];
  boundedPaths: string[];
  pathById: Map<string, string>;
  truncated: boolean;
} {
  const uniqueIds = [...new Set(ids)];
  const boundedIds = uniqueIds.slice(0, MAX_DECLARATION_IDS_PER_CALL);
  const pathById = new Map<string, string>();
  const boundedPaths = new Set<string>();
  for (const id of boundedIds) {
    const ownerTypeId = ownerTypeIdOf(id);
    const relativePath = ownerTypeId && (relativePathOfLocalTypeId(ownerTypeId) ?? relativePathOfNamedTypeId(ownerTypeId));
    if (!relativePath) continue;
    if (boundedPaths.size < maxPaths || boundedPaths.has(relativePath)) {
      boundedPaths.add(relativePath);
      pathById.set(id, relativePath);
    }
  }
  return {
    boundedIds,
    overflowIds: uniqueIds.slice(MAX_DECLARATION_IDS_PER_CALL),
    boundedPaths: [...boundedPaths],
    pathById,
    truncated: uniqueIds.length > MAX_DECLARATION_IDS_PER_CALL
  };
}

type AnnotatedWithEdgeLike = {
  readonly fromId: string;
  readonly toId: string;
  readonly range?: SourceRange;
};

function toFrameworkAnnotations(
  ownerId: string,
  annotations: readonly JavaAnnotationFact[],
  annotatedWithByFromId: ReadonlyMap<string, readonly AnnotatedWithEdgeLike[]>
): FrameworkAnnotation[] {
  const edges = annotatedWithByFromId.get(ownerId) ?? [];
  // annotationEdges() pushes at most one ANNOTATED_WITH edge per annotation,
  // skipping unresolvable ones entirely (Task 17/18's "no guessing"
  // contract) - so edge count can be less than annotation count, and a
  // positional index into `edges` would misalign after the first skip. Match
  // by range instead: both sides retain the same annotation AST node's range.
  return annotations.map(annotation => {
    const edge = edges.find(e => sourceRangesEqual(e.range, annotation.range));
    return {
      name: annotation.name,
      ...(edge ? { resolvedFqn: resolvedFqnOfAnnotatedWithTarget(edge.toId) } : {}),
      ...(annotation.argumentsText ? { argumentsText: annotation.argumentsText } : {})
    };
  });
}

function annotatedWithEdgesByFromId(edges: readonly StaticEdge[]): Map<string, StaticEdge[]> {
  const byFromId = new Map<string, StaticEdge[]>();
  for (const edge of edges) {
    if (edge.kind !== "ANNOTATED_WITH") continue;
    const list = byFromId.get(edge.fromId);
    if (list) list.push(edge);
    else byFromId.set(edge.fromId, [edge]);
  }
  return byFromId;
}

/** COMPLETE for a clean parse, PARTIAL for a recovered one (some facts may be missing/wrong), DEGRADED when nothing in this file's facts can be trusted. */
function coverageOfParseState(parseState: "COMPLETE" | "RECOVERED" | "FAILED"): "COMPLETE" | "PARTIAL" | "DEGRADED" {
  if (parseState === "COMPLETE") return "COMPLETE";
  if (parseState === "RECOVERED") return "PARTIAL";
  return "DEGRADED";
}

/**
 * Projects one file's raw bundle into the plain-data declaration shape
 * adapter packs read. Pure and total: every type/method/field in the bundle
 * is included, `missingIds` is always empty (nothing was "requested").
 */
export function bundleToFrameworkFileFacts(bundle: JavaFileBundle): FrameworkFileFacts {
  const declarations = bundleToDeclarations(bundle);
  return {
    ...declarations,
    relativePath: bundle.file.relativePath,
    module: bundle.file.module,
    sourceSet: bundle.file.sourceSet,
    packageName: bundle.file.packageName,
    imports: bundle.file.imports.map(({ qualifiedName, wildcard, static: isStatic }) => ({ qualifiedName, wildcard, static: isStatic })),
    coverage: coverageOfParseState(bundle.file.parseState)
  };
}

/**
 * Same projection as bundleToFrameworkFileFacts, but filtered down to just
 * the requested ids (declarationsById's contract: return exactly what was
 * asked for, not every declaration in whichever files happened to be
 * fetched to answer the request). ids not found in any of the given bundles
 * are reported in missingIds instead of silently omitted.
 */
export function bundlesToRequestedDeclarations(
  bundles: readonly (JavaFileBundle | FrameworkDeclarations)[],
  requestedIds: readonly string[]
): FrameworkDeclarations {
  const typesById = new Map<string, FrameworkTypeDeclaration>();
  const methodsById = new Map<string, FrameworkMethodDeclaration>();
  const fieldsById = new Map<string, FrameworkFieldDeclaration>();
  for (const bundle of bundles) {
    const declarations = "file" in bundle ? bundleToDeclarations(bundle) : bundle;
    for (const type of declarations.types) typesById.set(type.typeId, type);
    for (const method of declarations.methods) methodsById.set(method.methodId, method);
    for (const field of declarations.fields) fieldsById.set(field.fieldId, field);
  }
  const types: FrameworkTypeDeclaration[] = [];
  const methods: FrameworkMethodDeclaration[] = [];
  const fields: FrameworkFieldDeclaration[] = [];
  const missingIds: string[] = [];
  for (const id of requestedIds) {
    const type = typesById.get(id);
    if (type) { types.push(type); continue; }
    const method = methodsById.get(id);
    if (method) { methods.push(method); continue; }
    const field = fieldsById.get(id);
    if (field) { fields.push(field); continue; }
    missingIds.push(id);
  }
  return { types, methods, fields, missingIds, truncated: false };
}

export function toFrameworkTypeDeclaration(
  type: JavaTypeFacts,
  relativePath: string,
  annotatedWithByFromId: ReadonlyMap<string, readonly AnnotatedWithEdgeLike[]>
): FrameworkTypeDeclaration {
  return {
    typeId: type.typeId,
    ...(type.fqn ? { fqn: type.fqn } : {}),
    relativePath,
    simpleName: type.simpleName,
    kind: type.kind,
    annotations: toFrameworkAnnotations(type.typeId, type.annotations, annotatedWithByFromId),
    methodIds: type.methodIds,
    fieldIds: type.fieldIds,
    extends: type.extends.map(toFrameworkTypeRef),
    implements: type.implements.map(toFrameworkTypeRef)
  };
}

export function toFrameworkFieldDeclaration(
  field: JavaFieldFacts,
  relativePath: string,
  annotatedWithByFromId: ReadonlyMap<string, readonly AnnotatedWithEdgeLike[]>
): FrameworkFieldDeclaration {
  return {
    fieldId: field.fieldId,
    ownerTypeId: field.ownerTypeId,
    relativePath,
    name: field.name,
    type: toFrameworkTypeRef(field.type),
    annotations: toFrameworkAnnotations(field.fieldId, field.annotations, annotatedWithByFromId)
  };
}

export function toFrameworkMethodDeclaration(
  method: JavaMethodFacts,
  relativePath: string,
  annotatedWithByFromId: ReadonlyMap<string, readonly AnnotatedWithEdgeLike[]>
): FrameworkMethodDeclaration {
  return {
    methodId: method.methodId,
    ownerTypeId: method.ownerTypeId,
    relativePath,
    name: method.name,
    constructor: method.constructor,
    range: method.range,
    annotations: toFrameworkAnnotations(method.methodId, method.annotations, annotatedWithByFromId),
    ...(method.returnType ? { returnType: toFrameworkTypeRef(method.returnType) } : {}),
    parameters: method.parameters.map((param, index) => ({
      name: param.name,
      type: toFrameworkTypeRef(param.type),
      varargs: param.varargs,
      annotations: toFrameworkAnnotations(
        javaParameterId(method.methodId, index),
        param.annotations,
        annotatedWithByFromId
      )
    })),
    callSites: method.callSites.map(callSite => ({
      kind: callSite.kind,
      name: callSite.name,
      arity: callSite.arity,
      ...(callSite.receiverText ? { receiverText: callSite.receiverText } : {}),
      ...(callSite.receiverDeclaredType ? { receiverDeclaredType: toFrameworkTypeRef(callSite.receiverDeclaredType) } : {}),
      argumentTypeHints: callSite.argumentTypeHints.map(toFrameworkTypeRef),
      range: callSite.range
    }))
  };
}

function bundleToDeclarations(bundle: JavaFileBundle): FrameworkDeclarations {
  const relativePath = bundle.file.relativePath;
  const annotatedWithByFromId = annotatedWithEdgesByFromId(bundle.edges);
  return {
    types: bundle.types.map(type => toFrameworkTypeDeclaration(type, relativePath, annotatedWithByFromId)),
    fields: bundle.fields.map(field => toFrameworkFieldDeclaration(field, relativePath, annotatedWithByFromId)),
    methods: bundle.methods.map(method => toFrameworkMethodDeclaration(method, relativePath, annotatedWithByFromId)),
    missingIds: [],
    truncated: false
  };
}
