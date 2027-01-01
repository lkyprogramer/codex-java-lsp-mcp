// input: A diagnostic cold benchmark JSON generated with exactly 20 attempts per scenario.
// output: Machine-readable PASS summary, or a non-zero exit with the first semantic drift.
// pos: Task 36 reproducible determinism command.
import { readFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { verifyImpactDeterminismPayload } from "./determinism.js";

try {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      input: { type: "string" },
      "expected-runs": { type: "string" }
    },
    strict: true,
    allowPositionals: false
  });
  for (const [key, value] of Object.entries(values)) {
    if (value?.startsWith("--")) throw new Error(`invalid argument sequence near --${key}`);
  }
  if (!values.input) throw new Error("--input is required");
  const input = path.resolve(values.input);
  const expectedRuns = positiveInteger(values["expected-runs"] ?? "20", "--expected-runs");
  const payload = JSON.parse(readFileSync(input, "utf8")) as unknown;
  const summary = verifyImpactDeterminismPayload(payload, expectedRuns);
  process.stdout.write(`${JSON.stringify({ version: 1, input, ...summary, gate: "PASS" }, null, 2)}\n`);
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`determinism gate failed: ${message}\n`);
  process.exitCode = 1;
}

function positiveInteger(raw: string, name: string): number {
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) throw new Error(`${name} must be a positive integer`);
  return value;
}
