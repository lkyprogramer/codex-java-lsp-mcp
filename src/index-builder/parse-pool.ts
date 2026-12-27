import { Worker } from "node:worker_threads";
import type { JavaFileBundle } from "../java-index/index-types.js";
import type { parseJavaSourceFile } from "../java-index/java-index-file-parse.js";

export type ParseArgs = Omit<Parameters<typeof parseJavaSourceFile>[0], "backend" | "cache">;
export type ParseOutcome = { bundle: JavaFileBundle } | { error: Error };

/** Minimum file count before spawning parser worker threads pays off. */
export const PARSE_OFF_THREAD_MIN = 24;
/** Minimum total captured Java bytes (512 KiB) before off-thread cold-build parsing pays off. */
export const PARSE_OFF_THREAD_MIN_BYTES = 512 * 1024;

export interface ParseWorkerPool {
  readonly workerCount: number;
  readonly workerThreadIds: readonly number[];
  parseBatch(inputs: readonly ParseArgs[], onDone?: (done: number) => void): Promise<ParseOutcome[]>;
  close(): Promise<void>;
}

interface WorkerReply {
  id: number;
  bundle?: JavaFileBundle;
  error?: string;
  code?: string;
}

interface WorkerSlot {
  worker: Worker;
  busy: boolean;
  dead: boolean;
  inFlight: Promise<void>;
  releaseInFlight?: () => void;
}

interface ActiveBatch {
  inputs: readonly ParseArgs[];
  outcomes: ParseOutcome[];
  next: number;
  done: number;
  pendingCount: number;
  failed: boolean;
  failureError?: unknown;
  settled: boolean;
  onDone?: (done: number) => void;
  resolve: (outcomes: ParseOutcome[]) => void;
  reject: (error: unknown) => void;
}

function outcomeFromReply(reply: WorkerReply): ParseOutcome {
  if (reply.error !== undefined) {
    return { error: Object.assign(new Error(reply.error), reply.code ? { code: reply.code } : {}) };
  }
  if (reply.bundle !== undefined) {
    return { bundle: reply.bundle };
  }
  return { error: new Error("parse worker returned an empty response") };
}

class ReusableParseWorkerPool implements ParseWorkerPool {
  readonly workerCount: number;
  readonly workerThreadIds: readonly number[];
  private readonly slots: WorkerSlot[];
  private closed = false;
  private closePromise: Promise<void> | undefined;
  private fatalError: unknown = undefined;
  private activeBatch: ActiveBatch | undefined;

  constructor(workers: number, spawn: () => Worker) {
    this.workerCount = Math.max(1, Math.floor(workers));
    this.slots = Array.from({ length: this.workerCount }, () => this.createSlot(spawn()));
    this.workerThreadIds = Object.freeze(this.slots.map(slot => slot.worker.threadId));
  }

  private createSlot(worker: Worker): WorkerSlot {
    const slot: WorkerSlot = { worker, busy: false, dead: false, inFlight: Promise.resolve() };

    worker.on("message", (reply: WorkerReply) => this.handleMessage(slot, reply));
    worker.on("error", (error: unknown) => this.handleError(slot, error));
    worker.on("exit", (code: number) => this.handleExit(slot, code));
    return slot;
  }

  private handleMessage(slot: WorkerSlot, reply: WorkerReply): void {
    this.releaseSlot(slot);
    const batch = this.activeBatch;
    if (!batch) return;
    batch.outcomes[reply.id] = outcomeFromReply(reply);
    if (!batch.failed) {
      // A listener that throws would be an uncaught exception, not this call's rejection.
      try {
        batch.onDone?.(++batch.done);
      } catch (error) {
        this.failBatch(error);
        return;
      }
    }
    this.dispatch(slot);
  }

  private handleError(slot: WorkerSlot, error: unknown): void {
    slot.dead = true;
    this.releaseSlot(slot);
    if (this.fatalError === undefined) this.fatalError = error;
    this.failBatch(error);
  }

  private handleExit(slot: WorkerSlot, code: number): void {
    slot.dead = true;
    this.releaseSlot(slot);
    if (this.closed) {
      this.maybeFinishBatch();
      return;
    }
    const exitError = new Error(`parse worker exited ${code}`);
    if (this.fatalError === undefined) this.fatalError = exitError;
    this.failBatch(exitError);
  }

  private releaseSlot(slot: WorkerSlot): void {
    const release = slot.releaseInFlight;
    slot.releaseInFlight = undefined;
    release?.();
    if (slot.busy) {
      slot.busy = false;
      if (this.activeBatch) this.activeBatch.pendingCount -= 1;
    }
  }

