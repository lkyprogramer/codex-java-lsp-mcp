// input: java_status MCP request and optional start flag.
// output: Current JDT LS, watcher, JavaIndex, and router cache status.
// pos: V6 status tool handler.
import { z } from "zod";
import { existsSync } from "node:fs";
import path from "node:path";
import { readRuntimeBuild, type RuntimeBuildInfo } from "../build-info.js";
import { probeLayoutOffThread, type LayoutContext } from "../layout-probe.js";
import type { JdtlsProgressStatus } from "../jdtls-session.js";
import type { GeneratedCodeStatus } from "../generated-code.js";
import type { JavaIndexStatus } from "../java-index/index-types.js";
import { summarizeCoverage } from "../java-index/java-index-view.js";
import type { ProjectJdkStatus } from "../project-jdk.js";
import type { ResolvedRepo } from "../repo-resolver.js";
import type { ViewLabels } from "../java-index/snapshot/request-view.js";
import type { RequestContext } from "../runtime/request-context.js";
import { JavaIntelligenceError } from "../runtime/intelligence-error.js";
import { indexPreparationStatus, type IndexPreparation } from "../runtime/index-readiness.js";
import type { ToolContext } from "./context.js";
import { compact, detailSchema, isDiagnosticDetail, resolveDetail } from "./shared.js";

type SessionStatus = ReturnType<ToolContext["session"]["status"]>;

/**
 * Task 35 (Phase 5 decision KEEP_EXPLICIT): a real fresh-workspace first
 * "references" request took 32-42s against a real repo - the plan's Step 8
 * "java_status exposes why auto skipped" requirement, satisfied as a static
 * policy explanation since the skip/run decision itself
 * (agent-router/semantic.ts's shouldUseSemantic) never depends on live
 * session state, only on options.semanticPolicy/mode/anchor.profile.
 */
const AUTO_SEMANTIC_POLICY_EXPLANATION =
  "semanticPolicy=auto runs live JDT semantic lookups only for service-profile anchors. READY follows the initial project import and search index barrier; later edits can trigger more indexing. semanticPolicy=required (or mode=precision/recall) always runs it within the request deadline; semanticPolicy=fast never does.";

type DisabledStatus = {
  readonly repoRoot: string;
  readonly rootSource?: ToolContext["rootSource"];
  readonly repoHash?: string;
  readonly aliases: string[];
  readonly layoutProfile?: string;
  readonly layout: LayoutContext;
  readonly runtimeBuild: RuntimeBuildInfo;
  readonly rootWarnings: string[];
  readonly lsp: ToolContext["lsp"];
  readonly started: false;
  readonly note: string;
};

type StatusSummaryInput = {
  readonly context: ToolContext;
  readonly sessionStatus: SessionStatus;
  readonly layout: LayoutContext;
  readonly runtimeBuild: RuntimeBuildInfo;
  readonly warnings: string[];
  readonly javaIndex?: JavaIndexStatus;
};

export const statusSchema = {
  projectId: z.string().min(1).optional(),
  repoRoot: z.string().min(1).optional(),
  file: z.string().min(1).optional(),
  start: z.boolean().default(false),
  detail: detailSchema.describe("compact (default, v2), summary (v1), diagnostic.")
};

export async function javaStatus(
  context: ToolContext,
  _args: z.infer<z.ZodObject<typeof statusSchema>>,
  request?: Pick<RequestContext, "budget">
): Promise<Record<string, unknown>> {
  const detail = resolveDetail(_args.detail);
  const layout = await probeLayoutOffThread(context.repoRoot, context.layoutProfile);
  const runtimeBuild = readRuntimeBuild();
  const warnings = rootWarnings(context.repoRoot);
  if (_args.start) {
    if (context.lsp && !context.lsp.enabled) {
      const disabled: DisabledStatus = {
        repoRoot: context.repoRoot,
        rootSource: context.rootSource,
        repoHash: context.repoHash,
        aliases: context.aliases || [],
        layoutProfile: context.layoutProfile,
        layout,
        runtimeBuild,
        rootWarnings: warnings,
        lsp: context.lsp,
        started: false,
        note: context.lsp.enableHint || "Enable this project in projects.json before starting JDT LS."
      };
      if (isDiagnosticDetail(detail)) return disabled;
      return detail === "compact" ? disabledCompact(disabled) : disabledSummary(disabled);
    }
    try {
      await context.session.ensureStarted(request?.budget);
    } catch (error) {
      if (!(error instanceof JavaIntelligenceError) || error.code !== "DEADLINE_EXCEEDED") throw error;
    }
  }
  const sessionStatus = context.session.status();
  const javaIndex = await context.javaIndexClient?.status({ budget: request?.budget }).catch(
    () => context.javaIndexClient?.localStatus?.()
  );
  if (detail === "compact") {
    return statusCompact({ context, sessionStatus, javaIndex });
  }
  const full = {
    ...sessionStatus,
    repoHash: context.repoHash,
    rootSource: context.rootSource,
    aliases: context.aliases || [],
    layoutProfile: context.layoutProfile,
    layout,
    runtimeBuild,
    rootWarnings: warnings,
    lsp: context.lsp,
    repoRoot: context.repoRoot,
    javaIndex,
    indexView: context.indexView,
    rgCache: context.router.rgCacheStatus(),
    semanticAutoPolicy: AUTO_SEMANTIC_POLICY_EXPLANATION,
    note: "This MCP server is read-only and exposes the Java impact router."
  };
  return isDiagnosticDetail(detail)
    ? full
    : statusSummary({ context, sessionStatus, layout, runtimeBuild, warnings, javaIndex });
}

