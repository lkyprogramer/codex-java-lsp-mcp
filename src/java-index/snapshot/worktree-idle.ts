import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { writeFileAtomic } from "../../atomic-file.js";
import { rethrowIfTerminal } from "../../runtime/intelligence-error.js";
import { workspaceDir } from "./binding.js";
import type { SnapshotStore } from "./snapshot-store.js";

export const WORKTREE_IDLE_MS = 48 * 60 * 60 * 1000;

type Clock = { now?: () => number; wallNow?: () => number };
type Observation = { observedAt: number; lastAccessAt?: number; idleSince: number; dirty: boolean };

async function timestamps(file: string): Promise<Record<string, unknown>> {
  try {
    const value: unknown = JSON.parse(await readFile(file, "utf8"));
    if (value && typeof value === "object" && !Array.isArray(value)) return { ...value };
  } catch (error) {
    rethrowIfTerminal(error);
    // Statistics are disposable. Missing or malformed input cannot prove idle time.
  }
  return {};
}

function validTime(value: unknown, now: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= now;
}

/** Persist wall times across clean restarts. Elapsed time in a running owner is monotonic. */
export class WorktreeIdle {
  private readonly entries = new Map<string, Observation>();
  private constructor(
    private readonly store: SnapshotStore, private readonly clock: Clock,
    private readonly checkpoint: string, private readonly floor: number
  ) {}

  private now(): number { return this.clock.now?.() ?? performance.now(); }
  private wall(): number { return this.clock.wallNow?.() ?? Date.now(); }

  static async open(store: SnapshotStore, clock: Clock | undefined, assertOwner?: () => void): Promise<WorktreeIdle | undefined> {
    const checkpoint = path.join(store.layout.root, "idle-checkpoint.json");
    if (!clock && !existsSync(checkpoint)) return;
    const old = await timestamps(checkpoint);
    // Consume the previous checkpoint even if tracking is disabled for this run.
    assertOwner?.();
    await writeFileAtomic(checkpoint, "{}\n", 0o600);
    if (!clock) return;
    const now = clock.wallNow?.() ?? Date.now();
    // An interrupted process may have served reads since its last batch. Carry
    // the new floor across short restarts, including workspaces not yet scanned.
    const floor = validTime(old.closedAt, now) && validTime(old.floor, old.closedAt) ? old.floor : now;
    return new WorktreeIdle(store, clock, checkpoint, floor);
  }

  noteRead(id: string): void {
    const wall = this.wall();
    this.entries.set(id, { observedAt: this.entries.get(id)?.observedAt ?? wall,
      idleSince: this.now(), lastAccessAt: wall, dirty: true });
  }

  candidates() {
    const bindings = this.store.idleBindings();
    const ids = new Set(bindings.map(binding => binding.workspaceId));
    for (const id of this.entries.keys()) if (!ids.has(id)) this.entries.delete(id);
    return bindings.filter(({ workspaceId }) => {
      const entry = this.entries.get(workspaceId);
      return !entry || entry.dirty || this.expired(workspaceId);
    });
  }

  expired(id: string): boolean {
    const entry = this.entries.get(id);
    return !!entry && !entry.dirty && this.now() - entry.idleSince >= WORKTREE_IDLE_MS;
  }

  forget(id: string): void { this.entries.delete(id); }

  async observe(id: string): Promise<void> {
    if (!this.entries.has(id)) {
      const saved = await timestamps(path.join(workspaceDir(this.store.layout, id), "observations.json"));
      // A real query can renew the entry while the file is being read.
      if (!this.entries.has(id)) this.entries.set(id, this.restore(saved));
    }
    const entry = this.entries.get(id);
    if (entry?.dirty) await this.flush(id, entry);
  }

  private restore(saved: Record<string, unknown>): Observation {
    const wall = this.wall();
    const { observedAt, lastAccessAt } = saved;
    if (!validTime(observedAt, wall) || (lastAccessAt !== undefined && !validTime(lastAccessAt, wall))) {
      return { observedAt: wall, idleSince: this.now(), dirty: true };
    }
    const since = Math.max(observedAt, lastAccessAt ?? 0, this.floor);
    return { observedAt, lastAccessAt, idleSince: this.now() - Math.max(0, wall - since), dirty: false };
  }

  private async flush(id: string, entry: Observation): Promise<void> {
    await this.store.writeIdleObservation(id, { observedAt: entry.observedAt, lastAccessAt: entry.lastAccessAt });
    entry.dirty = false;
  }

  async close(): Promise<void> {
    for (const [id, entry] of this.entries) if (entry.dirty) await this.flush(id, entry);
    await writeFileAtomic(this.checkpoint, JSON.stringify({ floor: this.floor, closedAt: this.wall() }), 0o600);
  }
}
