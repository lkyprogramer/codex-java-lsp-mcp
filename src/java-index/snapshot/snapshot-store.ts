// input: sealed candidates, verified captures and the tracker's current workspace state.
// output: atomic workspace bindings, leases on sealed snapshots, and real deletion of unreferenced ones.
// pos: MAC-07 SnapshotStore (contract §2.7). One store per owner: publish, noop, zero-diff bind and
//      reclaim decisions are serialized here; requests, query workers, candidate scans, builder bases
//      and publishing candidates all hold the same kind of lease. MAC-09: sweep() is one GC cycle over
//      the store's own objects (snapshots/, jobs/, workspaces/), each through the same tryReclaim decision.
//      MAC-12 (plan B): a delta candidate is published before its full verification; verified/ holds the
//      verdicts. A FAILED snapshot, and every unverified one built on it, is quarantined, never a base.
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import type { Dirent } from "node:fs";
import path from "node:path";
import { cloneSealedDatabase } from "../../mac-platform/clonefile.js";
import { SCHEMA_VERSION } from "../sql/schema.js";
import type { SnapshotManifest } from "../sql/snapshot-manifest.js";
import { BINDING_FILE, BINDING_FORMAT, readBinding, removeStaleBindingTmp, sameRoot, workspaceDir, writeBinding, type RootIdentity, type WorkspaceBinding } from "./binding.js";
import { DEFAULT_QUARANTINE_RETENTION_MS, type InvalidBindingEntry, type QuarantineReason, type QuarantineRecord } from "./quarantine.js";
import { SeedDigests } from "./seed-digest.js";
import { recordSnapshotPublication, type PublicationDetails } from "./publication-history.js";
import { assertId, DB_FILE, mac1Layout, MANIFEST_FILE, newSnapshotId, readSealedManifest, readVerification, sealJobDatabase, syncDir, verificationEntries,
  verificationFile, verifyDatabaseFile, writeVerification, type FaultHook, type Mac1Layout, type SealTimings, type SeedDigest, type VerificationRecord } from "./seal.js";

/**
 * Retained seed bases in all, one per workspace: the snapshot it left on its last switch beyond the
 * delta closure limit (a branch checkout). A full build costs minutes; a retained seed costs one
 * snapshot of disk until it is displaced, the owner restarts, or the cache volume runs low
 * (IndexOwner.ensureDiskHeadroom releases them).
 */
export const MAX_RETAINED_SEEDS = 4;

export type LeasePurpose = "request" | "query-worker" | "candidate-scan" | "base" | "publish" | "verify";
export type SnapshotLease = { readonly snapshotId: string; readonly purpose: LeasePurpose; readonly dbPath: string; release(): void };

/** What the tracker currently holds for a workspace (in memory, never persisted as FRESH). */
export type TrackedWorkspace = { root: RootIdentity; workspaceGeneration: number; trackerEpoch: string };

/** The confirmation a publish, noop or zero-diff bind asks for, frozen at dispatch. */
export type BindPlan = {
  /** A checkout can change between speculative capture and the binding rename. */
  checkCheckout?: () => void;
  workspaceId: string;
  workspaceGeneration: number;
  trackerEpoch: string;
  /** The binding version seen at dispatch; 0 when the workspace had none. */
  bindingVersion: number;
  coveredThroughSeq: number;
  root: RootIdentity;
  captureId: string;
  contentManifestId: string;
  buildKey: string;
};

export type RejectReason = "not-tracked" | "generation" | "tracker-epoch" | "root" | "binding-version" | "watermark"
  | "capture" | "content" | "build-key" | "no-binding" | "job-state" | "base-failed";
export class BindRejected extends Error {
  constructor(readonly reason: RejectReason, message: string) { super(`${reason}: ${message}`); }
}

export type BuildJob = {
  readonly jobId: string;
  readonly workspaceId: string;
  readonly captureId: string;
  readonly dir: string;
  /** The private, writable database the builder fills (absent until written or cloned). */
  readonly dbPath: string;
  state: "OPEN" | "SEALED" | "FINISHED";
  /** The sealed base cloned into this job: its seal is a delta seal, and it fails with that base. */
  baseSnapshotId?: string;
  /** Fixed before sealing starts, so a half-sealed candidate is already in flight. */
  snapshotId?: string;
  manifest?: SnapshotManifest;
  /** Filled while sealing: the per-step profile. */
  sealTimings?: SealTimings;
};

export type ReclaimTarget = { snapshotId: string } | { jobId: string } | { workspaceId: string };
type QuarantinedEntry = {
  binding?: WorkspaceBinding;
  reason: QuarantineReason;
  message: string;
  quarantinedAt: number;
};
type ExpiredBinding = { binding: WorkspaceBinding; stillEligible: () => boolean };
/**
 * `tracked`: a running tracker serves the binding's root; `root-live` / `root-unconfirmed`: the root still is, or may be, that workspace;
 * `retained`: an unbound snapshot this incarnation keeps as a seed base (retainSeed).
 */
export type ReclaimReason = "bound" | "leased" | "in-flight" | "missing" | "tracked" | "root-live" | "root-unconfirmed" | "root-renumbered" | "retained";
export type ReclaimResult = { reclaimed: true } | { reclaimed: false; reason: ReclaimReason };

/** One GC cycle: what was deleted, and how many store objects each refusal kept. */
export type SweepReport = { snapshots: string[]; jobs: string[]; workspaces: string[]; records: string[];
  leasedTargets: ReclaimTarget[]; kept: Partial<Record<ReclaimReason, number>> };

/** One background verification: the verdict, and the workspaces a failure took out of service. */
export type VerifyResult = { result: "VERIFIED" } | { result: "FAILED"; error: string; quarantined: string[] };

export type RecoveryReport = {
  bindings: Array<{ workspaceId: string; snapshotId: string; bindingVersion: number }>;
  /** bindingVersion is the CAS base the replacing publish must carry (absent when the file did not parse). */
  invalidBindings: InvalidBindingEntry[];
  removedBindingTmp: string[];
  unboundSnapshots: string[];
  staleJobs: string[];
  /** Served snapshots without a verdict yet: the background verifier's first work. */
  unverified: string[];
  /** Entries that are not store objects (e.g. Finder's .DS_Store): left alone, never served or deleted. */
  ignored: string[];
};

