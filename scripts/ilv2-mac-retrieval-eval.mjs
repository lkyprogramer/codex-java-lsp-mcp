// MAC-10 model-free retrieval runner. Three phases, in this order:
//   1. plan: queries come from the agent-visible task alone (anchors, then identifiers in the prompt);
//   2. execute: every schedule slot runs its driver against a corpus clone, and every source range the
//      driver actually received is recorded with its bytes and hash;
//   3. score: only now is the private gold parsed. Required evidence is credited when a received range
//      covers it and the covered text hashes to the gold hash; a listed-but-unread file earns nothing.
// The budgeted-paired/v1 arms share all settings except id and arm.
// A uses rg/read. Before rg/read, B queries static symbols, C adds fast impact on the first
// candidate and D adds it only for a unique, complete exact source declaration. E first
// reads named configuration resources, then runs D under the same source budget and deadline.
// F also reads bounded windows at explicit incoming call sites before the ordinary Java queries.
// Source delivery stops before the first over-budget whole line or window. Match lines and
// repeated windows are charged; raw tool payload bytes are reported separately.
// Exit 0: every slot ran to completion and was scored; 1: a slot timed out, failed or is missing;
// 2: identity, precondition or environment error.
import { execFile, spawn } from "node:child_process";
import { mkdir, readFile, readdir, realpath, rm, writeFile, appendFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { cliOptions, contains, isMain, readJson, requireValue, runCli, sha256, writeJson } from "./ilv2-mac-contracts.mjs";
import { lineRange, readJsonl, verifyDataset } from "./ilv2-mac-eval-dataset.mjs";
import { isResourceSelector, readNamedResources } from "./ilv2-mac-named-resources.mjs";
import { callerWindowPlan, readCallerWindows } from "./ilv2-mac-caller-windows.mjs";

const execute = promisify(execFile);
export const REPORT_SCHEMA = "ilv2-mac10-retrieval-report/v1";
export const DRIVERS_SCHEMA = "ilv2-mac10-drivers/v1";
const PAIRED_DRIVER = "budgeted-paired/v1";
export const PLANNER_VERSION = "anchor-identifier/v2";
const CALLER_PLANNER = "anchor-identifier/v3";
export const MAX_TERMS = 6;
export const SLOT_STATUS = Object.freeze({ COMPLETE: "COMPLETE", TIMEOUT: "TIMEOUT", ERROR: "ERROR", MISSING: "MISSING" });
const WINDOW_DEFAULT = Object.freeze({ before: 20, after: 60, maxLines: 80 });
const canonical = value => JSON.stringify(value, (key, item) => item && typeof item === "object" && !Array.isArray(item)
  ? Object.fromEntries(Object.keys(item).sort().map(name => [name, item[name]])) : item);

/**
 * Phase 1. Deterministic in the agent-visible task; it has no access to gold by construction. Only the identifiers
 * the task marks (anchors, then backtick spans) are queried: prose, including the shared answer-format sentence, is
 * not mined, so a pure-symptom task plans nothing and its slot is reported with planTerms 0.
 */
export function planQueries(task, planner = PLANNER_VERSION) {
  const terms = [];
  const add = term => { if (term && !terms.includes(term) && terms.length < MAX_TERMS) terms.push(term); };
  for (const anchor of task.anchors ?? []) add(anchor);
  for (const match of String(task.prompt ?? "").matchAll(/`([^`\n]{2,64})`/g)) add(match[1].trim());
  const callerWindows = planner === CALLER_PLANNER ? callerWindowPlan(task.prompt, terms) : undefined;
  return { taskId: task.taskId, planner, terms, ...(callerWindows ? { callerWindows } : {}) };
}

async function corpusLines(corpusRoot, relativePath) {
  const file = path.resolve(corpusRoot, relativePath);
  requireValue(!path.isAbsolute(relativePath) && contains(corpusRoot, file), `read outside corpus: ${relativePath}`);
  const real = await realpath(file);
  requireValue(contains(await realpath(corpusRoot), real), `read escapes corpus: ${relativePath}`);
  return (await readFile(real, "utf8")).split("\n");
}
function sourceReceipt(path, startLine, endLine, text) {
  return { path, startLine, endLine, text, sha256: sha256(text), bytes: Buffer.byteLength(text) };
}
function received(relativePath, lines, startLine, endLine) {
  return sourceReceipt(relativePath, startLine, endLine, lines.slice(startLine - 1, endLine).join("\n"));
}
/** The one reader both arms share: a bounded line window of a corpus file, as received bytes. */
export async function readWindow(corpusRoot, relativePath, line, window = WINDOW_DEFAULT) {
  const lines = await corpusLines(corpusRoot, relativePath);
  const startLine = Math.max(1, Math.min(line, lines.length) - window.before);
  return received(relativePath, lines, startLine, Math.min(lines.length, startLine + window.maxLines - 1, line + window.after));
}
/** An exact span (a read-plan range), capped at maxLines like every other read. */
export async function readSpan(corpusRoot, relativePath, startLine, endLine, window = WINDOW_DEFAULT, { physicalEnd = false } = {}) {
  const lines = await corpusLines(corpusRoot, relativePath);
  const start = Math.max(1, Math.min(startLine, lines.length));
  // Impact ends at the last physical line. Dataset coordinates include the empty
  // element after a final LF, so translate before applying the same window cap.
  const end = physicalEnd && endLine === lines.length - 1 && lines.at(-1) === "" ? lines.length : endLine;
  return received(relativePath, lines, start, Math.min(lines.length, Math.max(start, end), start + window.maxLines - 1));
}

/** Phase 3, per slot. */
export function scoreSlot({ required, receipts, status }) {
  const credited = new Map();
  let wrongHash = 0;
  let partial = 0;
  let duplicates = 0;
  let bytes = 0;
  let firstCorrect = null;
  let allRequired = null;
  const seen = new Set();
  for (const receipt of receipts) {
    bytes += receipt.bytes;
    const key = `${receipt.path}\0${receipt.startLine}\0${receipt.endLine}\0${receipt.sha256}`;
    if (seen.has(key)) { duplicates += 1; continue; }
    seen.add(key);
    for (const [index, item] of required.entries()) {
      if (item.path !== receipt.path || receipt.endLine < item.startLine || receipt.startLine > item.endLine) continue;
      if (receipt.startLine > item.startLine || receipt.endLine < item.endLine) { partial += 1; continue; }
      const covered = lineRange(receipt.text, item.startLine - receipt.startLine + 1, item.endLine - receipt.startLine + 1);
      if (sha256(covered) !== item.sha256) { wrongHash += 1; continue; }
      if (credited.has(index)) continue;
      credited.set(index, receipt.ordinal);
      firstCorrect ??= { ordinal: receipt.ordinal, bytesThrough: bytes, elapsedMs: receipt.atMs };
      if (credited.size === required.length) allRequired = { ordinal: receipt.ordinal, bytesThrough: bytes, elapsedMs: receipt.atMs };
    }
  }
  return { status, required: required.length, credited: credited.size, recall: required.length ? credited.size / required.length : null,
    receipts: receipts.length, duplicates, wrongHash, partial, bytes, firstCorrect, allRequired };
}

/** nearest-rank: the ceil(p*n)-th smallest; n and max are always reported with it. */
export function nearestRank(values, p) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)];
}

export function aggregate(slots) {
  const byDriver = {};
  for (const slot of slots) {
    const row = byDriver[slot.driverId] ??= { planned: 0, emptyPlan: 0, status: {}, recallSum: 0, fullRecall: 0, firstCorrectMs: [], firstCorrectBytes: [], bytes: [], duplicates: 0, wrongHash: 0, partial: 0 };
    row.planned += 1;
    if (slot.planTerms === 0) row.emptyPlan += 1;
    row.status[slot.score.status] = (row.status[slot.score.status] ?? 0) + 1;
    // Every planned slot stays in the denominator: a missing, failed or timed-out slot keeps what it received (often nothing).
    row.recallSum += slot.score.recall ?? 0;
    if (slot.score.required && slot.score.credited === slot.score.required) row.fullRecall += 1;
    if (slot.score.firstCorrect) { row.firstCorrectMs.push(slot.score.firstCorrect.elapsedMs); row.firstCorrectBytes.push(slot.score.firstCorrect.bytesThrough); }
    row.bytes.push(slot.score.bytes);
    row.duplicates += slot.score.duplicates; row.wrongHash += slot.score.wrongHash; row.partial += slot.score.partial;
  }
  return Object.fromEntries(Object.entries(byDriver).map(([driverId, row]) => [driverId, {
    planned: row.planned, emptyPlanSlots: row.emptyPlan, status: row.status, meanRecall: row.recallSum / row.planned, fullRecallSlots: row.fullRecall,
    firstCorrect: { n: row.firstCorrectMs.length, p50Ms: nearestRank(row.firstCorrectMs, 0.5), p95Ms: nearestRank(row.firstCorrectMs, 0.95), maxMs: row.firstCorrectMs.length ? Math.max(...row.firstCorrectMs) : null,
      p50Bytes: nearestRank(row.firstCorrectBytes, 0.5) },
    receivedBytes: { p50: nearestRank(row.bytes, 0.5), p95: nearestRank(row.bytes, 0.95), max: row.bytes.length ? Math.max(...row.bytes) : null },
    duplicates: row.duplicates, wrongHash: row.wrongHash, partial: row.partial }]));
}

function run(binary, args, { cwd, timeoutMs, signal }) {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, { cwd, stdio: ["ignore", "pipe", "pipe"], signal });
    const out = [];
    let bytes = 0;
    child.stdout.on("data", chunk => { bytes += chunk.length; if (bytes <= 8 * 1024 * 1024) out.push(chunk); });
    child.stderr.resume();
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.once("error", error => { clearTimeout(timer); reject(error); });
    child.once("close", code => { clearTimeout(timer); resolve({ code, stdout: Buffer.concat(out).toString("utf8"), bytes }); });
  });
}

/** native-rg/v1: fixed-string word matches over Java/XML, files ranked by hit count, a window at the first hit. */
export function nativeRgDriver(config) {
  requireValue(path.isAbsolute(config.rg ?? ""), "native-rg/v1 needs an absolute rg binary");
  const window = { ...WINDOW_DEFAULT, ...config.window };
  const filesPerTerm = config.filesPerTerm ?? 3;
  return {
    async identity() {
      const version = await execute(config.rg, ["--version"]);
      return { kind: "native-rg/v1", rg: config.rg, rgSha256: sha256(await readFile(config.rg)), version: version.stdout.split("\n")[0], filesPerTerm, window };
    },
    async open(corpusRoot) {
      return {
        async query(term, { remainingMs, signal, delivery }) {
          const result = await run(config.rg, ["--no-config", "--line-number", "--fixed-strings", "--word-regexp", "--sort", "path", "--max-count", "50",
            "--glob", "*.java", "--glob", "*.xml", "--", term, "."], { cwd: corpusRoot, timeoutMs: Math.max(1, remainingMs()), signal });
          delivery?.payload("rg", result.bytes);
          requireValue(result.code === 0 || result.code === 1, `rg failed with exit ${result.code}`);
          if (delivery) requireValue(Buffer.byteLength(result.stdout) === result.bytes, "rg output exceeded the capture limit");
          const hits = new Map();
          for (const line of result.stdout.split("\n").filter(Boolean)) {
            const match = /^\.\/(.+?):(\d+):/.exec(line);
            if (!match) continue;
            const location = Number(match[2]);
            if (delivery && !delivery.source("rg", sourceReceipt(match[1], location, location, line.slice(match[0].length)))) break;
            const row = hits.get(match[1]) ?? { count: 0, first: location };
            row.count += 1;
            hits.set(match[1], row);
          }
          const files = [...hits].sort((a, b) => b[1].count - a[1].count || a[0].localeCompare(b[0])).slice(0, filesPerTerm);
          const receipts = [];
          for (const [file, row] of files) {
            if (delivery?.stopped()) break;
            const source = await readWindow(corpusRoot, file, row.first, window);
            if (delivery) delivery.source("read", source);
            else receipts.push(source);
          }
          return { payloadBytes: result.bytes, receipts };
        },
        async close() {}
      };
    }
  };
}

async function distDigest(distRoot) {
  const files = [];
  async function walk(directory, relative = "") {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const name = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) await walk(path.join(directory, entry.name), name);
      else if (/\.js$/.test(name) && !/\.test\.js$/.test(name)) files.push(name);
    }
  }
  await walk(distRoot);
  files.sort();
  const rows = [];
  for (const file of files) rows.push(`${file}\0${sha256(await readFile(path.join(distRoot, file)))}`);
  return { files: files.length, sha256: sha256(rows.join("\n")) };
}

export function hasExactImpactAnchor(result) {
  return result.indexView?.state === "FRESH" && result.scopeState === "READY" && result.exact === "match"
    && result.truncated === false && result.selectionLimited === false && result.candidates?.length === 1
    && result.candidates[0].binding === "source-declaration" && result.candidates[0].matchedBy.includes("exact");
}

/** product-mcp/v1: per term, the candidate's java_symbol static query (a window at each declaration), then
 *  java_impact at the first declaration with the shared reader on every read-plan span. A read-plan entry
 *  without spans, or a span never read, is not received source. */
export function productMcpDriver(config) {
  requireValue(path.isAbsolute(config.serverJs ?? ""), "product-mcp/v1 needs an absolute dist/server.js");
  const window = { ...WINDOW_DEFAULT, ...config.window };
  const limit = config.limit ?? 3;
  const impactPerTerm = config.impactPerTerm ?? 1;
  const readyTimeoutMs = config.readyTimeoutMs ?? 900000;
  return {
    async identity() {
      const dist = path.dirname(config.serverJs);
      const stamp = await readFile(path.join(dist, "build-stamp.json"));
      return { kind: "product-mcp/v1", serverJs: config.serverJs, buildStampSha256: sha256(stamp), gitSha: JSON.parse(stamp).gitSha, dist: await distDigest(dist), limit, impactPerTerm, window };
    },
    async open(corpusRoot, { workDir, signal }) {
      const { pinnedCorpus, startOwnerDaemon } = await import("./owner-daemon.mjs");
      const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
      const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");
      const env = { PATH: `/opt/homebrew/bin:${process.env.PATH ?? "/usr/bin:/bin"}`, TMPDIR: workDir,
        ...(config.kind === PAIRED_DRIVER ? { JAVA_LSP_TELEMETRY: "0" } : {}) };
      const owner = await startOwnerDaemon({ serverJs: config.serverJs, cacheRoot: path.join(workDir, "cache"), env, projects: pinnedCorpus(corpusRoot), ephemeralCache: false });
      let client;
      try {
        client = new Client({ name: "ilv2-mac10-retrieval", version: "1.0.0" });
        await client.connect(new StdioClientTransport({ command: process.execPath, args: [config.serverJs], cwd: corpusRoot, env: owner.relayEnv, stderr: "ignore" }));
        const call = async (name, args, timeoutMs, { onPayload, callSignal = signal } = {}) => {
          const result = await client.callTool({ name, arguments: args }, undefined, { timeout: Math.max(1, Math.ceil(timeoutMs)), signal: callSignal });
          const text = result.content?.map(part => part.text).join("\n") ?? "";
          const bytes = Buffer.byteLength(text);
          onPayload?.(bytes);
          requireValue(!result.isError, `${name} failed: ${text.slice(0, 300)}`);
          return { value: JSON.parse(text), bytes };
        };
        // The index must be FRESH for this corpus before any slot is timed.
        const started = performance.now();
        for (;;) {
          signal?.throwIfAborted();
          const status = (await call("java_status", { repoRoot: corpusRoot }, 60000)).value;
          if (status.indexView?.state === "FRESH") break;
          requireValue(performance.now() - started < readyTimeoutMs, `product index not FRESH within ${readyTimeoutMs} ms (state ${status.indexView?.state})`);
          await new Promise(resolve => setTimeout(resolve, 1000));
        }
        const readyMs = performance.now() - started;
        return {
          readyMs,
          async query(term, { remainingMs, delivery, signal: callSignal, impactPolicy = "always" }) {
            const receipts = [];
            const toolOptions = stage => ({ callSignal, onPayload: bytes => delivery?.payload(stage, bytes) });
            const response = await call("java_symbol", { repoRoot: corpusRoot, operation: "query", query: term, limit, preview: "none" }, remainingMs(), toolOptions("symbol"));
            let payloadBytes = response.bytes;
            const candidates = response.value.candidates ?? [];
            if (delivery) {
              const { indexView, scopeState } = response.value;
              const coverage = indexView?.state !== "FRESH" ? indexView?.state ?? "UNKNOWN_INDEX_STATE" : scopeState;
              if (coverage !== "READY") delivery.fallback("symbol", coverage ?? "UNKNOWN_SCOPE_STATE");
              else if (!candidates.length) delivery.fallback("symbol", "NO_CANDIDATES");
            }
            for (const candidate of candidates) {
              if (delivery?.stopped()) break;
              const located = candidate.evidenceRange ?? { relativePath: candidate.declaration.relativePath, startLine: candidate.declaration.selection.line };
              const source = await readWindow(corpusRoot, located.relativePath, located.startLine, window);
              if (delivery) delivery.source("symbol", source);
              else receipts.push(source);
            }
            if (impactPolicy === "always" || (impactPolicy === "exact" && hasExactImpactAnchor(response.value))) {
              payloadBytes += await readImpact({ call, corpusRoot, window, receipts }, candidates.slice(0, impactPerTerm), { remainingMs, delivery, toolOptions });
            } else if (impactPolicy === "exact" && candidates.length && !delivery.stopped()) {
              delivery.fallback("impact", "NO_EXACT_ANCHOR");
            }
            return { payloadBytes, receipts };
          },
          async close() {
            try { await client.close(); } finally { await owner.stop(); }
          }
        };
      } catch (error) {
        try { await client?.close(); } finally { await owner.stop(); }
        throw error;
      }
    }
  };
}

async function readImpact({ call, corpusRoot, window, receipts }, candidates, { remainingMs, delivery, toolOptions }) {
  let payloadBytes = 0;
  for (const candidate of candidates) {
    if (remainingMs() <= 0 || delivery?.stopped()) break;
    const { relativePath, selection } = candidate.declaration;
    const impact = await call("java_impact", { repoRoot: corpusRoot, file: relativePath, line: selection.line, column: selection.column,
      mode: "balanced", semanticPolicy: "fast", verbosity: "compact", deadlineMs: Math.max(1, Math.min(15000, Math.floor(remainingMs()))) }, remainingMs(), toolOptions("impact"));
    payloadBytes += impact.bytes;
    if (delivery && impact.value.indexView?.state !== "FRESH") {
      delivery.fallback("impact", impact.value.indexView?.state ?? "UNKNOWN_INDEX_STATE");
    } else if (delivery && !impact.value.contexts?.length) {
      delivery.fallback("impact", impact.value.status === "PLAN" ? "NO_CONTEXTS" : impact.value.status ?? "NO_CONTEXTS");
    }
    for (const context of impact.value.contexts ?? []) {
      if (delivery?.stopped()) break;
      for (const span of context.spans ?? []) {
        if (delivery?.stopped()) break;
        const source = await readSpan(corpusRoot, context.path, span.s, span.e, window, { physicalEnd: true });
        if (delivery) delivery.source("impact", source);
        else receipts.push(source);
      }
    }
  }
  return payloadBytes;
}

function budgetedPairedDriver(config) {
  const native = nativeRgDriver(config);
  const product = config.arm === "A" ? null : productMcpDriver(config);
  const impactPolicy = { B: "never", C: "always", D: "exact", E: "exact", F: "exact" }[config.arm];
  return {
    async identity() {
      return { kind: PAIRED_DRIVER, arm: config.arm, sourceBudgetBytes: config.sourceBudgetBytes, native: await native.identity(),
        ...(product ? { product: await product.identity() } : {}) };
    },
    async open(corpusRoot, options) {
      const rg = await native.open(corpusRoot);
      let mcp;
      let setupError;
      try { mcp = await product?.open(corpusRoot, options); } catch (error) { setupError = error; }
      return {
        readyMs: mcp?.readyMs,
        setupError: setupError ? String(setupError?.message ?? setupError).slice(0, 500) : null,
        sourceBudgetBytes: config.sourceBudgetBytes,
        queryResources: config.arm === "E" || config.arm === "F" ? async (selectors, terms, options) => {
          try {
            await readNamedResources({ ...options, selectors, terms, corpusRoot, rg: config.rg, run, sourceReceipt,
              maxLines: config.window?.maxLines ?? WINDOW_DEFAULT.maxLines });
          } catch (error) {
            if (options.signal.aborted) throw error;
            // Keep the path lookup failure visible while allowing the ordinary D queries to deliver evidence.
            options.delivery.fallback("file-list", "TOOL_ERROR", error);
          }
        } : undefined,
        queryCallers: config.arm === "F" ? (plan, options) => readCallerWindows({
          ...options, corpusRoot, plan, rg: config.rg, run, window: { ...WINDOW_DEFAULT, ...config.window }, readSpan, sourceReceipt
        }) : undefined,
        async query(term, queryOptions) {
          if (!product) return rg.query(term, queryOptions);
          // Exercise the additional tool before spending the common source budget on
          // native windows. Preserve native evidence even when the MCP request fails.
          try {
            if (setupError) throw setupError;
            await mcp.query(term, { ...queryOptions, impactPolicy });
          } catch (error) {
            queryOptions.delivery.fallback("mcp", "TOOL_ERROR", error);
          }
          if (!queryOptions.delivery.stopped()) await rg.query(term, queryOptions);
        },
        async close() {
          try { await mcp?.close(); } finally { await rg.close(); }
        }
      };
    }
  };
}

export const DRIVER_KINDS = Object.freeze({
  "native-rg/v1": nativeRgDriver, "product-mcp/v1": productMcpDriver, [PAIRED_DRIVER]: budgetedPairedDriver
});

function validatePairedSchedule(configs, schedule) {
  if (!configs.some(config => config.kind === PAIRED_DRIVER)) return;
  const comparable = ({ arm, id, ...config }) => canonical(config);
  const arms = configs.map(config => config.arm).sort().join(",");
  requireValue(["A,B,C", "A,B,C,D", "A,B,C,D,E", "A,B,C,D,E,F", "D,E", "E,F"].includes(arms)
      && configs.every(config => config.kind === PAIRED_DRIVER && comparable(config) === comparable(configs[0]))
      && new Set(configs.map(config => config.id)).size === configs.length,
    "budgeted paired evaluation requires A, B and C (optionally followed by D, E and F) or a D/E or E/F pair, with identical driver settings");
  const { sourceBudgetBytes } = configs[0];
  requireValue(Number.isSafeInteger(sourceBudgetBytes) && sourceBudgetBytes > 0, "sourceBudgetBytes must be a positive safe integer");
  const pairs = new Map();
  for (const slot of schedule) {
    const key = canonical([slot.corpusId, slot.taskId, slot.repeat]);
    const pair = pairs.get(key) ?? { deadlineMs: slot.deadlineMs, ids: new Set() };
    requireValue(!pair.ids.has(slot.driverId) && pair.deadlineMs === slot.deadlineMs && slot.deadlineMs <= 2147483647, "paired slots must share a deadline and have one slot per arm");
    pair.ids.add(slot.driverId);
    pairs.set(key, pair);
  }
  requireValue([...pairs.values()].every(pair => pair.ids.size === configs.length), "every paired task and repeat requires all configured arms");
}

export async function runBudgetedSlot({ slot, plan, session, signal }) {
  const started = performance.now();
  const remainingMs = () => slot.deadlineMs - (performance.now() - started);
  const deadline = AbortSignal.timeout(slot.deadlineMs);
  const callSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const receipts = [];
  const fallbacks = [];
  const payloadByStage = {};
  const responsesByStage = {};
  let sourceBytes = 0;
  let budgetBlocked = null;
  let status = SLOT_STATUS.COMPLETE;
  let error = null;
  const steps = plan.terms.map(term => ({ term, query: options => session.query(term, options) }));
  if (plan.callerWindows && session.queryCallers) {
    const memberNames = plan.callerWindows.members.map(({ owner, method }) => `${owner}#${method}`);
    steps.unshift({ term: memberNames.join(", "), query: options => session.queryCallers(plan.callerWindows, options) });
  }
  const selectors = session.queryResources ? plan.terms.filter(isResourceSelector) : [];
  if (selectors.length) {
    steps.unshift({ term: selectors.join(", "), query: options => session.queryResources(selectors, plan.terms, options) });
  }
  for (const { term, query } of steps) {
    if (budgetBlocked || callSignal.aborted || remainingMs() <= 0) break;
    const delivery = {
      remainingBytes: () => session.sourceBudgetBytes - sourceBytes,
      stopped: () => Boolean(budgetBlocked || callSignal.aborted || remainingMs() <= 0),
      payload(stage, bytes) {
        payloadByStage[stage] = (payloadByStage[stage] ?? 0) + bytes;
        responsesByStage[stage] = (responsesByStage[stage] ?? 0) + 1;
      },
      fallback(stage, reason, toolError) {
        fallbacks.push({ term, stage, reason });
        if (toolError !== undefined) {
          status = SLOT_STATUS.ERROR;
          error ??= String(toolError?.message ?? toolError).slice(0, 300);
        }
      },
      source(stage, receipt) {
        const atMs = performance.now() - started;
        if (budgetBlocked || callSignal.aborted || atMs >= slot.deadlineMs) return false;
        if (receipt.bytes > session.sourceBudgetBytes - sourceBytes) {
          budgetBlocked = { term, stage, bytes: receipt.bytes, remainingBytes: session.sourceBudgetBytes - sourceBytes };
          return false;
        }
        sourceBytes += receipt.bytes;
        receipts.push({ ...receipt, ordinal: receipts.length + 1, term, stage, atMs });
        return true;
      }
    };
    try {
      await query({ remainingMs, signal: callSignal, delivery });
    } catch (caught) {
      error = String(caught?.message ?? caught).slice(0, 300);
      status = SLOT_STATUS.ERROR;
      break;
    }
  }
  if (deadline.aborted || remainingMs() <= 0) status = SLOT_STATUS.TIMEOUT;
  else if (signal?.aborted) {
    status = SLOT_STATUS.ERROR;
    error = String(signal.reason?.message ?? "aborted").slice(0, 300);
  }
  return { slotId: slot.slotId, status, error, elapsedMs: performance.now() - started,
    payloadBytes: Object.values(payloadByStage).reduce((sum, bytes) => sum + bytes, 0), receipts,
    budget: { limitBytes: session.sourceBudgetBytes, receivedBytes: sourceBytes, blocked: budgetBlocked }, payloadByStage, responsesByStage, fallbacks };
}

