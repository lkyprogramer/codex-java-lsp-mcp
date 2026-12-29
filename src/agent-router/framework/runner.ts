// input: A registry of FrameworkAdapters plus one request's FrameworkAdapterContext.
// output: One merged ProviderOutcome (ready to slot into index.ts's outcomes array with zero
//         special-casing) plus side-channel metadata/diagnostics per adapter.
// pos: Task 27 Slice C - generic runner; registers/runs adapters, never interprets their output.
import type { Completion } from "../../runtime/completion.js";
import { rethrowIfTerminal } from "../../runtime/intelligence-error.js";
import type { FrameworkIndexView } from "../framework-index-view.js";
import type { ProviderOutcome } from "../evidence.js";
import type { FrameworkAdapter, FrameworkAdapterContext, FrameworkAdapterMetadata } from "./adapter.js";
import { createFrameworkPreflight } from "./shared.js";

export const FRAMEWORK_PROVIDER_ID = "framework";
export const FRAMEWORK_PROVIDER_VERSION = "1";

/** A traversal seed larger than this is a candidate-discovery problem upstream, not something an adapter should pay to scan per request. */
export const MAX_FRAMEWORK_TRAVERSAL_FILES = 200;

export type FrameworkRunResult = {
  outcome: ProviderOutcome;
  /** Keyed by adapter id - only adapters that were active and ran successfully contribute an entry. */
  metadata: Record<string, FrameworkAdapterMetadata>;
  diagnostics: string[];
};

/**
 * Adapters often need the same bounded whole-file facts for activation and
 * collection.  Preserve the index boundary, but reuse an identical request
 * within this router invocation so framework packs do not pay duplicate
 * worker serialization/deserialization cost.  A rejected query is evicted:
 * an adapter's fail-soft retry opportunity must remain independent.
 */
function requestMemoizedFrameworkFacts(index: FrameworkIndexView) {
  type FrameworkFactsPromise = ReturnType<FrameworkIndexView["frameworkFactsForFiles"]>;
  const factsByRequest = new Map<string, FrameworkFactsPromise>();
  return (files: readonly string[], generation?: number): FrameworkFactsPromise => {
    const key = `${generation ?? ""}\0${files.join("\0")}`;
    const cached = factsByRequest.get(key);
    if (cached) {
      return cached.catch(error => {
        rethrowIfTerminal(error);
        // A piggybacking adapter's fail-soft retry opportunity stays independent of an earlier adapter's transient failure.
        if (factsByRequest.get(key) === cached) {
          factsByRequest.delete(key);
        }
        return index.frameworkFactsForFiles(files, generation);
      });
    }
    const request = index.frameworkFactsForFiles(files, generation);
    factsByRequest.set(key, request);
    void request.catch(() => {
      if (factsByRequest.get(key) === request) {
        factsByRequest.delete(key);
      }
    });
    return request;
  };
}

// Completion vocabulary has no inherent order; this is the runner's own
// "how whole is the merged result" ranking, worst first, used only to fold
// multiple adapters'/stages' completions into one.
const COMPLETION_SEVERITY: Record<Completion, number> = {
  FAILED: 0,
  CANCELLED: 1,
  PARTIAL_TIMEOUT: 2,
  PARTIAL_LIMIT: 3,
  COMPLETE: 4
};

