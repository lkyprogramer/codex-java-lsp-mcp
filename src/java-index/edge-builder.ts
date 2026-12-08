import type { ExtractedJavaFile } from "./ast-extractor.js";
import type {
  JavaMethodFacts,
  JavaTypeFacts,
  JavaTypeRef,
  StaticEdge,
  StaticEdgeKind,
  StaticEdgeResolutionKind,
  TypeResolutionStrategy
} from "./index-types.js";
import type { SourceRange } from "../runtime/source-range.js";
import { javaEdgeId, javaParameterId } from "./stable-id.js";
import { JavaNameResolver, locationOfFile, resolvedTypeIdentity, type JavaResolutionContext, type TypeRegistryView } from "./name-resolver.js";

// Confidence keys on strategy name, not resolution state - EXTERNAL/QUALIFIED
// and RESOLVED_REPO/QUALIFIED both read the same QUALIFIED entry. JAVA_LANG
// is only ever reached via EXTERNAL, kept in the same table for one lookup.
const STRATEGY_CONFIDENCE: Record<TypeResolutionStrategy, number> = {
  QUALIFIED: 0.98,
  EXPLICIT_IMPORT: 0.98,
  SAME_PACKAGE: 0.98,
  ENCLOSING_TYPE: 0.98,
  JAVA_LANG: 0.98,
  WILDCARD_IMPORT: 0.82,
  REPO_UNIQUE_SIMPLE_NAME: 0.75
};

// Outermost-first ancestor chain via enclosingTypeId, matching
// JavaResolutionContext.enclosingTypeIds' documented ordering.
function ancestorChain(startTypeId: string | undefined, byId: ReadonlyMap<string, JavaTypeFacts>): string[] {
  const chain: string[] = [];
  let current = startTypeId;
  while (current) {
    chain.push(current);
    current = byId.get(current)?.enclosingTypeId;
  }
  return chain.reverse();
}

function baseContext(bundle: ExtractedJavaFile, enclosingTypeIds: string[], typeParameterNames: ReadonlySet<string>): JavaResolutionContext {
  return {
    packageName: bundle.file.packageName,
    imports: bundle.file.imports,
    enclosingTypeIds,
    typeParameterNames,
    // Duplicate FQNs bind by the referring file's module/source set.
    location: locationOfFile(bundle.file)
  };
}

// A type's own extends/implements/permits/annotations are declared before
// the type pushes itself onto ast-extractor's enclosing stack (see
// extractType), so they resolve against the *parent* chain, not including
// the type itself; members (fields/methods/nested refs) resolve including it.
function ownScopeContext(bundle: ExtractedJavaFile, type: JavaTypeFacts, byId: ReadonlyMap<string, JavaTypeFacts>): JavaResolutionContext {
  return baseContext(bundle, ancestorChain(type.enclosingTypeId, byId), new Set(type.typeParameters.map(p => p.name)));
}

function memberScopeContext(bundle: ExtractedJavaFile, type: JavaTypeFacts, byId: ReadonlyMap<string, JavaTypeFacts>): JavaResolutionContext {
  return baseContext(bundle, ancestorChain(type.typeId, byId), new Set(type.typeParameters.map(p => p.name)));
}

/** memberScopeContext once per owner type of one file. */
function memberScopes(bundle: ExtractedJavaFile, byId: ReadonlyMap<string, JavaTypeFacts>): (owner: JavaTypeFacts | undefined) => JavaResolutionContext {
  const scopes = new Map<string, JavaResolutionContext>();
  let none: JavaResolutionContext | undefined;
  return owner => {
    if (!owner) return none ??= baseContext(bundle, [], new Set());
    let scope = scopes.get(owner.typeId);
    if (!scope) { scope = memberScopeContext(bundle, owner, byId); scopes.set(owner.typeId, scope); }
    return scope;
  };
}

function withMethodTypeParameters(context: JavaResolutionContext, method: JavaMethodFacts): JavaResolutionContext {
  if (method.typeParameters.length === 0) return context;
  return {
    ...context,
    typeParameterNames: new Set([...context.typeParameterNames, ...method.typeParameters.map(p => p.name)])
  };
}

