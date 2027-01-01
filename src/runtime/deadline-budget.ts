// input: A per-request absolute timeout.
// output: Remaining-time arithmetic every stage must clamp itself to.
// pos: Replaces independent per-stage timeouts whose worst case was their sum.
import { performance } from "node:perf_hooks";
import { JavaIntelligenceError } from "./intelligence-error.js";

export type MonotonicNow = () => number;

export class DeadlineBudget {
  private static readonly origins = new WeakMap<JavaIntelligenceError, DeadlineBudget>();

  /** Only the stage that set this deadline may consume its expiry as a partial result. */
  deadlineError(message: string): JavaIntelligenceError {
    const error = new JavaIntelligenceError("DEADLINE_EXCEEDED", message);
    DeadlineBudget.origins.set(error, this);
    return error;
  }

  ownsExpiry(error: unknown): boolean {
    return error instanceof JavaIntelligenceError && DeadlineBudget.origins.get(error) === this && this.expired();
  }

  private constructor(
    readonly deadlineAtMs: number,
    private readonly now: MonotonicNow
  ) {}

  static fromTimeout(
    timeoutMs: number,
    now: MonotonicNow = () => performance.now()
  ): DeadlineBudget {
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new JavaIntelligenceError("INVALID_INPUT", "timeoutMs must be positive");
    }
    return new DeadlineBudget(now() + timeoutMs, now);
  }

  remainingMs(capMs = Number.MAX_SAFE_INTEGER): number {
    return Math.max(0, Math.min(capMs, Math.ceil(this.deadlineAtMs - this.now())));
  }

  expired(): boolean {
    return this.remainingMs() === 0;
  }

  /**
   * Derive a child budget that can use at most `capMs` while preserving a
   * reserved tail of the parent request for mandatory finalization. The child
   * shares the parent's monotonic clock and can never outlive its absolute
   * deadline; unlike rebuilding from `remainingMs()`, it cannot accidentally
   * extend the request between stages.
   */
  forStage(capMs: number, reserveMs = 0): DeadlineBudget {
    if (!Number.isFinite(capMs) || capMs <= 0) {
      throw new JavaIntelligenceError("INVALID_INPUT", "stage capMs must be positive");
    }
    if (!Number.isFinite(reserveMs) || reserveMs < 0) {
      throw new JavaIntelligenceError("INVALID_INPUT", "stage reserveMs must be non-negative");
    }
    const nowMs = this.now();
    const deadlineAtMs = Math.max(
      nowMs,
      Math.min(nowMs + capMs, this.deadlineAtMs - reserveMs)
    );
    return new DeadlineBudget(deadlineAtMs, this.now);
  }

  throwIfExpired(stage: string): void {
    if (this.expired()) {
      throw this.deadlineError(`Deadline exceeded before ${stage}`);
    }
  }

  async race<T>(
    stage: string,
    operation: Promise<T>,
    capMs = Number.MAX_SAFE_INTEGER,
    onTimeout?: () => void
  ): Promise<T> {
    const timeoutMs = this.remainingMs(capMs);
    if (timeoutMs <= 0) {
      // The operation has already started. Cleanup can reject it even though we cannot wait.
      void operation.catch(() => undefined);
      onTimeout?.();
      throw this.deadlineError(`Deadline exceeded before ${stage}`);
    }
    let timer: NodeJS.Timeout | undefined;
    // Keep the timer referenced so a pending in-process operation can deliver
    // its deadline rejection even when it holds no other event-loop handles.
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        onTimeout?.();
        reject(this.deadlineError(`Deadline exceeded during ${stage} after ${timeoutMs}ms`));
      }, timeoutMs);
    });
    try {
      return await Promise.race([operation, timeout]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}

/** Cancel only this caller's waiting right. The shared operation keeps its own lifetime. */
export function waitForSharedOperation<T>(shared: Promise<T>, budget: DeadlineBudget, signal?: AbortSignal, stage = "shared build"): Promise<T> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const finish = (complete: () => void) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      complete();
    };
    const abort = () => finish(() => reject(new JavaIntelligenceError("CANCELLED", `Caller cancelled ${stage} wait`)));
    const expiry = () => {
      if (budget.expired()) finish(() => reject(new JavaIntelligenceError("DEADLINE_EXCEEDED", `Deadline exceeded during ${stage}`)));
      else timer = setTimeout(expiry, budget.remainingMs(2_147_483_647));
    };
    // Always observe shared rejection, including an already-expired caller.
    const deliver = (complete: () => void) => budget.expired() ? expiry() : finish(complete);
    shared.then(value => deliver(() => resolve(value)), error => deliver(() => reject(error)));
    if (signal?.aborted) abort();
    else if (budget.expired()) expiry();
    else {
      signal?.addEventListener("abort", abort, { once: true });
      timer = setTimeout(expiry, budget.remainingMs(2_147_483_647));
    }
  });
}