/** One slot: the plan's terms in order until done or the deadline; receipts after the deadline are not credited. */
export async function runSlot({ slot, plan, session, signal }) {
  const started = performance.now();
  const remainingMs = () => slot.deadlineMs - (performance.now() - started);
  const receipts = [];
  let payloadBytes = 0;
  let status = SLOT_STATUS.COMPLETE;
  let error = null;
  for (const term of plan.terms) {
    if (remainingMs() <= 0) { status = SLOT_STATUS.TIMEOUT; break; }
    let result;
    try {
      result = await Promise.race([session.query(term, { remainingMs, signal }),
        new Promise(resolve => setTimeout(() => resolve(null), Math.max(1, remainingMs())).unref?.())]);
    } catch (caught) { status = SLOT_STATUS.ERROR; error = String(caught?.message ?? caught).slice(0, 300); break; }
    if (result === null || remainingMs() < 0) { status = SLOT_STATUS.TIMEOUT; break; }
    payloadBytes += result.payloadBytes;
    const atMs = performance.now() - started;
    for (const receipt of result.receipts) receipts.push({ ordinal: receipts.length + 1, term, atMs, ...receipt });
  }
  return { slotId: slot.slotId, status, error, elapsedMs: performance.now() - started, payloadBytes, receipts };
}

