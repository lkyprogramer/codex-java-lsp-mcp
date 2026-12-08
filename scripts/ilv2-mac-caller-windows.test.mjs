import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { callerWindowPlan, readCallerWindows } from "./ilv2-mac-caller-windows.mjs";

const rg = process.env.ILV2_RG_BIN ?? "/opt/homebrew/bin/rg";
const execute = promisify(execFile);

async function run(binary, args, { cwd, timeoutMs, signal }) {
  try {
    const { stdout } = await execute(binary, args, { cwd, timeout: timeoutMs, signal, encoding: "buffer" });
    return { code: 0, stdout: stdout.toString("utf8"), bytes: stdout.length };
  } catch (error) {
    if (typeof error.code !== "number" || !Buffer.isBuffer(error.stdout)) throw error;
    return { code: error.code, stdout: error.stdout.toString("utf8"), bytes: error.stdout.length };
  }
}

async function fixture(t, sources) {
  const root = await mkdtemp(path.join(tmpdir(), "caller-windows-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [relative, body] of Object.entries(sources)) {
    const file = path.join(root, relative);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, body);
  }
  return root;
}

function sourceReceipt(path, startLine, endLine, text) {
  return { path, startLine, endLine, text, bytes: Buffer.byteLength(text) };
}

async function read(root, plan, opts = {}) {
  const receipts = [], payloads = [], fallbacks = [], commands = [];
  let remaining = opts.bytes ?? 14336;
  const delivery = {
    stopped: () => opts.signal?.aborted ?? false,
    remainingBytes: () => remaining,
    payload: (stage, bytes) => payloads.push({ stage, bytes }),
    fallback: (stage, reason, error) => fallbacks.push({ stage, reason, error }),
    source(stage, receipt) {
      assert.ok(receipt.bytes <= remaining, "deliver only complete lines that fit");
      receipts.push({ stage, ...receipt });
      remaining -= receipt.bytes;
      return true;
    }
  };
  await readCallerWindows({ corpusRoot: root, plan, rg, remainingMs: opts.remainingMs ?? (() => 5000),
    signal: opts.signal, window: opts.window, delivery, sourceReceipt,
    run: (...args) => {
      commands.push(args[1]);
      return (opts.run ?? run)(...args);
    },
    async readSpan(corpusRoot, relativePath, startLine, endLine) {
      const lines = (await readFile(path.join(corpusRoot, relativePath), "utf8")).split("\n");
      const end = Math.min(endLine, lines.length);
      return sourceReceipt(relativePath, startLine, end, lines.slice(startLine - 1, end).join("\n"));
    }
  });
  return { receipts, payloads, fallbacks, commands };
}

const plan = callerWindowPlan("Find the callers of the method.", ["Notifier.send"]);

test("plan requires incoming intent, distinguishes types and resources, and keeps Unicode identifiers", () => {
  assert.deepEqual(callerWindowPlan("查生产代码里谁调用了这些方法", [
    "com.acme.Notifier.send", "com.acme.Notifier#send", "Outer.Inner", "logging.level.root",
    "application-prod.yml", "Notifier.CONSTANT", "名称#发送", "δοκιμή.Σύστημα.κλήση"
  ]), { mainOnly: true, members: [
    { owner: "com.acme.Notifier", method: "send" },
    { owner: "名称", method: "发送" },
    { owner: "δοκιμή.Σύστημα", method: "κλήση" }
  ] });
  for (const prompt of ["What does Notifier.send call?", "列出 Notifier.send 所调用的下游方法", "Find the declaration", "List outgoing calls from Notifier.send"]) {
    assert.equal(callerWindowPlan(prompt, ["Notifier.send"]), undefined, prompt);
  }
  assert.equal(callerWindowPlan("Find callers", ["only.a.type", "Outer.Inner", "trace.log"]), undefined);
  assert.deepEqual(callerWindowPlan("Call sites for send, main only", ["Notifier.send"]), {
    mainOnly: true, members: [{ owner: "Notifier", method: "send" }]
  });
  assert.deepEqual(callerWindowPlan("Find calls to send in main code and tests", ["Notifier#send(java.lang.String)"]), {
    mainOnly: false, members: [{ owner: "Notifier", method: "send" }]
  });
});

