// input: The owner's in-memory workspace round state and a static-index failure.
// output: Preparation state and explicit recovery instructions for MCP callers.
// pos: Shared readiness contract for java_status and cold static-query errors.
import type { JavaIndexStatus } from "../java-index/index-types.js";
import { sameRoot } from "../java-index/snapshot/binding.js";
import type { IndexOwner, PreparationPhase, WorkspaceIndex } from "../java-index/snapshot/index-owner.js";
import { summarizeQuarantine, type QuarantineSummary } from "../java-index/snapshot/quarantine.js";
import { withRequestView, type RequestView, type ViewLabels } from "../java-index/snapshot/request-view.js";
import type { LayoutContext } from "../layout-probe.js";
import type { ManagedToolContext } from "../repo-runtime-manager.js";
import type { ResolvedRepo } from "../repo-resolver.js";
import type { DeadlineBudget } from "./deadline-budget.js";
import { JavaIntelligenceError, rethrowIfTerminal } from "./intelligence-error.js";

export type IndexPreparation = {
  state: "NOT_STARTED" | "SCHEDULED" | "BUILDING" | "RETRYING" | "UNAVAILABLE";
  phase?: PreparationPhase;
  lastError?: string;
  retryInMs?: number;
  quarantine?: QuarantineSummary;
};

export function describeIndexPreparation(
  workspace?: { roundInFlight: boolean; phase?: PreparationPhase; lastError?: string; retryInMs?: number },
  unavailable?: string,
  quarantine?: QuarantineSummary
): IndexPreparation {
  const q = quarantine ? { quarantine } : {};
  if (unavailable !== undefined) return { state: "UNAVAILABLE", lastError: unavailable, ...q };
  if (!workspace) return { state: "NOT_STARTED", ...q };
  return {
    state: workspace.roundInFlight ? "BUILDING" : workspace.lastError ? "RETRYING" : "SCHEDULED",
    ...(workspace.roundInFlight && workspace.phase ? { phase: workspace.phase } : {}),
    ...(workspace.lastError !== undefined ? { lastError: workspace.lastError } : {}),
    ...(workspace.retryInMs !== undefined ? { retryInMs: workspace.retryInMs } : {}),
    ...q
  };
}

export type MemoryIndexState = {
  resolved: ResolvedRepo;
  context?: ManagedToolContext;
  labels: ViewLabels;
  javaIndex?: JavaIndexStatus;
  layout?: LayoutContext;
  indexPreparation?: IndexPreparation;
};

/** The tracked layout belongs to this binding's confirmed workspace round. */
export function confirmedWorkspaceLayout(view: RequestView, workspace: WorkspaceIndex | undefined): LayoutContext | undefined {
  const binding = view.binding;
  if (!binding || !workspace || view.labels.state !== "FRESH" || workspace.workspaceId !== binding.workspaceId ||
      workspace.viewState(binding) !== "FRESH") return undefined;
  const tracker = workspace.tracker;
  return sameRoot(binding.root, tracker.root) ? tracker.latestLayout(binding) : undefined;
}

/** Status-only reads the existing owner and runtime; this path never opens or prepares a workspace. */
export async function readMemoryIndexStatus<T>(input: {
  resolved: ResolvedRepo;
  entry?: { context: ManagedToolContext; stoppedAt?: number;
    snapshots: ReadonlyMap<string, { status: JavaIndexStatus; layout: LayoutContext; layoutRound?: LayoutContext }> };
  owner?: IndexOwner;
  budget: DeadlineBudget;
  signal?: AbortSignal;
  unavailable?: string;
  resource: ManagedToolContext["resource"];
}, handler: (state: MemoryIndexState) => Promise<T>): Promise<T> {
  const { resolved, entry, owner, budget, signal } = input;
  const workspace = owner?.peek(resolved.repoRoot);
  const quarantine = owner ? summarizeQuarantine(
    (workspace ? owner.store?.quarantineOf?.(workspace.workspaceId) : undefined)
    ?? owner.store?.quarantineForRoot?.(resolved.repoRoot)
  ) : undefined;
  if (!entry || entry.stoppedAt !== undefined || !workspace || !owner) {
    return handler({ resolved, context: entry?.stoppedAt === undefined ? entry?.context : undefined, labels: { state: "NOT_READY" },
      indexPreparation: describeIndexPreparation(undefined, input.unavailable, quarantine) });
  }
  entry.context.resource = input.resource;
  return withRequestView({ owner, budget, signal, start: false, resolve: async () => resolved.repoRoot,
    handler: async view => {
      const runtime = view.snapshotId ? entry.snapshots.get(view.snapshotId) : undefined;
      const trackedLayout = confirmedWorkspaceLayout(view, workspace);
      const layout = trackedLayout?.layoutProfile === resolved.layoutProfile ? trackedLayout
        : trackedLayout && runtime?.layoutRound === trackedLayout && runtime.layout.layoutProfile === resolved.layoutProfile ? runtime.layout
        : undefined;
      return handler({ resolved, context: entry.context, labels: view.labels, javaIndex: runtime?.status, layout,
        ...(view.labels.state === "NOT_READY" ? { indexPreparation: describeIndexPreparation(workspace.waitingForDemand ? undefined : workspace.status(), undefined, quarantine) } : {}) });
    }
  });
}

