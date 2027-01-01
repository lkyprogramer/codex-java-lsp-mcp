// A newly checked-out root can take one speculative turn. A real request adopts the same tracker,
// including its pending changes, and enables the regular retry and periodic verification timers.
import type { RoundDetail, WorktreeIndexEvent } from "./owner-telemetry.js";
import type { RoundPreparation } from "./request-fence.js";
import type { SeedProbe } from "./seed-digest.js";
import type { SnapshotStore } from "./snapshot-store.js";
import type { TrackerRound, TrackerVerification, WorkspaceTracker } from "./workspace-tracker.js";

/** First binding only. The scheduler can settle while the tracker still owes its original cut. */
export class InitialCapture {
  constructor(private readonly tracker: WorkspaceTracker, private readonly store: SnapshotStore,
    private readonly record?: (event: WorktreeIndexEvent) => void) {}

  private identity(round: TrackerRound) {
    return { workspaceId: this.tracker.workspaceId, trackerEpoch: round.epoch, captureId: round.captureId };
  }

  adopted(): void {
    this.record?.({ type: "worktree-handoff", workspaceId: this.tracker.workspaceId, trackerEpoch: this.tracker.trackerEpoch,
      captureId: this.tracker.currentCaptureId, outcome: "adopted", adoptedAt: Date.now() });
  }

  probe(round: TrackerRound, probe: SeedProbe, preparation: RoundPreparation, resumed = false): boolean {
    const candidates = this.store.seedCandidates(this.tracker.workspaceId, round.buildKey, round.root);
    preparation.noteCandidates(candidates.length);
    // On adoption the census is already known. Let seedFor prefetch only an
    // exact match instead of reading the same differing candidate a second time.
    if (!resumed && candidates.length === 1) probe.start(candidates[0]);
    return candidates.length > 0;
  }

  async verify(round: TrackerRound, started: number, speculative: boolean, preparation: RoundPreparation) {
    const at = performance.now();
    const source = speculative ? "prewarm" : "demand";
    const dispatchMs = at - started;
    if (speculative && preparation.seedCandidateCount === 0) {
      this.tracker.abandon(round);
      this.record?.({ type: "worktree-capture", ...this.identity(round), source, outcome: "no-candidate", dispatchMs,
        verifyMs: 0, countsComplete: true, hashed: 0, directories: 0, sourceBytes: 0 });
      return;
    }
    const counts = { hashed: 0, statted: 0, sourceBytes: 0, directories: 0 };
    let captured: TrackerVerification | undefined;
    try {
      captured = await this.tracker.verify(round, undefined, counts);
      return captured;
    } finally {
      // A failed worker batch cannot return its partial byte count. Report only completed reads.
      this.record?.({ type: "worktree-capture", ...this.identity(round), source, outcome: captured ? "verified" : "failed",
        dispatchMs, verifyMs: performance.now() - at, members: captured?.entries.size, countsComplete: Boolean(captured),
        hashed: counts.hashed, directories: counts.directories, sourceBytes: counts.sourceBytes });
    }
  }

  pause(verification: TrackerVerification, eligible: boolean): void {
    const held = eligible && this.tracker.deferUntilDemand(verification);
    if (!held) this.tracker.abandon(verification.round);
    this.record?.({ type: "worktree-handoff", ...this.identity(verification.round), outcome: held ? "deferred" : "discarded" });
  }

  async takeDeferred(): Promise<TrackerVerification | undefined> {
    const round = this.tracker.deferredRound;
    if (!round) return;
    let result: TrackerVerification | undefined;
    try {
      result = await this.tracker.takeDeferred(() => this.store.bindingVersionOf(this.tracker.workspaceId));
      return result;
    } finally {
      this.record?.({ type: "worktree-handoff", ...this.identity(round),
        outcome: result ? "reused" : "discarded", reusedBytes: result?.sourceBytes });
    }
  }

  settled(round: TrackerRound, started: number, detail: RoundDetail, failed: boolean): void {
    this.record?.({ type: "worktree-round", ...this.identity(round), elapsedMs: performance.now() - started,
      kind: detail.kind, actualBuildMode: detail.actualBuildMode, boundAt: detail.boundAt,
      outcome: failed ? "failed" : !detail.snapshotId ? "unbound" : detail.actualBuildMode === "none" ? "noop" : "published" });
  }
}

// A bulk save can span multiple native batches. Sample distinct pending
// paths, so noise and repeated signals for one file cannot extend the cut.
const BULK_PATHS = 32;
const BULK_SAMPLE_MS = 40;
const BULK_LIMIT_MS = 1000;

