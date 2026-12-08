// input: FrameworkAdapterContext (bounded FrameworkIndexView + request-scoped anchors/candidates/budget).
// output: EvidenceSignals linking Java MyBatis mapper interfaces to their
//         mapper XML resources by namespace/statement-id/parameter-and-result-type name match.
// pos: Task 28 Slice D. Framework discovery and bounded index queries use the
//      request-local shared preflight; MyBatis-specific XML matching remains removable here.
//      Deliberately has no mybatis-annotations.ts sibling: plan Step 7's third isActive()
//      criterion ("Java type has @Mapper") is subsumed by the repo-level
//      repositoryFactMarkers() prefix scan below (org.apache.ibatis./org.mybatis.), which is
//      strictly cheaper and already covers the @MapperScan-without-per-type-annotation case; a
//      per-type @Mapper check would add a module with no other caller, since namespace-exact-match
//      (an authoritative, stronger signal) already gates which interfaces earn evidence.
import path from "node:path";
import type { ResolvedAnchor } from "../../agent-types.js";
import { sourceRangeContainsPosition } from "../../runtime/source-range.js";
import type { EvidenceCompleteness, EvidenceSignal } from "../evidence.js";
import {
  MAX_FRAMEWORK_MYBATIS_NAMESPACES,
  type FrameworkFileFacts,
  type FrameworkMethodDeclaration,
  type FrameworkTypeDeclaration
} from "../../java-index/framework-index-view.js";
import type { MyBatisMapperResourceFacts, MyBatisStatementFact } from "../../java-index/mybatis-types.js";
import { frameworkEvidenceOriginIds, frameworkFactsForFiles, type FrameworkAdapter, type FrameworkAdapterContext, type FrameworkCollectResult } from "./adapter.js";
import {
  frameworkBuildMarkerPaths,
  frameworkRepositoryFactMarkers,
  frameworkRepositoryMarkers,
  frameworkSeedFiles,
  frameworkStatus,
  resolveFrameworkTargets,
  type FrameworkTarget
} from "./shared.js";

export const MYBATIS_ADAPTER_ID = "mybatis";
export const MYBATIS_ADAPTER_VERSION = "1";

const BUILD_MARKER_NAMES = ["pom.xml", "build.gradle", "build.gradle.kts"];
const MYBATIS_DEPENDENCY_PATTERN = /org\.mybatis|mybatis-spring/;

const MYBATIS_NAMESPACE_WEIGHT = 100;
const MYBATIS_STATEMENT_METHOD_WEIGHT = 110;
const MYBATIS_PARAMETER_TYPE_WEIGHT = 75;
const MYBATIS_RESULT_TYPE_WEIGHT = 80;
const MYBATIS_RESULT_MAP_WEIGHT = 85;
const EXACT_MATCH_CONFIDENCE = 0.98;
const RESOLVED_TYPE_CONFIDENCE = 0.95;

type MyBatisEvidenceKind =
  | "MYBATIS_NAMESPACE"
  | "MYBATIS_STATEMENT_METHOD"
  | "MYBATIS_PARAMETER_TYPE"
  | "MYBATIS_RESULT_TYPE"
  | "MYBATIS_RESULT_MAP";

/** Evidence whose target file is already known - a namespace/statement match against a resource, or a type-kind match once typesByName has resolved its raw XML text to a repo file. */
type ResolvedEvidence = {
  kind: MyBatisEvidenceKind;
  sourceFile: string;
  targetAbsolutePath: string;
  weight: number;
  confidence: number;
  detail: string;
  anchorIds: readonly string[];
  statementReadTarget?: Pick<EvidenceSignal, "candidateNodeId" | "positions">;
};

/** A raw XML type-name string still needing typesByName resolution against the Java graph. */
type PendingTypeEvidence = {
  kind: "MYBATIS_PARAMETER_TYPE" | "MYBATIS_RESULT_TYPE" | "MYBATIS_RESULT_MAP";
  sourceFile: string;
  target: FrameworkTarget;
  weight: number;
  confidence: number;
  detail: string;
  anchorIds: readonly string[];
};

type TypeContext = {
  absolutePath: string;
  anchorIds: readonly string[];
  type: FrameworkTypeDeclaration;
  methods: FrameworkMethodDeclaration[];
};

