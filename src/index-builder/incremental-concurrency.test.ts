import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { captureSource, captureSourceWithin } from "../java-index/source-capture.js";
import { close, openIndexDb } from "../java-index/sql/driver.js";
import { ensureSchema } from "../java-index/sql/schema.js";
import { readBundle, readMyBatisResource } from "../java-index/sql/rows.js";
import { probeLayout } from "../layout-probe.js";
import { CAPTURE_IO_CONCURRENCY, createAsyncLimiter, mapPool, runSqlColdBuild } from "./cold-build.js";
import { applyBuilderJob, changedResources } from "./incremental.js";

test("captureSourceWithin skips realpath on canonicalRoot and rejects paths outside root", async () => {
  const base = await mkdtemp(path.join(tmpdir(), "capture-within-"));
  const realRepo = await realpath(path.join(base, "real-repo").replace(/real-repo$/, ""));
  const repoDir = path.join(realRepo, "real-repo");
  const symlinkedRepo = path.join(realRepo, "link-repo");
  const outsideDir = path.join(realRepo, "outside");
  try {
    await mkdir(path.join(repoDir, "src/main/java"), { recursive: true });
    await mkdir(outsideDir, { recursive: true });
    await symlink(repoDir, symlinkedRepo);

    const insideFile = path.join(repoDir, "src/main/java/A.java");
    const outsideFile = path.join(outsideDir, "Outside.java");
    const escapedLink = path.join(repoDir, "src/main/java/Escaped.java");
    await writeFile(insideFile, "class A {}\n");
    await writeFile(outsideFile, "class Outside {}\n");
    await symlink(outsideFile, escapedLink);

    // captureSource canonicalizes repoRoot, so a symlinked root succeeds.
    const viaCaptureSource = await captureSource(symlinkedRepo, path.join(symlinkedRepo, "src/main/java/A.java"));
    // captureSourceWithin uses canonicalRoot directly without calling realpath(canonicalRoot):
    // passing a non-canonical symlinked root fails the containment check because realpath(file) resolves to repoDir.
    await assert.rejects(
      captureSourceWithin(symlinkedRepo, path.join(symlinkedRepo, "src/main/java/A.java")),
      /Source resolves outside repo root/
    );

    // With the canonical root, captureSourceWithin matches captureSource and rejects escapes.
    const viaWithin = await captureSourceWithin(repoDir, insideFile);
    assert.equal(viaWithin.repoRoot, repoDir);
    assert.equal(viaWithin.contentHash, viaCaptureSource.contentHash);
    assert.deepEqual(viaWithin.bytes, viaCaptureSource.bytes);
    assert.ok(viaWithin.observed);

    await assert.rejects(captureSourceWithin(repoDir, escapedLink), /Source resolves outside repo root/);
    await assert.rejects(captureSourceWithin(repoDir, outsideFile), /Source resolves outside repo root/);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("mapPool and createAsyncLimiter bound concurrency, preserve input order, and drain on error", async () => {
  assert.equal(CAPTURE_IO_CONCURRENCY, 16);
  assert.deepEqual(await mapPool([], 4, async () => 1), []);

  const items = Array.from({ length: 24 }, (_, index) => index);
  const limit = 4;
  let inFlight = 0;
  let maxInFlight = 0;

  // Earlier indices sleep longer so async completion order is reversed relative to input order.
  const results = await mapPool(items, limit, async item => {
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await delay(Math.max(1, 25 - item));
    inFlight -= 1;
    return `item-${item}`;
  });
  assert.equal(inFlight, 0);
  assert.ok(maxInFlight > 1, `expected concurrent execution, got maxInFlight=${maxInFlight}`);
  assert.ok(maxInFlight <= limit, `expected maxInFlight <= ${limit}, got ${maxInFlight}`);
  assert.deepEqual(results, items.map(item => `item-${item}`));

  // Shared limiter bounds combined concurrency across two concurrent mapPool calls.
  const sharedLimiter = createAsyncLimiter(5);
  let sharedInFlight = 0;
  let sharedMax = 0;
  const runBatch = (prefix: string) => mapPool(items.slice(0, 12), 16, item => sharedLimiter(async () => {
    sharedInFlight += 1;
    sharedMax = Math.max(sharedMax, sharedInFlight);
    await delay(5);
    sharedInFlight -= 1;
    return `${prefix}-${item}`;
  }));
  const [left, right] = await Promise.all([runBatch("L"), runBatch("R")]);
  assert.equal(sharedInFlight, 0);
  assert.ok(sharedMax > 1 && sharedMax <= 5, `expected sharedMax in (1, 5], got ${sharedMax}`);
  assert.deepEqual(left, items.slice(0, 12).map(item => `L-${item}`));
  assert.deepEqual(right, items.slice(0, 12).map(item => `R-${item}`));

  // Error stops starting new items and drains all in-flight tasks before rejecting.
  let activeOnError = 0;
  let startedAfterError = 0;
  let failed = false;
  await assert.rejects(
    mapPool(items, 3, async item => {
      if (failed) startedAfterError += 1;
      activeOnError += 1;
      try {
        await delay(5);
        if (item === 2) {
          failed = true;
          throw new Error("boom");
        }
        return item;
      } finally {
        activeOnError -= 1;
      }
    }),
    /boom/
  );
  assert.equal(activeOnError, 0, "all in-flight workers must finish before mapPool rejects");
  assert.equal(startedAfterError, 0, "no new items should start after a worker fails");
});

test("concurrent reconcile and refresh preserve deterministic ordering, metrics, and ENOENT handling", async () => {
  const repo = await mkdtemp(path.join(tmpdir(), "inc-concurrent-"));
  const db = openIndexDb(":memory:");
  ensureSchema(db);
  try {
    await writeFile(path.join(repo, "pom.xml"), "<project><artifactId>demo</artifactId></project>\n");
    await mkdir(path.join(repo, "src/main/java/demo"), { recursive: true });
    await mkdir(path.join(repo, "src/main/resources/mapper"), { recursive: true });

    const javaCount = 24;
    const xmlCount = 12;
    for (let i = 0; i < javaCount; i++) {
      const idx = String(i).padStart(2, "0");
      await writeFile(
        path.join(repo, `src/main/java/demo/Type${idx}.java`),
        `package demo;\npublic interface Type${idx} { int f${idx}(); }\n`
      );
    }
    for (let i = 0; i < xmlCount; i++) {
      const idx = String(i).padStart(2, "0");
      await writeFile(
        path.join(repo, `src/main/resources/mapper/Mapper${idx}.xml`),
        `<?xml version="1.0" encoding="UTF-8"?>\n<mapper namespace="demo.Type${idx}"><select id="f${idx}">SELECT ${i}</select></mapper>\n`
      );
    }

    const cold = await runSqlColdBuild({ repoRoot: repo, db, generation: 1 });
    assert.equal(cold.files, javaCount);

    // Mtime-invalidate all files + edit 3 Java and 3 XML files + delete 1 Java and 1 XML file.
    const future = new Date(Date.now() + 120_000);
    for (let i = 0; i < javaCount; i++) {
      const idx = String(i).padStart(2, "0");
      const file = path.join(repo, `src/main/java/demo/Type${idx}.java`);
      if (i === 5) await rm(file);
      else if (i === 2 || i === 10 || i === 18) await writeFile(file, `package demo;\npublic interface Type${idx} { int f${idx}(); int g${idx}(); }\n`);
      else await utimes(file, future, future);
    }
    for (let i = 0; i < xmlCount; i++) {
      const idx = String(i).padStart(2, "0");
      const file = path.join(repo, `src/main/resources/mapper/Mapper${idx}.xml`);
      if (i === 3) await rm(file);
      else if (i === 1 || i === 7 || i === 11) {
        await writeFile(file, `<?xml version="1.0" encoding="UTF-8"?>\n<mapper namespace="demo.Type${idx}"><select id="f${idx}">SELECT ${i + 100}</select></mapper>\n`);
      } else await utimes(file, future, future);
    }

    // Check changedResources deterministic ordering before reconcile.
    const plan = await changedResources(db, repo, probeLayout(repo));
    assert.deepEqual(
      plan.changed.map(file => path.basename(file)),
      ["Mapper01.xml", "Mapper07.xml", "Mapper11.xml"]
    );
    assert.deepEqual(plan.deleted, ["src/main/resources/mapper/Mapper03.xml"]);
    assert.deepEqual(
      plan.stamps.map(stamp => path.basename(stamp.path)),
      ["Mapper00.xml", "Mapper02.xml", "Mapper04.xml", "Mapper05.xml", "Mapper06.xml", "Mapper08.xml", "Mapper09.xml", "Mapper10.xml"]
    );

    const reconcile = await applyBuilderJob({ repoRoot: repo, db, job: { id: 2, kind: "reconcile", generation: 2 } });
    assert.ok(reconcile.ok, reconcile.error);
    assert.equal(reconcile.stages?.capture.javaFiles, javaCount - 1);
    assert.equal(reconcile.stages?.capture.xmlFiles, xmlCount - 1);
    assert.equal(reconcile.stages?.capture.files, javaCount + xmlCount - 2);
    assert.equal(readBundle(db, "src/main/java/demo/Type05.java"), undefined);
    assert.equal(readMyBatisResource(db, "src/main/resources/mapper/Mapper03.xml"), undefined);
    assert.equal(readBundle(db, "src/main/java/demo/Type10.java")?.methods.length, 2);

    // Mixed refresh with changed Java, changed XML, and missing (ENOENT) Java & XML paths.
    const editJava = path.join(repo, "src/main/java/demo/Type00.java");
    const editXml = path.join(repo, "src/main/resources/mapper/Mapper00.xml");
    const missingJava = path.join(repo, "src/main/java/demo/Type04.java");
    const missingXml = path.join(repo, "src/main/resources/mapper/Mapper04.xml");
    await writeFile(editJava, "package demo;\npublic interface Type00 { int f00(); int added(); }\n");
    await writeFile(editXml, `<?xml version="1.0" encoding="UTF-8"?>\n<mapper namespace="demo.Type00"><select id="added">SELECT 999</select></mapper>\n`);
    await rm(missingJava);
    await rm(missingXml);

    const refresh = await applyBuilderJob({
      repoRoot: repo,
      db,
      job: {
        id: 3,
        kind: "refresh",
        generation: 3,
        changed: [editJava, editXml, missingJava, missingXml],
        deleted: []
      }
    });
    assert.ok(refresh.ok, refresh.error);
    assert.equal(readBundle(db, "src/main/java/demo/Type00.java")?.methods.length, 2);
    assert.equal(readBundle(db, "src/main/java/demo/Type04.java"), undefined);
    assert.equal(readMyBatisResource(db, "src/main/resources/mapper/Mapper04.xml"), undefined);
    assert.ok(readMyBatisResource(db, "src/main/resources/mapper/Mapper00.xml")?.statements.some(s => s.id === "added"));
  } finally {
    close(db);
    await rm(repo, { recursive: true, force: true });
  }
});
