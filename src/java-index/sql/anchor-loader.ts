// input: SQLite IndexDatabase, BoundedCache slots, and point-lookup fallbacks from SqlFactsStore.
// output: Batched file, type, and owner-member rows for SqlFactsStore.anchor().
// pos: Keeps anchor() batch-loading logic isolated so facts-store.ts stays well under 800 LOC.
import type { SQLOutputValue } from "node:sqlite";
import type { JavaFileFacts, JavaTypeFacts } from "../index-types.js";
import type { BoundedCache } from "./bounded-cache.js";
import { bindChunks, inClause, prepareCached, toSafeInt, type IndexDatabase } from "./driver.js";
import { decodeFacts } from "./rows.js";
import { rememberSyms, symId } from "./sym.js";

export type AnchorPointLookup<V> = {
  get(key: string): V | undefined;
};

export type AnchorLoadContext = {
  db: IndexDatabase;
  fileCache: BoundedCache<string, unknown>;
  typeCache: BoundedCache<string, unknown>;
  fieldCache: BoundedCache<string, unknown>;
  methodCache: BoundedCache<string, unknown>;
  fallbackType: (typeId: string) => JavaTypeFacts | undefined;
};

export function loadFileForAnchor(
  ctx: Pick<AnchorLoadContext, "db" | "fileCache">,
  path: string
): { file: JavaFileFacts; rowId?: number } | undefined {
  const cached = ctx.fileCache.get(path);
  if (cached !== undefined) return { file: cached as JavaFileFacts };
  const row = prepareCached(ctx.db, "SELECT id, facts FROM file WHERE path=?").get(path);
  if (!row) return undefined;
  const file = decodeFacts<JavaFileFacts>(row.facts);
  ctx.fileCache.set(path, file);
  return { file, rowId: toSafeInt(row.id) };
}

export function loadTypesForAnchor(
  ctx: Pick<AnchorLoadContext, "db" | "typeCache" | "fallbackType">,
  path: string,
  file: JavaFileFacts,
  fileRowId: number | undefined
): { types: JavaTypeFacts[]; symById: Map<string, number> } {
  const symById = new Map<string, number>();
  const rowsById = new Map<string, SQLOutputValue>();
  if (file.allTypeIds.some(id => ctx.typeCache.get(id) === undefined)) {
    let resolvedFileId = fileRowId;
    if (resolvedFileId === undefined) {
      const fileRow = prepareCached(ctx.db, "SELECT id FROM file WHERE path=?").get(path);
      if (fileRow) resolvedFileId = toSafeInt(fileRow.id);
    }
    if (resolvedFileId !== undefined) {
      const rows = prepareCached(
        ctx.db,
        "SELECT s.text AS id, t.sym AS sym, t.facts AS facts FROM type t JOIN sym s ON s.id=t.sym WHERE t.file_id=?"
      ).all(resolvedFileId);
      const syms: Array<{ text: unknown; id: unknown }> = [];
      for (const row of rows) {
        if (typeof row.id !== "string") continue;
        const sym = toSafeInt(row.sym);
        symById.set(row.id, sym);
        rowsById.set(row.id, row.facts);
        syms.push({ text: row.id, id: sym });
      }
      rememberSyms(ctx.db, syms);
    }
  }
  const types: JavaTypeFacts[] = [];
  for (const typeId of file.allTypeIds) {
    const cached = ctx.typeCache.get(typeId);
    if (cached !== undefined) {
      types.push(cached as JavaTypeFacts);
      continue;
    }
    const raw = rowsById.get(typeId);
    if (raw !== undefined) {
      const decoded = decodeFacts<JavaTypeFacts>(raw);
      ctx.typeCache.set(typeId, decoded);
      types.push(decoded);
      continue;
    }
    const fallback = ctx.fallbackType(typeId);
    if (fallback) types.push(fallback);
  }
  return { types, symById };
}

export function loadOwnerMemberRows(
  db: IndexDatabase,
  table: "field" | "method",
  cache: BoundedCache<string, unknown>,
  types: readonly JavaTypeFacts[],
  symById: ReadonlyMap<string, number>
): Map<string, SQLOutputValue> {
  const ownerSyms: number[] = [];
  const seenOwners = new Set<number>();
  for (const type of types) {
    const ids = table === "field" ? type.fieldIds : type.methodIds;
    if (!ids.some(id => cache.get(id) === undefined)) continue;
    const ownerSym = symById.get(type.typeId) ?? symId(db, type.typeId);
    if (ownerSym !== undefined && !seenOwners.has(ownerSym)) {
      seenOwners.add(ownerSym);
      ownerSyms.push(ownerSym);
    }
  }
  const rowsById = new Map<string, SQLOutputValue>();
  for (const chunk of bindChunks(ownerSyms, 0)) {
    const sql = `SELECT s.text AS id, m.facts AS facts FROM ${table} m JOIN sym s ON s.id=m.sym WHERE m.owner_sym IN ${inClause(chunk.length)}`;
    // Cache only the single-owner shape; multi-owner IN lists have unbounded arity.
    const stmt = chunk.length === 1 ? prepareCached(db, sql) : db.prepare(sql);
    for (const row of stmt.all(...chunk)) {
      if (typeof row.id === "string") rowsById.set(row.id, row.facts);
    }
  }
  return rowsById;
}

export function resolveAnchorMember<T>(
  cache: BoundedCache<string, unknown>,
  id: string,
  rowsById: ReadonlyMap<string, SQLOutputValue>,
  fallback: AnchorPointLookup<T>
): T | undefined {
  const cached = cache.get(id);
  if (cached !== undefined) return cached as T;
  const raw = rowsById.get(id);
  if (raw !== undefined) {
    const decoded = decodeFacts<T>(raw);
    cache.set(id, decoded);
    return decoded;
  }
  return fallback.get(id);
}
