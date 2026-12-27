// input: runStaticDiscovery over real files on disk with a fake index client
//        that returns chosen hits (locator hash, evidence source).
// output: R08 regression lock: no READY stale locator, previews bound to the
//         verified evidence source, byte/IO caps, CRLF/UTF-8/EOF ranges,
//         secret redaction, one read per file, snapshot generation check.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  DISCOVERY_FILE_READ_MAX_BYTES,
  DISCOVERY_PREVIEW_LINES,
  DISCOVERY_PREVIEW_MAX_BYTES,
  DISCOVERY_READ_CONCURRENCY,
  DISCOVERY_REQUEST_PREVIEW_MAX_BYTES,
  DISCOVERY_REQUEST_READ_MAX_BYTES,
  RequestSourceReader,
  runStaticDiscovery,
  splitSourceLines,
  type DiscoveryResult
} from "./query.js";
import type { DetailedEntitySearchResult, EntityHit } from "../java-index/entity-search.js";
import { redactPreviewLine } from "./search-document.js";
import type { JavaIndexClientApi } from "../java-index/java-index-client-api.js";

const sha = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

async function repo(files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "r08-preview-"));
  for (const [rel, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, rel)), { recursive: true });
    await writeFile(path.join(root, rel), text, "utf8");
  }
  return root;
}

function hit(relativePath: string, content: string, line = 1, extra: Partial<EntityHit> = {}): EntityHit {
  const name = path.basename(relativePath, ".java");
  return {
    entityId: `type:v2:${relativePath}#demo.${name}`, kind: "type", fqn: `demo.${name}`, simpleName: name,
    relativePath, layer: "FQN", score: 1, line, column: 1, contentHash: sha(content), ...extra
  };
}

function client(hits: EntityHit[], options: { statusGeneration?: number; queryGeneration?: number } = {}): JavaIndexClientApi {
  const status = { state: "READY" as const, indexedGeneration: options.statusGeneration ?? 1, files: 1, types: 1, methods: 0, edges: 0, snapshotBytes: 0, pendingForeground: 0, pendingBackground: 0, coverage: [], resourceCoverage: [] };
  return {
    status: async () => status,
    querySearch: async (): Promise<DetailedEntitySearchResult> =>
      ({ hits, truncated: false, selectionLimited: false, work: { postings: 0 }, generation: options.queryGeneration ?? 1 })
  } as unknown as JavaIndexClientApi;
}

const discover = (root: string, hits: EntityHit[], extra: Record<string, unknown> = {}, options?: Parameters<typeof client>[1]) =>
  runStaticDiscovery(client(hits, options), { repoRoot: root, query: "demo.A", searchMode: "text", ...extra });

