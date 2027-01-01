import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { capture, run, stableJson } from "./harness-utils.mjs";

test("run resolves on exit code 0 and forwards cwd and env", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "harness-utils-run-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const outputFile = path.join(dir, "observed.json");

  await run(
    process.execPath,
    [
      "-e",
      "const fs = require('node:fs'); fs.writeFileSync(process.argv[1], JSON.stringify({ cwd: process.cwd(), marker: process.env.HARNESS_MARKER }));",
      outputFile
    ],
    { cwd: dir, env: { ...process.env, HARNESS_MARKER: "ok" } }
  );

  const observed = JSON.parse(await readFile(outputFile, "utf8"));
  assert.equal(observed.marker, "ok");
  assert.equal(path.basename(observed.cwd), path.basename(dir));
});

test("run rejects with command and exit code on non-zero exit", async () => {
  await assert.rejects(
    () => run(process.execPath, ["-e", "process.exit(7)"]),
    error => {
      assert.equal(error.message, `${process.execPath} exited with 7`);
      return true;
    }
  );
});

test("capture returns stdout on exit code 0", async () => {
  const output = await capture(process.execPath, ["-e", "process.stdout.write('hello\\n')"]);
  assert.equal(output, "hello\n");
});

test("capture waits for the final bytes from inherited output pipes", async () => {
  const child = "process.stdout.write('tail')";
  const parent = `const child = require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(child)}], { stdio: "inherit" });
    child.once("error", () => process.exit(1));
    child.unref();`;
  assert.equal(await capture(process.execPath, ["-e", parent]), "tail");
});

test("capture rejects with command, exit code, and stderr on non-zero exit", async () => {
  await assert.rejects(
    () => capture(process.execPath, ["-e", "process.stderr.write('boom'); process.exit(3)"]),
    error => {
      assert.equal(error.message, `${process.execPath} exited with 3: boom`);
      return true;
    }
  );
});

test("capture honors allowedExitCodes for Set and array inputs", async () => {
  const fromSet = await capture(
    process.execPath,
    ["-e", "process.stdout.write('diff'); process.exit(1)"],
    { allowedExitCodes: new Set([0, 1]) }
  );
  assert.equal(fromSet, "diff");

  const fromArray = await capture(
    process.execPath,
    ["-e", "process.stdout.write('ok2'); process.exit(2)"],
    { allowedExitCodes: [0, 2] }
  );
  assert.equal(fromArray, "ok2");

  await assert.rejects(
    () => capture(process.execPath, ["-e", "process.stderr.write('bad'); process.exit(3)"], { allowedExitCodes: [0, 1] }),
    /exited with 3: bad/
  );
});

test("capture enforces timeoutMs and resolves normally when finishing before deadline", async () => {
  const fast = await capture(process.execPath, ["-e", "process.stdout.write('fast')"], { timeoutMs: 2000 });
  assert.equal(fast, "fast");

  await assert.rejects(
    () => capture(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { timeoutMs: 50 }),
    error => {
      assert.equal(error.message, `${process.execPath} timed out after 50ms`);
      return true;
    }
  );
});

test("stableJson sorts nested object keys, preserves array order, and omits undefined properties", () => {
  assert.equal(
    stableJson({ b: 1, a: { z: true, m: [3, 1, 2], skip: undefined }, c: null }),
    '{"a":{"m":[3,1,2],"z":true},"b":1,"c":null}'
  );
  assert.equal(stableJson([2, { b: 1, a: 2 }, "x"]), '[2,{"a":2,"b":1},"x"]');
  assert.equal(stableJson("plain"), '"plain"');
  assert.equal(stableJson(42), "42");
  assert.equal(stableJson(null), "null");
});
