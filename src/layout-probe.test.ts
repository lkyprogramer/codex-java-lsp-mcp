import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { probeLayout, probeLayoutOffThread } from "./layout-probe.js";

test("probeLayout detects single-module Maven source roots", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "java-lsp-layout-single-"));
  await mkdir(path.join(root, "src", "main", "java", "demo"), { recursive: true });
  await mkdir(path.join(root, "src", "test", "java", "demo"), { recursive: true });
  await writeFile(path.join(root, "pom.xml"), "<project></project>\n");

  const layout = await probeLayout(root, "generic-java");

  assert.equal(layout.layout, "single");
  assert.ok(layout.sourceRoots.some(item => item.relativePath === path.join("src", "main", "java") && item.module === "."));
  assert.ok(layout.sourceRoots.some(item => item.relativePath === path.join("src", "test", "java") && item.sourceSet === "test"));
  assert.deepEqual(layout.broadRoots, ["."]);
});

test("probeLayout detects Maven reactor modules", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "java-lsp-layout-maven-"));
  await mkdir(path.join(root, "exam-management", "src", "main", "java", "demo"), { recursive: true });
  await mkdir(path.join(root, "exam-service", "exam-service-candidate", "src", "main", "java", "demo"), { recursive: true });
  await mkdir(path.join(root, "exam-service", "exam-service-candidate", "src", "test", "java", "demo"), { recursive: true });
  await mkdir(path.join(root, "report", "src", "main", "resources"), { recursive: true });
  await writeFile(path.join(root, "pom.xml"), "<project><packaging>pom</packaging><modules><module>exam-management</module><module>exam-service</module><module>report</module></modules></project>\n");

  const layout = await probeLayout(root, "maven-reactor");

  assert.equal(layout.layout, "maven-multi");
  assert.ok(layout.sourceRoots.some(item => item.module === "exam-management" && item.relativePath === path.join("exam-management", "src", "main", "java")));
  assert.ok(layout.sourceRoots.some(item => item.module === "exam-service-candidate" && item.relativePath === path.join("exam-service", "exam-service-candidate", "src", "main", "java")));
  assert.ok(layout.sourceRoots.some(item => item.module === "exam-service-candidate" && item.relativePath === path.join("exam-service", "exam-service-candidate", "src", "test", "java")));
  assert.ok(layout.resourceRoots.includes(path.join("report", "src", "main", "resources")));
  assert.deepEqual(layout.broadRoots.sort(), ["exam-management", "exam-service", "report"]);
});

test("probeLayout detects Gradle modules/apps roots", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "java-lsp-layout-gradle-"));
  await mkdir(path.join(root, "modules", "school", "src", "main", "java", "demo"), { recursive: true });
  await mkdir(path.join(root, "apps", "admin", "src", "main", "java", "demo"), { recursive: true });
  await writeFile(path.join(root, "settings.gradle"), "include ':modules:school', ':apps:admin'\n");

  const layout = await probeLayout(root, "ddd-gradle");

  assert.equal(layout.layout, "gradle-multi");
  assert.ok(layout.sourceRoots.some(item => item.module === "school" && item.relativePath === path.join("modules", "school", "src", "main", "java")));
  assert.ok(layout.sourceRoots.some(item => item.module === "admin" && item.relativePath === path.join("apps", "admin", "src", "main", "java")));
  assert.deepEqual(layout.broadRoots.sort(), ["apps", "modules"]);
});

test("probeLayout never descends linked-worktree containers", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "java-lsp-layout-worktrees-"));
  await mkdir(path.join(root, "modules", "live", "src", "main", "java", "demo"), { recursive: true });
  await mkdir(path.join(root, ".worktrees", "peer", "modules", "shadow", "src", "main", "java", "demo"), { recursive: true });
  await writeFile(path.join(root, "settings.gradle"), "include ':modules:live'\n");

  const layout = await probeLayout(root, "ddd-gradle");

  assert.ok(layout.sourceRoots.some(item => item.relativePath === path.join("modules", "live", "src", "main", "java")));
  assert.equal(layout.sourceRoots.some(item => item.relativePath.startsWith(`${path.join(".worktrees")}${path.sep}`)), false);
});

