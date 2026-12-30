// A notice identifies one checkout in a configured Git family. It never supplies a scan path.
import { lstat, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type { AliasRegistry } from "./alias-registry.js";
import { rootIdentityOf, workspaceIdFor } from "./java-index/snapshot/workspace-tracker.js";
import { rethrowIfTerminal } from "./runtime/intelligence-error.js";
import { familyHashFromGitFiles, hasCheckedOutJava, isVerifiedLinkedWorktree, resolveWorktreeIdentity } from "./worktree-identity.js";

export const worktreeNoticeSchema = z.object({
  familyHash: z.string().regex(/^[a-f0-9]{12}$/),
  slot: z.string().min(1).max(255).regex(/^[^/\\\x00-\x1f]+$/u).refine(name => name !== "." && name !== ".."),
  workspaceId: z.string().regex(/^w-[a-f0-9]{40}$/)
}).strict();

export type WorktreeNotice = z.infer<typeof worktreeNoticeSchema>;

export async function worktreeNotice(root: string, expectedIdentity?: string, certified = false): Promise<WorktreeNotice | undefined> {
  const initial = await rootIdentityOf(root);
  if (expectedIdentity !== undefined && expectedIdentity !== initial.dev + ":" + initial.ino) return;
  const identity = await resolveWorktreeIdentity(root);
  if (!identity.gitDir || identity.gitTopLevel !== root || !isVerifiedLinkedWorktree(identity, identity.gitCommonDir)) return;
  if (!(await lstat(path.join(identity.gitDir, "index"))).isFile() || (!certified && !await hasCheckedOutJava(root))) return;
  return worktreeNoticeSchema.parse({ familyHash: identity.familyHash, slot: path.basename(identity.gitDir),
    workspaceId: workspaceIdFor(initial) });
}

export async function registeredWorktree(registry: AliasRegistry, notice: WorktreeNotice, certified = false): Promise<string | undefined> {
  try {
    await registry.reloadIfChanged();
    if (registry.status().lastReloadError) return;
    const alias = registry.aliases().find(item => familyHashFromGitFiles(item.root) === notice.familyHash);
    if (!alias) return;
    const { gitCommonDir } = await resolveWorktreeIdentity(alias.root);
    if (!gitCommonDir) return;
    const slot = path.join(gitCommonDir, "worktrees", notice.slot);
    if (await realpath(slot) !== slot) return;
    const file = path.join(slot, "gitdir");
    if (!(await lstat(file)).isFile()) return;
    const target = path.resolve(slot, (await readFile(file, "utf8")).replace(/\r?\n$/, ""));
    if (path.basename(target) !== ".git") return;
    const root = path.dirname(target);
    const candidate = await resolveWorktreeIdentity(root);
    if (candidate.gitDir !== slot || candidate.gitTopLevel !== root || !isVerifiedLinkedWorktree(candidate, gitCommonDir)) return;
    if (workspaceIdFor(await rootIdentityOf(root)) !== notice.workspaceId) return;
    if ((await lstat(path.join(slot, "index"))).isFile() && (certified || await hasCheckedOutJava(root))) return root;
  } catch (error) {
    rethrowIfTerminal(error);
    // Missing registration or a checkout removed during validation leaves indexing to the first request.
    return;
  }
}
