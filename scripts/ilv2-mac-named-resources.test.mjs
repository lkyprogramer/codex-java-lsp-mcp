import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { sha256 } from "./ilv2-mac-contracts.mjs";
import { isResourceSelector, readNamedResources } from "./ilv2-mac-named-resources.mjs";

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
  const root = await mkdtemp(path.join(tmpdir(), "named-resources-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, ".git"));
  for (const [relative, body] of Object.entries(sources)) {
    const file = path.join(root, relative);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, body);
  }
  return root;
}

async function read(root, selectors, { bytes = 4096, terms = [], maxLines, wrappedRun = run, signal, binary = rg } = {}) {
  const receipts = [];
  const payloads = [];
  const fallbacks = [];
  let remaining = bytes;
  const delivery = {
    stopped: () => signal?.aborted ?? false,
    remainingBytes: () => remaining,
    payload: (stage, bytes) => payloads.push({ stage, bytes }),
    fallback: (stage, reason, error) => fallbacks.push({ stage, reason, ...(error ? { error } : {}) }),
    source(stage, receipt) {
      assert.ok(receipt.bytes <= remaining, "delivery must receive only whole lines within its byte budget");
      remaining -= receipt.bytes;
      receipts.push({ stage, ...receipt });
      return true;
    }
  };
  await readNamedResources({ corpusRoot: root, selectors, terms, rg: binary, run: wrappedRun, delivery,
    remainingMs: () => 5000, signal, maxLines,
    sourceReceipt: (path, startLine, endLine, text) => ({ path, startLine, endLine, text, sha256: sha256(text), bytes: Buffer.byteLength(text) })
  });
  return { receipts, payloads, fallbacks };
}

test("classifies only literal configuration paths and one basename wildcard with a stem", () => {
  for (const selector of ["application.yml", "alpha/prod/application-*.yaml", "名称.xml", "resources/logging.properties"]) {
    assert.equal(isResourceSelector(selector), true, selector);
  }
  for (const selector of ["demo.OrderMapper", "Order.java", "../a.xml", "/a.xml", "a/../b.xml", "!a.yml",
    "*.yml", "a**.yml", "a*/b.yml", "a?.xml", "a[0].xml", "{a,b}.yml", "https://a.yml", "classpath:a.yml", "C:\\a.xml"]) {
    assert.equal(isResourceSelector(selector), false, selector);
  }
});

test("native rg honors ignore, hidden and symlink rules and prefers exact directory hints", async t => {
  const root = await fixture(t, {
    ".gitignore": "a-main/ignored.yml\nignored/\n",
    "a-main/application-1.yml": "a1",
    "a-main/application-2.yml": "a2",
    "a-main/ignored.yml": "ignore",
    "b-main/application-1.yml": "b1",
    "b-main/.application-hidden.yml": "hidden",
    "ignored/application-1.yml": "ignore",
    ".shadow/application-1.yml": "hidden"
  });
  await symlink("application-1.yml", path.join(root, "b-main", "application-alias.yml"));
  await symlink("b-main", path.join(root, "linked"));
  const neutral = await read(root, ["application-*.yml"]);
  assert.deepEqual(neutral.receipts.map(row => row.path), [
    "a-main/application-1.yml", "b-main/application-1.yml", "a-main/application-2.yml"
  ]);
  assert.deepEqual(neutral.receipts.map(row => row.text), ["a1", "b1", "a2"]);
  assert.ok(neutral.payloads.some(row => row.stage === "file-list" && row.bytes > 0));
  assert.ok(neutral.receipts.every(row => row.stage === "named-file"));
  const qualified = await read(root, ["application-*.yml"], { terms: ["b-main"] });
  assert.deepEqual(qualified.receipts.map(row => row.path), ["b-main/application-1.yml"]);
  const literal = await read(root, ["a-main/ignored.yml"]);
  assert.deepEqual(literal.receipts, []);
});

