import test from "node:test";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { call, childPids, closeRecoveryOwner, copyEvidence, eventually, evidence, gradleRepo, jobsGoneSinceReady,
  processAlive, startRecoveryOwner } from "./ilv2-mac-recovery-fixture.mjs";

// MAC-09 formal recovery (G09): the isolated launchd owner is SIGKILLed externally and launchd restarts it.
const query = (repoRoot, name) => ({ repoRoot, operation: "query", query: name, searchMode: "exact", preview: "none" });
const pgidOf = pid => Number(execFileSync("/bin/ps", ["-o", "pgid=", "-p", String(pid)], { encoding: "utf8" }).trim());

/** Elapsed ms from `from` until `probe` holds (polled every 10 ms), or Infinity past the bound. */
async function until(probe, from, boundMs = 20000) {
  for (;;) {
    if (await probe()) return performance.now() - from;
    if (performance.now() - from > boundMs) return Infinity;
    await delay(10);
  }
}
async function freshView(client, repoRoot, timeoutMs = 120000) {
  return eventually(async () => {
    const status = await call(client, "java_status", { repoRoot, detail: "diagnostic" });
    return status.indexView?.state === "FRESH" && !status.error ? status : false;
  }, timeoutMs);
}
/** The served snapshot is the bound one, still hashes to its manifest, and covers every root. */
async function staticOracle(owner, client, repoRoot) {
  // A read first: status reports a snapshot's index status only once a request opened that snapshot.
  assert.equal((await call(client, "java_symbol", query(repoRoot, "demo.Greeter"))).exact, "match");
  const status = await freshView(client, repoRoot);
  const binding = (await owner.bindings())[repoRoot];
  const snapshot = await owner.verifySnapshot(binding.snapshotId);
  const coverage = status.javaIndex?.coverage ?? [];
  assert.equal(status.indexView.snapshotId, binding.snapshotId, "the view serves the bound snapshot");
  assert.equal(snapshot.matches, true, "the bound database still hashes to its manifest");
  assert.deepEqual(snapshot.sidecars, [], "a sealed snapshot has no WAL/SHM");
  assert.ok(coverage.length > 0 && coverage.every(entry => entry.state === "COMPLETE" && entry.failedFiles === 0), JSON.stringify(coverage));
  return { view: status.indexView, binding, snapshot, coverage };
}
/** Dead jobs, unbound snapshots and binding temporaries are gone; only bound snapshots remain. */
async function converged(owner, boundMs) {
  const started = performance.now();
  let last;
  const ms = await until(async () => {
    const objects = await owner.storeObjects();
    const bound = Object.values(await owner.bindings()).map(binding => binding.snapshotId).sort();
    last = { objects, bound };
    return objects.jobs.length === 0 && JSON.stringify(objects.snapshots) === JSON.stringify(bound)
      && Object.values(objects.workspaceFiles).every(files => files.length === 1 && files[0] === "binding.json");
  }, started, boundMs);
  assert.ok(Number.isFinite(ms), `store did not converge within ${boundMs} ms: ${JSON.stringify(last)}`);
  return { ms, ...last };
}

