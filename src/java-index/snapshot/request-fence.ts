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
