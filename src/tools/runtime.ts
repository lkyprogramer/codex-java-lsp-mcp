// input: Legacy java_runtime control request.
// output: A migration error, with the existing transport permissions.
// pos: Public runtime tool.
import { z } from "zod";
import { JavaIntelligenceError } from "../runtime/intelligence-error.js";
import { detailSchema } from "./shared.js";

export const runtimeSchema = {
  projectId: z.string().min(1).optional(),
  repoRoot: z.string().min(1).optional(),
  action: z.enum(["restart", "shutdown"]),
  clearCache: z.boolean().default(false),
  all: z.boolean().default(false),
  detail: detailSchema.describe("Legacy compact, summary or diagnostic.")
};

export type RuntimeArgs = Omit<z.infer<z.ZodObject<typeof runtimeSchema>>, "all"> & { all?: boolean };

/** Transport-aware java_runtime schema: omits `all` on streamable_http where global shutdown is disallowed. */
export function runtimeSchemaFor(allowAll: boolean): typeof runtimeSchema | Omit<typeof runtimeSchema, "all"> {
  if (allowAll) return runtimeSchema;
  const { all: _all, ...singleRepoShape } = runtimeSchema;
  return singleRepoShape;
}

export function javaRuntime(): never {
  throw new JavaIntelligenceError("JDT_REMOVED", "JDT runtime controls are permanently retired. Use java_status for static index readiness.");
}
