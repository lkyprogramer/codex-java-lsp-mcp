import { appendFileSync, closeSync, fstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { assertOwnerLock, ownerChildStdio } from "../dist/mac-platform/owner-lock.js";
import { startBuildProcess } from "../dist/index-builder/build-process.js";
import { callMacNative } from "../dist/mac-platform/clonefile.js";
import { close, openIndexDb } from "../dist/java-index/sql/driver.js";

const root = process.argv[2];
const options = JSON.parse(readFileSync(path.join(root, "options.json"), "utf8"));
const pgid = Number(execFileSync("/bin/ps", ["-o", "pgid=", "-p", String(process.pid)], { encoding: "utf8" }).trim());
const record = value => appendFileSync(path.join(root, "timeline.jsonl"), `${JSON.stringify({ ...value, pid: process.pid, pgid, at: performance.timeOrigin + performance.now() })}\n`);
assertOwnerLock();
record({ type: "ready", execPath: process.execPath, versions: { ...process.versions } });
let builder, lastCommand;
const children = new Set();
if (options.child) {
  const child = spawn(process.execPath, [path.join(options.sourceRoot, "scripts/ilv2-mac-owner-descendant.mjs"), root, String(options.depth ?? 1)],
    { env: process.env, stdio: ownerChildStdio(["ignore", "inherit", "inherit"]) });
  children.add(child);
}
if (options.builder) {
  // Under a conventional source root, so the build really parses it (files >= 1 is asserted).
  mkdirSync(path.join(root, "repo", "src", "main", "java"), { recursive: true });
  writeFileSync(path.join(root, "repo", "src", "main", "java", "Example.java"), "class Example { int value; int get() { return value; } }\n");
  // The production builder is one process per job (MAC-08B removed the resident serve builder).
  // It is held at its first write by this fixture's write transaction on the job DB, so its PGID
  // and fd4 are read while the job is still running; then the job must finish with a parsed
  // synthetic file and the builder must exit. A SIGSTOP freeze is not used: on a busy host lsof
  // then sat in an uninterruptible wait that execFileSync's timeout could not end, so the builder
  // was never resumed. The test process, not this owner, probes the held builder (ps and
  // proc_pidfdinfo): an lsof spawned here sat in an uninterruptible wait well past its SIGKILL on
  // this host and then pinned the fixture's process group at closeout.
  const dbPath = path.join(options.cacheRoot, "index.sqlite");
  const gate = openIndexDb(dbPath);
  gate.exec("BEGIN IMMEDIATE");
  const attempt = startBuildProcess({ repoRoot: path.join(root, "repo"), dbPath,
    job: { id: 1, kind: "full", generation: 1 }, grant: { parserTokens: 1, captures: [] } });
  builder = attempt.child;
  const closed = new Promise(resolve => attempt.child.once("close", (code, signal) => resolve({ code, signal })));
  await new Promise((resolve, reject) => { attempt.child.once("spawn", resolve); attempt.child.once("error", reject); });
  const lockStat = fstatSync(4, { bigint: true });
  const ownerLock = `${lockStat.dev}:${lockStat.ino}`;
  record({ type: "builder-held", builderPid: attempt.child.pid, ownerLock });
  // Released at a budget inside the builder's 5 s busy timeout (which starts later, at its first
  // write) and above the test's three 1.2 s probe attempts, so a missing probe fails this record
  // instead of failing the held job.
  const PROBE_BUDGET_MS = 4500;
  const holdStarted = performance.now();
  let probed = false;
  try {
    while (!probed && performance.now() - holdStarted < PROBE_BUDGET_MS) {
      try {
        const command = JSON.parse(readFileSync(path.join(root, "command.json"), "utf8"));
        if (command.id !== lastCommand && command.type === "builder-probed") { lastCommand = command.id; probed = true; }
      } catch (error) { if (error.code !== "ENOENT") throw error; }
      if (!probed) await delay(25);
    }
  }
  // A rollback leaves the WAL snapshot unchanged, so the waiting builder takes the lock, not BUSY_SNAPSHOT.
  finally { gate.exec("ROLLBACK"); close(gate); }
  const holdMs = performance.now() - holdStarted;
  // The result never settles if the builder dies first (startBuildProcess leaves that to the scheduler).
  const outcome = await Promise.race([attempt.result.then(value => value, error => ({ kind: "failed", error: String(error) })),
    closed.then(exit => ({ kind: "exited", error: `builder exited before its result: ${JSON.stringify(exit)}` }))]);
  const exit = await closed;
  builder = undefined;
  record({ type: "builder-serving", status: { state: "idle", pid: attempt.child.pid, ok: outcome.kind === "result" && outcome.result.ok,
    files: outcome.kind === "result" ? outcome.result.files : 0,
    error: outcome.error ?? (probed ? undefined : `no builder probe within ${PROBE_BUDGET_MS} ms`), exit, ownerLock, probed, holdMs } });
}
for (;;) {
  try {
    const command = JSON.parse(readFileSync(path.join(root, "command.json"), "utf8"));
    if (command.id !== lastCommand) {
      lastCommand = command.id;
      if (command.type === "close-lock") { closeSync(4); record({ type: "lock-closed" }); }
      if (command.type === "check-lock") {
        try { assertOwnerLock(); record({ type: "lock-valid" }); }
        catch (error) { record({ type: "lock-invalid", code: error.code ?? error.message }); }
      }
      if (command.type === "check-child-binding") {
        try { ownerChildStdio(["ignore", "inherit", "inherit"], { ...process.env, ILV2_OWNER_CACHE_ROOT: undefined }); record({ type: "child-binding-accepted" }); }
        catch (error) { record({ type: "child-binding-rejected", error: error.message }); }
      }
      if (command.type === "check-native-call") {
        try { record({ type: "native-call", ok: true, result: await callMacNative(["verify-owner-lock", process.env.ILV2_OWNER_CACHE_ROOT]) }); }
        catch (error) { record({ type: "native-call", ok: false, error: error.message }); }
      }
      if (command.type === "stop") {
        builder?.kill("SIGKILL");
        for (const child of children) child.kill("SIGTERM");
        record({ type: "normal-exit" }); process.exit(0);
      }
    }
  } catch (error) { if (error.code !== "ENOENT") throw error; }
  await delay(25);
}
