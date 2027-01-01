import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { collectHomebrewJdkHomes, detectBuildSystem, resetInstalledJdksCacheForTests, resolveProjectJdk, warmupInstalledJdks } from "./project-jdk.js";

test("detects Maven Java 8 requirement", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "java-lsp-maven-"));
  await writeFile(path.join(root, "pom.xml"), `
<project>
  <properties>
    <maven.compiler.source>1.8</maven.compiler.source>
  </properties>
</project>`);

  const status = resolveProjectJdk(root);
  assert.equal(detectBuildSystem(root), "maven");
  assert.equal(status.requiredMajor, 8);
  assert.equal(status.runtimeName, "JavaSE-1.8");
  assert.equal(status.primarySource, "maven");
});

test("detects Gradle JavaLanguageVersion requirement", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "java-lsp-gradle-"));
  await writeFile(path.join(root, "settings.gradle.kts"), "");
  await writeFile(path.join(root, "build.gradle.kts"), "java { toolchain { languageVersion.set(JavaLanguageVersion.of(25)) } }");

  const status = resolveProjectJdk(root);
  assert.equal(detectBuildSystem(root), "gradle");
  assert.equal(status.requiredMajor, 25);
  assert.equal(status.runtimeName, "JavaSE-25");
  assert.equal(status.primarySource, "gradle-toolchain");
});

test("alias-specific env override wins", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "java-lsp-env-"));
  const fakeHome = path.join(root, "jdk-11");
  await mkdir(fakeHome);
  process.env.JAVA_LSP_PROJECT_JAVA_HOME_DEMO_APP = fakeHome;
  try {
    const status = resolveProjectJdk(root, ["demo-app"]);
    assert.equal(status.primarySource, "env-alias");
    assert.equal(status.resolvedHome, fakeHome);
  } finally {
    delete process.env.JAVA_LSP_PROJECT_JAVA_HOME_DEMO_APP;
  }
});

test("warmupInstalledJdks caches discovery so later resolves reuse the same list", async () => {
  resetInstalledJdksCacheForTests();
  const first = await warmupInstalledJdks();
  const second = await warmupInstalledJdks();
  assert.equal(first, second);
  resetInstalledJdksCacheForTests();
});

test("basename-parseable JAVA_HOME does not need java -version to resolve a major", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "java-lsp-labeled-jdk-"));
  await writeFile(path.join(root, "pom.xml"), `
<project>
  <properties>
    <maven.compiler.source>21</maven.compiler.source>
  </properties>
</project>`);
  const fakeHome = path.join(root, "21.0.2-tem");
  await mkdir(path.join(fakeHome, "bin"), { recursive: true });
  await writeFile(path.join(fakeHome, "bin", "java"), "#!/bin/sh\nexit 1\n");
  const previousHome = process.env.JAVA_HOME;
  process.env.JAVA_HOME = fakeHome;
  resetInstalledJdksCacheForTests();
  try {
    const status = resolveProjectJdk(root);
    assert.equal(status.requiredMajor, 21);
    assert.equal(status.candidates.some(label => label.startsWith("21:")), true);
  } finally {
    resetInstalledJdksCacheForTests();
    if (previousHome === undefined) delete process.env.JAVA_HOME;
    else process.env.JAVA_HOME = previousHome;
  }
});

test("Contents/Home JDK reads JAVA_VERSION from the release file without spawning java", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "java-lsp-release-jdk-"));
  await writeFile(path.join(root, "pom.xml"), `
<project>
  <properties>
    <maven.compiler.source>21</maven.compiler.source>
  </properties>
</project>`);
  const fakeHome = path.join(root, "Temurin.jdk", "Contents", "Home");
  await mkdir(path.join(fakeHome, "bin"), { recursive: true });
  await writeFile(path.join(fakeHome, "release"), 'JAVA_VERSION="21.0.7"\nOS_NAME="Darwin"\n');
  await writeFile(
    path.join(fakeHome, "bin", "java"),
    "#!/bin/sh\nsleep 30\nexit 1\n"
  );
  const previousHome = process.env.JAVA_HOME;
  process.env.JAVA_HOME = fakeHome;
  resetInstalledJdksCacheForTests();
  try {
    const started = Date.now();
    const status = resolveProjectJdk(root);
    assert.ok(Date.now() - started < 1000, "release-file discovery must not wait on java -version");
    assert.equal(status.candidates.some(label => label.startsWith("21:")), true);
  } finally {
    resetInstalledJdksCacheForTests();
    if (previousHome === undefined) delete process.env.JAVA_HOME;
    else process.env.JAVA_HOME = previousHome;
  }
});

