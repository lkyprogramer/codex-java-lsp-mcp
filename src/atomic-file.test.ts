import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { atomicTmpPath, writeFileAtomic, writeFileAtomicSync } from "./atomic-file.js";

function withDir(fn: (dir: string) => void | Promise<void>) {
  return async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "atomic-file-"));
    try { await fn(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
  };
}

test("tmp paths sit next to the target and never repeat", () => {
  const a = atomicTmpPath("/x/y/meta.json");
  assert.equal(path.dirname(a), "/x/y");
  assert.match(path.basename(a), /^meta\.json\.tmp-\d+-[0-9a-f-]{36}$/);
  assert.notEqual(a, atomicTmpPath("/x/y/meta.json"));
});

test("sync and async writes replace the target with the given mode and leave no tmp", withDir(async dir => {
  const file = path.join(dir, "meta.json");
  writeFileAtomicSync(file, "one", 0o600);
  assert.equal(readFileSync(file, "utf8"), "one");
  assert.equal(statSync(file).mode & 0o777, 0o600);
  writeFileAtomicSync(file, "两");
  assert.equal(readFileSync(file, "utf8"), "两");
  await writeFileAtomic(file, "three");
  assert.equal(readFileSync(file, "utf8"), "three");
  assert.deepEqual(readdirSync(dir), ["meta.json"]);
}));

test("a failed sync write keeps the old target and removes its tmp", withDir(dir => {
  const target = path.join(dir, "taken");
  mkdirSync(path.join(target, "occupied"), { recursive: true });
  assert.throws(() => writeFileAtomicSync(target, "x"));
  assert.deepEqual(readdirSync(dir), ["taken"]);
  assert.deepEqual(readdirSync(target), ["occupied"]);
}));

test("async writes accept Uint8Array binary payloads with the given mode and leave no tmp", withDir(async dir => {
  const file = path.join(dir, "snapshot.bin");
  const payload = new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 0x00, 0xff, 0xfe, 0x42]);
  await writeFileAtomic(file, payload, 0o600);
  assert.deepEqual(new Uint8Array(readFileSync(file)), payload);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(dir), ["snapshot.bin"]);
}));

test("a failing afterTmp hook preserves the prior target and leaves the tmp for crash recovery", withDir(async dir => {
  const file = path.join(dir, "state.bin");
  const prior = new Uint8Array([1, 2, 3, 4]);
  const next = new Uint8Array([9, 8, 7, 6]);
  await writeFileAtomic(file, prior, 0o600);
  await assert.rejects(
    () => writeFileAtomic(file, next, 0o600, {
      afterTmp: () => { throw new Error("injected crash afterTmp"); }
    }),
    /injected crash afterTmp/
  );
  assert.deepEqual(new Uint8Array(readFileSync(file)), prior);
  const entries = readdirSync(dir);
  assert.equal(entries.length, 2);
  assert.ok(entries.includes("state.bin"));
  assert.ok(entries.some(name => /^state\.bin\.tmp-\d+-[0-9a-f-]{36}$/.test(name)));
}));