export type SnapshotStoreOptions = {
  /** Before any binding write or deletion: this process must still be the owner (assertOwnerLock). */
  assertOwner?: () => void;
  /** Test seam: called at each publish boundary; may throw or kill the process. */
  faultAt?: FaultHook;
  /** Validation barrier before the worker starts or after the first streaming chunk. */
  onSeedDigest?: (file: string, signal: AbortSignal, bytesRead: number) => Promise<void>;
  /**
   * For this long after open, a binding whose root still opens at its path with its recorded inode,
   * only on another device number, is kept rather than reclaimed as gone. The device number of a
   * volume can change across a restart; the workspace then gets a new workspaceId, and its first
   * round seed-binds this binding's snapshot by hash (seedCandidates) instead of rebuilding in full.
   * A replaced checkout (another inode) or a missing root is reclaimed as before. Default 0.
   */
  renumberedGraceMs?: number;
  /** Retention window before failed-verification and damaged-manifest quarantines are reclaimed on live roots. */
  quarantineRetentionMs?: number;
  /** Clock seam (wall ms) for quarantine timestamps and TTL expiration. */
  now?: () => number;
};

export class SnapshotStore {
  readonly layout: Mac1Layout;
  private readonly digests: SeedDigests;
  private readonly bindings = new Map<string, WorkspaceBinding>();
  /** Bindings that failed verification or recovery: not served; their version stays the CAS base until rebound or reclaimed. */
  private readonly quarantined = new Map<string, QuarantinedEntry>();
  private readonly tracked = new Map<string, TrackedWorkspace>();
  private readonly leases = new Map<string, Set<SnapshotLease>>();
  private readonly reclaiming = new Set<string>();
  /** Unlinked bindings are never served. Keep their snapshots until the unlink is durable. */
  private readonly pendingUnlinks = new Map<string, string>();
  private readonly workspaceUnlinking = new Set<string>();
  private readonly jobs = new Map<string, BuildJob>();
  /** Verdicts by snapshotId (verified/); absent: not verified yet. */
  private readonly verdicts = new Map<string, VerificationRecord>();
  /** Snapshots whose VERIFIED verdict a query error already put in doubt (doubtVerified). */
  private readonly doubted = new Set<string>();
  /**
   * Lineage of this incarnation: the base each delta snapshot ("s-…") or open job ("job:<id>") was
   * cloned from. An unverified node fails with its base. A forgotten node's children are relinked
   * to its own base, so a later failure upstream still reaches them.
   */
  private readonly bases = new Map<string, string>();
  /** Nodes a failure already reached (set eagerly, so relinking can never lose them). */
  private readonly tainted = new Set<string>();
  /**
   * Superseded snapshots kept as seed bases, oldest first: at most one per workspace and
   * MAX_RETAINED_SEEDS in all. Memory only: after a restart they are ordinary unbound
   * snapshots and the first sweep reclaims them.
   */
  private readonly retained = new Map<string, { workspaceId: string; buildKey: string }>();
  private queue: Promise<unknown> = Promise.resolve();

  /** performance.now() until which a renumbered root's binding is kept (SnapshotStoreOptions.renumberedGraceMs). */
  private readonly renumberedUntil: number;

