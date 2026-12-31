import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { chmod, mkdtemp, mkdir, readFile, realpath, readlink, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createServer } from "node:net";
import test from "node:test";
import { renderLaunchAgent } from "./render-launch-agent-plist.mjs";
import { sha256 } from "./ilv2-mac-contracts.mjs";

const projectRoot = path.resolve(import.meta.dirname, "..");

test("LaunchAgent renderer escapes absolute paths and daemon environment values", () => {
  const template = `__LABEL__|__RUNNER__|__RUNTIME_DIR__|__LOG_DIR__|__ENVIRONMENT_ENTRIES__|__CACHE_ROOT__|__SERVER_ENTRY__`;
  const rendered = renderLaunchAgent(template, {
    label: "com.lky.codex-java-lsp-mcp",
    runner: "/Users/example/Library/Application Support/codex & java/run-daemon.sh",
    runtimeDir: "/Users/example/Library/Application Support/codex & java",
    logDir: "/Users/example/Library/Logs/codex & java",
    cacheRoot: "/cache", serverEntry: "/release/dist/http-server.js",
    environment: new Map([
      ["JAVA_LSP_HTTP_PORT", "38456"],
      ["JAVA_LSP_PROJECTS_JSON", "/config/a&b.json"]
    ])
  });
  assert.equal(rendered.includes("__"), false);
  assert.match(rendered, /codex &amp; java/);
  assert.match(rendered, /a&amp;b/);
  assert.match(rendered, /<key>JAVA_LSP_HTTP_PORT<\/key>/);
  assert.throws(() => renderLaunchAgent(template, {
    label: "bad\nlabel",
    runner: "/runner",
    runtimeDir: "/runtime",
    logDir: "/logs",
    cacheRoot: "/cache", serverEntry: "/release/dist/http-server.js",
    environment: {}
  }), /Invalid LaunchAgent label/);
});

test("LaunchAgent launches the fixed native owner with immutable entry and recovery settings", () => {
  const template = readFileSync(path.join(projectRoot, "macos/com.lky.codex-java-lsp-mcp.plist.template"), "utf8");
  assert.match(template, /<key>Program<\/key>\s*<string>__RUNNER__<\/string>/);
  assert.match(template, /<string>owner<\/string>/);
  assert.match(template, /<key>ThrottleInterval<\/key>\s*<integer>1<\/integer>/);
  assert.match(template, /<key>AbandonProcessGroup<\/key>\s*<false\/>/);
});

test("stable daemon runner enters the native owner with canonical cache and immutable release", async t => {
  const fixture = await realpath(await mkdtemp(path.join(tmpdir(), "codex-java-lsp-runner-")));
  t.after(() => rm(fixture, { recursive: true, force: true }));
  const release = path.join(fixture, "releases", "one");
  await mkdir(path.join(release, "dist"), { recursive: true });
  await mkdir(path.join(fixture, "launcher/dist/native"), { recursive: true });
  await mkdir(path.join(fixture, "state"));
  await writeFile(path.join(fixture, "state/daemon.env"), `JAVA_LSP_CACHE_BASE=${shellValue(fixture + "/cache")}\nJAVA_LSP_CACHE_ROOT=${shellValue(fixture + "/cache")}\nJAVA_LSP_SERVICE_STATE_ROOT=${shellValue(fixture + "/state")}\n`);
  await writeFile(path.join(release, "dist/http-server.js"), "// fixture\n");
  await symlink("releases/one", path.join(fixture, "current"));
  const capture = path.join(fixture, "arguments.txt");
  const native = path.join(fixture, "launcher/dist/native/ilv2-mac");
  await writeFile(native, `#!/bin/bash\nprintf '%s\\n' "$@" > "${capture}"\n`);
  await chmod(native, 0o755);
  await writeFile(path.join(fixture, "run-daemon.sh"), await readFile(path.join(projectRoot, "run-daemon.sh")));
  await chmod(path.join(fixture, "run-daemon.sh"), 0o755);
  await run(path.join(fixture, "run-daemon.sh"), [], { JAVA_LSP_HTTP_PORT: "6553" });
  assert.deepEqual((await readFile(capture, "utf8")).trim().split("\n"), ["owner", fixture + "/cache", release + "/dist/http-server.js"]);
});

test("stable hook runner resolves only the current immutable release", async t => {
  const fixture = await mkdtemp(path.join(tmpdir(), "codex-java-lsp-hook-runner-"));
  t.after(() => rm(fixture, { recursive: true, force: true }));
  const release = path.join(fixture, "releases", "one");
  await mkdir(path.join(release, "dist", "hooks"), { recursive: true });
  await writeFile(path.join(release, "dist", "hooks", "hook-gate.js"), "// fixture\n");
  await symlink("releases/one", path.join(fixture, "current"));
  const capture = path.join(fixture, "node-argument.txt");
  const fakeNode = path.join(fixture, "fake-node.sh");
  await writeFile(fakeNode, `#!/usr/bin/env bash\nprintf '%s' "$1" > "${capture}"\n`);
  await chmod(fakeNode, 0o755);
  await writeFile(path.join(fixture, "run-hook-gate.sh"), await readFile(path.join(projectRoot, "run-hook-gate.sh"), "utf8"));
  await chmod(path.join(fixture, "run-hook-gate.sh"), 0o755);
  await run(path.join(fixture, "run-hook-gate.sh"), [], { NODE_BIN: fakeNode });
  assert.equal(await readFile(capture, "utf8"), path.join(fixture, "current", "dist", "hooks", "hook-gate.js"));
});

test("hook installer configures the stable release-following hook runner", () => {
  const installer = readFileSync(path.join(projectRoot, "install-hook.sh"), "utf8");
  assert.match(installer, /hook="\$runtime_dir\/run-hook-gate\.sh"/);
  assert.match(installer, /command="\$quoted_hook"/);
  assert.doesNotMatch(installer, /dist\/hooks\/hook-gate\.js/);
});

test("runtime installer atomically manages stable hook and alias entrypoints", () => {
  const installer = readFileSync(path.join(projectRoot, "install-runtime.sh"), "utf8");
  for (const artifact of ["run-hook-gate.sh", "install-hook.sh", "register-alias.sh"]) {
    const escaped = artifact.replaceAll(".", "\\.");
    assert.match(installer, new RegExp(`\\$RUNTIME_DIR/${escaped}`));
    assert.match(installer, new RegExp(`\\$RELEASE_DIR/${escaped}`));
    assert.match(installer, new RegExp(`\\$ROLLBACK_DIR/${escaped}\\.marker`));
  }
  assert.match(installer, /"CODEX_JAVA_LSP_RUNTIME_DIR=\$RUNTIME_DIR"/);
});

test("install-hook.sh self-locates in installed runtime, respects override, and prefers ILV2 from checkout", async t => {
  const fixture = await mkdtemp(path.join(tmpdir(), "codex-java-lsp-install-hook-"));
  t.after(() => rm(fixture, { recursive: true, force: true }));
  const installedDir = path.join(fixture, "Library", "Application Support", "codex-java-lsp-ilv2");
  await mkdir(installedDir, { recursive: true });
  const installedHook = path.join(installedDir, "install-hook.sh");
  await writeFile(installedHook, await readFile(path.join(projectRoot, "install-hook.sh"), "utf8"));
  await chmod(installedHook, 0o755);

  const parseCommand = (scriptPath, env) => {
    const output = execFileSync("/bin/bash", [scriptPath], { env, encoding: "utf8" });
    const parsed = JSON.parse(output);
    return parsed.hooks.UserPromptSubmit[0].hooks[0].command;
  };

  // 1. Invoked from installed runtime with CODEX_JAVA_LSP_RUNTIME_DIR unset -> self-locates.
  assert.equal(
    parseCommand(installedHook, { PATH: process.env.PATH, HOME: fixture }),
    `'${path.join(installedDir, "run-hook-gate.sh")}'`
  );

  // 2. Explicit CODEX_JAVA_LSP_RUNTIME_DIR overrides self-location.
  const customDir = path.join(fixture, "custom runtime");
  assert.equal(
    parseCommand(installedHook, { PATH: process.env.PATH, HOME: fixture, CODEX_JAVA_LSP_RUNTIME_DIR: customDir }),
    `'${path.join(customDir, "run-hook-gate.sh")}'`
  );

  // 3. Invoked from source checkout: prefers ILV2 when its state exists, falls back to legacy when only legacy exists.
  const checkoutHook = path.join(projectRoot, "install-hook.sh");
  const fakeHome = path.join(fixture, "home");
  const ilv2State = path.join(fakeHome, "Library", "Application Support", "codex-java-lsp-ilv2", "state");
  const legacyState = path.join(fakeHome, "Library", "Application Support", "codex-java-lsp-mcp", "state");
  await mkdir(legacyState, { recursive: true });
  await writeFile(path.join(legacyState, "daemon.env"), "# legacy\n");
  assert.equal(
    parseCommand(checkoutHook, { PATH: process.env.PATH, HOME: fakeHome }),
    `'${path.join(fakeHome, "Library", "Application Support", "codex-java-lsp-mcp", "run-hook-gate.sh")}'`
  );

  await mkdir(ilv2State, { recursive: true });
  await writeFile(path.join(ilv2State, "daemon.env"), "# ilv2\n");
  assert.equal(
    parseCommand(checkoutHook, { PATH: process.env.PATH, HOME: fakeHome }),
    `'${path.join(fakeHome, "Library", "Application Support", "codex-java-lsp-ilv2", "run-hook-gate.sh")}'`
  );

  // 4. Invoked from source checkout when neither runtime exists -> defaults to ILV2.
  const emptyHome = path.join(fixture, "empty-home");
  await mkdir(emptyHome, { recursive: true });
  assert.equal(
    parseCommand(checkoutHook, { PATH: process.env.PATH, HOME: emptyHome }),
    `'${path.join(emptyHome, "Library", "Application Support", "codex-java-lsp-ilv2", "run-hook-gate.sh")}'`
  );
});

for (const option of ["--repo-root", "--alias", "--runtime-dir"]) {
  test(`check-codex-mcp.sh rejects missing and empty ${option} before checking registration`, () => {
    for (const tail of [[], [""], ["--smoke"], ["-h"]]) {
      const result = spawnSync("/bin/bash", [path.join(projectRoot, "check-codex-mcp.sh"), option, ...tail], {
        env: { PATH: "/usr/bin:/bin", HOME: tmpdir() }, encoding: "utf8", timeout: 2000
      });
      assert.ifError(result.error);
      assert.equal(result.status, 2);
      assert.equal(result.stdout, "");
      assert.match(result.stderr, /^Usage:/);
    }
  });
}

