import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import type { ImpactOptions, ResolvedAnchor, RgPlanSection } from "../agent-types.js";
import { genericJavaPolicy } from "../routing-policy.js";
import { DeadlineBudget } from "../runtime/deadline-budget.js";
import { JavaIntelligenceError } from "../runtime/intelligence-error.js";
import { GenerationRgCache } from "../search/rg-cache.js";
import { RgRunner } from "../search/rg-runner.js";
import type { SearchResult } from "../search/search-types.js";
import { buildImpactDetail, withTelemetryRequestScope } from "../telemetry/impact-telemetry.js";
import { executeRgPlan, runRgSection } from "./rg-execution.js";
import { summaryFromSearchResult } from "./rg-plan.js";

const options: ImpactOptions = {
  anchors: [],
  mode: "balanced",
  profile: "service",
  semanticPolicy: "fast",
  testReadMode: "defer",
  focusModules: [],
  excludeModules: [],
  taskKeywords: [],
  crossModulePolicy: "auto"
};

const relativeFile = "OrderService.java";
const emptySearch: SearchResult = {
  files: [], rawBytes: 0, totalMatches: 0, elapsedMs: 0, completion: "COMPLETE"
};

function section(pattern: string): RgPlanSection {
  return {
    anchorId: "A1", category: "java", reason: pattern, pattern, paths: ["."], globs: ["*.java"]
  };
}

function anchorAt(repoRoot: string): ResolvedAnchor {
  return {
    id: "A1", absolutePath: path.join(repoRoot, relativeFile), path: relativeFile,
    module: ".", sourceSet: "main", line: 1, column: 1, profile: "service",
    symbolName: "OrderService", className: "OrderService", kind: "class"
  };
}

function searchFixture(t: TestContext) {
  const repoRoot = mkdtempSync(path.join(tmpdir(), "rg-execution-"));
  t.after(() => rmSync(repoRoot, { recursive: true, force: true }));
  const script = path.join(repoRoot, "fake-rg.mjs");
  const launches = path.join(repoRoot, "launches.txt");
  const prefix = "// 中文𠮷 ";
  const source = prefix + "OrderService\n";
  writeFileSync(path.join(repoRoot, relativeFile), source);
  const event = {
    type: "match",
    data: {
      path: { text: relativeFile },
      lines: { text: source },
      line_number: 1,
      submatches: [{ start: Buffer.byteLength(prefix) }]
    }
  };
  writeFileSync(script, `
import { appendFileSync } from "node:fs";
const pattern = process.argv[process.argv.indexOf("-e") + 1];
appendFileSync(${JSON.stringify(launches)}, pattern + "\\n");
console.log(${JSON.stringify(JSON.stringify(event))});
`);
  return {
    repoRoot, launches,
    runner: new RgRunner({ binary: process.execPath, prefixArgs: [script] })
  };
}

test("an expired queue retains completed rg evidence and starts no more commands", async t => {
  const { repoRoot, launches, runner } = searchFixture(t);
  const anchors = [anchorAt(repoRoot)];
  const plan = [section("first"), section("second"), section("third")];
  const loaded: string[] = [];
  const cache = new GenerationRgCache(60_000);
  let now = 0;
  const parentBudget = DeadlineBudget.fromTimeout(12_000, () => now);
  const budget = parentBudget.forStage(12_000, 500);
  const { result, skipped } = await withTelemetryRequestScope(async () => {
    const result = await executeRgPlan({
      plan, options, anchors, concurrency: 1,
      budget, parentBudget,
      async loadSummary(item) {
        loaded.push(item.pattern);
        const raw = await runRgSection({ repoRoot, section: item, budget, runner });
        cache.set(item.pattern, 1, raw);
        // This command has closed. The remaining sections are still waiting for its slot.
        now = 11_500;
        return summaryFromSearchResult({ policy: genericJavaPolicy, repoRoot, section: item, result: raw, anchors, options });
      }
    });
    const { rgSectionsSkipped: skipped } = buildImpactDetail({ args: {}, value: undefined, elapsedMs: 0, error: false });
    return { result, skipped };
  });

  assert.equal(parentBudget.remainingMs(), 500);
  assert.equal(skipped, 2);
  assert.deepEqual(loaded, ["first"]);
  assert.equal(readFileSync(launches, "utf8"), "first\n");
  assert.equal(result.commandCount, 1);
  assert.equal(result.completion, "PARTIAL_TIMEOUT");
  assert.equal(result.totalMatches, 1);
  assert.equal(result.files.length, 1);
  assert.deepEqual(result.evidenceMatches.map(({ file, anchorId, category }) => ({
    path: file.path, positions: file.positions, anchorId, category
  })), [{
    path: relativeFile, positions: [{ line: 1, column: 9 }], anchorId: "A1", category: "java"
  }]);
  assert.deepEqual(result.sections.map(({ reason, commandCount, completion }) => ({ reason, commandCount, completion })), [
    { reason: "first", commandCount: 1, completion: "COMPLETE" },
    { reason: "second", commandCount: 0, completion: "PARTIAL_TIMEOUT" },
    { reason: "third", commandCount: 0, completion: "PARTIAL_TIMEOUT" }
  ]);
  assert.equal(cache.get("first", 1)?.completion, "COMPLETE");
  assert.equal(cache.get("second", 1), undefined);
  assert.equal(cache.get("third", 1), undefined);
});

