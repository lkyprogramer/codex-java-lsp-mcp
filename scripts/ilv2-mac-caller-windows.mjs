// Offline caller discovery. Textual co-occurrence can locate a source window,
// but never proves the receiver's type or a particular overload.
import path from "node:path";
import { isResourceSelector } from "./ilv2-mac-named-resources.mjs";

const MAX_FILES = 128;
const MAX_POSITIONS = 8;
const MAX_WINDOWS = 8;
const CONTEXT_LINES = 20;
const JAVA_ID = String.raw`[\p{L}\p{Nl}\p{Sc}\p{Pc}][\p{L}\p{Nl}\p{Sc}\p{Pc}\p{Nd}\p{Mn}\p{Mc}\p{Cf}]*`;
const TYPE_PATH = `${JAVA_ID}(?:\\.${JAVA_ID})*`;
const EXPLICIT_MEMBER = new RegExp(`^(${TYPE_PATH})#(${JAVA_ID})(?:\\([^()]*\\))?$`, "u");
const DOTTED_MEMBER = new RegExp(`^(${TYPE_PATH})\\.(${JAVA_ID})$`, "u");

function memberSelector(term) {
  if (typeof term !== "string" || isResourceSelector(term) || /\.java$/u.test(term)) return;
  const explicit = EXPLICIT_MEMBER.exec(term);
  if (explicit) return { owner: explicit[1], method: explicit[2] };
  const dotted = DOTTED_MEMBER.exec(term);
  // The dotted spelling is shorthand only when casing distinguishes a type
  // from a camel-case member. Use # for uncased names or uppercase methods.
  if (!dotted || !/^\p{Lu}/u.test(dotted[1].split(".").at(-1)) || !/^\p{Ll}/u.test(dotted[2])) return;
  return { owner: dotted[1], method: dotted[2] };
}

export function callerWindowPlan(prompt, terms) {
  if (typeof prompt !== "string") return;
  const prose = prompt.replace(/```[\s\S]*?```|`[^`\n]*`/gu, " ");
  const incoming = /\b(?:callers?|call\s*sites?|calls\s+to|who\s+(?:calls?|invokes?)|where\b[^?.\n]{0,120}\b(?:called|invoked)|incoming\s+calls?)\b|谁(?:在)?调用|被(?:谁|哪些[^，。]*?)调用|调用(?:方|者|点|位置)|调用入口/iu;
  const callerSubject = /\bwhich\s+(?:methods?|classes?|functions?|components?|services?|controllers?|files?)\s+(?:(?:directly|actually)\s+)?(?:calls?|invokes?)\b/iu;
  const outgoing = /\b(?:outgoing\s+calls?|callees?|(?:what|which(?:\s+\w+){1,4})\s+does\b[^?!\n]{0,120}\b(?:call|invoke))\b|调用了哪些|所调用的下游|下游(?:调用|方法)|主动调用/iu;
  const examples = /\b(?:documentation|docs?|readme|javadoc)\s+examples?\b|\b(?:examples?|snippets?)\s+(?:in|from)\s+(?:the\s+)?(?:docs?|documentation|readme|javadoc)\b|文档(?:示例|里的例子)/iu;
  if ((!incoming.test(prose) && !callerSubject.test(prose)) || outgoing.test(prose) || examples.test(prose)) return;
  const members = new Map();
  for (const term of terms) {
    const member = memberSelector(term);
    if (member) members.set(`${member.owner}#${member.method}`, member);
  }
  if (!members.size) return;
  const production = /\b(?:production\s+(?:code|sources?)|main\s+(?:\(non[- ]test\)\s+)?(?:code|sources?|only)|src\/main(?:\/java)?|only\s+non[- ]test\s+sources?)\b|生产(?:代码|源码|范围)|主源码/iu;
  const includesTests = /\b(?:(?:includ(?:e|ing)|search|check|cover|across)\s+(?:all\s+)?tests?|(?:main|production)(?:\s+(?:code|sources?))?\s+and\s+(?:all\s+)?tests?)\b|包括(?:所有)?测试|(?:主源码|生产代码)和测试/iu;
  return { members: [...members.values()], mainOnly: production.test(prompt) && !includesTests.test(prompt) };
}

