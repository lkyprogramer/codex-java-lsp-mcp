import { hash } from "node:crypto";
import type { ContentEntry } from "../sql/snapshot-manifest.js";

// v1 uses fixed buckets so an insertion cannot shift the boundaries of later leaves.
// Routing is not an identity. The leaf authenticates every exact path, kind and hash.
const WIDTH = 256;
function bucket(path: string): number {
  let code = 0;
  for (let i = 0; i < path.length; i++) code = Math.imul(code ^ path.charCodeAt(i), 16777619);
  return code >>> 24;
}

type Leaf = { rows: readonly ContentEntry[]; digest: string };

function leaf(rows: ContentEntry[]): Leaf {
  rows.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  let input = "members/v1/leaf\0";
  for (const row of rows) {
    // Prefix lengths count UTF-16 code units. The complete record is hashed as UTF-8.
    input += row.kind + ":" + row.path.length + ":" + row.path + ":" + row.hash.length + ":" + row.hash;
  }
  return { rows, digest: hash("sha256", input) };
}
const EMPTY = leaf([]);

export class MemberTree {
  readonly root: string;
  readonly #leaves: readonly Leaf[];

  private constructor(leaves: readonly Leaf[]) {
    this.#leaves = leaves;
    this.root = hash("sha256", "members/v1/root\0" + leaves.map(item => item.digest).join(""));
  }

  static from(entries: Iterable<ContentEntry>): MemberTree {
    const groups = Array.from({ length: WIDTH }, (): ContentEntry[] => []);
    for (const row of entries) groups[bucket(row.path)].push(row);
    return new MemberTree(groups.map(rows => rows.length ? leaf(rows) : EMPTY));
  }

  update(paths: ReadonlySet<string>, current: ReadonlyMap<string, ContentEntry>): MemberTree {
    if (!paths.size) return this;
    const changed = new Map<number, ContentEntry[]>();
    for (const path of paths) {
      const index = bucket(path);
      let rows = changed.get(index);
      if (!rows) {
        rows = this.#leaves[index].rows.filter(row => !paths.has(row.path));
        changed.set(index, rows);
      }
      const row = current.get(path);
      if (row) rows.push(row);
    }
    const leaves = this.#leaves.slice();
    for (const [index, rows] of changed) leaves[index] = rows.length ? leaf(rows) : EMPTY;
    return new MemberTree(leaves);
  }
}
