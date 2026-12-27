import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { Worker } from "node:worker_threads";
import { createJavaParserBackend } from "../java-index/java-parser-backend.js";
import { parseJavaSourceFile } from "../java-index/java-index-file-parse.js";
import { DEFAULT_PARSE_TREE_CACHE_OPTIONS, ParseTreeCache } from "../java-index/builder/parse-cache.js";
import { captureSource } from "../java-index/source-capture.js";
import { close, openIndexDb } from "../java-index/sql/driver.js";
import { diffLogical, exportLogical, logicalDigest } from "../java-index/sql/logical-export.js";
import { ensureSchema } from "../java-index/sql/schema.js";
import { runSqlColdBuild } from "./cold-build.js";
import { applyBuilderJob } from "./incremental.js";
import { createParseWorkerPool, parseOffThread } from "./parse-pool.js";

const source = (index: number, edit: string) => `package demo;
import java.util.List;
public class C${index} extends ${index === 0 ? "Object" : `C${index - 1}`} {
  private List<C${(index + 7) % 30}> peers;
  public C${index} next() { return new C${(index + 1) % 30}()${edit}; }
  public void touch(C${(index + 3) % 30} other) { other.next(); peers.size(); }
}
`;

async function fixture() {
  const repo = await mkdtemp(path.join(tmpdir(), "parse-pool-"));
  const dir = path.join(repo, "src/main/java/demo");
  await mkdir(dir, { recursive: true });
  const file = (index: number) => path.join(dir, `C${index}.java`);
  for (let index = 0; index < 30; index++) await writeFile(file(index), source(index, ""));
  return { repo, file };
}

