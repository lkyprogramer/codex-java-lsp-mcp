// One best-effort, local notification from new-java-worktree.sh. Never starts an owner.
import { lstat, readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const runtime = process.env.CODEX_JAVA_LSP_RUNTIME_DIR
  || path.join(homedir(), "Library/Application Support/codex-java-lsp-ilv2");

async function privateFile(file) {
  const info = await lstat(file);
  if (info.isFile() && info.uid === process.getuid() && (info.mode & 0o077) === 0) return readFile(file, "utf8");
}

async function cacheBase() {
  const explicit = process.env.JAVA_LSP_CACHE_BASE || process.env.JAVA_LSP_CACHE_ROOT;
  if (explicit) return explicit;
  // Read only the installer's absolute %q assignment. Never evaluate a state file in the invoking shell.
  const state = await privateFile(path.join(runtime, "state/daemon.env")).catch(() => undefined);
  if (!state) return process.env.CODEX_JAVA_LSP_RUNTIME_DIR ? undefined : path.join(homedir(), "Library/Caches/codex-java-lsp-ilv2");
  return /^JAVA_LSP_CACHE_BASE=(\/.*)$/m.exec(state)?.[1].replace(/\\(.)/g, "$1");
}

export async function worktreeNotice(root, identity) {
  // An installed wrapper uses its own release. A source checkout can use the current managed build.
  const module = await realpath(path.resolve(import.meta.dirname, "../dist/worktree-prewarm.js"))
    .catch(() => path.join(runtime, "current/dist/worktree-prewarm.js"));
  const api = await import(pathToFileURL(module).href);
  return api.worktreeNotice(root, identity);
}

export async function worktreeEndpoint() {
  const base = await cacheBase();
  if (!base || !path.isAbsolute(base)) return false;
  const raw = await privateFile(path.join(base, "owner-endpoint.json"));
  if (!raw) return false;
  const { url, worktreeToken } = JSON.parse(raw);
  if (typeof worktreeToken !== "string" || !/^[a-f0-9]{64}$/.test(worktreeToken)
    || typeof url !== "string" || !/^http:\/\/127\.0\.0\.1:[0-9]+\/mcp$/.test(url)) return false;
  return { url, worktreeToken };
}

const trace = message => {
  if (process.env.JAVA_LSP_WORKTREE_TRACE === "1") console.error("[java-worktree] " + message);
};

export async function notifyWorktree(root, identity) {
  if (!root || !path.isAbsolute(root)) {
    trace("notify-failed: invalid-root");
    return false;
  }
  const endpoint = await worktreeEndpoint();
  if (!endpoint) {
    trace("notify-failed: owner-endpoint-unavailable");
    return false;
  }
  const { url, worktreeToken } = endpoint;
  const notice = await worktreeNotice(root, identity);
  if (!notice) {
    trace("notify-failed: ineligible-worktree");
    return false;
  }
  const response = await fetch(new URL("/internal/worktree-ready", url), {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(3000),
    headers: { "content-type": "application/json", authorization: "Bearer " + worktreeToken },
    body: JSON.stringify(notice)
  });
  await response.body?.cancel();
  if (response.status !== 202) {
    trace("notify-failed: status-" + response.status);
    return false;
  }
  return true;
}

if (process.argv[1] && process.argv[3] && import.meta.filename === path.resolve(process.argv[1])) {
  // Give an immediate query first use of the checkout before loading the index modules and probing Git.
  // This one-shot timer belongs only to the detached CLI. The owner and Git never wait for it.
  const foregroundGraceMs = 250;
  setTimeout(() => {
    void notifyWorktree(process.argv[2], process.argv[3]).catch(error => {
      trace("notify-failed: " + (error?.code ?? error?.message ?? String(error)));
      return false;
    });
  }, foregroundGraceMs);
}