/** Materialize a corpus: an APFS clone of the frozen tree (no .git) plus the repair pre-state overlays, minus the hidden tests, each checked by hash. */
export async function materializeCorpus({ record, corpus, oraclesRoot, target, signal }) {
  await mkdir(path.dirname(target), { recursive: true });
  const entries = (await readdir(record.repoRoot)).filter(name => name !== ".git");
  await mkdir(target);
  for (const name of entries) await execute("/bin/cp", ["-c", "-R", path.join(record.repoRoot, name), path.join(target, name)], { signal });
  const overlaid = new Set();
  for (const overlay of corpus.overlays) {
    const text = await readFile(path.join(oraclesRoot, overlay.taskId, "pre-state.java"), "utf8");
    requireValue(sha256(text) === overlay.preStateSha256, `overlay ${overlay.taskId} changed`);
    await writeFile(path.join(target, overlay.path), text);
    overlaid.add(overlay.path);
  }
  // Tests that assert a repair's fixed behaviour are not part of any corpus an agent or driver sees.
  for (const file of corpus.hidden ?? []) {
    requireValue(!overlaid.has(file.path), `hidden test ${file.path} is also an overlay`);
    requireValue(sha256(await readFile(path.join(target, file.path))) === file.sha256, `hidden test ${file.path} differs from the frozen input`);
    await rm(path.join(target, file.path));
  }
  for (const file of corpus.evidenceFiles) {
    if (overlaid.has(file.path)) continue;
    requireValue(sha256(await readFile(path.join(target, file.path))) === file.sha256, `corpus file ${file.path} differs from the frozen input`);
  }
  return target;
}