// Resolves every JavaTypeRef-bearing fact in a file against the repo-wide
// registry. Must run before buildStaticEdges, which consumes already
// resolved facts and does no resolution of its own (aside from names that
// were never stored as a JavaTypeRef in the first place: annotations and
// constructor/method-reference type names, resolved on the fly there).
// Precondition: `registry` must already include `bundle`'s own types (both
// real call sites build the registry from the full file set, this bundle
// included) - ancestorChain walks registry.byId directly rather than
// merging in a redundant copy of the bundle's own types.
export function resolveFileRefs(
  bundle: ExtractedJavaFile,
  resolver: JavaNameResolver,
  registry: TypeRegistryView
): ExtractedJavaFile {
  resolver = resolver.forFile();
  const typesById = new Map(bundle.types.map(t => [t.typeId, t]));
  const memberScope = memberScopes(bundle, registry.byId);

  const resolvedTypes = bundle.types.map(type => {
    const ctx = ownScopeContext(bundle, type, registry.byId);
    return {
      ...type,
      extends: type.extends.map(ref => resolver.resolveTypeRef(ref, ctx)),
      implements: type.implements.map(ref => resolver.resolveTypeRef(ref, ctx)),
      permits: type.permits.map(ref => resolver.resolveTypeRef(ref, ctx))
    };
  });

  const resolvedFields = bundle.fields.map(field => {
    const ctx = memberScope(typesById.get(field.ownerTypeId));
    return { ...field, type: resolver.resolveTypeRef(field.type, ctx) };
  });

  const resolvedMethods = bundle.methods.map(method => {
    const ctx = withMethodTypeParameters(memberScope(typesById.get(method.ownerTypeId)), method);
    return {
      ...method,
      ...(method.returnType ? { returnType: resolver.resolveTypeRef(method.returnType, ctx) } : {}),
      parameters: method.parameters.map(p => ({ ...p, type: resolver.resolveTypeRef(p.type, ctx) })),
      throws: method.throws.map(ref => resolver.resolveTypeRef(ref, ctx)),
      localTypes: method.localTypes.map(ref => resolver.resolveTypeRef(ref, ctx)),
      callSites: method.callSites.map(callSite => ({
        ...callSite,
        ...(callSite.receiverDeclaredType
          ? { receiverDeclaredType: resolver.resolveTypeRef(callSite.receiverDeclaredType, ctx) }
          : {}),
        argumentTypeHints: callSite.argumentTypeHints.map(ref => resolver.resolveTypeRef(ref, ctx))
      }))
    };
  });

  return { file: bundle.file, types: resolvedTypes, fields: resolvedFields, methods: resolvedMethods };
}

/**
 * Whether resolveFileRefs(`bundle`) produced facts that serialize as
 * `bundle`'s own: it rewrites only type refs' resolution, qualified name and
 * type arguments, and copies everything else, so only those are compared.
 */
export function sameResolution(bundle: ExtractedJavaFile, resolved: ExtractedJavaFile): boolean {
  const refs = (left: readonly JavaTypeRef[], right: readonly JavaTypeRef[]) =>
    left.length === right.length && left.every((ref, index) => sameRef(ref, right[index]!));
  return bundle.types.every((type, index) => {
    const other = resolved.types[index]!;
    return refs(type.extends, other.extends) && refs(type.implements, other.implements) && refs(type.permits, other.permits);
  })
    && bundle.fields.every((field, index) => sameRef(field.type, resolved.fields[index]!.type))
    && bundle.methods.every((method, index) => {
      const other = resolved.methods[index]!;
      return (method.returnType === undefined ? other.returnType === undefined : other.returnType !== undefined && sameRef(method.returnType, other.returnType))
        && method.parameters.every((parameter, at) => sameRef(parameter.type, other.parameters[at]!.type))
        && refs(method.throws, other.throws) && refs(method.localTypes, other.localTypes)
        && method.callSites.every((callSite, at) => {
          const site = other.callSites[at]!;
          return (callSite.receiverDeclaredType === undefined ? site.receiverDeclaredType === undefined
            : site.receiverDeclaredType !== undefined && sameRef(callSite.receiverDeclaredType, site.receiverDeclaredType))
            && refs(callSite.argumentTypeHints, site.argumentTypeHints);
        });
    });
}