test("concurrent searches keep both admitted results when the queue expires", async t => {
  const { repoRoot, launches, runner } = searchFixture(t);
  const anchors = [anchorAt(repoRoot)];
  const plan = [section("first"), section("second"), section("third")];
  let now = 0;
  const parentBudget = DeadlineBudget.fromTimeout(12_000, () => now);
  const budget = parentBudget.forStage(12_000, 500);
  let finished = 0;
  let release: (() => void) | undefined;
  const runningFinished = new Promise<void>(resolve => { release = resolve; });
  const result = await executeRgPlan({
    plan, options, anchors, concurrency: 2, budget, parentBudget,
    async loadSummary(item) {
      const raw = await runRgSection({ repoRoot, section: item, budget, runner });
      if (++finished === 2) {
        now = 11_500;
        release?.();
      }
      await runningFinished;
      return summaryFromSearchResult({ policy: genericJavaPolicy, repoRoot, section: item, result: raw, anchors, options });
    }
  });

  assert.deepEqual(readFileSync(launches, "utf8").trim().split("\n").sort(), ["first", "second"]);
  assert.equal(result.commandCount, 2);
  assert.equal(result.evidenceMatches.length, 2);
  assert.equal(result.completion, "PARTIAL_TIMEOUT");
  assert.deepEqual(result.sections.map(item => item.completion), ["COMPLETE", "COMPLETE", "PARTIAL_TIMEOUT"]);
});

test("rg launch admission shares the stage clock at the finalization reserve boundary", async () => {
  const repoRoot = process.cwd();
  const runner = new RgRunner();
  const observedBudget: Array<{ deadline: number; remaining: number }> = [];
  runner.run = async (_query, budget) => {
    observedBudget.push({ deadline: budget.deadlineAtMs, remaining: budget.remainingMs() });
    return emptySearch;
  };
  let now = 0;
  const parentBudget = DeadlineBudget.fromTimeout(2_000, () => now);
  const budget = parentBudget.forStage(2_000, 500);
  const run = () => runRgSection({ repoRoot, section: section("OrderService"), budget, runner });

  now = 1_499;
  assert.equal((await run()).completion, "COMPLETE");
  now = 1_500;
  assert.equal((await run()).completion, "PARTIAL_TIMEOUT");
  now = 1_501;
  assert.equal((await run()).completion, "PARTIAL_TIMEOUT");
  assert.deepEqual(observedBudget, [{ deadline: 1_500, remaining: 1 }]);
});

