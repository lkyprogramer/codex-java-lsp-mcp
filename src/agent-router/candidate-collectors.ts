// input: Anchors, JavaIndex facts, and routing policy.
// output: Candidate map mutations for the static type and import graphs.
import path from "node:path";
import { rethrowIfTerminal } from "../runtime/intelligence-error.js";
import type { RoutingPolicy } from "../routing-policy.js";
import type { RouterIndex } from "./java-index-router.js";
import type { JavaSourceFacts } from "./router-facts.js";
import type { CandidateFile, ImpactOptions, ResolvedAnchor } from "../agent-types.js";
import {
  breakdown,
  calleeNamesFromRelations,
  candidateFromFacts,
  mergeCandidate,
  scoreBase,
  selectMainSourceImplementers,
  selectPreferredImplementers
} from "./candidate-helpers.js";

export type ImportGraphMetrics = {
  scannedAnchors: number;
  addedCandidates: number;
  skippedExisting: number;
  elapsedMs: number;
};

type CollectCandidatesInput = {
  readonly candidates: Map<string, CandidateFile>;
  readonly anchors: readonly ResolvedAnchor[];
  readonly options: ImpactOptions;
  readonly javaIndex: RouterIndex;
  readonly routingPolicy: RoutingPolicy;
  readonly generation?: number;
  /** Filled with interface implementers listed but not preferred (non-@Primary alternatives). */
  readonly alternativeImplementationPaths?: Set<string>;
};

type CollectImportGraphInput = CollectCandidatesInput & {
  readonly metrics: ImportGraphMetrics;
};

export function candidateFromAnchor(anchor: ResolvedAnchor): CandidateFile {
  return {
    absolutePath: anchor.absolutePath,
    path: anchor.path,
    module: anchor.module,
    layer: anchor.layer,
    sourceSet: anchor.sourceSet,
    score: 1000,
    matchCount: 0,
    positions: [{ line: anchor.line, column: anchor.column }],
    categories: ["target"],
    reasons: ["target"],
    confidence: "high",
    verifiedBy: ["anchor"],
    scoreBreakdown: [breakdown("anchor.target", "anchor", 1000, "anchor symbol and local behavior")]
  };
}

/**
 * Returns exactly the preferred implementation facts merged into `candidates`.  The
 * provider needs that identity for a bounded, exact second hop; deriving it
 * later from score/reason deltas is lossy when providers share candidates.
 */
export async function collectTypeGraphCandidates(input: CollectCandidatesInput): Promise<JavaSourceFacts[]> {
  const { candidates, anchors, options, javaIndex, routingPolicy, generation } = input;
  const implementations: JavaSourceFacts[] = [];
  for (const anchor of anchors) {
    if (!shouldUseTypeGraph(anchor)) {
      continue;
    }
    let isInterface = anchor.profile === "port";
    let anchorTypeId: string | undefined;
    let calleeNames: string[] = [];
    try {
      const anchorFacts = await javaIndex.factsFor(anchor.absolutePath, generation);
      isInterface = anchorFacts.kind === "interface";
      anchorTypeId = anchorFacts.typeId;
      const caller = anchorFacts.methods.find(method => method.name === anchor.methodName);
      calleeNames = calleeNamesFromRelations(caller?.relations);
    } catch (error) {
      rethrowIfTerminal(error);
      // A failed fact read must not prevent the ordinary type lookup; it only
      // means this candidate cannot claim the stronger implementation reason.
    }
    const typeName = anchor.className || path.basename(anchor.absolutePath, ".java");
    const listed = selectMainSourceImplementers(await javaIndex.findImplementers(
      typeName,
      20,
      anchor.absolutePath,
      { typeId: anchorTypeId, hydrate: true }
    ));
    // Listing an interface's implementations is not bean resolution: every
    // main-source implementer of an interface anchor is a candidate (D18/D19).
    // The @Primary choice alone is returned: it drives dependency fan-out and
    // (via static-provider) is the only seed of the implementation call continuation.
    // Class anchors keep the @Primary-only pool.
    const preferred = new Set(selectPreferredImplementers(listed));
    for (const facts of isInterface ? listed : [...preferred]) {
      if (preferred.has(facts)) {
        implementations.push(facts);
      } else {
        input.alternativeImplementationPaths?.add(facts.absolutePath);
      }
      const candidate = candidateFromFacts(
        facts,
        scoreBase(routingPolicy, "semantic", facts, anchor, options) + 70,
        "typeGraph",
        { methodName: anchor.methodName, typeName: anchor.className, calleeNames }
      );
      if (isInterface) {
        candidate.reasons = ["typeGraph:implementation-lookup"];
      }
      mergeCandidate(candidates, candidate);
    }
  }
  return implementations;
}