const withRepo = async (files: Record<string, string>, fn: (root: string) => Promise<void>) => {
  const root = await repo(files);
  try {
    await fn(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

test("Q08: a file changed (or deleted) after indexing never yields a READY stale locator", async () => {
  const indexed = "package demo;\nclass A {}\n";
  await withRepo({ "A.java": "package demo;\n\n\nclass A {}\n", "B.java": indexed }, async root => {
    const stale = await discover(root, [hit("A.java", indexed, 2), hit("B.java", indexed, 2), hit("Gone.java", indexed, 2)]);
    assert.equal(stale.scopeState, "PARTIAL");
    assert.equal(stale.stopReason, "source_changed");
    assert.equal(stale.droppedStale, 2, "changed A and deleted Gone are dropped");
    assert.deepEqual(stale.candidates.map(c => c.declaration.relativePath), ["B.java"], "the verified locator stays");
    assert.equal(stale.candidates[0]!.declaration.contentHash, sha(indexed));
    const fresh = await discover(root, [hit("B.java", indexed, 2)]);
    assert.equal(fresh.scopeState, "READY");
    assert.equal(fresh.droppedStale, 0);
    assert.deepEqual(fresh.candidates[0]!.evidenceRange, { relativePath: "B.java", contentHash: sha(indexed), startLine: 2, endLine: 2 });
    assert.equal(fresh.candidates[0]!.preview, "class A {}\n");
  });
});

test("K20: hits from another generation than the status are not stitched into READY", async () => {
  const text = "class A {}\n";
  await withRepo({ "A.java": text }, async root => {
    const r = await discover(root, [hit("A.java", text)], {}, { statusGeneration: 1, queryGeneration: 2 });
    assert.equal(r.scopeState, "PARTIAL");
    assert.equal(r.stopReason, "changed_during_request");
    assert.equal(r.generation, 2, "the reported generation is the hits' own snapshot");
  });
});

test("Q09 (preview=window): a preview has a 4 KiB byte cap and whole lines; the range is recomputed from the kept lines", async () => {
  const longLine = `class A { String x="${"x".repeat(100_000)}"; }\n`;
  const kiloLines = Array.from({ length: 12 }, (_, i) => `// ${String(i).padStart(2, "0")} ${"y".repeat(994)}\n`).join("");
  const exact = `${"z".repeat(DISCOVERY_PREVIEW_MAX_BYTES - 1)}\n${"w".repeat(10)}\n`;
  await withRepo({ "A.java": longLine, "K.java": kiloLines, "E.java": exact }, async root => {
    const huge = await discover(root, [hit("A.java", longLine)], { preview: "window" });
    assert.equal(huge.candidates[0]!.preview, undefined);
    assert.equal(huge.candidates[0]!.previewOmitted, "preview_byte_cap");
    assert.equal(huge.scopeState, "READY", "a verified locator without preview is still complete");

    const kilo = (await discover(root, [hit("K.java", kiloLines)], { preview: "window" })).candidates[0]!;
    assert.ok(Buffer.byteLength(kilo.preview!) <= DISCOVERY_PREVIEW_MAX_BYTES, `${Buffer.byteLength(kilo.preview!)}`);
    assert.equal(splitSourceLines(kilo.preview!).length, 4, "four 1000-byte lines fit, the fifth would exceed 4096");
    assert.deepEqual([kilo.evidenceRange!.startLine, kilo.evidenceRange!.endLine], [1, 4]);
    assert.ok(kiloLines.startsWith(kilo.preview!), "byte-for-byte source window");

    const boundary = (await discover(root, [hit("E.java", exact)], { preview: "window" })).candidates[0]!;
    assert.equal(Buffer.byteLength(boundary.preview!), DISCOVERY_PREVIEW_MAX_BYTES, "exactly 4096 bytes is admitted");
    assert.equal(boundary.evidenceRange!.endLine, 1);
  });
});

test("R08 (preview=window): preview bytes are capped per request (16 KiB); later candidates keep safe locators", async () => {
  const body = Array.from({ length: 3 }, () => `${"q".repeat(999)}\n`).join("");
  const files = Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`F${i}.java`, body]));
  await withRepo(files, async root => {
    const r = await discover(root, Object.keys(files).map(rel => hit(rel, body)), { preview: "window" });
    const total = r.candidates.reduce((sum, c) => sum + Buffer.byteLength(c.preview ?? ""), 0);
    assert.ok(total <= DISCOVERY_REQUEST_PREVIEW_MAX_BYTES, `${total}`);
    assert.equal(r.candidates.length, 8, "no locator is dropped for preview budget");
    assert.equal(total, 16000, "5 x 3000 bytes, then one 1000-byte line in the remaining 1384");
    assert.deepEqual([r.candidates[5]!.evidenceRange!.startLine, r.candidates[5]!.evidenceRange!.endLine], [1, 1],
      "the shortened preview reports its real range");
    assert.ok(r.candidates.slice(6).every(c => c.previewOmitted === "preview_budget" && !c.evidenceRange));
    assert.equal(r.scopeState, "READY");
  });
});

