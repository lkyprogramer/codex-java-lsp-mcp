// input: Graph proving steps, hop counts, and repository-relative Java paths.
// output: Shared role classification, layout prefix, and filename tokenization helpers.
// pos: Internal context-engine helper module shared by candidates, closure, and planner.
import type { EvidenceRole, ProvingStep } from "./evidence-bundle.js";

export function classifyEvidenceRole(steps: readonly ProvingStep[], hops: number): EvidenceRole {
  if (hops === 0) return "ANCHOR";
  const kinds = steps.map(step => step.kind);
  if (kinds.some(kind => kind.startsWith("MYBATIS") || kind === "JPA_RELATION" || kind === "REPOSITORY_MANAGES_ENTITY" || kind === "SQL_TOUCHES_TABLE")) {
    return "PERSISTENCE";
  }
  if (kinds.some(kind => kind.startsWith("SPRING") || kind === "PUBLISHES_EVENT" || kind === "CONSUMES_EVENT")) {
    return "FRAMEWORK";
  }
  if (kinds.some(kind => kind.startsWith("TEST") || kind === "MOCKS_TYPE" || kind === "USES_FIXTURE")) return "TEST";
  if (kinds.includes("IMPLEMENTS") || kinds.includes("DISPATCHES_TO") || kinds.includes("PERMITS")) return "IMPLEMENTATION";
  if (kinds.includes("CALLED_BY")) return "CALLER";
  if (kinds.some(kind => kind.startsWith("CALLS") || kind === "CONSTRUCTS" || kind === "METHOD_REFERENCE")) return "CALLEE";
  if (kinds.some(kind => kind === "EXTENDS" || kind === "DECLARES" || kind === "IMPORTS")) return "CONTRACT";
  return "DATAFLOW";
}

export function layoutPrefix(path: string): string {
  const src = path.indexOf("/src/");
  if (src >= 0) return path.slice(0, src);
  if (path === "src" || path.startsWith("src/")) return "src";
  return path.split("/").slice(0, 2).join("/");
}

export function pathNameTokens(path: string, stopWords?: ReadonlySet<string>): Set<string> {
  const base = path.split("/").pop()?.replace(/\.java$/i, "") ?? "";
  return new Set(
    base
      .split(/(?=[A-Z0-9])/)
      .map(part => part.toLowerCase())
      .filter(part => part.length > 3 && !(stopWords?.has(part) ?? false))
  );
}