test("probeLayout reports roots reached through a symlink instead of walking them", async () => {
  const base = await realpath(await mkdtemp(path.join(tmpdir(), "java-lsp-layout-symlink-")));
  const root = path.join(base, "repo");
  await mkdir(path.join(root, "src", "main", "java", "demo"), { recursive: true });
  await mkdir(path.join(root, "shared", "java", "demo"), { recursive: true });
  await mkdir(path.join(base, "outside", "java"), { recursive: true });
  await mkdir(path.join(base, "outside", "module", "src", "main", "resources"), { recursive: true });
  for (const module of ["inrepo", "alias", "ext"]) await mkdir(path.join(root, module, "src", "main"), { recursive: true });
  await symlink("../../../shared/java", path.join(root, "inrepo", "src", "main", "java"));
  await symlink("../../../src/main/java", path.join(root, "alias", "src", "main", "java"));
  await symlink(path.join(base, "outside", "java"), path.join(root, "ext", "src", "main", "java"));
  // A symlinked ancestor hides the link from an lstat of the root itself.
  await symlink(path.join(base, "outside", "module"), path.join(root, "linkedmod"));
  await writeFile(path.join(root, "pom.xml"), "<project></project>\n");

  const layout = probeLayout(root, "generic-java");

  assert.deepEqual(layout.sourceRoots.map(item => item.relativePath), [path.join("src", "main", "java")]);
  assert.deepEqual(layout.resourceRoots, []);
  assert.equal(layout.moduleBases.includes("linkedmod"), false, "linked module is not a build marker base");
  assert.deepEqual(layout.symlinkedRoots, [
    path.join("alias", "src", "main", "java"),
    path.join("ext", "src", "main", "java"),
    path.join("inrepo", "src", "main", "java"),
    path.join("linkedmod", "src", "main", "resources")
  ]);
  assert.equal(probeLayout(path.join(base, "outside", "module")).symlinkedRoots, undefined, "a plain layout reports no symlinked root");
});

test("probeLayoutOffThread returns probeLayout's result, keeps fs errors, and leaves the process free to exit", async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "java-lsp-layout-offthread-")));
  await mkdir(path.join(root, "exam-service", "candidate", "src", "main", "java", "demo"), { recursive: true });
  await mkdir(path.join(root, "report", "src", "main", "resources"), { recursive: true });
  await mkdir(path.join(root, "shared", "java"), { recursive: true });
  await mkdir(path.join(root, "linked", "src", "main"), { recursive: true });
  await symlink("../../../shared/java", path.join(root, "linked", "src", "main", "java"));
  await writeFile(path.join(root, "pom.xml"), "<project><modules><module>exam-service</module><module>report</module></modules></project>\n");

  const [first, second] = await Promise.all([probeLayoutOffThread(root, "maven-reactor"), probeLayoutOffThread(root)]);
  assert.deepEqual(first, probeLayout(root, "maven-reactor"));
  assert.deepEqual(second, probeLayout(root));

  // An unreadable module directory fails the walk with its errno, and the next probe still answers.
  const sealed = path.join(root, "sealed");
  await mkdir(path.join(sealed, "inner"), { recursive: true });
  await chmod(sealed, 0o000);
  try {
    await assert.rejects(probeLayoutOffThread(root), (error: NodeJS.ErrnoException) => error.code === "EACCES");
  } finally {
    await chmod(sealed, 0o755);
  }
  assert.deepEqual(await probeLayoutOffThread(root), probeLayout(root));
  // The test runner's exit after this file is the check that an idle worker holds no ref.
});

