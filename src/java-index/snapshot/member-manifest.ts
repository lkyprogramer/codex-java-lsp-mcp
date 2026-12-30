import { DELTA_INPUT_LIMIT } from "../../index-builder/build-scheduler.js";
import { MemberTree } from "./member-tree.js";
import { contentManifestIdOf, type ContentEntry } from "../sql/snapshot-manifest.js";

type Members = ReadonlyMap<string, ContentEntry>;

/** One immutable root plus at most one sparse overlay. A null row masks a root member. */
export class MemberManifest implements Members {
  readonly #base?: MemberManifest;
  readonly #rows: Map<string, ContentEntry | null>;
  #size: number;
  #tree?: MemberTree;
  #legacyId?: string;

  get merkleRoot(): string {
    return (this.#tree ??= MemberTree.from(this.values())).root;
  }

  // mac3 still requires the original flat digest for persisted identities and seed lookup.
  get contentManifestId(): string {
    return this.#legacyId ??= contentManifestIdOf(this.values()).id;
  }

  private constructor(previous?: MemberManifest) {
    this.#base = previous && (previous.#base ?? previous);
    this.#rows = previous && previous.#base ? new Map(previous.#rows) : new Map();
    this.#size = previous?.size ?? 0;
  }

  static from(rows: Iterable<ContentEntry>): MemberManifest {
    return MemberManifest.#materialize(rows);
  }

  static #materialize(rows: Iterable<ContentEntry>, tree?: MemberTree): MemberManifest {
    const root = new MemberManifest();
    for (const row of rows) root.#rows.set(row.path, Object.freeze(row));
    root.#size = root.#rows.size;
    root.#tree = tree ?? MemberTree.from(root.values());
    return root;
  }

  /** The writer is local to a verification round. Only finish() exposes the resulting view. */
  static draft(previous?: Members) {
    const parent = previous && !(previous instanceof MemberManifest) ? MemberManifest.from(previous.values()) : previous;
    const view = new MemberManifest(parent);
    const touched = new Set<string>();
    let closed = false;
    const update = (path: string, row: ContentEntry | null) => {
      if (closed) throw new Error("manifest already sealed");
      const old = view.get(path);
      if (old?.kind === row?.kind && old?.hash === row?.hash) return;
      if (parent) touched.add(path);
      view.#size += Number(Boolean(row)) - Number(Boolean(old));
      const original = view.#base?.get(path);
      if (original?.kind === row?.kind && original?.hash === row?.hash) view.#rows.delete(path);
      else view.#rows.set(path, row && Object.freeze(row));
    };
    return {
      set: (row: ContentEntry) => update(row.path, row),
      delete: (path: string) => update(path, null),
      has: (path: string) => view.has(path),
      keys: () => view.keys(),
      finish(): MemberManifest {
        closed = true;
        if (parent && !touched.size) return parent;
        if (view.#base && !view.#rows.size) return view.#base;
        view.#tree = parent && parent.#tree ? parent.#tree.update(touched, view) : MemberTree.from(view.values());
        // Flatten the overlay without hashing unaffected leaves again.
        if (view.#base && view.#rows.size > DELTA_INPUT_LIMIT) return MemberManifest.#materialize(view.values(), view.#tree);
        return view;
      }
    };
  }

  /** Only siblings of the exact same immutable root can skip the full comparison. */
  comparisonPaths(other: Members): Iterable<string> | undefined {
    if (!(other instanceof MemberManifest) || (this.#base ?? this) !== (other.#base ?? other)) return;
    const paths = new Set<string>();
    if (this.#base) for (const key of this.#rows.keys()) paths.add(key);
    if (other.#base) for (const key of other.#rows.keys()) paths.add(key);
    return paths;
  }

  get size() { return this.#size; }

  get(path: string): ContentEntry | undefined {
    const row = this.#rows.get(path);
    return row === undefined ? this.#base?.get(path) : row ?? undefined;
  }

  has(path: string) { return this.get(path) !== undefined; }

  *values(): MapIterator<ContentEntry> {
    if (this.#base) {
      for (const row of this.#base.values()) if (!this.#rows.has(row.path)) yield row;
    }
    for (const row of this.#rows.values()) if (row) yield row;
  }

  *keys(): MapIterator<string> {
    for (const row of this.values()) yield row.path;
  }

  *entries(): MapIterator<[string, ContentEntry]> {
    for (const row of this.values()) yield [row.path, row];
  }

  [Symbol.iterator]() { return this.entries(); }

  forEach(callback: (value: ContentEntry, key: string, map: Members) => void, thisArg?: unknown) {
    for (const row of this.values()) callback.call(thisArg, row, row.path, this);
  }
}
