// Called by the wrapper or directly by Git Twig. "fallback" on stdout is a pre-registration decision.
// After registration, preserve the Git exit status and the worktree even if handover fails.
import { spawnSync } from "node:child_process";
import { link, lstat, mkdtemp, readFile, realpath, rename, rm, rmdir, unlink } from "node:fs/promises";
import path from "node:path";
import { worktreeEndpoint } from "./notify-java-worktree.mjs";

const binary = process.env.JAVA_LSP_ISOLATED_VALIDATION === "1" && process.env.JAVA_LSP_TEST_NATIVE_BIN
  ? process.env.JAVA_LSP_TEST_NATIVE_BIN
  : path.resolve(import.meta.dirname, "../dist/native/ilv2-mac");
const [creator, ...args] = process.argv.slice(2);
const trace = reason => {
  if (process.env.JAVA_LSP_WORKTREE_TRACE === "1") console.error("[java-worktree] " + reason);
};
const fallback = reason => {
  trace(reason);
  return undefined;
};
const postRegistrationMessages = {
  "checkout-changed":
    "The registered worktree HEAD or Git checkout policy changed during staging.",
  "unexpected-registration":
    "Git registered the worktree outside the expected repository worktrees directory.",
  "checkout-exchange-failed":
    "Failed to swap the staged APFS clone into the registered worktree directory.",
  "tree-or-destination-changed":
    "The staged worktree tree, HEAD, or destination path changed before final move.",
  "destination-occupied":
    "The target destination path already exists, so the staged worktree was not moved over it.",
  "destination-identity-changed":
    "The moved worktree no longer matches the expected checkout identity or Git worktree registration."
};
async function absent(file) {
  try { await lstat(file); return false; } catch (error) {
    if (error.code === "ENOENT") return true;
    throw error;
  }
}
async function request(endpoint, data, timeout) {
  const response = await fetch(new URL("/internal/worktree-checkout", endpoint.url), {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(timeout),
    headers: { "content-type": "application/json", authorization: "Bearer " + endpoint.worktreeToken },
    body: JSON.stringify(data)
  });
  if (!response.ok) { await response.body?.cancel(); throw new Error("owner-unavailable"); }
  return response.json();
}
function git(cwd, argv) {
  const child = spawnSync("git", argv, { cwd, stdio: [0, 2, 2] });
  if (child.status !== 0) throw Object.assign(new Error("git-failed"), { status: child.status ?? 1 });
}

async function prepare() {
  const flags = args[0] === "-b" ? 2 : ["--detach", "-d"].includes(args[0]) ? 1 : 0;
  if (!flags || !["twig", "worktree", "twig-v1"].includes(creator)) return fallback("unsupported-arguments");
  const position = flags + Number(args[flags] === "--");
  const destination = args[position], ref = args[position + 1] ?? "HEAD";
  if (!destination || destination.startsWith("-") || args.length > position + 2 ||
      !/^[\p{L}\p{N}_./-]+$/u.test(ref) || ref.startsWith("-") || /[\r\n]/.test(destination)) {
    return fallback("invalid-destination-or-ref");
  }
  const endpoint = await worktreeEndpoint();
  if (!endpoint) return fallback("owner-endpoint-unavailable");
  const [{ checkoutPolicy, gitRead }, { resolveWorktreeIdentity }, { worktreeNotice }] = await Promise.all([
    import("../dist/worktree-checkout.js"), import("../dist/worktree-identity.js"), import("../dist/worktree-prewarm.js")
  ]);
  const source = process.cwd();
  const identity = await resolveWorktreeIdentity(source);
  if (!identity.gitCommonDir || identity.gitTopLevel !== source || identity.isLinkedWorktree) {
    return fallback("not-primary-worktree");
  }
  const target = path.resolve(destination);
  const parent = path.dirname(target);
  if (await realpath(parent) !== parent || !await absent(target) ||
      (await lstat(parent)).dev !== (await lstat(source)).dev || target.startsWith(source + "/")) {
    return fallback("ineligible-target-path");
  }
  const probe = spawnSync(binary, ["capability", parent], { timeout: 3000, encoding: "utf8" });
  if (probe.status !== 0) return fallback("native-capability-probe-failed");
  const capability = JSON.parse(probe.stdout);
  if (capability.apfs !== true || capability.exchangeCheckout !== true) return fallback("unsupported-filesystem");
  const [commit, policy] = await Promise.all([
    gitRead(source, "rev-parse", "--verify", "--end-of-options", ref + "^{commit}"),
    checkoutPolicy(source, identity.gitCommonDir)
  ]);
  const result = await request(endpoint, { operation: "prepare", familyHash: identity.familyHash, commit, policy }, 30000);
  if (!result.accepted) return fallback(result.reason ?? "daemon-declined");
  const { ticket, directory, tree } = result;
  if (Number.isInteger(result.checked)) trace("twig checked=" + result.checked);
  if (!/^[a-f0-9]{64}$/.test(ticket) || !/^[a-f0-9]{40}$/.test(tree) || !path.isAbsolute(directory) ||
      !/^checkout-stage-[A-Za-z0-9]{6}$/.test(path.basename(directory))) {
    return fallback("invalid-prepare-response");
  }
  return { endpoint, ticket, directory, tree, commit, source, target, parent, ref, policy, common: identity.gitCommonDir,
    flags: args.slice(0, flags), gitRead, checkoutPolicy, worktreeNotice };
}

