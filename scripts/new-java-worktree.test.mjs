import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { copyFile, mkdir, mkdtemp, open, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

const exec = promisify(execFile);

async function fixture(t) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "java-worktree-caller-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cwd = path.join(root, "原仓");
  const bin = path.join(root, "bin");
  const scripts = path.join(root, "调用脚本");
  await Promise.all([mkdir(cwd), mkdir(bin), mkdir(scripts)]);
  const script = path.join(scripts, "new-java-worktree.sh");
  const gitLog = path.join(root, "git-arguments");
  const notification = path.join(root, "notification.json");
  await copyFile(new URL("./new-java-worktree.sh", import.meta.url), script);
  await writeFile(path.join(bin, "git"), `#!/bin/bash
if [[ "$*" == 'twig new --help' ]]; then
  [[ "$TWIG_AVAILABLE" == 1 ]] || exit 127
  printf '%s\n' 'Usage: git twig new [options] <path> [<commit>]' "$TWIG_OPTIONS"
  exit 0
fi
printf '%s\\0' "$@" >> "$GIT_ARGUMENTS"
if [[ "$REQUIRE_OUTER_NOTIFY" == 1 && "$JAVA_LSP_WORKTREE_PREWARM" != 0 ]]; then exit 42; fi
if [[ "$GIT_CREATE_STATUS" != 0 ]]; then
  printf '%s\n' 'creation failed' >&2
  exit "$GIT_CREATE_STATUS"
fi
shift 2
while [[ "$1" == -* ]]; do
  case "$1" in
    --) shift; break ;;
    -b|-B|--reason) shift 2 ;;
    *) shift ;;
  esac
done
mkdir -- "$1" || exit
printf '%s\n' 'created'
`, { mode: 0o755 });
  await writeFile(path.join(scripts, "notify-java-worktree.mjs"), `
import { appendFile, open, stat, writeFile } from 'node:fs/promises';
const root = await stat(process.argv[2], { bigint: true });
if (process.argv[3] !== root.dev + ':' + root.ino) throw new Error('wrong checkout identity');
console.log('private output');
console.error('private error');
await appendFile(process.env.NOTIFICATION_LOG, JSON.stringify([process.argv[2]]) + '\\n');
if (process.env.NOTIFICATION_GATE) {
  const gate = await open(process.env.NOTIFICATION_GATE, 'r');
  try {
    await gate.read(Buffer.alloc(1));
  } finally {
    await gate.close();
  }
  await writeFile(process.env.NOTIFICATION_DONE, 'done\\n');
}
process.exitCode = Number(process.env.NOTIFICATION_STATUS ?? 0);
`);
  const env = {
    PATH: [bin, path.dirname(process.execPath), "/usr/bin", "/bin"].join(path.delimiter),
    HOME: root,
    GIT_ARGUMENTS: gitLog,
    GIT_CREATE_STATUS: "0",
    TWIG_AVAILABLE: "1",
    TWIG_OPTIONS: "  -b <branch>\n  -B <branch>\n  -d, --detach\n  --[no-]track\n  -f, --force\n  --no-checkout\n  --lock\n  --reason <text>",
    NOTIFICATION_LOG: notification,
  };
  const options = { cwd, timeout: 10000 };
  return {
    root,
    run(args, overrides = {}) {
      // Reap the notifier before inspecting its log, including cases where no launch is expected.
      return exec("/bin/bash", ["-c", 'script=$1; shift; . "$script" "$@"; result=$?; wait; exit "$result"', "test", script, ...args],
        { ...options, env: { ...env, ...overrides } });
    },
    runDirect(args, overrides = {}) {
      return exec(script, args, { ...options, env: { ...env, ...overrides } });
    },
    runCaller(args, { notify, ...overrides }) {
      // The caller retains its exact command and decides whether this operation checks out files.
      return exec("/bin/bash", ["-c", 'script=$1; should_notify=$2; destination=$3; shift 3; git "$@" || exit $?; if [[ "$should_notify" == 1 ]]; then . "$script" --notify "$destination"; wait; fi',
        "test", script, notify, args[0], ...args.slice(1)], { ...options, env: { ...env, ...overrides } });
    },
    gitArgs: async () => (await readFile(gitLog, "utf8")).split("\0").slice(0, -1),
    notifications: async () => (await readFile(notification, "utf8")).trimEnd().split("\n").map(line => JSON.parse(line)),
  };
}

test("passes a branch and Chinese path to Twig and launches one absolute-root notification", async t => {
  const f = await fixture(t);
  const destination = "../分支 工作区";
  const result = await f.run(["-b", "feature/check", destination, "HEAD~1"], { REQUIRE_OUTER_NOTIFY: "1" });
  assert.equal(result.stdout, "created\n");
  assert.equal(result.stderr, "");
  assert.deepEqual(await f.gitArgs(), ["twig", "new", "-b", "feature/check", destination, "HEAD~1"]);
  assert.deepEqual(await f.notifications(), [[path.join(f.root, "分支 工作区")]]);
});