test("check-codex-mcp.sh prints help and exits before checking registration", () => {
  for (const option of ["--help", "-h"]) {
    const result = spawnSync("/bin/bash", [path.join(projectRoot, "check-codex-mcp.sh"), option], {
      env: { PATH: "/usr/bin:/bin", HOME: tmpdir() }, encoding: "utf8", timeout: 2000
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0);
    assert.match(result.stdout, /^Usage:/);
    assert.equal(result.stderr, "");
  }
});

test("check-codex-mcp.sh auto-resolves ILV2 over legacy, supports --runtime-dir, and quotes the pin command", async t => {
  const fixture = await mkdtemp(path.join(tmpdir(), "codex-java-lsp-doctor-"));
  t.after(() => rm(fixture, { recursive: true, force: true }));
  const doctorScript = readFileSync(path.join(projectRoot, "check-codex-mcp.sh"), "utf8");
  const resolveFn = extractBashFunction(doctorScript, "resolve_runtime_dir");
  const quoteFn = extractBashFunction(doctorScript, "shell_quote");

  const runResolve = (homeDir, envExtra = {}, runtimeArg = "") =>
    execFileSync("/bin/bash", [
      "-c",
      `set -euo pipefail\nRUNTIME_DIR_ARG=${shellValue(runtimeArg)}\nRUNTIME_DIR=""\n${resolveFn}\nresolve_runtime_dir\nprintf '%s' "$RUNTIME_DIR"`,
    ], { env: { PATH: process.env.PATH, HOME: homeDir, ...envExtra }, encoding: "utf8" });

  const ilv2Dir = path.join(fixture, "Library", "Application Support", "codex-java-lsp-ilv2");
  const legacyDir = path.join(fixture, "Library", "Application Support", "codex-java-lsp-mcp");

  // Neither exists -> defaults to ILV2.
  assert.equal(runResolve(fixture), ilv2Dir);

  // Only legacy state exists -> falls back to legacy.
  await mkdir(path.join(legacyDir, "state"), { recursive: true });
  await writeFile(path.join(legacyDir, "state", "daemon.env"), "# legacy\n");
  assert.equal(runResolve(fixture), legacyDir);

  // Both exist -> prefers ILV2.
  await mkdir(path.join(ilv2Dir, "state"), { recursive: true });
  await writeFile(path.join(ilv2Dir, "state", "daemon.env"), "# ilv2\n");
  assert.equal(runResolve(fixture), ilv2Dir);

  // Env override wins over auto-detection; --runtime-dir wins over env override.
  assert.equal(runResolve(fixture, { CODEX_JAVA_LSP_RUNTIME_DIR: "/env/runtime" }), "/env/runtime");
  assert.equal(runResolve(fixture, { CODEX_JAVA_LSP_RUNTIME_DIR: "/env/runtime" }, "/flag/runtime"), "/flag/runtime");

  // shell_quote properly quotes paths with spaces and single quotes.
  const quoted = execFileSync("/bin/bash", [
    "-c",
    `set -euo pipefail\n${quoteFn}\nshell_quote "$1"`,
    "_",
    path.join(ilv2Dir, "register-alias.sh")
  ], { encoding: "utf8" });
  assert.equal(quoted, `'${path.join(ilv2Dir, "register-alias.sh")}'`);
  const customPath = "/安装/Bob's ilv2/daemonctl.sh";
  const customQuoted = execFileSync("/bin/bash", [
    "-c", `${quoteFn}\nshell_quote "$1"`, "_", customPath
  ], { encoding: "utf8" });
  assert.equal(execFileSync("/bin/bash", ["-c", `printf %s ${customQuoted}`], { encoding: "utf8" }), customPath);

  // End-to-end --fast execution against mocked macOS/Codex/ILV2 daemon environment.
  const binDir = path.join(fixture, "bin");
  await mkdir(binDir, { recursive: true });
  await mkdir(path.join(ilv2Dir, "current", "dist"), { recursive: true });
  await writeFile(path.join(ilv2Dir, "current", "dist", "http-server.js"), "// ok\n");
  await writeFile(path.join(ilv2Dir, "current", "dist", "build-stamp.json"), '{"gitSha":"abc1234"}\n');
  const plist = path.join(fixture, "com.lky.codex-java-lsp-ilv2.plist");
  await writeFile(plist, "<plist/>\n");
  await writeFile(path.join(ilv2Dir, "state", "daemon.env"), [
    `RUNTIME_DIR_FROM_STATE=${shellValue(ilv2Dir)}`,
    "LAUNCH_AGENT_LABEL=com.lky.codex-java-lsp-ilv2",
    `LAUNCH_AGENT_PLIST=${shellValue(plist)}`,
    "JAVA_LSP_HTTP_PORT=38456",
    "JAVA_LSP_HTTP_INSTANCE_ID=managed-ilv2-test",
  ].join("\n") + "\n");

  const writeMock = async (name, body) => {
    const file = path.join(binDir, name);
    await writeFile(file, `#!/usr/bin/env bash\n${body}\n`);
    await chmod(file, 0o755);
  };
  await writeMock("uname", 'echo Darwin');
  await writeMock("jdtls", 'echo >&2 "unexpected jdtls execution"; exit 1');
  await writeMock("java", 'echo >&2 "unexpected java execution"; exit 1');
  await writeMock("launchctl", 'exit 0');
  await writeMock("curl", 'printf \'{"status":"ok","instanceId":"managed-ilv2-test","buildSha":"abc1234"}\'');
  await writeMock("codex", 'printf \'{"transport":{"type":"streamable_http","url":"http://127.0.0.1:38456/mcp"}}\'');

  const fastOut = execFileSync("/bin/bash", [path.join(projectRoot, "check-codex-mcp.sh"), "--fast"], {
    env: {
      PATH: `${binDir}:${path.dirname(process.execPath)}:/usr/bin:/bin`,
      HOME: fixture,
    },
    encoding: "utf8",
  });
  assert.match(fastOut, new RegExp(`OK   runtime directory: ${escapeRegex(ilv2Dir)}`));
  assert.match(fastOut, /READY: codex-java-lsp checks passed/);
  assert.match(
    fastOut,
    new RegExp(`Managed daemon control: '${escapeRegex(path.join(ilv2Dir, "daemonctl.sh"))}' status`)
  );
  // Execute the printed daemon control command directly in bash to prove no word splitting.
  const controlMatch = fastOut.match(/^Managed daemon control: (.+)$/m);
  assert.ok(controlMatch);
  const fakeDaemonctl = path.join(ilv2Dir, "daemonctl.sh");
  await writeFile(fakeDaemonctl, '#!/usr/bin/env bash\nprintf "ran:%s" "$1"\n');
  await chmod(fakeDaemonctl, 0o755);
  assert.equal(execFileSync("/bin/bash", ["-c", controlMatch[1]], { encoding: "utf8" }), "ran:status");

  // Verify stdio mode emits quoted absolute register-alias.sh pin hint.
  const stdioCmd = path.join(ilv2Dir, "run.sh");
  await writeFile(stdioCmd, "#!/usr/bin/env bash\nexit 0\n");
  await chmod(stdioCmd, 0o755);
  await writeFile(path.join(ilv2Dir, "current", "dist", "server.js"), "// ok\n");
  await writeMock("codex", `printf '{"transport":{"type":"stdio","command":"%s"}}' ${shellValue(stdioCmd)}`);
  const stdioOut = execFileSync("/bin/bash", [path.join(projectRoot, "check-codex-mcp.sh"), "--fast"], {
    env: {
      PATH: `${binDir}:${path.dirname(process.execPath)}:/usr/bin:/bin`,
      HOME: fixture,
    },
    encoding: "utf8",
  });
  assert.match(
    stdioOut,
    new RegExp(`Pin a project for static warmup with: '${escapeRegex(path.join(ilv2Dir, "register-alias.sh"))}' --pin <id> <absolute-root>`)
  );
});

test("HTTP entrypoint remains executable through the stable current symlink", async t => {
  const fixture = await mkdtemp(path.join(tmpdir(), "codex-java-lsp-http-current-"));
  t.after(() => rm(fixture, { recursive: true, force: true }));
  const port = await unusedPort();
  await symlink(projectRoot, path.join(fixture, "release"));
  await symlink("release", path.join(fixture, "current"));
  const cache = path.join(fixture, "cache");
  const ownership = path.join(fixture, "ownership");
  const projects = path.join(fixture, "projects.json");
  await mkdir(cache);
  await mkdir(ownership);
  await writeFile(projects, '{"aliases":[]}\n');
  const child = spawn(process.execPath, [path.join(fixture, "current", "dist", "http-server.js")], {
    env: {
      ...process.env,
      JAVA_LSP_HTTP_PORT: String(port),
      JAVA_LSP_CACHE_BASE: cache,
      JAVA_LSP_OWNERSHIP_BASE: ownership,
      JAVA_LSP_PROJECTS_JSON: projects
    },
    stdio: "ignore"
  });
  t.after(() => child.kill("SIGTERM"));
  await waitForHttp(`http://127.0.0.1:${port}/readyz`);
  assert.equal((await fetch(`http://127.0.0.1:${port}/healthz`)).status, 200);
  child.kill("SIGTERM");
  await new Promise(resolve => child.once("exit", resolve));
});

test("installer refuses an existing pre-MAC-17 runtime without a verified owner bundle", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "codex-java-lsp-unverified-runtime-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const state = path.join(root, "state");
  await mkdir(state);
  await writeFile(path.join(state, "daemon.env"), "# pre-MAC-17 runtime\n");
  const installer = readFileSync(path.join(projectRoot, "install-runtime.sh"), "utf8");
  const start = installer.indexOf("assert_existing_managed_config_is_compatible() {");
  const end = installer.indexOf("\nbackup_file_for_rollback()", start);
  const check = installer.slice(start, end);
  await assert.rejects(run("bash", ["-c", `${check}\nassert_existing_managed_config_is_compatible`], {
    RUNTIME_DIR: root, STATE_DIR: state, CURRENT_LINK: path.join(root, "current"), HTTP_PORT: "6553", LAUNCH_AGENT_LABEL: "com.example.isolated", LAUNCH_AGENT_PLIST: path.join(root, "agent.plist")
  }), /Existing runtime has no verified MAC-17 owner bundle/);
  assert.equal(await readFile(path.join(state, "daemon.env"), "utf8"), "# pre-MAC-17 runtime\n");
});

test("installer refuses concurrent release changes and leaves the existing lock intact", async t => {
  const fixture = await mkdtemp(path.join(tmpdir(), "codex-java-lsp-installer-lock-"));
  t.after(() => rm(fixture, { recursive: true, force: true }));
  const runtime = path.join(fixture, "runtime");
  const lock = path.join(runtime, "state", "install.lock");
  await mkdir(lock, { recursive: true });
  await writeFile(path.join(lock, "owner"), "existing-installer\n");
  await assert.rejects(
    run(path.join(projectRoot, "install-runtime.sh"), [], {
      CODEX_JAVA_LSP_RUNTIME_DIR: runtime,
      CODEX_JAVA_LSP_LAUNCH_AGENTS_DIR: path.join(fixture, "LaunchAgents"),
      CODEX_JAVA_LSP_LOG_DIR: path.join(fixture, "logs"),
      JDTLS_BIN: "/nonexistent"
    }),
    /Another installer owns/
  );
  assert.equal(await readFile(path.join(lock, "owner"), "utf8"), "existing-installer\n");
});

