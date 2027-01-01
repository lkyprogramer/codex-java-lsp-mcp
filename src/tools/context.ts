// input: MCP server process singletons.
// output: Shared tool context for the public MCP handlers.
// pos: Dependency bundle passed from server.ts into individual tools.
import { AgentRouter } from "../agent-router/index.js";
import type { JavaIndexClientApi } from "../java-index/java-index-client-api.js";
import type { ViewLabels } from "../java-index/snapshot/request-view.js";
import type { RouterIndex } from "../agent-router/java-index-router.js";
import type { WorktreeIdentity } from "../worktree-identity.js";
import type { IndexPreparation } from "../runtime/index-readiness.js";
import type { LayoutContext } from "../layout-probe.js";

export type ToolContext = {
  repoRoot: string;
  rootSource?: "explicit" | "projectId" | "cwd" | "inferred";
  repoHash?: string;
  aliases?: string[];
  layoutProfile?: string;
  layout?: LayoutContext;
  worktree?: WorktreeIdentity;
  pinned?: boolean;
  resource?: {
    machineMemoryGb: number;
    logicalCpu: number;
    maxRuntimeEntries: number;
    idleTtlMs: number;
    activeRepos: number;
    workspaceRetainedOnShutdown: boolean;
  };
  /** The labels this request's one snapshot acquire froze (FRESH/STALE/NOT_READY). */
  indexView?: ViewLabels;
  /** In-memory preparation state when this request has no usable static snapshot. */
  indexPreparation?: IndexPreparation;
  runBackgroundTask?: (operation: () => Promise<void>) => boolean;
  /** Router-facing JavaIndex V2 facts used by AgentRouter. */
  javaIndex: RouterIndex;
  /** Raw V2 worker client; optional only to keep isolated handler tests lightweight. */
  javaIndexClient?: JavaIndexClientApi;
  router: AgentRouter;
};