for (const options of [
  ["--track", "-b", "feature/track", "-f"],
  ["--no-track", "-b", "feature/no-track", "--force"],
  ["-B", "feature/reset", "--lock", "--reason", "-中文\n锁原因"],
  ["-d", "--lock", "--reason=保留 空格"],
]) {
  test(`preserves Twig options and the explicit target after -- (${options[0]})`, async t => {
    const f = await fixture(t);
    const args = [...options, "--", "-工作区\n", "HEAD~1"];
    const result = await f.run(args);
    assert.equal(result.stdout, "created\n");
    assert.equal(result.stderr, "");
    assert.deepEqual(await f.gitArgs(), ["twig", "new", ...args]);
    assert.deepEqual(await f.notifications(), [[path.join(f.root, "原仓", "-工作区\n")]]);
  });
}

test("falls back before creating when Twig has lock but lacks reason support", async t => {
  const f = await fixture(t);
  const destination = path.join(f.root, "locked");
  const args = ["--lock", "--reason", "review - only", "--", destination, "HEAD"];
  await f.run(args, { TWIG_OPTIONS: "  --lock" });
  assert.deepEqual(await f.gitArgs(), ["worktree", "add", ...args]);
  assert.deepEqual(await f.notifications(), [[destination]]);
});

for (const [scenario, overrides] of [
  ["Twig is absent", { TWIG_AVAILABLE: "0" }],
  ["Twig help has no detached support", { TWIG_OPTIONS: "  -b <branch>" }],
]) {
  test(`uses native Git once and notifies when ${scenario}`, async t => {
    const f = await fixture(t);
    const destination = path.join(f.root, "detached");
    await f.run(["--detach", destination, "HEAD"], overrides);
    assert.deepEqual(await f.gitArgs(), ["worktree", "add", "--detach", destination, "HEAD"]);
    assert.deepEqual(await f.notifications(), [[destination]]);
  });
}

for (const [method, overrides] of [
  [["twig", "new"], {}],
  [["worktree", "add"], { TWIG_AVAILABLE: "0" }],
]) {
  test(`preserves a failed ${method.join(" ")} exit and makes no second attempt`, async t => {
    const f = await fixture(t);
    const destination = path.join(f.root, "failed");
    await assert.rejects(f.run([destination], { ...overrides, GIT_CREATE_STATUS: "42" }), error => {
      assert.equal(error.code, 42);
      assert.equal(error.stderr, "creation failed\n");
      return true;
    });
    assert.deepEqual(await f.gitArgs(), [...method, destination]);
    await assert.rejects(f.notifications(), { code: "ENOENT" });
  });
}

test("rejects missing or conflicting arguments before calling Git", async t => {
  const f = await fixture(t);
  for (const args of [[], [""], ["-b"], ["-b", "topic"], ["-B", "topic"], ["--reason"],
    ["--detach", "-b", "topic", "target"], ["a", "b", "c"], ["--notify"], ["--notify", "a", "b"]]) {
    await assert.rejects(f.run(args), { code: 2 });
  }
  await assert.rejects(f.gitArgs(), { code: "ENOENT" });
  await assert.rejects(f.notifications(), { code: "ENOENT" });
});

test("joins a caller's already assembled command through an explicit success notification", async t => {
  const f = await fixture(t);
  const args = ["twig", "new", "--option-from-caller", "--", "../外部 工作区", "HEAD"];
  const result = await f.runCaller(["../外部 工作区", ...args], { notify: "1" });
  assert.equal(result.stdout, "created\n");
  assert.equal(result.stderr, "");
  assert.deepEqual(await f.gitArgs(), args);
  assert.deepEqual(await f.notifications(), [[path.join(f.root, "外部 工作区")]]);
});

test("caller notification respects command failure, no checkout, and opt-out", async t => {
  const f = await fixture(t);
  await assert.rejects(f.runCaller(["failed", "twig", "new", "failed"], { notify: "1", GIT_CREATE_STATUS: "42" }), { code: 42 });
  await f.runCaller(["registered", "twig", "new", "--no-checkout", "registered"], { notify: "0" });
  await f.runCaller(["disabled", "twig", "new", "disabled"], { notify: "1", JAVA_LSP_WORKTREE_PREWARM: "0" });
  assert.deepEqual(await f.gitArgs(), ["twig", "new", "failed", "twig", "new", "--no-checkout", "registered", "twig", "new", "disabled"]);
  await assert.rejects(f.notifications(), { code: "ENOENT" });
});

test("skips notification for a registration-only worktree and with prewarming disabled", async t => {
  const f = await fixture(t);
  await f.run(["--no-checkout", "registered"]);
  await f.run(["checked-out"], { JAVA_LSP_WORKTREE_PREWARM: "0" });
  assert.deepEqual(await f.gitArgs(), ["twig", "new", "--no-checkout", "registered", "twig", "new", "checked-out"]);
  await assert.rejects(f.notifications(), { code: "ENOENT" });
});