test("installer release tests isolate cache, ownership, projects, and XDG state from the managed daemon", () => {
  const installer = readFileSync(path.join(projectRoot, "install-runtime.sh"), "utf8");
  assert.match(installer, /run_release_tests_in_isolated_environment\(\)/);
  assert.match(installer, /mktemp -d "\$\{TMPDIR:-\/tmp\}\/codex-java-lsp-install-test\.XXXXXX"/);
  assert.match(installer, /"JAVA_LSP_CACHE_BASE=\$test_cache"/);
  assert.match(installer, /"JAVA_LSP_OWNERSHIP_BASE=\$test_ownership"/);
  assert.match(installer, /"JAVA_LSP_PROJECTS_JSON=\$test_projects"/);
  assert.match(installer, /"XDG_CONFIG_HOME=\$INSTALL_TEST_ROOT\/config"/);
  assert.match(installer, /"CODEX_HOME=\$INSTALL_TEST_ROOT\/codex-home"/);
  assert.match(installer, /"HOME=\$INSTALL_TEST_ROOT\/home"/);
  assert.match(installer, /cd "\$SCRIPT_DIR"\n    exec env -u JAVA_LSP_TELEMETRY_DIR \\/);
  assert.match(installer, /cleanup_install_test_environment[\s\S]*release_install_lock/);
});

test("installer candidate smoke isolates its process state from the managed daemon", () => {
  const installer = readFileSync(path.join(projectRoot, "install-runtime.sh"), "utf8");
  assert.match(installer, /run_candidate_smoke\(\)/);
  assert.match(installer, /mktemp -d "\$\{TMPDIR:-\/tmp\}\/codex-java-lsp-candidate-test\.XXXXXX"/);
  assert.match(installer, /"JAVA_LSP_CACHE_BASE=\$candidate_cache"/);
  assert.match(installer, /"JAVA_LSP_OWNERSHIP_BASE=\$candidate_ownership"/);
  assert.match(installer, /"JAVA_LSP_PROJECTS_JSON=\$candidate_projects"/);
  assert.match(installer, /--repo-root "\$candidate_repo" --query StaticInstallSmoke/);
  assert.match(installer, /"XDG_CONFIG_HOME=\$CANDIDATE_TEST_ROOT\/config"/);
  assert.match(installer, /"CODEX_HOME=\$CANDIDATE_TEST_ROOT\/codex-home"/);
  assert.match(installer, /"HOME=\$CANDIDATE_TEST_ROOT\/home"/);
  assert.match(installer, /cleanup_candidate\n\s*cleanup_candidate_test_environment/);
});

test("installer binds the canonical owner cache and independent persistent service state", () => {
  const installer = readFileSync(path.join(projectRoot, "install-runtime.sh"), "utf8");
  assert.match(installer, /codex-java-lsp-ilv2/);
  assert.match(installer, /JAVA_LSP_CACHE_BASE="\$\(cd "\$JAVA_LSP_CACHE_BASE" && pwd -P\)"/);
  assert.match(installer, /"JAVA_LSP_CACHE_ROOT=\$JAVA_LSP_CACHE_BASE"/);
  assert.match(installer, /"JAVA_LSP_SERVICE_STATE_ROOT=\$STATE_DIR"/);
  assert.doesNotMatch(installer, /codex mcp|activate-http|copy_legacy_release_if_needed|verify_stdio_handoff/);
  assert.match(installer, /inherit_managed_environment/);
});

test("installer cleans sealed candidate and release-test caches without making symlink targets writable", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "codex-java-lsp-sealed-cleanup-"));
  const outside = path.join(root, "outside");
  const roots = ["candidate", "install"].map(name => path.join(root, name));
  const sealed = fixture => path.join(fixture, "cache/mac1/snapshots/sealed");
  t.after(async () => {
    for (const fixture of roots) await chmod(sealed(fixture), 0o755).catch(error => { if (error.code !== "ENOENT") throw error; });
    await chmod(outside, 0o755);
    await rm(root, { recursive: true, force: true });
  });
  await mkdir(outside);
  await writeFile(path.join(outside, "sentinel"), "outside\n");
  await chmod(outside, 0o555);
  for (const fixture of roots) {
    await mkdir(sealed(fixture), { recursive: true });
    await writeFile(path.join(sealed(fixture), "index.sqlite"), "snapshot\n");
    await chmod(sealed(fixture), 0o555);
    await symlink(outside, path.join(fixture, "cache/external"));
  }
  const installer = readFileSync(path.join(projectRoot, "install-runtime.sh"), "utf8");
  const functions = ["remove_private_test_root", "cleanup_candidate_test_environment", "cleanup_install_test_environment"];
  await run("/bin/bash", ["-c", [
    "set -euo pipefail",
    ...functions.map(name => extractBashFunction(installer, name)),
    'CANDIDATE_TEST_ROOT="$1"',
    'INSTALL_TEST_ROOT="$2"',
    "cleanup_candidate_test_environment",
    "cleanup_install_test_environment",
  ].join("\n"), "_", ...roots]);
  for (const fixture of roots) await assert.rejects(stat(fixture), { code: "ENOENT" });
  assert.equal((await stat(outside)).mode & 0o777, 0o555);
  assert.equal(await readFile(path.join(outside, "sentinel"), "utf8"), "outside\n");
});

test("installer releases its lock when private cleanup fails", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "codex-java-lsp-cleanup-lock-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const lock = path.join(root, "install.lock");
  await mkdir(lock);
  await writeFile(path.join(lock, "owner"), "fixture\n");
  const installer = readFileSync(path.join(projectRoot, "install-runtime.sh"), "utf8");
  await assert.rejects(run("/bin/bash", ["-c", [
    "set -euo pipefail",
    'INSTALL_LOCK_DIR="$1"',
    "INSTALL_LOCK_TOKEN=fixture",
    "cleanup_candidate() { :; }",
    "cleanup_candidate_test_environment() { echo 'cleanup failed' >&2; return 1; }",
    "cleanup_install_test_environment() { :; }",
    extractBashFunction(installer, "release_install_lock"),
    extractBashFunction(installer, "cleanup_installer"),
    "trap cleanup_installer EXIT",
    "exit 7",
  ].join("\n"), "_", lock]), /exited 7: cleanup failed/);
  await assert.rejects(stat(lock), { code: "ENOENT" });
});

test("failed first activation stops the new instance and restores absent configuration", async () => {
  const installer = readFileSync(path.join(projectRoot, "install-runtime.sh"), "utf8");
  const start = installer.indexOf("if ! managed_daemonctl start || ! managed_daemonctl smoke; then", installer.indexOf('current_switched="true"'));
  assert.ok(start >= 0);
  const end = installer.indexOf("\nfi\n", start);
  assert.ok(end > start);
  const failureBranch = installer.slice(start, end + "\nfi".length);
  const shell = [
    "set -euo pipefail",
    "current_switched=true",
    "STATE_DIR=/nonexistent",
    "CURRENT_LINK=/nonexistent",
    'managed_daemonctl() { echo "call: $1" >&2; [[ "$1" != "smoke" ]]; }',
    'restore_previous_release() { echo "call: release" >&2; }',
    'restore_previous_managed_configuration() { echo "call: config" >&2; }',
    'prune_unreferenced_releases() { :; }',
    extractBashFunction(installer, "restore_before_daemon_restart"),
    failureBranch
  ].join("\n");
  await assert.rejects(run("/bin/bash", ["-c", shell]), error => {
    const calls = error.message.match(/\bcall: [a-z]+/g);
    assert.deepEqual(calls, ["call: start", "call: smoke", "call: stop", "call: release", "call: config"]);
    assert.match(error.message, /restoring managed files before any daemon restart/);
    return true;
  });
});

test("installer rejects retired Gradle options before checking runtime prerequisites", async () => {
  const installer = path.join(projectRoot, "install-runtime.sh");
  for (const option of ["--prepare-gradle", "--install-with-gradle"]) {
    await assert.rejects(run("/bin/bash", [installer, option, "unused-plan.json"]), /exited 2: .*retired.*--sealed-release/);
  }
});

test("an upgrade stops the old owner and blocks configuration switching while a private legacy daemon remains", async t => {
  const state = await mkdtemp(path.join(tmpdir(), "codex-java-lsp-upgrade-stop-"));
  t.after(() => rm(state, { recursive: true, force: true }));
  const installer = readFileSync(path.join(projectRoot, "install-runtime.sh"), "utf8");
  const shell = [
    "set -euo pipefail",
    'STATE_DIR="$1"',
    'export GRADLE_USER_HOME="/unrelated/ambient"',
    "SCRIPT_DIR=/fixture",
    "NODE_BIN=verify",
    'verify() { printf "%s\\n" "$*" >&2; return 1; }',
    'managed_daemonctl() { echo "daemon: $1" >&2; }',
    extractBashFunction(installer, "stop_previous_managed_service"),
    "stop_previous_managed_service",
    'echo "switching configuration" >&2',
  ].join("\n");
  await writeFile(path.join(state, "daemon.env"), "JAVA_LSP_HTTP_PORT=38456\n");
  await run("/bin/bash", ["-c", shell, "_", state]);
  await writeFile(path.join(state, "daemon.env"), `GRADLE_USER_HOME=${shellValue(path.join(state, "jdt-gradle-home"))}\n`);
  await assert.rejects(run("/bin/bash", ["-c", shell, "_", state]), error => {
    assert.match(error.message, /daemon: stop\n.*--assert-legacy-daemons-exited/);
    assert.match(error.message, /previous service is offline.*daemonctl.sh start.*daemonctl.sh smoke/);
    assert.doesNotMatch(error.message, /switching configuration|\/unrelated\/ambient/);
    return true;
  });
  assert.match(installer, /backup_managed_configuration\nif \[\[ -f "\$STATE_DIR\/daemon.env" \]\]; then stop_previous_managed_service; fi\ncurrent_switched="false"/);
});