function worseCompletion(left: Completion, right: Completion): Completion {
  return COMPLETION_SEVERITY[left] <= COMPLETION_SEVERITY[right] ? left : right;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Runs every registered adapter against one bounded context, fail-soft: an
 * adapter that throws is logged and never fails the request - one broken
 * framework pack must not take down candidate discovery for every other
 * evidence source. Activation failures run the bounded collector
 * conservatively, because skipping would turn an unknown framework state into
 * a false negative. A
 * deadline check before each adapter stops the loop early (not mid-adapter;
 * an adapter's own collect() is responsible for respecting the same budget
 * internally, same convention as every other provider in this codebase) and
 * marks the merged result PARTIAL_TIMEOUT rather than silently returning
 * whatever ran before the cutoff as if it were complete.
 */
export async function runFrameworkAdapters(
  adapters: readonly FrameworkAdapter[],
  context: FrameworkAdapterContext
): Promise<FrameworkRunResult> {
  const startedAt = Date.now();
  if (adapters.length === 0) {
    return {
      outcome: {
        providerId: FRAMEWORK_PROVIDER_ID,
        providerVersion: FRAMEWORK_PROVIDER_VERSION,
        evidence: [],
        completion: "COMPLETE",
        elapsedMs: Date.now() - startedAt
      },
      metadata: {},
      diagnostics: []
    };
  }
  const preflight = createFrameworkPreflight(context.frameworkIndex);
  const candidateFiles = context.candidateFiles.slice(0, MAX_FRAMEWORK_TRAVERSAL_FILES);
  const included = new Set(candidateFiles);
  const boundedContext: FrameworkAdapterContext = {
    ...context,
    preflight,
    requestFrameworkFactsForFiles: requestMemoizedFrameworkFacts(context.frameworkIndex),
    candidateFiles,
    staticEvidence: context.staticEvidence.filter(candidate => included.has(candidate.file))
  };
  const evidence: ProviderOutcome["evidence"] = [];
  const metadata: Record<string, FrameworkAdapterMetadata> = {};
  const diagnostics: string[] = [];
  let completion: Completion = "COMPLETE";

  if (context.budget.expired()) {
    completion = worseCompletion(completion, "PARTIAL_TIMEOUT");
    diagnostics.push(`framework adapter runner: deadline exhausted before adapter "${adapters[0].id}" ran`);
  } else {
    const adapterResults = await Promise.all(
      adapters.map(adapter => runFrameworkAdapter(adapter, boundedContext))
    );
    for (let index = 0; index < adapters.length; index += 1) {
      const adapter = adapters[index];
      const result = adapterResults[index];
      evidence.push(...result.evidence);
      if (result.metadata !== undefined) {
        metadata[adapter.id] = result.metadata;
      }
      diagnostics.push(...result.diagnostics);
      completion = worseCompletion(completion, result.completion);
    }
  }

  if (preflight.statusUnavailable()) {
    completion = worseCompletion(completion, "FAILED");
  }
  diagnostics.push(...preflight.diagnostics());

  return {
    outcome: {
      providerId: FRAMEWORK_PROVIDER_ID,
      providerVersion: FRAMEWORK_PROVIDER_VERSION,
      evidence,
      completion,
      elapsedMs: Date.now() - startedAt
    },
    metadata,
    diagnostics
  };
}

type SingleAdapterResult = {
  readonly evidence: ProviderOutcome["evidence"];
  readonly metadata?: FrameworkAdapterMetadata;
  readonly diagnostics: readonly string[];
  readonly completion: Completion;
};

async function runFrameworkAdapter(
  adapter: FrameworkAdapter,
  boundedContext: FrameworkAdapterContext
): Promise<SingleAdapterResult> {
  const diagnostics: string[] = [];
  let completion: Completion = "COMPLETE";
  if (boundedContext.budget.expired()) {
    return {
      evidence: [],
      diagnostics: [`framework adapter runner: deadline exhausted before adapter "${adapter.id}" ran`],
      completion: "PARTIAL_TIMEOUT"
    };
  }
  let active: boolean;
  try {
    active = await adapter.isActive(boundedContext);
  } catch (error) {
    rethrowIfTerminal(error);
    // Unknown activation must keep the bounded collector eligible.
    diagnostics.push(`framework adapter "${adapter.id}" isActive() threw: ${errorMessage(error)}`);
    completion = worseCompletion(completion, "FAILED");
    active = !boundedContext.budget.expired();
    if (active) {
      diagnostics.push(`framework adapter "${adapter.id}" is running conservatively after activation failure`);
    }
  }
  if (boundedContext.budget.expired()) {
    diagnostics.push(`framework adapter runner: deadline exhausted while adapter "${adapter.id}" was activating`);
    return {
      evidence: [],
      diagnostics,
      completion: worseCompletion(completion, "PARTIAL_TIMEOUT")
    };
  }
  if (!active) {
    return { evidence: [], diagnostics, completion };
  }
  try {
    const result = await adapter.collect(boundedContext);
    return {
      evidence: result.outcome.evidence,
      metadata: result.metadata,
      diagnostics: [...diagnostics, ...result.diagnostics],
      completion: worseCompletion(completion, result.outcome.completion)
    };
  } catch (error) {
    rethrowIfTerminal(error);
    // An adapter failure leaves independent framework evidence usable.
    diagnostics.push(`framework adapter "${adapter.id}" collect() threw: ${errorMessage(error)}`);
    return {
      evidence: [],
      diagnostics,
      completion: worseCompletion(completion, "FAILED")
    };
  }
}