function indexStatusCheck(repoRoot: string) {
  return { tool: "java_status", arguments: { repoRoot, start: false } } as const;
}

function quarantinePrefix(quarantine: QuarantineSummary | undefined): string {
  if (!quarantine) return "";
  const id = quarantine.snapshotId ? ` ${quarantine.snapshotId}` : "";
  return `Prior snapshot${id} was quarantined (${quarantine.reason}: ${quarantine.message}). `;
}

/** Give a poll action only while preparation can advance without another query. */
export function indexPreparationStatus(repoRoot: string, preparation: IndexPreparation): IndexPreparation & {
  instructions: string; retryAfterMs?: number; nextAction?: ReturnType<typeof indexStatusCheck>;
} {
  const prefix = quarantinePrefix(preparation.quarantine);
  if (preparation.state === "NOT_STARTED") {
    return { ...preparation, instructions: `${prefix}Run the intended static query now with this repoRoot: java_symbol (operation=query, backend=static) or java_impact (semanticPolicy=fast). Polling java_status(start=false) does not start indexing.` };
  }
  if (preparation.state === "UNAVAILABLE") {
    return { ...preparation, instructions: `${prefix}The static index owner is unavailable. Inspect lastError and use native search while diagnosing it.` };
  }
  const delay = { checking: 1000, seed: 1000, queued: 5000, full: 15000, delta: 3000, publishing: 1000 };
  return {
    ...preparation, nextAction: indexStatusCheck(repoRoot), retryAfterMs: Math.max(delay[preparation.phase ?? "checking"], preparation.retryInMs ?? 0),
    instructions: `${prefix}Use native search in repoRoot now (rg -n -F -- '<name>' .). Check nextAction after retryAfterMs. Retry the original tool call with its original arguments when indexView.snapshotId exists and state is FRESH or STALE. Otherwise inspect indexPreparation.lastError.`
  };
}

export class IndexNotReadyError extends JavaIntelligenceError {
  readonly recovery: {
    status: "INDEX_NOT_READY";
    repoRoot: string;
    indexView: { state: "NOT_READY" };
    preparation: IndexPreparation;
    quarantine?: QuarantineSummary;
    retryable: boolean;
    retryAfterMs?: number;
    nextAction: ReturnType<typeof indexStatusCheck>;
    instructions: string;
  };

  constructor(repoRoot: string, preparation: IndexPreparation, cause: Error) {
    super("INDEX_PARTIAL", `Static Java index is not ready for ${repoRoot} (${preparation.state}).`, cause);
    const advice = indexPreparationStatus(repoRoot, preparation);
    this.recovery = {
      status: "INDEX_NOT_READY", repoRoot, indexView: { state: "NOT_READY" }, preparation,
      ...(preparation.quarantine ? { quarantine: preparation.quarantine } : {}),
      retryable: advice.retryAfterMs !== undefined,
      ...(advice.retryAfterMs !== undefined ? { retryAfterMs: advice.retryAfterMs } : {}),
      nextAction: advice.nextAction ?? indexStatusCheck(repoRoot), instructions: advice.instructions
    };
  }
}

/** Add recovery only for a query that actually held a NOT_READY view. Other failures keep their classification. */
export async function withIndexReadiness<T>(
  context: { repoRoot: string; indexView?: Pick<ViewLabels, "state">; indexPreparation?: IndexPreparation },
  operation: () => Promise<T>
): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    rethrowIfTerminal(error);
    if (error instanceof JavaIntelligenceError && error.code === "INDEX_PARTIAL"
      && context.indexView?.state === "NOT_READY" && context.indexPreparation) {
      throw new IndexNotReadyError(context.repoRoot, context.indexPreparation, error);
    }
    throw error;
  }
}