test("sealed first installation activates a static release without invoking Java or Gradle", async t => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "codex-java-lsp-sealed-install-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const checkout = path.join(root, "checkout");
  const candidate = path.join(root, "candidate");
  const runtime = path.join(root, "installed runtime");
  const temp = path.join(root, "tmp");
  const manifest = path.join(root, "runtime.json");
  const calls = path.join(root, "calls");
  const seal = path.join(root, "seal.json");
  const digest = "a".repeat(64);
  const build = "0123456789ab";
  for (const dir of [temp, "bin", "home", "checkout/scripts", "candidate/scripts", "candidate/dist", "candidate/macos"]) {
    await mkdir(path.resolve(root, dir), { recursive: true });
  }
  await writeFile(path.join(root, "run-root.txt"), root + "\n");
  await writeFile(manifest, JSON.stringify({
    schema: "ilv2-mac-runtime/v1", execPath: process.execPath, nodeRealpath: await realpath(process.execPath),
    nodeSha256: sha256(await readFile(process.execPath)), arch: process.arch, versions: process.versions,
    os: execFileSync("/usr/bin/sw_vers", [], { encoding: "utf8" })
  }));
  await symlink(path.join(projectRoot, "install-runtime.sh"), path.join(checkout, "install-runtime.sh"));
  for (const file of ["scripts/run-isolated-node.sh", "scripts/ilv2-mac-runtime.mjs"]) {
    await symlink(path.join(projectRoot, file), path.join(checkout, file));
  }
  await writeFile(path.join(checkout, "scripts/ilv2-mac-sealed-release.mjs"), `
    import assert from "node:assert/strict";
    import { appendFile, cp } from "node:fs/promises";
    import { validateInstallTarget } from ${JSON.stringify(path.join(projectRoot, "scripts/ilv2-mac-sealed-release.mjs"))};
    const [phase, ...args] = process.argv.slice(2);
    await appendFile(${JSON.stringify(calls)}, phase + "\\n");
    if (phase === "--validate-install-target") await validateInstallTarget(args);
    else {
      assert.deepEqual(args.slice(0, 2), ${JSON.stringify([seal, digest])});
      if (phase === "--materialize") await cp(${JSON.stringify(candidate)}, args[2], { recursive: true });
      else assert.equal(phase, "--verify");
      console.log(${JSON.stringify(build)});
    }
  `);
  for (const file of ["scripts/verify-candidate-health.mjs", "scripts/render-launch-agent-plist.mjs",
    "macos/com.lky.codex-java-lsp-mcp.plist.template", "run-daemon.sh", "run-stdio.sh", "run-hook-gate.sh",
    "install-hook.sh", "register-alias.sh"]) {
    await writeFile(path.join(candidate, file), await readFile(path.join(projectRoot, file)));
  }
  await writeFile(path.join(candidate, "scripts/managed-owner-launcher.mjs"), `
    import assert from "node:assert/strict";
    import { appendFile, mkdir, rename } from "node:fs/promises";
    const [mode, source, target] = process.argv.slice(2);
    await appendFile(${JSON.stringify(calls)}, mode + "\\n");
    if (mode === "prepare") await mkdir(target);
    else { assert.equal(mode, "replace"); await rename(source, target); }
  `);
  await writeFile(path.join(candidate, "scripts/ilv2-mac-fixture-exec.mjs"), `
    import assert from "node:assert/strict";
    import { createServer } from "node:http";
    assert.equal(process.env.JAVA_LSP_TELEMETRY_DIR, undefined);
    assert.match(process.env.JAVA_LSP_CACHE_BASE, /codex-java-lsp-candidate-test/);
    const server = createServer((request, response) => {
      response.end(JSON.stringify({ status: "ok", instanceId: process.env.JAVA_LSP_HTTP_INSTANCE_ID }));
    });
    server.on("error", error => { throw error; });
    server.listen(Number(process.env.JAVA_LSP_HTTP_PORT), "127.0.0.1");
  `);
  await writeFile(path.join(candidate, "dist/build-stamp.json"), JSON.stringify({ gitSha: build }));
  await writeFile(path.join(candidate, "dist/smoke-http.js"), `
    const assert = require("node:assert/strict");
    const { appendFileSync, readFileSync } = require("node:fs");
    const path = require("node:path");
    const args = process.argv.slice(2);
    assert.deepEqual(args.slice(2, 5), ["--expect-build", ${JSON.stringify(build)}, "--repo-root"]);
    assert.deepEqual(args.slice(6), ["--query", "StaticInstallSmoke"]);
    assert.match(readFileSync(path.join(args[5], "src/main/java/StaticInstallSmoke.java"), "utf8"), /class StaticInstallSmoke/);
    appendFileSync(${JSON.stringify(calls)}, "candidate smoke\\n");
  `);
  await writeFile(path.join(candidate, "daemonctl.sh"), `#!/bin/bash
set -eu
test -L "$CODEX_JAVA_LSP_RUNTIME_DIR/current"
case "$1" in start|smoke) printf '%s\\n' "$1" >>${shellValue(calls)} ;; *) exit 1 ;; esac
`);
  await writeFile(path.join(root, "bin/launchctl"), '#!/bin/bash\necho "Could not find service" >&2\nexit 1\n', { mode: 0o755 });
  for (const tool of ["java", "jdtls", "gradle"]) {
    await writeFile(path.join(root, "bin", tool), `#!/bin/bash\necho ${tool} >>${shellValue(calls)}\nexit 1\n`, { mode: 0o755 });
  }
  const env = {
    PATH: `${path.join(root, "bin")}:/usr/bin:/bin`,
    HOME: path.join(root, "home"), TMPDIR: temp,
    CODEX_HOME: "", XDG_CACHE_HOME: "", XDG_CONFIG_HOME: "", XDG_DATA_HOME: "", XDG_STATE_HOME: "",
    ILV2_NODE_BIN: process.execPath, ILV2_RUNTIME_MANIFEST: manifest, ILV2_RUN_ROOT: root,
    JAVA_LSP_ISOLATED_VALIDATION: "1",
    JAVA_LSP_CACHE_BASE: path.join(root, "cache"), JAVA_LSP_OWNERSHIP_BASE: path.join(root, "ownership"),
    JAVA_LSP_PROJECTS_JSON: path.join(root, "projects.json"), JAVA_LSP_HTTP_CANARY_PORT: "",
    JAVA_LSP_TELEMETRY_DIR: path.join(root, "telemetry"),
    CODEX_JAVA_LSP_RUNTIME_DIR: runtime,
    CODEX_JAVA_LSP_LAUNCH_AGENTS_DIR: path.join(root, "LaunchAgents"),
    CODEX_JAVA_LSP_LOG_DIR: path.join(root, "logs"),
    CODEX_JAVA_LSP_LAUNCH_AGENT_LABEL: "com.lky.ilv2-mac-install.fixture"
  };
  await run("/bin/bash", [path.join(checkout, "install-runtime.sh"), "--sealed-release", seal, digest,
    "--port", String(await unusedPort())], env);
  assert.match(await readlink(path.join(runtime, "current")), new RegExp(`^releases/${build}-`));
  assert.equal(await readFile(path.join(runtime, "state/runtime.json"), "utf8"), await readFile(manifest, "utf8"));
  assert.doesNotMatch(await readFile(path.join(runtime, "state/daemon.env"), "utf8"), /JDTLS|GRADLE|JAVA_HOME/);
  const plistFile = path.join(env.CODEX_JAVA_LSP_LAUNCH_AGENTS_DIR, env.CODEX_JAVA_LSP_LAUNCH_AGENT_LABEL + ".plist");
  assert.equal(execFileSync("/usr/bin/plutil", ["-extract", "EnvironmentVariables.JAVA_LSP_TELEMETRY_DIR", "raw",
    "-o", "-", plistFile], { encoding: "utf8" }).trim(), path.join(runtime, "state/telemetry"));
  assert.deepEqual((await readFile(calls, "utf8")).trim().split("\n"), [
    "--verify", "--validate-install-target", "--materialize", "prepare", "candidate smoke", "replace", "start", "smoke"
  ]);
});

test("installer rejects dirty release provenance before assembling a new immutable release", () => {
  const installer = readFileSync(path.join(projectRoot, "install-runtime.sh"), "utf8");
  assert.match(installer, /assert_clean_release_source\(\)/);
  assert.match(installer, /verify-clean-source-tree\.mjs/);
  assert.match(installer, /^[ \t]*assert_clean_release_source\n[ \t]*copy_release$/m);
});

test("runtime installer excludes eval dumps from immutable releases and prunes unreferenced copies", () => {
  const installer = readFileSync(path.join(projectRoot, "install-runtime.sh"), "utf8");
  const rsyncFn = extractBashFunction(installer, "rsync_source_tree");
  for (const name of ["artifacts", "graphify-out", ".workflow", "node_modules", "dist", ".git"]) {
    assert.match(rsyncFn, new RegExp(`--exclude ${escapeRegex(name)}(?: |$)`, "m"));
  }
  assert.match(installer, /rsync_source_tree "\$SCRIPT_DIR\/" "\$RELEASE_DIR\/"/);
  assert.match(installer, /prune_unreferenced_releases\(\)/);
  assert.match(installer, /prune_unreferenced_releases \|\| true\n\necho "HTTP daemon is healthy/);
});

test("prune_unreferenced_releases keeps current and previous-current only", async t => {
  const fixture = await mkdtemp(path.join(tmpdir(), "codex-java-lsp-prune-releases-"));
  t.after(() => rm(fixture, { recursive: true, force: true }));
  const releases = path.join(fixture, "releases");
  await mkdir(path.join(releases, "keep-current"), { recursive: true });
  await mkdir(path.join(releases, "keep-previous"), { recursive: true });
  await mkdir(path.join(releases, "garbage-one"), { recursive: true });
  await mkdir(path.join(releases, "garbage-two"), { recursive: true });
  await writeFile(path.join(releases, "keep-current", "marker"), "current\n");
  await writeFile(path.join(releases, "keep-previous", "marker"), "previous\n");
  await writeFile(path.join(releases, "garbage-one", "blob"), "x");
  await symlink("releases/keep-current", path.join(fixture, "current"));
  await mkdir(path.join(fixture, "state"));
  await symlink("releases/keep-previous", path.join(fixture, "state", "previous-current"));
  const installer = readFileSync(path.join(projectRoot, "install-runtime.sh"), "utf8");
  const script = [
    "set -euo pipefail",
    `RUNTIME_DIR=${shellValue(fixture)}`,
    "RELEASES_DIR=\"$RUNTIME_DIR/releases\"",
    "STATE_DIR=\"$RUNTIME_DIR/state\"",
    "CURRENT_LINK=\"$RUNTIME_DIR/current\"",
    extractBashFunction(installer, "release_link_id"),
    extractBashFunction(installer, "prune_unreferenced_releases"),
    "prune_unreferenced_releases"
  ].join("\n");
  await run("bash", ["-c", script]);
  assert.equal(await readlink(path.join(fixture, "current")), "releases/keep-current");
  assert.equal(await readlink(path.join(fixture, "state", "previous-current")), "releases/keep-previous");
  assert.equal(await readFile(path.join(releases, "keep-current", "marker"), "utf8"), "current\n");
  assert.equal(await readFile(path.join(releases, "keep-previous", "marker"), "utf8"), "previous\n");
  await assert.rejects(readFile(path.join(releases, "garbage-one", "blob")), { code: "ENOENT" });
  await assert.rejects(readFile(path.join(releases, "garbage-two", "marker")), { code: "ENOENT" });
});

test("daemon controller handles help and invalid commands before loading runtime state", async t => {
  const fixture = await mkdtemp(path.join(tmpdir(), "codex-java-lsp-daemonctl-cli-"));
  t.after(() => rm(fixture, { recursive: true, force: true }));
  const controller = path.join(projectRoot, "daemonctl.sh");
  for (const args of [[], ["--help"], ["-h"], ["unknown-command"]]) {
    const result = spawnSync("/bin/bash", [controller, ...args], {
      encoding: "utf8",
      env: { ...process.env, CODEX_JAVA_LSP_RUNTIME_DIR: fixture },
      timeout: 2000
    });
    assert.ifError(result.error);
    const invalid = args[0] === "unknown-command";
    assert.equal(result.status, invalid ? 2 : 0);
    assert.match(invalid ? result.stderr : result.stdout, /Usage: daemonctl\.sh/);
    assert.doesNotMatch(result.stderr, /Missing daemon state/);
  }
});

test("daemon controller harvests through the installed Node and immutable release", async t => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "codex-java-lsp-harvest-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const release = path.join(root, "releases", "one");
  const script = path.join(release, "scripts", "harvest-java-lsp-cache.mjs");
  const controller = path.join(root, "daemonctl.sh");
  await mkdir(path.dirname(script), { recursive: true });
  await mkdir(path.join(root, "state"));
  await symlink("releases/one", path.join(root, "current"));
  await writeFile(controller, await readFile(path.join(projectRoot, "daemonctl.sh")));
  await writeFile(script, `
    console.log(JSON.stringify({
      path: import.meta.filename,
      options: process.argv.slice(2),
      node: process.execPath,
      cache: process.env.JAVA_LSP_CACHE_BASE,
      ownership: process.env.JAVA_LSP_OWNERSHIP_BASE,
      projects: process.env.JAVA_LSP_PROJECTS_JSON,
      ttl: process.env.JAVA_LSP_WORKTREE_CACHE_TTL_DAYS,
      maxBytes: process.env.JAVA_LSP_CACHE_UNPINNED_MAX_BYTES
    }));
  `);
  const cache = path.join(root, "cache 中文");
  const ownership = path.join(root, "shared ownership");
  const projects = path.join(root, "config", "projects.json");
  await writeFile(path.join(root, "state", "daemon.env"), [
    `RUNTIME_DIR_FROM_STATE=${shellValue(root)}`,
    `NODE_BIN=${shellValue(process.execPath)}`,
    `JAVA_LSP_CACHE_BASE=${shellValue(cache)}`,
    `JAVA_LSP_OWNERSHIP_BASE=${shellValue(ownership)}`,
    "JAVA_LSP_WORKTREE_CACHE_TTL_DAYS=0",
    `JAVA_LSP_PROJECTS_JSON=${shellValue(projects)}`
  ].join("\n"));
  const options = ["--dry-run", "--cache-base", path.join(root, "override")];
  const result = spawnSync("/bin/bash", [controller, "harvest-cache", ...options], {
    encoding: "utf8",
    env: {
      ...process.env,
      CODEX_JAVA_LSP_RUNTIME_DIR: "",
      JAVA_LSP_CACHE_BASE: path.join(root, "ambient-cache"),
      JAVA_LSP_WORKTREE_CACHE_TTL_DAYS: "1",
      JAVA_LSP_CACHE_UNPINNED_MAX_BYTES: "1",
      JAVA_LSP_PROJECTS_JSON: path.join(root, "ambient-projects"),
      LAUNCHCTL_BIN: path.join(root, "absent-launchctl"),
      CURL_BIN: path.join(root, "absent-curl")
    },
    timeout: 5000
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    path: script, options, node: process.execPath, cache, ownership, projects, ttl: "0"
  });
  for (const flag of ["--cache-base", "--projects-json"]) {
    const unsafe = spawnSync("/bin/bash", [controller, "harvest-cache", flag, root, "--apply"], {
      encoding: "utf8", env: { ...process.env, CODEX_JAVA_LSP_RUNTIME_DIR: root }
    });
    assert.equal(unsafe.status, 2, unsafe.stderr);
    assert.match(unsafe.stderr, /--apply/);
  }
});

