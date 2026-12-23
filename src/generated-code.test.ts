import assert from "node:assert/strict";
import { mkdtemp, mkdir, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { compareVersionsDesc, detectGeneratedCode } from "./generated-code.js";
import { jvmArgs } from "./jdtls-lsp-io.js";

test("detects Lombok and annotation processors from Gradle build", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "java-lsp-apt-"));
  await writeFile(path.join(root, "build.gradle.kts"), `
dependencies {
  annotationProcessor("org.projectlombok:lombok:1.18.42")
  annotationProcessor("org.mapstruct:mapstruct-processor:1.6.3")
}`);

  const status = detectGeneratedCode(root);
  assert.equal(status.lombok.detected, true);
  assert.equal(status.annotationProcessing.enabled, true);
  assert.ok(status.annotationProcessing.detectedProcessors.includes("lombok"));
  assert.ok(status.annotationProcessing.detectedProcessors.includes("mapstruct"));
});

test("detects Lombok from common module build files", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "java-lsp-module-apt-"));
  await mkdir(path.join(root, "modules", "core"), { recursive: true });
  await writeFile(path.join(root, "settings.gradle.kts"), "include(\":modules:core\")");
  await writeFile(path.join(root, "modules", "core", "build.gradle.kts"), `
dependencies {
  annotationProcessor("org.projectlombok:lombok:1.18.42")
}`);

  const status = detectGeneratedCode(root);

  assert.equal(status.lombok.detected, true);
  assert.equal(status.annotationProcessing.enabled, true);
  assert.ok(status.annotationProcessing.detectedProcessors.includes("lombok"));
});

test("JAVA_LSP_LOMBOK_JAR enables Lombok agent", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "java-lsp-lombok-"));
  const jar = path.join(root, "lombok.jar");
  await writeFile(path.join(root, "pom.xml"), "<project><dependencies><dependency><groupId>org.projectlombok</groupId><artifactId>lombok</artifactId><version>1.18.42</version></dependency></dependencies></project>");
  await writeFile(jar, "");
  process.env.JAVA_LSP_LOMBOK_JAR = jar;
  try {
    const status = detectGeneratedCode(root);
    assert.equal(status.lombok.status, "enabled");
    assert.equal(status.lombok.jar, jar);
    assert.equal(status.generatedCodeSemantics, "ok");
  } finally {
    delete process.env.JAVA_LSP_LOMBOK_JAR;
  }
});

test("Gradle cache resolver skips Lombok sources and javadoc jars", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "java-lsp-lombok-home-"));
  const versionDir = path.join(home, ".gradle", "caches", "modules-2", "files-2.1", "org.projectlombok", "lombok", "1.18.42");
  await mkdir(path.join(versionDir, "aaa"), { recursive: true });
  await mkdir(path.join(versionDir, "bbb"), { recursive: true });
  await writeFile(path.join(versionDir, "aaa", "lombok-1.18.42-sources.jar"), "");
  await writeFile(path.join(versionDir, "aaa", "lombok-1.18.42-javadoc.jar"), "");
  const agentJar = path.join(versionDir, "bbb", "lombok-1.18.42.jar");
  await writeFile(agentJar, "");
  const root = await mkdtemp(path.join(tmpdir(), "java-lsp-lombok-repo-"));
  await writeFile(path.join(root, "build.gradle.kts"), `annotationProcessor("org.projectlombok:lombok:1.18.42")`);
  const previousHome = process.env.HOME;
  process.env.HOME = home;
  try {
    const status = detectGeneratedCode(root);
    assert.equal(status.lombok.jar, agentJar);
    assert.equal(status.lombok.agentEnabled, true);
  } finally {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
  }
});

test("semantic version sorting prefers 1.18.38 over 1.18.4", () => {
  assert.deepEqual(["1.18.4", "1.18.38", "1.18.30"].sort(compareVersionsDesc), ["1.18.38", "1.18.30", "1.18.4"]);
});

async function withIsolatedHome<T>(home: string, fn: () => Promise<T> | T): Promise<T> {
  const previousHome = process.env.HOME;
  const previousLombokJar = process.env.JAVA_LSP_LOMBOK_JAR;
  process.env.HOME = home;
  delete process.env.JAVA_LSP_LOMBOK_JAR;
  try {
    return await fn();
  } finally {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousLombokJar === undefined) delete process.env.JAVA_LSP_LOMBOK_JAR;
    else process.env.JAVA_LSP_LOMBOK_JAR = previousLombokJar;
  }
}

