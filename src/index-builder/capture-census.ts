import { MemberTree } from "../java-index/snapshot/member-tree.js";
import { contentManifestIdOf, type ContentEntry } from "../java-index/sql/snapshot-manifest.js";
import type { IndexDatabase } from "../java-index/sql/driver.js";

/** Per-job observations, not a persistent freshness or atomic-tree attestation. */
export type CaptureCensusEntry = {
  relativePath: string;
  kind: "java" | "xml";
  state: "indexed" | "failed" | "deleted";
  contentHash?: string;
};
export function captureCensus(db: IndexDatabase): CaptureCensusEntry[] {
  return readCaptureRows(db).sort((a, b) => a.relativePath.localeCompare(b.relativePath));
}

/** Identity encoders impose their own canonical order. */
function readCaptureRows(db: IndexDatabase): CaptureCensusEntry[] {
  const java = db.prepare("SELECT path, content_hash AS hash, parse_state AS state FROM file").all() as Array<{path:string;hash:string;state:string}>;
  const xml = db.prepare("SELECT path, content_hash AS hash FROM resource_scan").all() as Array<{path:string;hash:string}>;
  return [
    ...java.map(row => ({relativePath:row.path,kind:"java" as const,state:row.state === "FAILED" ? "failed" as const : "indexed" as const,contentHash:row.hash})),
    ...xml.map(row => ({relativePath:row.path,kind:"xml" as const,state:"indexed" as const,contentHash:row.hash}))
  ];
}
type PreviousMember = Pick<CaptureCensusEntry, "relativePath" | "kind">;

/** Deletion accounting uses only the old names and kinds. Read hashes and
 * parse states once, from the final rows inside the job transaction. */
export function previousMembers(db: IndexDatabase): PreviousMember[] {
  return db.prepare(`SELECT path AS relativePath, 'java' AS kind FROM file
    UNION ALL SELECT path, 'xml' FROM resource_scan`).all() as PreviousMember[];
}

export function finishCaptureCensus(db: IndexDatabase, before: readonly PreviousMember[], failures: readonly string[] = []): CaptureCensusEntry[] {
 const current = readCaptureRows(db); const seen = new Set(current.map(row=>row.relativePath));
 for (const relativePath of failures) if(!seen.has(relativePath)) {current.push({relativePath,kind:"java",state:"failed"});seen.add(relativePath);}
 for(const row of before) if(!seen.has(row.relativePath)) current.push({relativePath:row.relativePath,kind:row.kind,state:"deleted"});
 return current.sort((a,b)=>a.relativePath.localeCompare(b.relativePath));
}

/** The completed census was read inside the committed job. Deleted rows and failures
 * without a database row are observations only. The sealer independently reads SQLite. */
export function captureIdentity(census: readonly CaptureCensusEntry[]) {
  const entries: ContentEntry[] = [];
  for (const row of census) {
    if (row.state === "deleted" || row.contentHash === undefined) continue;
    entries.push({ path: row.relativePath, kind: row.kind === "java" ? "java" : "resource", hash: row.contentHash });
  }
  return { contentManifestId: contentManifestIdOf(entries).id, merkleRoot: MemberTree.from(entries).root };
}
