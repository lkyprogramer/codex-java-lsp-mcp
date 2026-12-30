// Templates never include the donor's .git directory, build outputs or untracked files.
import { createHash } from "node:crypto";
import type { BigIntStats } from "node:fs";
import { chmod, open, unlink, lstat, mkdir, readdir, readFile, readlink, realpath, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { computeInputFingerprints } from "./java-index/build-fingerprint.js";
import { eachLimited } from "./java-index/manifest.js";
import { walkMembers, type CheckoutView } from "./java-index/snapshot/workspace-tracker.js";
import { contentManifestIdOf, currentBuildKey } from "./java-index/sql/snapshot-manifest.js";
import { probeLayoutOffThread } from "./layout-probe.js";
import { callMacNative } from "./mac-platform/clonefile.js";
import { gitRead, trackedFiles, type TrackedFile } from "./worktree-checkout.js";

type Tree = { files: TrackedFile[]; directories: string[]; top: Set<string> };
export type Template = { root: string; tree: Tree; seal: string; view: CheckoutView; hashes: ReadonlyMap<string, string>; checked: number };
const lanes = 24;

function shape(files: TrackedFile[]): Tree {
  const directories = new Set<string>(), top = new Set<string>();
  for (const { name } of files) {
    top.add(name.split("/")[0]);
    for (let parent = path.dirname(name); parent !== "." && !directories.has(parent); parent = path.dirname(parent)) {
      directories.add(parent);
    }
  }
  return { files, directories: [...directories].sort(), top };
}

async function prepareLink(source: string, root: string, name: string): Promise<void> {
  const from = path.join(source, name), to = path.join(root, name);
  if (!(await lstat(from)).isSymbolicLink() || await realpath(path.dirname(from)) !== path.dirname(from)) throw new Error("link-mismatch");
  const bytes = await readlink(from, { encoding: "buffer" });
  const target = new TextDecoder("utf8", { fatal: true, ignoreBOM: true }).decode(bytes);
  const resolved = path.resolve(path.dirname(to), target);
  if (!resolved.startsWith(root + "/") || path.isAbsolute(target) || target.split("/").some(part => part.toLowerCase() === ".git")) {
    throw new Error("external-link");
  }
  await symlink(target, to);
}

async function verifyTracked(root: string, file: TrackedFile): Promise<string> {
  const to = path.join(root, file.name);
  const link = file.mode === 0o120000;
  if (link && !(await realpath(to)).startsWith(root + "/")) throw new Error("external-link");
  const bytes = link ? await readlink(to, { encoding: "buffer" }) : await readFile(to);
  if (!link && bytes.includes("\r\n") && !bytes.subarray(0, 8000).includes(0)) throw new Error("unproven-eol");
  const oid = createHash("sha1").update("blob " + bytes.length + "\0").update(bytes).digest("hex");
  if (oid !== file.oid) throw new Error("git-blob-mismatch");
  return createHash("sha256").update(bytes).digest("hex");
}

// Bind every known object, including directory ctimes (addition/deletion) and file ctimes
// (equal-length writes with restored mtimes). Root ctime changes when Git publishes the directory.
async function observe(root: string, tree: Tree, registered: boolean, index?: Buffer[], normalize = false): Promise<string> {
  const info = await lstat(root, { bigint: true });
  const names = await readdir(root);
  if (!info.isDirectory() || names.length !== tree.top.size + Number(registered) ||
    names.some(name => !tree.top.has(name) && !(registered && name === ".git"))) throw new Error("root-membership");
  const marks = new Array<string>(tree.files.length + tree.directories.length);
  let next = 0;
  await eachLimited(Array.from({ length: lanes }), lanes, async () => {
    while (next < marks.length) {
      const i = next++, file = tree.files[i], name = file ? file.name : tree.directories[i - tree.files.length];
      const absolute = path.join(root, name);
      let st = await lstat(absolute, { bigint: true });
      if (!file && !st.isDirectory()) throw new Error("directory-replaced");
      if (file && (file.mode === 0o120000 ? !st.isSymbolicLink() : !st.isFile())) throw new Error("file-replaced");
      if (normalize && file && st.isFile()) {
        const mode = file.mode & 0o777 & ~process.umask();
        if ((Number(st.mode) & 0o7777) !== mode) {
          await chmod(absolute, mode);
          st = await lstat(absolute, { bigint: true });
          if (!st.isFile() || (Number(st.mode) & 0o7777) !== mode) throw new Error("file-mode");
        }
      }
      marks[i] = [st.dev, st.ino, st.mode, st.ctimeNs, st.mtimeNs, st.size].join(":");
      if (index && file) index[i] = indexRecord(file, st);
    }
  });
  return createHash("sha256").update([info.dev, info.ino, ...marks].join("\n")).digest("hex");
}

// Git index v2. The stat fields are from the private clone, before any other writer
// can reach the workspace. No assume-valid, skip-worktree or extended flags.
function indexRecord(file: TrackedFile, st: BigIntStats): Buffer {
  const name = Buffer.from(file.name);
  const size = 62 + name.length;
  const record = Buffer.alloc(size + 8 - size % 8);
  const second = 1_000_000_000n;
  const fields = [st.ctimeNs / second, st.ctimeNs % second, st.mtimeNs / second, st.mtimeNs % second,
    st.dev, st.ino, BigInt(file.mode), st.uid, st.gid, st.size];
  fields.forEach((value, i) => record.writeUInt32BE(Number(BigInt.asUintN(32, value)), i * 4));
  record.write(file.oid, 40, "hex");
  record.writeUInt16BE(name.length, 60);
  name.copy(record, 62);
  return record;
}

async function cloneFiles(source: string, root: string, files: TrackedFile[]) {
  if (!files.length) return;
  // Disjoint contiguous Git ranges keep siblings together. Drain every child
  // before the caller removes a failed template.
  const count = Math.min(6, Math.ceil(files.length / 512));
  const width = Math.ceil(files.length / count);
  await eachLimited(Array.from({ length: count }, (_, i) => i), count, async i => {
    await cloneRange(source, root, files.slice(i * width, (i + 1) * width), root + ".paths-" + i);
  });
}

async function cloneRange(source: string, root: string, files: TrackedFile[], list: string) {
  const handle = await open(list, "wx", 0o600);
  try {
    try { await handle.writeFile(files.map(item => item.name + "\0").join("")); }
    finally { await handle.close(); }
    if ((await callMacNative(["clone-tracked", source, root, list])).kind !== "cloned") throw new Error("clone-failed");
  } finally {
    await unlink(list);
  }
}

async function materialize(source: string, root: string, tree: Tree, previous?: Template) {
  for (const directory of tree.directories) await mkdir(path.join(root, directory));
  const hashes = new Map<string, string>();
  const old = new Map(previous?.tree.files.map(file => [file.name, file]));
  const reused: TrackedFile[] = [], fresh: TrackedFile[] = [];
  for (const file of tree.files) {
    const prior = old.get(file.name), hash = previous?.hashes.get(file.name);
    if (file.mode !== 0o120000 && prior?.oid === file.oid && prior.mode === file.mode && hash) {
      reused.push(file);
      hashes.set(file.name, hash);
    } else fresh.push(file);
  }
  if (previous && reused.length) {
    await cloneFiles(previous.root, root, reused);
    if (await observe(previous.root, previous.tree, false) !== previous.seal) throw new Error("template-changed");
  }
  await cloneFiles(source, root, fresh.filter(item => item.mode !== 0o120000));
  await eachLimited(fresh.filter(file => file.mode === 0o120000), lanes, file => prepareLink(source, root, file.name));
  // Bracket certification, including all byte reads and the member walk, with the same object census.
  const seal = await observe(root, tree, false, undefined, true);
  await eachLimited(fresh, lanes, async file => { hashes.set(file.name, await verifyTracked(root, file)); });
  return { hashes, checked: fresh.length, seal };
}

export async function certifyTemplate(source: string, root: string, id: string, view: CheckoutView, previous?: Template): Promise<Template> {
  const tree = shape(trackedFiles(await gitRead(source, "ls-tree", "-rz", "--full-tree", id)));
  const { hashes, checked, seal } = await materialize(source, root, tree, previous);
  const layout = await probeLayoutOffThread(root);
  const { buildFingerprint } = await computeInputFingerprints(root, layout);
  const members = await walkMembers(root, "", layout, { directories: 0 });
  if (members.length !== view.entries.size || !members.some(member => member.kind === "java") ||
      members.some(member => view.entries.get(member.path)?.kind !== member.kind ||
        view.entries.get(member.path)?.hash !== hashes.get(member.path)) ||
      currentBuildKey(buildFingerprint) !== view.buildKey || contentManifestIdOf(view.entries.values()).id !== view.contentManifestId) {
    throw new Error("template-snapshot-mismatch");
  }
  if (await observe(root, tree, false) !== seal) throw new Error("template-changed");
  return { root, tree, view: { ...view, layout }, hashes, checked, seal };
}

export async function cloneTemplate(template: Template, directory: string) {
  const root = path.join(directory, "checkout");
  if ((await callMacNative(["clone-tree", template.root, root])).kind !== "cloned") throw new Error("clone-failed");
  // A template is private, never exported. Also reject out-of-band changes during its lifetime.
  if (await observe(template.root, template.tree, false) !== template.seal) throw new Error("template-changed");
  const records: Buffer[] = [];
  const seal = await observe(root, template.tree, false, records);
  const header = Buffer.from("444952430000000200000000", "hex");
  header.writeUInt32BE(records.length, 8);
  const data = Buffer.concat([header, ...records]);
  const checksum = createHash("sha1").update(data).digest();
  await writeFile(path.join(directory, "index"), Buffer.concat([data, checksum]), { flag: "wx", mode: 0o600 });
  return async (target: string) => await observe(target, template.tree, true) === seal;
}
