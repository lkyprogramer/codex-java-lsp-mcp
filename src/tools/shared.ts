// input: Public detail options and response fields.
// output: Shared schema and compact JSON-safe records.
import { z } from "zod";

export const CANONICAL_DETAIL_VALUES = ["compact", "summary", "diagnostic"] as const;
const DEFAULT_DETAIL: CanonicalDetail = "compact";
export const detailSchema = z.enum(CANONICAL_DETAIL_VALUES).optional()
  .describe("compact (default), summary, or diagnostic (full internals).");
export type CanonicalDetail = (typeof CANONICAL_DETAIL_VALUES)[number];
export type ResponseDetail = CanonicalDetail | "locate";

export function resolveDetail(detail?: CanonicalDetail): CanonicalDetail;
export function resolveDetail(detail?: ResponseDetail): ResponseDetail;
export function resolveDetail(detail?: ResponseDetail): ResponseDetail {
  return detail ?? DEFAULT_DETAIL;
}

export function isDiagnosticDetail(detail?: ResponseDetail): boolean {
  return detail === "diagnostic";
}

export function compact(value: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined));
}