async function isActive(context: FrameworkAdapterContext): Promise<boolean> {
  if (context.budget.expired()) return false;
  const buildMarkers = await frameworkRepositoryMarkers(context, frameworkBuildMarkerPaths(context, BUILD_MARKER_NAMES));
  if ([...buildMarkers.values()].some(content => MYBATIS_DEPENDENCY_PATTERN.test(content))) return true;
  if (context.budget.expired()) return false;
  const factMarkers = await frameworkRepositoryFactMarkers(context, {
    importPrefixes: ["org.apache.ibatis.", "org.mybatis."],
    annotationPrefixes: ["org.apache.ibatis.", "org.mybatis."]
  });
  if (factMarkers.importPrefixFound || factMarkers.annotationPrefixFound) return true;
  // A partial index cannot prove that MyBatis is absent. Running a bounded pack
  // is safe; treating the absence as definitive would not be.
  const status = await frameworkStatus(context);
  return status.coverage !== "complete";
}

/** A dot-qualified name is the only shape MyBatis XML parameterType/resultType/resultMap-type text can safely be treated as a fully-qualified Java type - built-in aliases ("string", "long", "map") and bare simple names are never guessed at. XML has no Java scope: the name resolves repo-wide, and a duplicated FQN answers nothing. */
function qualifiedTypeTarget(rawText: string | undefined): FrameworkTarget | undefined {
  if (!rawText || !rawText.includes(".")) return undefined;
  return { typeName: { fqn: rawText } };
}

function crossNamespaceResultMapReference(resultMap: string): { namespace: string; id: string } | undefined {
  const separator = resultMap.lastIndexOf(".");
  if (separator <= 0 || separator === resultMap.length - 1) return undefined;
  return { namespace: resultMap.slice(0, separator), id: resultMap.slice(separator + 1) };
}

function statementMethodEvidence(
  context: FrameworkAdapterContext,
  typeContext: TypeContext,
  targetAbsolutePath: string,
  statement: MyBatisStatementFact,
  method: FrameworkMethodDeclaration,
  methodAnchors: readonly ResolvedAnchor[]
): ResolvedEvidence | undefined {
  const sourceFile = typeContext.absolutePath;
  const directAnchorIds = methodAnchors.filter(anchor =>
    (anchor.methodName ?? anchor.symbolName) === method.name && sourceRangeContainsPosition(method.range, anchor)
  ).map(anchor => anchor.id);
  if (methodAnchors.length > 0 && directAnchorIds.length === 0) return undefined;
  return {
    kind: "MYBATIS_STATEMENT_METHOD",
    sourceFile,
    targetAbsolutePath,
    weight: MYBATIS_STATEMENT_METHOD_WEIGHT,
    confidence: EXACT_MATCH_CONFIDENCE,
    detail: `${typeContext.type.simpleName}.${statement.id}() statement`,
    anchorIds: methodAnchors.length > 0 ? directAnchorIds : frameworkEvidenceOriginIds(context, sourceFile, method.range),
    statementReadTarget: directAnchorIds.length > 0 && statement.range
      ? { candidateNodeId: statement.statementId, positions: [statement.range.start] }
      : undefined
  };
}