function groupedMethods(plan) {
  const groups = new Map();
  for (const { owner, method } of plan.members) {
    // Use source spelling: dots qualify a type, but a dollar sign can be part of its name.
    const simpleName = owner.split(".").at(-1);
    const methods = groups.get(simpleName) ?? new Set();
    methods.add(method);
    groups.set(simpleName, methods);
  }
  return groups;
}

function relativeJavaPath(value) {
  const relative = value.startsWith("./") ? value.slice(2) : value;
  if (!relative.endsWith(".java") || relative.includes("\ufffd")
    || relative.split("/").some(part => !part || part === "." || part === "..") || path.isAbsolute(relative)) return;
  return relative;
}

async function rgMetadata(stage, args, context) {
  if (context.stopped()) return;
  const { corpusRoot, rg, run, delivery, remainingMs, signal } = context;
  let result;
  try {
    result = await run(rg, ["--no-config", ...args], {
      cwd: corpusRoot, timeoutMs: Math.max(1, Math.floor(remainingMs())), signal
    });
  } catch (error) {
    if (!context.stopped()) delivery.fallback(stage, "CALLER_RG_FAILED", error);
    return;
  }
  delivery.payload(stage, result.bytes);
  if (context.stopped()) return;
  if (result.code !== 0 && result.code !== 1) {
    delivery.fallback(stage, "CALLER_RG_FAILED", new Error(`rg exited with ${result.code}`));
    return;
  }
  if (Buffer.byteLength(result.stdout) !== result.bytes || (result.code === 1 && result.bytes > 0)) {
    delivery.fallback(stage, "CALLER_METADATA_TRUNCATED");
    return;
  }
  return result.stdout;
}

async function callerFiles(owner, mainOnly, context) {
  const stage = "caller-files";
  // A type filter honors ignore files. A positive --glob overrides them.
  // Custom types match basenames, so main-source membership is checked on paths.
  const stdout = await rgMetadata(stage, ["--files-with-matches", "--fixed-strings", "--word-regexp", "--null",
    "--type-add", "callerjava:*.java", "--type", "callerjava", "--", owner, "."], context);
  if (!stdout) return;
  if (!stdout.endsWith("\0")) return context.delivery.fallback(stage, "CALLER_METADATA_TRUNCATED");
  const listed = stdout.slice(0, -1).split("\0").map(relativeJavaPath);
  if (listed.some(relative => !relative)) {
    return context.delivery.fallback(stage, "CALLER_METADATA_INVALID");
  }
  const files = [...new Set(listed)].filter(relative => !mainOnly || /(?:^|\/)src\/main\/java\//u.test(relative)).sort();
  if (files.length > MAX_FILES) context.delivery.fallback(stage, "CALLER_FILE_LIMIT");
  return files.slice(0, MAX_FILES);
}

async function callerPositions(files, methods, context) {
  const stage = "caller-lines";
  const pattern = `[.][[:blank:]]*(?:${[...methods].map(method => method.replaceAll("$", "\\$")).join("|")})[[:blank:]]*[(]`;
  // -o + empty replacement keeps the path and line number without delivering
  // unbudgeted source. The ninth matching line distinguishes a capped file.
  const stdout = await rgMetadata(stage, ["--line-number", "--with-filename", "--no-heading", "--color", "never",
    "--null", "--only-matching", "--replace", "", "--max-count", String(MAX_POSITIONS + 1),
    "--regexp", pattern, "--", ...files], context);
  if (!stdout) return;
  const positions = new Map(files.map(file => [file, new Set()]));
  const record = /([^\0]+)\0([1-9][0-9]*):\n/uy;
  while (record.lastIndex < stdout.length) {
    const match = record.exec(stdout);
    const relative = match && relativeJavaPath(match[1]);
    const lines = positions.get(relative);
    const line = Number(match?.[2]);
    if (!lines || !Number.isSafeInteger(line)) {
      context.delivery.fallback(stage, "CALLER_METADATA_INVALID");
      return;
    }
    lines.add(line);
  }
  return positions;
}

function nearbyWindows(lines, { before = CONTEXT_LINES, after = CONTEXT_LINES, maxLines = 80 } = {}) {
  const windows = [];
  const left = Math.min(CONTEXT_LINES, before, Math.floor((maxLines - 1) / 2));
  const right = Math.min(CONTEXT_LINES, after, maxLines - left - 1);
  for (const line of [...lines].sort((a, b) => a - b).slice(0, MAX_POSITIONS)) {
    const start = Math.max(1, line - left);
    const end = line + right;
    const last = windows.at(-1);
    if (last && start <= last.end && end - last.start < maxLines) {
      last.end = end;
      last.anchors.push(line);
    } else {
      windows.push({ start, end, anchors: [line] });
    }
  }
  return windows;
}

function selectedWindows(positions, window, delivery) {
  const files = [...positions].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([file, lines]) => ({ file, windows: nearbyWindows(lines, window) }));
  const selected = [];
  for (let index = 0; selected.length <= MAX_WINDOWS; index += 1) {
    const batch = files.filter(file => file.windows[index]);
    if (!batch.length) break;
    for (const { file, windows } of batch) {
      selected.push({ file, ...windows[index] });
      if (selected.length > MAX_WINDOWS) break;
    }
  }
  if (selected.length > MAX_WINDOWS) delivery.fallback("caller-window", "CALLER_WINDOW_LIMIT");
  return selected.slice(0, MAX_WINDOWS);
}

