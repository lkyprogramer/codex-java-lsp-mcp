// Process-local checkout authority. Requests identify a configured Git family or an issued ticket,
// never a source, destination, database, or a caller-supplied content manifest.
import { randomBytes } from "node:crypto";
import { lstat, mkdir, mkdtemp, readdir, realpath } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type { AliasRegistry } from "./alias-registry.js";
import type { IndexOwner } from "./java-index/snapshot/index-owner.js";
import type { SnapshotLease } from "./java-index/snapshot/snapshot-store.js";
import { FSEVENT_FLAGS as F, nativeTrackerSource, rootIdentityOf, type InheritCheckout, type TrackerSource } from "./java-index/snapshot/workspace-tracker.js";
import type { RepoRuntimeManager } from "./repo-runtime-manager.js";
import { assertOwnerLockHeld, ownerCacheRoot } from "./mac-platform/owner-lock.js";
import { rethrowIfTerminal } from "./runtime/intelligence-error.js";
import { checkoutPolicy, gitRead } from "./worktree-checkout.js";
import { familyHashFromGitFiles, resolveWorktreeIdentity } from "./worktree-identity.js";
import { registeredWorktree, worktreeNoticeSchema } from "./worktree-prewarm.js";
import type { WorktreeCheckoutEvent, WorktreeCheckoutOperation } from "./worktree-prewarm-telemetry.js";
import { removePrivateCheckout, TwigSession } from "./worktree-receipt.js";

const ticket = z.string().regex(/^[a-f0-9]{64}$/);
const prepare = z.strictObject({
  operation: z.literal("prepare"), familyHash: worktreeNoticeSchema.shape.familyHash,
  commit: z.string().regex(/^[a-f0-9]{40}$/), policy: ticket
});
export const checkoutRequest = z.discriminatedUnion("operation", [
  prepare, z.strictObject({ operation: z.literal("arm"), ticket, notice: worktreeNoticeSchema }),
  z.strictObject({ operation: z.literal("claim"), ticket, notice: worktreeNoticeSchema }),
  z.strictObject({ operation: z.literal("abandon"), ticket })
]);
type Prepare = z.infer<typeof prepare>;
type Guard = { target: string; slot: string; changed: boolean; source?: TrackerSource };
type Pending = {
  guard?: Guard; inode: number; device: number;
  request: Prepare; expires: number; timer: NodeJS.Timeout; lease: SnapshotLease; directory: string;
  owner: CheckoutOwner; proof: Awaited<ReturnType<TwigSession["prepare"]>>;
};
const ttl = 30_000;
const declined = (reason: string) => ({ accepted: false as const, reason });

type CheckoutOwner = {
  store: {
    cacheRoot: string;
    boundWorkspaces(): ReadonlyArray<{
      root: { canonicalRoot: string };
      snapshotId: string;
      buildKey: string;
      contentManifestId: string;
    }>;
    isVerified(snapshotId: string): boolean;
    acquire: IndexOwner["store"]["acquire"];
  };
  content(snapshotId: string): Promise<{ entries: Awaited<ReturnType<IndexOwner["content"]>>["entries"] }>;
};

function checkoutErrorCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error && typeof error.code === "string" && error.code.length > 0) {
    return error.code;
  }
  if (error instanceof Error && error.name && error.name !== "Error") return error.name;
  return undefined;
}

type CheckoutAuthorityOptions = {
  onEvent?: (event: WorktreeCheckoutEvent) => void;
  openCache?: (base: string) => Promise<string>;
  twig?: Pick<TwigSession, "restore" | "prepare" | "close">;
};

export class CheckoutAuthority {
  private readonly pending = new Map<string, Pending>();
  private readonly active = new Set<Promise<unknown>>();
  private readonly twig: Pick<TwigSession, "restore" | "prepare" | "close">;
  private readonly onEvent?: (event: WorktreeCheckoutEvent) => void;
  private readonly openCacheFn: (base: string) => Promise<string>;
  private closed = false;
  private cache?: Promise<string>;

