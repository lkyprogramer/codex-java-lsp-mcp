// input: Raw LSP locations, hovers, ranges, symbols, and JDT tool calls.
// output: Compact JSON-safe descriptions and JDT readiness guards for MCP tools.
// pos: Shared response formatting and JDT readiness helpers for V6 tools.
import { z } from "zod";
import { classifyPath, publicModule, sourcePreview } from "../repo-layout.js";
import { JavaIntelligenceError } from "../runtime/intelligence-error.js";
import { normalizeRepoLocation } from "../semantic-location.js";
import type { LspLocation, LspLocationLink } from "../jdtls-session.js";
import type { ToolContext } from "./context.js";

export const CANONICAL_DETAIL_VALUES = ["compact", "summary", "diagnostic"] as const;
export const detailSchema = z.enum(CANONICAL_DETAIL_VALUES).optional()
  .describe("compact, summary (default), or diagnostic (full internals).");
export type CanonicalDetail = (typeof CANONICAL_DETAIL_VALUES)[number];
export type ResponseDetail = CanonicalDetail | "locate";

type LocationFormatOptions = {
  readonly detail?: ResponseDetail;
  readonly includePreview?: boolean;
};

/**
 * Returns undefined for any location outside the repo. Callers must drop those
 * rather than render them: a raw uri or an absolute ~/.m2 path in tool output
 * is both a leak and useless to the agent.
 */
export async function describeLocation(
  repoRoot: string,
  location: LspLocation | LspLocationLink,
  options: LocationFormatOptions | boolean = false
): Promise<Record<string, unknown> | undefined> {
  const formatOptions = typeof options === "boolean" ? { includePreview: options } : options;
  const normalized = normalizeRepoLocation(repoRoot, location);
  if (!normalized) {
    return undefined;
  }
  const line = normalized.range.start.line;
  const column = normalized.range.start.column;
  const pathContext = classifyPath(repoRoot, normalized.absolutePath, { exactSourceSet: true });
  const result: Record<string, unknown> = isDiagnosticDetail(formatOptions.detail)
    ? {
        // Diagnostic detail is opt-in and may carry the raw uri and absolute
        // path; containment guarantees both now point inside this repo.
        uri: "targetUri" in location ? location.targetUri : location.uri,
        ...pathContext,
        path: normalized.relativePath,
        line,
        column,
        range: normalized.range
      }
    : {
        path: normalized.relativePath,
        module: publicModule(pathContext.module, normalized.relativePath),
        projectPath: pathContext.projectPath,
        layer: pathContext.layer,
        sourceSet: pathContext.sourceSet,
        line,
        column
      };
  if (formatOptions.includePreview) {
    result.preview = await sourcePreview(normalized.absolutePath, line);
  }
  return compact(result);
}

export function describeFile(repoRoot: string, filePath: string, detail?: ResponseDetail): Record<string, unknown> {
  const pathContext = classifyPath(repoRoot, filePath, { exactSourceSet: true });
  if (isDiagnosticDetail(detail)) {
    return compact(pathContext);
  }
  return compact({
    path: pathContext.relativePath || pathContext.absolutePath,
    module: pathContext.module,
    projectPath: pathContext.projectPath,
    layer: pathContext.layer,
    sourceSet: pathContext.sourceSet
  });
}

export function isDiagnosticDetail(detail?: ResponseDetail): boolean {
  return detail === "diagnostic";
}

export function normalizeHover(value: unknown): unknown {
  if (!value || typeof value !== "object") {
    return value;
  }
  const contents = (value as { contents?: unknown }).contents;
  if (typeof contents === "string") {
    return contents;
  }
  if (Array.isArray(contents)) {
    return contents.map(normalizeHoverContent).join("\n\n");
  }
  return normalizeHoverContent(contents);
}

export function symbolKindName(kind: number): string {
  return [
    "Unknown",
    "File",
    "Module",
    "Namespace",
    "Package",
    "Class",
    "Method",
    "Property",
    "Field",
    "Constructor",
    "Enum",
    "Interface",
    "Function",
    "Variable",
    "Constant",
    "String",
    "Number",
    "Boolean",
    "Array",
    "Object",
    "Key",
    "Null",
    "EnumMember",
    "Struct",
    "Event",
    "Operator",
    "TypeParameter"
  ][kind] || `Kind${kind}`;
}

export function compact(value: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined));
}

function throwIfJdtImporting(context: ToolContext, cause?: unknown): void {
  if (context.session.status().state === "STARTING") {
    throw new JavaIntelligenceError(
      "JDT_NOT_READY",
      "JDT startup/project import is in progress. Poll java_status(start=false) until state=READY, then retry this semantic request; import continues in the background.",
      cause
    );
  }
}

export async function runWithJdtReadiness<T>(
  context: ToolContext,
  operation: () => Promise<T>,
  options?: { checkAfterSuccess?: boolean }
): Promise<T> {
  try {
    const result = await operation();
    if (options?.checkAfterSuccess) {
      throwIfJdtImporting(context);
    }
    return result;
  } catch (error) {
    if (error instanceof JavaIntelligenceError && error.code === "DEADLINE_EXCEEDED") {
      throwIfJdtImporting(context, error);
    }
    throw error;
  }
}

function normalizeHoverContent(value: unknown): unknown {
  if (!value || typeof value !== "object") {
    return value;
  }
  if ("value" in value) {
    return (value as { value: unknown }).value;
  }
  return value;
}
