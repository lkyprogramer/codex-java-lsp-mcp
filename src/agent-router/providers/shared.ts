// input: A provider's own touched CandidateFile map and the identity of a provider run.
// output: Signal-id allocation and candidate metadata projection.
// pos: Task 24 Steps 5-8 - shared plumbing for every providers/*-provider.ts file.
import type { CandidateFile } from "../../agent-types.js";
import type { EvidenceCandidateMetadata } from "../evidence.js";

export function candidateMetadata(
  candidate: Pick<CandidateFile, "categories" | "reasons" | "verifiedBy" | "matchCount">,
  overrides: Partial<EvidenceCandidateMetadata> = {}
): EvidenceCandidateMetadata {
  return {
    categories: [...(overrides.categories ?? candidate.categories)],
    reasons: [...(overrides.reasons ?? candidate.reasons)],
    verifiedBy: [...(overrides.verifiedBy ?? candidate.verifiedBy ?? [])],
    matchCount: overrides.matchCount ?? candidate.matchCount
  };
}

/**
 * A touched candidate is one a provider's wrapped collector actually merged
 * evidence into. Providers project only those private collector entries into
 * EvidenceSignal metadata; untouched zero stubs never cross that boundary.
 */
export function isTouchedCandidate(candidate: CandidateFile): boolean {
  return candidate.score !== 0 || candidate.reasons.length > 0 || candidate.matchCount !== 0;
}

let signalSequence = 0;

export function nextSignalId(providerId: string): string {
  signalSequence += 1;
  return `${providerId}:${signalSequence}`;
}
