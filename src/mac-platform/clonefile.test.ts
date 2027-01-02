import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { callMacNative, cloneSealedDatabase, MAC_NATIVE_PROTOCOL, readMacNativeIdentity } from "./clonefile.js";

test("same-volume-clone-or-explicit-error", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "mac-clone-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = path.join(root, "sealed.db"), target = path.join(root, "private.db");
  const bytes = Buffer.from("sealed synthetic database bytes\n");
  await writeFile(source, bytes);
  const capability = await callMacNative(["capability", root]);
  if (!capability.apfs) { await assert.rejects(cloneSealedDatabase(source, target, root), /APFS_REQUIRED.*APFS/i); return; }
  await cloneSealedDatabase(source, target, root);
  assert.deepEqual(await readFile(target), bytes);
  await writeFile(target, "private mutation");
  assert.deepEqual(await readFile(source), bytes);
  await assert.rejects(cloneSealedDatabase(source, target, root), /CLONE_FAILED/);
  assert.equal(await readFile(target, "utf8"), "private mutation");
  const outside = path.join(root, "other");
  await mkdir(outside);
  await assert.rejects(cloneSealedDatabase(source, path.join(outside, "escape.db"), outside), /cache root/);
});

test("native identity rejects architecture, runtime and binary drift", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "mac-native-identity-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await cp(path.resolve(import.meta.dirname, "../native"), root, { recursive: true });
  const file = path.join(root, "manifest.json");
  const original = JSON.parse(await readFile(file, "utf8"));
  await writeFile(file, JSON.stringify({ ...original, arch: "wrong" }));
  await assert.rejects(readMacNativeIdentity(root), /identity mismatch.*npm run build/);
  await writeFile(file, JSON.stringify({ ...original, runtime: { ...original.runtime, nodeSha256: "wrong" } }));
  await assert.rejects(readMacNativeIdentity(root), /runtime mismatch.*npm run build/);
  await writeFile(file, JSON.stringify(original));
  await writeFile(path.join(root, "ilv2-mac"), "invalid binary");
  await assert.rejects(readMacNativeIdentity(root), /binary digest mismatch.*npm run build/);
});

test("native mismatch and APFS_REQUIRED errors include operator remediation guidance", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "mac-native-remediation-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const binary = path.join(root, "ilv2-mac");
  const script = [
    "#!/bin/sh",
    "case \"$1\" in",
    `  capability) printf '%s\\n' '{"protocol":"${MAC_NATIVE_PROTOCOL}","arch":"${process.arch}","apfs":false}' ;;`,
    `  clone-apfs) printf '%s\\n' '{"protocol":"${MAC_NATIVE_PROTOCOL}","kind":"error","code":"APFS_REQUIRED","errno":45}'; exit 1 ;;`,
    `  clone-fail) printf '%s\\n' '{"protocol":"${MAC_NATIVE_PROTOCOL}","kind":"error","code":"CLONE_FAILED","errno":17}'; exit 1 ;;`,
    `  *) exit 2 ;;`,
    "esac",
    ""
  ].join("\n");
  await writeFile(binary, script, { mode: 0o755 });
  await chmod(binary, 0o755);
  const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
  const manifest = {
    schema: "ilv2-mac-native-build/v1",
    protocol: MAC_NATIVE_PROTOCOL,
    arch: process.arch,
    deploymentTarget: "14.0",
    sourceDigest: "synthetic",
    binary: "ilv2-mac",
    binarySha256: sha256(await readFile(binary)),
    runtime: {
      execPath: process.execPath,
      nodeSha256: sha256(await readFile(process.execPath)),
      versions: process.versions,
      runtimeManifestSha256: "synthetic"
    }
  };
  const manifestFile = path.join(root, "manifest.json");
  await writeFile(manifestFile, JSON.stringify(manifest));

  await assert.rejects(callMacNative(["clone-apfs"], root), /native APFS_REQUIRED \(errno 45\); .*APFS/);
  await assert.rejects(callMacNative(["clone-fail"], root), error => {
    assert.ok(error instanceof Error);
    assert.match(error.message, /native CLONE_FAILED \(errno 17\)/);
    assert.doesNotMatch(error.message, /APFS/);
    return true;
  });

  await writeFile(manifestFile, JSON.stringify({ ...manifest, arch: "wrong" }));
  await assert.rejects(readMacNativeIdentity(root), /identity mismatch; .*npm run build/);
  await writeFile(manifestFile, JSON.stringify({ ...manifest, runtime: { ...manifest.runtime, nodeSha256: "wrong" } }));
  await assert.rejects(readMacNativeIdentity(root), /runtime mismatch; .*npm run build/);
  await writeFile(manifestFile, JSON.stringify(manifest));
  await writeFile(binary, "#!/bin/sh\necho bad\n");
  await assert.rejects(readMacNativeIdentity(root), /binary digest mismatch; .*npm run build/);

  const badCap = `#!/bin/sh\nprintf '%s\\n' '{"protocol":"wrong","arch":"${process.arch}"}'\n`;
  await writeFile(binary, badCap, { mode: 0o755 });
  await chmod(binary, 0o755);
  await writeFile(manifestFile, JSON.stringify({ ...manifest, binarySha256: sha256(await readFile(binary)) }));
  await assert.rejects(readMacNativeIdentity(root), /architecture\/protocol mismatch; .*npm run build/);
});
