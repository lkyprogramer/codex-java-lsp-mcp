// input: java_diagnostics files and wait budget.
// output: JDT LS diagnostics for opened files.
// pos: Public V6 diagnostics tool handler.
import { z } from "zod";
import { normalizeRepoFile } from "../repo-layout.js";
import type { LspDiagnostic } from "../jdtls-session.js";
import type { RequestContext } from "../runtime/request-context.js";
import type { ToolContext } from "./context.js";
import { compact, describeFile, detailSchema, diagnosticSeverityName, isDiagnosticDetail, resolveDetail } from "./shared.js";

export const diagnosticsSchema = {
  projectId: z.string().min(1).optional(),
  repoRoot: z.string().min(1).optional(),
  files: z.array(z.string()).min(1).max(50),
  waitMs: z.number().int().min(0).max(10000).default(1000),
  detail: detailSchema.describe("compact (default, v2), summary (v1), diagnostic (raw JDT).")
};

export async function javaDiagnostics(
  context: ToolContext,
  args: z.infer<z.ZodObject<typeof diagnosticsSchema>>,
  request?: Pick<RequestContext, "budget">
): Promise<unknown> {
  const detail = resolveDetail(args.detail);
  const files = args.files.map(file => normalizeRepoFile(context.repoRoot, file));
  const diagnostics = await context.session.diagnosticsFor(files, args.waitMs, request?.budget);
  if (isDiagnosticDetail(detail)) {
    return {
      files,
      diagnostics
    };
  }
  const brief = detail === "compact";
  return {
    ...(brief ? { version: 2 } : {}),
    totalDiagnostics: files.reduce((sum, file) => sum + (diagnostics[file]?.length || 0), 0),
    files: files.map(file => {
      const items = diagnostics[file] || [];
      const info = describeFile(context.repoRoot, file, detail);
      return { ...(brief ? { path: info.path } : { ...info, diagnosticCount: items.length }), diagnostics: items.map(formatDiagnostic) };
    })
  };
}

function formatDiagnostic(diagnostic: LspDiagnostic): Record<string, unknown> {
  return compact({
    severity: diagnosticSeverityName(diagnostic.severity),
    source: diagnostic.source,
    code: diagnostic.code,
    message: diagnostic.message,
    line: diagnostic.range.start.line + 1,
    column: diagnostic.range.start.character + 1,
    endLine: diagnostic.range.end.line + 1,
    endColumn: diagnostic.range.end.character + 1
  });
}