test("R08: a file over 2 MiB is hash-verified by streaming (READY, no preview); the 8 MiB request cap leaves unverified locators", async () => {
  const big = `class Big {}\n${"/".repeat(DISCOVERY_FILE_READ_MAX_BYTES)}\n`;
  const nearCap = `class N {}\n${"/".repeat(DISCOVERY_FILE_READ_MAX_BYTES - 100)}\n`;
  const huge = `class H {}\n${"/".repeat(DISCOVERY_REQUEST_READ_MAX_BYTES)}\n`;
  const files: Record<string, string> = { "Big.java": big, "H.java": huge };
  for (let i = 0; i < 5; i += 1) files[`N${i}.java`] = nearCap;
  await withRepo(files, async root => {
    const large = await discover(root, [hit("Big.java", big)]);
    assert.equal(large.candidates[0]!.previewOmitted, "file_too_large");
    assert.equal(large.candidates[0]!.preview, undefined);
    assert.equal(large.scopeState, "READY", "the locator is verified fresh even without a preview");
    const staleLarge = await discover(root, [hit("Big.java", `${big}changed`)]);
    assert.equal(staleLarge.droppedStale, 1, "a changed large file is still detected");
    const unverifiable = await discover(root, [hit("H.java", huge)]);
    assert.equal(unverifiable.candidates[0]!.previewOmitted, "file_too_large");
    assert.equal(unverifiable.scopeState, "PARTIAL", "over the request read budget the locator is unverified");
    assert.equal(unverifiable.stopReason, "read_budget");
    const r = await discover(root, [0, 1, 2, 3, 4].map(i => hit(`N${i}.java`, nearCap)));
    assert.deepEqual(r.candidates.map(c => c.previewOmitted === "read_budget"), [false, false, false, false, true],
      "four ~2 MiB files fit in 8 MiB, the fifth is not read");
    assert.equal(r.scopeState, "PARTIAL");
  });
});

test("R08: the request deadline stops source reads (locator kept, PARTIAL deadline)", async () => {
  const text = "class A {}\n";
  await withRepo({ "A.java": text }, async root => {
    // The deadline passes after the query answered (R09: one expired on
    // entry never reaches the query; see query-deadline.test.ts).
    let queried = false;
    const base = client([hit("A.java", text)]);
    const r = await runStaticDiscovery({ ...base, querySearch: async (...args: Parameters<JavaIndexClientApi["querySearch"]>) => {
      const result = await base.querySearch(...args);
      queried = true;
      return result;
    } } as JavaIndexClientApi, { repoRoot: root, query: "demo.A", searchMode: "text", budget: { remainingMs: () => (queried ? 0 : 60_000) } });
    assert.equal(r.candidates[0]!.previewOmitted, "deadline");
    assert.equal(r.scopeState, "PARTIAL");
    assert.equal(r.stopReason, "deadline");
  });
});

test("R08: each unique file is read once per request and its hash is recomputed every request", async () => {
  const text = "class A {}\nclass B {}\n";
  await withRepo({ "A.java": text }, async root => {
    const reader = new RequestSourceReader(root);
    const [first, second] = await Promise.all([reader.read("A.java"), reader.read("A.java")]);
    assert.equal(first, second);
    assert.deepEqual(reader.work(), { filesRead: 1, bytesRead: Buffer.byteLength(text) });
    const r = await discover(root, [hit("A.java", text, 1), hit("A.java", text, 2, { entityId: "type:v2:A.java#demo.B", simpleName: "B", fqn: "demo.B" })]);
    assert.deepEqual(r.candidates.map(c => c.preview), [text, "class B {}\n"], "two candidates share one read");
    // Same size and mtime restored would fool an mtime check; the hash does not.
    await writeFile(path.join(root, "A.java"), "class X {}\nclass B {}\n", "utf8");
    const again = await discover(root, [hit("A.java", text, 1)]);
    assert.equal(again.droppedStale, 1);
    assert.ok(!(await reader.read("../outside.java") as { state: string }).state.startsWith("ok"), "no read outside the repo");
  });
});

