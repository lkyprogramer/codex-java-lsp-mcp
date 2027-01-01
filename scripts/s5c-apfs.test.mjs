import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, rmSync, statSync,
  symlinkSync, writeFileSync, writeSync,
} from "node:fs";
import { constants, tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { checkScan, independentScan, inspect, predict, predictsSame, score } from "./s5c-apfs/compare.mjs";

const valid = { apfs: true, errno: null, dev: "9007199254740992", cloneId: "18446744073709551615", refCount: 2 };

test("clone prediction compares complete identities as decimal strings", () => {
  assert.equal(predictsSame(valid, { ...valid, refCount: 3 }), true);
  assert.equal(predictsSame(valid, { ...valid, cloneId: "18446744073709551614" }), false);
  assert.equal(predictsSame(valid, { ...valid, dev: "9007199254740993" }), false);

  for (const [label, attributes] of [
    ["missing record", undefined],
    ["missing attribute", { ...valid, cloneId: undefined }],
    ["zero clone ID", { ...valid, cloneId: "0" }],
    ["numeric clone ID", { ...valid, cloneId: 123 }],
    ["malformed clone ID", { ...valid, cloneId: "1e15" }],
    ["leading zero in clone ID", { ...valid, cloneId: "01" }],
    ["zero volume", { ...valid, dev: "0" }],
    ["missing volume", { ...valid, dev: null }],
    ["numeric volume", { ...valid, dev: 1 }],
    ["malformed volume", { ...valid, dev: "-1" }],
    ["absent clone count", { ...valid, refCount: null }],
    ["zero clone count", { ...valid, refCount: 0 }],
    ["single reference", { ...valid, refCount: 1 }],
    ["fractional count", { ...valid, refCount: 2.5 }],
    ["unsafe count", { ...valid, refCount: Number.MAX_SAFE_INTEGER + 1 }],
    ["string count", { ...valid, refCount: "2" }],
    ["only a reference count", { apfs: true, errno: null, dev: valid.dev, refCount: 2 }],
    ["non-APFS", { ...valid, apfs: false }],
    ["failed probe", { ...valid, errno: 5 }],
    ["unreported probe status", { ...valid, errno: undefined }],
  ]) {
    assert.equal(predictsSame(valid, attributes), false, label);
    assert.equal(predictsSame(attributes, valid), false, label);
  }
});

test("prediction requires a snapshot member at the same path and its sampled attributes", () => {
  const entries = new Map([
    ["Kept.java", {}], ["Moved.java", {}], ["Unsampled.java", {}], ["CountOnly.java", {}],
  ]);
  const attributes = new Map([
    ["Kept.java", valid], ["Moved.java", valid], ["AlreadyExcluded.java", valid],
    ["CountOnly.java", { ...valid, cloneId: null }],
  ]);
  const current = new Map([
    ["Kept.java", valid], ["Renamed.java", valid], ["AlreadyExcluded.java", valid],
    ["Unsampled.java", valid], ["CountOnly.java", { ...valid, cloneId: null }],
  ]);
  assert.deepEqual(predict({ entries, attributes }, current), new Set(["Kept.java"]));
});

test("scoring accounts for changed, deleted, added and missed files", () => {
  const same = { kind: "java", hash: "same", bytes: 2 };
  const previous = new Map([
    ["hit", same], ["miss", { ...same, bytes: 3 }], ["changed", same], ["deleted", same], ["wrong-kind", same],
  ]);
  const files = new Map([
    ["hit", same], ["miss", { ...same, bytes: 3 }], ["changed", { ...same, hash: "changed" }],
    ["added", same], ["wrong-kind", { ...same, kind: "resource" }],
  ]);
  const hits = new Set(["hit", "changed", "deleted", "added", "wrong-kind"]);
  assert.deepEqual(score(previous, hits, { files }), {
    predicted: 5,
    falsePositives: 4,
    wrongPaths: ["changed", "deleted", "added", "wrong-kind"],
    unchanged: 2,
    missed: 1,
    unchangedBytes: 5,
    matchedBytes: 2,
  });
});

const javaRoot = "src/main/java";
const resourceRoot = "src/main/resources";
const sha256 = value => createHash("sha256").update(value).digest("hex");

function fixture(t) {
  const root = mkdtempSync(path.join(tmpdir(), "s5c-apfs-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(path.join(root, javaRoot), { recursive: true });
  mkdirSync(path.join(root, resourceRoot), { recursive: true });
  return root;
}

test("independent scan handles empty roots and hashes the selected files and manifest as UTF-8 bytes", t => {
  const root = fixture(t);
  const empty = independentScan(root);
  assert.deepEqual(empty, {
    files: new Map(),
    bytes: 0,
    id: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
  });
  checkScan({ hashed: 0, entries: new Map(), contentManifestId: empty.id }, empty);

  const javaPath = javaRoot + "/包/甲.java";
  const asciiPath = javaRoot + "/Z.java";
  const resourcePath = resourceRoot + "/配置.xml";
  const javaBytes = Buffer.from("// 汉字\nclass Sample {}\n");
  const asciiBytes = Buffer.from("class Z {}\n");
  const resourceBytes = Buffer.from("<值/>\n");
  mkdirSync(path.dirname(path.join(root, javaPath)));
  writeFileSync(path.join(root, javaPath), javaBytes);
  writeFileSync(path.join(root, resourcePath), resourceBytes);
  writeFileSync(path.join(root, asciiPath), asciiBytes);
  writeFileSync(path.join(root, javaRoot, "ignored.xml"), resourceBytes);
  writeFileSync(path.join(root, resourceRoot, "ignored.java"), javaBytes);
  writeFileSync(path.join(root, "Outside.java"), javaBytes);
  symlinkSync(path.join(root, javaPath), path.join(root, javaRoot, "Linked.java"));

  const expected = new Map([
    [asciiPath, { path: asciiPath, kind: "java", hash: sha256(asciiBytes), bytes: asciiBytes.length }],
    [javaPath, { path: javaPath, kind: "java", hash: sha256(javaBytes), bytes: javaBytes.length }],
    [resourcePath, { path: resourcePath, kind: "resource", hash: sha256(resourceBytes), bytes: resourceBytes.length }],
  ]);
  const contentManifestId = sha256(
    `java\0${asciiPath}\0${sha256(asciiBytes)}\njava\0${javaPath}\0${sha256(javaBytes)}\nresource\0${resourcePath}\0${sha256(resourceBytes)}\n`,
  );
  const verification = { hashed: 3, entries: expected, contentManifestId };
  const baseline = independentScan(root);
  assert.deepEqual(baseline, {
    files: expected,
    bytes: javaBytes.length + asciiBytes.length + resourceBytes.length,
    id: contentManifestId,
  });
  checkScan(verification, baseline);

  const assertBadEntry = (entry, message) => {
    const entries = new Map(expected);
    entries.set(javaPath, entry);
    assert.throws(() => checkScan({ ...verification, entries }, baseline), message);
  };
  assertBadEntry(expected.get(asciiPath), /missing member/);
  assertBadEntry({ ...expected.get(javaPath), kind: "resource" }, /kind/);
  assert.throws(() => checkScan({ ...verification, hashed: 2 }, baseline), /full hash count/);
  assert.throws(() => checkScan({ ...verification, entries: new Map() }, baseline), /member count/);
  assert.throws(() => checkScan({ ...verification, contentManifestId: empty.id }, baseline), /contentManifestId/);

  const patchedJava = Buffer.from(javaBytes);
  patchedJava[0] = 0x20;
  writeFileSync(path.join(root, javaPath), patchedJava);
  const edited = independentScan(root);
  assert.equal(edited.bytes, baseline.bytes);
  assert.notEqual(edited.id, baseline.id);
  assert.equal(edited.files.get(javaPath).hash, sha256(patchedJava));
  assert.deepEqual(edited.files.get(asciiPath), expected.get(asciiPath));
  assert.deepEqual(edited.files.get(resourcePath), expected.get(resourcePath));
  assert.throws(() => checkScan(verification, edited), /hash/);
});

function assertFileObservation(row, file) {
  const stat = statSync(file, { bigint: true });
  assert.equal(row.apfs, true);
  assert.equal(row.errno, null);
  assert.equal(row.dev, BigInt.asUintN(32, stat.dev).toString());
  assert.equal(row.ino, stat.ino.toString());
  assert.match(row.cloneId, /^[1-9]\d*$/);
  assert.ok(Number.isSafeInteger(row.refCount) && row.refCount >= 1);
  assert.equal(typeof row.mayShareBlocks, "boolean");
  assert.equal(typeof row.sharesAllBlocks, "boolean");
}

function assertRejectedPath(row, errno) {
  assert.deepEqual(row, {
    apfs: false, cloneId: null, refCount: null, dev: null, ino: null,
    mayShareBlocks: null, sharesAllBlocks: null, errno,
  });
}

if (process.platform === "darwin" && process.env.JAVA_LSP_ISOLATED_VALIDATION === "1") {
  test("the APFS experiment rejects an inherited cache path without a real owner before writing", t => {
    const output = fixture(t);
    const cache = path.join(output, "cache");
    mkdirSync(cache);
    const marker = path.join(output, "clone-attributes");
    writeFileSync(marker, "preserve");
    const child = spawnSync(process.execPath, [path.join(import.meta.dirname, "s5c-apfs/run.mjs"), output], {
      env: { ...process.env, ILV2_OWNER_CACHE_ROOT: realpathSync(cache) },
      encoding: "utf8", timeout: 15_000
    });
    assert.equal(child.error, undefined);
    assert.equal(child.status, 1);
    assert.equal(statSync(marker).size, 8);
    assert.equal(readFileSync(marker, "utf8"), "preserve");
    assert.deepEqual(readdirSync(cache), []);
  });

  test("native APFS probe reads NUL-delimited clone metadata and rejects unsafe input", t => {
    const root = fixture(t);
    const probe = path.join(root, "probe");
    const source = path.join(import.meta.dirname, "s5c-apfs", "clone-attributes.c");
    execFileSync("/usr/bin/xcrun", [
      "clang", "-std=c11", "-Wall", "-Wextra", "-Werror", "-O2", source, "-o", probe,
    ], { timeout: 60_000 });

    const donor = path.join(root, "donor");
    const relative = javaRoot + "/换行\n副本.java";
    const clone = path.join(root, relative);
    const missing = path.join(root, "missing");
    const link = path.join(root, javaRoot, "Link.java");
    const content = Buffer.alloc(128 * 1024, 0x5a);
    writeFileSync(donor, content);
    execFileSync("/bin/cp", ["-c", donor, clone], { timeout: 5_000 });
    symlinkSync(donor, link);

    const options = { encoding: "utf8", timeout: 5_000 };
    const env = { ...process.env };
    delete env.JAVA_LSP_ISOLATED_VALIDATION;
    for (const blockedEnv of [env, { ...env, JAVA_LSP_ISOLATED_VALIDATION: "0" }]) {
      const blocked = spawnSync(probe, [], { ...options, env: blockedEnv, input: donor + "\0" });
      assert.equal(blocked.error, undefined);
      assert.equal(blocked.status, 1);
      assert.equal(blocked.stdout, "");
      assert.equal(blocked.stderr, "JAVA_LSP_ISOLATED_VALIDATION=1 is required\n");
    }
    const unterminated = spawnSync(probe, [], { ...options, input: donor });
    assert.equal(unterminated.error, undefined);
    assert.equal(unterminated.status, 1);
    assert.equal(unterminated.stdout, "");
    assert.equal(unterminated.stderr, "Expected a NUL-terminated path\n");
    assert.equal(execFileSync(probe, [], { ...options, input: "" }), "");

    const input = [donor, link, clone, missing, "relative"].join("\0") + "\0";
    const output = execFileSync(probe, [], { ...options, input });
    const lines = output.split("\n");
    assert.equal(lines.pop(), "");
    assert.equal(lines.length, 5);
    const [sourceRow, linkRow, cloneRow, missingRow, relativeRow] = lines.map(line => JSON.parse(line));
    assertFileObservation(sourceRow, donor);
    assertFileObservation(cloneRow, clone);
    assert.notEqual(sourceRow.ino, cloneRow.ino);
    assert.equal(predictsSame(sourceRow, cloneRow), true);
    assertRejectedPath(linkRow, constants.errno.ELOOP);
    assertRejectedPath(missingRow, constants.errno.ENOENT);
    assertRejectedPath(relativeRow, constants.errno.EINVAL);
    assert.deepEqual(inspect(probe, root).observations, new Map([[relative, cloneRow]]));
    assert.deepEqual(readFileSync(clone), content);

    const offset = 16 * 1024;
    const fd = openSync(clone, "r+");
    try {
      assert.equal(writeSync(fd, Buffer.from([0x59]), 0, 1, offset), 1);
    } finally {
      closeSync(fd);
    }
    const edited = inspect(probe, root).observations.get(relative);
    assert.equal(edited.apfs, true);
    assert.equal(edited.errno, null);
    assert.equal(edited.ino, cloneRow.ino);
    assert.equal(edited.dev, cloneRow.dev);
    assert.equal(predictsSame(sourceRow, edited), false);
    const expectedBytes = Buffer.from(content);
    expectedBytes[offset] = 0x59;
    assert.deepEqual(readFileSync(clone), expectedBytes);
    assert.deepEqual(readFileSync(donor), content);
  });
}
