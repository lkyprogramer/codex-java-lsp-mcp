import type { JavaAnnotationFact, JavaCallSiteFact, JavaFileBundle, JavaTypeParameterFact, JavaTypeRef } from "../index-types.js";
import { repositoryEntityNames } from "../../java-knowledge/persistence-edge-builder.js";

// Match tree-sitter-java identifiers, including the cent sign as a continuation.
const REF_IDENTIFIER = /[$\p{XID_Start}_][$\p{XID_Continue}¢_]*/gu;
const DOTTED_IDENTIFIER = /[$\p{XID_Start}_][$\p{XID_Continue}¢_]*(?:\.[$\p{XID_Start}_][$\p{XID_Continue}¢_]*)+/gu;

type TypeRefNameFlags = { repoWide: boolean; ctor: boolean };

function addDottedText(target: Set<string>, text: string | undefined): void {
  if (!text || !text.includes(".")) return;
  for (const match of text.matchAll(DOTTED_IDENTIFIER)) target.add(match[0]);
}

function isRepoWideTypeRefResolution(resolution: JavaTypeRef["resolution"]): boolean {
  return resolution.state === "AMBIGUOUS"
    || resolution.state === "UNRESOLVED"
    || resolution.state === "TYPE_VARIABLE"
    || (resolution.state === "RESOLVED_REPO" && resolution.strategy === "REPO_UNIQUE_SIMPLE_NAME");
}

// Collect postings and qualified markers together so both indexes see the same declarations.
export function dependencyFacts(bundle: JavaFileBundle) {
  const imports = new Set<string>();
  const annotations = new Set<string>();
  const qualifiedRefs = new Set<string>();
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
    addText(ref.qualifiedName);
    addDottedText(qualifiedRefs, ref.text);
    const resolution = ref.resolution;
    if (ref.qualifiedName?.includes(".") &&
        ((resolution.state !== "RESOLVED_REPO" && resolution.state !== "EXTERNAL") || resolution.strategy === "QUALIFIED")) {
      qualifiedRefs.add(ref.qualifiedName);
    }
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
  const visitAnnotations = (items: readonly JavaAnnotationFact[]): void => {
    for (const annotation of items) {
      if (annotation.qualifiedName) annotations.add(annotation.qualifiedName);
      else if (annotation.name.includes(".")) qualifiedRefs.add(annotation.name);
      addText(annotation.name);
      if (annotation.qualifiedName === undefined && annotation.name.length > 0) {
        touch(annotation.name, true, false);
      }
    }
  };
  const visitCallSite = (site: JavaCallSiteFact): void => {
    addText(site.receiverText);
    addDottedText(qualifiedRefs, site.receiverText);
    // `new N()` binds N from its text when edges are built.
    if (site.kind === "CONSTRUCTOR_INVOCATION" && site.name.length > 0) {
      addText(site.name);
      touch(site.name, false, true);
    }
    if (site.receiverDeclaredType) visitTypeRef(site.receiverDeclaredType);
    for (const hint of site.argumentTypeHints) visitTypeRef(hint);
  };

  for (const entry of bundle.file.imports) {
    addText(entry.qualifiedName);
    imports.add(entry.qualifiedName);
  }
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
  return { entries, imports, annotations, qualifiedRefs };
}
