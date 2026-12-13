// Declaration facts used to check a selector before ranking and to locate returned hits.
import type { SQLOutputValue } from "node:sqlite";
import type { EntityHit } from "../entity-search.js";
import type { JavaMethodFacts, JavaTypeFacts } from "../index-types.js";
import { declarationSignature, parametersFit, type ParameterFit } from "../method-selector.js";
import { prepareCached, toSafeInt, type IndexDatabase } from "./driver.js";
import { decodeFacts } from "./rows.js";
import { symId } from "./sym.js";

export function signatureFit(db: IndexDatabase, sym: number, wanted: readonly string[]): ParameterFit {
  const row = prepareCached(db, `SELECT method.facts, method.arity, file.parse_state
    FROM method JOIN file ON file.id=method.file_id WHERE method.sym=?`).get(sym);
  // A recovered parse can leave incomplete facts even when the name is known.
  if (!row || row.parse_state !== "COMPLETE") return "maybe";
  if (toSafeInt(row.arity) !== wanted.length) return "no";
  const method = decodeFacts<JavaMethodFacts>(row.facts);
  if (!method.parameters.some(parameter => parameter.type.resolution.state === "TYPE_VARIABLE")) {
    return parametersFit(method, wanted);
  }
  // Class type parameters can live on an enclosing type. Only read owners
  // for signatures that refer to type variables.
  const owners: JavaTypeFacts[] = [];
  let ownerId: string | undefined = method.ownerTypeId;
  while (ownerId !== undefined && owners.length < 32) {
    const ownerSym = symId(db, ownerId);
    if (ownerSym === undefined) break;
    const owner = prepareCached(db, "SELECT facts FROM type WHERE sym=?").get(ownerSym);
    if (!owner) break;
    const facts = decodeFacts<JavaTypeFacts>(owner.facts);
    owners.push(facts);
    ownerId = facts.enclosingTypeId;
  }
  return parametersFit(method, wanted, owners);
}

// T06: declaration locator enrichment for the discovery API. Point lookups
// only (sym PK, then declaration row, then file row); a hit without a stored
// range stays unlocatable instead of guessing a line.
export function attachLocators(db: IndexDatabase, hits: EntityHit[]): EntityHit[] {
  const byEntity = new Map<string, EntityHit>();
  for (const hit of hits) byEntity.set(hit.entityId, hit);
  for (const hit of byEntity.values()) {
    const sym = symId(db, hit.entityId);
    if (sym === undefined) continue;
    const fileRow = prepareCached(db, hit.kind === "type"
      ? "SELECT file_id AS fileId, facts FROM type WHERE sym=?"
      : "SELECT file_id AS fileId, facts FROM method WHERE sym=?").get(sym);
    if (!fileRow) continue;
    const declaration = hit.kind === "type"
      ? (decodeFacts<JavaTypeFacts>(fileRow.facts) ?? undefined)
      : (decodeFacts<JavaMethodFacts>(fileRow.facts) ?? undefined);
    const range = declaration?.range;
    if (range) {
      // The locator is the name (an LSP selection); the head preview starts
      // at the declaration's first line so annotations stay visible.
      const selection = declaration?.nameRange?.start ?? range.start;
      hit.line = selection.line;
      hit.column = selection.column;
      hit.declarationStartLine = range.start.line;
    }
    hit.signature = declaration && "parameters" in declaration ? declarationSignature(declaration) : hit.fqn;
    const file = prepareCached(db, "SELECT content_hash AS contentHash, source_root AS sourceRoot, module AS module FROM file WHERE id=?").get(toSafeInt(fileRow.fileId)) as
      | { contentHash: SQLOutputValue; sourceRoot: SQLOutputValue; module: SQLOutputValue }
      | undefined;
    if (file) {
      hit.contentHash = String(file.contentHash);
      if (typeof file.sourceRoot === "string" && file.sourceRoot) hit.sourceRoot = file.sourceRoot;
      if (typeof file.module === "string" && file.module) hit.module = file.module;
    }
  }
  return hits;
}