test("listInstalledJdks survives a JAVA_HOME whose java -version has no stderr", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "java-lsp-silent-jdk-"));
  await writeFile(path.join(root, "pom.xml"), `
<project>
  <properties>
    <maven.compiler.source>17</maven.compiler.source>
  </properties>
</project>`);
  const fakeHome = path.join(root, "Contents", "Home");
  await mkdir(path.join(fakeHome, "bin"), { recursive: true });
  // Present but not executable: spawnSync yields null stderr, which used to throw in parseMajor.
  await writeFile(path.join(fakeHome, "bin", "java"), "");
  const previousHome = process.env.JAVA_HOME;
  process.env.JAVA_HOME = fakeHome;
  resetInstalledJdksCacheForTests();
  try {
    const status = resolveProjectJdk(root);
    assert.equal(status.requiredMajor, 17);
    assert.equal(status.primarySource, "maven");
  } finally {
    resetInstalledJdksCacheForTests();
    if (previousHome === undefined) delete process.env.JAVA_HOME;
    else process.env.JAVA_HOME = previousHome;
  }
});

test("resolves Maven ${java.version} and custom property placeholders", async () => {
  const root1 = await mkdtemp(path.join(tmpdir(), "java-lsp-maven-placeholder-"));
  const root2 = await mkdtemp(path.join(tmpdir(), "java-lsp-maven-custom-"));
  const root3 = await mkdtemp(path.join(tmpdir(), "java-lsp-maven-cyclic-"));
  try {
    await writeFile(path.join(root1, "pom.xml"), `
<project>
  <properties>
    <maven.compiler.release>\${java.version}</maven.compiler.release>
    <java.version>21</java.version>
  </properties>
</project>`);
    const status1 = resolveProjectJdk(root1);
    assert.equal(status1.requiredMajor, 21);
    assert.equal(status1.requiredRaw, "21");
    assert.equal(status1.primarySource, "maven");

    await writeFile(path.join(root2, "pom.xml"), `
<project>
  <properties>
    <maven.compiler.source>\${custom.jdk.version}</maven.compiler.source>
    <custom.jdk.version>17</custom.jdk.version>
  </properties>
</project>`);
    const status2 = resolveProjectJdk(root2);
    assert.equal(status2.requiredMajor, 17);
    assert.equal(status2.requiredRaw, "17");
    assert.equal(status2.primarySource, "maven");

    await writeFile(path.join(root3, "pom.xml"), `
<project>
  <properties>
    <maven.compiler.release>\${missing.17}</maven.compiler.release>
    <maven.compiler.source>\${cycle.a}</maven.compiler.source>
    <cycle.a>\${cycle.a}</cycle.a>
    <java.version>11</java.version>
  </properties>
</project>`);
    const status3 = resolveProjectJdk(root3);
    assert.equal(status3.requiredMajor, 11);
    assert.equal(status3.requiredRaw, "11");
    assert.equal(status3.primarySource, "maven");
  } finally {
    await rm(root1, { recursive: true, force: true });
    await rm(root2, { recursive: true, force: true });
    await rm(root3, { recursive: true, force: true });
  }
});

test("flags build and non-build requirement conflicts as ambiguous even with an exact JDK match and reports allSources", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "java-lsp-conflict-"));
  const previousHome = process.env.JAVA_HOME;
  try {
    const fakeHome99 = path.join(root, "jdk-99");
    await mkdir(path.join(fakeHome99, "bin"), { recursive: true });
    await writeFile(path.join(fakeHome99, "bin", "java"), "#!/bin/sh\nexit 0\n");
    process.env.JAVA_HOME = fakeHome99;
    resetInstalledJdksCacheForTests();

    // Build file (99) conflicts with .java-version (17) while JDK 99 is installed.
    const buildConflictDir = path.join(root, "build-conflict");
    await mkdir(buildConflictDir, { recursive: true });
    await writeFile(path.join(buildConflictDir, ".java-version"), "17\n");
    await writeFile(path.join(buildConflictDir, "pom.xml"), `
<project>
  <properties>
    <maven.compiler.release>99</maven.compiler.release>
  </properties>
</project>`);
    const buildStatus = resolveProjectJdk(buildConflictDir);
    assert.equal(buildStatus.status, "ambiguous");
    assert.equal(buildStatus.primarySource, "maven");
    assert.equal(buildStatus.requiredMajor, 99);
    assert.equal(buildStatus.resolvedHome, fakeHome99);
    assert.deepEqual(buildStatus.allSources, ["java-version", "maven"]);

    // Non-build files (.sdkmanrc = 99, .java-version = 17) conflict while JDK 99 is installed.
    const nonBuildConflictDir = path.join(root, "non-build-conflict");
    await mkdir(nonBuildConflictDir, { recursive: true });
    await writeFile(path.join(nonBuildConflictDir, ".sdkmanrc"), "java=99.0.2-tem\n");
    await writeFile(path.join(nonBuildConflictDir, ".java-version"), "17\n");
    const nonBuildStatus = resolveProjectJdk(nonBuildConflictDir);
    assert.equal(nonBuildStatus.status, "ambiguous");
    assert.equal(nonBuildStatus.primarySource, "sdkmanrc");
    assert.equal(nonBuildStatus.requiredMajor, 99);
    assert.equal(nonBuildStatus.resolvedHome, fakeHome99);
    assert.deepEqual(nonBuildStatus.allSources, ["sdkmanrc", "java-version"]);

    // Agreeing sources report allSources and resolve cleanly.
    const agreeingDir = path.join(root, "agreeing");
    await mkdir(agreeingDir, { recursive: true });
    await writeFile(path.join(agreeingDir, ".java-version"), "99\n");
    await writeFile(path.join(agreeingDir, "pom.xml"), `
<project>
  <properties>
    <java.version>99</java.version>
  </properties>
</project>`);
    const agreeingStatus = resolveProjectJdk(agreeingDir);
    assert.equal(agreeingStatus.status, "resolved");
    assert.equal(agreeingStatus.primarySource, "maven");
    assert.equal(agreeingStatus.resolvedHome, fakeHome99);
    assert.deepEqual(agreeingStatus.allSources, ["java-version", "maven"]);
  } finally {
    resetInstalledJdksCacheForTests();
    if (previousHome === undefined) delete process.env.JAVA_HOME;
    else process.env.JAVA_HOME = previousHome;
    await rm(root, { recursive: true, force: true });
  }
});