export function summarizeSessionStatus(status: SessionStatus): Record<string, unknown> {
  return compact({
    repoRoot: status.repoRoot,
    state: status.state,
    started: status.started,
    pid: status.pid,
    startingPid: status.startingPid,
    restartBackoff: compact({
      consecutiveFailures: status.restartBackoff.consecutiveFailures || undefined,
      retryAfterMs: status.restartBackoff.retryAfterMs,
      blockedUntilExplicitReset: status.restartBackoff.blockedUntilExplicitReset || undefined,
      lastErrorCode: status.restartBackoff.lastErrorCode,
      lastErrorMessage: status.restartBackoff.lastErrorMessage
    }),
    startedAt: status.startedAt,
    knownDiagnostics: status.knownDiagnostics,
    openDocuments: status.openDocuments,
    buildSystem: status.buildSystem,
    projectJdk: summarizeProjectJdk(status.projectJdk),
    generatedCode: summarizeGeneratedCode(status.generatedCode),
    progress: summarizeProgress(status.progress)
  });
}

export function summarizeResourceStatus(resource: NonNullable<ToolContext["resource"]>): Record<string, unknown> {
  return {
    maxActiveRepos: resource.maxActiveRepos,
    idleTtlMs: resource.idleTtlMs,
    jdtlsXmx: resource.jdtlsXmx,
    activeRepos: resource.activeRepos,
    activeJdtlsPids: resource.activeJdtlsPids,
    importConcurrency: resource.importConcurrency,
    workspaceRetainedOnShutdown: resource.workspaceRetainedOnShutdown
  };
}

function rootWarnings(repoRoot: string): string[] {
  return hasBuildFile(repoRoot) ? [] : ["No pom.xml, build.gradle, or settings.gradle file was found at the resolved repo root."];
}

function hasBuildFile(repoRoot: string): boolean {
  return [
    "pom.xml",
    "build.gradle",
    "build.gradle.kts",
    "settings.gradle",
    "settings.gradle.kts"
  ].some(file => existsSync(path.join(repoRoot, file)));
}

function statusCompact(input: Pick<StatusSummaryInput, "context" | "sessionStatus" | "javaIndex">): Record<string, unknown> {
  const backoff = input.sessionStatus.restartBackoff;
  return compact({
    version: 2,
    repoRoot: input.context.repoRoot,
    repoHash: input.context.repoHash,
    runtime: "ACTIVE",
    state: input.sessionStatus.state,
    started: input.sessionStatus.started,
    restartBackoff: backoff?.consecutiveFailures || backoff?.blockedUntilExplicitReset ? backoff : undefined,
    lsp: input.context.lsp && compact({ enabled: input.context.lsp.enabled, reason: input.context.lsp.reason }),
    indexView: input.context.indexView && compact({ state: input.context.indexView.state, snapshotId: input.context.indexView.snapshotId }),
    javaIndex: input.javaIndex && compact({
      state: input.javaIndex.state,
      files: input.javaIndex.files,
      coverage: summarizeCoverage(input.javaIndex),
      pendingBackground: input.javaIndex.pendingBackground
    })
  });
}

function statusSummary(input: StatusSummaryInput): Record<string, unknown> {
  return compact({
    ...summarizeSessionStatus(input.sessionStatus),
    repoHash: input.context.repoHash,
    rootSource: input.context.rootSource,
    aliases: input.context.aliases || [],
    layoutProfile: input.context.layoutProfile,
    layout: summarizeLayout(input.layout),
    runtimeBuild: summarizeRuntimeBuild(input.runtimeBuild),
    rootWarnings: input.warnings,
    lsp: input.context.lsp,
    repoRoot: input.context.repoRoot,
    javaIndex: input.javaIndex && summarizeJavaIndex(input.javaIndex),
    indexView: input.context.indexView && summarizeView(input.context.indexView)
  });
}

/**
 * java_status(start=false) (contract §2.6): only what this process already holds in memory. An
 * unknown repo is NOT_READY with no runtime; nothing is probed, scanned, read from an index or started.
 */
