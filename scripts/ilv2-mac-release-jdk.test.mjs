import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { sha256 } from "./ilv2-mac-contracts.mjs";
import { verifyReleaseJdk } from "./ilv2-mac-release-jdk.mjs";

async function fixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), "mac17-jdk-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const javaHome = path.join(root, "冻结 JDK");
  const files = [];
  for (const rel of ["bin/java", "bin/javac", "lib/modules"]) {
    const file = path.join(javaHome, rel);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, rel, { mode: rel.startsWith("bin/") ? 0o755 : 0o644 });
    files.push({ path: file, sha256: sha256(rel) });
  }
  const toolchainsFile = path.join(root, "toolchains.json");
  const manifest = { javaHome, files: [...files, { path: path.join(root, "gradle", "bin", "gradle"), sha256: "unrelated" }] };
  const manifestText = JSON.stringify(manifest);
  await writeFile(toolchainsFile, manifestText);
  return { root, env: { ILV2_TOOLCHAINS: toolchainsFile, JAVA_HOME: javaHome }, manifest, manifestText };
}

test("release JDK requires a readable absolute toolchains manifest with a JDK registration", async t => {
  const { env, root } = await fixture(t);
  for (const ILV2_TOOLCHAINS of [undefined, "", "relative/toolchains.json"]) {
    await assert.rejects(verifyReleaseJdk({ ...env, ILV2_TOOLCHAINS }), { message: "ILV2_TOOLCHAINS must point to an absolute toolchains manifest" });
  }
  for (const ILV2_TOOLCHAINS of [path.join(root, "missing.json"), root]) {
    await assert.rejects(verifyReleaseJdk({ ...env, ILV2_TOOLCHAINS }), { message: "ILV2_TOOLCHAINS manifest is unreadable" });
  }
  await writeFile(env.ILV2_TOOLCHAINS, "do not include this content in the error");
  await assert.rejects(verifyReleaseJdk(env), { message: "ILV2_TOOLCHAINS manifest is invalid JSON" });
  await writeFile(env.ILV2_TOOLCHAINS, "{}");
  await assert.rejects(verifyReleaseJdk(env), { message: "toolchains manifest has no javaHome or files" });
});

test("release JDK requires JAVA_HOME to resolve to the registered directory", async t => {
  const { env, root, manifest } = await fixture(t);
  for (const JAVA_HOME of [undefined, "relative/jdk"]) {
    await assert.rejects(verifyReleaseJdk({ ...env, JAVA_HOME }), { message: "JAVA_HOME must point to an absolute JDK directory" });
  }
  await assert.rejects(verifyReleaseJdk({ ...env, JAVA_HOME: env.ILV2_TOOLCHAINS }), { message: "JAVA_HOME is not a valid JDK directory" });
  await assert.rejects(verifyReleaseJdk({ ...env, JAVA_HOME: root }), { message: "JAVA_HOME does not match the registered javaHome directory" });
  const badHome = env.ILV2_TOOLCHAINS;
  const files = ["bin/java", "bin/javac"].map(rel => ({ path: path.join(badHome, rel), sha256: sha256(rel) }));
  await writeFile(env.ILV2_TOOLCHAINS, JSON.stringify({ ...manifest, javaHome: badHome, files }));
  await assert.rejects(verifyReleaseJdk(env), { message: "registered javaHome is not a valid JDK directory" });
});

test("release JDK requires registered, executable java and javac files", async t => {
  const { env, manifest, manifestText } = await fixture(t);
  await writeFile(env.ILV2_TOOLCHAINS, JSON.stringify({ ...manifest, files: manifest.files.filter(entry => !entry.path.endsWith("/javac")) }));
  await assert.rejects(verifyReleaseJdk(env), { message: "toolchains manifest does not freeze bin/javac" });
  await writeFile(env.ILV2_TOOLCHAINS, manifestText);
  const java = path.join(env.JAVA_HOME, "bin/java");
  await chmod(java, 0o644);
  await assert.rejects(verifyReleaseJdk(env), { message: "registered bin/java is missing or not executable" });
  await chmod(java, 0o755);
  const javac = path.join(env.JAVA_HOME, "bin/javac");
  await rm(javac);
  await assert.rejects(verifyReleaseJdk(env), { message: "registered bin/javac is missing or not executable" });
  await mkdir(javac);
  await assert.rejects(verifyReleaseJdk(env), { message: "registered bin/javac is missing or not executable" });
});

test("release JDK rejects drift in all registered JDK files without exposing file paths", async t => {
  const { env } = await fixture(t);
  for (const rel of ["bin/java", "bin/javac", "lib/modules"]) {
    const file = path.join(env.JAVA_HOME, rel);
    await writeFile(file, "drifted");
    await assert.rejects(verifyReleaseJdk(env), { message: "registered JDK file hash does not match the toolchains manifest" });
    await writeFile(file, rel);
  }
});

test("release JDK accepts a symlink to the registered directory and checks the frozen identity", async t => {
  const { env, root, manifestText } = await fixture(t);
  const alias = path.join(root, "jdk-alias");
  await symlink(env.JAVA_HOME, alias, "dir");
  assert.deepEqual(await verifyReleaseJdk({ ...env, JAVA_HOME: alias }), {
    javaHome: env.JAVA_HOME,
    toolchainsSha256: sha256(manifestText),
    frozenFiles: 3
  });
});
