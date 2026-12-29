import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  isExistingDestination,
  isMissingPath,
  publishAtomicDir,
  quarantineAndRemoveDir,
  withSqliteMutex
} from "./lease-fs-primitives.js";

function withDir(fn: (dir: string) => void | Promise<void>) {
  return async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "lease-fs-primitives-"));
    try {
      await fn(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

test("withSqliteMutex commits, creates parent dir with dirMode, and releases the lock", withDir(dir => {
  const parent = path.join(dir, "ownership");
  const dbPath = path.join(parent, ".mutex.sqlite");
  const guard = { active: false };

  const result = withSqliteMutex({ dbPath, dirMode: 0o700, reentrancyGuard: guard }, () => {
    assert.equal(guard.active, true);
    return "committed";
  });

  assert.equal(result, "committed");
  assert.equal(guard.active, false);
  assert.equal(existsSync(dbPath), true);
  assert.equal(statSync(parent).mode & 0o777, 0o700);
}));

test("withSqliteMutex rolls back on error and resets reentrancy guard", withDir(dir => {
  const dbPath = path.join(dir, ".mutex.sqlite");
  const guard = { active: false };

  assert.throws(
    () => withSqliteMutex({ dbPath, reentrancyGuard: guard }, () => {
      assert.equal(guard.active, true);
      throw new Error("boom");
    }),
    /boom/
  );
  assert.equal(guard.active, false);

  // Subsequent acquisition succeeds, proving the transaction was rolled back and closed.
  const recovered = withSqliteMutex({ dbPath, reentrancyGuard: guard }, () => "ok");
  assert.equal(recovered, "ok");
}));

test("withSqliteMutex honors reentrancyGuard without re-opening or deadlocking", withDir(dir => {
  const dbPath = path.join(dir, ".mutex.sqlite");
  const guard = { active: false };

  const value = withSqliteMutex({ dbPath, busyTimeoutMs: 50, reentrancyGuard: guard }, () => {
    assert.equal(guard.active, true);
    return withSqliteMutex({ dbPath, busyTimeoutMs: 50, reentrancyGuard: guard }, () => "nested");
  });

  assert.equal(value, "nested");
  assert.equal(guard.active, false);
}));

test("withSqliteMutex respects busyTimeoutMs when another connection holds a write lock", withDir(dir => {
  const dbPath = path.join(dir, ".mutex.sqlite");
  const blocker = new DatabaseSync(dbPath);
  try {
    blocker.exec("BEGIN IMMEDIATE");
    assert.throws(
      () => withSqliteMutex({ dbPath, busyTimeoutMs: 10 }, () => "should-not-run"),
      /locked/i
    );
    blocker.exec("ROLLBACK");
  } finally {
    blocker.close();
  }
}));

test("publishAtomicDir stages metadata with mode 0o600, ensures parent dir, and leaves no candidate dir", withDir(dir => {
  const targetDir = path.join(dir, "nested", "slot-0");
  const ok = publishAtomicDir({
    targetDir,
    metadataFile: "owner.json",
    metadataContent: "{\"owner\":\"a\"}\n",
    fileMode: 0o600,
    ensureParentDir: true
  });

  assert.equal(ok, true);
  const metaPath = path.join(targetDir, "owner.json");
  assert.equal(readFileSync(metaPath, "utf8"), "{\"owner\":\"a\"}\n");
  assert.equal(statSync(metaPath).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(path.dirname(targetDir)), ["slot-0"]);
}));

test("publishAtomicDir returns false on contention and removes its candidate directory", withDir(dir => {
  const targetDir = path.join(dir, "slot-0");
  mkdirSync(targetDir);
  writeFileSync(path.join(targetDir, "metadata.json"), "{\"owner\":\"first\"}", "utf8");

  const ok = publishAtomicDir({
    targetDir,
    metadataFile: "metadata.json",
    metadataContent: "{\"owner\":\"second\"}"
  });

  assert.equal(ok, false);
  assert.equal(readFileSync(path.join(targetDir, "metadata.json"), "utf8"), "{\"owner\":\"first\"}");
  assert.deepEqual(readdirSync(dir), ["slot-0"]);
}));

test("quarantineAndRemoveDir removes existing directory and returns false on ENOENT", withDir(dir => {
  const targetDir = path.join(dir, "lease-a");
  mkdirSync(targetDir);
  writeFileSync(path.join(targetDir, "metadata.json"), "{}", "utf8");

  assert.equal(quarantineAndRemoveDir({ targetDir, reason: "stale", hidden: true }), true);
  assert.equal(existsSync(targetDir), false);
  assert.deepEqual(readdirSync(dir), []);

  assert.equal(quarantineAndRemoveDir({ targetDir, reason: "released", hidden: false }), false);
}));

test("quarantineAndRemoveDir uses dot-prefixed sibling path when hidden is true and non-hidden otherwise", withDir(dir => {
  const lockedParent = path.join(dir, "locked");
  const targetDir = path.join(lockedParent, "slot-0");
  mkdirSync(targetDir, { recursive: true });
  chmodSync(lockedParent, 0o500);
  try {
    let hiddenError: (NodeJS.ErrnoException & { dest?: string }) | undefined;
    try {
      quarantineAndRemoveDir({ targetDir, reason: "stale", hidden: true });
    } catch (error) {
      hiddenError = error as NodeJS.ErrnoException & { dest?: string };
    }
    assert.ok(hiddenError, "expected renameSync to fail in read-only parent");
    assert.ok(hiddenError.dest, "expected error.dest to report quarantine path");
    assert.equal(path.dirname(hiddenError.dest), lockedParent);
    assert.match(path.basename(hiddenError.dest), /^\.slot-0\.stale-[0-9a-f-]{36}$/);

    let visibleError: (NodeJS.ErrnoException & { dest?: string }) | undefined;
    try {
      quarantineAndRemoveDir({ targetDir, reason: "released" });
    } catch (error) {
      visibleError = error as NodeJS.ErrnoException & { dest?: string };
    }
    assert.ok(visibleError, "expected renameSync to fail in read-only parent");
    assert.ok(visibleError.dest, "expected error.dest to report quarantine path");
    assert.equal(path.dirname(visibleError.dest), lockedParent);
    assert.match(path.basename(visibleError.dest), /^slot-0\.released-[0-9a-f-]{36}$/);
  } finally {
    chmodSync(lockedParent, 0o700);
  }
}));

test("isExistingDestination and isMissingPath classify POSIX errno codes", () => {
  assert.equal(isExistingDestination({ code: "EEXIST" }), true);
  assert.equal(isExistingDestination({ code: "ENOTEMPTY" }), true);
  assert.equal(isExistingDestination({ code: "ENOENT" }), false);
  assert.equal(isExistingDestination({ code: "EACCES" }), false);
  assert.equal(isExistingDestination(null), false);
  assert.equal(isExistingDestination(undefined), false);

  assert.equal(isMissingPath({ code: "ENOENT" }), true);
  assert.equal(isMissingPath({ code: "EEXIST" }), false);
  assert.equal(isMissingPath({ code: "ENOTEMPTY" }), false);
  assert.equal(isMissingPath(null), false);
  assert.equal(isMissingPath(undefined), false);
});
