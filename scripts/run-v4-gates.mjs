#!/usr/bin/env node
// input: --profile pr|nightly|release
// output: isolated gate run plus a raw SHA-256 of stdout/stderr.
// pos: V5R Phase 0. Profiles must execute different argv, not three identical full wrappers.
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { verifyRuntime } from "./ilv2-mac-contracts.mjs";

const root = path.resolve(import.meta.dirname, "..");

/**
 * Shipped gate-profile table. Tests import this object; do not duplicate it.
 * pr: unit tests only. nightly: isolated full. release: full + HTTP smoke.
 */
export const GATE_PROFILES = {
  pr: {
    description: "PR-fast: repo hygiene + lint, then isolated compile + dist unit tests (no script suite, no smoke)",
    steps: [
      // Cheap static checks first: each freezes existing debt in a committed baseline and fails only on new debt.
      { args: ["scripts/check-repo-hygiene.mjs"] },
      { args: ["node_modules/eslint/bin/eslint.js", "src"] },
      {
        args: [
          "scripts/run-isolated-validation.mjs",
          "--profile",
          "targeted",
          "--",
          "node",
          "--test",
          "--test-concurrency=1",
          "dist/**/*.test.js"
        ]
      }
    ]
  },
  nightly: {
    description: "nightly: isolated full (unit tests + script tests + stdio smoke)",
    steps: [
      { args: ["scripts/run-isolated-validation.mjs", "--profile", "full", "--development-only"] }
    ]
  },
  release: {
    description: "release: isolated full plus HTTP five-tool smoke",
    steps: [
      { args: ["scripts/run-isolated-validation.mjs", "--profile", "full", "--development-only"] },
      {
        args: [
          "scripts/run-isolated-validation.mjs",
          "--profile",
          "targeted",
          "--",
          "node",
          "scripts/run-v4-http-smoke.mjs"
        ]
      }
    ]
  }
};

function parseCli(args) {
  let values;
  try {
    ({ values } = parseArgs({
      args,
      options: { profile: { type: "string", default: "pr" }, output: { type: "string" } },
      strict: true,
      allowPositionals: false
    }));
  } catch (error) {
    throw new Error(`unknown argument: ${error.message}`, { cause: error });
  }
  if (!GATE_PROFILES[values.profile]) throw new Error(`--profile must be ${Object.keys(GATE_PROFILES).join("|")}`);
  return { profile: values.profile, output: values.output };
}

async function runStep(args) {
  const chunks = [];
  const child = spawn(process.execPath, args, { cwd: root, env: process.env });
  child.stdout.on("data", chunk => {
    chunks.push(chunk);
    process.stdout.write(chunk);
  });
  child.stderr.on("data", chunk => {
    chunks.push(chunk);
    process.stderr.write(chunk);
  });
  const code = await new Promise(resolve => child.once("exit", resolve));
  return { code, raw: Buffer.concat(chunks) };
}

async function main() {
  await verifyRuntime();
  const cli = parseCli(process.argv.slice(2));
  const selected = GATE_PROFILES[cli.profile];
  const chunks = [];
  let code = 0;
  for (const step of selected.steps) {
    const result = await runStep(step.args);
    chunks.push(result.raw);
    if (result.code !== 0) {
      code = typeof result.code === "number" ? result.code : 1;
      break;
    }
  }
  const raw = Buffer.concat(chunks);
  const hash = createHash("sha256").update(raw).digest("hex");
  const summary = {
    schemaVersion: "v5r-gate-profile/v1",
    profile: cli.profile,
    description: selected.description,
    steps: selected.steps.map(step => step.args),
    exitCode: code,
    rawSha256: hash,
    bytes: raw.length
  };
  const text = `${JSON.stringify(summary, null, 2)}\n`;
  if (cli.output) await writeFile(cli.output, text);
  process.stdout.write(text);
  if (code !== 0) process.exitCode = code;
}

if (process.argv[1] && path.resolve(process.argv[1]) === import.meta.filename) {
  main().catch(error => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
