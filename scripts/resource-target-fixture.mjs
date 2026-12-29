#!/usr/bin/env node
// Test-only target for the isolated resource runners; always executes from the detached candidate clone.
import { setTimeout as delay } from "node:timers/promises";

if (process.argv[2] === "observer") {
  const { startBenchmarkProcessResourceObserverFromEnvironment } = await import("../dist/benchmark/process-resource-observer.js");
  const observer = startBenchmarkProcessResourceObserverFromEnvironment("runner-test", "PRESENT");
  observer.recordQueueDepth("java-index:test", 1);
  await delay(250);
  await observer.stop();
} else {
  await delay(80);
}