test("complete cached evidence contributes zero commands and an empty queue remains complete", async () => {
  const repoRoot = process.cwd();
  const anchors = [anchorAt(repoRoot)];
  const plan = [section("cached-first"), section("cached-second")];
  const cache = new GenerationRgCache(60_000);
  const cachedResult: SearchResult = {
    ...emptySearch, rawBytes: 100, totalMatches: 1, commandStarted: true,
    files: [{ absolutePath: path.join(repoRoot, relativeFile), matchCount: 1, positions: [{ line: 1, column: 1 }] }]
  };
  for (const item of plan) cache.set(item.pattern, 1, cachedResult);
  let loads = 0;
  const parentBudget = DeadlineBudget.fromTimeout(2_000, () => 0);
  const budget = parentBudget.forStage(2_000, 500);
  const run = (items: readonly RgPlanSection[]) => executeRgPlan({
    plan: items, options, anchors, concurrency: 2,
    budget, parentBudget,
    async loadSummary(item) {
      loads += 1;
      const cached = cache.get(item.pattern, 1);
      assert.ok(cached);
      return { ...summaryFromSearchResult({ policy: genericJavaPolicy, repoRoot, section: item, result: cached, anchors, options }), cacheHit: true };
    }
  });

  const empty = await run([]);
  assert.equal(loads, 0);
  assert.equal(empty.commandCount, 0);
  assert.equal(empty.completion, "COMPLETE");
  assert.deepEqual(empty.sections, []);
  const hit = await run(plan);
  assert.equal(loads, 2);
  assert.equal(hit.commandCount, 0);
  assert.equal(hit.completion, "COMPLETE");
  assert.equal(hit.totalMatches, 2);
  assert.deepEqual(hit.sections.map(item => [item.commandCount, item.cacheHits]), [[0, 1], [0, 1]]);
});

test("a section with no existing search roots contributes zero commands", async () => {
  const repoRoot = process.cwd();
  const anchors = [anchorAt(repoRoot)];
  const item = { ...section("missing-root"), paths: [] };
  const runner = new RgRunner();
  runner.run = async () => assert.fail("empty roots must not reach the runner");
  const budget = DeadlineBudget.fromTimeout(2_000, () => 0);
  const result = await executeRgPlan({
    plan: [item], options, anchors, concurrency: 1,
    async loadSummary(current) {
      const raw = await runRgSection({ repoRoot, section: current, budget, runner });
      return summaryFromSearchResult({ policy: genericJavaPolicy, repoRoot, section: current, result: raw, anchors, options });
    }
  });

  assert.equal(result.commandCount, 0);
  assert.equal(result.sections[0]?.commandCount, 0);
  assert.equal(result.completion, "COMPLETE");
});

test("S4 a missing planned root cannot be cached as a complete negative search", async () => {
  const repoRoot = process.cwd();
  const item = { ...section("missing-root"), paths: ["absent-search-root-for-s4"] };
  const runner = new RgRunner();
  runner.run = async () => assert.fail("a missing search root must not reach the runner");
  const budget = DeadlineBudget.fromTimeout(2_000, () => 0);
  const result = await runRgSection({ repoRoot, section: item, budget, runner });
  assert.equal(result.commandStarted, false);
  assert.equal(result.completion, "FAILED");
  const cache = new GenerationRgCache(60_000);
  cache.set(item.pattern, 1, result);
  assert.ok(!cache.get(item.pattern, 1));
});

for (const code of ["CANCELLED", "DEADLINE_EXCEEDED"] as const) {
  test(`rg queue propagates ${code} when the parent stops during a running section`, async () => {
    const repoRoot = process.cwd();
    const anchors = [anchorAt(repoRoot)];
    const plan = [section("running"), section("queued")];
    const controller = new AbortController();
    const { signal } = controller;
    const loaded: string[] = [];
    let now = 0;
    const parentBudget = DeadlineBudget.fromTimeout(2_000, () => now);
    const budget = parentBudget.forStage(2_000, 500);
    const execution = executeRgPlan({
      plan, options, anchors, concurrency: 1,
      budget, parentBudget, signal,
      async loadSummary(item) {
        loaded.push(item.pattern);
        if (code === "CANCELLED") controller.abort();
        else now = 2_000;
        return summaryFromSearchResult({ policy: genericJavaPolicy, repoRoot, section: item, result: emptySearch, anchors, options });
      }
    });
    await assert.rejects(execution, (error: unknown) => error instanceof JavaIntelligenceError && error.code === code);
    assert.deepEqual(loaded, ["running"]);
  });
}
