// A newly checked-out root can take one speculative turn. A real request adopts the same tracker,
// including its pending changes, and enables the regular retry and periodic verification timers.
import type { WorkspaceTracker } from "./workspace-tracker.js";

export class WorkspaceRounds {
  private flight?: Promise<void>;
  private timer?: NodeJS.Timeout;
  private dueAt = 0;
  private hashTimer?: NodeJS.Timeout;
  private firstDone = false;
  private readonly firstWaiters = new Set<() => void>();
  private background: boolean;
  private closed = false;

  constructor(private readonly tracker: Pick<WorkspaceTracker, "hasWork" | "fullHashDueAt" | "requireDueFullHash">,
    speculative: boolean,
    private readonly run: () => Promise<void>, private readonly onSettled: () => void) {
    this.background = speculative;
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

  /** The earliest due time wins. Work owed after a speculative attempt waits for demand. */
  kick(delayMs: number): void {
    if (this.closed || this.flight || this.waitingForDemand) return;
    const dueAt = performance.now() + delayMs;
    if (this.timer) {
      if (dueAt >= this.dueAt) return;
      clearTimeout(this.timer);
    }
    this.dueAt = dueAt;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      // A deletion between tracker startup and dispatch must release the speculative slot too.
      if (this.closed || !this.tracker.hasWork()) return this.settleFirst();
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