test("installer and alias registration reject missing option values before runtime discovery", () => {
  const cases = [
    ["install-runtime.sh", [], "--port"],
    ["install-runtime.sh", [], "--canary-port"],
    ["register-alias.sh", ["--pin", "example", "/example"], "--layout-profile"]
  ];
  for (const [script, prefix, option] of cases) {
    for (const tail of [[], [""], ["--help"]]) {
      const result = spawnSync("/bin/bash", [path.join(projectRoot, script), ...prefix, option, ...tail], {
        encoding: "utf8",
        timeout: 2000
      });
      assert.ifError(result.error);
      assert.equal(result.status, 2, `${script} ${option} ${JSON.stringify(tail)}`);
      assert.ok(result.stderr.includes(`${option} requires`));
      assert.match(result.stderr, /Usage:/);
    }
  }
});

test("daemon controller defaults to its own runtime root, starts only its configured LaunchAgent, and waits for the fixed URL", async t => {
  const fixture = await mkdtemp(path.join(tmpdir(), "codex-java-lsp-daemonctl-"));
  t.after(() => rm(fixture, { recursive: true, force: true }));
  const stateDir = path.join(fixture, "state");
  const binDir = path.join(fixture, "bin");
  const calls = path.join(fixture, "calls.txt");
  await mkdir(path.join(fixture, "current", "dist"), { recursive: true });
  await mkdir(binDir);
  await mkdir(stateDir);
  await writeFile(path.join(stateDir, "daemon.env"), [
    `RUNTIME_DIR_FROM_STATE=${shellValue(fixture)}`,
    "LAUNCH_AGENT_LABEL=com.example.codex-java-lsp",
    `LAUNCH_AGENT_PLIST=${shellValue(path.join(fixture, "agent.plist"))}`,
    "JAVA_LSP_HTTP_PORT=38456",
    "JAVA_LSP_HTTP_INSTANCE_ID=managed-fixture",
    `NODE_BIN=${shellValue(process.execPath)}`
  ].join("\n"));
  const launchctl = path.join(binDir, "launchctl");
  const curl = path.join(binDir, "curl");
  await writeFile(launchctl, `#!/usr/bin/env bash\nprintf 'launchctl %s\\n' \"$*\" >> \"${calls}\"\nif [[ \"$1\" == print ]]; then exit 1; fi\nexit 0\n`);
  await writeFile(curl, `#!/usr/bin/env bash\nprintf 'curl %s\\n' \"$*\" >> \"${calls}\"\nprintf '{\"status\":\"ok\",\"instanceId\":\"managed-fixture\"}'\n`);
  await chmod(launchctl, 0o755);
  await chmod(curl, 0o755);
  await writeFile(path.join(fixture, "daemonctl.sh"), await readFile(path.join(projectRoot, "daemonctl.sh"), "utf8"));
  await chmod(path.join(fixture, "daemonctl.sh"), 0o755);
  await run(path.join(fixture, "daemonctl.sh"), ["start"], {
    // A launchd canary exports its own runtime path. Clear it so this fixture
    // proves the controller falls back to its script directory instead.
    CODEX_JAVA_LSP_RUNTIME_DIR: "",
    LAUNCHCTL_BIN: launchctl,
    CURL_BIN: curl
  });
  const callLog = await readFile(calls, "utf8");
  assert.match(callLog, /launchctl bootstrap gui\/\d+ .*agent\.plist/);
  assert.doesNotMatch(callLog, /launchctl kickstart/);
  assert.match(callLog, /curl .*http:\/\/127\.0\.0\.1:38456\/readyz/);
});

test("daemon controller restart bootstraps an absent LaunchAgent instead of treating it as unknown", async t => {
  const fixture = await mkdtemp(path.join(tmpdir(), "codex-java-lsp-daemonctl-restart-absent-"));
  t.after(() => rm(fixture, { recursive: true, force: true }));
  const stateDir = path.join(fixture, "state");
  const binDir = path.join(fixture, "bin");
  const calls = path.join(fixture, "calls.txt");
  await mkdir(stateDir);
  await mkdir(binDir);
  await writeFile(path.join(stateDir, "daemon.env"), [
    `RUNTIME_DIR_FROM_STATE=${shellValue(fixture)}`,
    "LAUNCH_AGENT_LABEL=com.example.codex-java-lsp",
    `LAUNCH_AGENT_PLIST=${shellValue(path.join(fixture, "agent.plist"))}`,
    "JAVA_LSP_HTTP_PORT=38456",
    "JAVA_LSP_HTTP_INSTANCE_ID=managed-fixture",
    `NODE_BIN=${shellValue(process.execPath)}`
  ].join("\n"));
  const launchctl = path.join(binDir, "launchctl");
  const curl = path.join(binDir, "curl");
  await writeFile(launchctl, `#!/usr/bin/env bash
printf 'launchctl %s\\n' "$*" >> "${calls}"
if [[ "$1" == print || "$1" == bootout ]]; then echo 'Could not find service' >&2; exit 113; fi
exit 0
`);
  await writeFile(curl, "#!/usr/bin/env bash\nprintf '{\"status\":\"ok\",\"instanceId\":\"managed-fixture\"}'\n");
  await chmod(launchctl, 0o755);
  await chmod(curl, 0o755);
  await writeFile(path.join(fixture, "daemonctl.sh"), await readFile(path.join(projectRoot, "daemonctl.sh"), "utf8"));
  await chmod(path.join(fixture, "daemonctl.sh"), 0o755);
  await run(path.join(fixture, "daemonctl.sh"), ["restart"], {
    CODEX_JAVA_LSP_RUNTIME_DIR: fixture,
    LAUNCHCTL_BIN: launchctl,
    CURL_BIN: curl
  });
  const callLog = await readFile(calls, "utf8");
  assert.match(callLog, new RegExp(`launchctl bootstrap gui/${process.getuid()} ${escapeRegex(path.join(fixture, "agent.plist"))}`));
  assert.doesNotMatch(callLog, /launchctl kickstart/);
});

test("daemon controller refuses a health response from a different managed instance", async t => {
  const fixture = await mkdtemp(path.join(tmpdir(), "codex-java-lsp-daemonctl-instance-"));
  t.after(() => rm(fixture, { recursive: true, force: true }));
  const stateDir = path.join(fixture, "state");
  const binDir = path.join(fixture, "bin");
  await mkdir(stateDir);
  await mkdir(binDir);
  await writeFile(path.join(stateDir, "daemon.env"), [
    `RUNTIME_DIR_FROM_STATE=${shellValue(fixture)}`,
    "LAUNCH_AGENT_LABEL=com.example.codex-java-lsp",
    `LAUNCH_AGENT_PLIST=${shellValue(path.join(fixture, "agent.plist"))}`,
    "JAVA_LSP_HTTP_PORT=38456",
    "JAVA_LSP_HTTP_INSTANCE_ID=managed-expected",
    `NODE_BIN=${shellValue(process.execPath)}`,
  ].join("\n"));
  const launchctl = path.join(binDir, "launchctl");
  const curl = path.join(binDir, "curl");
  await writeFile(launchctl, "#!/usr/bin/env bash\nexit 0\n");
  await writeFile(curl, "#!/usr/bin/env bash\nprintf '{\"status\":\"ok\",\"instanceId\":\"managed-stale\"}'\n");
  await chmod(launchctl, 0o755);
  await chmod(curl, 0o755);
  await writeFile(path.join(fixture, "daemonctl.sh"), await readFile(path.join(projectRoot, "daemonctl.sh"), "utf8"));
  await chmod(path.join(fixture, "daemonctl.sh"), 0o755);
  await assert.rejects(
    run(path.join(fixture, "daemonctl.sh"), ["status"], {
      CODEX_JAVA_LSP_RUNTIME_DIR: fixture,
      LAUNCHCTL_BIN: launchctl,
      CURL_BIN: curl,
    }),
    /HTTP daemon instance differs from the managed release/,
  );
});

test("daemon controller fails closed when launchctl cannot establish service state", async t => {
  const fixture = await mkdtemp(path.join(tmpdir(), "codex-java-lsp-daemonctl-state-error-"));
  t.after(() => rm(fixture, { recursive: true, force: true }));
  const stateDir = path.join(fixture, "state");
  const binDir = path.join(fixture, "bin");
  await mkdir(stateDir);
  await mkdir(binDir);
  await writeFile(path.join(stateDir, "daemon.env"), [
    `RUNTIME_DIR_FROM_STATE=${shellValue(fixture)}`,
    "LAUNCH_AGENT_LABEL=com.example.codex-java-lsp",
    `LAUNCH_AGENT_PLIST=${shellValue(path.join(fixture, "agent.plist"))}`,
    "JAVA_LSP_HTTP_PORT=38456",
    "JAVA_LSP_HTTP_INSTANCE_ID=managed-expected",
    `NODE_BIN=${shellValue(process.execPath)}`,
  ].join("\n"));
  const launchctl = path.join(binDir, "launchctl");
  const curl = path.join(binDir, "curl");
  await writeFile(launchctl, "#!/usr/bin/env bash\nif [[ \"$1\" == print ]]; then echo permission denied >&2; exit 78; fi\nexit 0\n");
  await writeFile(curl, "#!/usr/bin/env bash\nprintf '{\"status\":\"ok\",\"instanceId\":\"managed-expected\"}'\n");
  await chmod(launchctl, 0o755);
  await chmod(curl, 0o755);
  await writeFile(path.join(fixture, "daemonctl.sh"), await readFile(path.join(projectRoot, "daemonctl.sh"), "utf8"));
  await chmod(path.join(fixture, "daemonctl.sh"), 0o755);
  await assert.rejects(
    run(path.join(fixture, "daemonctl.sh"), ["start"], {
      CODEX_JAVA_LSP_RUNTIME_DIR: fixture,
      LAUNCHCTL_BIN: launchctl,
      CURL_BIN: curl,
    }),
    /Unable to determine managed LaunchAgent state/
  );
});

