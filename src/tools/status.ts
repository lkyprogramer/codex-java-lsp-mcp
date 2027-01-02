// input: java_status MCP request and the runtime's in-memory index state.
// output: Static index readiness and a compatibility response for start=true.
// pos: Public status tool.
import { z } from "zod";
import type { LayoutContext } from "../layout-probe.js";
import type { JavaIndexStatus } from "../java-index/index-types.js";
import { summarizeCoverage } from "../java-index/java-index-view.js";
import type { ResolvedRepo } from "../repo-resolver.js";
import type { ViewLabels } from "../java-index/snapshot/request-view.js";
import { indexPreparationStatus, type IndexPreparation } from "../runtime/index-readiness.js";
import type { ToolContext } from "./context.js";
import { compact, detailSchema, isDiagnosticDetail } from "./shared.js";

export const JDT_RETIREMENT_NOTE = "JDT LS is permanently retired. Static queries (java_symbol or java_impact) prepare workspaces on demand.";
const MEMORY_NOTE = "Status reads memory only. Run a static query to prepare an unstarted workspace.";

type StaticStatusState = "READY" | "PREPARING" | "NOT_STARTED" | "UNAVAILABLE";

export const statusSchema = {
  projectId: z.string().min(1).optional(),
  repoRoot: z.string().min(1).optional(),
  file: z.string().min(1).optional(),
  start: z.boolean().default(false).describe("Legacy JDT start flag. No runtime is started."),
  detail: detailSchema.describe("compact (default, v3), summary, diagnostic.")
};

export function summarizeResourceStatus(resource: NonNullable<ToolContext["resource"]>): Record<string, unknown> {
  return {
    maxRuntimeEntries: resource.maxRuntimeEntries,
    idleTtlMs: resource.idleTtlMs,
    activeRepos: resource.activeRepos,
    workspaceRetainedOnShutdown: resource.workspaceRetainedOnShutdown
  };
}

function deriveStaticStatusState(labels: ViewLabels, indexPreparation?: IndexPreparation): StaticStatusState {
  if (labels.state === "FRESH" || labels.state === "STALE") return "READY";
  switch (indexPreparation?.state) {
    case "BUILDING":
    case "SCHEDULED":
    case "RETRYING":
      return "PREPARING";
    case "UNAVAILABLE":
      return "UNAVAILABLE";
    case "NOT_STARTED":
    default:
      return "NOT_STARTED";
  }
}

/**
 * java_status(start=false) (contract §2.6): only what this process already holds in memory. An
 * unknown repo is NOT_STARTED with no runtime; nothing is probed, scanned, read from an index or started.
 */
export function javaStatusFromMemory(
  state: { resolved: ResolvedRepo; context?: ToolContext; labels: ViewLabels; javaIndex?: JavaIndexStatus; layout?: LayoutContext; indexPreparation?: IndexPreparation },
  args: z.infer<z.ZodObject<typeof statusSchema>>
): Record<string, unknown> {
  const { resolved, context } = state;
  const runtime = context ? "ACTIVE" : "NONE";
  const derivedState = deriveStaticStatusState(state.labels, state.indexPreparation);
  const retirement = args.start ? { started: false, lsp: { enabled: false, reason: "JDT_REMOVED" } } : {};
  const note = args.start ? JDT_RETIREMENT_NOTE : undefined;
  const indexPreparation = state.indexPreparation && indexPreparationStatus(resolved.repoRoot, state.indexPreparation);
  if (args.detail === undefined || args.detail === "compact") {
    const { labels, javaIndex } = state;
    return compact({
      version: 3,
      repoRoot: resolved.repoRoot,
      repoHash: resolved.repoHash,
      runtime,
      state: derivedState,
      ...retirement,
      note,
      indexView: compact({ state: labels.state, snapshotId: labels.snapshotId }),
      indexPreparation,
      javaIndex: javaIndex && compact({ state: javaIndex.state, files: javaIndex.files,
        coverage: summarizeCoverage(javaIndex), pendingBackground: javaIndex.pendingBackground })
    });
  }
  const full = compact({
    state: derivedState,
    ...retirement,
    repoRoot: resolved.repoRoot,
    repoHash: resolved.repoHash,
    rootSource: resolved.rootSource,
    aliases: resolved.aliases,
    layoutProfile: resolved.layoutProfile,
    layout: state.layout,
    runtime,
    indexView: state.labels,
    indexPreparation,
    javaIndex: state.javaIndex,
    note: note ?? MEMORY_NOTE
  });
  if (isDiagnosticDetail(args.detail)) return full;
  return compact({
    state: derivedState,
    ...retirement,
    repoRoot: resolved.repoRoot,
    repoHash: resolved.repoHash,
    rootSource: resolved.rootSource,
    aliases: resolved.aliases,
    layoutProfile: resolved.layoutProfile,
    layout: state.layout && summarizeLayout(state.layout),
    runtime,
    indexView: summarizeView(state.labels),
    note,
    indexPreparation,
    javaIndex: state.javaIndex && summarizeJavaIndex(state.javaIndex)
  });
}

function summarizeView(view: ViewLabels): Record<string, unknown> {
  return compact({ state: view.state, workspaceId: view.workspaceId, snapshotId: view.snapshotId, contentManifestId: view.contentManifestId,
    bindingVersion: view.bindingVersion, coveredThroughSeq: view.coveredThroughSeq });
}

function summarizeJavaIndex(status: JavaIndexStatus): Record<string, unknown> {
  return compact({
    state: status.state,
    indexedGeneration: status.indexedGeneration,
    files: status.files,
    coverage: summarizeCoverage(status),
    pendingBackground: status.pendingBackground,
    db: status.db,
    builder: status.builder
  });
}

function summarizeLayout(layout: LayoutContext): Record<string, unknown> {
  return {
    layout: layout.layout,
    layoutProfile: layout.layoutProfile,
    sourceRootCount: layout.sourceRoots.length,
    resourceRootCount: layout.resourceRoots.length,
    broadRoots: layout.broadRoots
  };
}