test("whole UTF-8 lines fit the exact byte budget, oversized first lines preserve chances for other files", async t => {
  const root = await fixture(t, {
    "a.properties": "中文🚀\nNEXT\n",
    "b.properties": "x",
    "windows.yaml": "a\nb\nc\nd\ne\n",
    "真实文件.xml": "a\nb\n"
  });
  const exact = await read(root, ["a.properties"], { bytes: 10 });
  assert.deepEqual(exact.receipts.map(({ startLine, endLine, text, bytes }) => ({ startLine, endLine, text, bytes })), [
    { startLine: 1, endLine: 1, text: "中文🚀", bytes: 10 }
  ]);
  assert.equal(exact.receipts[0].sha256, sha256("中文🚀"));
  assert.deepEqual((await read(root, ["a.properties"], { bytes: 9 })).receipts, []);
  const peers = await read(root, ["a.properties", "b.properties"], { bytes: 10 });
  assert.deepEqual(peers.receipts.map(row => row.path), ["b.properties"]);
  const windows = await read(root, ["windows.yaml"], { bytes: 7, maxLines: 2 });
  assert.deepEqual(windows.receipts.map(row => [row.startLine, row.endLine, row.text]), [[1, 2, "a\nb"], [3, 4, "c\nd"], [5, 5, "e"]]);
  const split = await read(root, ["真实文件.xml"], { bytes: 2 });
  assert.deepEqual(split.receipts.map(row => [row.path, row.startLine, row.endLine, row.text]), [
    ["真实文件.xml", 1, 1, "a"], ["真实文件.xml", 2, 2, "b"]
  ]);
});

test("only accepted literal classpath references follow their origin resource root and only one hop", async t => {
  const root = await fixture(t, {
    "a/src/main/resources/application.yaml": [
      "import: classpath:/dir/target.yml",
      "invalidSlash: classpath://double.yml",
      "invalidQuery: classpath:query.yml?id=4",
      "invalidSuffix: classpath:matrix.yml;variant=abc",
      "url: https://example.invalid/classpath:url.yml",
      "dynamic: classpath:${profile}.yml",
      "parent: classpath:../cross.yml",
      "foreign: classpath:missing.yml"
    ].join("\n"),
    "a/src/main/resources/dir/target.yml": "next: classpath:second.yml",
    "a/src/main/resources/second.yml": "not delivered",
    "a/src/main/resources/double.yml": "not delivered",
    "a/src/main/resources/query.yml": "not delivered",
    "a/src/main/resources/matrix.yml": "not delivered",
    "a/src/main/resources/url.yml": "not delivered",
    "a/src/main/cross.yml": "not delivered",
    "b/src/main/resources/missing.yml": "not delivered",
    "z.properties": "first"
  });
  const result = await read(root, ["application.yaml", "z.properties"]);
  assert.deepEqual(result.receipts.map(row => [row.stage, row.path]), [
    ["named-file", "a/src/main/resources/application.yaml"],
    ["named-file", "z.properties"],
    ["resource-ref", "a/src/main/resources/dir/target.yml"]
  ]);
  const short = await read(root, ["application.yaml"], { bytes: 3 });
  assert.deepEqual(short.receipts, []);
});

test("truncated enumeration is observable and never produces partial receipts", async t => {
  const root = await fixture(t, { "real.yml": "value: true" });
  const result = await read(root, ["real.yml"], { wrappedRun: async (...args) => {
    const real = await run(...args);
    return { ...real, bytes: real.bytes + 1 };
  } });
  assert.deepEqual(result.receipts, []);
  assert.deepEqual(result.fallbacks, [{ stage: "file-list", reason: "RESOURCE_LIST_TRUNCATED" }]);
});

test("eight-path cap is shared by direct files and first-hop references", async t => {
  const names = Array.from({ length: 6 }, (_, index) => `cfg-${index}.properties`);
  const root = await fixture(t, {
    ...Object.fromEntries(names.map(name => [name, "direct"])),
    "module/src/main/resources/base.yml": "a: classpath:one.yml\nb: classpath:two.yml",
    "module/src/main/resources/one.yml": "first",
    "module/src/main/resources/two.yml": "second"
  });
  const result = await read(root, ["cfg-*.properties", "base.yml"]);
  assert.equal(new Set(result.receipts.map(row => row.path)).size, 8);
  assert.deepEqual(result.receipts.filter(row => row.stage === "resource-ref").map(row => row.path), ["module/src/main/resources/one.yml"]);
  assert.equal(result.receipts.at(-1).stage, "resource-ref");
});

test("cancellation after the real listing leaves terminal classification to the caller", async t => {
  const root = await fixture(t, { "real.properties": "ready" });
  const controller = new AbortController();
  const result = await read(root, ["real.properties"], {
    signal: controller.signal,
    wrappedRun: async (...args) => {
      const result = await run(...args);
      controller.abort();
      return result;
    }
  });
  assert.deepEqual(result.receipts, []);
  assert.deepEqual(result.fallbacks, []);
  assert.equal(result.payloads[0].stage, "file-list");
});

