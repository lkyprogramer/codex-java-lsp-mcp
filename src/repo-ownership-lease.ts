// input: Canonical repository roots and process identity metadata.
// output: Cross-process exclusive ownership leases for static index state.
// pos: Fail-closed safety boundary shared by stdio compatibility and HTTP daemon runtimes.
import { createHash, randomUUID } from "node:crypto";
import { execFile, execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { access, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { readRuntimeBuild } from "./build-info.js";
import type { DeadlineBudget } from "./runtime/deadline-budget.js";
import { canonicalPath } from "./path-utils.js";
import { repoCacheBase, repoCacheRoot, resolveConfiguredBase } from "./repo-layout.js";

const execFileAsync = promisify(execFile);

const OWNER_FILE = "owner.json";
const OWNERSHIP_MUTEX_FILE = ".ownership-mutex.sqlite";
const OWNERSHIP_MUTEX_BUSY_TIMEOUT_MS = 5000;

export type RepoOwnerTransport = "stdio" | "streamable_http";

export type RepoOwnershipJdtlsState = {
  state: "starting";
  updatedAt: string;
} | {
  state: "running";
  pid: number;
  processStartIdentity: string;
  updatedAt: string;
};

export type RepoOwnershipMetadata = {
  schemaVersion: 1;
  repoRoot: string;
  ownerToken: string;
  pid: number;
  processStartIdentity: string;
  transport: RepoOwnerTransport;
  buildSha: string;
  acquiredAt: string;
  jdtls?: RepoOwnershipJdtlsState;
};

export type RepoOwnershipLease = {
  readonly metadata: RepoOwnershipMetadata;
  readonly lockPath: string;
  release(): void;
};

export type RepoOwnershipProvider = {
  acquire(repoRoot: string): RepoOwnershipLease;
  acquireAsync?(repoRoot: string): Promise<RepoOwnershipLease>;
};

/** Coordinates runtime retries with pending ownership operations in a single manager. */
export class RuntimeOwnership {
  private readonly cleanup = new Map<string, Promise<void>>();

  constructor(
    private readonly provider: RepoOwnershipProvider | undefined,
    private readonly isHeld: (lockPath: string) => boolean
  ) {}

  async acquire(root: string, budget: DeadlineBudget, signal: AbortSignal): Promise<RepoOwnershipLease | undefined> {
    if (!this.provider) return undefined;
    // Same-process handles share a lock. A timed-out acquisition must finish releasing
    // it before a retry can take it, including while the retry is still probing layout.
    const previous = this.cleanup.get(root);
    if (previous) {
      await waitForRuntimeCreation(previous, budget, "runtime.ownership.cleanup", signal);
    }
    signal.throwIfAborted();
    budget.throwIfExpired("runtime.ownership");
    if (!this.provider.acquireAsync) return this.provider.acquire(root);
    const acquiring = this.provider.acquireAsync(root);
    try {
      return await waitForRuntimeCreation(acquiring, budget, "runtime.ownership", signal);
    } catch (error) {
      const cleanup = acquiring.then(
        lease => this.releaseUnregistered(lease),
        () => undefined // Failed acquisition has no lease to release.
      ).finally(() => { this.cleanup.delete(root); });
      this.cleanup.set(root, cleanup);
      throw error;
    }
  }

  async drain(): Promise<void> {
    await Promise.allSettled(this.cleanup.values());
  }

  releaseEntry(entry: { ownership?: RepoOwnershipLease }): void {
    const lease = entry.ownership;
    entry.ownership = undefined;
    this.releaseUnregistered(lease);
  }

  /**
   * A same-process acquire() returns another handle on the one per-repo lock,
   * and release() removes that lock; keep it while a registered entry holds it.
   */
  releaseUnregistered(ownership: RepoOwnershipLease | undefined): void {
    if (!ownership) return;
    if (this.isHeld(ownership.lockPath)) return;
    try {
      ownership.release();
    } catch {
      // Best-effort, as in shutdownAll; the creation error is the one to report.
    }
  }
}

/** End a creation wait without assuming the underlying operation can be cancelled. */
export async function waitForRuntimeCreation<T>(
  operation: Promise<T>, budget: DeadlineBudget, stage: string, signal: AbortSignal
): Promise<T> {
  let abort: (() => void) | undefined;
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
  });
  try {
    return await budget.race(stage, Promise.race([operation, cancelled]));
  } finally {
    if (abort) signal.removeEventListener("abort", abort);
  }
}