test("K09/R08: CRLF, lone CR, UTF-8/emoji and EOF ranges use the parser's LF line numbering", async () => {
  const crlf = "package demo;\r\nclass A {\r\n}\r\n";
  const cr = "package demo;\rclass A {\r}\r";
  const emoji = "package demo;\n// 冲正 😀😀\nclass A {}";
  await withRepo({ "C.java": crlf, "R.java": cr, "U.java": emoji }, async root => {
    const c = (await discover(root, [hit("C.java", crlf, 2)])).candidates[0]!;
    assert.equal(c.preview, "class A {\r\n}\r\n", "CRLF stays one terminator per line, bytes untouched");
    assert.deepEqual([c.evidenceRange!.startLine, c.evidenceRange!.endLine], [2, 3]);
    const r = (await discover(root, [hit("R.java", cr, 1)])).candidates[0]!;
    assert.deepEqual([r.evidenceRange!.startLine, r.evidenceRange!.endLine], [1, 1], "a lone CR is line content, as for tree-sitter and rg");
    assert.equal(r.preview, cr);
    const u = (await discover(root, [hit("U.java", emoji, 2)])).candidates[0]!;
    assert.equal(u.preview, "// 冲正 😀😀\nclass A {}", "the last line without terminator is still a line");
    assert.deepEqual([u.evidenceRange!.startLine, u.evidenceRange!.endLine], [2, 3]);
    const eof = await discover(root, [hit("U.java", emoji, 4)]);
    assert.equal(eof.candidates[0]!.previewOmitted, "range_invalid", "a line past EOF is never previewed");
    assert.deepEqual(splitSourceLines("a\r\nb\rc\n"), ["a\r\n", "b\rc\n"]);
    assert.ok(DISCOVERY_PREVIEW_LINES >= 3);
  });
});

test("R08: a recognised credential is redacted and the preview is not source evidence", async () => {
  const canary = "AKIAFIXTURE0CANARY42";
  const text = `package demo;\nclass A {\n    private static final String API_TOKEN = "${canary}";\n    String path = "/orders/refund";\n}\n`;
  await withRepo({ "A.java": text }, async root => {
    const r = await discover(root, [hit("A.java", text, 2)]);
    const candidate = r.candidates[0]!;
    assert.ok(!candidate.preview!.includes(canary), candidate.preview);
    assert.ok(candidate.preview!.includes("/orders/refund"), "a safe route literal is kept");
    const plain = "class T {\n    String[] parts = tokenizer.split(\",\");\n}\n";
    await writeFile(path.join(root, "T.java"), plain, "utf8");
    const call = (await discover(root, [hit("T.java", plain, 1)])).candidates[0]!;
    assert.equal(call.previewKind, "source", "a call on a token-named receiver is not a secret assignment");
    assert.equal(call.preview, plain);
    assert.equal(candidate.previewKind, "redacted-preview");
    assert.ok(!JSON.stringify(r).includes(canary), "the canary appears nowhere in the result");
  });
});

test("R08 review: preview redaction covers setter/call, quoted-key and single-quote shapes; identifier words that merely contain a key word stay source", () => {
  const redacted = [
    'ds.setPassword("hunter2");',
    "db.password='pw12'",
    '"password": "p1",',
    'String accessToken = "t1";',
    'builder.apiKey("k1")',
    'SECRET_KEY = "s1"'
  ];
  for (const line of redacted) {
    const out = redactPreviewLine(line);
    assert.ok(/<value-redacted>/.test(out) && !/hunter2|pw12|"p1"|t1|k1|s1/.test(out), `${line} -> ${out}`);
  }
  for (const line of ['String tokenizerName = "ws";', 'parts = tokenizer.split(",");', 'String path = "/a/b";', 'String label = tokenStore.name("ws");']) {
    assert.equal(redactPreviewLine(line), line, line);
  }
});

