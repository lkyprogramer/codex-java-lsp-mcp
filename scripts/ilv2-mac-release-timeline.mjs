// Formal runs have one controller, one serial broker and one append-only event stream.
// hrtime is monotonic across these local processes. Wall time is for correlation only.
import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import path from "node:path";
import { isMain, requireValue } from "./ilv2-mac-contracts.mjs";

export const serialRoles = ["dependencies", "typescript", "native-signing", "stamp", "dist", "scripts", "smoke"];

export function releaseTimeline(root, parent, signal) {
  if (!root) return (_role, operation) => operation();
  const pgid = Number(execFileSync("/bin/ps", ["-p", String(process.pid), "-o", "pgid="], { encoding: "utf8" }).trim());
  requireValue(Number.isInteger(pgid) && pgid > 0, "release process group unavailable");
  const file = path.join(root, "release-events.jsonl");
  return async (role, operation) => {
    const id = parent + "/" + role;
    const started = process.hrtime.bigint();
    const log = (status, value) => {
      const at = process.hrtime.bigint();
      const command = value?.argv ? { childPid: value.pid, closeMs: value.closeMs, lastOutputMs: value.lastOutputMs,
        exitCode: value.exitCode, signal: value.signal } : {};
      appendFileSync(file, JSON.stringify({ plan: path.basename(root), id, parent, role, pid: process.pid, parentPid: process.ppid,
        pgid, status, utc: new Date().toISOString(), atNs: String(at), elapsedMs: Number(at - started) / 1e6, ...command }) + "\n", { mode: 0o600 });
    };
    log("START");
    let value;
    try {
      signal?.throwIfAborted();
      value = await operation();
    } catch (error) {
      log("FAIL", error.commandRecord);
      throw error;
    }
    log("PASS", value);
    return value;
  };
}

// Controllers enclose the broker. Count their overlapping intervals once.
export function releaseProgress(events) {
  const active = new Map();
  const intervals = [];
  for (const event of events) {
    if (event.status === "START") {
      requireValue(!active.has(event.id), "duplicate release stage");
      active.set(event.id, event);
    } else {
      const start = active.get(event.id);
      requireValue(start && ["PASS", "FAIL"].includes(event.status) && start.pid === event.pid
        && BigInt(event.atNs) >= BigInt(start.atNs), "unmatched release stage");
      intervals.push([BigInt(start.atNs), BigInt(event.atNs)]);
      active.delete(event.id);
    }
  }
  let end = 0n, covered = 0n;
  for (const [a, b] of intervals.sort(([a], [b]) => Number(a - b))) {
    if (b > end) {
      covered += b - (a > end ? a : end);
      end = b;
    }
  }
  return { pending: [...active.values()], coveredMs: Number(covered) / 1e6 };
}

export const prepareRoles = ["npm-ci", "hygiene", "lint", "broker"];

export function verifyStageOrder(events, controller) {
  const stages = (parent, roles) => roles.flatMap(role => ["START", "PASS"].map(status => [parent + "/" + role, status]));
  const expected = [
    ...stages("prepare", ["clean-main", "jdk", ...prepareRoles.slice(0, -1)]),
    ["prepare/broker", "START"],
    ...stages("prepare/broker", ["runtime", "checkout", "source-dependencies", "dependency-copy", "copied-dependencies",
      ...serialRoles.slice(0, 4), "identity", "initial-inventory", ...serialRoles.slice(4), "final-identity", "final-toolchain", "final-inventory"]),
    ["prepare/broker", "PASS"],
    ...stages("prepare", ["final-main", "test-evidence", "resources-released"])
  ];
  const attempt = events.filter(row => row.parent === "prepare" ? row.pid === controller : row.parentPid === controller);
  requireValue(expected.length === attempt.length && expected.every(([id, status], index) =>
    attempt[index].id === id && attempt[index].status === status), "incomplete release stage order");
  const progress = releaseProgress(attempt);
  requireValue(!progress.pending.length, "incomplete release stages");
  return progress;
}

function completeLines(file) {
  const data = readFileSync(file, "utf8");
  return data.slice(0, data.lastIndexOf("\n") + 1).split("\n").filter(Boolean).map(line => JSON.parse(line));
}

export function currentReleaseProgress(root) {
  const events = completeLines(path.join(root, "release-events.jsonl"));
  let controller;
  try { controller = JSON.parse(readFileSync(path.join(root, "prepare-started.json"), "utf8")).controller; }
  catch (error) {
    // Preflight runs before the exclusive prepare marker exists.
    if (error.code !== "ENOENT") throw error;
    controller = events.at(-1)?.pid;
  }
  controller = events.findLast(event => event.id === "prepare/recover")?.pid ?? controller;
  const rows = events.filter(row => row.parent === "prepare" ? row.pid === controller : row.parentPid === controller);
  const progress = releaseProgress(rows);
  const step = progress.pending.at(-1) ?? rows.at(-1);
  const state = { ...progress, step };
  if (["dist", "scripts"].includes(step?.role)) {
    const index = serialRoles.indexOf(step.role);
    const file = path.join(root, "raw/validation/upgrade", index + ".tests.jsonl");
    try {
      const tests = completeLines(file);
      state.file = tests.findLast(row => row.kind === "file-start")?.file;
      state.completed = tests.filter(row => row.kind === "case-result" && row.testType === "test").length;
    } catch (error) {
      // The runner creates the stream after the command starts.
      if (error.code !== "ENOENT") throw error;
    }
  }
  return state;
}

if (isMain(import.meta.url)) console.log(JSON.stringify(currentReleaseProgress(process.argv[2])));
