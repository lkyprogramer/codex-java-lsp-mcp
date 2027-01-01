import { spawnSync } from "node:child_process";
import path from "node:path";
import { expandCandidateTestGlobs } from "./isolation-utils.mjs";

const tapKeys = ["tests", "pass", "fail", "cancelled", "skipped", "todo"];
const cancelledTypes = new Set(["cancelledByParent", "testAborted", "testTimeoutFailure"]);

export function formalTestArgs(candidateRoot, glob, eventFile) {
  const files = expandCandidateTestGlobs(["--test", glob], candidateRoot).slice(1);
  return [
    "--test", "--test-concurrency=1",
    "--test-reporter=tap", "--test-reporter-destination=stdout",
    `--test-reporter=${path.resolve(candidateRoot, "scripts/ilv2-mac-test-events.mjs")}`,
    `--test-reporter-destination=${path.resolve(eventFile)}`, ...files
  ];
}

function runnerIdentity() {
  const ps = spawnSync("/bin/ps", ["-o", "pgid=", "-p", String(process.pid)], { encoding: "utf8" });
  const pgid = Number(ps.stdout?.trim());
  return {
    pid: process.pid, ppid: process.ppid, pgid: ps.status === 0 && pgid > 0 ? pgid : null,
    planId: process.env.JAVA_LSP_TEST_PLAN_ID ?? null,
    parentId: process.env.JAVA_LSP_TEST_PARENT_ID ?? null,
    role: process.env.JAVA_LSP_TEST_ROLE ?? null
  };
}

function clock() {
  return { utc: new Date().toISOString(), monotonicNs: process.hrtime.bigint().toString() };
}

function resultFields(data, passed) {
  const failureType = data.details?.error?.failureType ?? null;
  let outcome = passed ? "pass" : "fail";
  if (data.skip !== undefined) outcome = "skipped";
  else if (data.todo !== undefined) outcome = "todo";
  else if (cancelledTypes.has(failureType)) outcome = "cancelled";
  return {
    outcome, passed, failureType, testType: data.details?.type ?? null,
    durationMs: data.details?.duration_ms ?? null, skip: data.skip ?? null, todo: data.todo ?? null
  };
}

function summaryCounts({ tests, passed, failed, cancelled, skipped, todo }) {
  return { tests, pass: passed, fail: failed, cancelled, skipped, todo };
}

// Node 22.16's process-isolated runner emits dequeue before spawning a file,
// and complete after its exit and stdout EOF. The public stream carries the
// runner's timing observations, with no test-child PID or owner-resource state.
export default async function* testEvents(source) {
  const expected = new Map(process.argv.slice(1).map(file => [file, path.resolve(file)]));
  const identity = runnerIdentity();
  let sequence = 0;
  let activeFile = null;
  let lastFile = null;
  let lastOutput = null;
  const titles = [];
  const event = (kind, fields, time) => JSON.stringify({
    kind, sequence: ++sequence, ...time, ...identity, ...fields
  }) + "\n";
  for await (const { type, data } of source) {
    const wrapper = data.nesting === 0 && data.line === 1 && data.column === 1 &&
      expected.get(data.name) === data.file && expected.has(data.name);
    if (type === "test:dequeue" && wrapper) {
      activeFile = data.name;
      lastOutput = null;
      titles.length = 0;
      yield event("file-start", { file: activeFile }, clock());
    } else if (type === "test:complete" && wrapper) {
      yield event("file-end", {
        file: data.name, ...resultFields(data, data.details.passed), lastOutput,
        exitCode: data.details.error?.exitCode ?? null, signal: data.details.error?.signal ?? null
      }, clock());
      lastFile = data.name;
      activeFile = null;
    } else if ((type === "test:stdout" || type === "test:stderr") && activeFile === data.file) {
      lastOutput = { ...clock(), stream: type.slice(5), bytes: Buffer.byteLength(data.message) };
    } else if (type === "test:start" && !wrapper) {
      // Start and pass/fail are emitted in report order, even for concurrent subtests.
      titles.length = data.nesting;
      titles.push(data.name);
    } else if (type === "test:complete") {
      yield event("case-complete", {
        file: activeFile, title: data.name, nesting: data.nesting, ...resultFields(data, data.details.passed)
      }, clock());
    } else if (type === "test:pass" || type === "test:fail") {
      // Node includes a file wrapper in the TAP results for empty files and
      // failures outside tests, e.g. a module that fails to load.
      yield event("case-result", {
        file: wrapper ? lastFile : activeFile, wrapper,
        titles: wrapper ? [data.name] : [...titles.slice(0, data.nesting), data.name],
        sourceFile: data.file ? path.relative(process.cwd(), data.file) : null,
        line: data.line ?? null, column: data.column ?? null, testNumber: data.testNumber,
        ...resultFields(data, type === "test:pass")
      }, clock());
    } else if (type === "test:summary" && data.file === undefined) {
      yield event("run-end", { success: data.success, counts: summaryCounts(data.counts) }, clock());
    }
  }
}