test("probeLayout indexes conventional integrationTest only when registered in the module build", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "java-lsp-integration-test-layout-"));
  try {
    for (const module of ["模块", "unregistered", "commented"]) {
      await mkdir(path.join(root, "modules", module, "src", "integrationTest", "java"), { recursive: true });
    }
    await writeFile(path.join(root, "modules", "模块", "build.gradle.kts"), 'val suite = sourceSets.create("integrationTest") { }');
    await writeFile(path.join(root, "modules", "commented", "build.gradle"), "// sourceSets.register('integrationTest')");
    assert.deepEqual(probeLayout(root).sourceRoots, [{
      relativePath: "modules/模块/src/integrationTest/java",
      module: "模块",
      sourceSet: "integrationTest"
    }]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("probeLayout follows literal Gradle project directories and root path-specific integrationTest declarations", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "java-lsp-root-integration-test-layout-"));
  try {
    for (const module of ["apps/后台", "modules/storage", "modules/unused", "modules/other"]) {
      await mkdir(path.join(root, module, "src", "integrationTest", "java"), { recursive: true });
    }
    await writeFile(path.join(root, "settings.gradle.kts"), `
      val projectsByPath = mapOf(
          "apps:backend-v2" to "apps/后台",
      )
      include(*projectsByPath.keys.toTypedArray())
      projectsByPath.forEach { (projectPath, projectDir) ->
          project(":\$projectPath").projectDir = file(projectDir)
      }
      project(":storage-v2").projectDir = file("modules/storage")
    `);
    await writeFile(path.join(root, "build.gradle.kts"), `
      subprojects {
        when (path) {
          ":apps:backend-v2" -> {
            val ignored = "}"
            val suite = sourceSets.create("integrationTest") {
              compileClasspath += sourceSets.main.get().output + sourceSets.test.get().output
            }
          }
          ":modules:other" -> dependencies {
            val name = "integrationTest"
          }
        }
        if (path == ":storage-v2") {
          val suite = sourceSets.register("integrationTest") { }
        }
        // if (path == ":modules:unused") { sourceSets.create("integrationTest") }
      }
    `);
    assert.deepEqual(probeLayout(root).sourceRoots, [
      { relativePath: "apps/后台/src/integrationTest/java", module: "后台", sourceSet: "integrationTest", includesUnitTestOutput: true },
      { relativePath: "modules/storage/src/integrationTest/java", module: "storage", sourceSet: "integrationTest" }
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("probeLayout discovers only declared Gradle fixtures and records explicit test dependencies", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "java-lsp-layout-fixtures-"));
  try {
    for (const module of ["modules/common", "modules/unused", "apps/manager"]) {
      await mkdir(path.join(root, module, "src/testFixtures/java"), { recursive: true });
      await mkdir(path.join(root, module, "src/test/java"), { recursive: true });
    }
    await writeFile(path.join(root, "modules/common/build.gradle.kts"), "plugins { `java-test-fixtures` }");
    await writeFile(path.join(root, "modules/unused/build.gradle.kts"), "// plugins { `java-test-fixtures` }");
    await writeFile(path.join(root, "apps/manager/build.gradle.kts"), 'dependencies { testImplementation(testFixtures(project(":modules:common"))) }');
    const layout = probeLayout(root);
    assert.deepEqual(layout.sourceRoots.filter(r => r.relativePath.endsWith("src/testFixtures/java")), [
      { relativePath: "modules/common/src/testFixtures/java", module: "common", sourceSet: "test" }
    ]);
    assert.deepEqual(layout.sourceRoots.find(r => r.relativePath === "apps/manager/src/test/java")?.testFixtureRoots,
      ["modules/common/src/testFixtures/java"]);
    assert.deepEqual(layout.sourceRoots.find(r => r.relativePath === "modules/common/src/test/java")?.testFixtureRoots,
      ["modules/common/src/testFixtures/java"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("probeLayout and probeLayoutOffThread cache Maven artifact directories while skipping parent/comment tags and symlinked poms", async () => {
  const base = await realpath(await mkdtemp(path.join(tmpdir(), "java-lsp-layout-maven-aliases-")));
  const root = path.join(base, "repo");
  const pom = (own: string) => `<project><parent><artifactId>platform-parent</artifactId></parent><!-- <artifactId>commented-id</artifactId> --><artifactId>${own}</artifactId></project>\n`;
  try {
    await mkdir(path.join(root, "src", "main", "java"), { recursive: true });
    await mkdir(path.join(root, "svc-a", "src", "main", "java"), { recursive: true });
    await mkdir(path.join(root, "svc-a", "src", "test", "java"), { recursive: true });
    await mkdir(path.join(root, "group", "svc-b", "src", "main", "java"), { recursive: true });
    await mkdir(path.join(root, "dup-1", "src", "main", "java"), { recursive: true });
    await mkdir(path.join(root, "dup-2", "src", "main", "java"), { recursive: true });
    await mkdir(path.join(root, "linked-pom", "src", "main", "java"), { recursive: true });
    await mkdir(path.join(root, "pom-only"), { recursive: true });
    await mkdir(path.join(base, "outside"), { recursive: true });
    await writeFile(path.join(root, "pom.xml"), pom("root-app"));
    await writeFile(path.join(root, "svc-a", "pom.xml"), pom("order-service"));
    await writeFile(path.join(root, "group", "svc-b", "pom.xml"), pom("order-api"));
    await writeFile(path.join(root, "dup-1", "pom.xml"), pom("shared-artifact"));
    await writeFile(path.join(root, "dup-2", "pom.xml"), pom("shared-artifact"));
    await writeFile(path.join(root, "pom-only", "pom.xml"), pom("order-service"));
    await writeFile(path.join(base, "outside", "pom.xml"), pom("escaped-artifact"));
    await symlink(path.join(base, "outside", "pom.xml"), path.join(root, "linked-pom", "pom.xml"));

    const expected = [
      { artifactId: "root-app", modulePath: "." },
      { artifactId: "shared-artifact", modulePath: "dup-1" },
      { artifactId: "shared-artifact", modulePath: "dup-2" },
      { artifactId: "order-api", modulePath: "group/svc-b" },
      { artifactId: "order-service", modulePath: "svc-a" }
    ];
    const syncLayout = probeLayout(root);
    const workerLayout = await probeLayoutOffThread(root);
    assert.deepEqual(syncLayout.mavenArtifactDirectories, expected);
    assert.deepEqual(workerLayout.mavenArtifactDirectories, expected);
    assert.deepEqual(workerLayout, syncLayout);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("probeLayout sets empty mavenArtifactDirectories when no Maven aliases exist and omits it for gradle-multi", async () => {
  const plainRoot = await mkdtemp(path.join(tmpdir(), "java-lsp-layout-no-pom-"));
  const gradleRoot = await mkdtemp(path.join(tmpdir(), "java-lsp-layout-gradle-no-maven-"));
  try {
    await mkdir(path.join(plainRoot, "svc", "src", "main", "java"), { recursive: true });
    assert.deepEqual(probeLayout(plainRoot).mavenArtifactDirectories, []);

    await mkdir(path.join(gradleRoot, "modules", "core", "src", "main", "java"), { recursive: true });
    await writeFile(path.join(gradleRoot, "settings.gradle"), "include ':modules:core'\n");
    assert.equal(probeLayout(gradleRoot).mavenArtifactDirectories, undefined);
  } finally {
    await rm(plainRoot, { recursive: true, force: true });
    await rm(gradleRoot, { recursive: true, force: true });
  }
});
