// Result-level completeness for Lombok-generated members in the task scope.
import type { FrameworkFileFacts, FrameworkIndexView, FrameworkTypeDeclaration } from "../framework-index-view.js";
import type { DeadlineBudget } from "../../runtime/deadline-budget.js";

/**
 * Lombok annotations that synthesize members (getters/setters/constructors/
 * builders/equals/hashCode/toString) absent from parsed source. Annotations
 * that affect logging or null-checks alone add no caller-visible member.
 */
const LOMBOK_MEMBER_GENERATING_ANNOTATIONS: ReadonlySet<string> = new Set([
  "lombok.Data",
  "lombok.Getter",
  "lombok.Setter",
  "lombok.Builder",
  "lombok.experimental.SuperBuilder",
  "lombok.AllArgsConstructor",
  "lombok.NoArgsConstructor",
  "lombok.RequiredArgsConstructor",
  "lombok.Value",
  "lombok.EqualsAndHashCode",
  "lombok.ToString",
  "lombok.With"
]);

export type LombokCompleteness = {
  semantics: "INCOMPLETE" | "NOT_DETECTED";
  taskGapDetected: boolean;
};

export async function lombokCompleteness(
  scopedPaths: readonly string[],
  frameworkIndex: FrameworkIndexView,
  generation?: number,
  budget?: DeadlineBudget
): Promise<LombokCompleteness> {
  if (budget?.expired()) return { semantics: "NOT_DETECTED", taskGapDetected: false };
  const facts = await frameworkIndex.frameworkFactsForFiles(scopedPaths, generation).catch((error: unknown) => {
    // The router reports this stage's missing evidence. Do not hide an unrelated deadline.
    if (!budget?.ownsExpiry(error)) throw error;
    return [];
  });
  if (budget?.expired()) return { semantics: "NOT_DETECTED", taskGapDetected: false };
  const taskGapDetected = facts.some(fileRequiresGeneratedMemberBinding);
  return { semantics: taskGapDetected ? "INCOMPLETE" : "NOT_DETECTED", taskGapDetected };
}

function fileRequiresGeneratedMemberBinding(facts: FrameworkFileFacts): boolean {
  return facts.types.some(typeRequiresGeneratedMemberBinding);
}

function typeRequiresGeneratedMemberBinding(type: FrameworkTypeDeclaration): boolean {
  return type.annotations.some(annotation =>
    annotation.resolvedFqn !== undefined && LOMBOK_MEMBER_GENERATING_ANNOTATIONS.has(annotation.resolvedFqn));
}
