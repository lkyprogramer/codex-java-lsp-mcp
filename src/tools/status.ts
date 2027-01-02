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

const RETIREMENT_NOTE = "JDT LS is permanently retired. Use java_symbol or java_impact to query the static index.";
const MEMORY_NOTE = "Status reads memory only. Run a static query to prepare an unstarted workspace.";

export const statusSchema = {
  projectId: z.string().min(1).optional(),
  repoRoot: z.string().min(1).optional(),
  file: z.string().min(1).optional(),
  start: z.boolean().default(false).describe("Legacy JDT start flag. No runtime is started."),
  detail: detailSchema.describe("compact (default, v2), summary (v1), diagnostic.")
};

/** Advertised tools/list input schema: omits the legacy JDT `start` flag while call-time validation still accepts it. */
export const statusAdvertisedSchema = {
  projectId: statusSchema.projectId,
  repoRoot: statusSchema.repoRoot,
  file: statusSchema.file,
  detail: statusSchema.detail
};

export function summarizeResourceStatus(resource: NonNullable<ToolContext["resource"]>): Record<string, unknown> {
  return {
    maxRuntimeEntries: resource.maxRuntimeEntries,
    idleTtlMs: resource.idleTtlMs,
    activeRepos: resource.activeRepos,
    workspaceRetainedOnShutdown: resource.workspaceRetainedOnShutdown
  };
}

/**
 * java_status(start=false) (contract §2.6): only what this process already holds in memory. An
 * unknown repo is NOT_READY with no runtime; nothing is probed, scanned, read from an index or started.
 */
export function javaStatusFromMemory(
  state: { resolved: ResolvedRepo; context?: ToolContext; labels: ViewLabels; javaIndex?: JavaIndexStatus; layout?: LayoutContext; indexPreparation?: IndexPreparation },
  args: z.infer<z.ZodObject<typeof statusSchema>>
): Record<string, unknown> {
  const { resolved, context } = state;
  const runtime = context ? "ACTIVE" : "NONE";
  const lsp = { enabled: false, reason: "JDT_REMOVED" };
  const note = args.start ? RETIREMENT_NOTE : undefined;
  const indexPreparation = state.indexPreparation && indexPreparationStatus(resolved.repoRoot, state.indexPreparation);
  if (args.detail === undefined || args.detail === "compact") {
    const { labels, javaIndex } = state;
    return compact({
      version: 2,
      repoRoot: resolved.repoRoot,
      repoHash: resolved.repoHash,
      runtime,
      state: "NEW",
      started: false,
      lsp,
      note,
      indexView: compact({ state: labels.state, snapshotId: labels.snapshotId }),
      indexPreparation,
      javaIndex: javaIndex && compact({ state: javaIndex.state, files: javaIndex.files,
        coverage: summarizeCoverage(javaIndex), pendingBackground: javaIndex.pendingBackground })
    });
  }
  const full = compact({
    state: "NEW",
    started: false,
    repoRoot: resolved.repoRoot,
    repoHash: resolved.repoHash,
    rootSource: resolved.rootSource,
    aliases: resolved.aliases,
    layoutProfile: resolved.layoutProfile,
    layout: state.layout,
    lsp,
    runtime,
    indexView: state.labels,
    indexPreparation,
    javaIndex: state.javaIndex,
    note: note ?? MEMORY_NOTE
  });
  if (isDiagnosticDetail(args.detail)) return full;
  return compact({
    state: "NEW",
    started: false,
    repoRoot: resolved.repoRoot,
    repoHash: resolved.repoHash,
    rootSource: resolved.rootSource,
    aliases: resolved.aliases,
    layoutProfile: resolved.layoutProfile,
    layout: state.layout && summarizeLayout(state.layout),
    lsp,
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
