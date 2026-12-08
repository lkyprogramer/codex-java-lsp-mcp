// Named configuration discovery for the retrieval drivers. File listings are metadata.
import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import path from "node:path";

const MAX_PATHS = 8;
const READ_CHUNK_BYTES = 4096;
const RESOURCE_EXTENSION = /\.(?:xml|yml|yaml|properties)$/u;
const UNSUPPORTED_PATH_CHAR = /[\p{Cc}?!:\\[\]{}<>"'`$#|]/u;
// Keep punctuation used by URI suffixes in the token so it cannot alias a file prefix.
const CLASS_PATH = /(?:^|[\s"'=,>(\[])classpath:([^\s"',)<>\]]+)/gu;

function relativeResourcePath(value) {
  if (typeof value !== "string" || UNSUPPORTED_PATH_CHAR.test(value) || value.startsWith("~")) return;
  const relative = value.startsWith("./") ? value.slice(2) : value;
  if (!RESOURCE_EXTENSION.test(relative) || relative.split("/").some(part => !part || part === "." || part === "..")) return;
  return relative;
}

export function isResourceSelector(term) {
  const relative = relativeResourcePath(term);
  if (!relative) return false;
  const slash = relative.lastIndexOf("/");
  const stem = relative.slice(slash + 1, relative.lastIndexOf("."));
  return /[^ ._*-]/u.test(stem) && !relative.slice(0, slash + 1).includes("*")
    && stem.indexOf("*") === stem.lastIndexOf("*");
}

function matchesSelector(file, selector) {
  if (selector.includes("/") && path.posix.dirname(file) !== path.posix.dirname(path.posix.normalize(selector))) return false;
  const subject = path.posix.basename(file);
  const pattern = path.posix.basename(selector);
  const star = pattern.indexOf("*");
  if (star < 0) return subject === pattern;
  const prefix = pattern.slice(0, star);
  const suffix = pattern.slice(star + 1);
  return subject.length >= prefix.length + suffix.length && subject.startsWith(prefix) && subject.endsWith(suffix);
}

function* selectorMatches(files, selector, hints) {
  const groups = new Map();
  const matches = files.filter(file => matchesSelector(file, selector));
  const hinted = matches.filter(file => path.posix.dirname(file).split("/").some(part => hints.has(part)));
  for (const file of hinted.length ? hinted : matches) {
    const directory = path.posix.dirname(file);
    const group = groups.get(directory) ?? [];
    group.push(file);
    groups.set(directory, group);
  }
  for (let index = 0; ; index += 1) {
    let present = false;
    for (const group of groups.values()) {
      if (index < group.length) {
        present = true;
        yield group[index];
      }
    }
    if (!present) return;
  }
}

function selectPaths(files, selectors, terms) {
  const hints = new Set(terms.filter(term => typeof term === "string" && !term.includes("/") && !isResourceSelector(term)));
  const queues = selectors.map(selector => selectorMatches(files, selector, hints));
  const selected = new Set();
  while (selected.size <= MAX_PATHS) {
    const previous = selected.size;
    for (const queue of queues) {
      let next = queue.next();
      while (!next.done && selected.has(next.value)) next = queue.next();
      if (!next.done) selected.add(next.value);
      if (selected.size > MAX_PATHS) break;
    }
    if (selected.size === previous) break;
  }
  return [...selected];
}

async function enumeratedPaths(selectors, { corpusRoot, rg, run, delivery, remainingMs, signal, stopped }) {
  const basenames = new Set(selectors.map(selector => path.posix.basename(selector)));
  const types = [...basenames].flatMap(name => ["--type-add", `namedresource:${name}`]);
  let result;
  try {
    result = await run(rg, ["--no-config", "--files", "--null", ...types, "--type", "namedresource", "--", "."],
      { cwd: corpusRoot, timeoutMs: Math.max(1, Math.floor(remainingMs())), signal });
  } catch (error) {
    if (!stopped()) delivery.fallback("file-list", "RESOURCE_LIST_FAILED", error);
    return;
  }
  delivery.payload("file-list", result.bytes);
  if (stopped()) return;
  if (result.code !== 0 && result.code !== 1) {
    delivery.fallback("file-list", "RESOURCE_LIST_FAILED", new Error(`rg file listing failed with exit ${result.code}`));
    return;
  }
  if (Buffer.byteLength(result.stdout) !== result.bytes || (result.stdout && !result.stdout.endsWith("\0"))) {
    delivery.fallback("file-list", "RESOURCE_LIST_TRUNCATED");
    return;
  }
  return [...new Set(result.stdout.split("\0").filter(item => !item.includes("\ufffd"))
    .map(relativeResourcePath).filter(Boolean))].sort();
}

// Stop before decoding whenever the next complete line cannot fit the file's initial share.
async function* completeLines(handle, limit, stopped) {
  const buffer = Buffer.alloc(Math.min(READ_CHUNK_BYTES, limit + 1));
  let pending = Buffer.alloc(0);
  while (!stopped()) {
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
    if (bytesRead === 0) {
      if (pending.length) yield pending;
      return;
    }
    const chunk = buffer.subarray(0, bytesRead);
    for (let start = 0; start < chunk.length;) {
      const newline = chunk.indexOf(10, start);
      const part = chunk.subarray(start, newline < 0 ? chunk.length : newline);
      if (pending.length + part.length > limit) {
        yield null;
        return;
      }
      const line = pending.length ? Buffer.concat([pending, part]) : part;
      if (newline < 0) {
        pending = Buffer.from(line);
        break;
      }
      yield line;
      pending = Buffer.alloc(0);
      start = newline + 1;
    }
  }
}

async function deliverWindows(handle, relative, allowance, { delivery, sourceReceipt, maxLines, stopped, stage, observe }) {
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  let startLine = 1;
  let lines = [];
  let bytes = 0;
  let left = allowance;
  let blocked = false;
  const flush = () => {
    if (stopped()) return false;
    if (bytes > 0) {
      const receipt = sourceReceipt(relative, startLine, startLine + lines.length - 1, lines.join("\n"));
      if (!delivery.source(stage, receipt)) return false;
      left -= receipt.bytes;
      observe?.(receipt);
    }
    startLine += lines.length;
    lines = [];
    bytes = 0;
    return true;
  };
  for await (const line of completeLines(handle, allowance, stopped)) {
    if (stopped()) return;
    if (line === null || bytes + line.length > left) {
      blocked = true;
      break;
    }
    // A separate receipt needs no separator. Keep an exact-fit final line.
    if (lines.length && bytes + line.length === left && !flush()) return;
    bytes += line.length + (lines.length ? 1 : 0);
    lines.push(decoder.decode(line));
    if (lines.length === maxLines && !flush()) return;
    if (left === 0) return;
  }
  if (!flush()) return;
  if (blocked && left === allowance) delivery.fallback(stage, "RESOURCE_LINE_OVER_BUDGET");
}

async function readFileWindows(root, relative, allowance, options) {
  if (allowance <= 0 || options.stopped()) return;
  const { delivery, stage, stopped } = options;
  try {
    const file = path.join(root, relative);
    if (await realpath(file) !== file) {
      delivery.fallback(stage, "RESOURCE_UNREADABLE");
      return;
    }
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      if ((await handle.stat()).isFile()) await deliverWindows(handle, relative, allowance, options);
      else delivery.fallback(stage, "RESOURCE_UNREADABLE");
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (!stopped()) delivery.fallback(stage, "RESOURCE_UNREADABLE", error);
  }
}

function resourceRoot(relative) {
  const parts = relative.split("/");
  for (let index = parts.length - 4; index >= 0; index -= 1) {
    if (parts[index] === "src" && parts[index + 2] === "resources") return parts.slice(0, index + 3).join("/");
  }
}

function classpathObserver(direct, references) {
  const initial = new Set(direct);
  return receipt => {
    const root = resourceRoot(receipt.path);
    if (!root) return;
    for (const match of receipt.text.matchAll(CLASS_PATH)) {
      const reference = match[1].replace(/^\//, "");
      if (!isResourceSelector(reference) || reference.includes("*") || reference.includes(";") || reference.startsWith("./")) continue;
      const target = root + "/" + reference;
      if (!initial.has(target)) references.add(target);
    }
  };
}

async function readShare(root, files, options) {
  for (const [index, file] of files.entries()) {
    if (options.stopped()) return;
    const allowance = Math.floor(options.delivery.remainingBytes() / (files.length - index));
    await readFileWindows(root, file, allowance, options);
  }
}

export async function readNamedResources({ corpusRoot, selectors, terms = [], rg, run, delivery, remainingMs, signal, maxLines = 80, sourceReceipt }) {
  const stopped = () => signal?.aborted || remainingMs() <= 0 || delivery.stopped();
  // Keep the caller's directory qualifier, including an explicit repository root (./).
  const selected = [...new Set(selectors.filter(isResourceSelector))];
  if (stopped() || !selected.length || delivery.remainingBytes() <= 0) return;
  const discovery = { corpusRoot, rg, run, delivery, remainingMs, signal, stopped };
  const files = await enumeratedPaths(selected, discovery);
  if (!files || stopped()) return;
  const direct = selectPaths(files, selected, terms);
  if (!direct.length) {
    delivery.fallback("named-file", "RESOURCE_NOT_FOUND");
    return;
  }
  if (direct.length > MAX_PATHS) {
    direct.pop();
    delivery.fallback("named-file", "RESOURCE_PATH_LIMIT");
  }
  let root;
  try { root = await realpath(corpusRoot); }
  catch (error) {
    if (!stopped()) delivery.fallback("named-file", "RESOURCE_UNREADABLE", error);
    return;
  }
  const references = new Set();
  const options = { delivery, sourceReceipt, maxLines, stopped };
  await readShare(root, direct, { ...options, stage: "named-file", observe: classpathObserver(direct, references) });
  if (stopped() || !references.size || delivery.remainingBytes() <= 0) return;
  const remainingPaths = MAX_PATHS - direct.length;
  if (!remainingPaths) {
    delivery.fallback("resource-ref", "RESOURCE_PATH_LIMIT");
    return;
  }
  const discovered = await enumeratedPaths([...references], discovery);
  if (!discovered || stopped()) return;
  const known = new Set(discovered);
  const targets = [...references].filter(target => known.has(target));
  if (targets.length > remainingPaths) delivery.fallback("resource-ref", "RESOURCE_PATH_LIMIT");
  await readShare(root, targets.slice(0, remainingPaths), { ...options, stage: "resource-ref" });
}
