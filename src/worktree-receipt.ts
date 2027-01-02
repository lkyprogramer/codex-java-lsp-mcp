// Only the owner starts the trusted provider. Neither the HTTP client nor the
// repository can nominate an executable, a cache path, or a content manifest.
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm } from "node:fs/promises";
import { userInfo } from "node:os";
import path from "node:path";
import { z } from "zod";
import { writeFileAtomic } from "./atomic-file.js";
import { computeInputFingerprints } from "./java-index/build-fingerprint.js";
import { walkMembers, type CheckoutView } from "./java-index/snapshot/workspace-tracker.js";
import { contentManifestIdOf, currentBuildKey } from "./java-index/sql/snapshot-manifest.js";
import { probeLayoutOffThread } from "./layout-probe.js";
import { executeMacNativeProcess } from "./mac-platform/native-exec.js";
import { rethrowIfTerminal } from "./runtime/intelligence-error.js";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const receipt = z.strictObject({
  version: z.literal(1), tree: z.string().regex(/^[a-f0-9]{40}$/), seal: digest, digest, pin: digest,
  checked: z.number().int().min(0).max(100_000)
});

async function provider() {
  const candidate = process.env.JAVA_LSP_ISOLATED_VALIDATION === "1" && process.env.TEST_TWIG;
  return realpath(candidate || path.join(userInfo().homedir, ".local/bin/git-twig"));
}

async function indexView(directory: string, proof: z.infer<typeof receipt>, view: CheckoutView) {
  const root = path.join(directory, "checkout");
  const bytes = await readFile(path.join(directory, "hashes.json"));
  if (createHash("sha256").update(bytes).digest("hex") !== proof.digest) throw new Error("invalid-twig-receipt");
  const hashes = z.record(z.string(), z.tuple([z.string(), digest])).parse(JSON.parse(bytes.toString("utf8")));
  const layout = await probeLayoutOffThread(root);
  const { buildFingerprint } = await computeInputFingerprints(root, layout);
  const members = await walkMembers(root, "", layout, { directories: 0 });
  if (members.length !== view.entries.size || !members.some(member => member.kind === "java") ||
      members.some(member => view.entries.get(member.path)?.kind !== member.kind ||
        view.entries.get(member.path)?.hash !== hashes[member.path]?.[1]) ||
      currentBuildKey(buildFingerprint) !== view.buildKey || contentManifestIdOf(view.entries.values()).id !== view.contentManifestId) {
    // Keep the Git checkout even when a dirty Java or build input prevents index reuse.
    return undefined;
  }
  return { ...view, layout };
}

export async function removePrivateCheckout(root: string) {
  try {
    await rm(root, { recursive: true, force: true });
  } catch (error) {
    rethrowIfTerminal(error);
    // Unreferenced directories can be retried at the next owner startup.
    console.error("[codex-java-lsp] could not retire private checkout cache");
  }
}

const sessionName = /^twig-session-[a-zA-Z0-9]{6}$/;
const checkpoint = z.strictObject({
  version: z.literal(1), session: z.string().regex(sessionName), pin: digest, mask: z.number().int()
});

async function privateEntry(file: string, directory: boolean) {
  const info = await lstat(file);
  return info.uid === process.getuid?.() && !(info.mode & 0o077) &&
    (directory ? info.isDirectory() : info.isFile() && info.nlink === 1 && info.size <= 512);
}

// Only the provider pin survives an owner restart. The owner must hold its cache
// lock before restoring it. Never derive the expected pin from the template.
export class TwigSession {
  private session?: string;
  private pin = "new";
  private ready = Promise.resolve();
  private cached?: { key: string; view?: CheckoutView };

  private durable?: string;

  async restore(root: string) {
    await mkdir(root, { recursive: true, mode: 0o700 });
    if (!await privateEntry(root, true)) throw new Error("unsafe-provider-cache");
    this.durable = root;
    this.session = undefined;
    this.pin = "new";
    const file = path.join(root, "receipt.json");
    try {
      if (await privateEntry(file, false)) {
        const saved = checkpoint.parse(JSON.parse(await readFile(file, "utf8")));
        const session = path.join(root, saved.session);
        if (saved.mask === process.umask() && await privateEntry(session, true)) {
          this.session = session;
          this.pin = saved.pin;
        }
      }
    } catch (error) {
      rethrowIfTerminal(error);
      // Missing or incomplete checkpoints are cache misses, including interrupted publication.
    }
    for (const entry of await readdir(root)) {
      const candidate = path.join(root, entry);
      if (candidate !== this.session && (sessionName.test(entry) || /^receipt\.json\.tmp-\d+-[a-f0-9-]{36}$/.test(entry))) {
        await removePrivateCheckout(candidate);
      }
    }
  }

  async prepare(cache: string, directory: string, source: string, tree: string, view: CheckoutView) {
    const previous = this.ready;
    let release = () => {};
    this.ready = new Promise<void>(resolve => { release = resolve; });
    await previous;
    try {
      const binary = await provider();
      const session = this.session ??= await mkdtemp(path.join(this.durable ?? cache, "twig-session-"));
      const args = ["template-v1", tree, session, directory, source, this.pin, String(process.pid)];
      const { stdout } = await executeMacNativeProcess(binary, args, { timeout: 25000 });
      const proof = receipt.parse(JSON.parse(stdout));
      if (proof.tree !== tree) throw new Error("wrong-tree");
      if (this.durable && proof.pin !== this.pin) {
        const saved = { version: 1, session: path.basename(session), pin: proof.pin, mask: process.umask() };
        await writeFileAtomic(path.join(this.durable, "receipt.json"), JSON.stringify(saved), 0o600);
      }
      this.pin = proof.pin;
      const key = JSON.stringify([source, tree, proof.digest, view.snapshotId, view.buildKey, view.contentManifestId]);
      if (this.cached?.key !== key) this.cached = { key, view: await indexView(directory, proof, view) };
      const matches = async (target: string) => {
        try {
          await executeMacNativeProcess(binary, ["verify-template-v1", target, proof.seal]);
          return true;
        } catch (error) {
          rethrowIfTerminal(error);
          // A missing or invalid receipt requires normal tracker verification.
          return false;
        }
      };
      return { matches, view: this.cached.view, checked: proof.checked };
    } catch (error) {
      // A failed provider may have published a new manifest before returning its pin.
      // Never reuse that session, even when cleanup itself fails.
      await this.retire();
      throw error;
    } finally {
      release();
    }
  }

  async close() {
    await this.ready;
    if (!this.durable) await this.retire();
    this.cached = undefined;
  }

  private async retire() {
    const session = this.session;
    this.session = undefined;
    this.cached = undefined;
    this.pin = "new";
    if (session) await rm(session, { recursive: true, force: true });
  }
}
