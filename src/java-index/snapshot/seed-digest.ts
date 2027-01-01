// input: one owner's verified snapshots and the workspace rounds that may bind them.
// output: concurrent reads share the bytes, while each binding uses its own current-round proof.
import { stat } from "node:fs/promises";
import { rethrowIfTerminal } from "../../runtime/intelligence-error.js";
import { statKey } from "../source-capture.js";
import { fileSha256, hashSeedFile, type SeedDigest, type VerificationRecord } from "./seal.js";
import type { SnapshotStore, SnapshotStoreOptions } from "./snapshot-store.js";

type Verified = Extract<VerificationRecord, { result: "VERIFIED" }>;
type DigestRead = { abort: AbortController; readers: number; task: Promise<SeedDigest> };

/** A store owns its reads. A verdict object identifies exactly one snapshot verification in this owner. */
export class SeedDigests {
  private readonly active = new Map<Verified, DigestRead>();
  // Every speculative subscriber gets a distinct single-use receipt. This is not a lookup by file.
  private readonly receipts = new WeakMap<SeedDigest, { verdict: Verified; signal: AbortSignal }>();

  constructor(private readonly store: SnapshotStore, private readonly onRead?: SnapshotStoreOptions["onSeedDigest"]) {}

  async prefetch(snapshotId: string, signal: AbortSignal): Promise<SeedDigest> {
    signal.throwIfAborted();
    const verdict = this.store.verification(snapshotId);
    if (verdict?.result !== "VERIFIED") throw new Error(`snapshot ${snapshotId}: not verified`);
    const result = await this.join(verdict, signal);
    signal.throwIfAborted();
    const receipt = Object.freeze({ ...result });
    this.receipts.set(receipt, { verdict, signal });
    return receipt;
  }

  forBinding(verdict: Verified, prior?: SeedDigest): Promise<SeedDigest> {
    if (prior) {
      const receipt = this.receipts.get(prior);
      this.receipts.delete(prior);
      if (receipt?.verdict === verdict && !receipt.signal.aborted) return Promise.resolve(prior);
    }
    return this.join(verdict);
  }

  private start(verdict: Verified, speculative: boolean): DigestRead {
    const lease = this.store.acquire(verdict.snapshotId, "candidate-scan");
    const abort = new AbortController();
    const task = this.compute(lease.dbPath, verdict, speculative, abort.signal).finally(() => {
      if (this.active.get(verdict) === read) this.active.delete(verdict);
      lease.release();
    });
    const read: DigestRead = { abort, readers: 0, task };
    this.active.set(verdict, read);
    return read;
  }

  private async join(verdict: Verified, signal?: AbortSignal): Promise<SeedDigest> {
    const read = this.active.get(verdict) ?? this.start(verdict, signal !== undefined);
    read.readers++;
    if (!signal) return read.task;
    return new Promise<SeedDigest>((resolve, reject) => {
      const cancel = () => {
        if (--read.readers > 0) {
          reject(signal.reason);
          return;
        }
        // A subsequent caller gets a new read even if the old worker is still exiting.
        if (this.active.get(verdict) === read) this.active.delete(verdict);
        read.abort.abort(signal.reason);
      };
      signal.addEventListener("abort", cancel, { once: true });
      read.task.then(value => {
        signal.removeEventListener("abort", cancel);
        if (signal.aborted) reject(signal.reason);
        else resolve(value);
      }, error => {
        signal.removeEventListener("abort", cancel);
        reject(signal.aborted ? signal.reason : error);
      });
    });
  }

  private async compute(file: string, verdict: Verified, speculative: boolean, signal: AbortSignal): Promise<SeedDigest> {
    const before = await stat(file, { bigint: true });
    const key = statKey(before);
    if (!before.isFile() || (before.mode & 0o222n)) throw new Error(`snapshot ${verdict.snapshotId}: database is writable or invalid`);
    const barrier = this.onRead;
    if (speculative) await barrier?.(file, signal, 0);
    signal.throwIfAborted();
    // A pre-read overlaps the census on the existing bounded worker pool. On demand, retain the streaming reader.
    const digest = speculative ? await hashSeedFile(file, signal) : {
      file, key, sha256: await fileSha256(file, signal, barrier && (bytes => barrier(file, signal, bytes)))
    };
    if (digest.key !== key || statKey(await stat(file, { bigint: true })) !== key) {
      throw new Error(`snapshot ${verdict.snapshotId}: database changed during digest`);
    }
    if (verdict !== this.store.verification(verdict.snapshotId)) throw new Error(`snapshot ${verdict.snapshotId}: verification changed`);
    if (digest.sha256 !== verdict.sha256) throw new Error(`snapshot ${verdict.snapshotId}: database digest mismatch`);
    return digest;
  }
}

/** A round starts at most one speculative read, even when a later census changes the ranking. */
export class SeedProbe {
  private readonly controller = new AbortController();
  private pending?: Promise<SeedDigest | undefined>;
  private candidate?: string;

  constructor(private readonly store: SnapshotStore) {}

  start(snapshotId: string): void {
    if (this.pending || !this.store.isVerified(snapshotId)) return;
    this.candidate = snapshotId;
    const { signal } = this.controller;
    this.pending = this.store.prefetchSeed(snapshotId, signal).catch(error => {
      // The mandatory binding check will read the entire file if the pre-read failed.
      if (!signal.aborted) rethrowIfTerminal(error);
      return undefined;
    });
  }

  select(snapshotId: string | undefined): void {
    if (this.candidate && this.candidate !== snapshotId) this.cancel();
  }

  result(snapshotId: string): Promise<SeedDigest | undefined> | undefined {
    return this.candidate === snapshotId && !this.controller.signal.aborted ? this.pending : undefined;
  }

  cancel(): void { this.controller.abort(); }

  async close(): Promise<void> {
    this.cancel();
    await this.pending;
  }
}
