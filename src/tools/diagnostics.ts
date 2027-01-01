// input: Legacy java_diagnostics files and wait budget.
// output: A migration error after input validation.
// pos: Public diagnostics tool.
import { z } from "zod";
import { JavaIntelligenceError } from "../runtime/intelligence-error.js";
import { detailSchema } from "./shared.js";

export const diagnosticsSchema = {
  projectId: z.string().min(1).optional(),
  repoRoot: z.string().min(1).optional(),
  files: z.array(z.string()).min(1).max(50),
  waitMs: z.number().int().min(0).max(10000).default(1000),
  detail: detailSchema.describe("Legacy compact, summary or diagnostic.")
};

export function javaDiagnostics(): never {
  throw new JavaIntelligenceError("JDT_REMOVED", "JDT diagnostics are permanently retired. Use your project's build for compiler diagnostics.");
}