export type RepoOwnerLiveness = "alive" | "dead" | "unknown";

export type RepoOwnershipManagerOptions = {
  baseDir?: string;
  cacheBase?: string;
  transport: RepoOwnerTransport;
  buildSha?: string;
  ownerToken?: string;
  pid?: number;
  processStartIdentity?: string;
  now?: () => Date;
  ownerLiveness?: (metadata: RepoOwnershipMetadata) => RepoOwnerLiveness;
};

export class RepoOwnershipConflictError extends Error {
  constructor(repoRoot: string, owner: RepoOwnershipMetadata, readonly liveness: Exclude<RepoOwnerLiveness, "dead">) {
    super(`Repository runtime is already owned: ${repoRoot} (pid=${owner.pid}, transport=${owner.transport}, build=${owner.buildSha}, liveness=${liveness}).`);
    this.name = "RepoOwnershipConflictError";
  }
}

export class RepoOwnershipOrphanJdtlsError extends Error {
  constructor(repoRoot: string, readonly liveness: Exclude<RepoOwnerLiveness, "dead">) {
    super(`Repository ownership owner is dead, but its recorded JDT LS state is ${liveness}; refusing to reclaim the legacy workspace for ${repoRoot}.`);
    this.name = "RepoOwnershipOrphanJdtlsError";
  }
}

export class RepoOwnershipManager implements RepoOwnershipProvider {
  private readonly baseDir: string;
  private readonly transport: RepoOwnerTransport;
  private readonly buildSha: string;
  private readonly ownerToken: string;
  private readonly pid: number;
  private readonly processStartIdentity: string;
  private readonly now: () => Date;
  private readonly ownerLiveness: (metadata: RepoOwnershipMetadata) => RepoOwnerLiveness;
  private readonly ownerLivenessAsync: (metadata: RepoOwnershipMetadata) => Promise<RepoOwnerLiveness>;

  // Read legacy child metadata only to protect old workspaces during upgrade. Never signal a PID.
  private readonly cacheBase: string;

  constructor(options: RepoOwnershipManagerOptions) {
    this.baseDir = repoOwnershipBase(options.baseDir);
    this.transport = options.transport;
    this.buildSha = options.buildSha ?? readRuntimeBuild().gitSha;
    this.ownerToken = options.ownerToken ?? randomUUID();
    this.pid = options.pid ?? process.pid;
    this.processStartIdentity = options.processStartIdentity ?? processIdentity(this.pid);
    this.now = options.now ?? (() => new Date());
    const customOwnerLiveness = options.ownerLiveness;
    this.ownerLiveness = customOwnerLiveness ?? ownerProcessLiveness;
    this.ownerLivenessAsync = customOwnerLiveness
      ? async metadata => customOwnerLiveness(metadata)
      : ownerProcessLivenessAsync;
    this.cacheBase = options.cacheBase
      ? resolveConfiguredBase(options.cacheBase, "RepoOwnershipManager.cacheBase")
      : repoCacheBase();
  }

  lockPath(repoRoot: string): string {
    const root = canonicalPath(repoRoot);
    return ownershipLockPath(this.baseDir, root);
  }

  acquire(repoRoot: string): RepoOwnershipLease {
    const root = canonicalPath(repoRoot);
    mkdirSync(this.baseDir, { recursive: true, mode: 0o700 });
    const lockPath = this.lockPath(root);
    const metadata: RepoOwnershipMetadata = {
      schemaVersion: 1,
      repoRoot: root,
      ownerToken: this.ownerToken,
      pid: this.pid,
      processStartIdentity: this.processStartIdentity,
      transport: this.transport,
      buildSha: this.buildSha,
      acquiredAt: this.now().toISOString()
    };

    for (let attempt = 0; attempt < 8; attempt += 1) {
      if (publishCandidateLock(this.baseDir, lockPath, metadata)) {
        return new FileRepoOwnershipLease(lockPath, metadata);
      }

      const current = readOwner(lockPath);
      if (!current) {
        if (!existsSync(lockPath)) {
          continue;
        }
        throw new Error(`Repository ownership is unreadable; refusing to steal unknown owner: ${lockPath}`);
      }
      if (current.repoRoot !== root) {
        throw new Error(`Repository ownership key collision; refusing unsafe reuse: ${lockPath}`);
      }
      if (isSameOwner(current, metadata)) {
        return new FileRepoOwnershipLease(lockPath, current);
      }
      const liveness = this.ownerLiveness(current);
      if (liveness !== "dead") {
        throw new RepoOwnershipConflictError(root, current, liveness);
      }
      const jdtlsLiveness = this.inspectLegacyChild(root, current);
      if (jdtlsLiveness !== "dead") {
        throw new RepoOwnershipOrphanJdtlsError(root, jdtlsLiveness);
      }
      const reclaimed = this.reclaimConfirmedDeadOwner(lockPath, current, metadata);
      if (reclaimed) {
        return reclaimed;
      }
    }
    throw new Error(`Unable to acquire repository ownership after concurrent retries: ${root}`);
  }