export function javaStatusFromMemory(
  state: { resolved: ResolvedRepo; context?: ToolContext; labels: ViewLabels; javaIndex?: JavaIndexStatus; layout?: LayoutContext; indexPreparation?: IndexPreparation },
  args: z.infer<z.ZodObject<typeof statusSchema>>
): Record<string, unknown> {
  const detail = resolveDetail(args.detail);
  const { resolved, context } = state;
  const sessionStatus = context?.session.status();
  const indexPreparation = state.indexPreparation && indexPreparationStatus(resolved.repoRoot, state.indexPreparation);
  if (detail === "compact") {
    const { labels, javaIndex } = state;
    const backoff = sessionStatus?.restartBackoff;
    return compact({
      version: 2,
      repoRoot: resolved.repoRoot,
      repoHash: resolved.repoHash,
      runtime: context ? "ACTIVE" : "NONE",
      state: sessionStatus?.state ?? "NEW",
      started: sessionStatus?.started ?? false,
      restartBackoff: backoff?.consecutiveFailures || backoff?.blockedUntilExplicitReset ? backoff : undefined,
      lsp: resolved.lsp && compact({ enabled: resolved.lsp.enabled, reason: resolved.lsp.reason }),
      indexView: compact({ state: labels.state, snapshotId: labels.snapshotId }),
      indexPreparation,
      javaIndex: javaIndex && compact({ state: javaIndex.state, files: javaIndex.files,
        coverage: summarizeCoverage(javaIndex), pendingBackground: javaIndex.pendingBackground })
    });
  }
  const full = compact({
    ...(sessionStatus ?? { state: "NEW", started: false }),
    repoRoot: resolved.repoRoot,
    repoHash: resolved.repoHash,
    rootSource: resolved.rootSource,
    aliases: resolved.aliases,
    layoutProfile: resolved.layoutProfile,
    layout: state.layout,
    lsp: resolved.lsp,
    runtime: context ? "ACTIVE" : "NONE",
    indexView: state.labels,
    indexPreparation,
    javaIndex: state.javaIndex,
    note: "Status without start reads memory only; it does not start a workspace index or JDT LS."
  });
  if (isDiagnosticDetail(detail)) return full;
  return compact({
    ...(sessionStatus ? summarizeSessionStatus(sessionStatus) : { state: "NEW", started: false }),
    repoRoot: resolved.repoRoot,
    repoHash: resolved.repoHash,
    rootSource: resolved.rootSource,
    aliases: resolved.aliases,
    layoutProfile: resolved.layoutProfile,
    layout: state.layout && summarizeLayout(state.layout),
    lsp: resolved.lsp,
    runtime: context ? "ACTIVE" : "NONE",
    indexView: summarizeView(state.labels),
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

function disabledCompact(status: DisabledStatus): Record<string, unknown> {
  return compact({
    version: 2,
    repoRoot: status.repoRoot,
    repoHash: status.repoHash,
    lsp: status.lsp && compact({ enabled: status.lsp.enabled, reason: status.lsp.reason }),
    started: false,
    note: status.note
  });
}

function disabledSummary(status: DisabledStatus): Record<string, unknown> {
  return compact({
    repoRoot: status.repoRoot,
    rootSource: status.rootSource,
    repoHash: status.repoHash,
    aliases: status.aliases,
    layoutProfile: status.layoutProfile,
    layout: summarizeLayout(status.layout),
    runtimeBuild: summarizeRuntimeBuild(status.runtimeBuild),
    rootWarnings: status.rootWarnings,
    lsp: status.lsp,
    started: false,
    note: status.note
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

function summarizeRuntimeBuild(runtimeBuild: RuntimeBuildInfo): Record<string, unknown> {
  return compact({
    gitSha: runtimeBuild.gitSha,
    generatedAt: runtimeBuild.generatedAt,
    defaultsFingerprint: runtimeBuild.defaultsFingerprint,
    missing: runtimeBuild.missing
  });
}

function summarizeProjectJdk(projectJdk: ProjectJdkStatus): Record<string, unknown> {
  return compact({
    requiredMajor: projectJdk.requiredMajor,
    requiredRaw: projectJdk.requiredRaw,
    resolvedHome: projectJdk.resolvedHome,
    runtimeName: projectJdk.runtimeName,
    primarySource: projectJdk.primarySource,
    allSources: projectJdk.allSources,
    status: projectJdk.status,
    notes: projectJdk.notes
  });
}

function summarizeGeneratedCode(generatedCode: GeneratedCodeStatus): Record<string, unknown> {
  return {
    lombok: {
      detected: generatedCode.lombok.detected,
      agentEnabled: generatedCode.lombok.agentEnabled,
      status: generatedCode.lombok.status
    },
    annotationProcessing: generatedCode.annotationProcessing,
    generatedCodeSemantics: generatedCode.generatedCodeSemantics
  };
}

function summarizeProgress(progress: JdtlsProgressStatus): Record<string, unknown> {
  return compact({
    active: progress.active,
    activeMessageCount: progress.activeMessages.length,
    lastProgressAt: progress.lastProgressAt,
    lastLanguageStatus: progress.lastLanguageStatus,
    importState: progress.importState,
    indexBarrier: progress.indexBarrier
  });
}
