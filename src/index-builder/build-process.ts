// input: one BuildScheduler admission (workspace, job, parser grant).
// output: a single-job process or an owner-scoped delta worker with one active job.
// pos: MAC-06C real builder adapter. The owner scheduler holds the slot until
//      job teardown is acknowledged or the child closes; a delta that needs a full reports it (escalation
//      "report") so the full waits for the scheduler's full slot.
import { Readable } from "node:stream";
import { fork } from "node:child_process";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { ownerChildStdio } from "../mac-platform/owner-lock.js";
import { DELTA_INPUT_LIMIT, type BuildAttempt, type BuildGrant, type BuildHint, type BuildOutcome } from "./build-scheduler.js";
import type { BuilderJob, BuilderJobResult } from "./incremental.js";

export type BuildProcessRequest = { repoRoot: string; dbPath: string; job: BuilderJob; parallelism: number };
type BuildProcessMessage = { type: "job"; serial: number; reusable: boolean; request: BuildProcessRequest };
type BuildProcessReply = { type: "result"; result: BuilderJobResult } | { type: "failed"; error: string };

const workerPath = import.meta.filename;

/** The builder job for an admitted hint: a full, a reconcile for a rescan, otherwise a refresh. */
export function builderJobFor(hint: Readonly<BuildHint>, kind = hint.kind): BuilderJob {
  if (kind === "full") return { kind: "full", generation: hint.generation };
  if (hint.rescan) return { kind: "reconcile", generation: hint.generation };
  return { kind: "refresh", generation: hint.generation, changed: [...hint.changed ?? []], deleted: [...hint.deleted ?? []] };
}

/** A builder liveness line (contract §2.6): `work` counts real progress, `stage` the last finished stage. */
export type BuilderHeartbeat = { serial?: number; seq: number; at: number; stage: string; work: number };
/** The builder writes liveness lines to this inherited fd (after IPC fd3 and the lock fd4). */
const LIVENESS_FD = 5;

export type BuildStart = { repoRoot: string; dbPath: string; job: BuilderJob; grant: BuildGrant; env?: NodeJS.ProcessEnv;
  onHeartbeat?: (beat: BuilderHeartbeat) => void };

function spawnBuilder(input: BuildStart) {
  const stdio = ownerChildStdio(["ignore", "ignore", "inherit", "ipc"], input.env) as Array<unknown>;
  if (input.onHeartbeat) stdio.push(...Array(LIVENESS_FD - stdio.length).fill("ignore"), "pipe");
  const child = fork(workerPath, [], {
    execArgv: ["--disable-warning=ExperimentalWarning"], env: input.env ?? process.env, stdio: stdio as never
  });
  const worker = { child, serial: 0, beat: input.onHeartbeat, closed: new Promise<void>(resolve => child.once("close", () => resolve())) };
  // The scheduler owns active errors. Idle workers have no attempt attached.
  child.on("error", () => undefined);
  const pipe = child.stdio.at(LIVENESS_FD);
  if (pipe instanceof Readable) {
    let partial = "";
    pipe.setEncoding("utf8");
    pipe.on("data", (chunk: string) => {
      const lines = (partial + chunk).split("\n");
      partial = lines.pop() ?? "";
      for (const line of lines) {
        try {
          const beat = JSON.parse(line) as BuilderHeartbeat;
          if (beat.serial === worker.serial) worker.beat?.(beat);
        } catch { /* a torn or foreign line is not a heartbeat */ }
      }
    });
    pipe.on("error", () => undefined);
  }
  return worker;
}

type Worker = ReturnType<typeof spawnBuilder>;

function dispatch(worker: Worker, input: BuildStart, park?: () => boolean): BuildAttempt {
  const { child } = worker;
  worker.beat = input.onHeartbeat;
  const serial = ++worker.serial;
  const result = new Promise<BuildOutcome>((resolve, reject) => {
    const receive = (message: BuildProcessReply & { serial: number }) => {
      if (message.serial !== serial) return;
      child.off("message", receive);
      if (message.type === "failed") { reject(new Error(message.error)); return; }
      resolve(message.result.escalation !== undefined
        ? { kind: "needs-full", captures: [], reason: message.result.escalation }
        : { kind: "result", result: message.result });
    };
    child.on("message", receive);
    const send = () => {
      const message: BuildProcessMessage = { type: "job", serial, reusable: Boolean(park),
        request: { repoRoot: input.repoRoot, dbPath: input.dbPath, job: input.job, parallelism: input.grant.parserTokens } };
      child.send(message, error => { if (error && worker.serial === serial) reject(error); });
    };
    if (serial === 1) child.once("spawn", send);
    else send();
  });
  result.catch(() => undefined);
  return { child, result, park, serial };
}

export function startBuildProcess(input: BuildStart): BuildAttempt {
  return dispatch(spawnBuilder(input), input);
}

/** A single warm slot per owner. Concurrent work uses the regular one-shot
 * adapter. Only a successful refresh with closed resources can be parked. */
export class DeltaBuilder {
  private worker?: Worker;
  private idle?: NodeJS.Timeout;
  private stopped = false;

  constructor(private readonly wake?: () => void) {}

  get draining(): boolean {
    return Boolean(this.idle && this.worker && (!this.worker.child.connected || this.worker.child.killed));
  }