export class WorkspaceRounds {
  private flight?: Promise<void>;
  private timer?: NodeJS.Timeout;
  private dueAt = 0;
  private batch?: { count: number; until: number };
  private hashTimer?: NodeJS.Timeout;
  private firstDone = false;
  private readonly firstWaiters = new Set<() => void>();
  private background: boolean;
  private awaitingCheckoutSave: boolean;
  private closed = false;

  constructor(private readonly tracker: Pick<WorkspaceTracker, "hasWork" | "fullHashDueAt" | "requireDueFullHash"> & { readonly inheritedSnapshot?: string; readonly pendingPathCount?: number },
    speculative: boolean,
    private readonly run: () => Promise<void>, private readonly onSettled: () => void) {
    this.background = speculative;
    this.awaitingCheckoutSave = speculative && Boolean(tracker.inheritedSnapshot);
  }

  get speculative(): boolean { return this.background; }
  get waitingForDemand(): boolean { return this.background && this.firstDone; }
  get stopped(): boolean { return this.closed; }
  get running(): boolean { return this.flight !== undefined; }
  get retryInMs(): number | undefined { return this.timer ? Math.max(0, Math.round(this.dueAt - performance.now())) : undefined; }

  firstRoundSettled(): Promise<void> {
    if (this.firstDone) return Promise.resolve();
    return new Promise(resolve => this.firstWaiters.add(resolve));
  }

  private settleFirst(): void {
    this.firstDone = true;
    for (const resolve of this.firstWaiters) resolve();
    this.firstWaiters.clear();
  }

  adopt(): void {
    if (!this.background) return;
    this.background = false;
    this.armFullHash();
    if (this.tracker.hasWork()) this.kick(0);
  }

  // The managed native stream batches for 10 ms. Keep its first save inside
  // the normal 25 ms budget. Later cuts remain independently owed.
  get delayMs(): number { return this.awaitingCheckoutSave ? 15 : 25; }
  published(): void { this.awaitingCheckoutSave = false; }

  signal(delayMs?: number): void {
    if (!this.tracker.hasWork()) return;
    if (delayMs !== undefined) return this.kick(delayMs);
    if (!this.timer) this.schedule(this.delayMs, { count: 0, until: performance.now() + BULK_LIMIT_MS });
  }

  /** Explicit work (including the request fence and retries) never waits for a batch. */
  kick(delayMs: number): void {
    // An overdue timer may still be queued. Demand cancels its right to extend
    // the batch even if the earlier timer itself wins below.
    if (delayMs === 0) this.batch = undefined;
    this.schedule(delayMs);
  }

  private schedule(delayMs: number, batch?: { count: number; until: number }): void {
    if (this.closed || this.flight || this.waitingForDemand) return;
    const dueAt = performance.now() + delayMs;
    if (this.timer) {
      if (dueAt >= this.dueAt) return;
      clearTimeout(this.timer);
    }
    this.batch = batch;
    this.dueAt = dueAt;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      // A deletion between tracker startup and dispatch must release the speculative slot too.
      if (this.closed || !this.tracker.hasWork()) return this.settleFirst();
      const active = this.batch;
      this.batch = undefined;
      const count = this.tracker.pendingPathCount ?? 0;
      if (active && count > 1 && count > active.count) {
        // The first native group of a large save can contain only a few
        // paths. Give it one native flush before using the longer bulk delay.
        const sample = count >= BULK_PATHS ? BULK_SAMPLE_MS : 15;
        const remaining = active.until - performance.now();
        if (remaining > 0) return this.schedule(Math.min(remaining, sample), { count, until: active.until });
      }
      this.flight = this.run().finally(() => {
        this.flight = undefined;
        this.settleFirst();
        this.armFullHash();
        this.onSettled();
      });
    }, delayMs);
    this.timer.unref?.();
  }

  private armFullHash(): void {
    if (this.hashTimer) clearTimeout(this.hashTimer);
    this.hashTimer = undefined;
    if (this.closed || this.background) return;
    const dueAt = this.tracker.fullHashDueAt();
    if (!Number.isFinite(dueAt)) return;
    this.hashTimer = setTimeout(() => {
      this.hashTimer = undefined;
      if (this.tracker.requireDueFullHash()) this.kick(0);
      else if (Date.now() < this.tracker.fullHashDueAt()) this.armFullHash();
    }, Math.max(0, dueAt - Date.now()));
    this.hashTimer.unref?.();
  }

  async stop(): Promise<void> {
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    if (this.hashTimer) clearTimeout(this.hashTimer);
    try { await this.flight; } finally { this.settleFirst(); }
  }
}
