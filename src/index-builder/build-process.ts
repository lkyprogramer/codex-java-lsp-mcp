// input: one BuildScheduler admission (workspace, job, parser grant).
// output: a request-owned builder process that publishes one job atomically, reports it, and exits.
// pos: MAC-06C real builder adapter. The owner scheduler holds the slot until
//      this process closes; a delta that needs a full reports it (escalation
//      "report") so the full waits for the scheduler's full slot.
import { fork } from "node:child_process";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { ownerChildStdio } from "../mac-platform/owner-lock.js";
import type { BuildAttempt, BuildGrant, BuildHint, BuildOutcome } from "./build-scheduler.js";
import type { BuilderJob, BuilderJobResult } from "./incremental.js";

export type BuildProcessRequest = { repoRoot: string; dbPath: string; job: BuilderJob; parallelism: number };
type BuildProcessMessage = { type: "job"; request: BuildProcessRequest };
type BuildProcessReply = { type: "result"; result: BuilderJobResult } | { type: "failed"; error: string };

const workerPath = import.meta.filename;

/** The builder job for an admitted hint: a full, a reconcile for a rescan, otherwise a refresh. */
export function builderJobFor(hint: Readonly<BuildHint>, kind = hint.kind): BuilderJob {
  if (kind === "full") return { kind: "full", generation: hint.generation };
  if (hint.rescan) return { kind: "reconcile", generation: hint.generation };
  return { kind: "refresh", generation: hint.generation, changed: [...hint.changed ?? []], deleted: [...hint.deleted ?? []] };
}

/** A builder liveness line (contract §2.6): `work` counts real progress, `stage` the last finished stage. */
export type BuilderHeartbeat = { seq: number; at: number; stage: string; work: number };
/** The builder writes liveness lines to this inherited fd (after IPC fd3 and the lock fd4). */
const LIVENESS_FD = 5;

/** Fork one builder for one job. It keeps the owner's PGID and lock fd (fd4); `onHeartbeat` receives its liveness lines (fd5). */
export function startBuildProcess(input: { repoRoot: string; dbPath: string; job: BuilderJob; grant: BuildGrant; env?: NodeJS.ProcessEnv;
  onHeartbeat?: (beat: BuilderHeartbeat) => void }): BuildAttempt {
  const stdio = ownerChildStdio(["ignore", "ignore", "inherit", "ipc"], input.env) as Array<unknown>;
  if (input.onHeartbeat) stdio.push(...Array(LIVENESS_FD - stdio.length).fill("ignore"), "pipe");
  const child = fork(workerPath, [], {
    execArgv: ["--disable-warning=ExperimentalWarning"],
    env: input.env ?? process.env,
    stdio: stdio as never
  });
  const liveness = input.onHeartbeat ? (child.stdio as unknown as Array<import("node:stream").Readable | null>)[LIVENESS_FD] : undefined;
  if (liveness && input.onHeartbeat) {
    let partial = "";
    liveness.setEncoding("utf8");
    liveness.on("data", (chunk: string) => {
      const lines = (partial + chunk).split("\n");
      partial = lines.pop() ?? "";
      for (const line of lines) {
        try { input.onHeartbeat!(JSON.parse(line) as BuilderHeartbeat); } catch { /* a torn or foreign line is not a heartbeat */ }
      }
    });
    liveness.on("error", () => undefined);
  }
  const result = new Promise<BuildOutcome>((resolve, reject) => {
    child.on("message", (message: BuildProcessReply) => {
      if (message.type === "failed") { reject(new Error(message.error)); return; }
      if (message.type !== "result") return;
      // Captures are not shipped back: the full re-reads its sources.
      resolve(message.result.escalation !== undefined
        ? { kind: "needs-full", captures: [], reason: message.result.escalation }
        : { kind: "result", result: message.result });
    });
  });
  // Unsettled if the child dies first: the scheduler then reports the exit.
  result.catch(() => undefined);
  child.once("spawn", () => {
    const message: BuildProcessMessage = { type: "job", request: { repoRoot: input.repoRoot, dbPath: input.dbPath, job: input.job, parallelism: input.grant.parserTokens } };
    child.send(message, error => { if (error) child.kill("SIGKILL"); });
  });
  return { child, result };
}

async function runWorker(): Promise<void> {
  // The owner is gone: the job's transaction rolls back on the next open.
  process.once("disconnect", () => process.exit(70));
  const message = await new Promise<BuildProcessMessage>(resolve => process.once("message", resolve));
  const { request } = message;
  const { noteBuilderStage, startBuilderLiveness } = await import("./builder-liveness.js");
  const { fstatSync } = await import("node:fs");
  let stopLiveness: (() => Promise<void>) | undefined;
  // Node's "pipe" above fd 2 is a socketpair, not a FIFO.
  try { const info = fstatSync(LIVENESS_FD); if (info.isSocket() || info.isFIFO()) stopLiveness = startBuilderLiveness(LIVENESS_FD); }
  catch { /* no liveness pipe: an owner that does not listen */ }
  let reply: BuildProcessReply;
  try {
    const { warmFile } = await import("../mac-platform/clonefile.js");
    // The clone is private to this job. Overlap its ordered read with module
    // loading, but drain the read even if loading fails, before opening SQLite.
    const [warm, modules] = await Promise.allSettled([
      warmFile(request.dbPath),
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
      const measured = result.stages ? { ...result, stages: { ...result.stages, warm: { files: 1, elapsedMs: warmMs } } } : result;
      if (measured.ok && measured.escalation === undefined) {
        if (!measured.censusComplete || !measured.census) throw new Error("builder omitted the committed census");
        reply = { type: "result", result: { ...measured, ...captureIdentity(measured.census) } };
      } else reply = { type: "result", result: measured };
    } catch (error) {
      reply = { type: "failed", error: error instanceof Error ? error.message : String(error) };
    } finally { close(db); }
  } finally { await stopLiveness?.(); }
  // The result follows the commit; exit only once it is handed to the channel.
  process.send!(reply, () => process.exit(0));
}

const entry = process.argv[1];
if (entry && typeof process.send === "function" && import.meta.url === pathToFileURL(path.resolve(entry)).href) {
  runWorker().catch(error => {
    process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
    process.exit(1);
  });
}