export async function runRetrieval({ datasetFile, tasksFile, goldFile, scheduleFile, driversFile, inputsFile, out, driverKinds = DRIVER_KINDS, signal }) {
  const { root, manifest } = await verifyDataset(datasetFile);
  const tasksBytes = await readFile(tasksFile);
  const split = ["dev", "holdout"].find(name => manifest.parts[`tasks-${name}`].sha256 === sha256(tasksBytes));
  requireValue(split, "tasks file is not a part of this dataset");
  // Gold is hashed here for identity and parsed only in phase 3.
  const goldBytes = await readFile(goldFile);
  requireValue(manifest.parts[`gold-${split}`].sha256 === sha256(goldBytes), `gold file is not this dataset's ${split} gold`);
  const scheduleBytes = await readFile(scheduleFile);
  const driversBytes = await readFile(driversFile);
  const driversConfig = JSON.parse(driversBytes);
  requireValue(driversConfig.schema === DRIVERS_SCHEMA && Array.isArray(driversConfig.drivers), "drivers file schema required");
  const tasks = new Map(tasksBytes.toString("utf8").split("\n").filter(Boolean).map(line => JSON.parse(line)).map(task => [task.taskId, task]));
  const schedule = scheduleBytes.toString("utf8").split("\n").filter(Boolean).map(line => JSON.parse(line));
  requireValue(schedule.length > 0 && new Set(schedule.map(slot => slot.slotId)).size === schedule.length, "schedule needs unique slots");
  validatePairedSchedule(driversConfig.drivers, schedule);
  const drivers = new Map(driversConfig.drivers.map(config => {
    requireValue(driverKinds[config.kind], `unknown driver kind ${config.kind}`);
    return [config.id, { config, driver: driverKinds[config.kind](config) }];
  }));
  for (const slot of schedule) {
    requireValue(tasks.has(slot.taskId), `schedule slot ${slot.slotId}: task not in this split`);
    requireValue(drivers.has(slot.driverId), `schedule slot ${slot.slotId}: unknown driver`);
    requireValue(tasks.get(slot.taskId).corpusId === slot.corpusId && Number.isInteger(slot.deadlineMs) && slot.deadlineMs > 0, `schedule slot ${slot.slotId}: corpus or deadline mismatch`);
  }
  await mkdir(out);
  const planner = driversConfig.drivers.some(config => config.kind === PAIRED_DRIVER && config.arm === "F") ? CALLER_PLANNER : PLANNER_VERSION;
  const plans = new Map([...tasks.values()].map(task => [task.taskId, planQueries(task, planner)]));
  const planText = [...plans.values()].map(plan => JSON.stringify(plan)).join("\n") + "\n";
  await writeFile(path.join(out, "query-plan.jsonl"), planText);
  const driverIdentities = {};
  for (const [id, { driver }] of drivers) driverIdentities[id] = await driver.identity();
  const identity = { datasetId: manifest.datasetId, datasetDigest: manifest.datasetDigest, split, tasksSha256: sha256(tasksBytes), goldSha256: sha256(goldBytes),
    scheduleSha256: sha256(scheduleBytes), driversSha256: sha256(driversBytes), driverIdentities, planSha256: sha256(planText), planner };
  await writeJson(path.join(out, "identity.json"), identity);
  // Phase 2.
  const corpusManifest = await readJson(path.join(root, manifest.parts.corpus.file));
  const inputs = new Map((await readJson(inputsFile)).map(record => [record.name, record]));
  const results = new Map();
  const sessions = {};
  const callsFile = path.join(out, "calls.jsonl");
  await writeFile(callsFile, "");
  for (const corpusId of [...new Set(schedule.map(slot => slot.corpusId))]) {
    const record = inputs.get(corpusId);
    const corpus = corpusManifest.corpora.find(row => row.corpusId === corpusId);
    requireValue(record && corpus && record.head === corpus.head && record.manifestSha256 === corpus.inputManifestSha256, `corpus ${corpusId} does not match its frozen input`);
    const corpusRoot = await materializeCorpus({ record, corpus, oraclesRoot: path.join(root, "private/oracles"), target: path.join(out, "corpora", corpusId), signal });
    const slots = schedule.filter(slot => slot.corpusId === corpusId);
    for (const driverId of [...new Set(slots.map(slot => slot.driverId))]) {
      const workDir = path.join(out, "drivers", `${corpusId}-${driverId}`);
      await mkdir(workDir, { recursive: true });
      let session;
      try {
        session = await drivers.get(driverId).driver.open(corpusRoot, { workDir, signal });
        sessions[`${corpusId}/${driverId}`] = { readyMs: session.readyMs ?? null, error: session.setupError ?? null };
      } catch (error) {
        sessions[`${corpusId}/${driverId}`] = { readyMs: null, error: String(error?.message ?? error).slice(0, 500) };
      }
      try {
        for (const slot of slots.filter(item => item.driverId === driverId)) {
          signal?.throwIfAborted();
          const result = session
            ? await (session.sourceBudgetBytes === undefined ? runSlot : runBudgetedSlot)({ slot, plan: plans.get(slot.taskId), session, signal })
            : { slotId: slot.slotId, status: SLOT_STATUS.ERROR, error: `driver did not open: ${sessions[`${corpusId}/${driverId}`].error}`, elapsedMs: 0, payloadBytes: 0, receipts: [] };
          results.set(slot.slotId, result);
          await appendFile(callsFile, `${JSON.stringify(result)}\n`);
        }
      } finally { await session?.close(); }
    }
  }
  // Phase 3.
  const gold = new Map(goldBytes.toString("utf8").split("\n").filter(Boolean).map(line => JSON.parse(line)).map(row => [row.taskId, row]));
  const scored = schedule.map(slot => {
    const result = results.get(slot.slotId);
    const required = gold.get(slot.taskId)?.requiredEvidence ?? [];
    return { slotId: slot.slotId, taskId: slot.taskId, corpusId: slot.corpusId, driverId: slot.driverId, repeat: slot.repeat, planTerms: plans.get(slot.taskId).terms.length,
      elapsedMs: result?.elapsedMs ?? null, payloadBytes: result?.payloadBytes ?? 0, error: result?.error ?? null,
      ...(result?.budget ? { budget: result.budget, payloadByStage: result.payloadByStage, responsesByStage: result.responsesByStage, fallbacks: result.fallbacks } : {}),
      score: scoreSlot({ required, receipts: result?.receipts ?? [], status: result?.status ?? SLOT_STATUS.MISSING }) };
  });
  const complete = scored.every(slot => slot.score.status === SLOT_STATUS.COMPLETE);
  const report = { schema: REPORT_SCHEMA, identity, status: complete ? "MEASURED" : "INCOMPLETE", sessions, byDriver: aggregate(scored), slots: scored,
    notClaimed: "Retrieval recall only: no answer, no repair and no agent success is measured here." };
  await writeJson(path.join(out, "report.json"), report);
  return report;
}

async function main(args, { signal }) {
  const options = cliOptions(args, ["--dataset", "--tasks", "--gold", "--schedule", "--drivers", "--inputs", "--out"]);
  for (const name of ["dataset", "tasks", "gold", "schedule", "drivers", "inputs", "out"]) requireValue(options[name], `--${name} is required`);
  const report = await runRetrieval({ datasetFile: path.resolve(options.dataset), tasksFile: path.resolve(options.tasks), goldFile: path.resolve(options.gold),
    scheduleFile: path.resolve(options.schedule), driversFile: path.resolve(options.drivers), inputsFile: path.resolve(options.inputs), out: path.resolve(options.out), signal });
  console.log(JSON.stringify({ status: report.status, identity: { datasetDigest: report.identity.datasetDigest, scheduleSha256: report.identity.scheduleSha256 }, byDriver: report.byDriver }, null, 2));
  process.exitCode = report.status === "MEASURED" ? 0 : 1;
}

if (isMain(import.meta.url)) runCli(context => main(process.argv.slice(2), context));
