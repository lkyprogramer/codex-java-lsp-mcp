// input: An RgQuery plus the request's absolute deadline.
// output: A bounded SearchResult that reports whether the search actually finished.
// pos: Streams `rg --json` instead of buffering stdout, so a huge or slow search
//      degrades into an honest PARTIAL result rather than an ENOBUFS failure.
import { spawn, type ChildProcessByStdio } from "node:child_process";
import { performance } from "node:perf_hooks";
import path from "node:path";
import type { Readable } from "node:stream";
import { isWithin } from "../path-utils.js";
import type { Completion } from "../runtime/completion.js";
import type { DeadlineBudget } from "../runtime/deadline-budget.js";
import { JavaIntelligenceError } from "../runtime/intelligence-error.js";
import { BoundedLineDecoder } from "./bounded-line-decoder.js";
import { unstartedSearchResult, type RgQuery, type SearchFileMatch, type SearchResult } from "./search-types.js";

const DEFAULT_MAX_RAW_BYTES = 16 * 1024 * 1024;
const DEFAULT_MAX_LINE_BYTES = 1024 * 1024;
const DEFAULT_MAX_MATCHES = 100_000;
const DEFAULT_STDERR_TAIL_BYTES = 8 * 1024;
const DEFAULT_KILL_GRACE_MS = 100;
const DEFAULT_MAX_POSITIONS_PER_FILE = 4;

type RgChild = ChildProcessByStdio<null, Readable, Readable>;

type RgMatchEvent = {
  type: "match";
  data: {
    path: { text?: string };
    // rg sends `bytes` (base64) instead of `text` when the line is not valid UTF-8.
    lines?: { text?: string; bytes?: string };
    line_number?: number;
    // `start` is a byte offset into the matched line.
    submatches?: Array<{ start?: number }>;
  };
};

const MALFORMED = "MALFORMED";

export type RgRunnerOptions = {
  binary?: string;
  prefixArgs?: string[];
  maxPositionsPerFile?: number;
  maxRawBytes?: number;
  maxLineBytes?: number;
  maxMatches?: number;
  killGraceMs?: number;
};

export class RgRunner {
  constructor(private readonly options: RgRunnerOptions = {}) {}

  async run(query: RgQuery, budget: DeadlineBudget, signal?: AbortSignal): Promise<SearchResult> {
    const startedAt = performance.now();
    const files = new Map<string, SearchFileMatch>();
    const decoder = new BoundedLineDecoder(
      this.options.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES
    );
    const killGraceMs = this.options.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
    let rawBytes = 0;
    let totalMatches = 0;
    let limited = false;
    let parseFailed = false;
    let spawnFailed = false;
    let stderrTail = Buffer.alloc(0);

    const args = rgArgs(query, this.options.prefixArgs);
    throwIfRgCancelled(signal);
    if (budget.expired()) return unstartedSearchResult("PARTIAL_TIMEOUT", performance.now() - startedAt);
    let child: RgChild;
    try {
      child = spawn(this.options.binary ?? "rg", args, {
        cwd: query.cwd,
        stdio: ["ignore", "pipe", "pipe"]
      }) as RgChild;
    } catch {
      return unstartedSearchResult("FAILED", performance.now() - startedAt);
    }

    const consumeLine = (line: string): void => {
      const event = safeParseRgJson(line);
      if (event === MALFORMED) {
        parseFailed = true;
        void terminateChild(child, killGraceMs);
        return;
      }
      if (!event) return;
      const relative = event.data.path.text;
      if (!relative) return;
      const absolute = path.resolve(query.cwd, relative);
      // rg can follow a symlink out of the repo; such a hit is not our evidence.
      if (!isWithin(query.cwd, absolute)) return;
      const existing = files.get(absolute) ?? {
        absolutePath: absolute,
        matchCount: 0,
        positions: []
      };
      existing.matchCount += 1;
      totalMatches += 1;
      const position = matchPosition(event);
      if (position && existing.positions.length < (this.options.maxPositionsPerFile ?? DEFAULT_MAX_POSITIONS_PER_FILE)) {
        existing.positions.push(position);
      }
      files.set(absolute, existing);
      if (totalMatches >= (this.options.maxMatches ?? DEFAULT_MAX_MATCHES)) {
        limited = true;
        void terminateChild(child, killGraceMs);
      }
    };

    child.stdout.on("data", (chunk: Buffer) => {
      rawBytes += chunk.length;
      if (rawBytes > (this.options.maxRawBytes ?? DEFAULT_MAX_RAW_BYTES)) {
        limited = true;
        void terminateChild(child, killGraceMs);
        return;
      }
      try {
        for (const line of decoder.push(chunk)) consumeLine(line);
      } catch {
        limited = true;
        void terminateChild(child, killGraceMs);
      }
    });
    // stderr must be drained or a noisy child blocks on a full pipe.
    child.stderr.on("data", (chunk: Buffer) => {
      stderrTail = Buffer.concat([stderrTail, chunk]).subarray(-DEFAULT_STDERR_TAIL_BYTES);
    });
    child.once("error", () => { spawnFailed = true; });

    const { status, timedOut } = await waitForRgClose(child, budget, killGraceMs, signal);
    throwIfRgCancelled(signal);
    if (!timedOut && !limited && !parseFailed) {
      try {
        for (const line of decoder.finish()) consumeLine(line);
      } catch {
        parseFailed = true;
      }
    }

    // rg exits 1 when it simply found nothing; that is a complete search.
    const failed = spawnFailed
      || parseFailed
      || (!timedOut && !limited && status !== 0 && status !== 1);
    const completion: Completion = failed
      ? "FAILED"
      : timedOut
        ? "PARTIAL_TIMEOUT"
        : limited
          ? "PARTIAL_LIMIT"
          : "COMPLETE";
    return {
      files: [...files.values()],
      commandStarted: child.pid !== undefined,
      completion,
      rawBytes,
      totalMatches,
      elapsedMs: performance.now() - startedAt,
      stderrTail: stderrTail.toString("utf8") || undefined,
      errorCode: failed
        ? "SEARCH_FAILED"
        : timedOut
          ? "SEARCH_TIMEOUT"
          : undefined
    };
  }
}