test("owner-kill-during-builder-query-base-lease-full-recovery", { timeout: 900000 }, async t => {
  let main, side;
  const gcCycleMs = 1500;
  const owner = await startRecoveryOwner(t, "full", { gcCycleMs, pins: roots => [roots[0]],
    repos: async dir => { main = await gradleRepo(dir, "main"); side = await gradleRepo(dir, "side"); return [main, side]; } });
  const record = { name: t.name, gcCycleMs };
  try {
    const first = await owner.incarnation();
    const http = await owner.http();
    record.before = { owner: first, fresh: (await freshView(http, main)).indexView };
    // Builder: the side repo's first full build holds in the builder process, mid SQL.
    await owner.arm("builder-graph-search");
    const sideStart = await call(http, "java_symbol", query(side, "demo.Greeter"));
    const builder = await owner.held("builder-graph-search");
    assert.notEqual(builder.pid, first.pid); assert.equal(pgidOf(builder.pid), first.pgid, "the builder is in the owner's group");
    // Query: a request holds its view and a query-worker lease on main's bound snapshot.
    await owner.arm("query-leased");
    const pending = call(http, "java_symbol", query(main, "demo.Greeter"));
    const queryHeld = await owner.held("query-leased");
    // Base: main's next round holds a base lease with its clone in a new job.
    await owner.arm("base-cloned");
    const bindingBefore = (await owner.bindings())[main];
    await writeFile(path.join(main, "src/main/java/demo/Farewell.java"), "package demo;\n\npublic class Farewell {\n  public String bye() { return \"bye\"; }\n}\n");
    const baseHeld = await owner.held("base-cloned");
    assert.deepEqual([queryHeld.pid, baseHeld.pid], [first.pid, first.pid]);
    const atFault = await owner.storeObjects();
    assert.ok(atFault.snapshots.includes(bindingBefore.snapshotId), "leased snapshot present while held");
    assert.ok(atFault.jobs.length >= 2, `builder and base-clone jobs at fault: ${atFault.jobs}`);
    Object.assign(record, { sideStart: sideStart.error ?? sideStart.exact, held: { builder, queryHeld, baseHeld }, bindingBefore, atFault });

    const faultAt = owner.kill(first);
    let bindingAtExit;
    const [ownerGoneMs, pendingMs, second] = await Promise.all([
      until(async () => {
        if (processAlive(-first.pgid)) return false;
        bindingAtExit = (await owner.bindings())[main];
        return true;
      }, faultAt),
      pending.then(value => { record.pending = value; return performance.now() - faultAt; }),
      // Observe from the new incarnation's ready time, alongside the exit checks.
      (async () => {
        const next = await owner.incarnation(first.pid);
        record.gcFirstProbeAfterReadyMs = Date.now() - next.at;
        record.deadJobsGoneAfterReadyMs = await jobsGoneSinceReady(owner, atFault.jobs, next.at, 2 * gcCycleMs);
        return next;
      })()
    ]);
    Object.assign(record, { faultToOwnerGroupExitMs: ownerGoneMs, faultToPendingSettledMs: pendingMs, bindingAtExit });
    assert.ok(ownerGoneMs <= 10000, `OWNER_PROCESS group exit ${ownerGoneMs} ms`);
    assert.ok(pendingMs <= 10000, "the held request settled");
    assert.ok(record.pending.rpcError || record.pending.error, `a request held by the dead owner fails rather than answering: ${JSON.stringify(record.pending).slice(0, 300)}`);
    assert.deepEqual(bindingAtExit, bindingBefore, "the fault came before seal/bind: the old complete binding stands");
    assert.equal(processAlive(builder.pid), false, "the owner builder exited");

    assert.deepEqual(second.previousGroupsAlive, [], "the new owner started only after the old group was gone");
    // The dead incarnation's jobs are unreferenced from the new owner's start: gone within two GC cycles of it.
    assert.ok(record.deadJobsGoneAfterReadyMs <= 2 * gcCycleMs, `dead jobs ${atFault.jobs} not gone within two cycles of ready`);
    const http2 = await owner.http();
    // Static: binding restored, the edit made before the fault is published by the first round.
    await eventually(async () => (await freshView(http2, main)).indexView.snapshotId !== bindingBefore.snapshotId, 120000);
    record.static = await staticOracle(owner, http2, main);
    assert.notEqual(record.static.view.snapshotId, bindingBefore.snapshotId);
    const farewell = await call(http2, "java_symbol", query(main, "demo.Farewell"));
    assert.equal(farewell.exact, "match", JSON.stringify(farewell));
    const { client: stdio, pid: stdioPid } = await owner.stdio(main);
    const viaStdio = await call(stdio, "java_symbol", query(main, "demo.Farewell"));
    assert.deepEqual(viaStdio.candidates, farewell.candidates, "stdio relays the same owner's answer");
    assert.deepEqual(childPids(stdioPid), [], "stdio starts nothing of its own");
    const sideFresh = await eventually(async () => {
      const value = await call(http2, "java_symbol", query(side, "demo.Greeter"));
      return value.exact === "match" && value;
    }, 120000);
    record.sideRecovered = sideFresh.exact;
    record.gc = await converged(owner, 2 * gcCycleMs + 1500);

  } catch (error) {
    record.primaryError = { message: String(error), stack: error.stack };
    throw error;
  } finally {
    await copyEvidence(owner, t.name).catch(error => { record.copyError = String(error); });
    try {
      record.closeout = await closeRecoveryOwner(owner);
    } finally { await evidence(t.name, record); }
  }
});