function anchoredReceipt(span, anchors, allowance, sourceReceipt) {
  const lines = span.text.split("\n");
  const offsets = anchors.filter(line => line >= span.startLine && line <= span.endLine)
    .map(line => line - span.startLine).filter(offset => offset < lines.length);
  if (!offsets.length) return;
  const bytesAt = offsets.map(offset => Buffer.byteLength(lines[offset]));
  const first = bytesAt.findIndex(bytes => bytes <= allowance);
  if (first < 0) return null;
  let start = offsets[first];
  let end = start;
  let bytes = bytesAt[first];
  const final = offsets.at(-1);
  for (let index = end + 1; index <= final; index += 1) {
    bytes += 1 + Buffer.byteLength(lines[index]);
  }
  if (bytes <= allowance) end = final;
  else bytes = bytesAt[first];
  for (;;) {
    const left = start > 0 ? 1 + Buffer.byteLength(lines[start - 1]) : Infinity;
    const right = end + 1 < lines.length ? 1 + Buffer.byteLength(lines[end + 1]) : Infinity;
    if (bytes + Math.min(left, right) > allowance) break;
    if (left <= right) { start -= 1; bytes += left; }
    else { end += 1; bytes += right; }
  }
  return sourceReceipt(span.path, span.startLine + start, span.startLine + end, lines.slice(start, end + 1).join("\n"));
}

export async function readCallerWindows({ corpusRoot, plan, rg, run, delivery, remainingMs, signal, window, readSpan, sourceReceipt }) {
  const stopped = () => signal?.aborted || delivery.stopped() || remainingMs() <= 0 || delivery.remainingBytes() <= 0;
  const context = { corpusRoot, rg, run, delivery, remainingMs, signal, stopped };
  const positions = new Map();
  for (const [owner, methods] of groupedMethods(plan)) {
    const files = await callerFiles(owner, plan.mainOnly, context);
    if (!files?.length) continue;
    const matches = await callerPositions(files, methods, context);
    for (const [file, lines] of matches ?? []) {
      const combined = positions.get(file) ?? new Set();
      for (const line of lines) combined.add(line);
      if (combined.size) positions.set(file, combined);
    }
  }
  if ([...positions.values()].some(lines => lines.size > MAX_POSITIONS)) {
    delivery.fallback("caller-lines", "CALLER_POSITION_LIMIT");
  }
  const selected = selectedWindows(positions, window, delivery);
  for (const [index, { file, start, end, anchors }] of selected.entries()) {
    if (stopped()) return;
    let span;
    try {
      span = await readSpan(corpusRoot, file, start, end, window);
    } catch (error) {
      if (!stopped()) delivery.fallback("caller-window", "CALLER_READ_FAILED", error);
      continue;
    }
    if (stopped()) return;
    const allowance = Math.floor(delivery.remainingBytes() / (selected.length - index));
    const receipt = anchoredReceipt(span, anchors, allowance, sourceReceipt);
    if (receipt === null) delivery.fallback("caller-window", "CALLER_ANCHOR_OVER_BUDGET");
    else if (receipt && !delivery.source("caller-window", receipt)) return;
  }
}