test("native rg anchors late call lines and rotates windows across files with main-only filtering", async t => {
  const body = [
    "import demo.Notifier;", "import static demo.Notifier.send;", "void send() {}",
    ...Array.from({ length: 100 }, () => "// filler"), "调用者 . send (text);",
    "调用者.send(text);", ...Array.from({ length: 42 }, () => "filler"), "调用者.send(later);"
  ].join("\n");
  const root = await fixture(t, {
    "one/src/main/java/调用:甲.java": body, "two/src/main/java/B.java": "Notifier field;\nfield.send(msg);",
    "one/src/test/java/Tests.java": "Notifier testField;\ntestField.send(msg);",
    "one/src/main/java/Declaration.java": "import demo.Notifier;\nvoid send() {}",
    "one/src/main/java/Unrelated.java": "other.send(msg);"
  });
  const main = await read(root, { ...plan, mainOnly: true });
  assert.deepEqual(main.receipts.map(r => [r.path, r.startLine, r.endLine]), [
    ["one/src/main/java/调用:甲.java", 84, 125], ["two/src/main/java/B.java", 1, 2], ["one/src/main/java/调用:甲.java", 128, 148]
  ]);
  assert.ok(main.receipts[0].text.includes("调用者 . send (text);"));
  assert.equal(main.commands.length, 2);
  assert.deepEqual(main.payloads.map(r => r.stage), ["caller-files", "caller-lines"]);
  assert.ok(main.receipts.every(r => r.stage === "caller-window"));
  assert.ok((await read(root, plan)).receipts.some(r => r.path.includes("/test/")));
});

test("source budget preserves the entire UTF-8 anchor and rejects an anchor one byte over", async t => {
  const anchor = "名称.发送(\u0022😀\u0022);";
  const root = await fixture(t, { "源.java": `名称 field;\n${anchor}\nnext` });
  const query = callerWindowPlan("谁调用了这个方法", ["名称#发送"]);
  const exact = Buffer.byteLength(anchor);
  const fits = await read(root, query, { bytes: exact });
  assert.deepEqual(fits.receipts, [{ stage: "caller-window", ...sourceReceipt("源.java", 2, 2, anchor) }]);
  assert.deepEqual(fits.fallbacks, []);
  const blocked = await read(root, query, { bytes: exact - 1 });
  assert.deepEqual(blocked.receipts, []);
  assert.deepEqual(blocked.fallbacks, [
    { stage: "caller-window", reason: "CALLER_ANCHOR_OVER_BUDGET", error: undefined }
  ]);
});

test("a skipped anchor leaves budget for peers and a shortened source is not an oversize anchor", async t => {
  const root = await fixture(t, {
    "A.java": `Notifier n;\nn.send("${"x".repeat(74)}");`,
    "B.java": "Notifier n;\nn.send(x);"
  });
  const result = await read(root, plan, { bytes: 30, window: { before: 0, after: 0, maxLines: 1 } });
  assert.deepEqual(result.receipts, [{ stage: "caller-window", ...sourceReceipt("B.java", 2, 2, "n.send(x);") }]);
  assert.deepEqual(result.fallbacks, [
    { stage: "caller-window", reason: "CALLER_ANCHOR_OVER_BUDGET", error: undefined }
  ]);
  const shortened = await read(root, plan, { bytes: 30, run: async (...args) => {
    const result = await run(...args);
    if (args[1].includes("--line-number")) {
      await writeFile(path.join(root, "A.java"), "x".repeat(74));
    }
    return result;
  } });
  assert.ok(shortened.receipts.every(row => row.path === "B.java"));
  assert.deepEqual(shortened.fallbacks, []);
});

test("candidate and per-file match limits are observable and protocol errors do not become misses", async t => {
  const paths = Object.fromEntries(Array.from({ length: 129 }, (_, i) => [`A${String(i).padStart(3, "0")}.java`, "Notifier n;\nn.send(x);"]));
  const capped = await read(await fixture(t, paths), plan);
  assert.ok(capped.fallbacks.some(r => r.stage === "caller-files" && /LIMIT/.test(r.reason)));
  assert.equal(capped.commands.length, 2);
  assert.ok(capped.receipts.length <= 8);

  const one = await fixture(t, { "A.java": ["Notifier n;", ...Array.from({ length: 9 }, () => "n.send(x);")].join("\n") });
  const lines = await read(one, plan, { window: { before: 0, after: 0, maxLines: 1 } });
  assert.equal(lines.receipts.length, 8);
  assert.ok(lines.fallbacks.some(r => r.stage === "caller-lines" && /LIMIT/.test(r.reason)));
  const acrossOwners = await fixture(t, { "Shared.java": [
    "First a; Second b;", ...Array(5).fill("a.send(x);"), ...Array(5).fill("b.allow(x);")
  ].join("\n") });
  const members = callerWindowPlan("Find callers", ["First.send", "Second.allow"]);
  const combined = await read(acrossOwners, members, { window: { before: 0, after: 0, maxLines: 1 } });
  assert.equal(combined.commands.length, 4);
  assert.equal(combined.receipts.length, 8);
  assert.ok(combined.fallbacks.some(r => r.stage === "caller-lines" && r.reason === "CALLER_POSITION_LIMIT"));
  const malformed = await read(one, plan, { run: async () => ({ code: 0, stdout: "A.java", bytes: 6 }) });
  assert.equal(malformed.commands.length, 1);
  assert.ok(malformed.fallbacks.some(r => r.stage === "caller-files" && /TRUNCATED|INVALID/.test(r.reason)));
});

