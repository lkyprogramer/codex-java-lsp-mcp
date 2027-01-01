// A cache key identifies immutable bytes, never permission to use a snapshot.
// Callers still acquire their own leases and rebase on the current capture.
import type { ContentEntry } from "../sql/snapshot-manifest.js";
import type { SnapshotIndexStatus } from "./query-ops.js";

export const MAX_SEED_CANDIDATES = 16;
export type SnapshotContent = { entries: ReadonlyMap<string, ContentEntry>; status: SnapshotIndexStatus };

export class SnapshotContents {
  private readonly ready = new Map<string, Promise<SnapshotContent>>();
  private readonly pending = new Map<string, Promise<SnapshotContent>>();

  has(id: string): boolean {
    return this.ready.has(id) || this.pending.has(id);
  }

  forget(id: string): void {
    this.ready.delete(id);
  }

  read(id: string, load: () => Promise<SnapshotContent>): Promise<SnapshotContent> {
    const existing = this.pending.get(id) ?? this.ready.get(id);
    if (existing) return existing;
    const read = load();
    this.pending.set(id, read);
    // A slow query stays shareable until it settles, even across a full window of other reads.
    void read.then(() => {
      this.pending.delete(id);
      this.ready.set(id, read);
      const oldest = this.ready.keys().next();
      if (this.ready.size > MAX_SEED_CANDIDATES && !oldest.done) this.ready.delete(oldest.value);
    }, () => this.pending.delete(id));
    return read;
  }

  /** Evict unrelated entries first. Otherwise a miss can evict each subsequent hit in turn.
   * Only the eviction order changes. The store still determines eligibility and tie order. */
  scanWindow(candidates: readonly string[]): string[] {
    const ids = candidates.slice(0, MAX_SEED_CANDIDATES);
    for (const id of ids) {
      const hit = this.ready.get(id);
      if (!hit) continue;
      this.ready.delete(id);
      this.ready.set(id, hit);
    }
    return ids;
  }
}
