// input: Lifecycle state transitions, request admission, and bounded idle-wait requests.
// output: A transport-neutral created -> ready -> draining -> closed state machine with active request accounting.
// pos: Shared request-drain primitive composed by HttpServerLifecycle and JavaLspApplication.

export type RequestDrainState = "created" | "ready" | "draining" | "closed";

export type RequestDrainSnapshot = {
  state: RequestDrainState;
  activeRequests: number;
  uptimeMs: number;
};

export class RequestDrainLifecycle {
  private readonly createdAt = Date.now();
  private readonly idleWaiters = new Set<() => void>();
  private currentState: RequestDrainState = "created";
  private activeRequests = 0;

  get state(): RequestDrainState {
    return this.currentState;
  }

  get activeCount(): number {
    return this.activeRequests;
  }

  snapshot(): RequestDrainSnapshot {
    return {
      state: this.currentState,
      activeRequests: this.activeRequests,
      uptimeMs: Math.max(0, Date.now() - this.createdAt)
    };
  }

  markReady(): boolean {
    if (this.currentState !== "created") {
      return false;
    }
    this.currentState = "ready";
    return true;
  }

  markDraining(): boolean {
    if (this.currentState === "closed") {
      return false;
    }
    this.currentState = "draining";
    return true;
  }

  close(): void {
    this.currentState = "closed";
    this.wakeIdleWaiters();
  }

  enterRequest(): (() => void) | undefined {
    if (this.currentState !== "ready") {
      return undefined;
    }
    this.activeRequests += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.activeRequests = Math.max(0, this.activeRequests - 1);
      if (this.activeRequests === 0) {
        this.wakeIdleWaiters();
      }
    };
  }

  waitForIdle(deadlineMs: number, timeoutMessage: (activeRequests: number) => string): Promise<void> {
    if (this.activeRequests === 0) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.idleWaiters.delete(onIdle);
        if (error) {
          reject(error);
        } else {
          resolve();
        }
      };
      const onIdle = () => finish();
      const timer = setTimeout(() => {
        finish(new Error(timeoutMessage(this.activeRequests)));
      }, deadlineMs);
      this.idleWaiters.add(onIdle);
    });
  }

  private wakeIdleWaiters(): void {
    if (this.idleWaiters.size === 0) return;
    const waiters = [...this.idleWaiters];
    this.idleWaiters.clear();
    for (const resolve of waiters) {
      resolve();
    }
  }
}