test("rejects build.gradle lombokVersion path traversal outside Gradle cache", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "java-lsp-lombok-home-"));
  const repo = await mkdtemp(path.join(tmpdir(), "java-lsp-lombok-untrusted-"));
  const jarDir = path.join(repo, "jar-dir");
  await mkdir(jarDir, { recursive: true });
  const canaryJar = path.join(jarDir, "lombok-canary.jar");
  await writeFile(canaryJar, "");
  const gradleCacheRoot = path.join(home, ".gradle", "caches", "modules-2", "files-2.1", "org.projectlombok", "lombok");
  const traversal = path.relative(gradleCacheRoot, jarDir).split(path.sep).join("/");
  await writeFile(path.join(repo, "build.gradle"), `lombokVersion = "${traversal}"\n`);

  await withIsolatedHome(home, () => {
    const status = detectGeneratedCode(repo);
    const args = jvmArgs(status);
    assert.equal(status.lombok.detected, true);
    assert.equal(status.lombok.jar, undefined);
    assert.equal(status.lombok.agentEnabled, false);
    assert.equal(status.lombok.status, "missing-agent");
    assert.equal(args.some(arg => arg.includes("-javaagent:")), false);
  });
});

test("rejects pom.xml version path traversal outside Maven and Gradle caches", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "java-lsp-lombok-home-"));
  const repo = await mkdtemp(path.join(tmpdir(), "java-lsp-lombok-untrusted-"));
  const jarDir = path.join(repo, "jar-dir");
  await mkdir(jarDir, { recursive: true });
  await writeFile(path.join(jarDir, "lombok-canary.jar"), "");
  const gradleCacheRoot = path.join(home, ".gradle", "caches", "modules-2", "files-2.1", "org.projectlombok", "lombok");
  const traversal = path.relative(gradleCacheRoot, jarDir).split(path.sep).join("/");
  await writeFile(
    path.join(repo, "pom.xml"),
    `<project><dependencies><dependency><groupId>org.projectlombok</groupId><artifactId>lombok</artifactId><version>${traversal}</version></dependency></dependencies></project>`
  );

  await withIsolatedHome(home, () => {
    const status = detectGeneratedCode(repo);
    const args = jvmArgs(status);
    assert.equal(status.lombok.detected, true);
    assert.equal(status.lombok.jar, undefined);
    assert.equal(status.lombok.agentEnabled, false);
    assert.equal(args.some(arg => arg.includes("-javaagent:")), false);
  });
});

test("falls back to latest cached Lombok when pom.xml uses a property placeholder", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "java-lsp-lombok-home-"));
  const repo = await mkdtemp(path.join(tmpdir(), "java-lsp-lombok-prop-"));
  const m2VersionDir = path.join(home, ".m2", "repository", "org", "projectlombok", "lombok", "1.18.42");
  await mkdir(m2VersionDir, { recursive: true });
  const cachedJar = path.join(m2VersionDir, "lombok-1.18.42.jar");
  await writeFile(cachedJar, "");
  await writeFile(
    path.join(repo, "pom.xml"),
    `<project><dependencies><dependency><groupId>org.projectlombok</groupId><artifactId>lombok</artifactId><version>\${lombok.version}</version></dependency></dependencies></project>`
  );

  await withIsolatedHome(home, () => {
    const status = detectGeneratedCode(repo);
    const args = jvmArgs(status);
    assert.equal(status.lombok.jar, cachedJar);
    assert.equal(status.lombok.agentEnabled, true);
    assert.ok(args.includes(`--jvm-arg=-javaagent:${cachedJar}`));
  });
});