export async function collectImportGraphCandidates(input: CollectImportGraphInput): Promise<void> {
  const { candidates, anchors, options, javaIndex, routingPolicy, metrics, generation } = input;
  for (const anchor of anchors) {
    let anchorFacts: JavaSourceFacts;
    try {
      anchorFacts = await javaIndex.factsFor(anchor.absolutePath, generation);
    } catch (error) {
      rethrowIfTerminal(error);
      // Unavailable imports affect this anchor only.
      continue;
    }
    metrics.scannedAnchors += 1;
    const localImports = projectLocalImports(anchorFacts.imports, anchorFacts.packageName);
    const positionHint = { methodName: anchor.methodName, typeName: anchor.className };
    const typeName = anchor.className || path.basename(anchor.absolutePath, ".java");
    const importerLookupName = anchorFacts.packageName ? `${anchorFacts.packageName}.${typeName}` : typeName;
    // Drain both query promises, then preserve the declaration evidence if the reverse query timed out.
    const [declarations, importers] = await Promise.allSettled([
      javaIndex.findTypeDefinitions(localImports, 40, true),
      javaIndex.findImporters(importerLookupName, 20, { typeId: anchorFacts.typeId, hydrate: true })
    ]);
    if (declarations.status === "rejected") {
      rethrowIfTerminal(declarations.reason);
      if (importers.status === "rejected") rethrowIfTerminal(importers.reason);
      throw declarations.reason;
    }
    for (const facts of declarations.value) {
      if (facts.absolutePath === anchor.absolutePath) {
        continue;
      }
      const alreadyCandidate = candidates.has(facts.absolutePath);
      if (alreadyCandidate) {
        metrics.skippedExisting += 1;
      }
      mergeCandidate(
        candidates,
        candidateFromFacts(facts, scoreBase(routingPolicy, "semantic", facts, anchor, options) + 65, "importGraph", positionHint)
      );
      if (!alreadyCandidate) {
        metrics.addedCandidates += 1;
      }
    }
    if (importers.status === "rejected") throw importers.reason;
    for (const facts of importers.value) {
      if (facts.absolutePath === anchor.absolutePath) {
        continue;
      }
      const alreadyCandidate = candidates.has(facts.absolutePath);
      if (alreadyCandidate) {
        metrics.skippedExisting += 1;
      }
      const candidate = candidateFromFacts(
        facts,
        scoreBase(routingPolicy, "semantic", facts, anchor, options) + 20,
        "importGraph",
        positionHint
      );
      candidate.reasons = ["importGraph:reverse"];
      mergeCandidate(candidates, candidate);
      if (!alreadyCandidate) {
        metrics.addedCandidates += 1;
      }
    }
  }
}

function shouldUseTypeGraph(anchor: ResolvedAnchor): boolean {
  return anchor.kind === "interface" || new Set(["port", "repository", "service"]).has(anchor.profile);
}

function projectLocalImports(imports: string[], packageName: string | undefined): string[] {
  if (!packageName) {
    return [];
  }
  const segments = packageName.split(".");
  const prefixLength = segments.length >= 3 ? 2 : 1;
  const prefix = segments.slice(0, prefixLength).join(".");
  return imports.filter(value => value.startsWith(`${prefix}.`));
}
