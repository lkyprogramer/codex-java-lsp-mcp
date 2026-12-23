// input: java_diagnostics files and wait budget.
// output: JDT LS diagnostics for opened files.
// pos: Public V6 diagnostics tool handler.
import { z } from "zod";
import { normalizeRepoFile } from "../repo-layout.js";
import type { LspDiagnostic } from "../jdtls-session.js";
import type { RequestContext } from "../runtime/request-context.js";
import type { ToolContext } from "./context.js";
import { compact, describeFile, detailSchema, isDiagnosticDetail } from "./shared.js";

export const diagnosticsSchema = {
  projectId: z.string().min(1).optional(),
  repoRoot: z.string().min(1).optional(),
  files: z.array(z.string()).min(1).max(50),
  waitMs: z.number().int().min(0).max(10000).default(1000),
  detail: z.enum([...detailSchema.unwrap().options, "compact"]).optional()
    .describe("Omit/compact for v2 paths+findings, summary for v1, diagnostic for raw JDT.")
};

export async function javaDiagnostics(
  context: ToolContext,
  args: z.infer<z.ZodObject<typeof diagnosticsSchema>>,
  request?: Pick<RequestContext, "budget">
): Promise<unknown> {
  const files = args.files.map(file => normalizeRepoFile(context.repoRoot, file));
  const diagnostics = await context.session.diagnosticsFor(files, args.waitMs, request?.budget);
  if (isDiagnosticDetail(args.detail)) {
    return {
      files,
      diagnostics
    };
  }
  const brief = args.detail === undefined || args.detail === "compact";
  return {
    ...(brief ? { version: 2 } : {}),
    totalDiagnostics: files.reduce((sum, file) => sum + (diagnostics[file]?.length || 0), 0),
    files: files.map(file => {
      const items = diagnostics[file] || [];
      const info = describeFile(context.repoRoot, file);
      return { ...(brief ? { path: info.path } : { ...info, diagnosticCount: items.length }), diagnostics: items.map(formatDiagnostic) };
    })
  };
}

function formatDiagnostic(diagnostic: LspDiagnostic): Record<string, unknown> {
  return compact({
    severity: diagnostic.severity,
    source: diagnostic.source,
    code: diagnostic.code,
    message: diagnostic.message,
    line: diagnostic.range.start.line + 1,
    column: diagnostic.range.start.character + 1,
    endLine: diagnostic.range.end.line + 1,
    endColumn: diagnostic.range.end.character + 1
  });
}
