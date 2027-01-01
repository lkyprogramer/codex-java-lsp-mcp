// Offline observations only. No predicted hash is ever supplied to the tracker.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";

// Deliberately independent of Git, layout discovery and the production census.
// These are the only source/resource roots in the generated Maven fixture.
export function members(root) {
  const result = [];
  function visit(directory, suffix, kind) {
    for (const entry of readdirSync(path.join(root, directory), { withFileTypes: true })) {
      const relative = directory + "/" + entry.name;
      if (entry.isDirectory()) visit(relative, suffix, kind);
      if (entry.isFile() && entry.name.endsWith(suffix)) result.push({ path: relative, kind });
    }
  }
  visit("src/main/java", ".java", "java");
  visit("src/main/resources", ".xml", "resource");
  return result;
}

export function inspect(probe, root) {
  const started = performance.now();
  const files = members(root);
  const input = files.map(file => path.join(root, file.path) + "\0").join("");
  const before = performance.now();
  const output = execFileSync(probe, [], { input, encoding: "utf8", maxBuffer: 16 << 20, timeout: 30_000 });
  const after = performance.now();
  const attributes = output.trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
  assert.equal(attributes.length, files.length);
  return {
    observations: new Map(files.map(({ path }, i) => [path, attributes[i]])),
    probeMs: after - before, metadataMs: performance.now() - started
  };
}

function qualified(a) {
  return a?.apfs === true && a.errno === null && /^[1-9]\d*$/.test(a.dev) && typeof a.dev === "string"
    && typeof a.cloneId === "string" && /^[1-9]\d*$/.test(a.cloneId)
    && Number.isSafeInteger(a.refCount) && a.refCount > 1;
}

export function predictsSame(a, b) {
  return qualified(a) && qualified(b) && a.dev === b.dev && a.cloneId === b.cloneId;
}

export function predict(snapshot, target) {
  const hits = new Set();
  for (const [file, current] of target) {
    if (snapshot.entries.has(file) && predictsSame(snapshot.attributes.get(file), current)) hits.add(file);
  }
  return hits;
}

// Build the oracle from freshly enumerated bytes. Use a separate serialization
// from contentManifestIdOf; even a changed production sort order must be visible.
export function independentScan(root) {
  const files = new Map();
  const lines = [];
  let bytes = 0;
  for (const file of members(root)) {
    const buffer = readFileSync(path.join(root, file.path));
    const hash = createHash("sha256").update(buffer).digest("hex");
    files.set(file.path, { ...file, hash, bytes: buffer.length });
    bytes += buffer.length;
    lines.push([file.kind, file.path, hash].join("\0") + "\n");
  }
  const id = createHash("sha256").update(lines.sort().join("")).digest("hex");
  return { files, bytes, id };
}

export function checkScan(verification, scan) {
  assert.equal(verification.hashed, scan.files.size, "full hash count");
  assert.equal(verification.entries.size, scan.files.size, "member count");
  for (const [file, expected] of scan.files) {
    const actual = verification.entries.get(file);
    assert.equal(actual?.path, file, "missing member " + file);
    assert.equal(actual.kind, expected.kind, "kind " + file);
    assert.equal(actual.hash, expected.hash, "hash " + file);
  }
  assert.equal(verification.contentManifestId, scan.id, "contentManifestId");
}

export function score(previous, hits, scan) {
  const errors = [];
  let unchanged = 0, unchangedBytes = 0, matchedBytes = 0;
  for (const [file, row] of scan.files) {
    const base = previous.get(file);
    if (base?.kind === row.kind && base.hash === row.hash) {
      unchanged++;
      unchangedBytes += row.bytes;
      if (hits.has(file)) matchedBytes += row.bytes;
    }
  }
  for (const file of hits) {
    const actual = scan.files.get(file);
    const base = previous.get(file);
    if (!actual || !base || base.kind !== actual.kind || actual.hash !== base.hash) errors.push(file);
  }
  return { predicted: hits.size, falsePositives: errors.length, wrongPaths: errors, unchanged,
    missed: unchanged - (hits.size - errors.length), unchangedBytes, matchedBytes };
}