  private maybeFinishBatch(): void {
    const batch = this.activeBatch;
    if (!batch || batch.settled || batch.pendingCount > 0) return;
    if (batch.failed) {
      batch.settled = true;
      this.activeBatch = undefined;
      batch.reject(batch.failureError ?? new Error("Parse batch failed"));
      return;
    }
    if (batch.next >= batch.inputs.length) {
      batch.settled = true;
      this.activeBatch = undefined;
      batch.resolve(batch.outcomes);
    }
  }

  private failBatch(error: unknown): void {
    const batch = this.activeBatch;
    if (!batch) return;
    batch.failed = true;
    if (batch.failureError === undefined) batch.failureError = error;
    this.maybeFinishBatch();
  }

  private dispatch(slot: WorkerSlot): void {
    const batch = this.activeBatch;
    if (!batch || batch.failed || this.closed || slot.dead || batch.next >= batch.inputs.length) {
      this.maybeFinishBatch();
      return;
    }
    const id = batch.next++;
    const args = batch.inputs[id];
    if (args === undefined) {
      this.maybeFinishBatch();
      return;
    }
    slot.busy = true;
    batch.pendingCount += 1;
    slot.inFlight = new Promise<void>(release => {
      slot.releaseInFlight = release;
    });
    try {
      slot.worker.postMessage({ id, args });
    } catch (error) {
      this.releaseSlot(slot);
      this.failBatch(error);
    }
  }

  parseBatch(inputs: readonly ParseArgs[], onDone?: (done: number) => void): Promise<ParseOutcome[]> {
    if (this.closed) return Promise.reject(new Error("Parse worker pool is closed"));
    if (this.fatalError !== undefined) return Promise.reject(this.fatalError);
    if (this.activeBatch !== undefined) return Promise.reject(new Error("Parse worker pool already has an active batch"));
    if (inputs.length === 0) return Promise.resolve([]);

    return new Promise<ParseOutcome[]>((resolve, reject) => {
      this.activeBatch = {
        inputs,
        outcomes: new Array<ParseOutcome>(inputs.length),
        next: 0,
        done: 0,
        pendingCount: 0,
        failed: false,
        settled: false,
        onDone,
        resolve,
        reject
      };
      for (const slot of this.slots) {
        this.dispatch(slot);
      }
    });
  }

  close(): Promise<void> {
    if (this.closePromise !== undefined) return this.closePromise;
    this.closed = true;
    if (this.activeBatch && !this.activeBatch.failed) {
      this.failBatch(new Error("Parse worker pool closed"));
    }
    this.closePromise = (async () => {
      try {
        // Never terminate while a native tree-sitter parse is in flight.
        await Promise.allSettled(this.slots.map(slot => slot.inFlight));
      } finally {
        await Promise.allSettled(this.slots.map(slot => (slot.dead ? Promise.resolve(0) : slot.worker.terminate())));
      }
    })();
    return this.closePromise;
  }
}

/**
 * Spawns `workers` parser threads once so multiple batches can share them without paying worker
 * startup and native tree-sitter initialization on every chunk. Always call `close()` in a
 * `finally` block: terminating a worker while a native parse is in flight aborts the process
 * (an uncaught Napi::Error), so `close()` drains every in-flight parse before terminating.
 */
export async function createParseWorkerPool(
  workers: number,
  spawn = () => new Worker(new URL("./parse-worker.js", import.meta.url), {
    execArgv: ["--disable-warning=ExperimentalWarning"]
  })
): Promise<ParseWorkerPool> {
  const started: Worker[] = [];
  try {
    return new ReusableParseWorkerPool(workers, () => {
      const worker = spawn();
      started.push(worker);
      return worker;
    });
  } catch (error) {
    // No parse was dispatched yet, so these workers can terminate immediately.
    await Promise.allSettled(started.map(worker => worker.terminate()));
    throw error;
  }
}

/**
 * parseJavaSourceFile for each input on `workers` threads, each with its own parser: outcomes in
 * input order, so callers see what a serial loop would. A failed parse is that input's outcome
 * (its message and errno code); a dead worker rejects the whole call.
 */
export async function parseOffThread(inputs: readonly ParseArgs[], workers: number, onDone?: (done: number) => void): Promise<ParseOutcome[]> {
  if (inputs.length === 0) return [];
  const pool = await createParseWorkerPool(Math.min(Math.max(1, workers), inputs.length));
  try {
    return await pool.parseBatch(inputs, onDone);
  } finally {
    await pool.close();
  }
}