function sameRef(left: JavaTypeRef, right: JavaTypeRef): boolean {
  if (left === right) return true;
  if (left.qualifiedName !== right.qualifiedName || left.typeArguments.length !== right.typeArguments.length) return false;
  const [a, b] = [left.resolution, right.resolution];
  if (a.state !== b.state) return false;
  switch (a.state) {
    case "RESOLVED_REPO": { const other = b as typeof a; if (a.typeId !== other.typeId || a.strategy !== other.strategy) return false; break; }
    case "EXTERNAL": { const other = b as typeof a; if (a.qualifiedName !== other.qualifiedName || a.strategy !== other.strategy) return false; break; }
    case "TYPE_VARIABLE": if (a.name !== (b as typeof a).name) return false; break;
    case "AMBIGUOUS": { const other = (b as typeof a).candidates; if (a.candidates.length !== other.length || a.candidates.some((id, at) => id !== other[at])) return false; break; }
    case "UNRESOLVED": break;
  }
  return left.typeArguments.every((arg, index) => sameRef(arg, right.typeArguments[index]!));
}

type EdgeTarget = { toId: string; confidence: number; typeStrategy: TypeResolutionStrategy };

// The single AMBIGUOUS/UNRESOLVED guard: per architecture V3 §9.8, "any
// AMBIGUOUS result produces no exact static edge", and the same applies to
// UNRESOLVED/TYPE_VARIABLE (no target to point an edge at). EXTERNAL still
// produces an edge, to a non-repo "external:" node - useful for
// annotation/framework metadata even though it is never a readPlan
// candidate (architecture V3 §9.8).
function repoEdgeTarget(ref: JavaTypeRef): EdgeTarget | undefined {
  if (ref.resolution.state === "RESOLVED_REPO") {
    return { toId: ref.resolution.typeId, confidence: STRATEGY_CONFIDENCE[ref.resolution.strategy], typeStrategy: ref.resolution.strategy };
  }
  if (ref.resolution.state === "EXTERNAL") {
    return {
      toId: `external:${ref.resolution.qualifiedName}`,
      confidence: STRATEGY_CONFIDENCE[ref.resolution.strategy],
      typeStrategy: ref.resolution.strategy
    };
  }
  return undefined;
}

type InvocationSite = JavaMethodFacts["callSites"][number];
type LookupOwner = { type: JavaTypeFacts; via?: TypeResolutionStrategy; packageInherited: boolean };
type MethodCandidate = { method: JavaMethodFacts; owner: LookupOwner };

function packageOfType(type: JavaTypeFacts): string | undefined {
  const name = type.fqn;
  return name?.slice(0, Math.max(0, name.lastIndexOf(".")));
}

/** Reuse each receiver's hierarchy across the calls in one file and guard diamonds and cycles. */
function invocationHierarchy(registry: TypeRegistryView) {
  const cache = new Map<string, LookupOwner[]>();
  return (typeId: string): readonly LookupOwner[] => {
    const previous = cache.get(typeId);
    if (previous) return previous;
    const root = registry.byId.get(typeId);
    if (!root) return [];
    const owners: LookupOwner[] = [{ type: root, packageInherited: true }];
    const seen = new Set([typeId]);
    for (const parent of owners) {
      for (const ref of [...parent.type.extends, ...parent.type.implements]) {
        if (ref.resolution.state !== "RESOLVED_REPO" || seen.has(ref.resolution.typeId)) continue;
        const type = registry.byId.get(ref.resolution.typeId);
        if (!type) continue;
        seen.add(type.typeId);
        owners.push({ type, via: ref.resolution.strategy,
          packageInherited: parent.packageInherited && packageOfType(type) === packageOfType(parent.type) });
      }
    }
    cache.set(typeId, owners);
    return owners;
  };
}

type InvocationHierarchy = ReturnType<typeof invocationHierarchy>;

function sameParameterType(left: JavaTypeRef, right: JavaTypeRef): boolean {
  const id = resolvedTypeIdentity(left);
  return id !== undefined && id === resolvedTypeIdentity(right) && left.arrayDepth === right.arrayDepth;
}

