// input: benchmark driver calls for tracker signal injection, query suites, percentiles, rounding, and entrypoint checks.
// output: shared internal benchmark utilities reusing nearest-rank percentile from telemetry-stats.
// pos: internal helper module consolidated from measure-query-load, measure-request-load, and task36-mutation-matrix.
import { randomBytes } from "node:crypto";
import { realpathSync } from "node:fs";
import { FSEVENT_FLAGS, type TrackerSourceFactory } from "../java-index/snapshot/workspace-tracker.js";
import { percentile as sortedPercentile } from "../telemetry/telemetry-stats.js";

const FILE_MODIFIED = 0x1000 | FSEVENT_FLAGS.ItemIsFile;

export type LoadQuery = { kind: string; mode: "auto" | "exact" | "text"; query: string };

export const SYNTHETIC_QUERIES: readonly LoadQuery[] = [
  { kind: "rare-fqn", mode: "exact", query: "com.synth.p00000.Service00000" },
  { kind: "common-word", mode: "text", query: "order" },
  { kind: "broad", mode: "text", query: "order refund ledger payment" },
  { kind: "fuzzy", mode: "auto", query: "refundOrder" }
];

/** Signals are injected: edits are made and announced directly by the benchmark driver. */
export function injectedSource(): { factory: TrackerSourceFactory; emit(file: string): void } {
  let onSignal: ((flags: number, file: string) => void) | undefined;
  return {
    factory: async listener => {
      onSignal = listener;
      return { epoch: randomBytes(16).toString("hex"), fence: async () => {}, stop: async () => {}, closed: new Promise<void>(() => {}) };
    },
    emit: file => {
      if (!onSignal) throw new Error("tracker source not started");
      onSignal(FILE_MODIFIED, file);
    }
  };
}

/** Nearest-rank percentile for an unsorted array (0..100 scale); 0 for an empty array. */
export function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sortedPercentile(sorted, p / 100);
}

export function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

export function isMainModule(moduleFilename: string): boolean {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(moduleFilename);
  } catch {
    return false;
  }
}
