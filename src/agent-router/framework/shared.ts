// input: One request's bounded framework context and framework-agnostic JavaIndex view.
// output: Request-local preflight reuse and pure traversal helpers shared by adapter packs.
// pos: V3.2-10 - removes repeated STATUS/marker queries without merging framework rules.
import path from "node:path";
import { rethrowIfTerminal } from "../../runtime/intelligence-error.js";
import {
  MAX_DECLARATION_IDS_PER_CALL,
  type FrameworkIndexStatus,
  type FrameworkIndexView,
  type FrameworkMethodDeclaration,
  type FrameworkRepositoryFactMarkers,
  type FrameworkTypeName
} from "../framework-index-view.js";
import {
  hasStaticStructureEvidence,
  type FrameworkAdapterContext,
  type FrameworkPreflight
} from "./adapter.js";

type FactMarkerInput = {
  importPrefixes: readonly string[];
  annotationPrefixes: readonly string[];
};

export function createFrameworkPreflight(index: FrameworkIndexView): FrameworkPreflight {
  let statusRequest: Promise<FrameworkIndexStatus> | undefined;
  const markerRequests = new Map<string, Promise<Map<string, string>>>();
  const factMarkerRequests = new Map<string, Promise<FrameworkRepositoryFactMarkers>>();
  const diagnosticMessages: string[] = [];
  let statusUnavailable = false;

  return {
    status() {
      if (!statusRequest) {
        statusRequest = index.frameworkStatus().catch(error => {
          statusUnavailable = true;
          diagnosticMessages.push(`framework preflight status unavailable: ${errorMessage(error)}`);
          return { coverage: "degraded" };
        });
      }
      return statusRequest;
    },
    repositoryMarkers(relativePaths) {
      const key = stableKey(relativePaths);
      return memoizeRetryable(markerRequests, key, () => index.repositoryMarkers(relativePaths));
    },
    repositoryFactMarkers(input) {
      const key = `${stableKey(input.importPrefixes)}\0${stableKey(input.annotationPrefixes)}`;
      return memoizeRetryable(factMarkerRequests, key, () => index.repositoryFactMarkers(input));
    },
    statusUnavailable() {
      return statusUnavailable;
    },
    diagnostics() {
      return [...diagnosticMessages];
    }
  };
}

export function frameworkStatus(context: FrameworkAdapterContext): Promise<FrameworkIndexStatus> {
  return context.preflight?.status() ?? context.frameworkIndex.frameworkStatus();
}

function frameworkRepositoryMarkers(
  context: FrameworkAdapterContext,
  relativePaths: readonly string[]
): Promise<Map<string, string>> {
  return context.preflight?.repositoryMarkers(relativePaths)
    ?? context.frameworkIndex.repositoryMarkers(relativePaths);
}

export function frameworkRepositoryFactMarkers(
  context: FrameworkAdapterContext,
  input: FactMarkerInput
): Promise<FrameworkRepositoryFactMarkers> {
  return context.preflight?.repositoryFactMarkers(input)
    ?? context.frameworkIndex.repositoryFactMarkers(input);
}

export function frameworkSeedFiles(context: FrameworkAdapterContext): Set<string> {
  const seeds = new Set(context.anchors.map(anchor => anchor.absolutePath));
  for (const candidate of context.staticEvidence) {
    if (hasStaticStructureEvidence(candidate)) seeds.add(candidate.file);
  }
  return seeds;
}

export const FRAMEWORK_BUILD_MARKER_NAMES = ["pom.xml", "build.gradle", "build.gradle.kts"] as const;

type FrameworkAdapterActivationOptions = {
  dependencyPattern: RegExp;
  hasFrameworkFacts: (context: FrameworkAdapterContext) => Promise<boolean>;
  buildMarkerNames?: readonly string[];
};

export async function isFrameworkAdapterActive(
  context: FrameworkAdapterContext,
  options: FrameworkAdapterActivationOptions
): Promise<boolean> {
  if (context.budget.expired()) return false;
  const markerNames = options.buildMarkerNames ?? FRAMEWORK_BUILD_MARKER_NAMES;
  const buildMarkers = await frameworkRepositoryMarkers(context, frameworkBuildMarkerPaths(context, markerNames));
  if ([...buildMarkers.values()].some(content => options.dependencyPattern.test(content))) return true;
  if (context.budget.expired()) return false;
  if (await options.hasFrameworkFacts(context)) return true;
  if (context.budget.expired()) return false;
  // A partial index cannot prove that a framework is absent. Running a bounded
  // pack is safe; treating the absence as definitive would not be.
  const status = await frameworkStatus(context);
  return status.coverage !== "complete";
}