  private reclaimConfirmedDeadOwner(
    lockPath: string,
    observed: RepoOwnershipMetadata,
    metadata: RepoOwnershipMetadata
  ): RepoOwnershipLease | undefined {
    return withOwnershipMutex(this.baseDir, () => {
      const confirmed = readOwner(lockPath);
      if (!confirmed) {
        if (!existsSync(lockPath)) {
          return undefined;
        }
        throw new Error(`Repository ownership is unreadable; refusing to steal unknown owner: ${lockPath}`);
      }
      if (!isSameOwner(confirmed, observed)) {
        return undefined;
      }
      if (!quarantineStaleLock(lockPath)) {
        return undefined;
      }
      if (publishCandidateLock(this.baseDir, lockPath, metadata)) {
        return new FileRepoOwnershipLease(lockPath, metadata);
      }
      return undefined;
    });
  }

  async acquireAsync(repoRoot: string): Promise<RepoOwnershipLease> {
    const root = canonicalPath(repoRoot);
    await mkdir(this.baseDir, { recursive: true, mode: 0o700 });
    const lockPath = this.lockPath(root);
    const metadata: RepoOwnershipMetadata = {
      schemaVersion: 1,
      repoRoot: root,
      ownerToken: this.ownerToken,
      pid: this.pid,
      processStartIdentity: this.processStartIdentity,
      transport: this.transport,
      buildSha: this.buildSha,
      acquiredAt: this.now().toISOString()
    };

    for (let attempt = 0; attempt < 8; attempt += 1) {
      const candidate = await mkdtemp(path.join(this.baseDir, `.${path.basename(lockPath)}.candidate-`));
      try {
        await writeFile(path.join(candidate, OWNER_FILE), `${JSON.stringify(metadata, null, 2)}\n`, {
          encoding: "utf8",
          mode: 0o600,
          flag: "wx"
        });
        try {
          await rename(candidate, lockPath);
          return new FileRepoOwnershipLease(lockPath, metadata);
        } catch (error) {
          if (!isExistingDestination(error)) {
            throw error;
          }
        }
      } finally {
        await rm(candidate, { recursive: true, force: true }).catch(() => undefined);
      }

      const current = await readOwnerAsync(lockPath);
      if (!current) {
        if (!(await pathExistsAsync(lockPath))) {
          continue;
        }
        throw new Error(`Repository ownership is unreadable; refusing to steal unknown owner: ${lockPath}`);
      }
      if (current.repoRoot !== root) {
        throw new Error(`Repository ownership key collision; refusing unsafe reuse: ${lockPath}`);
      }
      if (isSameOwner(current, metadata)) {
        return new FileRepoOwnershipLease(lockPath, current);
      }
      const liveness = await this.ownerLivenessAsync(current);
      if (liveness !== "dead") {
        throw new RepoOwnershipConflictError(root, current, liveness);
      }
      const jdtlsLiveness = await this.inspectLegacyChildAsync(root, current);
      if (jdtlsLiveness !== "dead") {
        throw new RepoOwnershipOrphanJdtlsError(root, jdtlsLiveness);
      }
      // Both writers must recheck the observed owner under the same cross-process mutex.
      const reclaimed = this.reclaimConfirmedDeadOwner(lockPath, current, metadata);
      if (reclaimed) {
        return reclaimed;
      }
    }
    throw new Error(`Unable to acquire repository ownership after concurrent retries: ${root}`);
  }

