import { lstat, readFile, unlink } from "node:fs/promises";
import path from "node:path";
import { syncDir, writeFileAtomic } from "../../atomic-file.js";
import { rethrowIfTerminal } from "../../runtime/intelligence-error.js";
import { workspaceDir } from "./binding.js";
import type { SnapshotStore } from "./snapshot-store.js";

export const WORKTREE_IDLE_MS = 48 * 60 * 60 * 1000;

type WorktreeIdleOptions = { now?: () => number; wallNow?: () => number; idleMs?: number };
type Observation = { observedAt: number; lastAccessAt?: number; idleSince: number; dirty: boolean };

function resolveIdleMs(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : WORKTREE_IDLE_MS;
}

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
  readonly idleMs: number;
  private readonly entries = new Map<string, Observation>();
  private constructor(
    private readonly store: SnapshotStore, private readonly clock: WorktreeIdleOptions,
    private readonly checkpoint: string, private readonly floor: number
  ) {
    this.idleMs = resolveIdleMs(clock.idleMs);
  }

  private now(): number { return this.clock.now?.() ?? performance.now(); }
  private wall(): number { return this.clock.wallNow?.() ?? Date.now(); }

  static async open(store: SnapshotStore, clock: WorktreeIdleOptions | undefined, assertOwner?: () => void): Promise<WorktreeIdle | undefined> {
    const checkpoint = path.join(store.layout.root, "idle-checkpoint.json");
    const present = await lstat(checkpoint).catch(error => {
      if (error.code !== "ENOENT") throw error;
      return undefined;
    });
    if (!present) return clock ? new WorktreeIdle(store, clock, checkpoint, clock.wallNow?.() ?? Date.now()) : undefined;
    if (!present.isFile()) throw new Error("Expected a regular idle checkpoint file");
    const old = await timestamps(checkpoint);
    // A missing checkpoint already denotes an interrupted run. Consume an existing
    // one before serving requests, including while idle tracking is disabled.
    assertOwner?.();
    await unlink(checkpoint);
    await syncDir(store.layout.root);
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
    return !!entry && !entry.dirty && this.now() - entry.idleSince >= this.idleMs;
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