test("off-thread parse returns each input's serial bundle, in input order, and a missing input's ENOENT", async () => {
  const { repo, file } = await fixture();
  try {
    const backend = await createJavaParserBackend();
    const cache = new ParseTreeCache({ ...DEFAULT_PARSE_TREE_CACHE_OPTIONS, maxEntries: 8 });
    const inputs = [];
    for (let index = 0; index < 30; index++) {
      inputs.push({ repoRoot: repo, resolvedRepoRoot: repo, inputPath: file(index), generation: 3, ...(index % 2 ? { capture: await captureSource(repo, file(index)) } : {}) });
    }
    const serial = [];
    for (const input of inputs) serial.push(await parseJavaSourceFile({ ...input, backend, cache }));
    inputs.splice(5, 0, { repoRoot: repo, resolvedRepoRoot: repo, inputPath: path.join(path.dirname(file(0)), "Gone.java"), generation: 3 });
    const progress: number[] = [];
    const outcomes = await parseOffThread(inputs, 3, done => progress.push(done));
    const gone = outcomes.splice(5, 1)[0]!;
    assert.ok("error" in gone);
    assert.equal((gone.error as NodeJS.ErrnoException).code, "ENOENT");
    assert.deepEqual(outcomes.map(outcome => "bundle" in outcome ? outcome.bundle : outcome.error), serial);
    assert.deepEqual(progress, Array.from({ length: 31 }, (_, index) => index + 1));
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("a large delta parsed on parser threads writes the index a serial delta and a cold build write", async () => {
  const { repo, file } = await fixture();
  const serial = openIndexDb(":memory:"), threaded = openIndexDb(":memory:"), oracle = openIndexDb(":memory:");
  try {
    for (const db of [serial, threaded, oracle]) ensureSchema(db);
    await runSqlColdBuild({ repoRoot: repo, db: serial });
    await runSqlColdBuild({ repoRoot: repo, db: threaded });
    for (let index = 0; index < 28; index++) await writeFile(file(index), source(index, index % 4 ? ".next()" : ""));
    await writeFile(path.join(path.dirname(file(0)), "Added.java"), "package demo;\npublic class Added extends C4 { C9 more() { return null; } }\n");
    await unlink(file(29));
    const changed = [...Array.from({ length: 28 }, (_, index) => file(index)), path.join(path.dirname(file(0)), "Added.java"), file(29)];
    const job = { kind: "refresh" as const, changed, deleted: [] };
    const one = await applyBuilderJob({ repoRoot: repo, db: serial, job, parallelism: 1 });
    const two = await applyBuilderJob({ repoRoot: repo, db: threaded, job, parallelism: 2 });
    assert.equal(one.ok, true, one.error);
    assert.equal(two.ok, true, two.error);
    assert.equal(two.stages?.mode, "delta");
    await runSqlColdBuild({ repoRoot: repo, db: oracle });
    assert.equal(logicalDigest(threaded).digest, logicalDigest(serial).digest, JSON.stringify(diffLogical(exportLogical(threaded), exportLogical(serial))));
    const facts = (db: typeof oracle) => db.prepare("SELECT path, content_hash AS hash FROM file ORDER BY path").all();
    assert.deepEqual(facts(threaded), facts(oracle));
  } finally {
    for (const db of [serial, threaded, oracle]) close(db);
    await rm(repo, { recursive: true, force: true });
  }
});

test("a progress callback that throws rejects the call instead of crashing the process", async () => {
  const { repo, file } = await fixture();
  try {
    const inputs = Array.from({ length: 4 }, (_, index) => ({ repoRoot: repo, resolvedRepoRoot: repo, inputPath: file(index), generation: 1 }));
    await assert.rejects(parseOffThread(inputs, 2, () => { throw new Error("progress sink failed"); }), /progress sink failed/);
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

const mybatisMapperXml = (index: number) => `<?xml version="1.0" encoding="UTF-8" ?>
<!DOCTYPE mapper PUBLIC "-//mybatis.org//DTD Mapper 3.0//EN" "http://mybatis.org/dtd/mybatis-3-mapper.dtd">
<mapper namespace="demo.C${index}">
  <select id="findOne${index}" resultType="demo.C${index}">
    SELECT id FROM items_${index} WHERE id = #{id}
  </select>
</mapper>
`;

test("partial pool startup terminates workers already created before rejecting", async () => {
  const started: Worker[] = [];
  const failure = new Error("worker startup failed");
  try {
    await assert.rejects(createParseWorkerPool(2, () => {
      if (started.length) throw failure;
      const worker = new Worker(new URL("./parse-worker.js", import.meta.url));
      started.push(worker);
      return worker;
    }), failure);
    assert.equal(started.length, 1);
    assert.equal(started[0].threadId, -1);
  } finally {
    await Promise.allSettled(started.map(worker => worker.terminate()));
  }
});

test("reusable worker pool serves multiple batches without respawning workers and preserves input order", async () => {
  const { repo, file } = await fixture();
  const pool = await createParseWorkerPool(3);
  try {
    const initialThreadIds = [...pool.workerThreadIds];
    assert.equal(pool.workerCount, 3);
    assert.equal(initialThreadIds.length, 3);
    assert.equal(new Set(initialThreadIds).size, 3);

    const backend = await createJavaParserBackend();
    const cache = new ParseTreeCache({ ...DEFAULT_PARSE_TREE_CACHE_OPTIONS, maxEntries: 8 });
    const allInputs = [];
    for (let index = 0; index < 30; index++) {
      allInputs.push({
        repoRoot: repo,
        resolvedRepoRoot: repo,
        inputPath: file(index),
        generation: 4,
        capture: await captureSource(repo, file(index))
      });
    }
    const serial = [];
    for (const input of allInputs) serial.push(await parseJavaSourceFile({ ...input, backend, cache }));

    // Empty batch should succeed immediately without respawning.
    assert.deepEqual(await pool.parseBatch([]), []);

    // Serve three batches (including a batch smaller than workerCount) on the same pool.
    const batch1 = await pool.parseBatch(allInputs.slice(0, 14));
    const batch2 = await pool.parseBatch(allInputs.slice(14, 28));
    const batch3 = await pool.parseBatch(allInputs.slice(28, 30));

    assert.deepEqual([...pool.workerThreadIds], initialThreadIds);
    const combined = [...batch1, ...batch2, ...batch3];
    assert.deepEqual(
      combined.map(outcome => ("bundle" in outcome ? outcome.bundle : outcome.error)),
      serial
    );
  } finally {
    await pool.close();
    await pool.close(); // close() is idempotent
    await rm(repo, { recursive: true, force: true });
  }
  await assert.rejects(pool.parseBatch([]), /closed/);
});

test("multi-worker cold build matches serial cold build logicalDigest with Java, parse errors, and MyBatis XML", async () => {
  const { repo, file } = await fixture();
  const xmlDir = path.join(repo, "src/main/resources/mappers");
  await mkdir(xmlDir, { recursive: true });
  // Include parse errors and multiple MyBatis mappers.
  await writeFile(file(7), "package demo;\npublic class C7 { @#$ !!! }\n");
  await writeFile(file(23), "package demo;\npublic class C23 { ??? broken }\n");
  for (let index = 0; index < 12; index++) {
    await writeFile(path.join(xmlDir, `Mapper${String(index).padStart(2, "0")}.xml`), mybatisMapperXml(index));
  }

  const serialDb = openIndexDb(":memory:");
  const threadedDb = openIndexDb(":memory:");
  const gatedDb = openIndexDb(":memory:");
  try {
    for (const db of [serialDb, threadedDb, gatedDb]) ensureSchema(db);
    const serial = await runSqlColdBuild({ repoRoot: repo, db: serialDb, parallelism: 1, batchSize: 10 });
    const threaded = await runSqlColdBuild({
      repoRoot: repo,
      db: threadedDb,
      parallelism: 3,
      batchSize: 10,
      parseOffThreadMinBytes: 0
    });
    // High byte-size gate keeps tiny files on main thread while XML still runs concurrently.
    const gated = await runSqlColdBuild({
      repoRoot: repo,
      db: gatedDb,
      parallelism: 3,
      batchSize: 10,
      parseOffThreadMinBytes: 1024 * 1024 * 10
    });

    assert.equal(threaded.parseFailed, serial.parseFailed);
    assert.deepEqual(threaded.parseFailures, serial.parseFailures);
    assert.equal(gated.parseFailed, serial.parseFailed);
    assert.deepEqual(gated.parseFailures, serial.parseFailures);
    assert.ok(threaded.stages.capture.elapsedMs >= 0);
    assert.ok(threaded.stages.parse.elapsedMs >= 0);
    assert.ok(gated.stages.capture.elapsedMs >= 0);
    assert.ok(gated.stages.parse.elapsedMs >= 0);

    assert.equal(
      logicalDigest(threadedDb).digest,
      logicalDigest(serialDb).digest,
      JSON.stringify(diffLogical(exportLogical(threadedDb), exportLogical(serialDb)))
    );
    assert.equal(
      logicalDigest(gatedDb).digest,
      logicalDigest(serialDb).digest,
      JSON.stringify(diffLogical(exportLogical(gatedDb), exportLogical(serialDb)))
    );
  } finally {
    for (const db of [serialDb, threadedDb, gatedDb]) close(db);
    await rm(repo, { recursive: true, force: true });
  }
});

test("shouldAbort and fatal I/O errors during off-thread cold builds shut down the reusable pool cleanly", async () => {
  const { repo, file } = await fixture();
  const abortedDb = openIndexDb(":memory:");
  const serialDb = openIndexDb(":memory:");
  const fatalDb = openIndexDb(":memory:");
  try {
    for (const db of [abortedDb, serialDb, fatalDb]) ensureSchema(db);

    // 1. Abort after first committed declare batch while the reusable worker pool is open.
    let declareCommits = 0;
    await assert.rejects(
      runSqlColdBuild({
        repoRoot: repo,
        db: abortedDb,
        parallelism: 3,
        batchSize: 10,
        parseOffThreadMinBytes: 0,
        shouldAbort: progress => {
          if (progress.phase === "declare") declareCommits += 1;
          return declareCommits === 1;
        }
      }),
      /injected abort/
    );

    // Resuming from the committed declare cursor must finish cleanly and match a serial cold build.
    const resumed = await runSqlColdBuild({
      repoRoot: repo,
      db: abortedDb,
      parallelism: 3,
      batchSize: 10,
      parseOffThreadMinBytes: 0
    });
    assert.equal(resumed.ok, true);
    await runSqlColdBuild({ repoRoot: repo, db: serialDb, parallelism: 1, batchSize: 10 });
    assert.equal(
      logicalDigest(abortedDb).digest,
      logicalDigest(serialDb).digest,
      JSON.stringify(diffLogical(exportLogical(abortedDb), exportLogical(serialDb)))
    );

    // 2. Fatal I/O error (ENOENT) on a reusable pool must propagate cleanly and allow close() without hanging.
    const pool = await createParseWorkerPool(2);
    try {
      const missingPath = path.join(path.dirname(file(0)), "MissingFatal.java");
      const outcomes = await pool.parseBatch([
        { repoRoot: repo, resolvedRepoRoot: repo, inputPath: file(0), generation: 1 },
        { repoRoot: repo, resolvedRepoRoot: repo, inputPath: missingPath, generation: 1 }
      ]);
      const second = outcomes[1];
      assert.ok(second !== undefined && "error" in second);
      assert.equal((second.error as NodeJS.ErrnoException).code, "ENOENT");
    } finally {
      await pool.close();
    }

    // 3. Fatal I/O error during cold build (file removed before capture/parse) aborts cleanly without hanging.
    await unlink(file(29));
    await assert.rejects(
      runSqlColdBuild({
        repoRoot: repo,
        db: fatalDb,
        parallelism: 3,
        batchSize: 10,
        parseOffThreadMinBytes: 0,
        onStage: async stage => {
          if (stage === "capture") {
            // Simulate a fatal error during stage hook as well as verifying clean build when file is gone.
            throw Object.assign(new Error("EACCES: simulated fatal IO"), { code: "EACCES" });
          }
        }
      }),
      /EACCES/
    );
  } finally {
    for (const db of [abortedDb, serialDb, fatalDb]) close(db);
    await rm(repo, { recursive: true, force: true });
  }
});
