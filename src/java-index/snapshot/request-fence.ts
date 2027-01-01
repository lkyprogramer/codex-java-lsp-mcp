import type { PrepareDiagnostics, PrepareOutcome, PrepareReason, SeedState } from "../../telemetry/request-diagnostics.js";
import type { WorkspaceBinding } from "./binding.js";
import type { DeadlineBudget } from "../../runtime/deadline-budget.js";

const REQUEST_FENCE_WAIT_MS = 200;

/**
 * Give an FSEvents fence a bounded share of request preparation. After the
 * caller times out or cancels, the shared fence may still serve another caller.
 */
export async function waitForRequestFence(flush: () => Promise<void>, cap: DeadlineBudget, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted || cap.expired()) return;
  let timer: NodeJS.Timeout | undefined;
  let wake: (() => void) | undefined;
  try {
    await Promise.race([
      // A failed fence belongs to the stream. The next dispatch restarts it.
      flush().catch(() => undefined),
      new Promise<void>(resolve => {
        wake = () => resolve();
        timer = setTimeout(wake, Math.min(cap.remainingMs(), REQUEST_FENCE_WAIT_MS));
        signal?.addEventListener("abort", wake, { once: true });
      })
    ]);
  } finally {
    clearTimeout(timer);
    if (wake) signal?.removeEventListener("abort", wake);
  }
}

type WaitIdentity = Pick<WorkspaceBinding, "bindingVersion" | "snapshotId"> & { epoch: string; workMark: number };

function sameWait(left: WaitIdentity | undefined, right: WaitIdentity): boolean {
  return left?.epoch === right.epoch && left.workMark === right.workMark
    && left.bindingVersion === right.bindingVersion && left.snapshotId === right.snapshotId;
}

/** Shared by the waiters of one scheduled round. The owner replaces it at settlement. */
export class RoundPreparation {
  dispatched = false;
  seedState?: SeedState = "pending";
  seedCandidateCount?: number;
  lastWaitWorkMark?: number;
  capped?: WaitIdentity;

  noteCandidates(count: number): void {
    this.seedCandidateCount = count;
    this.seedState = count === 0 ? "no-candidates" : "checking";
  }
}

type WaitSource = {
  hadBinding: boolean;
  stopped: () => boolean;
  current: () => RoundPreparation;
  running: () => boolean;
  identity: () => WaitIdentity | undefined;
  schedule: () => boolean;
  settled: Set<() => void>;
  signal?: AbortSignal;
};

/** One caller across its ordinary and extended waits. Never stop the round on caller timeout. */
export class PreparationWait {
  private round?: RoundPreparation;
  private waitedRound?: RoundPreparation;
  private reason?: PrepareReason;
  private repeat?: boolean;

  constructor(private readonly source: WaitSource) {}

  diagnostics(): PrepareDiagnostics {
    const pending = this.round?.dispatched === false;
    return {
      hadBinding: this.source.hadBinding,
      sameRoundRepeat: this.repeat,
      prepareReason: this.reason ?? (pending ? "not-dispatched" : this.repeat ? "same-round-repeat" : undefined),
      seedState: pending ? "pending" : this.round?.seedState,
      seedCandidateCount: this.round?.seedCandidateCount
    };
  }

  async ordinary(owed: () => boolean, cap: DeadlineBudget, workMark: number, fullCap: boolean): Promise<PrepareOutcome> {
    const { source } = this;
    // The scheduler replaces this object when a round settles, including failed rounds.
    // A kick may not have dispatched yet. Only an actual, still-running wait earns reuse.
    const round = source.current();
    const entry = source.hadBinding ? source.identity() : undefined;
    if (entry && sameWait(round.capped, entry) && source.running() && !source.stopped()
      && !source.signal?.aborted && !cap.expired() && owed()) {
      this.observe(round, workMark);
      this.reason = "same-round-repeat";
      return "repeat_capped";
    }
    const outcome = await this.untilCovered(owed, cap, workMark);
    if (outcome === "capped" && fullCap && entry && this.waitedRound === round && source.current() === round
      && source.running() && !source.stopped() && !source.signal?.aborted && sameWait(source.identity(), entry)) {
      round.capped = entry;
    }
    return outcome;
  }

  async untilCovered(owed: () => boolean, cap: DeadlineBudget, workMark: number, canReuse?: () => boolean): Promise<Exclude<PrepareOutcome, "none">> {
    this.reason = undefined;
    for (;;) {
      if (this.source.stopped()) return "stopped";
      if (this.source.signal?.aborted) return "aborted";
      if (!owed()) return "covered";
      if (cap.expired()) {
        this.round ??= this.source.current();
        this.reason = canReuse ? "first-seed-cap" : this.round.dispatched ? "ordinary-cap" : "not-dispatched";
        return "capped";
      }
      if (canReuse?.() === false) {
        this.reason = "seed-invalidated";
        return "capped";
      }
      if (!this.source.schedule()) {
        this.reason = "backoff";
        return "backoff";
      }
      this.observe(this.source.current(), workMark);
      await this.waitForChange(cap);
    }
  }

  private observe(round: RoundPreparation, workMark: number): void {
    if (this.round === round) return;
    this.round = round;
    this.repeat = round.lastWaitWorkMark === workMark;
    // Irrelevant filesystem signals do not change the mark. A new edit does.
    round.lastWaitWorkMark = Math.max(round.lastWaitWorkMark ?? 0, workMark);
  }

  private waitForChange(cap: DeadlineBudget): Promise<void> {
    const { settled, signal } = this.source;
    return new Promise<void>(resolve => {
      const done = () => {
        clearTimeout(timer);
        settled.delete(done);
        signal?.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, cap.remainingMs());
      settled.add(done);
      this.waitedRound ??= this.round;
      signal?.addEventListener("abort", done, { once: true });
    });
  }
}
