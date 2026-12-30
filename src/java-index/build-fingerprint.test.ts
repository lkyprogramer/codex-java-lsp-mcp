import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { deferred } from "../test-support/deferred.test.js";
import { eachLimited } from "./manifest.js";
import { probeLayout } from "../layout-probe.js";
import { computeBuildFingerprint, computeBuildFingerprintEntries, computeExtractorVersion } from "./build-fingerprint.js";

function tempRepo(): string {
  return mkdtempSync(path.join(tmpdir(), "build-fingerprint-"));
}

function write(root: string, relativePath: string, content: string): void {
  const absolutePath = path.join(root, relativePath);
  mkdirSync(path.dirname(absolutePath), { recursive: true });
  writeFileSync(absolutePath, content);
}

test("computeExtractorVersion follows schema-3|facts-<n>|tree-sitter-<v>|tree-sitter-java-<v> and omits gitSha", () => {
  const version = computeExtractorVersion();
  assert.match(version, /^schema-3\|facts-\d+\|tree-sitter-[^|]+\|tree-sitter-java-[^|]+$/);
  assert.equal(version.includes("extractor-code-"), false);
  assert.equal(computeExtractorVersion(), version, "must be stable across calls within one process");
});

test("an mtime-only change does not change the build fingerprint", async () => {
  const root = tempRepo();
  write(root, "pom.xml", "<project/>");
  const layout = probeLayout(root);

  const before = await computeBuildFingerprint(root, layout);
  const future = new Date(Date.now() + 60_000);
  utimesSync(path.join(root, "pom.xml"), future, future);
  const after = await computeBuildFingerprint(root, layout);

  assert.equal(before, after);
});

test("a build file content change changes the fingerprint", async () => {
  const root = tempRepo();
  write(root, "pom.xml", "<project/>");
  const layout = probeLayout(root);

  const before = await computeBuildFingerprint(root, layout);
  write(root, "pom.xml", "<project><modelVersion>4.0.0</modelVersion></project>");
  const after = await computeBuildFingerprint(root, layout);

  assert.notEqual(before, after);
});

test("an uncommitted .sdkmanrc does not change the build fingerprint", async () => {
  const root = tempRepo();
  write(root, "pom.xml", "<project/>");
  const layout = probeLayout(root);
  const before = await computeBuildFingerprint(root, layout);
  write(root, ".sdkmanrc", "java=21.0.2-tem\n");
  write(root, ".java-version", "21\n");
  mkdirSync(path.join(root, ".mvn"), { recursive: true });
  write(root, ".mvn/jvm.config", "-Xmx1g\n");
  const after = await computeBuildFingerprint(root, layout);
  assert.equal(before, after);
});

test("a module-level build file change changes the fingerprint", async () => {
  const root = tempRepo();
  write(root, "settings.gradle", "include 'module-a'");
  write(root, "module-a/build.gradle", "// v1");
  write(root, "module-a/src/main/java/demo/A.java", "class A {}");
  const layout = probeLayout(root);

  const before = await computeBuildFingerprint(root, layout);
  write(root, "module-a/build.gradle", "// v2");
  const after = await computeBuildFingerprint(root, layout);

  assert.notEqual(before, after);
});

test("a source-root/layout change changes the fingerprint", async () => {
  const root = tempRepo();
  write(root, "src/main/java/demo/A.java", "class A {}");
  const layoutBefore = probeLayout(root);
  const before = await computeBuildFingerprint(root, layoutBefore);

  write(root, "src/test/java/demo/ATest.java", "class ATest {}");
  const layoutAfter = probeLayout(root);
  const after = await computeBuildFingerprint(root, layoutAfter);

  assert.notEqual(before, after);
});

test("the order filesystem entries are enumerated in does not affect the fingerprint", async () => {
  const rootA = tempRepo();
  write(rootA, "pom.xml", "<project/>");
  write(rootA, ".java-version", "21");
  const rootB = tempRepo();
  // Same content, written in the opposite order.
  write(rootB, ".java-version", "21");
  write(rootB, "pom.xml", "<project/>");

  const fingerprintA = await computeBuildFingerprint(rootA, probeLayout(rootA));
  const fingerprintB = await computeBuildFingerprint(rootB, probeLayout(rootB));

  assert.equal(fingerprintA, fingerprintB);
});

test("fingerprint batches preserve every active root and marker regardless of completion order", async t => {
  const root = tempRepo();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const count of [0, 4, 5]) {
    const modules = Array.from({ length: count }, (_, i) => "模块" + i);
    const layout = probeLayout(root);
    layout.moduleBases = modules;
    layout.sourceRoots = modules.map(module => ({ module, sourceSet: "main", relativePath: module + "/java" }));
    layout.resourceRoots = modules.map(module => module + "/xml");
    for (const module of modules) {
      write(root, module + "/java/deep/A.java", "class A {}");
      write(root, module + "/xml/mapper.xml", "<mapper/>");
      write(root, module + "/pom.xml", module);
    }
    const entries = await computeBuildFingerprintEntries(root, layout);
    for (const key of ["sourceRoot:", "resourceRoot:", "build:"]) {
      assert.equal(entries.filter(entry => entry.startsWith(key)).length, count);
    }
    assert.deepEqual(await computeBuildFingerprintEntries(root, {
      ...layout, moduleBases: modules.slice().reverse(), sourceRoots: layout.sourceRoots.slice().reverse(),
      resourceRoots: layout.resourceRoots.slice().reverse()
    }), entries);
  }
});

test("fingerprint readers drain in-flight work and stop admitting roots after a failure", async () => {
  const release = deferred<void>();
  const started: number[] = [];
  let finished = 0;
  const work = eachLimited([0, 1, 2, 3, 4], 4, async index => {
    started.push(index);
    if (index === 0) throw new Error("unreadable marker");
    await release.promise;
    finished++;
  });
  const rejected = assert.rejects(work, /unreadable marker/);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(started, [0, 1, 2, 3]);
  assert.equal(finished, 0);
  release.resolve();
  await rejected;
  assert.equal(finished, 3);
  assert.equal(started.length, 4);
});