  // This owner holds the cache lock. A prior incarnation cannot have a live checkout lease.
  private async openCache(base: string) {
    const cache = await realpath(base);
    if (ownerCacheRoot() !== cache) throw new Error("not-native-owner");
    assertOwnerLockHeld();
    const root = path.join(cache, "managed-checkouts-v1");
    await mkdir(root, { recursive: true, mode: 0o700 });
    const info = await lstat(root);
    if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o077)) throw new Error("unsafe-cache");
    for (const entry of await readdir(root)) {
      if (/^twig-session-[a-zA-Z0-9]{6}$/.test(entry) || /^checkout-(?:base|stage)-[a-zA-Z0-9]{6}(?:\.paths(?:-[0-5])?)?$/.test(entry)) await removePrivateCheckout(path.join(root, entry));
    }
    await this.twig.restore(path.join(cache, "twig-provider-v1"));
    return root;
  }

  constructor(
    private readonly registry: AliasRegistry,
    private readonly runtimes: { openedOwner: () => Promise<CheckoutOwner | undefined>; prewarmRepo: RepoRuntimeManager["prewarmRepo"] },
    options: CheckoutAuthorityOptions = {}
  ) {
    this.onEvent = options.onEvent;
    this.twig = options.twig ?? new TwigSession();
    this.openCacheFn = options.openCache ?? (base => this.openCache(base));
  }

  private recordDeclined(operation: WorktreeCheckoutOperation, reason: string, errorCode?: string): void {
    try {
      this.onEvent?.({ type: "worktree-checkout", operation, outcome: "declined", reason, errorCode });
    } catch (error) {
      rethrowIfTerminal(error);
      // Telemetry failures must not affect managed checkout decisions.
    }
  }

  async handle(input: z.infer<typeof checkoutRequest>) {
    if (this.closed) {
      this.recordDeclined(input.operation, "not-ready");
      return declined("not-ready");
    }
    if (input.operation === "prepare" && this.pending.size + this.active.size >= 4) {
      this.recordDeclined(input.operation, "capacity");
      return declined("capacity");
    }
    const job = input.operation === "prepare" ? this.prepare(input) : input.operation === "arm" ? this.arm(input.ticket, input.notice)
      : this.consume(input.ticket, input.operation === "claim" ? input.notice : undefined);
    this.active.add(job);
    try {
      const reply = await job;
      if (!reply.accepted) this.recordDeclined(input.operation, reply.reason);
      return reply;
    } catch (error) {
      rethrowIfTerminal(error);
      // Keep the ordinary creator and full verification available when any proof is missing.
      const slug = error instanceof Error && /^[a-z-]+$/.test(error.message) ? error.message : undefined;
      const reason = slug ?? "checkout-unavailable";
      const errorCode = slug ? undefined : checkoutErrorCode(error);
      if (!slug) {
        const detail = error instanceof Error ? (errorCode ? `${errorCode}: ${error.message}` : error.message) : String(error);
        console.error(`[codex-java-lsp] managed checkout ${input.operation} unavailable: ${detail}`);
      }
      this.recordDeclined(input.operation, reason, errorCode);
      return declined(reason);
    } finally {
      this.active.delete(job);
    }
  }

  private async baseline(owner: CheckoutOwner, source: string, tree: string) {
    const binding = owner.store.boundWorkspaces().find(item => item.root.canonicalRoot === source);
    if (!binding || !owner.store.isVerified(binding.snapshotId)) throw new Error("no-verified-base");
    const opening = this.cache ?? (this.cache = this.openCacheFn(owner.store.cacheRoot));
    let cache: string;
    try {
      cache = await opening;
    } catch (error) {
      // Clear a rejected cache init promise so the next managed checkout can retry without a daemon restart.
      if (this.cache === opening) this.cache = undefined;
      throw error;
    }
    const lease = owner.store.acquire(binding.snapshotId, "candidate-scan");
    let directory: string | undefined;
    try {
      const { entries } = await owner.content(binding.snapshotId);
      directory = await mkdtemp(path.join(cache, "checkout-stage-"));
      const proof = await this.twig.prepare(cache, directory, source, tree, {
        entries, buildKey: binding.buildKey, contentManifestId: binding.contentManifestId, snapshotId: binding.snapshotId
      });
      const { dev: device, ino: inode } = await rootIdentityOf(path.join(directory, "checkout"));
      return { directory, lease, proof, device, inode };
    } catch (error) {
      lease.release();
      if (directory) await removePrivateCheckout(directory);
      throw error;
    }
  }

  private async prepare(request: Prepare) {
    const owner = await this.runtimes.openedOwner();
    if (!owner) return declined("owner-unavailable");
    await this.registry.reloadIfChanged();
    const alias = this.registry.aliases().find(item => familyHashFromGitFiles(item.root) === request.familyHash);
    if (!alias || this.registry.status().lastReloadError) return declined("unregistered");
    const identity = await resolveWorktreeIdentity(alias.root);
    if (!identity.gitCommonDir || identity.gitTopLevel !== alias.root || identity.isLinkedWorktree ||
        identity.familyHash !== request.familyHash) return declined("unregistered");
    const [headTree, tree, policy] = await Promise.all([
      gitRead(alias.root, "rev-parse", "--verify", "HEAD^{tree}"),
      gitRead(alias.root, "rev-parse", "--verify", request.commit + "^{tree}"),
      checkoutPolicy(alias.root, identity.gitCommonDir)
    ]);
    if (headTree !== tree || request.policy !== policy) return declined("policy-or-head-changed");
    const id = randomBytes(32).toString("hex");
    const prepared = await this.baseline(owner, alias.root, tree);
    const timer = setTimeout(() => { void this.consume(id); }, ttl);
    timer.unref();
    this.pending.set(id, { ...prepared, owner, request, expires: performance.now() + ttl, timer });
    return { accepted: true as const, ticket: id, directory: prepared.directory, tree, checked: prepared.proof.checked };
  }

  // Cover publication before the final root exists. Only the two paths derived from a
  // registered private checkout matter. No caller-supplied watch path or event is trusted.
  private async arm(id: string, notice: z.infer<typeof worktreeNoticeSchema>) {
    const item = this.pending.get(id);
    if (!item || item.guard || notice.familyHash !== item.request.familyHash) return declined("unknown-ticket");
    const staged = await registeredWorktree(this.registry, notice, true);
    if (!staged || !/^\.java-worktree-[a-zA-Z0-9]{6}$/.test(path.basename(path.dirname(staged)))) return declined("unregistered");
    const { dev, ino } = await rootIdentityOf(staged);
    const parent = path.dirname(path.dirname(staged));
    if (dev !== item.device || ino !== item.inode || parent === "/" || this.pending.get(id) !== item || item.guard) {
      return declined("wrong-stage");
    }
    const target = path.join(parent, path.basename(staged));
    const guard: Guard = { target, slot: notice.slot, changed: false };
    item.guard = guard;
    const invalidate = () => { guard.changed = true; };
    const source = await nativeTrackerSource(parent)((flags, file) => {
      // Loss, wake and root changes invalidate even if macOS supplies no usable path.
      // Git rewrites the root .git pointer on move. The registration is verified in both directions at claim.
      const gap = F.MustScanSubDirs | F.UserDropped | F.KernelDropped | F.EventIdsWrapped | F.RootChanged | F.Mount | F.Unmount;
      if (flags & gap || file.startsWith(staged + "/") || (file.startsWith(target + "/") && file !== target + "/.git")) invalidate();
    }, invalidate);
    void source.closed.catch(invalidate);
    if (this.pending.get(id) !== item || this.closed) {
      await source.stop(2000);
      return declined("expired");
    }
    guard.source = source;
    return { accepted: true as const, reason: "armed" };
  }

  private async consume(id: string, notice?: z.infer<typeof worktreeNoticeSchema>) {
    const item = this.pending.get(id);
    if (!item) return declined("unknown-ticket");
    this.pending.delete(id);
    clearTimeout(item.timer);
    try {
      if (!notice) return declined("abandoned");
      if (notice.familyHash !== item.request.familyHash || performance.now() >= item.expires) return declined("expired-or-foreign");
      const root = await registeredWorktree(this.registry, notice, true);
      const guard = item.guard;
      const source = guard?.source;
      if (!root || !guard || !source || guard.target !== root || guard.slot !== notice.slot ||
          await this.runtimes.openedOwner() !== item.owner) return declined("unregistered");
      const { gitCommonDir } = await resolveWorktreeIdentity(root);
      if (!gitCommonDir || await gitRead(root, "rev-parse", "--verify", "HEAD") !== item.request.commit ||
        await checkoutPolicy(root, gitCommonDir) !== item.request.policy) return declined("checkout-changed");
      const inherit: InheritCheckout = async actual => {
        await source.fence(2000);
        if (actual.canonicalRoot !== root || !await item.proof.matches(root) || guard.changed || this.closed || performance.now() >= item.expires ||
          !item.owner.store.isVerified(item.lease.snapshotId)) return;
        return item.proof.view;
      };
      return await this.attach(root, notice.workspaceId, inherit, item.owner.store.acquire(item.lease.snapshotId, "candidate-scan"));
    } finally {
      item.lease.release();
      await Promise.allSettled([removePrivateCheckout(item.directory), item.guard?.source?.stop(2000)]);
    }
  }

  private async attach(root: string, workspaceId: string, inherit: InheritCheckout, lease: SnapshotLease) {
    return new Promise<{ accepted: boolean; reason: string }>(resolve => {
      // Let a short inherited bind finish before Git starts its first status.
      // A slow database digest must not turn creation into a synchronous build.
      let pending: NodeJS.Timeout | undefined;
      const watching = () => resolve({ accepted: true, reason: "watching" });
      const round = this.runtimes.prewarmRepo({ repoRoot: root }, workspaceId, {
        inherit, blocked: () => this.closed ? "not-ready" : undefined,
        started: inherited => {
          if (!inherited) resolve(declined("verification-required"));
          else pending = setTimeout(watching, 200);
        },
        record: event => { if (event.outcome === "skipped") resolve(declined(event.reason)); }
      }).catch(() => resolve(declined("start-failed"))).finally(() => {
        if (pending) {
          clearTimeout(pending);
          watching();
        } else resolve(declined("not-admitted"));
        lease.release();
        this.active.delete(round);
      });
      this.active.add(round);
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    await Promise.allSettled(this.active);
    await Promise.allSettled([...this.pending.keys()].map(key => this.consume(key)));
    await this.twig.close();
  }
}