test("returns and closes foreground I/O while a failing notifier is still blocked", async t => {
  const f = await fixture(t);
  const gate = path.join(f.root, "gate");
  const done = path.join(f.root, "done");
  await exec("mkfifo", [gate, done]);
  const release = await open(gate, constants.O_RDWR);
  const destination = path.join(f.root, "background");
  try {
    const result = await f.runDirect([destination], {
      NOTIFICATION_GATE: gate,
      NOTIFICATION_DONE: done,
      NOTIFICATION_STATUS: "31",
    });
    assert.equal(result.stdout, "created\n");
    assert.equal(result.stderr, "");
  } finally {
    try {
      await release.write("1");
      await exec("/bin/bash", ["-c", 'read -r line < "$1" && [[ "$line" == done ]]', "test", done], { timeout: 10000 });
    } finally {
      await release.close();
    }
  }
  assert.deepEqual(await f.notifications(), [[destination]]);
});

test("returns and closes piped foreground I/O with JAVA_LSP_WORKTREE_TRACE=1 while notifier is blocked", async t => {
  const f = await fixture(t);
  const gate = path.join(f.root, "gate-trace");
  const done = path.join(f.root, "done-trace");
  await exec("mkfifo", [gate, done]);
  const release = await open(gate, constants.O_RDWR);
  const destination = path.join(f.root, "background-trace");
  try {
    const result = await f.runDirect([destination], {
      JAVA_LSP_WORKTREE_TRACE: "1",
      NOTIFICATION_GATE: gate,
      NOTIFICATION_DONE: done,
      NOTIFICATION_STATUS: "31",
    });
    assert.equal(result.stdout, "created\n");
    assert.match(result.stderr, /\[java-worktree\] managed-skipped:/);
  } finally {
    try {
      await release.write("1");
      await exec("/bin/bash", ["-c", 'read -r line < "$1" && [[ "$line" == done ]]', "test", done], { timeout: 10000 });
    } finally {
      await release.close();
    }
  }
  assert.deepEqual(await f.notifications(), [[destination]]);
});

test("traces managed-skipped and managed fallback reasons when JAVA_LSP_WORKTREE_TRACE=1", async t => {
  const f = await fixture(t);
  const skipped = await f.run(["-b", "skip-branch", path.join(f.root, "skipped"), "HEAD"], {
    JAVA_LSP_WORKTREE_TRACE: "1",
    JAVA_LSP_WORKTREE_INHERIT: "0"
  });
  assert.equal(skipped.stdout, "created\n");
  assert.match(skipped.stderr, /\[java-worktree\] managed-skipped: inherit-disabled/);

  const managedHelper = path.join(f.root, "调用脚本", "managed-java-worktree.mjs");
  const fakeSwVers = path.join(f.root, "bin", "sw_vers");
  await writeFile(fakeSwVers, "#!/bin/bash\nexit 0\n", { mode: 0o755 });
  await writeFile(managedHelper, `
if (process.env.JAVA_LSP_WORKTREE_TRACE === "1") console.error("[java-worktree] no-verified-base");
console.log("fallback");
`);
  const fallback = await f.run(["-b", "fb-branch", path.join(f.root, "fallback-target"), "HEAD"], {
    JAVA_LSP_WORKTREE_TRACE: "1",
    JAVA_LSP_ISOLATED_VALIDATION: "1",
    JAVA_LSP_TEST_SW_VERS: fakeSwVers
  });
  assert.equal(fallback.stdout, "created\n");
  assert.match(fallback.stderr, /\[java-worktree\] no-verified-base/);
  assert.match(fallback.stderr, /\[java-worktree\] fallback: using git twig new/);
});

test("notify-java-worktree.mjs traces failure reasons to stderr when JAVA_LSP_WORKTREE_TRACE=1", async t => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "java-worktree-notify-trace-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const notifier = path.join(import.meta.dirname, "notify-java-worktree.mjs");
  const cacheDir = path.join(root, "empty-cache");
  await mkdir(cacheDir);
  const target = path.join(root, "worktree");
  await mkdir(target);

  const missingEndpoint = await exec(process.execPath, [notifier, target, "1:1"], {
    env: {
      PATH: process.env.PATH,
      HOME: root,
      JAVA_LSP_CACHE_BASE: cacheDir,
      JAVA_LSP_WORKTREE_TRACE: "1"
    },
    timeout: 10000
  });
  assert.equal(missingEndpoint.stdout, "");
  assert.match(missingEndpoint.stderr, /\[java-worktree\] notify-failed: ENOENT/);

  const invalidEndpointFile = path.join(cacheDir, "owner-endpoint.json");
  await writeFile(invalidEndpointFile, JSON.stringify({ url: "not-a-url", worktreeToken: "short" }), { mode: 0o600 });
  const invalidEndpoint = await exec(process.execPath, [notifier, target, "1:1"], {
    env: {
      PATH: process.env.PATH,
      HOME: root,
      JAVA_LSP_CACHE_BASE: cacheDir,
      JAVA_LSP_WORKTREE_TRACE: "1"
    },
    timeout: 10000
  });
  assert.equal(invalidEndpoint.stdout, "");
  assert.match(invalidEndpoint.stderr, /\[java-worktree\] notify-failed: owner-endpoint-unavailable/);
});