  private inspectLegacyChild(repoRoot: string, owner: RepoOwnershipMetadata): RepoOwnerLiveness {
    const jdtls = owner.jdtls;
    if (!jdtls) {
      return recordedJdtlsLiveness(repoRoot, this.cacheBase);
    }
    if (jdtls.state === "starting") {
      // The prior process may have died between spawn() and recording a child PID.
      // Reclaiming here would permit a second JVM to reuse the same Eclipse workspace.
      return "unknown";
    }
    return processLiveness(jdtls.pid, jdtls.processStartIdentity);
  }

  private async inspectLegacyChildAsync(repoRoot: string, owner: RepoOwnershipMetadata): Promise<RepoOwnerLiveness> {
    const jdtls = owner.jdtls;
    if (!jdtls) {
      return recordedJdtlsLivenessAsync(repoRoot, this.cacheBase);
    }
    if (jdtls.state === "starting") {
      return "unknown";
    }
    return processLivenessAsync(jdtls.pid, jdtls.processStartIdentity);
  }
}

export function repoOwnershipBase(explicitBase?: string, fallbackCacheBase?: string): string {
  const configuredBase = explicitBase ?? process.env.JAVA_LSP_OWNERSHIP_BASE;
  if (configuredBase) {
    return resolveConfiguredBase(
      configuredBase,
      explicitBase ? "RepoOwnershipManager.baseDir" : "JAVA_LSP_OWNERSHIP_BASE"
    );
  }
  const cacheBase = fallbackCacheBase
    ? resolveConfiguredBase(fallbackCacheBase, "WorktreeCacheCleanupOptions.cacheBase")
    : repoCacheBase();
  return path.join(cacheBase, ".ownership");
}

export function processStartIdentityForPid(pid: number): string | undefined {
  return readProcessStartIdentity(pid);
}

class FileRepoOwnershipLease implements RepoOwnershipLease {
  private released = false;

  constructor(
    readonly lockPath: string,
    readonly metadata: RepoOwnershipMetadata
  ) {}


  release(): void {
    if (this.released) {
      return;
    }
    withOwnershipMutex(path.dirname(this.lockPath), () => {
      const current = readOwner(this.lockPath);
      if (!current) {
        if (!existsSync(this.lockPath)) {
          this.released = true;
          return;
        }
        throw new Error(`Repository ownership is unreadable; refusing unsafe release: ${this.lockPath}`);
      }
      if (!isSameOwner(current, this.metadata)) {
        throw new Error(`Repository ownership changed; refusing to release another owner: ${this.lockPath}`);
      }
      const releasedPath = `${this.lockPath}.released-${randomUUID()}`;
      try {
        renameSync(this.lockPath, releasedPath);
      } catch (error) {
        if (isMissingPath(error)) {
          this.released = true;
          return;
        }
        throw error;
      }
      rmSync(releasedPath, { recursive: true, force: true });
      this.released = true;
    });
  }

}

function readOwner(lockPath: string): RepoOwnershipMetadata | undefined {
  try {
    return parseOwnerJson(readFileSync(path.join(lockPath, OWNER_FILE), "utf8"));
  } catch {
    return undefined;
  }
}

async function readOwnerAsync(lockPath: string): Promise<RepoOwnershipMetadata | undefined> {
  try {
    return parseOwnerJson(await readFile(path.join(lockPath, OWNER_FILE), "utf8"));
  } catch {
    return undefined;
  }
}

function parseOwnerJson(raw: string): RepoOwnershipMetadata | undefined {
  const value = JSON.parse(raw) as Partial<RepoOwnershipMetadata>;
  if (value.schemaVersion !== 1
    || typeof value.repoRoot !== "string"
    || typeof value.ownerToken !== "string"
    || typeof value.pid !== "number"
    || typeof value.processStartIdentity !== "string"
    || (value.transport !== "stdio" && value.transport !== "streamable_http")
    || typeof value.buildSha !== "string"
    || typeof value.acquiredAt !== "string") {
    return undefined;
  }
  if (value.jdtls !== undefined && !isJdtlsState(value.jdtls)) {
    return undefined;
  }
  return value as RepoOwnershipMetadata;
}

function isJdtlsState(value: unknown): value is RepoOwnershipJdtlsState {
  if (!value || typeof value !== "object") {
    return false;
  }
  const state = value as Partial<RepoOwnershipJdtlsState>;
  if (state.state === "starting") {
    return typeof state.updatedAt === "string";
  }
  return state.state === "running"
    && Number.isInteger(state.pid)
    && (state.pid as number) > 0
    && typeof state.processStartIdentity === "string"
    && state.processStartIdentity.length > 0
    && typeof state.updatedAt === "string";
}