  start(input: BuildStart): BuildAttempt {
    if (this.stopped) throw new Error("builder stopped");
    const reusable = input.job.kind === "refresh" &&
      (input.job.changed?.length ?? 0) + (input.job.deleted?.length ?? 0) <= DELTA_INPUT_LIMIT;
    // A parked child already occupies a process slot. Consume it even for a
    // one-shot job, which exits after reporting its result.
    if (input.env || (!this.worker && !reusable)) return startBuildProcess(input);
    if (this.worker && (!this.idle || !this.worker.child.connected || this.worker.child.killed)) return startBuildProcess(input);
    if (this.idle) clearTimeout(this.idle);
    this.idle = undefined;
    if (!this.worker) {
      const created = this.worker = spawnBuilder(input);
      void created.closed.then(() => {
        if (this.idle) clearTimeout(this.idle);
        this.idle = undefined;
        this.worker = undefined;
        this.wake?.();
      });
    }
    const worker = this.worker;
    if (!reusable) return dispatch(worker, input);
    return dispatch(worker, input, () => {
      worker.beat = undefined;
      if (this.stopped || worker !== this.worker || !worker.child.connected || worker.child.killed) return false;
      this.idle = setTimeout(() => {
        worker.child.kill("SIGKILL");
      }, 30_000);
      this.idle.unref();
      return true;
    });
  }

  /** Active jobs are terminated by scheduler.stop. Reap idle children here. */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.idle) {
      clearTimeout(this.idle);
      this.idle = undefined;
      this.worker?.child.kill("SIGKILL");
    }
    await this.worker?.closed;
  }
}

async function warmClone({ dbPath, job }: BuildProcessRequest): Promise<number> {
  // Reading the entire clone costs more than demand paging for one Java edit.
  if (job.kind === "refresh" && job.changed?.length === 1 && job.changed[0]?.endsWith(".java") &&
      !job.deleted?.length && !job.buildInputsMoved) return 0;
  const { warmFile } = await import("../mac-platform/clonefile.js");
  return warmFile(dbPath);
}

async function runWorker(): Promise<void> {
  process.once("disconnect", () => process.exit(70));
  for (;;) {
    const message = await new Promise<BuildProcessMessage>(resolve => process.once("message", resolve));
    const reply = await runJob(message);
    const ready = message.reusable && reply.type === "result" && reply.result.ok && !reply.result.escalation;
    process.send?.({ ...reply, serial: message.serial }, (error: Error | null) => {
      if (error || !ready) process.exit(error ? 70 : 0);
    });
    if (!ready) return;
  }
}

async function runJob(message: BuildProcessMessage): Promise<BuildProcessReply> {
  const { request } = message;
  const { noteBuilderStage, startBuilderLiveness } = await import("./builder-liveness.js");
  const { fstatSync } = await import("node:fs");
  let stopLiveness: (() => Promise<void>) | undefined;
  // Node's "pipe" above fd 2 is a socketpair, not a FIFO.
  try { const info = fstatSync(LIVENESS_FD); if (info.isSocket() || info.isFIFO()) stopLiveness = startBuilderLiveness(LIVENESS_FD, 1000, message.serial); }
  catch { /* no liveness pipe: an owner that does not listen */ }
  let reply: BuildProcessReply;
  try {
    // The clone is private to this job. Overlap its ordered read with module
    // loading, but drain the read even if loading fails, before opening SQLite.
    const [warm, modules] = await Promise.allSettled([
      warmClone(request),
      Promise.all([
        import("../java-index/sql/driver.js"), import("../java-index/sql/schema.js"),
        import("./incremental.js"), import("./capture-census.js"),
        import("../mac-platform/fault-barrier.js")
      ])
    ]);
    if (modules.status === "rejected") throw modules.reason;
    const [{ openIndexDb, close }, { ensureSchema }, { applyBuilderJob }, { captureIdentity }, { faultBarrier }] = modules.value;
    if (warm.status === "rejected") {
      const { rethrowIfTerminal } = await import("../runtime/intelligence-error.js");
      rethrowIfTerminal(warm.reason);
    }
    // Warmup is optional. SQLite still opens and checks the actual file.
    const warmMs = warm.status === "fulfilled" ? warm.value : 0;
    const barrier = faultBarrier();
    const db = openIndexDb(request.dbPath);
    try {
      ensureSchema(db);
      const result = await applyBuilderJob({ repoRoot: request.repoRoot, db, job: request.job, escalation: "report", parallelism: request.parallelism,
        onStage: async (stage: string) => { noteBuilderStage(stage); if (barrier) await barrier(`builder-${stage}`); } });
      // The publish plan carries the content this builder actually captured (contract §2.7), never one derived later.
      const measured = result.stages ? { ...result, stages: { ...result.stages, warm: { files: warmMs > 0 ? 1 : 0, elapsedMs: warmMs } } } : result;
      // Keep per-file rows in this process, including on rollback. The owner compares
      // both identities and the sealer checks the persisted rows independently.
      const { census, ...summary } = measured;
      if (measured.ok && measured.escalation === undefined) {
        if (!measured.censusComplete || !census) throw new Error("builder omitted the committed census");
        reply = { type: "result", result: { ...summary, ...captureIdentity(census) } };
      } else reply = { type: "result", result: summary };
    } catch (error) {
      reply = { type: "failed", error: error instanceof Error ? error.message : String(error) };
    } finally { close(db); }
  } finally { await stopLiveness?.(); }
  return reply;
}

const entry = process.argv[1];
if (entry && typeof process.send === "function" && import.meta.url === pathToFileURL(path.resolve(entry)).href) {
  runWorker().catch(error => {
    process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
    process.exit(1);
  });
}