test("daemon controller refuses release rollback when bootout fails for a loaded service", async t => {
  const fixture = await createReleaseRollbackFixture(t, { loaded: true, bootoutFails: true });
  await assert.rejects(
    run(path.join(fixture.root, "daemonctl.sh"), ["rollback-release"], {
      CODEX_JAVA_LSP_RUNTIME_DIR: fixture.root,
      LAUNCHCTL_BIN: fixture.launchctl,
      CURL_BIN: fixture.curl,
    }),
    /Failed to bootout managed LaunchAgent/
  );
  assert.equal(await readlink(path.join(fixture.root, "current")), "releases/new");
  assert.equal(await readFile(path.join(fixture.root, "state", "daemon.env"), "utf8"), fixture.newState);
});

test("daemon controller refuses a release rollback whose predecessor points back to current", async t => {
  const fixture = await createReleaseRollbackFixture(t);
  await rm(path.join(fixture.root, "state", "previous-current"));
  await symlink("releases/new", path.join(fixture.root, "state", "previous-current"));
  await assert.rejects(
    run(path.join(fixture.root, "daemonctl.sh"), ["rollback-release"], {
      CODEX_JAVA_LSP_RUNTIME_DIR: fixture.root,
      LAUNCHCTL_BIN: fixture.launchctl,
      CURL_BIN: fixture.curl,
    }),
    /Previous immutable release resolves to the current release/
  );
  assert.equal(await readlink(path.join(fixture.root, "current")), "releases/new");
  await assert.rejects(readFile(fixture.calls, "utf8"), { code: "ENOENT" });
});

test("daemon controller restores the predecessor managed configuration before release rollback bootstrap", async t => {
  const fixture = await createReleaseRollbackFixture(t);
  await run(path.join(fixture.root, "daemonctl.sh"), ["rollback-release"], {
    CODEX_JAVA_LSP_RUNTIME_DIR: fixture.root,
    LAUNCHCTL_BIN: fixture.launchctl,
    CURL_BIN: fixture.curl,
  });
  assert.equal(await readlink(path.join(fixture.root, "current")), "releases/old");
  assert.equal(await readFile(path.join(fixture.root, "state", "daemon.env"), "utf8"), fixture.oldState);
  assert.equal(await readFile(path.join(fixture.root, "launcher/identity"), "utf8"), "old launcher\n");
  assert.equal(await readFile(path.join(fixture.root, "run-daemon.sh"), "utf8"), "old daemon runner\n");
  assert.equal(await readFile(path.join(fixture.root, "run.sh"), "utf8"), "old stdio runner\n");
  assert.match(fixture.oldState, /GRADLE_USER_HOME=/);
  assert.equal(await readFile(path.join(fixture.root, "state", "jdt-gradle-home", "modules"), "utf8"), "rollback dependencies\n");
  assert.equal(await readFile(fixture.plist, "utf8"), "old plist\n");
  const callLog = await readFile(fixture.calls, "utf8");
  assert.match(callLog, new RegExp(`launchctl bootout gui/${process.getuid()}/com.example.codex-java-lsp`));
  assert.match(callLog, new RegExp(`launchctl bootstrap gui/${process.getuid()} ${escapeRegex(fixture.plist)}`));
  assert.match(callLog, /node .*smoke-http\.js/);
  assert.equal(await readlink(path.join(fixture.root, "state", "previous-current")), "releases/older");
});

test("daemon controller refuses release rollback immediately after first installation", async t => {
  const fixture = await createReleaseRollbackFixture(t);
  await rm(path.join(fixture.root, "state", "previous-current"));
  await assert.rejects(run(path.join(fixture.root, "daemonctl.sh"), ["rollback-release"], {
    CODEX_JAVA_LSP_RUNTIME_DIR: fixture.root,
    LAUNCHCTL_BIN: fixture.launchctl,
    CURL_BIN: fixture.curl,
  }), /exited 2: No previous immutable release is recorded/);
  assert.equal(await readlink(path.join(fixture.root, "current")), "releases/new");
  await assert.rejects(readFile(fixture.calls, "utf8"), { code: "ENOENT" });
});

test("daemon controller restores optional hook and alias entrypoints when rollback markers exist", async t => {
  const fixture = await createReleaseRollbackFixture(t);
  for (const [name, currentContent, oldContent] of [
    ["run-hook-gate.sh", "new hook gate\n", "old hook gate\n"],
    ["install-hook.sh", "new install hook\n", "old install hook\n"],
    ["register-alias.sh", "new register alias\n", "old register alias\n"],
  ]) {
    await writeFile(path.join(fixture.root, name), currentContent);
    await writeFile(path.join(fixture.rollbackDir, name), oldContent);
    await writeFile(path.join(fixture.rollbackDir, `${name}.marker`), "present\n");
  }
  await run(path.join(fixture.root, "daemonctl.sh"), ["rollback-release"], {
    CODEX_JAVA_LSP_RUNTIME_DIR: fixture.root,
    LAUNCHCTL_BIN: fixture.launchctl,
    CURL_BIN: fixture.curl,
  });
  assert.equal(await readFile(path.join(fixture.root, "run-hook-gate.sh"), "utf8"), "old hook gate\n");
  assert.equal(await readFile(path.join(fixture.root, "install-hook.sh"), "utf8"), "old install hook\n");
  assert.equal(await readFile(path.join(fixture.root, "register-alias.sh"), "utf8"), "old register alias\n");
});

test("daemon controller removes register-alias.sh on rollback when its rollback marker is absent", async t => {
  const fixture = await createReleaseRollbackFixture(t);
  await writeFile(path.join(fixture.root, "register-alias.sh"), "new register alias\n");
  await writeFile(path.join(fixture.rollbackDir, "register-alias.sh.marker"), "absent\n");
  await run(path.join(fixture.root, "daemonctl.sh"), ["rollback-release"], {
    CODEX_JAVA_LSP_RUNTIME_DIR: fixture.root,
    LAUNCHCTL_BIN: fixture.launchctl,
    CURL_BIN: fixture.curl,
  });
  await assert.rejects(readFile(path.join(fixture.root, "register-alias.sh"), "utf8"), { code: "ENOENT" });
});

test("daemon controller restores an absent predecessor pointer after first-release rollback", async t => {
  const fixture = await createReleaseRollbackFixture(t);
  await rm(path.join(fixture.rollbackDir, "previous-current"));
  await writeFile(path.join(fixture.rollbackDir, "previous-current.marker"), "absent\n");
  await run(path.join(fixture.root, "daemonctl.sh"), ["rollback-release"], {
    CODEX_JAVA_LSP_RUNTIME_DIR: fixture.root,
    LAUNCHCTL_BIN: fixture.launchctl,
    CURL_BIN: fixture.curl,
  });
  await assert.rejects(readlink(path.join(fixture.root, "state", "previous-current")), { code: "ENOENT" });
});

test("daemon controller fails closed before stopping a release without a complete predecessor configuration", async t => {
  const fixture = await createReleaseRollbackFixture(t);
  await rm(path.join(fixture.rollbackDir, "run.sh.marker"));
  await assert.rejects(
    run(path.join(fixture.root, "daemonctl.sh"), ["rollback-release"], {
      CODEX_JAVA_LSP_RUNTIME_DIR: fixture.root,
      LAUNCHCTL_BIN: fixture.launchctl,
      CURL_BIN: fixture.curl,
    }),
    /exited 2: No complete managed predecessor configuration/,
  );
  assert.equal(await readlink(path.join(fixture.root, "current")), "releases/new");
  await assert.rejects(readFile(fixture.calls, "utf8"), { code: "ENOENT" });
});

test("daemon controller fails closed before stopping when the predecessor lacks a managed instance identity", async t => {
  const fixture = await createReleaseRollbackFixture(t);
  const legacyState = fixture.oldState.replace("JAVA_LSP_HTTP_INSTANCE_ID=managed-old\n", "");
  await writeFile(path.join(fixture.rollbackDir, "daemon.env"), legacyState);
  await assert.rejects(
    run(path.join(fixture.root, "daemonctl.sh"), ["rollback-release"], {
      CODEX_JAVA_LSP_RUNTIME_DIR: fixture.root,
      LAUNCHCTL_BIN: fixture.launchctl,
      CURL_BIN: fixture.curl,
    }),
    /Predecessor managed state is incompatible with safe HTTP release rollback/,
  );
  assert.equal(await readlink(path.join(fixture.root, "current")), "releases/new");
  await assert.rejects(readFile(fixture.calls, "utf8"), { code: "ENOENT" });
});

