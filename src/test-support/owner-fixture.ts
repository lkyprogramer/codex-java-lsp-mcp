// Owners can still create jobs during teardown. Drain them before touching their sealed directories.
import { chmod, mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { TestContext } from "node:test";
import type { IndexOwner } from "../java-index/snapshot/index-owner.js";

export async function ownerFixture(t: TestContext, prefix: string) {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), prefix)));
  const owners: IndexOwner[] = [];
  t.after(async () => {
    const results = await Promise.allSettled(owners.map(owner => owner.stop()));
    const errors = results.flatMap(result => result.status === "rejected" ? [result.reason] : []);
    if (errors.length) throw new AggregateError(errors, "Owner shutdown failed; retained " + dir);
    // Only sealed snapshots are read-only. The store may still be unlinking finished jobs.
    for (const snapshots of new Set(owners.map(owner => owner.store.layout.snapshots))) {
      for (const entry of await readdir(snapshots, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        try {
          await chmod(path.join(snapshots, entry.name), 0o755);
        } catch (error) {
          // A superseded snapshot may have been reclaimed since readdir.
          if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
        }
      }
    }
    await rm(dir, { recursive: true, force: true });
  });
  return { dir, owners };
}