test("real rg lists only requested basenames, then optionally lists only referenced basenames", async t => {
  const root = await fixture(t, {
    "a/src/main/resources/base.yaml": "a: classpath:dir/x.xml",
    "a/src/main/resources/dir/x.xml": "first",
    "b/src/main/resources/dir/x.xml": "wrong module",
    "unrelated.yml": "skip",
    "unrelated.xml": "skip",
    "z.properties": "present"
  });
  const observed = [];
  const result = await read(root, ["base.yaml", "z.properties"], {
    wrappedRun: async (...args) => {
      const response = await run(...args);
      observed.push(response.stdout.split("\0").filter(Boolean).map(file => file.replace(/^\.\//, "")).sort());
      return response;
    }
  });
  assert.deepEqual(observed, [
    ["a/src/main/resources/base.yaml", "z.properties"],
    ["a/src/main/resources/dir/x.xml", "b/src/main/resources/dir/x.xml"]
  ]);
  assert.deepEqual(result.receipts.map(row => row.path), [
    "a/src/main/resources/base.yaml", "z.properties", "a/src/main/resources/dir/x.xml"
  ]);
});

test("exactly eight matches are complete and a ninth reports the cap separately", async t => {
  const files = Object.fromEntries(Array.from({ length: 8 }, (_, index) => [`part-${index}.yaml`, "present"]));
  const root = await fixture(t, files);
  const eight = await read(root, ["part-*.yaml"]);
  assert.equal(eight.receipts.length, 8);
  assert.deepEqual(eight.fallbacks, []);

  await writeFile(path.join(root, "part-8.yaml"), "outside");
  const nine = await read(root, ["part-*.yaml"]);
  assert.equal(nine.receipts.length, 8);
  assert.deepEqual(nine.fallbacks, [{ stage: "named-file", reason: "RESOURCE_PATH_LIMIT" }]);
});

test("real process and file I/O failures carry errors to the driver", async t => {
  const root = await fixture(t, { "gone.yaml": "value", "ok.properties": "value" });
  const absentRg = await read(root, ["gone.yaml"], { binary: path.join(root, "missing-rg") });
  assert.equal(absentRg.fallbacks[0]?.reason, "RESOURCE_LIST_FAILED");
  assert.equal(absentRg.fallbacks[0]?.error?.code, "ENOENT");

  const failedRg = await read(root, ["gone.yaml"], {
    wrappedRun: (_binary, _args, options) => run(process.execPath, ["-e", "process.exit(2)"], options)
  });
  assert.equal(failedRg.fallbacks[0]?.reason, "RESOURCE_LIST_FAILED");
  assert.match(failedRg.fallbacks[0]?.error?.message ?? "", /exit 2/);

  const disappeared = await read(root, ["gone.yaml", "ok.properties"], {
    wrappedRun: async (...args) => {
      const response = await run(...args);
      await rm(path.join(root, "gone.yaml"));
      return response;
    }
  });
  assert.equal(disappeared.fallbacks[0]?.reason, "RESOURCE_UNREADABLE");
  assert.equal(disappeared.fallbacks[0]?.error?.code, "ENOENT");
  assert.deepEqual(disappeared.receipts.map(row => row.path), ["ok.properties"]);
});

test("a selector directory must match exactly, even if a nested filename matches its basename glob", async t => {
  const root = await fixture(t, {
    "cfg-one.xml": "root config",
    "org/cfg-one.xml": "correct",
    "org/cfg-dir/cfg-two.xml": "wrong nested path",
    "org/cfg-dir/unrelated.xml": "wrong basename"
  });
  const result = await read(root, ["org/cfg-*.xml"]);
  assert.deepEqual(result.receipts.map(row => row.path), ["org/cfg-one.xml"]);
  for (const selector of ["./cfg-one.xml", "./cfg-*.xml"]) {
    const fromRoot = await read(root, [selector]);
    assert.deepEqual(fromRoot.receipts.map(row => row.path), ["cfg-one.xml"], selector);
  }
});

test("an XML element text or attribute can name a single literal classpath resource", async t => {
  const root = await fixture(t, {
    "module/src/main/resources/config.xml": '<beans><value>classpath:text.yml</value><import resource="classpath:/attribute.yml"/></beans>',
    "module/src/main/resources/text.yml": "text",
    "module/src/main/resources/attribute.yml": "attribute",
    "other/src/main/resources/text.yml": "wrong module"
  });
  const result = await read(root, ["config.xml"]);
  assert.deepEqual(result.receipts.map(row => row.path), [
    "module/src/main/resources/config.xml",
    "module/src/main/resources/text.yml",
    "module/src/main/resources/attribute.yml"
  ]);
});