async function createReleaseRollbackFixture(t, options = {}) {
  const root = await mkdtemp(path.join(tmpdir(), "codex-java-lsp-release-rollback-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stateDir = path.join(root, "state");
  const rollbackDir = path.join(stateDir, "rollback-new");
  const binDir = path.join(root, "bin");
  const plist = path.join(root, "agent.plist");
  const calls = path.join(root, "calls.txt");
  const node = path.join(binDir, "node");
  const launchctl = path.join(binDir, "launchctl");
  const curl = path.join(binDir, "curl");
  await mkdir(path.join(root, "releases", "new", "dist"), { recursive: true });
  await mkdir(path.join(root, "releases", "old", "dist"), { recursive: true });
  await mkdir(path.join(root, "releases", "older", "dist"), { recursive: true });
  await mkdir(rollbackDir, { recursive: true });
  for (const version of ["new", "old"]) {
    const scripts = path.join(root, "releases", version, "scripts");
    await mkdir(scripts);
    await writeFile(path.join(scripts, "managed-owner-launcher.mjs"), `import {cp,rm} from 'node:fs/promises'; const [command,src,dst]=process.argv.slice(2); if(command==='replace'){await rm(dst,{recursive:true,force:true});await cp(src,dst,{recursive:true});}`);
  }
  await mkdir(path.join(rollbackDir, "launcher"));
  await writeFile(path.join(rollbackDir, "launcher/identity"), "old launcher\n");
  await mkdir(path.join(root, "launcher"));
  await writeFile(path.join(root, "launcher/identity"), "new launcher\n");
  await writeFile(path.join(rollbackDir, "launcher.marker"), "present\n");
  await mkdir(binDir);
  await symlink("releases/new", path.join(root, "current"));
  await symlink("releases/old", path.join(stateDir, "previous-current"));
  await symlink("releases/older", path.join(rollbackDir, "previous-current"));
  await writeFile(path.join(rollbackDir, "previous-current.marker"), "present\n");
  await writeFile(path.join(root, "releases", "new", "dist", "build-stamp.json"), '{"gitSha":"new"}\n');
  await writeFile(path.join(root, "releases", "old", "dist", "build-stamp.json"), '{"gitSha":"old"}\n');
  await writeFile(plist, "new plist\n");
  const oldState = [
    `RUNTIME_DIR_FROM_STATE=${shellValue(root)}`,
    "LAUNCH_AGENT_LABEL=com.example.codex-java-lsp",
    `LAUNCH_AGENT_PLIST=${shellValue(plist)}`,
    "JAVA_LSP_HTTP_PORT=38456",
    "JAVA_LSP_HTTP_INSTANCE_ID=managed-old",
    `NODE_BIN=${shellValue(node)}`,
  ].join("\n") + "\n";
  const legacyToolchain = [
    `GRADLE_USER_HOME=${shellValue(path.join(stateDir, "jdt-gradle-home"))}`,
    "JDTLS_BIN=/previous/jdtls",
  ].join("\n") + "\n";
  const newState = oldState.replace("JAVA_LSP_HTTP_PORT=38456", "JAVA_LSP_HTTP_PORT=6553").replace("managed-old", "managed-new");
  await mkdir(path.join(stateDir, "jdt-gradle-home"));
  await writeFile(path.join(stateDir, "jdt-gradle-home", "modules"), "rollback dependencies\n");
  await writeFile(path.join(stateDir, "daemon.env"), newState);
  await writeFile(path.join(root, "run-daemon.sh"), "new daemon runner\n");
  await writeFile(path.join(root, "run.sh"), "new stdio runner\n");
  await writeFile(path.join(root, "daemonctl.sh"), await readFile(path.join(projectRoot, "daemonctl.sh"), "utf8"));
  await chmod(path.join(root, "daemonctl.sh"), 0o755);
  for (const [name, contents] of [
    ["daemon.env", oldState + legacyToolchain],
    ["target-launch-agent.plist", "old plist\n"],
    ["run-daemon.sh", "old daemon runner\n"],
    ["run.sh", "old stdio runner\n"],
    ["daemonctl.sh", await readFile(path.join(projectRoot, "daemonctl.sh"), "utf8")],
  ]) {
    await writeFile(path.join(rollbackDir, name), contents);
    await writeFile(path.join(rollbackDir, `${name}.marker`), "present\n");
  }
  await writeFile(launchctl, `#!/usr/bin/env bash
printf 'launchctl %s\\n' "$*" >> "${calls}"
if [[ "$1" == print ]]; then ${options.loaded ? "exit 0" : "exit 1"}; fi
if [[ "$1" == bootout ]]; then ${options.bootoutFails ? "exit 1" : "exit 0"}; fi
`);
  await writeFile(curl, `#!/usr/bin/env bash\nprintf 'curl %s\\n' "$*" >> "${calls}"\nprintf '{"status":"ok","instanceId":"managed-old"}'\n`);
  await writeFile(node, `#!/usr/bin/env bash\nprintf 'node %s\\n' "$*" >> "${calls}"\nif [[ "$1" == -e ]]; then printf 'old'; elif [[ "$1" == *managed-owner-launcher.mjs ]]; then exec "${process.execPath}" "$@"; fi\n`);
  await chmod(launchctl, 0o755);
  await chmod(curl, 0o755);
  await chmod(node, 0o755);
  return { root, rollbackDir, plist, calls, launchctl, curl, oldState: oldState + legacyToolchain, newState };
}

function run(command, args, extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { env: { ...process.env, ...extraEnv }, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", chunk => { output += chunk; });
    child.stderr.on("data", chunk => { output += chunk; });
    child.once("error", reject);
    child.once("exit", code => code === 0 ? resolve() : reject(new Error(`${command} exited ${code}: ${output}`)));
  });
}

function shellValue(value) {
  return `'${String(value).replaceAll("'", "'\\\"'\\\"'")}'`;
}

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function extractBashFunction(source, name) {
  const match = source.match(new RegExp(`^${escapeRegex(name)}\\(\\) \\{[\\s\\S]*?^\\}`, "m"));
  if (!match) {
    throw new Error(`install-runtime.sh is missing ${name}()`);
  }
  return match[0];
}

function unusedPort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        reject(new Error("Could not allocate an isolated HTTP test port."));
        return;
      }
      server.close(error => error ? reject(error) : resolve(address.port));
    });
  });
}

async function waitForHttp(url) {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    try {
      if ((await fetch(url)).ok) return;
    } catch {
      // The child process has not bound the isolated port yet.
    }
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

test("install-runtime.sh defaults fresh installs to ILV2 paths, preserves explicit overrides, and quotes HTTP smoke command", async t => {
  const fixture = await mkdtemp(path.join(tmpdir(), "codex-java-lsp-installer-defaults-"));
  t.after(() => rm(fixture, { recursive: true, force: true }));
  const installer = readFileSync(path.join(projectRoot, "install-runtime.sh"), "utf8");
  const defaultLines = installer.split("\n").slice(7, 11).join("\n");

  const evalDefaults = (homeDir, extraEnv = {}) =>
    execFileSync(
      "/bin/bash",
      [
        "-c",
        `set -euo pipefail\n${defaultLines}\nprintf '%s\\n%s\\n%s\\n' "$RUNTIME_DIR" "$LOG_DIR" "$LAUNCH_AGENT_LABEL"`
      ],
      { env: { PATH: process.env.PATH, HOME: homeDir, ...extraEnv }, encoding: "utf8" }
    ).trim().split("\n");

  const fakeHome = path.join(fixture, "home");
  assert.deepEqual(evalDefaults(fakeHome), [
    path.join(fakeHome, "Library", "Application Support", "codex-java-lsp-ilv2"),
    path.join(fakeHome, "Library", "Logs", "codex-java-lsp-ilv2"),
    "com.lky.codex-java-lsp-ilv2"
  ]);

  // Explicit overrides for custom or legacy targets are preserved.
  assert.deepEqual(
    evalDefaults(fakeHome, {
      CODEX_JAVA_LSP_RUNTIME_DIR: "/custom/runtime",
      CODEX_JAVA_LSP_LOG_DIR: "/custom/logs",
      CODEX_JAVA_LSP_LAUNCH_AGENT_LABEL: "com.lky.codex-java-lsp-mcp"
    }),
    ["/custom/runtime", "/custom/logs", "com.lky.codex-java-lsp-mcp"]
  );

  // shell_quote and post-install HTTP smoke line execute cleanly on paths with spaces and quotes.
  const quoteFn = extractBashFunction(installer, "shell_quote");
  const smokeLineMatch = installer.match(/^echo "HTTP smoke: .*$/m);
  assert.ok(smokeLineMatch, "install-runtime.sh should print HTTP smoke command");
  assert.match(smokeLineMatch[0], /\$\(shell_quote "\$RUNTIME_DIR\/daemonctl\.sh"\)/);

  const spacedDir = path.join(fixture, "Application Support", "Bob's ilv2");
  await mkdir(spacedDir, { recursive: true });
  const fakeDaemonctl = path.join(spacedDir, "daemonctl.sh");
  await writeFile(fakeDaemonctl, '#!/usr/bin/env bash\nprintf "smoke-ok:%s" "$1"\n');
  await chmod(fakeDaemonctl, 0o755);

  const smokeOutput = execFileSync(
    "/bin/bash",
    ["-c", `set -euo pipefail\nRUNTIME_DIR="$1"\n${quoteFn}\n{ ${smokeLineMatch[0]}; } 2>&1`, "_", spacedDir],
    { encoding: "utf8" }
  ).trim();
  const smokeCmdMatch = smokeOutput.match(/^HTTP smoke: (.+)$/);
  assert.ok(smokeCmdMatch, `unexpected smoke output: ${smokeOutput}`);
  assert.equal(execFileSync("/bin/bash", ["-c", smokeCmdMatch[1]], { encoding: "utf8" }), "smoke-ok:smoke");
});

test("install-hook.sh keeps hook configuration private across writes and removal", async t => {
  const home = await mkdtemp(path.join(tmpdir(), "codex-hook-mode-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const config = path.join(home, "hooks.json");
  const script = path.join(projectRoot, "install-hook.sh");
  for (const mode of ["--write", "--uninstall", "--write"]) {
    await run("/bin/bash", ["-c", 'umask 022 && exec /bin/bash "$@"', "_", script, mode, "--config", config],
      { HOME: home, NODE_BIN: process.execPath, PATH: process.env.PATH });
    assert.equal((await stat(config)).mode & 0o777, 0o600, mode);
  }
});

test("install-hook.sh supports --help, --print, --write, --check, --uninstall, and --config safely", async t => {
  const fixture = await mkdtemp(path.join(tmpdir(), "codex-java-lsp-hook-flags-"));
  t.after(() => rm(fixture, { recursive: true, force: true }));
  const hookScript = path.join(projectRoot, "install-hook.sh");
  const fakeHome = path.join(fixture, "home");
  const runtimeDir = path.join(fakeHome, "Library", "Application Support", "codex-java-lsp-ilv2");
  const expectedCommand = `'${path.join(runtimeDir, "run-hook-gate.sh")}'`;
  const env = {
    PATH: `${path.dirname(process.execPath)}:${process.env.PATH}`,
    HOME: fakeHome
  };

  // --help exits 0 and documents all flags and target hooks file path.
  const helpOut = execFileSync("/bin/bash", [hookScript, "--help"], { env, encoding: "utf8" });
  for (const token of ["--print", "--check", "--write", "--uninstall", "--config", "hooks.json", "CODEX_HOME"]) {
    assert.ok(helpOut.includes(token), `--help output should mention ${token}`);
  }

  // Bare invocation and --print produce identical valid JSON.
  const bareOut = execFileSync("/bin/bash", [hookScript], { env, encoding: "utf8" });
  const printOut = execFileSync("/bin/bash", [hookScript, "--print"], { env, encoding: "utf8" });
  assert.equal(printOut, bareOut);
  assert.equal(JSON.parse(printOut).hooks.UserPromptSubmit[0].hooks[0].command, expectedCommand);

  // Lifecycle against a temporary config file with --config.
  const configFile = path.join(fixture, "nested", "hooks.json");

  // --check fails when config does not exist.
  await assert.rejects(run("/bin/bash", [hookScript, "--check", "--config", configFile], env), /does not exist/);

  // --uninstall on missing file is an idempotent no-op.
  await run("/bin/bash", [hookScript, "--uninstall", "--config", configFile], env);

  // --write creates parent directory and writes valid hook JSON.
  await run("/bin/bash", [hookScript, "--write", "--config", configFile], env);
  await run("/bin/bash", [hookScript, "--check", "--config", configFile], env);

  // Second --write is idempotent (no duplicate entry).
  await run("/bin/bash", [hookScript, "--write", "--config", configFile], env);
  const afterSecondWrite = JSON.parse(await readFile(configFile, "utf8"));
  assert.equal(afterSecondWrite.hooks.UserPromptSubmit.length, 1);
  assert.equal(afterSecondWrite.hooks.UserPromptSubmit[0].hooks.length, 1);
  assert.equal(afterSecondWrite.hooks.UserPromptSubmit[0].hooks[0].command, expectedCommand);

  // --uninstall removes the hook idempotently, and --check then fails.
  await run("/bin/bash", [hookScript, "--uninstall", "--config", configFile], env);
  await assert.rejects(run("/bin/bash", [hookScript, "--check", "--config", configFile], env), /not configured/);
  await run("/bin/bash", [hookScript, "--uninstall", "--config", configFile], env);

  // Preserves unrelated top-level keys, other hook events, and other UserPromptSubmit hooks.
  const existingConfig = {
    version: 1,
    hooks: {
      PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "/usr/local/bin/audit.sh" }] }],
      UserPromptSubmit: [
        {
          matcher: ".*",
          hooks: [{ type: "command", command: "/usr/local/bin/user-hook.sh", timeout: 3 }]
        }
      ]
    }
  };
  await writeFile(configFile, `${JSON.stringify(existingConfig, null, 2)}\n`);
  await run("/bin/bash", [hookScript, "--write", `--config=${configFile}`], env);
  await run("/bin/bash", [hookScript, "--check", "--config", configFile], env);
  const merged = JSON.parse(await readFile(configFile, "utf8"));
  assert.equal(merged.version, 1);
  assert.deepEqual(merged.hooks.PreToolUse, existingConfig.hooks.PreToolUse);
  assert.equal(merged.hooks.UserPromptSubmit.length, 2);
  assert.equal(merged.hooks.UserPromptSubmit[0].hooks[0].command, "/usr/local/bin/user-hook.sh");
  assert.equal(merged.hooks.UserPromptSubmit[1].hooks[0].command, expectedCommand);

  // --uninstall removes only our hook and preserves unrelated hooks.
  await run("/bin/bash", [hookScript, "--uninstall", "--config", configFile], env);
  const afterUninstall = JSON.parse(await readFile(configFile, "utf8"));
  assert.deepEqual(afterUninstall, existingConfig);

  // Respects CODEX_HOME when --config is omitted.
  const codexHome = path.join(fixture, "custom-codex-home");
  await run("/bin/bash", [hookScript, "--write"], { ...env, CODEX_HOME: codexHome });
  await run("/bin/bash", [hookScript, "--check"], { ...env, CODEX_HOME: codexHome });
  assert.equal(
    JSON.parse(await readFile(path.join(codexHome, "hooks.json"), "utf8")).hooks.UserPromptSubmit[0].hooks[0].command,
    expectedCommand
  );

  // Fails closed on invalid JSON without modifying the file.
  const brokenConfig = path.join(fixture, "broken.json");
  await writeFile(brokenConfig, "{not-json\n");
  for (const flag of ["--check", "--write", "--uninstall"]) {
    await assert.rejects(run("/bin/bash", [hookScript, flag, "--config", brokenConfig], env), /Invalid JSON/);
  }
  assert.equal(await readFile(brokenConfig, "utf8"), "{not-json\n");

  // Rejects conflicting or invalid flags with exit code 2.
  await assert.rejects(run("/bin/bash", [hookScript, "--write", "--uninstall"], env), /exited 2/);
  await assert.rejects(run("/bin/bash", [hookScript, "--unknown-flag"], env), /exited 2/);
  await assert.rejects(run("/bin/bash", [hookScript, "--config"], env), /exited 2/);
});

