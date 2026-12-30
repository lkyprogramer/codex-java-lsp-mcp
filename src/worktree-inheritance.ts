// Process-local checkout authority. Requests identify a configured Git family or an issued ticket,
// never a source, destination, database, or a caller-supplied content manifest.
import { randomBytes } from "node:crypto";
import { lstat, mkdir, mkdtemp, readdir, realpath, rm } from "node:fs/promises";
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
import { certifyTemplate, cloneTemplate, type Template } from "./worktree-template.js";

const ticket = z.string().regex(/^[a-f0-9]{64}$/);
const prepare = z.object({
  operation: z.literal("prepare"), familyHash: worktreeNoticeSchema.shape.familyHash,
  commit: z.string().regex(/^[a-f0-9]{40}$/), policy: ticket
}).strict();
export const checkoutRequest = z.discriminatedUnion("operation", [
  prepare, z.object({ operation: z.literal("arm"), ticket, notice: worktreeNoticeSchema }).strict(),
  z.object({ operation: z.literal("claim"), ticket, notice: worktreeNoticeSchema }).strict(),
  z.object({ operation: z.literal("abandon"), ticket }).strict()
]);
type Prepare = z.infer<typeof prepare>;
type Guard = { target: string; slot: string; changed: boolean; source?: TrackerSource };
type Pending = {
  guard?: Guard; inode: number; device: number;
  request: Prepare; expires: number; timer: NodeJS.Timeout; lease: SnapshotLease; directory: string;
  owner: IndexOwner; template: Template; matches: (target: string) => Promise<boolean>;
};
const ttl = 30_000;
const declined = (reason: string) => ({ accepted: false, reason });
const remove = async (root: string) => rm(root, { recursive: true, force: true }).catch(() => {
  console.error("[codex-java-lsp] could not retire private checkout cache");
});

export class CheckoutAuthority {
  private readonly pending = new Map<string, Pending>();
  private readonly active = new Set<Promise<unknown>>();
  private cached?: { key: string; policy: string; building: Promise<Template>; readers: number };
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
      if (/^checkout-(?:base|stage)-[a-zA-Z0-9]{6}(?:\.paths(?:-[0-5])?)?$/.test(entry)) await remove(path.join(root, entry));
    }
    return root;
  }

  constructor(private readonly registry: AliasRegistry, private readonly runtimes: RepoRuntimeManager) {}

  async handle(input: z.infer<typeof checkoutRequest>) {
    if (this.closed) return declined("not-ready");
    if (input.operation === "prepare" && this.pending.size + this.active.size >= 4) return declined("capacity");
    const job = input.operation === "prepare" ? this.prepare(input) : input.operation === "arm" ? this.arm(input.ticket, input.notice)
      : this.consume(input.ticket, input.operation === "claim" ? input.notice : undefined);
    this.active.add(job);
    try {
      return await job;
    } catch (error) {
      rethrowIfTerminal(error);
      // Keep the ordinary creator and full verification available when any proof is missing.
      return declined(error instanceof Error && /^[a-z-]+$/.test(error.message) ? error.message : "checkout-unavailable");
    } finally {
      this.active.delete(job);
    }
  }

  private async baseline(owner: IndexOwner, source: string, tree: string, policy: string) {
    const binding = owner.store.boundWorkspaces().find(item => item.root.canonicalRoot === source);
    if (!binding || !owner.store.isVerified(binding.snapshotId)) throw new Error("no-verified-base");
    const cache = await (this.cache ??= this.openCache(owner.store.cacheRoot));
    const key = JSON.stringify([source, tree, policy, binding.snapshotId]);
    const previous = this.cached;
    if (previous && previous.key !== key && previous.readers) throw new Error("template-busy");
    const lease = owner.store.acquire(binding.snapshotId, "candidate-scan");
    const create = async () => {
      const old = await previous?.building;
      try {
        const { entries } = await owner.content(binding.snapshotId);
        const root = await mkdtemp(path.join(cache, "checkout-base-"));
        return await certifyTemplate(source, root, tree, { entries, buildKey: binding.buildKey,
          contentManifestId: binding.contentManifestId, snapshotId: binding.snapshotId }, previous?.policy === policy ? old : undefined)
          .catch(async error => { await remove(root); throw error; });
      } finally {
        if (old) await remove(old.root);
      }
    };
    const slot = previous?.key === key ? previous : { key, policy, building: create(), readers: 0 };
    this.cached = slot;
    slot.readers++;
    let directory: string | undefined;
    try {
      const template = await slot.building;
      directory = await mkdtemp(path.join(cache, "checkout-stage-"));
      const matches = await cloneTemplate(template, directory);
      const { dev: device, ino: inode } = await rootIdentityOf(path.join(directory, "checkout"));
      return { directory, lease, matches, template, device, inode };
    } catch (error) {
      lease.release();
      if (directory) await remove(directory);
      if (this.cached === slot && slot.readers === 1) {
        this.cached = undefined;
        await slot.building.then(item => remove(item.root), () => undefined);
      }
      throw error;
    } finally {
      slot.readers--;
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
    const prepared = await this.baseline(owner, alias.root, tree, policy);
    const timer = setTimeout(() => { void this.consume(id); }, ttl);
    timer.unref();
    this.pending.set(id, { ...prepared, owner, request, expires: performance.now() + ttl, timer });
    return { accepted: true, ticket: id, directory: prepared.directory, tree };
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
    return { accepted: true, reason: "armed" };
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
        if (actual.canonicalRoot !== root || !await item.matches(root) || guard.changed || this.closed || performance.now() >= item.expires ||
          !item.owner.store.isVerified(item.lease.snapshotId)) return;
        return item.template.view;
      };
      return await this.attach(root, notice.workspaceId, inherit, item.owner.store.acquire(item.lease.snapshotId, "candidate-scan"));
    } finally {
      item.lease.release();
      await Promise.allSettled([remove(item.directory), item.guard?.source?.stop(2000)]);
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
    if (this.cached) await this.cached.building.then(item => remove(item.root), () => undefined);
    this.cached = undefined;
  }
}