test("collectHomebrewJdkHomes discovers openjdk kegs and skips missing or unrelated entries", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "java-lsp-brew-jdk-"));
  try {
    const optDir = path.join(root, "opt");
    const defaultKeg = path.join(optDir, "openjdk", "libexec", "openjdk.jdk", "Contents", "Home");
    const versionedKeg = path.join(optDir, "openjdk@21", "libexec", "openjdk.jdk", "Contents", "Home");
    const incompleteKeg = path.join(optDir, "openjdk@17", "libexec", "openjdk.jdk", "Contents", "Home");
    const unrelatedKeg = path.join(optDir, "gradle", "libexec", "openjdk.jdk", "Contents", "Home");

    await mkdir(path.join(defaultKeg, "bin"), { recursive: true });
    await writeFile(path.join(defaultKeg, "bin", "java"), "");
    await mkdir(path.join(versionedKeg, "bin"), { recursive: true });
    await writeFile(path.join(versionedKeg, "bin", "java"), "");
    await mkdir(path.join(incompleteKeg, "bin"), { recursive: true });
    await mkdir(path.join(unrelatedKeg, "bin"), { recursive: true });
    await writeFile(path.join(unrelatedKeg, "bin", "java"), "");

    const discovered = collectHomebrewJdkHomes([path.join(root, "missing-opt"), optDir]).sort();
    assert.deepEqual(discovered, [defaultKeg, versionedKeg].sort());
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("discovers JDTLS_JAVA_HOME and invalidates installed JDK cache when it changes", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "java-lsp-jdtls-home-"));
  const previousJavaHome = process.env.JAVA_HOME;
  const previousJdtlsJavaHome = process.env.JDTLS_JAVA_HOME;
  try {
    const repoDir = path.join(root, "repo");
    await mkdir(repoDir, { recursive: true });
    await writeFile(path.join(repoDir, "pom.xml"), `
<project>
  <properties>
    <maven.compiler.release>99</maven.compiler.release>
  </properties>
</project>`);

    const brewHome99 = path.join(root, "opt", "openjdk@99", "libexec", "openjdk.jdk", "Contents", "Home");
    await mkdir(path.join(brewHome99, "bin"), { recursive: true });
    await writeFile(path.join(brewHome99, "release"), 'JAVA_VERSION="99.0.5"\n');
    await writeFile(path.join(brewHome99, "bin", "java"), "#!/bin/sh\nexit 1\n");

    const brewHome98 = path.join(root, "opt", "openjdk@98", "libexec", "openjdk.jdk", "Contents", "Home");
    await mkdir(path.join(brewHome98, "bin"), { recursive: true });
    await writeFile(path.join(brewHome98, "release"), 'JAVA_VERSION="98.0.12"\n');
    await writeFile(path.join(brewHome98, "bin", "java"), "#!/bin/sh\nexit 1\n");

    delete process.env.JAVA_HOME;
    process.env.JDTLS_JAVA_HOME = brewHome98;
    resetInstalledJdksCacheForTests();

    const firstStatus = resolveProjectJdk(repoDir);
    assert.equal(firstStatus.status, "missing");
    assert.equal(firstStatus.candidates.includes(`98:${brewHome98}`), true);
    assert.equal(firstStatus.candidates.includes(`99:${brewHome99}`), false);

    // Changing JDTLS_JAVA_HOME without resetting the cache must invalidate installedJdksCache.
    process.env.JDTLS_JAVA_HOME = brewHome99;
    const secondStatus = resolveProjectJdk(repoDir);
    assert.equal(secondStatus.status, "resolved");
    assert.equal(secondStatus.resolvedHome, brewHome99);
    assert.equal(secondStatus.candidates.includes(`99:${brewHome99}`), true);
    assert.equal(secondStatus.candidates.includes(`98:${brewHome98}`), false);
  } finally {
    resetInstalledJdksCacheForTests();
    if (previousJavaHome === undefined) delete process.env.JAVA_HOME;
    else process.env.JAVA_HOME = previousJavaHome;
    if (previousJdtlsJavaHome === undefined) delete process.env.JDTLS_JAVA_HOME;
    else process.env.JDTLS_JAVA_HOME = previousJdtlsJavaHome;
    await rm(root, { recursive: true, force: true });
  }
});