test("P01/R08: a document hit previews its own evidence source (XML), verified against the XML hash", async () => {
  const java = "package demo;\npublic interface Mapper {\n    int load(int id);\n}\n";
  const xml = `<mapper namespace="demo.Mapper">\n  <select id="load">\n    SELECT 1\n  </select>\n</mapper>\n`;
  await withRepo({ "src/main/java/demo/Mapper.java": java, "src/main/resources/Mapper.xml": xml }, async root => {
    const docHit = (xmlHash: string): EntityHit => ({
      ...hit("src/main/java/demo/Mapper.java", java, 3),
      kind: "method", layer: "DOCUMENT",
      evidence: { relativePath: "src/main/resources/Mapper.xml", contentHash: xmlHash, startLine: 2, endLine: 4, sourceKind: "framework-key" }
    });
    const r: DiscoveryResult = await discover(root, [docHit(sha(xml))]);
    const candidate = r.candidates[0]!;
    assert.equal(candidate.declaration.relativePath, "src/main/java/demo/Mapper.java", "the target stays the Java method");
    assert.deepEqual(candidate.evidenceRange, { relativePath: "src/main/resources/Mapper.xml", contentHash: sha(xml), startLine: 2, endLine: 4 });
    assert.equal(candidate.preview, `  <select id="load">\n    SELECT 1\n  </select>\n`);
    assert.deepEqual(candidate.matchedBy, ["framework"]);

    const staleXml = await discover(root, [docHit(sha("older xml"))]);
    assert.equal(staleXml.candidates[0]!.previewOmitted, "source_changed");
    assert.equal(staleXml.candidates[0]!.preview, undefined);
    assert.equal(staleXml.scopeState, "PARTIAL");
    assert.equal(staleXml.stopReason, "source_changed");
  });
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(r => { resolve = r; });
  return { promise, resolve };
}

test("prefetch enforces deterministic hit-order read_budget even when later stats resolve first", async () => {
  const chunk = `class N {}\n${"/".repeat(DISCOVERY_FILE_READ_MAX_BYTES - 100)}\n`;
  const files: Record<string, string> = {};
  const paths: string[] = [];
  for (let i = 0; i < 5; i += 1) {
    const rel = `N${i}.java`;
    files[rel] = chunk;
    paths.push(rel);
  }
  await withRepo(files, async root => {
    // Hold N0's stat until N4's stat has already resolved.
    const gateN0 = deferred<void>();
    const n4Resolved = deferred<void>();
    const readPaths: string[] = [];
    const reader = new RequestSourceReader(root, undefined, {
      stat: async filePath => {
        if (filePath.endsWith("N0.java")) await gateN0.promise;
        const info = await stat(filePath);
        if (filePath.endsWith("N4.java")) n4Resolved.resolve();
        return info;
      },
      readFile: async filePath => {
        readPaths.push(path.basename(filePath));
        return readFile(filePath);
      }
    });
    const prefetching = reader.prefetch(paths, DISCOVERY_READ_CONCURRENCY);
    await n4Resolved.promise;
    gateN0.resolve();
    await prefetching;

    const states = await Promise.all(paths.map(async p => (await reader.read(p)).state));
    assert.deepEqual(states, ["ok", "ok", "ok", "ok", "read_budget"]);
    assert.equal(readPaths.includes("N4.java"), false, "rejected path is never read");
    assert.equal(reader.work().filesRead, 4);
    assert.ok(reader.work().bytesRead <= DISCOVERY_REQUEST_READ_MAX_BYTES);

    // Empty prefetch is a no-op; direct concurrent reads also obey the 8 MiB cap.
    await reader.prefetch([]);
    const direct = new RequestSourceReader(root);
    const directResults = await Promise.all(paths.map(p => direct.read(p)));
    assert.equal(directResults.filter(r => r.state === "ok").length, 4);
    assert.equal(directResults.filter(r => r.state === "read_budget").length, 1);
    assert.ok(direct.work().bytesRead <= DISCOVERY_REQUEST_READ_MAX_BYTES);
  });
});

test("prefetch bounds in-flight concurrency and overlaps multi-hit file reads across waves", async () => {
  const files: Record<string, string> = {};
  const paths: string[] = [];
  for (let i = 0; i < 20; i += 1) {
    const rel = i === 19 ? `文件_${i}.java` : `F${String(i).padStart(2, "0")}.java`;
    files[rel] = `package demo;\nclass F${i} {}\n`;
    paths.push(rel);
  }
  await withRepo(files, async root => {
    let inFlightStat = 0;
    let maxInFlightStat = 0;
    let inFlightRead = 0;
    let maxInFlightRead = 0;
    let readWaves = 0;
    let activeResolvers: Array<() => void> = [];

    const flushWave = () => {
      const batch = activeResolvers;
      activeResolvers = [];
      readWaves += 1;
      for (const release of batch) release();
    };

    const reader = new RequestSourceReader(root, undefined, {
      stat: async filePath => {
        inFlightStat += 1;
        maxInFlightStat = Math.max(maxInFlightStat, inFlightStat);
        const info = await stat(filePath);
        inFlightStat -= 1;
        return info;
      },
      readFile: async filePath => {
        inFlightRead += 1;
        maxInFlightRead = Math.max(maxInFlightRead, inFlightRead);
        const gate = deferred<void>();
        activeResolvers.push(() => gate.resolve());
        // Release as soon as a full concurrency wave (or final remainder) is in flight.
        const remainingExpected = Math.min(DISCOVERY_READ_CONCURRENCY, paths.length - readWaves * DISCOVERY_READ_CONCURRENCY);
        if (activeResolvers.length >= remainingExpected) {
          queueMicrotask(flushWave);
        }
        await gate.promise;
        const buf = await readFile(filePath);
        inFlightRead -= 1;
        return buf;
      }
    });

    await reader.prefetch(paths, DISCOVERY_READ_CONCURRENCY);
    assert.ok(maxInFlightStat >= 1 && maxInFlightStat <= DISCOVERY_READ_CONCURRENCY, `maxInFlightStat=${maxInFlightStat}`);
    assert.equal(maxInFlightRead, DISCOVERY_READ_CONCURRENCY, "read pool fills up to concurrency limit");
    assert.equal(readWaves, Math.ceil(paths.length / DISCOVERY_READ_CONCURRENCY), "20 files complete in 3 concurrent waves instead of 20 serial reads");
    assert.equal(reader.work().filesRead, 20);
    const nonAscii = await reader.read("文件_19.java");
    assert.equal(nonAscii.state, "ok");

    // End-to-end 20-hit discovery preserves order and READY status.
    const hits = paths.map(rel => hit(rel, files[rel] ?? "", 2));
    const discovered = await discover(root, hits, { preview: "head" });
    assert.equal(discovered.scopeState, "READY");
    assert.deepEqual(discovered.candidates.map(c => c.declaration.relativePath), paths);
  });
});

test("concurrent growth never verifies a truncated source or exceeds the request byte cap", async () => {
  const size = DISCOVERY_FILE_READ_MAX_BYTES;
  const paths = ["甲.java", "B.java", "C.java", "D.java", "E.java"];
  const files = Object.fromEntries(paths.map(name => [name, "a".repeat(size)]));
  await withRepo(files, async root => {
    // The files doubled between the initial stat and opening their descriptors.
    const reader = new RequestSourceReader(root, undefined, { stat: async () => ({ size: size / 2 }) });
    await reader.prefetch(paths);
    for (const name of paths) assert.equal((await reader.read(name)).state, "read_budget");
    assert.ok(reader.work().bytesRead <= DISCOVERY_REQUEST_READ_MAX_BYTES);
  });
});

test("hash-only reads reject growth beyond the reserved request bytes", async () => {
  const size = DISCOVERY_REQUEST_READ_MAX_BYTES;
  await withRepo({ "Large.java": "x".repeat(size + 1) }, async root => {
    const reader = new RequestSourceReader(root, undefined, { stat: async () => ({ size }) });
    assert.equal((await reader.read("Large.java")).state, "read_budget");
    assert.ok(reader.work().bytesRead <= size);
  });
});

test("prefetch handles stat-to-read growth, deletion, and mid-batch deadline expiry cleanly", async () => {
  const small = "class Small {}\n";
  const nearCap = `class N {}\n${"/".repeat(DISCOVERY_FILE_READ_MAX_BYTES - 100)}\n`;
  await withRepo({ "Grow.java": small, "Vanish.java": small, "After.java": nearCap, "D0.java": small, "D1.java": small, "D2.java": small }, async root => {
    // 1. File grows past 2 MiB between stat and readFile, and another vanishes: both release reservedBytes.
    const raceReader = new RequestSourceReader(root, undefined, {
      stat: async filePath => {
        if (filePath.endsWith("Grow.java") || filePath.endsWith("Vanish.java")) {
          return { size: DISCOVERY_FILE_READ_MAX_BYTES };
        }
        return stat(filePath);
      },
      readFile: async filePath => {
        if (filePath.endsWith("Grow.java")) {
          return Buffer.alloc(DISCOVERY_FILE_READ_MAX_BYTES + 1, 0x61);
        }
        if (filePath.endsWith("Vanish.java")) {
          throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        }
        return readFile(filePath);
      }
    });
    await raceReader.prefetch(["Grow.java", "Vanish.java", "After.java"], 2);
    const grow = await raceReader.read("Grow.java");
    const vanish = await raceReader.read("Vanish.java");
    const after = await raceReader.read("After.java");
    assert.equal(grow.state, "file_too_large");
    assert.equal(vanish.state, "missing");
    assert.equal(after.state, "ok");
    assert.equal(raceReader.work().bytesRead, Buffer.byteLength(nearCap), "grown and vanished files do not bill bytesRead");

    // 2. Mid-batch deadline expiry stops unstarted reads without extra filesystem calls.
    let expired = false;
    let readsIssued = 0;
    const deadlineReader = new RequestSourceReader(root, () => (expired ? 0 : 1000), {
      readFile: async filePath => {
        readsIssued += 1;
        expired = true;
        return readFile(filePath);
      }
    });
    await deadlineReader.prefetch(["D0.java", "D1.java", "D2.java"], 1);
    assert.equal(readsIssued, 1, "unstarted paths issue no readFile after deadline expires");
    assert.equal((await deadlineReader.read("D0.java")).state, "ok");
    assert.equal((await deadlineReader.read("D1.java")).state, "deadline");
    assert.equal((await deadlineReader.read("D2.java")).state, "deadline");
  });
});

test("cross-file XML prefetch skips stale declarations and preview=none skips evidence reads", async () => {
  const freshJava = "package demo;\npublic interface FreshMapper {\n    int ok();\n}\n";
  const staleJava = "package demo;\npublic interface StaleMapper {\n    int changed();\n}\n";
  const freshXml = "<mapper>\n  <select id=\"ok\">SELECT 1</select>\n</mapper>\n";
  // Give the stale declaration a huge evidence file (> 8 MiB) so if it were prefetched it would exhaust read_budget.
  const hugeXml = `<mapper>\n${" ".repeat(DISCOVERY_REQUEST_READ_MAX_BYTES)}\n</mapper>\n`;
  await withRepo({
    "FreshMapper.java": freshJava,
    "StaleMapper.java": staleJava,
    "FreshMapper.xml": freshXml,
    "StaleMapper.xml": hugeXml
  }, async root => {
    const staleHit: EntityHit = {
      ...hit("StaleMapper.java", "package demo;\n// old hash\n", 3),
      kind: "method",
      layer: "DOCUMENT",
      evidence: { relativePath: "StaleMapper.xml", contentHash: sha(hugeXml), startLine: 1, endLine: 2, sourceKind: "framework-key" }
    };
    const freshHit: EntityHit = {
      ...hit("FreshMapper.java", freshJava, 3),
      kind: "method",
      layer: "DOCUMENT",
      evidence: { relativePath: "FreshMapper.xml", contentHash: sha(freshXml), startLine: 2, endLine: 2, sourceKind: "framework-key" }
    };

    const r = await discover(root, [staleHit, freshHit], { preview: "head" });
    assert.equal(r.droppedStale, 1);
    assert.equal(r.candidates.length, 1);
    assert.equal(r.candidates[0]?.declaration.relativePath, "FreshMapper.java");
    assert.equal(r.candidates[0]?.preview, "  <select id=\"ok\">SELECT 1</select>\n");
    assert.equal(r.stopReason, "source_changed");

    // With preview="none", cross-file XML is not read at all (even when declaration is fresh).
    const hugeEvidenceHit: EntityHit = {
      ...hit("FreshMapper.java", freshJava, 3),
      kind: "method",
      layer: "DOCUMENT",
      evidence: { relativePath: "StaleMapper.xml", contentHash: sha(hugeXml), startLine: 1, endLine: 2, sourceKind: "framework-key" }
    };
    const noPreview = await discover(root, [hugeEvidenceHit], { preview: "none" });
    assert.equal(noPreview.scopeState, "READY");
    assert.equal(noPreview.candidates[0]?.previewOmitted, "not_requested");
  });
});