function selectOverload(candidates: MethodCandidate[], site: InvocationSite, hierarchy: InvocationHierarchy): MethodCandidate | undefined {
  if (candidates.length < 2) return candidates[0];
  const first = candidates[0];
  const sameSignature = candidates.every(candidate => candidate.method.parameters.every((param, i) =>
    sameParameterType(param.type, first.method.parameters[i].type)));
  let matches = candidates;
  if (!sameSignature) {
    const unproven = candidates.filter(candidate => candidate.method.parameters.some(param =>
      !resolvedTypeIdentity(param.type) || param.type.typeArguments.length > 0));
    matches = candidates.filter(candidate => candidate.method.parameters.every((param, i) => {
      const arg = site.argumentTypeHints[i];
      return arg && !arg.typeArguments.length && !param.type.typeArguments.length && sameParameterType(param.type, arg);
    }));
    // An exact concrete override still wins over a generic ancestor. For competing
    // declarations on other branches we would need type substitution to prove it.
    if (unproven.length) matches = matches.filter(candidate => unproven.every(other =>
      candidate.owner.type.typeId !== other.owner.type.typeId &&
      hierarchy(candidate.owner.type.typeId).some(owner => owner.type.typeId === other.owner.type.typeId)));
  }
  if (matches.length < 2) return matches[0];
  // A class declaration takes precedence over interface defaults with the same signature.
  // Among interface declarations, incomparable owners cannot identify a unique declaration.
  const classes = matches.filter(candidate => candidate.owner.type.kind !== "interface");
  const peers = classes.length ? classes : matches;
  return peers.find(candidate => peers.every(other => candidate === other ||
    candidate.owner.type.typeId !== other.owner.type.typeId &&
    hierarchy(candidate.owner.type.typeId).some(owner => owner.type.typeId === other.owner.type.typeId)));
}

function callableMember(candidate: MethodCandidate, caller: JavaTypeFacts, receiverId: string,
  superCall: boolean, hierarchy: InvocationHierarchy): boolean {
  const { method, owner } = candidate;
  const inherited = superCall || owner.via !== undefined;
  if (method.modifiers.includes("private")) {
    return !inherited && (owner.type.typeId === caller.typeId ||
      (caller.fqn !== undefined && caller.fqn.split("$")[0] === owner.type.fqn?.split("$")[0]));
  }
  if (owner.type.kind === "interface") return !inherited || !method.modifiers.includes("static");
  if (method.modifiers.includes("public")) return true;
  const samePackage = owner.type.fileId === caller.fileId ||
    (packageOfType(caller) !== undefined && packageOfType(caller) === packageOfType(owner.type));
  if (!method.modifiers.includes("protected")) return samePackage && owner.packageInherited;
  return samePackage || (hierarchy(caller.typeId).some(item => item.type.typeId === owner.type.typeId) &&
    (superCall || hierarchy(receiverId).some(item => item.type.typeId === caller.typeId)));
}

type CallEdgeResolution = {
  toId: string;
  kind: Extract<StaticEdgeKind, "CALLS" | "CONSTRUCTS" | "METHOD_REFERENCE">;
  confidence: number;
  resolutionKind: StaticEdgeResolutionKind;
  typeStrategy?: TypeResolutionStrategy;
};

type InvocationReceiver = { typeId: string; declared?: TypeResolutionStrategy; superType?: TypeResolutionStrategy };

function invocationReceiver(site: InvocationSite, caller: JavaTypeFacts): InvocationReceiver | undefined {
  if (site.receiverText === "super") {
    const parent = caller.extends[0]?.resolution;
    return parent?.state === "RESOLVED_REPO" ? { typeId: parent.typeId, superType: parent.strategy } : undefined;
  }
  const declared = site.receiverDeclaredType?.resolution;
  if (declared) return declared.state === "RESOLVED_REPO" ? { typeId: declared.typeId, declared: declared.strategy } : undefined;
  if (site.receiverText && site.receiverText !== "this") return undefined;
  return { typeId: caller.typeId };
}

function invocationEdge(hit: MethodCandidate, receiver: InvocationReceiver): CallEdgeResolution {
  const inherited = hit.owner.via ?? receiver.superType;
  const base = { toId: hit.method.methodId, kind: "CALLS" as const };
  if (receiver.declared === "WILDCARD_IMPORT" || receiver.declared === "REPO_UNIQUE_SIMPLE_NAME") {
    return { ...base, confidence: STRATEGY_CONFIDENCE[receiver.declared] * 0.9, typeStrategy: receiver.declared,
      resolutionKind: inherited ? "SUPER_CHAIN_NAME_ARITY" : "DECLARED_RECEIVER_NAME_ARITY" };
  }
  if (inherited) return { ...base, confidence: 0.85, resolutionKind: "SUPER_CHAIN_NAME_ARITY", typeStrategy: inherited };
  if (receiver.declared) return { ...base, confidence: 0.9, resolutionKind: "DECLARED_RECEIVER_NAME_ARITY", typeStrategy: receiver.declared };
  return { ...base, confidence: 0.92, resolutionKind: "SAME_OWNER_NAME_ARITY" };
}