function withOwnershipMutex<T>(baseDir: string, fn: () => T): T {
  mkdirSync(baseDir, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path.join(baseDir, OWNERSHIP_MUTEX_FILE));
  try {
    db.exec(`PRAGMA busy_timeout=${OWNERSHIP_MUTEX_BUSY_TIMEOUT_MS}`);
    db.exec("BEGIN IMMEDIATE");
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
    }
  } finally {
    db.close();
  }
}

function publishCandidateLock(baseDir: string, lockPath: string, metadata: RepoOwnershipMetadata): boolean {
  const candidate = mkdtempSync(path.join(baseDir, `.${path.basename(lockPath)}.candidate-`));
  try {
    writeFileSync(path.join(candidate, OWNER_FILE), `${JSON.stringify(metadata, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
      flag: "wx"
    });
    try {
      renameSync(candidate, lockPath);
      return true;
    } catch (error) {
      if (isExistingDestination(error)) {
        return false;
      }
      throw error;
    }
  } finally {
    if (existsSync(candidate)) {
      rmSync(candidate, { recursive: true, force: true });
    }
  }
}

function isSameOwner(a: RepoOwnershipMetadata, b: RepoOwnershipMetadata): boolean {
  return a.ownerToken === b.ownerToken
    && a.pid === b.pid
    && a.processStartIdentity === b.processStartIdentity;
}

function quarantineStaleLock(lockPath: string): boolean {
  const stalePath = `${lockPath}.stale-${randomUUID()}`;
  try {
    renameSync(lockPath, stalePath);
  } catch (error) {
    if (isMissingPath(error)) {
      return false;
    }
    throw error;
  }
  rmSync(stalePath, { recursive: true, force: true });
  return true;
}

async function pathExistsAsync(targetPath: string): Promise<boolean> {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
}

function ownershipLockPath(baseDir: string, repoRoot: string): string {
  const key = createHash("sha256").update(repoRoot).digest("hex");
  return path.join(baseDir, `${key}.lock`);
}

function processIdentity(pid: number): string {
  return readProcessStartIdentity(pid) ?? `pid-only:${pid}`;
}

type ParsedProcessStatus = {
  stat: string;
  startIdentity: string;
};

export function parsePsStatAndLstart(output: string): ParsedProcessStatus | undefined {
  const trimmed = output.trim();
  if (!trimmed) {
    return undefined;
  }
  const match = /^(\S+)\s+(.+)$/.exec(trimmed);
  if (!match) {
    return undefined;
  }
  const stat = match[1];
  const lstart = match[2].trim();
  if (!stat || !lstart) {
    return undefined;
  }
  return { stat, startIdentity: `ps:${lstart}` };
}

function readProcessStatusSync(pid: number): ParsedProcessStatus | undefined {
  try {
    const output = execFileSync("ps", ["-o", "stat=,lstart=", "-p", String(pid)], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"]
    });
    return parsePsStatAndLstart(output);
  } catch {
    return undefined;
  }
}

async function readProcessStatusAsync(pid: number): Promise<ParsedProcessStatus | undefined> {
  try {
    const { stdout } = await execFileAsync("ps", ["-o", "stat=,lstart=", "-p", String(pid)], {
      encoding: "utf8"
    });
    return parsePsStatAndLstart(stdout);
  } catch {
    return undefined;
  }
}

function readProcessStartIdentity(pid: number): string | undefined {
  return readProcessStatusSync(pid)?.startIdentity;
}

function probePidExistence(pid: number): "present" | "dead" | "unknown" {
  try {
    process.kill(pid, 0);
    return "present";
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH" ? "dead" : "unknown";
  }
}

function classifyOwnerLiveness(
  pid: number,
  expectedIdentity: string,
  status: ParsedProcessStatus | undefined
): RepoOwnerLiveness {
  if (status?.stat.startsWith("Z")) {
    return "dead";
  }
  if (!status && probePidExistence(pid) === "dead") {
    return "dead";
  }
  if (!expectedIdentity.startsWith("ps:")) {
    return "alive";
  }
  if (!status) {
    return "unknown";
  }
  return status.startIdentity === expectedIdentity ? "alive" : "dead";
}

function classifyProcessLiveness(
  pid: number,
  expectedIdentity: string | undefined,
  status: ParsedProcessStatus | undefined
): RepoOwnerLiveness {
  if (status?.stat.startsWith("Z")) {
    return "dead";
  }
  if (!status && probePidExistence(pid) === "dead") {
    return "dead";
  }
  if (!expectedIdentity || !status) {
    return "unknown";
  }
  return status.startIdentity === expectedIdentity ? "alive" : "dead";
}

function ownerProcessLiveness(metadata: RepoOwnershipMetadata): RepoOwnerLiveness {
  const probe = probePidExistence(metadata.pid);
  if (probe !== "present") {
    return probe;
  }
  return classifyOwnerLiveness(metadata.pid, metadata.processStartIdentity, readProcessStatusSync(metadata.pid));
}

async function ownerProcessLivenessAsync(metadata: RepoOwnershipMetadata): Promise<RepoOwnerLiveness> {
  const probe = probePidExistence(metadata.pid);
  if (probe !== "present") {
    return probe;
  }
  return classifyOwnerLiveness(metadata.pid, metadata.processStartIdentity, await readProcessStatusAsync(metadata.pid));
}

function recordedJdtlsLiveness(repoRoot: string, cacheBase: string): RepoOwnerLiveness {
  const cacheRoot = repoCacheRoot(repoRoot, cacheBase);
  const metadata = readRecordedJdtlsMetadata(cacheRoot);
  if (metadata) {
    return processLiveness(metadata.pid, metadata.processStartIdentity);
  }
  // A JDT workspace lock without a trustworthy child identity is ambiguous:
  // after a daemon crash, releasing this root would allow a second JVM to use
  // the same -data directory. Treat it as unknown until an operator clears it.
  return existsSync(path.join(cacheRoot, "workspace", ".metadata", ".lock")) ? "unknown" : "dead";
}

async function recordedJdtlsLivenessAsync(repoRoot: string, cacheBase: string): Promise<RepoOwnerLiveness> {
  const cacheRoot = repoCacheRoot(repoRoot, cacheBase);
  const metadata = await readRecordedJdtlsMetadataAsync(cacheRoot);
  if (metadata) {
    return processLivenessAsync(metadata.pid, metadata.processStartIdentity);
  }
  return (await pathExistsAsync(path.join(cacheRoot, "workspace", ".metadata", ".lock"))) ? "unknown" : "dead";
}

function readRecordedJdtlsMetadata(cacheRoot: string): { pid: number; processStartIdentity?: string } | undefined {
  try {
    return parseRecordedJdtlsMetadata(readFileSync(path.join(cacheRoot, "repo-meta.json"), "utf8"));
  } catch {
    return undefined;
  }
}

async function readRecordedJdtlsMetadataAsync(
  cacheRoot: string
): Promise<{ pid: number; processStartIdentity?: string } | undefined> {
  try {
    return parseRecordedJdtlsMetadata(await readFile(path.join(cacheRoot, "repo-meta.json"), "utf8"));
  } catch {
    return undefined;
  }
}

function parseRecordedJdtlsMetadata(raw: string): { pid: number; processStartIdentity?: string } | undefined {
  const parsed = JSON.parse(raw) as {
    jdtlsPid?: unknown;
    jdtlsProcessStartIdentity?: unknown;
  };
  if (!Number.isInteger(parsed.jdtlsPid) || (parsed.jdtlsPid as number) <= 0) {
    return undefined;
  }
  return {
    pid: parsed.jdtlsPid as number,
    ...(typeof parsed.jdtlsProcessStartIdentity === "string"
      ? { processStartIdentity: parsed.jdtlsProcessStartIdentity }
      : {})
  };
}

function processLiveness(pid: number, expectedIdentity?: string): RepoOwnerLiveness {
  const probe = probePidExistence(pid);
  if (probe !== "present") {
    return probe;
  }
  return classifyProcessLiveness(pid, expectedIdentity, readProcessStatusSync(pid));
}

export async function processLivenessAsync(pid: number, expectedIdentity?: string): Promise<RepoOwnerLiveness> {
  const probe = probePidExistence(pid);
  if (probe !== "present") {
    return probe;
  }
  return classifyProcessLiveness(pid, expectedIdentity, await readProcessStatusAsync(pid));
}

function isExistingDestination(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "EEXIST" || code === "ENOTEMPTY";
}

function isMissingPath(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}
