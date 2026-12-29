import assert from "node:assert/strict";
import test from "node:test";
import type { ImpactOptions, ResolvedAnchor, RgPlanSection } from "../agent-types.js";
import { genericJavaPolicy } from "../routing-policy.js";
import { DeadlineBudget } from "../runtime/deadline-budget.js";
import { JavaIntelligenceError } from "../runtime/intelligence-error.js";
import { RgRunner } from "../search/rg-runner.js";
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

const anchor: ResolvedAnchor = {
  id: "A1",
  absolutePath: "/repo/src/main/java/demo/OrderService.java",
  path: "src/main/java/demo/OrderService.java",
  module: ".",
  sourceSet: "main",
  line: 1,
  column: 1,
  profile: "service",
  symbolName: "OrderService",
  className: "OrderService",
  kind: "class"
};

const invalidSection: RgPlanSection = {
  anchorId: "A2",
  category: "java",
  reason: "invalid attribution fixture",
  pattern: "OrderService",
  paths: ["src/main/java"],
  globs: ["*.java"]
};

function isInvalidInput(error: unknown): boolean {
  return error instanceof JavaIntelligenceError && error.code === "INVALID_INPUT";
}

test("rg summary rejects an unknown anchor instead of attributing it to A1", () => {
  assert.throws(
    () => summaryFromSearchResult({
      policy: genericJavaPolicy,
      repoRoot: "/repo",
      section: invalidSection,
      result: {
        files: [],
        completion: "COMPLETE",
        rawBytes: 0,
        totalMatches: 0,
        elapsedMs: 0
      },
      anchors: [anchor],
      options
    }),
    isInvalidInput
  );
});

test("rg execution rejects an unknown anchor before running the section", async () => {
  let loadCalls = 0;

  await assert.rejects(
    executeRgPlan({
      plan: [invalidSection],
      options,
      anchors: [anchor],
      concurrency: 1,
      loadSummary: async () => {
        loadCalls += 1;
        return {
          rawBytes: 0,
          totalMatches: 0,
          elapsedMs: 0,
          files: [],
          cacheHit: false,
          commandStarted: false,
          completion: "COMPLETE"
        };
      }
    }),
    isInvalidInput
  );
  assert.equal(loadCalls, 0);
});

test("rg summary and execution reject a missing anchor instead of defaulting to A1", async () => {
  const missingSection: RgPlanSection = { ...invalidSection, anchorId: undefined };
  assert.throws(
    () => summaryFromSearchResult({
      policy: genericJavaPolicy,
      repoRoot: "/repo",
      section: missingSection,
      result: {
        files: [],
        completion: "COMPLETE",
        rawBytes: 0,
        totalMatches: 0,
        elapsedMs: 0
      },
      anchors: [anchor],
      options
    }),
    isInvalidInput
  );

  let loadCalls = 0;
  await assert.rejects(
    executeRgPlan({
      plan: [missingSection],
      options,
      anchors: [anchor],
      concurrency: 1,
      loadSummary: async () => {
        loadCalls += 1;
        return {
          rawBytes: 0,
          totalMatches: 0,
          elapsedMs: 0,
          files: [],
          cacheHit: false,
          commandStarted: false,
          completion: "COMPLETE"
        };
      }
    }),
    isInvalidInput
  );
  assert.equal(loadCalls, 0);
});

test("rg telemetry counts missing-root skips separately from cached and attempted sections", async () => {
  const repoRoot = process.cwd();
  const attempted = new RgRunner();
  attempted.run = async () => ({ files: [], commandStarted: true, completion: "PARTIAL_TIMEOUT", rawBytes: 0, totalMatches: 0, elapsedMs: 0 });
  const budget = DeadlineBudget.fromTimeout(2, () => 0).forStage(2, 1);
  const section: RgPlanSection = { ...invalidSection, anchorId: anchor.id };
  const missing = { ...section, paths: ["src/agent-router/not-a-search-root-缺失"] };
  const cached = { ...missing, reason: "cached" };
  const run = (plan: readonly RgPlanSection[]) => executeRgPlan({
    plan, options, anchors: [anchor], concurrency: 2, budget,
    async loadSummary(item) {
      if (item === cached) {
        return { files: [], completion: "COMPLETE", rawBytes: 0, totalMatches: 0, elapsedMs: 0, cacheHit: true, commandStarted: true };
      }
      const result = await runRgSection({ repoRoot, section: item, budget, runner: attempted });
      return summaryFromSearchResult({ policy: genericJavaPolicy, repoRoot, section: item, result, anchors: [anchor], options });
    }
  });
  const diagnostics = (error = false) => buildImpactDetail({ args: {}, value: undefined, elapsedMs: 0, error });

  await withTelemetryRequestScope(async () => {
    const result = await run([missing, missing, { ...section, paths: ["."] }, cached]);
    assert.equal(result.commandCount, 1);
    assert.deepEqual(result.sections.map(item => item.commandCount), [0, 0, 1, 0]);
    assert.deepEqual(result.sections.map(item => item.completion), ["FAILED", "FAILED", "PARTIAL_TIMEOUT", "COMPLETE"]);
    assert.equal(result.completion, "FAILED");
    assert.equal(diagnostics().rgSectionsSkipped, 2);
  });
  await withTelemetryRequestScope(async () => {
    await run([cached]);
    assert.equal(diagnostics().rgSectionsSkipped, 0);
  });
  await withTelemetryRequestScope(async () => {
    await assert.rejects(run([invalidSection]), isInvalidInput);
    assert.equal(diagnostics(true).rgSectionsSkipped, undefined);
  });
  await withTelemetryRequestScope(async () => {
    await assert.rejects(run([missing, invalidSection]), isInvalidInput);
    assert.equal(diagnostics(true).rgSectionsSkipped, 1);
  });
});