test("rejects Maven cache symlinks pointing outside ~/.m2", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "java-lsp-lombok-home-"));
  const outside = await mkdtemp(path.join(tmpdir(), "java-lsp-lombok-outside-"));
  const externalJar = path.join(outside, "lombok-1.18.42.jar");
  await writeFile(externalJar, "");

  const m2VersionDir = path.join(home, ".m2", "repository", "org", "projectlombok", "lombok", "1.18.42");
  await mkdir(m2VersionDir, { recursive: true });
  await symlink(externalJar, path.join(m2VersionDir, "lombok-1.18.42.jar"));

  const repo = await mkdtemp(path.join(tmpdir(), "java-lsp-lombok-repo-"));
  await writeFile(
    path.join(repo, "pom.xml"),
    `<project><dependencies><dependency><groupId>org.projectlombok</groupId><artifactId>lombok</artifactId><version>1.18.42</version></dependency></dependencies></project>`
  );

  await withIsolatedHome(home, () => {
    const status = detectGeneratedCode(repo);
    const args = jvmArgs(status);
    assert.equal(status.lombok.jar, undefined);
    assert.equal(status.lombok.agentEnabled, false);
    assert.equal(args.some(arg => arg.includes("-javaagent:")), false);
  });
});

test("rejects Gradle cache file and directory symlinks pointing outside ~/.gradle", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "java-lsp-lombok-home-"));
  const outside = await mkdtemp(path.join(tmpdir(), "java-lsp-lombok-outside-"));
  const outsideSubdir = path.join(outside, "escaped");
  await mkdir(outsideSubdir, { recursive: true });
  const externalJar = path.join(outsideSubdir, "lombok-1.18.42.jar");
  await writeFile(externalJar, "");

  const gradleVersionDir = path.join(
    home,
    ".gradle",
    "caches",
    "modules-2",
    "files-2.1",
    "org.projectlombok",
    "lombok",
    "1.18.42"
  );
  await mkdir(path.join(gradleVersionDir, "hash1"), { recursive: true });
  await symlink(externalJar, path.join(gradleVersionDir, "hash1", "lombok-1.18.42.jar"));
  await symlink(outsideSubdir, path.join(gradleVersionDir, "hash2"));

  const repo = await mkdtemp(path.join(tmpdir(), "java-lsp-lombok-repo-"));
  await writeFile(path.join(repo, "build.gradle"), `lombokVersion = "1.18.42"\n`);

  await withIsolatedHome(home, () => {
    const status = detectGeneratedCode(repo);
    const args = jvmArgs(status);
    assert.equal(status.lombok.jar, undefined);
    assert.equal(status.lombok.agentEnabled, false);
    assert.equal(args.some(arg => arg.includes("-javaagent:")), false);
  });
});

test("rejects Gradle version directory symlink pointing outside ~/.gradle", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "java-lsp-lombok-home-"));
  const outside = await mkdtemp(path.join(tmpdir(), "java-lsp-lombok-outside-"));
  await writeFile(path.join(outside, "lombok-1.18.42.jar"), "");

  const gradleCacheRoot = path.join(
    home,
    ".gradle",
    "caches",
    "modules-2",
    "files-2.1",
    "org.projectlombok",
    "lombok"
  );
  await mkdir(gradleCacheRoot, { recursive: true });
  await symlink(outside, path.join(gradleCacheRoot, "1.18.42"));

  const repo = await mkdtemp(path.join(tmpdir(), "java-lsp-lombok-repo-"));
  await writeFile(path.join(repo, "build.gradle"), `lombokVersion = "1.18.42"\n`);

  await withIsolatedHome(home, () => {
    const status = detectGeneratedCode(repo);
    const args = jvmArgs(status);
    assert.equal(status.lombok.jar, undefined);
    assert.equal(status.lombok.agentEnabled, false);
    assert.equal(args.some(arg => arg.includes("-javaagent:")), false);
  });
});

test("resolves legitimate Maven snapshot and whitespace-padded versions inside cache", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "java-lsp-lombok-home-"));
  const m2VersionDir = path.join(home, ".m2", "repository", "org", "projectlombok", "lombok", "1.18.30-SNAPSHOT");
  await mkdir(m2VersionDir, { recursive: true });
  const cachedJar = path.join(m2VersionDir, "lombok-1.18.30-SNAPSHOT.jar");
  await writeFile(cachedJar, "");

  const repo = await mkdtemp(path.join(tmpdir(), "java-lsp-lombok-repo-"));
  await writeFile(
    path.join(repo, "pom.xml"),
    `<project><dependencies><dependency><groupId>org.projectlombok</groupId><artifactId>lombok</artifactId><version> 1.18.30-SNAPSHOT </version></dependency></dependencies></project>`
  );

  await withIsolatedHome(home, () => {
    const status = detectGeneratedCode(repo);
    assert.equal(status.lombok.jar, cachedJar);
    assert.equal(status.lombok.agentEnabled, true);
  });
});
