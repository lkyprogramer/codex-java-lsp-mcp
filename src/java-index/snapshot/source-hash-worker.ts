// Keep short-lived readers independent of the SQL builder and parser.
import { createHash } from "node:crypto";
import { closeSync, fstatSync, openSync, readSync, statSync } from "node:fs";
import { parentPort, workerData } from "node:worker_threads";
import { hashSourcesSync, statKey } from "../source-capture.js";

export type HashSourcesStep = { step: "hash-sources"; root: string; paths: string[] } | { step: "seed-digest"; file: string };

/** One bounded buffer, even for a multi-GB sibling database. */
export function seedDigest(file: string) {
  const fd = openSync(file, "r");
  try {
    const key = statKey(fstatSync(fd, { bigint: true }));
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    const hash = createHash("sha256");
    for (let bytes = readSync(fd, buffer); bytes > 0; bytes = readSync(fd, buffer)) hash.update(buffer.subarray(0, bytes));
    if (key !== statKey(fstatSync(fd, { bigint: true })) || key !== statKey(statSync(file, { bigint: true }))) {
      throw new Error("seed database changed during digest");
    }
    return { file, key, sha256: hash.digest("hex") };
  } finally { closeSync(fd); }
}

if (parentPort && workerData) {
  const step = workerData as HashSourcesStep;
  parentPort.postMessage({ value: step.step === "seed-digest" ? seedDigest(step.file) : hashSourcesSync(step.root, step.paths) });
}
