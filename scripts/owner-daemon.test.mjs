import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { startOwnerDaemon } from "./owner-daemon.mjs";

const root = path.resolve(import.meta.dirname, "..");
const serverJs = path.join(root, "dist/server.js");

function stopFixture(t) {
  const base = realpathSync(mkdtempSync(path.join(os.tmpdir(), "owner-stop-")));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  return { serverJs, cacheRoot: path.join(base, "cache"), ephemeralCache: true };
}

test("concurrent and repeated daemon stops do not leave the grace timer live", async t => {
  const timers = () => process.getActiveResourcesInfo().filter(value => value === "Timeout").length;
  const before = timers();
  const owner = await startOwnerDaemon(stopFixture(t));
  t.after(() => owner.stop());
  const stopping = owner.stop();
  assert.equal(owner.stop(), stopping);
  await stopping;
  assert.equal(owner.stop(), stopping);
  assert.equal(owner.alive(), false);
  assert.equal(timers(), before);
});

test("a stopped daemon still gets the full grace period before force reaping", { timeout: 60_000 }, async t => {
  const opts = stopFixture(t);
  const owner = await startOwnerDaemon(opts);
  t.after(() => owner.stop());
  process.kill(owner.pid, "SIGSTOP");
  const start = performance.now();
  await owner.stop();
  assert.ok(performance.now() - start >= 4990);
  assert.throws(() => process.kill(-owner.pid, 0), /ESRCH/);
  assert.equal(existsSync(opts.cacheRoot), false);
});

test("failed daemon startup reaps the child and removes its private cache", async t => {
  const opts = stopFixture(t);
  const base = path.dirname(opts.cacheRoot);
  symlinkSync(path.join(root, "dist/mac-platform"), path.join(base, "mac-platform"));
  writeFileSync(path.join(base, "http-server.js"), "throw new Error('startup fixture failed');\n");
  await assert.rejects(startOwnerDaemon({ ...opts, serverJs: path.join(base, "server.js") }), /startup fixture failed/);
  assert.equal(existsSync(opts.cacheRoot), false);
});

test("a driver's owner daemon is isolated, advertised on loopback and fully reaped on stop", { timeout: 60_000 }, async t => {
  if (!existsSync(serverJs)) { t.skip("BLOCKED_ENV: compiled candidate server unavailable"); return; }
  const base = realpathSync(mkdtempSync(path.join(os.tmpdir(), "owner-daemon-test-")));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const cacheRoot = path.join(base, "cache");
  const ambient = path.join(base, "ambient");
  const owner = await startOwnerDaemon({ serverJs, cacheRoot, ephemeralCache: true, env: { JAVA_LSP_CACHE_BASE: ambient, JAVA_LSP_TELEMETRY_DIR: ambient, PATH: process.env.PATH, HOME: "/nonexistent-production-home" } });
  let stopped = false;
  t.after(() => stopped ? undefined : owner.stop());
  const endpoint = new URL(owner.url);
  assert.equal(endpoint.hostname, "127.0.0.1");
  assert.notEqual(endpoint.port, "38456", "never the production port");
  assert.equal(JSON.parse(readFileSync(path.join(cacheRoot, "owner-endpoint.json"), "utf8")).pid, owner.pid);
  assert.equal(owner.relayEnv.JAVA_LSP_OWNER_ENDPOINT, owner.url, "the relay reaches this owner and no other");
  assert.equal(owner.relayEnv.JAVA_LSP_CACHE_ROOT, realpathSync(cacheRoot));
  assert.equal(owner.relayEnv.JAVA_LSP_CACHE_BASE, realpathSync(cacheRoot));
  assert.notEqual(owner.relayEnv.JAVA_LSP_TELEMETRY_DIR, ambient);
  assert.equal(existsSync(ambient), false);
  const reply = await fetch(owner.url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "owner-daemon-test", version: "1" } } }) });
  assert.equal(reply.status, 200, await reply.text());
  assert.equal(owner.alive(), true);
  await owner.stop();
  stopped = true;
  assert.equal(owner.alive(), false);
  assert.throws(() => process.kill(-owner.pid, 0), /ESRCH/, "no member of the owner's process group survives");
  assert.equal(existsSync(cacheRoot), false, "an ephemeral cache goes with its owner");
});