function requireEvidence(condition, message) {
  if (!condition) throw new Error(`invalid test events: ${message}`);
}

function parseEvent(line) {
  try {
    return JSON.parse(line);
  } catch (cause) {
    throw new Error("invalid test events: malformed JSONL", { cause });
  }
}

function verifyCaseResult(event, state, counts) {
  if (event.wrapper === true) {
    requireEvidence(state.active === null && event.file === state.last && !state.wrapper, "unexpected file wrapper");
    state.wrapper = true;
  } else {
    requireEvidence(event.wrapper === false && state.active !== null && event.file === state.active, "case-result outside active file");
    state.results++;
  }
  requireEvidence(tapKeys.slice(1).includes(event.outcome) && ["test", "suite"].includes(event.testType), "invalid case-result");
  if (event.testType === "test") {
    counts.tests++;
    counts[event.outcome]++;
  }
}

export function verifyTestEvents(jsonl, files, tap, expected) {
  requireEvidence(typeof jsonl === "string" && jsonl.trim().length > 0, "missing JSONL");
  requireEvidence(Array.isArray(files) && files.length > 0 && new Set(files).size === files.length, "invalid file list");
  const counts = Object.fromEntries(tapKeys.map(key => [key, 0]));
  const state = { active: null, last: null, wrapper: false, complete: 0, results: 0 };
  let index = 0;
  let priorTime = 0n;
  let runEnd = null;
  for (const [offset, line] of jsonl.trimEnd().split("\n").entries()) {
    const event = parseEvent(line);
    if (expected) {
      requireEvidence(Object.entries(expected).every(([key, value]) => event[key] === value)
        && Number.isInteger(event.pgid) && event.pgid > 0, "runner identity mismatch");
      if (event.kind === "file-end") requireEvidence(event.passed === true && event.signal === null, "unsuccessful file");
      if (event.kind === "run-end") requireEvidence(event.success === true, "unsuccessful test run");
    }
    requireEvidence(!runEnd && event?.sequence === offset + 1, `unexpected sequence at line ${offset + 1}`);
    requireEvidence(typeof event.monotonicNs === "string" && /^\d{1,25}$/.test(event.monotonicNs) &&
      BigInt(event.monotonicNs) >= priorTime && typeof event.utc === "string" &&
      Number.isFinite(Date.parse(event.utc)), `invalid clock at line ${offset + 1}`);
    priorTime = BigInt(event.monotonicNs);
    switch (event.kind) {
      case "file-start":
        requireEvidence(state.active === null && index < files.length && event.file === files[index], `unexpected file-start: ${event.file}`);
        Object.assign(state, { active: event.file, wrapper: false, complete: 0, results: 0 });
        break;
      case "file-end":
        requireEvidence(state.active !== null && event.file === state.active, `unexpected file-end: ${event.file}`);
        requireEvidence(state.complete === state.results, `case completion count does not match TAP reports for ${event.file}`);
        state.last = state.active;
        state.active = null;
        index++;
        break;
      case "case-complete":
        requireEvidence(state.active !== null && event.file === state.active, "case-complete outside active file");
        state.complete++;
        break;
      case "case-result":
        verifyCaseResult(event, state, counts);
        break;
      case "run-end":
        requireEvidence(state.active === null && index === files.length, "incomplete file list at run-end");
        runEnd = event;
        break;
      default:
        throw new Error(`invalid test events: unknown event kind ${event.kind}`);
    }
  }
  requireEvidence(runEnd !== null, "missing run-end");
  for (const key of tapKeys) {
    requireEvidence(counts[key] === tap?.[key] && counts[key] === runEnd.counts?.[key],
      `TAP ${key} mismatch: events=${counts[key]}, summary=${runEnd.counts?.[key]}, TAP=${tap?.[key]}`);
  }
  return counts;
}