function resolveInvocation(site: InvocationSite, callerId: string, registry: TypeRegistryView, hierarchy: InvocationHierarchy): CallEdgeResolution | undefined {
  const caller = registry.byId.get(callerId);
  if (!caller) return undefined;
  const receiver = invocationReceiver(site, caller);
  if (!receiver) return undefined;
  const candidates: MethodCandidate[] = [];
  for (const owner of hierarchy(receiver.typeId)) {
    const members = registry.methodsByOwnerTypeId.get(owner.type.typeId, site.name) ?? [];
    for (const member of members) {
      if (member.constructor || member.name !== site.name || member.parameters.length !== site.arity) continue;
      const candidate = { method: member, owner };
      if (callableMember(candidate, caller, receiver.typeId, Boolean(receiver.superType), hierarchy)) candidates.push(candidate);
    }
  }
  const hit = selectOverload(candidates, site, hierarchy);
  return hit ? invocationEdge(hit, receiver) : undefined;
}

function resolveCallSite(
  callSite: JavaMethodFacts["callSites"][number],
  method: JavaMethodFacts,
  methodContext: JavaResolutionContext,
  registry: TypeRegistryView,
  resolver: JavaNameResolver,
  hierarchy: InvocationHierarchy
): CallEdgeResolution | undefined {
  if (callSite.kind === "CONSTRUCTOR_INVOCATION") {
    const target = repoEdgeTarget(resolver.resolveTypeText(callSite.name, methodContext));
    if (!target) return undefined;
    return { toId: target.toId, kind: "CONSTRUCTS", confidence: target.confidence, resolutionKind: "CONSTRUCTOR_TYPE", typeStrategy: target.typeStrategy };
  }

  if (callSite.kind === "METHOD_REFERENCE") {
    // `this`/`super`/explicit-type-name receivers are unresolved at the
    // AST-extraction layer (Task 16 scope); without a receiver type there is
    // no owner to look the method up on.
    if (!callSite.receiverDeclaredType || callSite.receiverDeclaredType.resolution.state !== "RESOLVED_REPO") return undefined;
    const ownerTypeId = callSite.receiverDeclaredType.resolution.typeId;
    const ownerStrategy = callSite.receiverDeclaredType.resolution.strategy;
    const candidates = (registry.methodsByOwnerTypeId.get(ownerTypeId, callSite.name) ?? []).filter(m => m.name === callSite.name);
    if (candidates.length !== 1) return undefined;
    return {
      toId: candidates[0]!.methodId,
      kind: "METHOD_REFERENCE",
      confidence: STRATEGY_CONFIDENCE[ownerStrategy] * 0.9,
      resolutionKind: "METHOD_REFERENCE_OWNER",
      typeStrategy: ownerStrategy
    };
  }

  return resolveInvocation(callSite, method.ownerTypeId, registry, hierarchy);
}

