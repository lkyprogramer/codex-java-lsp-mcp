// input: HTTP listener readiness, MCP POST admission, and daemon shutdown requests.
// output: A bounded READY -> DRAINING -> CLOSED lifecycle with in-flight request accounting.
// pos: Transport-level lifecycle; JavaLspApplication owns repository/JDT shutdown separately.
import {
  RequestDrainLifecycle,
  type RequestDrainSnapshot,
  type RequestDrainState
} from "./request-drain-lifecycle.js";

export type HttpServerState = RequestDrainState;

export type HttpServerLifecycleSnapshot = RequestDrainSnapshot;

export class HttpServerLifecycle {
  private readonly lifecycle = new RequestDrainLifecycle();
  private drainPromise?: Promise<void>;

  snapshot(): HttpServerLifecycleSnapshot {
    return this.lifecycle.snapshot();
  }

  markReady(): void {
    const current = this.lifecycle.state;
    if (!this.lifecycle.markReady()) {
      throw new Error(`Cannot mark HTTP server ready from ${current}.`);
    }
  }

  enterRequest(): (() => void) | undefined {
    return this.lifecycle.enterRequest();
  }

  drain(deadlineMs: number): Promise<void> {
    if (this.lifecycle.state === "closed") {
      return Promise.resolve();
    }
    if (!Number.isFinite(deadlineMs) || deadlineMs < 0) {
      return Promise.reject(new Error(`Invalid HTTP drain deadline: ${deadlineMs}`));
    }
    if (!this.drainPromise) {
      this.lifecycle.markDraining();
      this.drainPromise = this.lifecycle.waitForIdle(
        deadlineMs,
        active => `Timed out draining ${active} HTTP request(s).`
      );
    }
    return this.drainPromise;
  }

  close(): void {
    this.lifecycle.close();
  }
}