test("cancellation and deadline stop follow-up commands and source delivery", async t => {
  const root = await fixture(t, { "A.java": "Notifier n;\nn.send(x);" });
  const controller = new AbortController();
  const cancelled = await read(root, plan, { signal: controller.signal, run: async (...args) => {
    const result = await run(...args);
    controller.abort();
    return result;
  } });
  assert.equal(cancelled.commands.length, 1);
  assert.deepEqual(cancelled.receipts, []);
  assert.equal((await read(root, plan, { remainingMs: () => 0 })).commands.length, 0);
  assert.equal((await read(root, plan, { signal: AbortSignal.abort() })).commands.length, 0);
});

test("caller questions handle which-subject grammar without routing examples or outgoing requests", () => {
  const terms = ["Notifier.send"];
  for (const question of ["Which methods call the helper?", "Which method calls this member?", "Which classes call it?"]) {
    assert.deepEqual(callerWindowPlan(`${question} Only main (non-test) sources count.`, terms), {
      mainOnly: true, members: [{ owner: "Notifier", method: "send" }]
    }, question);
  }
  for (const question of [
    "Which methods does the helper call?",
    "What does Foo.bar call? List its downstream call sites.",
    "Which methods does Foo.bar call? Include call sites.",
    "Explain this documentation example: Which methods call the helper?",
    "Find call sites only in the README examples."
  ]) assert.equal(callerWindowPlan(question, terms), undefined, question);
  assert.deepEqual(callerWindowPlan("Which classes call it? Check the main sources and include all tests.", terms), {
    mainOnly: false, members: [{ owner: "Notifier", method: "send" }]
  });
});

test("caller candidates honor gitignore and match root and module main Java trees", async t => {
  const root = await fixture(t, {
    ".gitignore": "Ignored.java\nignored-module/\n",
    "src/main/java/Root.java": "Notifier n;\nn.send(x);",
    "app/src/main/java/nested/Module.java": "Notifier n;\nn.send(x);",
    "app/src/main/java/Ignored.java": "Notifier n;\nn.send(x);",
    "ignored-module/src/main/java/Hidden.java": "Notifier n;\nn.send(x);",
    "app/src/test/java/Test.java": "Notifier n;\nn.send(x);",
    "app/src/main/java/NotJava.properties": "Notifier n;\nn.send(x);"
  });
  await mkdir(path.join(root, ".git"));
  const sourcePaths = result => result.receipts.map(row => row.path).sort();
  assert.deepEqual(sourcePaths(await read(root, { ...plan, mainOnly: true })), [
    "app/src/main/java/nested/Module.java", "src/main/java/Root.java"
  ]);
  assert.deepEqual(sourcePaths(await read(root, plan)), [
    "app/src/main/java/nested/Module.java", "app/src/test/java/Test.java", "src/main/java/Root.java"
  ]);
});

test("caller file search preserves dollar signs in source type names", async t => {
  const root = await fixture(t, {
    "FundsCaller.java": "Funds$ actual;\nactual.send(x);",
    "CashCaller.java": "Cash$Box actual;\nactual.send(x);",
    "OtherCaller.java": "Other actual;\nactual.send(x);",
    "BoxCaller.java": "Box actual;\nactual.send(x);",
    "NestedCaller.java": "Outer.Inner actual;\nactual.send(x);"
  });
  for (const [term, owner, file] of [
    ["demo.Funds$#send", "Funds$", "FundsCaller.java"],
    ["demo.Cash$Box.send", "Cash$Box", "CashCaller.java"],
    ["demo.Outer.Inner#send", "Inner", "NestedCaller.java"]
  ]) {
    const result = await read(root, callerWindowPlan("Which methods call it?", [term]));
    assert.equal(result.commands[0].at(-2), owner, term);
    assert.deepEqual(result.receipts.map(receipt => receipt.path), [file], term);
  }
});