// Precondition: `registry` must already include `bundle`'s own types (same
// contract as resolveFileRefs - both real call sites build the registry from
// the full file set, this bundle included).
export function buildStaticEdges(
  bundle: ExtractedJavaFile,
  registry: TypeRegistryView,
  resolver: JavaNameResolver
): StaticEdge[] {
  resolver = resolver.forFile();
  const edges: StaticEdge[] = [];
  const hierarchy = invocationHierarchy(registry);
  const sourceFile = bundle.file.relativePath;
  const generation = bundle.file.generation;
  const typesById = new Map(bundle.types.map(t => [t.typeId, t]));
  const memberScope = memberScopes(bundle, registry.byId);

  function pushEdge(
    fromId: string,
    toId: string,
    kind: StaticEdgeKind,
    confidence: number,
    range: SourceRange | undefined,
    resolutionKind: StaticEdgeResolutionKind,
    typeStrategy?: TypeResolutionStrategy
  ): void {
    edges.push({
      edgeId: javaEdgeId({ kind, fromId, toId, range }),
      fromId,
      toId,
      kind,
      confidence,
      ...(range ? { range } : {}),
      sourceFile,
      generation,
      resolution: { kind: resolutionKind, ...(typeStrategy ? { typeStrategy } : {}) }
    });
  }

  function annotationEdges(fromId: string, annotations: JavaTypeFacts["annotations"], context: JavaResolutionContext): void {
    for (const annotation of annotations) {
      const ref = resolver.resolveTypeText(annotation.qualifiedName ?? annotation.name, context);
      const target = repoEdgeTarget(ref);
      if (target) pushEdge(fromId, target.toId, "ANNOTATED_WITH", target.confidence, annotation.range, "TYPE_REFERENCE", target.typeStrategy);
    }
  }

  for (const type of bundle.types) {
    const ownCtx = ownScopeContext(bundle, type, registry.byId);
    for (const ref of type.extends) {
      const target = repoEdgeTarget(ref);
      if (target) pushEdge(type.typeId, target.toId, "EXTENDS", target.confidence, ref.range, "TYPE_REFERENCE", target.typeStrategy);
    }
    for (const ref of type.implements) {
      const target = repoEdgeTarget(ref);
      if (target) pushEdge(type.typeId, target.toId, "IMPLEMENTS", target.confidence, ref.range, "TYPE_REFERENCE", target.typeStrategy);
    }
    for (const ref of type.permits) {
      const target = repoEdgeTarget(ref);
      if (target) pushEdge(type.typeId, target.toId, "PERMITS", target.confidence, ref.range, "TYPE_REFERENCE", target.typeStrategy);
    }
    annotationEdges(type.typeId, type.annotations, ownCtx);
  }

  for (const imp of bundle.file.imports) {
    if (imp.wildcard || imp.static) continue; // not a single-type reference
    const target = repoEdgeTarget(
      resolver.resolveTypeText(imp.qualifiedName, baseContext(bundle, [], new Set()))
    );
    if (target) pushEdge(bundle.file.fileId, target.toId, "IMPORTS", target.confidence, imp.range, "AST_EXPLICIT", target.typeStrategy);
  }

  for (const field of bundle.fields) {
    const target = repoEdgeTarget(field.type);
    if (target) pushEdge(field.fieldId, target.toId, "FIELD_TYPE", target.confidence, field.type.range, "TYPE_REFERENCE", target.typeStrategy);
    annotationEdges(field.fieldId, field.annotations, memberScope(typesById.get(field.ownerTypeId)));
  }

  for (const method of bundle.methods) {
    const methodCtx = withMethodTypeParameters(memberScope(typesById.get(method.ownerTypeId)), method);

    if (method.returnType) {
      const target = repoEdgeTarget(method.returnType);
      if (target) pushEdge(method.methodId, target.toId, "RETURN_TYPE", target.confidence, method.returnType.range, "TYPE_REFERENCE", target.typeStrategy);
    }
    method.parameters.forEach((param, index) => {
      const target = repoEdgeTarget(param.type);
      if (target) pushEdge(method.methodId, target.toId, "PARAM_TYPE", target.confidence, param.type.range, "TYPE_REFERENCE", target.typeStrategy);
      annotationEdges(javaParameterId(method.methodId, index), param.annotations, methodCtx);
    });
    for (const ref of method.throws) {
      const target = repoEdgeTarget(ref);
      if (target) pushEdge(method.methodId, target.toId, "THROWS_TYPE", target.confidence, ref.range, "TYPE_REFERENCE", target.typeStrategy);
    }
    for (const ref of method.localTypes) {
      const target = repoEdgeTarget(ref);
      if (target) pushEdge(method.methodId, target.toId, "LOCAL_TYPE", target.confidence, ref.range, "TYPE_REFERENCE", target.typeStrategy);
    }
    annotationEdges(method.methodId, method.annotations, methodCtx);

    for (const callSite of method.callSites) {
      const resolved = resolveCallSite(callSite, method, methodCtx, registry, resolver, hierarchy);
      if (resolved) {
        pushEdge(method.methodId, resolved.toId, resolved.kind, resolved.confidence, callSite.range, resolved.resolutionKind, resolved.typeStrategy);
      }
    }
  }

  return edges;
}
