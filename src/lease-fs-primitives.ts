// input: SQLite mutex paths, atomic target directory specs, and POSIX error values.
// output: Shared cross-process SQLite mutex, atomic directory staging, quarantine removal, and errno helpers.
// pos: Internal filesystem/SQLite concurrency primitives shared by cross-process-lease.ts and repo-ownership-lease.ts.
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const DEFAULT_BUSY_TIMEOUT_MS = 5000;

type SqliteMutexOptions = {
  dbPath: string;
  dirMode?: number;
  busyTimeoutMs?: number;
  reentrancyGuard?: { active: boolean };
};

type PublishAtomicDirOptions = {
  targetDir: string;
  metadataFile: string;
  metadataContent: string;
  fileMode?: number;
  ensureParentDir?: boolean;
};

type QuarantineDirOptions = {
  targetDir: string;
  reason: "stale" | "released";
  hidden?: boolean;
};

/**
 * Serializes critical sections across processes using a synchronous SQLite
 * BEGIN IMMEDIATE transaction. Supports optional in-process reentrancy guard
 * and parent directory mode.
 */
export function withSqliteMutex<T>(options: SqliteMutexOptions, fn: () => T): T {
  const { dbPath, dirMode, busyTimeoutMs = DEFAULT_BUSY_TIMEOUT_MS, reentrancyGuard } = options;
  if (reentrancyGuard?.active) return fn();
  mkdirSync(
    path.dirname(dbPath),
    dirMode === undefined ? { recursive: true } : { recursive: true, mode: dirMode }
  );
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`PRAGMA busy_timeout=${busyTimeoutMs}`);
    db.exec("BEGIN IMMEDIATE");
    if (reentrancyGuard) reentrancyGuard.active = true;
    try {
      const result = fn();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // The connection may already have aborted the transaction.
      }
      throw error;
    } finally {
      if (reentrancyGuard) reentrancyGuard.active = false;
    }
  } finally {
    db.close();
  }
}

/**
 * Atomically publishes a new directory by staging `metadataFile` inside a
 * sibling candidate directory and renaming it into `targetDir`.
 * Returns `false` when `targetDir` already exists (`EEXIST` or `ENOTEMPTY`).
 */
export function publishAtomicDir(options: PublishAtomicDirOptions): boolean {
  const { targetDir, metadataFile, metadataContent, fileMode, ensureParentDir } = options;
  const parentDir = path.dirname(targetDir);
  if (ensureParentDir) {
    mkdirSync(parentDir, { recursive: true });
  }
  const candidate = mkdtempSync(path.join(parentDir, `.${path.basename(targetDir)}.candidate-`));
  try {
    writeFileSync(
      path.join(candidate, metadataFile),
      metadataContent,
      fileMode === undefined
        ? { encoding: "utf8", flag: "wx" }
        : { encoding: "utf8", mode: fileMode, flag: "wx" }
    );
    try {
      renameSync(candidate, targetDir);
      return true;
    } catch (error) {
      if (isExistingDestination(error)) return false;
      throw error;
    }
  } finally {
    if (existsSync(candidate)) {
      rmSync(candidate, { recursive: true, force: true });
    }
  }
}

/**
 * Atomically renames `targetDir` to a unique sibling quarantine path before
 * deleting it recursively. Returns `false` if `targetDir` was already missing.
 */
export function quarantineAndRemoveDir(options: QuarantineDirOptions): boolean {
  const { targetDir, reason, hidden = false } = options;
  const quarantineDir = hidden
    ? path.join(path.dirname(targetDir), `.${path.basename(targetDir)}.${reason}-${randomUUID()}`)
    : `${targetDir}.${reason}-${randomUUID()}`;
  try {
    renameSync(targetDir, quarantineDir);
  } catch (error) {
    if (isMissingPath(error)) return false;
    throw error;
  }
  rmSync(quarantineDir, { recursive: true, force: true });
  return true;
}

export function isExistingDestination(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
  return code === "EEXIST" || code === "ENOTEMPTY";
}

export function isMissingPath(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null | undefined)?.code === "ENOENT";
}