function frameworkBuildMarkerPaths(
  context: FrameworkAdapterContext,
  markerNames: readonly string[]
): string[] {
  const paths = new Set(markerNames);
  for (const source of [...context.anchors.map(anchor => anchor.absolutePath), ...context.candidateFiles]) {
    const relative = path.relative(context.repoRoot, source).replace(/\\/g, "/");
    const sourceRootIndex = relative.indexOf("/src/");
    if (sourceRootIndex <= 0) continue;
    const moduleRoot = relative.slice(0, sourceRootIndex);
    for (const marker of markerNames) paths.add(`${moduleRoot}/${marker}`);
  }
  return [...paths];
}

export function rankableFrameworkMethods(
  context: FrameworkAdapterContext,
  absolutePath: string,
  methods: readonly FrameworkMethodDeclaration[]
): FrameworkMethodDeclaration[] {
  const methodAnchors = context.anchors.filter(anchor =>
    anchor.absolutePath === absolutePath && anchor.kind.toLowerCase() === "method");
  if (methodAnchors.length === 0) return [...methods];
  return methods.filter(method => methodAnchors.some(anchor =>
    method.range.start.line <= anchor.line && anchor.line <= method.range.end.line));
}

/** An evidence target: an exact declaration id (e.g. a listener methodId), or a type named in framework source. */
export type FrameworkTarget = { declarationId: string } | { typeName: FrameworkTypeName };

export type ResolvedFrameworkTargets = {
  /** The target's repo-relative file; undefined when it is missing, ambiguous or was never looked up. */
  relativePathOf(target: FrameworkTarget): string | undefined;
  truncated: boolean;
  timedOut: boolean;
};

function targetKey(target: FrameworkTarget): string {
  return "declarationId" in target ? `id\0${target.declarationId}` : `name\0${target.typeName.scopeFile ?? ""}\0${target.typeName.fqn}`;
}

/** Resolves every target in bounded batches: ids through declarationsById, names through typesByName. */
export async function resolveFrameworkTargets(
  context: FrameworkAdapterContext,
  targets: readonly FrameworkTarget[]
): Promise<ResolvedFrameworkTargets> {
  const paths = new Map<string, string>();
  const ids = [...new Set(targets.flatMap(target => "declarationId" in target ? [target.declarationId] : []))];
  const names = [...new Map(targets.flatMap(target => "typeName" in target ? [[targetKey(target), target.typeName] as const] : [])).values()];
  const result = (truncated: boolean, timedOut: boolean): ResolvedFrameworkTargets =>
    ({ relativePathOf: target => paths.get(targetKey(target)), truncated, timedOut });
  let truncated = false;
  for (let offset = 0; offset < ids.length; offset += MAX_DECLARATION_IDS_PER_CALL) {
    if (context.budget.expired()) return result(truncated, true);
    const declarations = await context.frameworkIndex.declarationsById(ids.slice(offset, offset + MAX_DECLARATION_IDS_PER_CALL));
    for (const type of declarations.types) paths.set(targetKey({ declarationId: type.typeId }), type.relativePath);
    for (const method of declarations.methods) paths.set(targetKey({ declarationId: method.methodId }), method.relativePath);
    for (const field of declarations.fields) paths.set(targetKey({ declarationId: field.fieldId }), field.relativePath);
    truncated = truncated || declarations.truncated;
  }
  for (let offset = 0; offset < names.length; offset += MAX_DECLARATION_IDS_PER_CALL) {
    if (context.budget.expired()) return result(truncated, true);
    const batch = names.slice(offset, offset + MAX_DECLARATION_IDS_PER_CALL);
    const resolved = await context.frameworkIndex.typesByName(batch);
    batch.forEach((typeName, index) => {
      const target = resolved[index];
      if (target) paths.set(targetKey({ typeName }), target.relativePath);
    });
  }
  return result(truncated, false);
}

function stableKey(values: readonly string[]): string {
  return [...values].sort().join("\0");
}

function memoizeRetryable<T>(
  cache: Map<string, Promise<T>>,
  key: string,
  load: () => Promise<T>
): Promise<T> {
  const cached = cache.get(key);
  if (cached) {
    return cached.catch(error => {
      rethrowIfTerminal(error);
      // A piggybacking adapter's fail-soft retry opportunity stays independent of an earlier adapter's transient failure.
      if (cache.get(key) === cached) {
        cache.delete(key);
      }
      return load();
    });
  }
  const request = load();
  cache.set(key, request);
  void request.catch(() => {
    if (cache.get(key) === request) {
      cache.delete(key);
    }
  });
  return request;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