  private constructor(readonly cacheRoot: string, private readonly options: SnapshotStoreOptions) {
    this.layout = mac1Layout(cacheRoot);
    this.digests = new SeedDigests(this, options.onSeedDigest);
    this.renumberedUntil = performance.now() + (options.renumberedGraceMs ?? 0);
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  private quarantineRetentionMs(): number {
    return this.options.quarantineRetentionMs ?? DEFAULT_QUARANTINE_RETENTION_MS;
  }

  private toQuarantineRecord(workspaceId: string, entry: QuarantinedEntry): QuarantineRecord {
    return {
      workspaceId,
      ...(entry.binding ? {
        canonicalRoot: entry.binding.root.canonicalRoot,
        snapshotId: entry.binding.snapshotId,
        bindingVersion: entry.binding.bindingVersion
      } : {}),
      reason: entry.reason,
      message: entry.message,
      quarantinedAt: entry.quarantinedAt
    };
  }

  private isQuarantineExpired(entry: QuarantinedEntry): boolean {
    return this.now() - entry.quarantinedAt >= this.quarantineRetentionMs();
  }

  /** Open the store and recover: tmp bindings are dropped, every binding is verified against its manifest. */
  static async open(cacheRoot: string, options: SnapshotStoreOptions = {}): Promise<{ store: SnapshotStore; recovery: RecoveryReport }> {
    const store = new SnapshotStore(cacheRoot, options);
    const { layout } = store;
    for (const directory of [layout.root, layout.owner, layout.snapshots, layout.workspaces, layout.jobs, layout.verified]) await mkdir(directory, { recursive: true });
    const recovery: RecoveryReport = { bindings: [], invalidBindings: [], removedBindingTmp: [], unboundSnapshots: [], staleJobs: [], unverified: [], ignored: [] };
    const objects = async (directory: string): Promise<string[]> => {
      const entries: Dirent[] = await readdir(directory, { withFileTypes: true });
      const ids: string[] = [];
      for (const entry of entries) {
        if (entry.isDirectory() && /^[A-Za-z0-9_-]{8,128}$/.test(entry.name)) ids.push(entry.name);
        else recovery.ignored.push(path.relative(layout.root, path.join(directory, entry.name)));
      }
      return ids.sort();
    };
    const { records, foreign } = await verificationEntries(layout);
    for (const name of foreign) recovery.ignored.push(path.join("verified", name));
    for (const snapshotId of records) {
      try { store.verdicts.set(snapshotId, (await readVerification(layout, snapshotId))!); }
      catch { /* unreadable: not verified; the verifier writes a new one */ }
    }
    for (const workspaceId of await objects(layout.workspaces)) {
      await store.recoverWorkspace(workspaceId, recovery);
    }
    const bound = new Set([...store.bindings.values()].map(binding => binding.snapshotId));
    for (const entry of store.quarantined.values()) if (entry.binding) bound.add(entry.binding.snapshotId);
    recovery.unboundSnapshots = (await objects(layout.snapshots)).filter(name => !bound.has(name));
    recovery.staleJobs = await objects(layout.jobs);
    recovery.unverified = store.unverifiedBound();
    recovery.ignored.sort();
    return { store, recovery };
  }

  private async recoverWorkspace(workspaceId: string, recovery: RecoveryReport): Promise<void> {
    let binding: WorkspaceBinding | undefined;
    let reason: QuarantineReason = "unreadable_binding";
    try {
      recovery.removedBindingTmp.push(...(await removeStaleBindingTmp(this.layout, workspaceId)).map(name => `${workspaceId}/${name}`));
      binding = await readBinding(this.layout, workspaceId);
      if (!binding) return;
      reason = "manifest_mismatch";
      const manifest = await readSealedManifest(this.layout, binding.snapshotId);
      if (manifest.contentManifestId !== binding.contentManifestId || manifest.buildKey !== binding.buildKey) {
        throw new Error("binding does not match its snapshot manifest");
      }
      const verdict = this.verdicts.get(binding.snapshotId);
      if (verdict?.result === "FAILED") {
        reason = "verification_failed";
        throw new Error(`snapshot ${binding.snapshotId} failed verification: ${verdict.error}`);
      }
      if (manifest.schemaVersion !== SCHEMA_VERSION) {
        reason = "incompatible_schema";
        throw new Error(`incompatible snapshot schema ${manifest.schemaVersion}, expected ${SCHEMA_VERSION}`);
      }
      this.bindings.set(workspaceId, binding);
      recovery.bindings.push({ workspaceId, snapshotId: binding.snapshotId, bindingVersion: binding.bindingVersion });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      recovery.invalidBindings.push({
        workspaceId,
        reason,
        error: message,
        ...(binding ? { snapshotId: binding.snapshotId, bindingVersion: binding.bindingVersion } : {})
      });
      this.quarantined.set(workspaceId, { binding, reason, message, quarantinedAt: this.now() });
    }
  }

  // ------------------------------------------------------------ state and leases

  /** The tracker's current truth for a workspace; plans with another generation, epoch or root are rejected. */
  track(workspaceId: string, state: TrackedWorkspace): void {
    assertId("workspaceId", workspaceId);
    this.tracked.set(workspaceId, { root: { ...state.root }, workspaceGeneration: state.workspaceGeneration, trackerEpoch: state.trackerEpoch });
  }

  /** The tracker stopped (retired workspace): its binding stays, judged by its root alone from now on. */
  untrack(workspaceId: string, trackerEpoch?: string): void {
    if (trackerEpoch === undefined || this.tracked.get(workspaceId)?.trackerEpoch === trackerEpoch) this.tracked.delete(workspaceId);
  }

  binding(workspaceId: string): WorkspaceBinding | undefined {
    const binding = this.bindings.get(workspaceId);
    return binding && { ...binding, root: { ...binding.root } };
  }

  boundWorkspaces(): WorkspaceBinding[] {
    return [...this.bindings.values()];
  }

  /** Valid bindings and quarantined bindings with a known root participate in idle observation GC. */
  idleBindings(): WorkspaceBinding[] {
    const quarantined: WorkspaceBinding[] = [];
    for (const entry of this.quarantined.values()) if (entry.binding) quarantined.push(entry.binding);
    return [...this.bindings.values(), ...quarantined];
  }

  private idleBinding(id: string): WorkspaceBinding | undefined {
    return this.bindings.get(id) ?? this.quarantined.get(id)?.binding;
  }

  /** Active quarantined bindings with structured diagnostic metadata, sorted by workspaceId. */
  quarantinedWorkspaces(): QuarantineRecord[] {
    return [...this.quarantined.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([workspaceId, entry]) => this.toQuarantineRecord(workspaceId, entry));
  }

  /** Quarantine metadata for one workspace, if currently quarantined. */
  quarantineOf(workspaceId: string): QuarantineRecord | undefined {
    const entry = this.quarantined.get(workspaceId);
    return entry ? this.toQuarantineRecord(workspaceId, entry) : undefined;
  }

  /** Memory-only lookup for an unstarted workspace's quarantined binding by canonical root. */
  quarantineForRoot(canonicalRoot: string): QuarantineRecord | undefined {
    let best: QuarantineRecord | undefined;
    for (const [workspaceId, entry] of this.quarantined) {
      if (entry.binding?.root.canonicalRoot !== canonicalRoot) continue;
      const record = this.toQuarantineRecord(workspaceId, entry);
      if (!best || record.quarantinedAt > best.quarantinedAt
        || (record.quarantinedAt === best.quarantinedAt && (record.bindingVersion ?? 0) > (best.bindingVersion ?? 0))) {
        best = record;
      }
    }
    return best;
  }

  /** Quarantined bindings with a known root that are eligible for TTL or disk-pressure reclamation. */
  reclaimableQuarantines(options: { ignoreTtl?: boolean } = {}): QuarantineRecord[] {
    const records: QuarantineRecord[] = [];
    for (const [workspaceId, entry] of this.quarantined) {
      if (!entry.binding) continue;
      if (options.ignoreTtl || ((entry.reason === "verification_failed" || entry.reason === "manifest_mismatch") && this.isQuarantineExpired(entry))) {
        records.push(this.toQuarantineRecord(workspaceId, entry));
      }
    }
    return records.sort((left, right) => left.quarantinedAt - right.quarantinedAt || left.workspaceId.localeCompare(right.workspaceId));
  }

  writeIdleObservation(workspaceId: string, observation: { observedAt: number; lastAccessAt?: number }): Promise<void> {
    return this.serial(async () => {
      if (!this.idleBinding(workspaceId)) return;
      this.options.assertOwner?.();
      const file = path.join(workspaceDir(this.layout, workspaceId), "observations.json");
      const tmp = `${file}.tmp`;
      await writeFile(tmp, JSON.stringify(observation) + "\n", { mode: 0o600 });
      await rename(tmp, file);
    });
  }

  /**
   * Distinct snapshots that other workspaces bind under `buildKey`: the sealed bases a workspace without
   * a binding of its own may seed from. Content is judged by hash against its own capture, never assumed.
   */
  seedCandidates(workspaceId: string, buildKey: string, root?: Pick<RootIdentity, "canonicalRoot" | "ino">, contentManifestId?: string, onExact?: (snapshotId: string, count: number) => void, preferred?: string): string[] {
    const own = this.bindings.get(workspaceId)?.snapshotId;
    // Retained seeds first, newest first (the snapshot a workspace left on a branch switch), then siblings.
    const retained = [...this.retained].reverse()
      .filter(([id, entry]) => id !== own && entry.buildKey === buildKey && !this.failed(id) && !this.reclaiming.has(id))
      .map(([id]) => id);
    const ids = new Set<string>();
    const exact = new Set<string>();
    // After the retained seeds, the same checkout under an earlier workspaceId (its volume renumbered:
    // renumberedGraceMs): its snapshot is the likeliest zero-diff seed, and the scan is bounded (MAX_SEED_CANDIDATES).
    const own2 = root ? [...this.bindings].filter(([id, binding]) => id !== workspaceId && binding.buildKey === buildKey
      && !this.failed(binding.snapshotId) && binding.root.canonicalRoot === root.canonicalRoot && binding.root.ino === root.ino)
      .map(([, binding]) => binding.snapshotId) : [];
    // Verified or not: a FAILED verdict quarantines every binding on the snapshot and fails what was cloned from it.
    for (const [id, binding] of this.bindings) if (id !== workspaceId && binding.buildKey === buildKey && !this.failed(binding.snapshotId)) {
      ids.add(binding.snapshotId);
      // Only a ranking hint. The owner still rebases by hash and bindVerified checks the sealed file.
      if (binding.contentManifestId === contentManifestId) exact.add(binding.snapshotId);
    }
    // The scan is bounded: prefer larger time-prefixed IDs so old siblings cannot permanently
    // exclude later bases. This is a locality heuristic; content hashes still decide reuse.
    const priority = preferred && exact.has(preferred) && this.isVerified(preferred) ? [preferred] : [];
    const ranked = [...new Set([...priority, ...exact, ...retained, ...own2, ...[...ids].sort().reverse()])];
    const first = ranked[0];
    if (first && exact.has(first)) onExact?.(first, ranked.length);
    return ranked;
  }

  /**
   * Keep a superseded snapshot as `workspaceId`'s seed base instead of deleting it, so switching back
   * to what it holds can bind or delta from it rather than rebuild in full. A failed (or failing-
   * lineage) snapshot is never retained. Returns the retained snapshots it displaced: the caller
   * reclaims them (the sweep would too).
   */
  retainSeed(snapshotId: string, workspaceId: string, buildKey: string): string[] {
    assertId("snapshotId", snapshotId);
    if (this.failed(snapshotId) || this.reclaiming.has(snapshotId)) return [];
    const evicted: string[] = [];
    for (const [id, entry] of [...this.retained]) {
      if (id === snapshotId || entry.workspaceId === workspaceId) this.retained.delete(id);
      if (id !== snapshotId && entry.workspaceId === workspaceId) evicted.push(id);
    }
    this.retained.set(snapshotId, { workspaceId, buildKey });
    while (this.retained.size > MAX_RETAINED_SEEDS) {
      const oldest = this.retained.keys().next().value!;
      this.retained.delete(oldest);
      evicted.push(oldest);
    }
    return evicted;
  }

  /** Drop every retained seed (disk pressure); the returned snapshots are reclaimable once unleased. */
  releaseRetained(): string[] {
    const ids = [...this.retained.keys()];
    this.retained.clear();
    return ids;
  }

  /** The bindingVersion a plan dispatched now must carry: the served binding's, else a quarantined one's, else 0. */
  bindingVersionOf(workspaceId: string): number {
    return this.bindings.get(workspaceId)?.bindingVersion ?? this.quarantined.get(workspaceId)?.binding?.bindingVersion ?? 0;
  }

  /** The snapshot's background verdict, if any. */
  verification(snapshotId: string): VerificationRecord | undefined {
    return this.verdicts.get(snapshotId);
  }

  /**
   * A served snapshot failed a read in a way only damage explains (SQLite corruption): its VERIFIED
   * verdict no longer stands, so the verifier checks it again (and a FAILED result quarantines it).
   * The verdict file stays until that check overwrites it. Returns whether a verdict was dropped.
   */
  doubtVerified(snapshotId: string): boolean {
    // Once per snapshot per process: damage the file check cannot see (or a misread error) must not
    // turn every failing query into another whole-file verification.
    if (this.doubted.has(snapshotId) || this.verdicts.get(snapshotId)?.result !== "VERIFIED") return false;
    this.doubted.add(snapshotId);
    this.verdicts.delete(snapshotId);
    return true;
  }

  isVerified(snapshotId: string): boolean {
    return this.verdicts.get(snapshotId)?.result === "VERIFIED";
  }

  /** Served (not quarantined) by some workspace. */
  isBound(snapshotId: string): boolean {
    return [...this.bindings.values()].some(binding => binding.snapshotId === snapshotId);
  }

  /** Served snapshots with no verdict yet. */
  unverifiedBound(): string[] {
    return [...new Set([...this.bindings.values()].map(binding => binding.snapshotId))].filter(id => !this.verdicts.has(id)).sort();
  }

  /** FAILED, or unverified and built (in this incarnation) on a failed snapshot. */
  private failed(node: string | undefined): boolean {
    // Acyclic by construction; the bound only guards against a bug turning into a hang.
    for (let id = node, steps = 0; id && steps <= this.bases.size; id = this.bases.get(id), steps += 1) {
      const verdict = this.verdicts.get(id)?.result;
      if (verdict) return verdict === "FAILED";
      if (this.tainted.has(id)) return true;
    }
    return false;
  }

  /** Drop a reclaimed snapshot or finished job from the lineage, relinking its children. */
  private forget(node: string): void {
    const parent = this.bases.get(node);
    const sound = this.isVerified(node);
    for (const [child, base] of this.bases) {
      if (base !== node) continue;
      if (sound || !parent) this.bases.delete(child); else this.bases.set(child, parent);
    }
    this.bases.delete(node);
    this.tainted.delete(node);
  }

  snapshotPath(snapshotId: string): string {
    assertId("snapshotId", snapshotId);
    return path.join(this.layout.snapshots, snapshotId, DB_FILE);
  }

  /** A lease on a sealed snapshot. Marked-for-deletion and missing snapshots are refused. */
  acquire(snapshotId: string, purpose: LeasePurpose): SnapshotLease {
    assertId("snapshotId", snapshotId);
    if (this.reclaiming.has(snapshotId)) throw new Error(`snapshot ${snapshotId} is being reclaimed`);
    if (!existsSync(path.join(this.layout.snapshots, snapshotId, MANIFEST_FILE))) throw new Error(`snapshot ${snapshotId} is not sealed`);
    const held = this.leases.get(snapshotId) ?? new Set<SnapshotLease>();
    this.leases.set(snapshotId, held);
    let released = false;
    const lease: SnapshotLease = { snapshotId, purpose, dbPath: this.snapshotPath(snapshotId), release: () => {
      if (released) return;
      released = true;
      held.delete(lease);
      if (held.size === 0 && this.leases.get(snapshotId) === held) this.leases.delete(snapshotId);
    } };
    held.add(lease);
    return lease;
  }

  /** One acquire for a request: the workspace's verified binding, fixed for the lease's lifetime. */
  acquireBound(workspaceId: string, purpose: LeasePurpose): { lease: SnapshotLease; binding: WorkspaceBinding } | undefined {
    if (this.workspaceUnlinking.has(workspaceId)) return undefined;
    const binding = this.binding(workspaceId);
    if (!binding) return undefined; // NOT_READY: never another workspace's unverified snapshot.
    // The root was replaced at the same path: the old binding is no longer this workspace's view.
    const tracked = this.tracked.get(workspaceId);
    if (tracked && !sameRoot(tracked.root, binding.root)) return undefined;
    return { lease: this.acquire(binding.snapshotId, purpose), binding };
  }

  leaseCount(snapshotId: string): number {
    return this.leases.get(snapshotId)?.size ?? 0;
  }

  // ------------------------------------------------------------ jobs and candidates

  /** A private job directory; it cannot be reclaimed while the job is open or sealed. */
  async createJob(input: { workspaceId: string; captureId: string; jobId?: string }): Promise<BuildJob> {
    assertId("workspaceId", input.workspaceId);
    assertId("captureId", input.captureId);
    const jobId = input.jobId ?? `j-${randomUUID().replaceAll("-", "")}`;
    assertId("jobId", jobId);
    const dir = path.join(this.layout.jobs, jobId);
    if (this.jobs.has(jobId)) throw new Error(`job ${jobId} exists`);
    const job: BuildJob = { jobId, workspaceId: input.workspaceId, captureId: input.captureId, dir, dbPath: path.join(dir, DB_FILE), state: "OPEN" };
    // Registered before the directory exists: a sweep never sees an unknown, reclaimable job dir of this owner.
    this.jobs.set(jobId, job);
    try { await mkdir(dir); } catch (error) { this.jobs.delete(jobId); throw error; }
    return job;
  }

  /** DeltaPlan start: clone a leased SEALED base into the job. The caller holds `base` until this resolves. */
  async cloneBase(base: SnapshotLease, job: BuildJob): Promise<void> {
    if (job.state !== "OPEN" || existsSync(job.dbPath)) throw new Error(`job ${job.jobId} cannot take a base`);
    if (!this.leases.get(base.snapshotId)?.has(base)) throw new Error("base lease is not held");
    if (this.failed(base.snapshotId)) throw new BindRejected("base-failed", `snapshot ${base.snapshotId} failed verification`);
    await readSealedManifest(this.layout, base.snapshotId);
    job.baseSnapshotId = base.snapshotId;
    this.bases.set(`job:${job.jobId}`, base.snapshotId);
    await cloneSealedDatabase(base.dbPath, job.dbPath, this.cacheRoot);
    await this.options.faultAt?.("base-cloned");
    // The clone keeps the sealed mode; the private copy is the job's to write.
    await chmod(job.dbPath, 0o644);
  }

  /** Seal the job's database (all writers closed). The candidate holds a publish lease until it is bound or discarded. */
  async seal(job: BuildJob): Promise<SnapshotManifest> {
    if (job.state !== "OPEN" || job.snapshotId) throw new BindRejected("job-state", `job ${job.jobId} is ${job.state}`);
    job.snapshotId = newSnapshotId();
    job.sealTimings = {};
    const mode = job.baseSnapshotId ? "delta" : "full";
    const manifest = await sealJobDatabase(this.layout, job.dir, { snapshotId: job.snapshotId, mode, faultAt: this.options.faultAt, timings: job.sealTimings });
    const node = `job:${job.jobId}`;
    if (this.bases.has(node)) this.bases.set(manifest.snapshotId, this.bases.get(node)!);
    if (this.tainted.has(node)) this.tainted.add(manifest.snapshotId);
    this.forget(node);
    if (!job.baseSnapshotId) {
      const record = await readVerification(this.layout, manifest.snapshotId);
      if (record) this.verdicts.set(manifest.snapshotId, record);
    }
    job.manifest = manifest;
    job.state = "SEALED";
    return manifest;
  }

  /** Discard a job: its private files and an unbound sealed candidate become reclaimable. */
  finishJob(job: BuildJob): void {
    job.state = "FINISHED";
    this.forget(`job:${job.jobId}`);
  }

  // ------------------------------------------------------------ binding CAS

  /** Publish a sealed candidate built for `plan`'s capture. */
  async publish(plan: BindPlan, job: BuildJob, publication?: PublicationDetails): Promise<WorkspaceBinding> {
    if (job.captureId !== plan.captureId || job.workspaceId !== plan.workspaceId) throw new BindRejected("capture", `job ${job.jobId} is for ${job.workspaceId}/${job.captureId}`);
    if (job.state === "OPEN") await this.seal(job);
    if (job.state !== "SEALED" || !job.manifest) throw new BindRejected("job-state", `job ${job.jobId} is ${job.state}`);
    const manifest = job.manifest;
    const candidate = this.acquire(manifest.snapshotId, "publish");
    try {
      return await this.serial(async () => {
        this.checkPlan(plan);
        this.checkContent(plan, manifest);
        if (this.failed(manifest.snapshotId)) throw new BindRejected("base-failed", `job ${job.jobId} was built on a snapshot that failed verification`);
        const binding = await this.commit(plan, manifest, publication, job.baseSnapshotId);
        job.state = "FINISHED";
        return binding;
      });
    } finally { candidate.release(); }
  }

  /** verified-noop: the capture equals the bound snapshot; only the watermark and bindingVersion move. No DB is written. */
  async confirmNoop(plan: BindPlan): Promise<WorkspaceBinding> {
    return this.serial(async () => {
      this.checkPlan(plan);
      const current = this.bindings.get(plan.workspaceId);
      if (!current) throw new BindRejected("no-binding", `${plan.workspaceId} has no binding to confirm`);
      const manifest = await readSealedManifest(this.layout, current.snapshotId);
      this.checkContent(plan, manifest);
      return this.commit(plan, manifest);
    });
  }

  /** The abort signal and single-use result belong to this workspace round only. */
  prefetchSeed(snapshotId: string, signal: AbortSignal): Promise<SeedDigest> {
    return this.digests.prefetch(snapshotId, signal);
  }

  /**
   * Zero-diff: bind an existing snapshot whose manifest verifies against this workspace's capture.
   * A verified snapshot's file is re-hashed against its verdict; an unverified one is shared as
   * it is served, and its verdict, when it comes, applies to every binding on it.
   */
  async bindVerified(plan: BindPlan, snapshotId: string, publication?: PublicationDetails, seedDigest?: SeedDigest): Promise<WorkspaceBinding> {
    const lease = this.acquire(snapshotId, "candidate-scan");
    try {
      const verdict = this.verification(snapshotId);
      const expected = verdict?.result === "VERIFIED" ? verdict : undefined;
      const digest = expected && await this.digests.forBinding(expected, seedDigest);
      return await this.serial(async () => {
        if (this.failed(snapshotId)) throw new BindRejected("base-failed", `snapshot ${snapshotId} failed verification`);
        const validate = async () => {
          const manifest = await readSealedManifest(this.layout, snapshotId, { verifyFile: Boolean(expected), expected, seedDigest: digest });
          // During a queued bind an initial verdict can be issued and withdrawn, leaving no verdict again.
          if (this.verification(snapshotId) !== verdict || (!verdict && this.doubted.has(snapshotId))) {
            throw new BindRejected("base-failed", `snapshot ${snapshotId} verification changed`);
          }
          // The tracker may replace the root or epoch during any await, including the temporary write.
          this.checkPlan(plan);
          this.checkContent(plan, manifest);
          return manifest;
        };
        return this.commit(plan, await validate(), publication, undefined, validate);
      });
    } finally { lease.release(); }
  }

  // ------------------------------------------------------------ background verification

  /**
   * The full check of one sealed snapshot under a verify lease, then its verdict. A FAILED verdict
   * quarantines every binding on it or on an unverified snapshot built from it. An abort of
   * `signal` (superseded, stop) rejects with its reason and records nothing.
   */
  async verifySnapshot(snapshotId: string, options: { workers?: number; signal?: AbortSignal } = {}): Promise<VerifyResult> {
    const lease = this.acquire(snapshotId, "verify");
    try {
      let verdict: { result: "VERIFIED"; bytes: number; sha256: string } | { result: "FAILED"; error: string };
      try {
        const manifest = await readSealedManifest(this.layout, snapshotId);
        const file = await verifyDatabaseFile(lease.dbPath, { workers: options.workers, signal: options.signal });
        if (file.bytes !== manifest.file.bytes) throw new Error(`snapshot ${snapshotId}: ${file.bytes} bytes, manifest ${manifest.file.bytes}`);
        verdict = { result: "VERIFIED", bytes: file.bytes, sha256: file.sha256 };
      } catch (error) {
        if (options.signal?.aborted) throw options.signal.reason;
        verdict = { result: "FAILED", error: error instanceof Error ? error.message : String(error) };
      }
      return await this.serial(async () => {
        this.options.assertOwner?.();
        this.verdicts.set(snapshotId, await writeVerification(this.layout, { snapshotId, ...verdict }));
        if (verdict.result === "VERIFIED") {
          // Its descendants no longer need the chain above it.
          for (const [child, base] of this.bases) if (base === snapshotId && !this.tainted.has(child)) this.bases.delete(child);
          return { result: "VERIFIED" as const };
        }
        // Eagerly: an open job or unverified snapshot built on it stays failed after it is reclaimed.
        for (const node of [...this.bases.keys()]) if (this.failed(node)) this.tainted.add(node);
        const quarantined: string[] = [];
        const quarantinedAt = this.now();
        for (const [workspaceId, binding] of this.bindings) {
          if (!this.failed(binding.snapshotId)) continue;
          // Not served from now on; its version stays the CAS base of the replacing publish.
          this.bindings.delete(workspaceId);
          this.quarantined.set(workspaceId, { binding, reason: "verification_failed", message: verdict.error, quarantinedAt });
          quarantined.push(workspaceId);
        }
        return { result: "FAILED" as const, error: verdict.error, quarantined: quarantined.sort() };
      });
    } finally { lease.release(); }
  }

  private checkPlan(plan: BindPlan): void {
    const tracked = this.tracked.get(plan.workspaceId);
    if (!tracked) throw new BindRejected("not-tracked", `${plan.workspaceId} is not tracked`);
    const current = this.bindings.get(plan.workspaceId);
    if (plan.workspaceGeneration !== tracked.workspaceGeneration || (current && plan.workspaceGeneration < current.workspaceGeneration)) {
      throw new BindRejected("generation", `plan generation ${plan.workspaceGeneration}, tracked ${tracked.workspaceGeneration}`);
    }
    // A different epoch is a different event stream: rejected even with the same seq.
    if (plan.trackerEpoch !== tracked.trackerEpoch) throw new BindRejected("tracker-epoch", `plan epoch ${plan.trackerEpoch}, tracked ${tracked.trackerEpoch}`);
    if (!sameRoot(plan.root, tracked.root) || (current && !sameRoot(plan.root, current.root))) throw new BindRejected("root", `${plan.workspaceId} root identity differs`);
    const version = this.bindingVersionOf(plan.workspaceId);
    if (version !== plan.bindingVersion) {
      throw new BindRejected("binding-version", `dispatched at ${plan.bindingVersion}, binding is at ${version}`);
    }
    if (!Number.isSafeInteger(plan.coveredThroughSeq) || plan.coveredThroughSeq < 0
      || (current && current.trackerEpoch === plan.trackerEpoch && plan.coveredThroughSeq < current.coveredThroughSeq)) {
      throw new BindRejected("watermark", `coveredThroughSeq ${plan.coveredThroughSeq} below ${current?.coveredThroughSeq}`);
    }
  }

  private checkContent(plan: BindPlan, manifest: SnapshotManifest): void {
    if (manifest.contentManifestId !== plan.contentManifestId) throw new BindRejected("content", `snapshot ${manifest.snapshotId} content differs from capture ${plan.captureId}`);
    if (manifest.buildKey !== plan.buildKey) throw new BindRejected("build-key", `snapshot ${manifest.snapshotId} buildKey differs`);
  }

  private async commit(plan: BindPlan, manifest: SnapshotManifest, publication?: PublicationDetails,
    cloneBaseSnapshotId?: string, beforeBind?: () => Promise<SnapshotManifest>): Promise<WorkspaceBinding> {
    this.options.assertOwner?.();
    const binding: WorkspaceBinding = { formatVersion: BINDING_FORMAT, workspaceId: plan.workspaceId, root: { ...plan.root },
      workspaceGeneration: plan.workspaceGeneration, bindingVersion: plan.bindingVersion + 1, snapshotId: manifest.snapshotId,
      contentManifestId: manifest.contentManifestId, buildKey: manifest.buildKey, trackerEpoch: plan.trackerEpoch, coveredThroughSeq: plan.coveredThroughSeq };
    const directory = workspaceDir(this.layout, plan.workspaceId);
    if (!existsSync(directory)) {
      await mkdir(directory);
      await syncDir(this.layout.workspaces);
    }
    const record = async (bindingResult: "bound" | "bound-after-error") => {
      if (!publication) return;
      await recordSnapshotPublication(this.layout.root, { ...publication, at: Date.now(), workspaceId: binding.workspaceId,
        bindingVersion: binding.bindingVersion, snapshotId: binding.snapshotId, cloneBaseSnapshotId, bindingResult });
    };
    try {
      await writeBinding(this.layout, binding, this.options.faultAt, plan.checkCheckout ? async () => {
        await beforeBind?.();
        plan.checkCheckout?.();
        this.checkPlan(plan);
      } : beforeBind);
    } catch (error) {
      // Past the rename the new binding is the commit even though a later sync failed: memory follows the disk.
      const onDisk = await readBinding(this.layout, plan.workspaceId).catch(() => undefined);
      if (onDisk && onDisk.bindingVersion === binding.bindingVersion && onDisk.snapshotId === binding.snapshotId) {
        this.bindings.set(plan.workspaceId, onDisk);
        await record("bound-after-error");
      }
      throw error;
    }
    this.bindings.set(plan.workspaceId, binding);
    this.pendingUnlinks.delete(plan.workspaceId);
    this.quarantined.delete(plan.workspaceId);
    await record("bound");
    return { ...binding, root: { ...binding.root } };
  }

  // ------------------------------------------------------------ reclaim

  /**
   * The one deletion decision (contract §2.7): only an unbound snapshot with no lease and no
   * in-flight publish, a job that is not open/sealed, or the binding of a workspace whose root is
   * gone with no running tracker, job or lease, is deleted, for real, right here.
   */
  async tryReclaim(target: ReclaimTarget): Promise<ReclaimResult> {
    return this.serial(async () => {
      if ("workspaceId" in target) return this.reclaimWorkspace(target.workspaceId);
      if ("jobId" in target) {
        assertId("jobId", target.jobId);
        const job = this.jobs.get(target.jobId);
        if (job && job.state !== "FINISHED") return { reclaimed: false, reason: "in-flight" };
        const dir = path.join(this.layout.jobs, target.jobId);
        if (!existsSync(dir)) return { reclaimed: false, reason: "missing" };
        this.options.assertOwner?.();
        await removeTree(dir);
        await syncDir(this.layout.jobs);
        this.jobs.delete(target.jobId);
        return { reclaimed: true };
      }
      const { snapshotId } = target;
      assertId("snapshotId", snapshotId);
      const dir = path.join(this.layout.snapshots, snapshotId);
      if (!existsSync(dir)) return { reclaimed: false, reason: "missing" };
      if ([...this.bindings.values()].some(binding => binding.snapshotId === snapshotId)
        || [...this.quarantined.values()].some(entry => entry.binding?.snapshotId === snapshotId)
        || [...this.pendingUnlinks.values()].includes(snapshotId)) return { reclaimed: false, reason: "bound" };
      if (this.retained.has(snapshotId)) {
        // A seed that has since failed verification is not kept for reuse.
        if (!this.failed(snapshotId)) return { reclaimed: false, reason: "retained" };
        this.retained.delete(snapshotId);
      }
      if (this.leaseCount(snapshotId) > 0) return { reclaimed: false, reason: "leased" };
      if ([...this.jobs.values()].some(job => job.state !== "FINISHED" && job.snapshotId === snapshotId)) return { reclaimed: false, reason: "in-flight" };
      this.options.assertOwner?.();
      // Marked first: no new lease from here on, even while the tree is being removed.
      this.reclaiming.add(snapshotId);
      try {
        await this.options.faultAt?.("reclaim-marked");
        await removeTree(dir);
        await syncDir(this.layout.snapshots);
        // After the snapshot: a crash in between leaves an orphan verdict, which the sweep removes.
        await this.removeVerdict(snapshotId);
      } finally { this.reclaiming.delete(snapshotId); }
      return { reclaimed: true };
    });
  }

  /** Caller holds the owner-side workspace retirement claim; the final check runs at the commit boundary. */
  reclaimExpired(candidate: ExpiredBinding): Promise<ReclaimResult> {
    return this.serial(() => this.reclaimWorkspace(candidate.binding.workspaceId, candidate));
  }

  /** Reclaim one expired (or disk-pressured with force=true) quarantined workspace binding. */
  reclaimQuarantined(workspaceId: string, options: { force?: boolean } = {}): Promise<ReclaimResult> {
    return this.serial(() => {
      const entry = this.quarantined.get(workspaceId);
      if (!entry?.binding) return Promise.resolve({ reclaimed: false as const, reason: "missing" as const });
      if (!options.force && !((entry.reason === "verification_failed" || entry.reason === "manifest_mismatch") && this.isQuarantineExpired(entry))) {
        return Promise.resolve({ reclaimed: false as const, reason: "root-live" as const });
      }
      return this.reclaimWorkspace(workspaceId, undefined, { forceQuarantine: true });
    });
  }

  /**
   * One GC cycle over the store's own objects. Workspaces go first, so a binding dropped here frees
   * its snapshot in the same cycle. Foreign names (`.DS_Store`) and anything outside snapshots/,
   * jobs/ and workspaces/ (the owner lock, legacy caches, the Gradle home) are never visited.
   */
  async sweep(): Promise<SweepReport> {
    const report: SweepReport = { snapshots: [], jobs: [], workspaces: [], records: [], leasedTargets: [], kept: {} };
    const visit = async (directory: string, list: string[], target: (id: string) => ReclaimTarget) => {
      for (const id of await storeObjects(directory)) {
        const reclaimTarget = target(id);
        const result = await this.tryReclaim(reclaimTarget);
        if (result.reclaimed) list.push(id);
        else if (result.reason !== "missing") {
          report.kept[result.reason] = (report.kept[result.reason] ?? 0) + 1;
          if (result.reason === "leased") report.leasedTargets.push(reclaimTarget);
        }
      }
    };
    await visit(this.layout.workspaces, report.workspaces, workspaceId => ({ workspaceId }));
    await visit(this.layout.jobs, report.jobs, jobId => ({ jobId }));
    await visit(this.layout.snapshots, report.snapshots, snapshotId => ({ snapshotId }));
    report.records = await this.serial(() => this.sweepVerdicts());
    return report;
  }

  /** Verdicts whose snapshot is gone, and a dead writer's tmp files; foreign names are never touched. */
  private async sweepVerdicts(): Promise<string[]> {
    const removed: string[] = [];
    const { records, foreign } = await verificationEntries(this.layout);
    for (const snapshotId of records) {
      if (existsSync(path.join(this.layout.snapshots, snapshotId)) || this.reclaiming.has(snapshotId)) continue;
      await this.removeVerdict(snapshotId);
      removed.push(snapshotId);
    }
    for (const name of foreign) {
      if (!/^[A-Za-z0-9_-]{8,128}\.json\.tmp-/.test(name)) continue;
      this.options.assertOwner?.();
      await rm(path.join(this.layout.verified, name), { force: true });
    }
    return removed;
  }

  private async removeVerdict(snapshotId: string): Promise<void> {
    this.forget(snapshotId);
    this.verdicts.delete(snapshotId);
    const file = verificationFile(this.layout, snapshotId);
    if (!existsSync(file)) return;
    this.options.assertOwner?.();
    await rm(file, { force: true });
    await syncDir(this.layout.verified);
  }

  private async reclaimWorkspace(workspaceId: string, expired?: ExpiredBinding, options?: { forceQuarantine?: boolean }): Promise<ReclaimResult> {
    const dir = workspaceDir(this.layout, workspaceId);
    if (!existsSync(dir)) return { reclaimed: false, reason: "missing" };
    const quarantined = this.quarantined.get(workspaceId);
    const binding = this.bindings.get(workspaceId) ?? quarantined?.binding;
    const tracked = this.tracked.get(workspaceId);
    // A binding the running tracker still serves, or a first publish under way, is the tracker's.
    if (tracked && (!binding || sameRoot(tracked.root, binding.root))) return { reclaimed: false, reason: "tracked" };
    if ([...this.jobs.values()].some(job => job.workspaceId === workspaceId && job.state !== "FINISHED")) return { reclaimed: false, reason: "in-flight" };
    if (binding && this.leaseCount(binding.snapshotId) > 0) return { reclaimed: false, reason: "leased" };
    if (expired) {
      const current = this.idleBinding(workspaceId);
      if (!current || current.bindingVersion !== expired.binding.bindingVersion || current.snapshotId !== expired.binding.snapshotId
        || !sameRoot(current.root, expired.binding.root) || await rootState(current.root) !== "live") {
        return { reclaimed: false, reason: "root-unconfirmed" };
      }
    } else if (binding) {
      const state = await rootState(binding.root);
      const allowExpiredQuarantine = Boolean(quarantined?.binding) && state === "live" && (
        Boolean(options?.forceQuarantine)
        || ((quarantined?.reason === "verification_failed" || quarantined?.reason === "manifest_mismatch") && this.isQuarantineExpired(quarantined))
      );
      if (state !== "gone" && !allowExpiredQuarantine) return { reclaimed: false, reason: state === "live" ? "root-live" : "root-unconfirmed" };
      // A quarantined binding is never a seed candidate: keeping it would only delay its reclaim.
      if (this.bindings.has(workspaceId) && performance.now() < this.renumberedUntil && await renumbered(binding.root)) {
        return { reclaimed: false, reason: "root-renumbered" };
      }
    } else if (existsSync(path.join(dir, BINDING_FILE))) {
      // A binding file recovery could not read names no root to judge: kept, never guessed.
      return { reclaimed: false, reason: "root-unconfirmed" };
    }
    // Root verification awaited I/O. Synchronous leases and tracker registration may have arrived.
    const currentTracker = this.tracked.get(workspaceId);
    if (currentTracker && (expired || !binding || sameRoot(currentTracker.root, binding.root))) {
      return { reclaimed: false, reason: "tracked" };
    }
    if ([...this.jobs.values()].some(job => job.workspaceId === workspaceId && job.state !== "FINISHED")) return { reclaimed: false, reason: "in-flight" };
    if (binding && this.leaseCount(binding.snapshotId) > 0) return { reclaimed: false, reason: "leased" };
    this.options.assertOwner?.();
    // The native owner check can block while another process updates the pins.
    if (expired && !expired.stillEligible()) return { reclaimed: false, reason: "root-live" };
    this.workspaceUnlinking.add(workspaceId);
    try {
      // Unlink is the commit point. Keep the snapshot referenced until the directory sync succeeds.
      await rm(path.join(dir, BINDING_FILE), { force: true });
      if (binding) this.pendingUnlinks.set(workspaceId, binding.snapshotId);
      this.bindings.delete(workspaceId);
      this.quarantined.delete(workspaceId);
      await this.options.faultAt?.("workspace-unlinked");
      await syncDir(dir);
      this.pendingUnlinks.delete(workspaceId);
      await removeTree(dir);
      await syncDir(this.layout.workspaces);
      return { reclaimed: true };
    } finally {
      this.workspaceUnlinking.delete(workspaceId);
    }
  }

  private serial<T>(work: () => Promise<T>): Promise<T> {
    const run = this.queue.then(work, work);
    this.queue = run.catch(() => undefined);
    return run;
  }
}

/** Store object names in one mac1 directory; foreign entries are not objects. */
async function storeObjects(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  return entries.filter(entry => entry.isDirectory() && /^[A-Za-z0-9_-]{8,128}$/.test(entry.name)).map(entry => entry.name).sort();
}

const isMissing = (error: unknown) => ["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "");

/**
 * `gone` only when the root is replaced, or missing while the volume that held it is still mounted
 * at its parent. An unmounted volume may come back, and an unreadable path proves nothing.
 */
async function rootState(root: RootIdentity): Promise<"live" | "gone" | "unconfirmed"> {
  try {
    const info = await stat(root.canonicalRoot, { bigint: true });
    return info.isDirectory() && info.dev === BigInt(root.dev) && info.ino === BigInt(root.ino) ? "live" : "gone";
  } catch (error) { if (!isMissing(error)) return "unconfirmed"; }
  for (let dir = path.dirname(root.canonicalRoot); ; dir = path.dirname(dir)) {
    try { return (await stat(dir, { bigint: true })).dev === BigInt(root.dev) ? "gone" : "unconfirmed"; }
    catch (error) { if (!isMissing(error) || dir === path.dirname(dir)) return "unconfirmed"; }
  }
}

/** The root opens at its path as the same inode on another device number: a renumbered volume, not a replaced checkout. */
async function renumbered(root: RootIdentity): Promise<boolean> {
  try {
    const info = await stat(root.canonicalRoot, { bigint: true });
    return info.isDirectory() && info.ino === BigInt(root.ino) && info.dev !== BigInt(root.dev);
  } catch { return false; }
}

async function removeTree(dir: string): Promise<void> {
  // Sealed trees are read-only by mode; deletion is the store's alone.
  await chmod(dir, 0o755).catch(() => undefined);
  await rm(dir, { recursive: true, force: true });
}