test("sealed upgrade presents the installed runtime manifest path unless given a different one", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "codex-java-lsp-upgrade-manifest-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const installer = readFileSync(path.join(projectRoot, "install-runtime.sh"), "utf8");
  const start = installer.indexOf("upgrade_runtime_manifest() {");
  const end = installer.indexOf("\n}\n", start);
  assert.ok(start >= 0 && end > start);
  const fn = installer.slice(start, end + "\n}".length);
  const runtime = path.join(root, "runtime");
  const installed = path.join(runtime, "state", "runtime.json");
  await mkdir(path.dirname(installed), { recursive: true });
  await writeFile(installed, '{"schema":"ilv2-mac-runtime/v1"}\n');
  const frozenCopy = path.join(root, "frozen.json");
  await writeFile(frozenCopy, '{"schema":"ilv2-mac-runtime/v1"}\n');
  const other = path.join(root, "other.json");
  await writeFile(other, '{"schema":"ilv2-mac-runtime/v1","execPath":"/elsewhere"}\n');
  const resolve = async (dir, given) => execFileSync("/bin/bash", ["-c", `set -euo pipefail\n${fn}\nupgrade_runtime_manifest "$1" "$2"`, "_", dir, given], { encoding: "utf8" }).trim();
  assert.equal(await resolve(runtime, ""), installed, "unset defaults to the installed copy");
  assert.equal(await resolve(runtime, installed), installed);
  assert.equal(await resolve(runtime, frozenCopy), installed, "a byte-identical frozen manifest maps to the installed path");
  assert.equal(await resolve(runtime, other), other, "a different manifest is kept, so the state check rejects it");
  assert.equal(await resolve(path.join(root, "absent"), frozenCopy), frozenCopy, "no installed copy: nothing to map to");
});

test("sealed upgrade keeps static options and leaves legacy files intact before backup", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "codex-java-lsp-static-upgrade-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const installer = readFileSync(path.join(projectRoot, "install-runtime.sh"), "utf8");
  const functions = ["inherit_managed_environment", "stage_sealed_upgrade_configuration", "write_state", "write_launch_agent"]
    .map(name => extractBashFunction(installer, name));
  const fixture = path.join(root, "install-fixture.sh");
  const projects = path.join(root, "中文 repo", "projects.json");
  const legacyEnvironment = {
    JAVA_HOME: "/retired/jdk",
    JDTLS_BIN: "/retired/jdtls",
    JAVA_LSP_PROJECT_JAVA_HOME_EXAMPLE: "/retired/project-jdk",
    JAVA_LSP_PREPARED_JAR_INDEX_DIR: "/retired/index",
    GRADLE_USER_HOME: "/retired/gradle",
    JAVA_LSP_BACKGROUND_JVM_OPTIONS: "-Djava.awt.headless=true"
  };
  const legacy = Object.entries(legacyEnvironment).map(([key, value]) => `${key}=${shellValue(value)}`).join("\n");
  await writeFile(fixture, `
    ${installer.slice(0, installer.indexOf("\nusage() {"))}
    ${functions.join("\n")}
    RUNTIME_DIR="$1/runtime"
    STATE_DIR="$RUNTIME_DIR/state"
    LOG_DIR="$1/log"
    LAUNCH_AGENT_LABEL="com.lky.codex-java-lsp-test-static"
    LAUNCH_AGENT_PLIST="$1/agent.plist"
    JAVA_LSP_CACHE_BASE="$1/cache"
    JAVA_LSP_OWNERSHIP_BASE="$1/ownership"
    JAVA_LSP_PROJECTS_JSON="$4"
    JAVA_LSP_IDLE_TTL_MS=19000
    JAVA_LSP_RG_CONCURRENCY=2
    JAVA_LSP_WORKTREE_CACHE_TTL_DAYS=0
    JAVA_LSP_EXPERIMENTAL_SYMBOL_OPS=1
    JAVA_LSP_TELEMETRY_DIR="$1/telemetry"
    MANAGED_INSTANCE_ID="previous-instance"
    NODE_BIN="$2"
    ILV2_NODE_BIN="$NODE_BIN"
    ILV2_RUNTIME_MANIFEST="$1/runtime.json"
    RELEASE_DIR="$3"
    ${legacy.split("\n").map(line => `export ${line}`).join("\n")}
    mkdir -p "$STATE_DIR"
    write_state
    write_launch_agent
    cp "$STATE_DIR/daemon.env" "$1/fresh.env"
    cp "$LAUNCH_AGENT_PLIST" "$1/fresh.plist"

    awk '!/^JAVA_LSP_TELEMETRY_DIR=/' "$1/fresh.env" >"$STATE_DIR/daemon.env"
    cat <<'EOF' >>"$STATE_DIR/daemon.env"
${legacy}
EOF
    ${Object.entries(legacyEnvironment).map(([key, value]) => `/usr/bin/plutil -insert EnvironmentVariables.${key} -string ${shellValue(value)} "$LAUNCH_AGENT_PLIST"`).join("\n")}
    cp "$STATE_DIR/daemon.env" "$1/predecessor.env"
    cp "$LAUNCH_AGENT_PLIST" "$1/predecessor.plist"
    UPGRADE_FROM_RELEASE="$RELEASE_DIR"
    RELEASE_DIR="$1/new-release"
    MANAGED_INSTANCE_ID="next-instance"
    CANDIDATE_STATE="$STATE_DIR/candidate.env"
    CANDIDATE_PLIST="$1/candidate.plist"
    JAVA_LSP_PROJECTS_JSON="$1/unrelated.json"
    JAVA_LSP_WORKTREE_CACHE_TTL_DAYS=1
    JAVA_LSP_RG_CONCURRENCY=99
    JAVA_LSP_CACHE_UNPINNED_MAX_BYTES=1
    stage_sealed_upgrade_configuration
  `);
  execFileSync("/bin/bash", [fixture, root, process.execPath, projectRoot, projects],
    { env: { PATH: process.env.PATH, HOME: root }, encoding: "utf8" });
  const env = name => readFile(path.join(root, name), "utf8");
  const plist = file => JSON.parse(execFileSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", path.join(root, file)], { encoding: "utf8" }));
  for (const [stateFile, plistFile, instance] of [
    ["fresh.env", "fresh.plist", "previous-instance"],
    ["runtime/state/candidate.env", "candidate.plist", "next-instance"]
  ]) {
    const state = await env(stateFile);
    const { EnvironmentVariables: variables } = plist(plistFile);
    for (const key of Object.keys(legacyEnvironment)) {
      assert.doesNotMatch(state, new RegExp(`^${key}=`, "m"));
      assert.equal(Object.hasOwn(variables, key), false, key);
    }
    assert.match(state, new RegExp(`^JAVA_LSP_HTTP_INSTANCE_ID=${instance}$`, "m"));
    assert.match(state, new RegExp(`^JAVA_LSP_TELEMETRY_DIR=${escapeRegex(path.join(root, "telemetry"))}$`, "m"));
    assert.equal(variables.JAVA_LSP_HTTP_INSTANCE_ID, instance);
    assert.equal(variables.JAVA_LSP_PROJECTS_JSON, projects);
    assert.equal(variables.JAVA_LSP_IDLE_TTL_MS, "19000");
    assert.equal(variables.JAVA_LSP_RG_CONCURRENCY, "2");
    assert.match(state, /^JAVA_LSP_RG_CONCURRENCY=2$/m);
    assert.match(state, /^JAVA_LSP_WORKTREE_CACHE_TTL_DAYS=0$/m);
    assert.doesNotMatch(state, /^JAVA_LSP_CACHE_UNPINNED_MAX_BYTES=/m);
    assert.equal(variables.JAVA_LSP_EXPERIMENTAL_SYMBOL_OPS, "1");
    assert.equal(variables.JAVA_LSP_TELEMETRY_DIR, path.join(root, "telemetry"));
  }
  assert.equal(plist("candidate.plist").ProgramArguments[3], path.join(root, "new-release/dist/http-server.js"));
  assert.equal(await env("runtime/state/daemon.env"), await env("predecessor.env"));
  assert.equal(await env("agent.plist"), await env("predecessor.plist"));
  assert.match(await env("predecessor.env"), /GRADLE_USER_HOME=/);
  assert.equal(plist("predecessor.plist").EnvironmentVariables.JDTLS_BIN, "/retired/jdtls");
});