function rgArgs(query: RgQuery, prefixArgs: readonly string[] = []): string[] {
  return [
    ...prefixArgs,
    "--json",
    "--line-number",
    "--color",
    "never",
    ...query.globs.flatMap(glob => ["-g", glob]),
    // `-e` keeps a pattern that starts with `-` from being read as a flag.
    "-e",
    query.pattern,
    "--",
    ...query.roots
  ];
}

export function throwIfRgCancelled(signal?: AbortSignal): void {
  if (signal?.aborted) throw new JavaIntelligenceError("CANCELLED", "ripgrep search cancelled", signal.reason);
}

async function waitForRgClose(child: RgChild, budget: DeadlineBudget, killGraceMs: number, signal?: AbortSignal) {
  const closed = new Promise<number | null>(resolve => child.once("close", resolve));
  const stop = () => { void terminateChild(child, killGraceMs); };
  let timedOut = false;
  const expire = () => {
    timedOut = true;
    stop();
  };
  const remainingMs = budget.remainingMs();
  const timer = remainingMs > 0 ? setTimeout(expire, remainingMs) : undefined;
  signal?.addEventListener("abort", stop, { once: true });
  try {
    if (signal?.aborted) stop();
    if (remainingMs === 0) expire();
    const status = await closed;
    return { status, timedOut: timedOut || budget.expired() };
  } finally {
    if (timer) clearTimeout(timer);
    signal?.removeEventListener("abort", stop);
  }
}

/**
 * The match's 1-based line and 1-based UTF-16 column - the unit the index and
 * java_symbol(file,line,column) use (runtime/source-range.ts). rg reports the
 * submatch start as a byte offset into the line, so it is converted through the
 * line's own bytes. A match whose line number or line bytes are missing gets no
 * position rather than a guessed one; it still counts as a match.
 */
function matchPosition(event: RgMatchEvent): { line: number; column: number } | undefined {
  const line = event.data.line_number;
  if (typeof line !== "number" || !Number.isSafeInteger(line) || line < 1) return undefined;
  const lines = event.data.lines;
  const bytes = typeof lines?.text === "string"
    ? Buffer.from(lines.text, "utf8")
    : typeof lines?.bytes === "string"
      ? Buffer.from(lines.bytes, "base64")
      : undefined;
  if (!bytes) return undefined;
  const start = event.data.submatches?.[0]?.start ?? 0;
  if (!Number.isSafeInteger(start) || start < 0 || start > bytes.length) return undefined;
  return { line, column: bytes.subarray(0, start).toString("utf8").length + 1 };
}

function safeParseRgJson(line: string): RgMatchEvent | undefined | typeof MALFORMED {
  const trimmed = line.trim();
  if (trimmed.length === 0) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return MALFORMED;
  }
  if (!parsed || typeof parsed !== "object") return MALFORMED;
  const record = parsed as { type?: unknown; data?: unknown };
  if (typeof record.type !== "string") return MALFORMED;
  if (record.type !== "match") return undefined;
  const data = record.data;
  if (!data || typeof data !== "object") return MALFORMED;
  const pathRecord = (data as { path?: unknown }).path;
  if (!pathRecord || typeof pathRecord !== "object") return MALFORMED;
  return parsed as RgMatchEvent;
}

const terminating = new WeakMap<RgChild, Promise<void>>();

function terminateChild(child: RgChild, graceMs: number): Promise<void> {
  const existing = terminating.get(child);
  if (existing) return existing;
  const operation = new Promise<void>(resolve => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve();
      return;
    }
    child.kill("SIGTERM");
    const hardKill = setTimeout(() => child.kill("SIGKILL"), graceMs);
    hardKill.unref?.();
    child.once("close", () => {
      clearTimeout(hardKill);
      resolve();
    });
  });
  terminating.set(child, operation);
  return operation;
}