async function publish(plan, stage, registration) {
  const { source, target, common, gitRead, checkoutPolicy, policy, commit, tree } = plan;
  const clone = path.join(stage, "checkout");
  const stagedIndex = path.join(stage, "index");
  const [head, actualPolicy, gitDir] = await Promise.all([
    gitRead(registration, "rev-parse", "HEAD"), checkoutPolicy(registration, common),
    gitRead(registration, "rev-parse", "--absolute-git-dir")
  ]);
  if (head !== commit || actualPolicy !== policy) throw new Error("checkout-changed");
  if (path.dirname(gitDir) !== path.join(common, "worktrees") || await realpath(gitDir) !== gitDir) {
    throw new Error("unexpected-registration");
  }
  const index = path.join(gitDir, "index");
  const lock = index + ".lock";
  await link(stagedIndex, lock);
  try { await link(lock, index); } finally { await unlink(lock); }
  await unlink(stagedIndex);
  // Preserve the cloned root inode and all descendant ctimes. Git owns both registration and move.
  const marker = path.join(clone, ".git");
  await link(path.join(registration, ".git"), marker);
  const swap = spawnSync(binary, ["exchange-checkout", clone, registration], { timeout: 3000 });
  if (swap.status !== 0) throw new Error("checkout-exchange-failed");
  await unlink(marker);
  await rmdir(clone);
  git(registration, ["update-index", "--refresh", "--force-write-index"]);
  if (await gitRead(registration, "write-tree") !== tree || await gitRead(registration, "rev-parse", "HEAD") !== commit ||
      !await absent(target)) throw new Error("tree-or-destination-changed");
  const identity = await lstat(registration, { bigint: true });
  const expected = identity.dev + ":" + identity.ino;
  const notice = await plan.worktreeNotice(registration, expected, true);
  const guard = notice && await request(plan.endpoint, { operation: "arm", ticket: plan.ticket, notice }, 3000)
    .catch(() => undefined);
  // Git treats an existing destination as a parent. Never report a competing checkout as ours.
  if (!await absent(target)) throw new Error("destination-occupied");
  git(source, ["worktree", "move", "--", registration, target]);
  const final = await plan.worktreeNotice(target, expected, true).catch(() => undefined);
  if (!final || final.slot !== path.basename(gitDir)) {
    const pointer = await readFile(path.join(gitDir, "gitdir"), "utf8").catch(() => "");
    throw Object.assign(new Error("destination-identity-changed"), {
      registeredAt: pointer ? path.dirname(path.resolve(gitDir, pointer.trimEnd())) : gitDir
    });
  }
  return guard?.accepted ? final : undefined;
}

async function main() {
  let plan, scratch, stage, registration, attempted = false, registered = false, published = false, consumed = false;
  try {
    plan = await prepare();
    if (!plan) return console.log("fallback");
    const { directory, source, target, parent, ref, flags, gitRead, common, policy, checkoutPolicy } = plan;
    scratch = await mkdtemp(path.join(parent, ".java-worktree-"));
    registration = path.join(scratch, path.basename(target));
    stage = await mkdtemp(path.join(scratch, ".stage-"));
    await rename(path.join(directory, "checkout"), path.join(stage, "checkout"));
    await rename(path.join(directory, "index"), path.join(stage, "index"));
    const [head, actualPolicy] = await Promise.all([
      gitRead(source, "rev-parse", "--verify", "--end-of-options", ref + "^{commit}"), checkoutPolicy(source, common)
    ]);
    if (head !== plan.commit || actualPolicy !== policy || !await absent(target)) throw new Error("preflight-changed");
    const command = creator === "twig" ? ["twig", "new"] : ["worktree", "add"];
    // Twig defers terminal signals during publication. Check for cancellation
    // immediately before handing registration to Git. EOF means no consent.
    if (creator === "twig-v1") {
      process.stdout.write("register\n");
      let answer = "";
      for await (const chunk of process.stdin) answer += chunk;
      if (answer !== "proceed\n") {
        process.exitCode = 1;
        return;
      }
    }
    attempted = true;
    git(source, [...command, "--no-checkout", ...flags, registration, ref]);
    registered = true;
    const notice = await publish(plan, stage, registration);
    published = true;
    if (!notice) throw new Error("guard-unavailable");
    const reply = await request(plan.endpoint, { operation: "claim", ticket: plan.ticket, notice }, 5000);
    consumed = true;
    trace(reply.reason);
    if (!reply.accepted) console.error("[java-worktree] checkout complete, full verification required (" + reply.reason + ")");
  } catch (error) {
    if (!attempted) {
      trace(error.code ?? error.message);
      console.log("fallback");
    } else if (!published) {
      if (registered) {
        const location = error.registeredAt ?? registration;
        const reason = error.message || "unknown-error";
        const detail = postRegistrationMessages[reason] ?? "Managed worktree publication stopped after Git registration.";
        const quotedLocation = `'${String(location).replaceAll("'", "'\\''")}'`;
        console.error(`[java-worktree] creation stopped at ${location} (${reason}): ${detail}`);
        console.error("[java-worktree] inspect registered worktrees with: git worktree list --porcelain");
        console.error(`[java-worktree] if still registered, remove it with: git worktree remove --force -- ${quotedLocation}`);
      }
      process.exitCode = error.status ?? 1;
    } else {
      console.error("[java-worktree] checkout complete, owner handover unavailable");
    }
  } finally {
    if (plan && !consumed) await request(plan.endpoint, { operation: "abandon", ticket: plan.ticket }, 1000).catch(() => undefined);
    if (stage && !registered) {
      // Git may have left a registration even on failure. Only retire the private staging directory.
      await rm(stage, { recursive: true, force: true });
    }
    if (stage) await rmdir(stage).catch(() => undefined);
    if (scratch) await rmdir(scratch).catch(() => undefined);
  }
}

await main();