async function collect(context: FrameworkAdapterContext): Promise<FrameworkCollectResult> {
  const startedAt = Date.now();
  const status = await frameworkStatus(context);
  const completeness: EvidenceCompleteness = status.coverage === "complete" ? "COMPLETE" : status.coverage === "degraded" ? "UNKNOWN" : "PARTIAL";
  const diagnostics: string[] = [];
  let timedOut = context.budget.expired();
  let limited = false;

  const seeds = frameworkSeedFiles(context);
  const candidateFiles = context.candidateFiles.filter(candidate => seeds.has(candidate));
  const facts: FrameworkFileFacts[] = timedOut ? [] : await frameworkFactsForFiles(context, candidateFiles);
  if (!timedOut && context.budget.expired()) timedOut = true;

  const typeContexts: TypeContext[] = [];
  if (!timedOut) {
    for (const factsForFile of facts) {
      if (context.budget.expired()) {
        timedOut = true;
        diagnostics.push("mybatis adapter: deadline exhausted while preparing framework facts");
        break;
      }
      const absolutePath = path.resolve(context.repoRoot, factsForFile.relativePath);
      // MyBatis mapper proxies are always interfaces, never classes - a structural
      // fact of the framework, not a guess.
      for (const type of factsForFile.types) {
        if (type.kind !== "interface" || !type.fqn) continue;
        typeContexts.push({
          absolutePath,
          anchorIds: frameworkEvidenceOriginIds(context, absolutePath),
          type,
          methods: factsForFile.methods.filter(method => method.ownerTypeId === type.typeId)
        });
      }
    }
  }

  const namespaceCandidates = [...new Set(typeContexts.map(typeContext => typeContext.type.fqn!))];
  if (namespaceCandidates.length > MAX_FRAMEWORK_MYBATIS_NAMESPACES) {
    limited = true;
    diagnostics.push(`mybatis adapter: namespace lookup capped at ${MAX_FRAMEWORK_MYBATIS_NAMESPACES} candidate mapper interfaces`);
  }
  const resourceByNamespace: Map<string, MyBatisMapperResourceFacts> = timedOut
    ? new Map()
    : await context.frameworkIndex.myBatisResourcesByNamespaces(namespaceCandidates.slice(0, MAX_FRAMEWORK_MYBATIS_NAMESPACES));
  if (!timedOut && context.budget.expired()) timedOut = true;

  const externalResultMapNamespaces = new Set<string>();
  for (const resource of resourceByNamespace.values()) {
    for (const statement of resource.statements) {
      if (!statement.resultMap || resource.resultMaps.some(resultMap => resultMap.id === statement.resultMap)) continue;
      const reference = crossNamespaceResultMapReference(statement.resultMap);
      if (reference) externalResultMapNamespaces.add(reference.namespace);
    }
  }
  if (!timedOut && externalResultMapNamespaces.size > 0) {
    if (externalResultMapNamespaces.size > MAX_FRAMEWORK_MYBATIS_NAMESPACES) {
      limited = true;
      diagnostics.push(`mybatis adapter: cross-namespace resultMap lookup capped at ${MAX_FRAMEWORK_MYBATIS_NAMESPACES} namespaces`);
    }
    const externalResources = await context.frameworkIndex.myBatisResourcesByNamespaces(
      [...externalResultMapNamespaces].slice(0, MAX_FRAMEWORK_MYBATIS_NAMESPACES)
    );
    for (const [namespace, resource] of externalResources) resourceByNamespace.set(namespace, resource);
    if (context.budget.expired()) timedOut = true;
  }

  const resolvedEvidence: ResolvedEvidence[] = [];
  const pendingTypeTargets: PendingTypeEvidence[] = [];

  for (const typeContext of typeContexts) {
    if (timedOut || context.budget.expired()) {
      timedOut = true;
      break;
    }
    const resource = resourceByNamespace.get(typeContext.type.fqn!);
    if (!resource) continue;
    const resourceAbsolutePath = path.resolve(context.repoRoot, resource.relativePath);
    resolvedEvidence.push({
      kind: "MYBATIS_NAMESPACE",
      sourceFile: typeContext.absolutePath,
      targetAbsolutePath: resourceAbsolutePath,
      weight: MYBATIS_NAMESPACE_WEIGHT,
      confidence: EXACT_MATCH_CONFIDENCE,
      detail: `${typeContext.type.simpleName} mapper namespace ${resource.namespace}`,
      anchorIds: typeContext.anchorIds
    });

    // An undefined value marks an overloaded method. Check all declarations before narrowing to the anchor.
    const methodsByName = new Map<string, FrameworkMethodDeclaration | undefined>();
    for (const method of typeContext.methods) {
      methodsByName.set(method.name, methodsByName.has(method.name) ? undefined : method);
    }
    const methodAnchors = context.anchors.filter(anchor =>
      anchor.absolutePath === typeContext.absolutePath && anchor.kind.toLowerCase() === "method");

    for (const statement of resource.statements) {
      const method = methodsByName.get(statement.id);
      const matchingStatement = method
        && statementMethodEvidence(context, typeContext, resourceAbsolutePath, statement, method, methodAnchors);
      if (matchingStatement) resolvedEvidence.push(matchingStatement);

      // Type-kind evidence is tied to the statement/resource itself, not to a
      // specific overloaded method - emitted unconditionally, independent of
      // the ambiguity/rankability check above.
      const parameterTypeTarget = qualifiedTypeTarget(statement.parameterType);
      if (parameterTypeTarget) {
        pendingTypeTargets.push({ kind: "MYBATIS_PARAMETER_TYPE", sourceFile: resourceAbsolutePath, target: parameterTypeTarget, weight: MYBATIS_PARAMETER_TYPE_WEIGHT, confidence: RESOLVED_TYPE_CONFIDENCE, detail: `${resource.namespace}.${statement.id} parameterType`, anchorIds: typeContext.anchorIds });
      }
      const resultTypeTarget = qualifiedTypeTarget(statement.resultType);
      if (resultTypeTarget) {
        pendingTypeTargets.push({ kind: "MYBATIS_RESULT_TYPE", sourceFile: resourceAbsolutePath, target: resultTypeTarget, weight: MYBATIS_RESULT_TYPE_WEIGHT, confidence: RESOLVED_TYPE_CONFIDENCE, detail: `${resource.namespace}.${statement.id} resultType`, anchorIds: typeContext.anchorIds });
      }
      if (statement.resultMap) {
        const localResultMap = resource.resultMaps.find(candidate => candidate.id === statement.resultMap);
        const externalReference = localResultMap ? undefined : crossNamespaceResultMapReference(statement.resultMap);
        // A qualified reference is accepted only when its exact namespace was
        // indexed and the target mapper declares the exact resultMap id.
        const resultMapFact = localResultMap
          ?? (externalReference
            ? resourceByNamespace.get(externalReference.namespace)?.resultMaps.find(candidate => candidate.id === externalReference.id)
            : undefined);
        const resultMapTypeTarget = qualifiedTypeTarget(resultMapFact?.type);
        if (resultMapTypeTarget) {
          pendingTypeTargets.push({ kind: "MYBATIS_RESULT_MAP", sourceFile: resourceAbsolutePath, target: resultMapTypeTarget, weight: MYBATIS_RESULT_MAP_WEIGHT, confidence: RESOLVED_TYPE_CONFIDENCE, detail: `${resource.namespace}.${statement.id} resultMap ${statement.resultMap}`, anchorIds: typeContext.anchorIds });
        }
      }
    }
  }

  const resolved = timedOut || pendingTypeTargets.length === 0
    ? { relativePathOf: () => undefined, truncated: false, timedOut }
    : await resolveFrameworkTargets(context, pendingTypeTargets.map(item => item.target));
  timedOut = timedOut || resolved.timedOut;
  for (const item of pendingTypeTargets) {
    const relativePath = resolved.relativePathOf(item.target);
    if (!relativePath) continue;
    resolvedEvidence.push({
      kind: item.kind,
      sourceFile: item.sourceFile,
      targetAbsolutePath: path.resolve(context.repoRoot, relativePath),
      weight: item.weight,
      confidence: item.confidence,
      detail: item.detail,
      anchorIds: item.anchorIds
    });
  }

  const evidence: EvidenceSignal[] = [];
  let signalSeq = 0;
  for (const item of resolvedEvidence) {
    for (const anchorId of item.anchorIds) {
      signalSeq += 1;
      evidence.push({
        signalId: `${MYBATIS_ADAPTER_ID}:${signalSeq}`,
        candidateFile: item.targetAbsolutePath,
        anchorId,
        kind: item.kind,
        family: "FRAMEWORK",
        provenance: "FRAMEWORK_INFERRED",
        confidence: item.confidence,
        completeness,
        weight: item.weight,
        sourceFile: item.sourceFile,
        positions: [],
        ...item.statementReadTarget,
        providerId: MYBATIS_ADAPTER_ID,
        providerVersion: MYBATIS_ADAPTER_VERSION,
        generation: context.generation,
        detail: item.detail,
        candidateMetadata: { categories: ["framework"], reasons: [item.kind], verifiedBy: [item.kind], matchCount: 0 }
      });
    }
  }

  if (timedOut) diagnostics.push("mybatis adapter: deadline exhausted before all bounded framework work completed");

  return {
    outcome: {
      providerId: MYBATIS_ADAPTER_ID,
      providerVersion: MYBATIS_ADAPTER_VERSION,
      evidence,
      completion: timedOut ? "PARTIAL_TIMEOUT" : limited ? "PARTIAL_LIMIT" : "COMPLETE",
      elapsedMs: Date.now() - startedAt
    },
    metadata: {},
    diagnostics
  };
}

export const mybatisAdapter: FrameworkAdapter = { id: MYBATIS_ADAPTER_ID, version: MYBATIS_ADAPTER_VERSION, isActive, collect };
