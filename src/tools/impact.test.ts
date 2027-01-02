import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";
import {
  IMPACT_DEADLINE_MS_ERROR,
  IMPACT_DETAIL_DESCRIPTION,
  IMPACT_READ_PLAN_MAX_ITEMS_ERROR,
  IMPACT_SEMANTIC_POLICY_DESCRIPTION,
  JAVA_IMPACT_TOOL_DESCRIPTION,
  impactAdvertisedSchema,
  impactSchema,
  javaImpact
} from "./impact.js";
import type { ToolContext } from "./context.js";
import type { ImpactOptions, ImpactResult } from "../agent-types.js";
import { JavaIntelligenceError } from "../runtime/intelligence-error.js";
import { DeadlineBudget } from "../runtime/deadline-budget.js";
import { createRequestContext, defaultDeadlineMs, type RequestContext } from "../runtime/request-context.js";
import { NotReadyJavaIndexClient } from "../java-index/snapshot/request-view.js";

test("public impact exposes canonical detail enum and omits legacy verbosity from schema", () => {
  const schema = z.object(impactSchema);
  assert.equal(Object.hasOwn(impactSchema, "detail"), true);
  assert.equal(Object.hasOwn(impactSchema, "verbosity"), false);
  assert.equal(schema.parse({ symbol: "Example" }).detail, undefined);
  for (const detail of ["compact", "summary", "diagnostic"] as const) {
    assert.equal(schema.parse({ symbol: "Example", detail }).detail, detail);
  }
  assert.equal(schema.safeParse({ symbol: "Example", detail: "standard" }).success, false);
});

test("impact accepts canonical detail and legacy verbosity with identical internal mapping and rejects conflicts", async () => {
  const seen: ImpactOptions[] = [];
  const context = capturingContext(seen);
  const baseArgs = {
    anchors: [{ file: "src/main/java/demo/Demo.java", line: 1, column: 1 }],
    semanticPolicy: "fast" as const
  };

  await javaImpact(context, baseArgs);
  await javaImpact(context, { ...baseArgs, detail: "compact" });
  await javaImpact(context, { ...baseArgs, detail: "summary" });
  await javaImpact(context, { ...baseArgs, detail: "diagnostic" });
  await javaImpact(context, { ...baseArgs, verbosity: "compact" });
  await javaImpact(context, { ...baseArgs, verbosity: "standard" });
  await javaImpact(context, { ...baseArgs, verbosity: "diagnostic" });
  await javaImpact(context, { ...baseArgs, detail: "summary", verbosity: "standard" });

  assert.deepEqual(
    seen.map(item => item.verbosity),
    ["compact", "compact", "standard", "diagnostic", "compact", "standard", "diagnostic", "standard"]
  );

  await assert.rejects(
    () => javaImpact(context, { ...baseArgs, detail: "compact", verbosity: "standard" }),
    error => error instanceof JavaIntelligenceError && error.code === "INVALID_INPUT" && /Conflicting detail and legacy verbosity/.test(error.message)
  );
  await assert.rejects(
    () => javaImpact(context, { ...baseArgs, verbosity: "verbose" as never }),
    error => error instanceof JavaIntelligenceError && error.code === "INVALID_INPUT" && /Invalid verbosity/.test(error.message)
  );
});

test("impact accepts one absolute deadline and rejects values above 15 seconds", () => {
  const good = z.object(impactSchema).safeParse({
    file: "src/main/java/demo/Demo.java",
    line: 1,
    column: 1,
    deadlineMs: 5000
  });
  assert.equal(good.success, true);

  const bad = z.object(impactSchema).safeParse({
    file: "src/main/java/demo/Demo.java",
    line: 1,
    column: 1,
    deadlineMs: 15001
  });
  if (bad.success) {
    assert.fail("deadlineMs 15001 must be rejected");
  } else {
    assert.equal(bad.error.issues[0]?.message, IMPACT_DEADLINE_MS_ERROR);
  }
});

test("impact rejects oversized readPlanMaxItems with an explicit omit-or-cap hint", () => {
  const bad = z.object(impactSchema).safeParse({
    file: "src/main/java/demo/Demo.java",
    line: 1,
    column: 1,
    readPlanMaxItems: 80
  });
  if (bad.success) {
    assert.fail("readPlanMaxItems 80 must be rejected");
  } else {
    assert.equal(bad.error.issues[0]?.message, IMPACT_READ_PLAN_MAX_ITEMS_ERROR);
  }
});

test("impact exposes exactly one timeout control", () => {
  assert.equal(Object.hasOwn(impactSchema, "deadlineMs"), true);
  assert.equal(Object.hasOwn(impactSchema, "semanticTimeoutMs"), false);
});

test("impact schema describes static behavior and narrows advertised semanticPolicy to auto and fast", () => {
  assert.match(IMPACT_SEMANTIC_POLICY_DESCRIPTION, /auto.*fast.*static/);
  assert.match(IMPACT_SEMANTIC_POLICY_DESCRIPTION, /semantic\.used=false/);
  assert.doesNotMatch(IMPACT_SEMANTIC_POLICY_DESCRIPTION, /required/);
  assert.equal(impactSchema.semanticPolicy.description, IMPACT_SEMANTIC_POLICY_DESCRIPTION);
  assert.equal(impactAdvertisedSchema.semanticPolicy.description, IMPACT_SEMANTIC_POLICY_DESCRIPTION);
  assert.equal(z.object(impactAdvertisedSchema).safeParse({ symbol: "Demo", semanticPolicy: "auto" }).success, true);
  assert.equal(z.object(impactAdvertisedSchema).safeParse({ symbol: "Demo", semanticPolicy: "fast" }).success, true);
  assert.equal(z.object(impactAdvertisedSchema).safeParse({ symbol: "Demo", semanticPolicy: "required" }).success, false);
  assert.equal(z.object(impactSchema).safeParse({ symbol: "Demo", semanticPolicy: "required" }).success, true);
  assert.match(JAVA_IMPACT_TOOL_DESCRIPTION, /static index facts/);
  assert.match(JAVA_IMPACT_TOOL_DESCRIPTION, /Verify call sites in source/);
  const parsed = z.object(impactSchema).parse({
    file: "src/main/java/demo/Demo.java",
    line: 1,
    column: 1
  });
  assert.equal(parsed.semanticPolicy, "auto");
});

test("impact schema omits dead action, duplicate anchorRole, and legacy memory warnings", () => {
  assert.equal(Object.hasOwn(impactSchema, "action"), false);
  assert.equal(Object.hasOwn(impactSchema, "anchorRole"), false);
  const anchorShape = impactSchema.anchors.unwrap().element.shape;
  assert.equal(Object.hasOwn(anchorShape, "role"), true);
  assert.equal(Object.hasOwn(anchorShape, "anchorRole"), false);
  const strictRejected = z.strictObject(impactSchema).safeParse({
    file: "src/main/java/demo/Demo.java",
    line: 1,
    column: 1,
    action: "continue"
  });
  assert.equal(strictRejected.success, false);
  const descriptions = [
    JAVA_IMPACT_TOOL_DESCRIPTION,
    IMPACT_DEADLINE_MS_ERROR,
    IMPACT_READ_PLAN_MAX_ITEMS_ERROR,
    impactSchema.deadlineMs.description ?? "",
    impactSchema.readPlanMaxItems.description ?? "",
    impactSchema.detail.description ?? ""
  ].join("\n");
  assert.doesNotMatch(descriptions, /\b(40|50|80|60000|120000)\b/);
  assert.equal(impactSchema.detail.description, IMPACT_DETAIL_DESCRIPTION);
  for (const token of ["s:startLine", "e:endLine", "b:estimatedBytes", "TGT", "COL", "IMP", "REF", "CFG", "FW", "REL"]) {
    assert.ok(IMPACT_DETAIL_DESCRIPTION.includes(token), `impact detail description must document ${token}`);
  }
});

test("impact keeps internal legacy anchorRole fallback normalization", async () => {
  const seen: ImpactOptions[] = [];
  const context = capturingContext(seen);
  const legacyAnchor = Object.assign({ file: "src/main/java/demo/Demo.java", line: 1, column: 1 }, { anchorRole: "controller" });
  const legacyArgs = Object.assign(args("compact"), { anchorRole: "service", anchors: [legacyAnchor] });
  await javaImpact(context, legacyArgs);
  assert.equal(seen[0]?.profile, "service");
  assert.equal(seen[0]?.anchors[0]?.role, "controller");
});

test("impact preserves budgets for compatible policies and uses the supplied absolute budget", async t => {
  const deadlines: Array<{ policy: string; remaining: number }> = [];
  const context = contextFor("compact");
  const original = context.router.impact.bind(context.router);
  t.mock.method(context.router, "impact", async (options: ImpactOptions, request: RequestContext) => {
    deadlines.push({ policy: options.semanticPolicy, remaining: request.budget.remainingMs() });
    return original(options, request);
  });
  for (const [mode, semanticPolicy] of [["balanced", "auto"], ["balanced", "fast"], ["minimal", "fast"]] as const) {
    await javaImpact(context, { ...args("compact"), mode, semanticPolicy });
    const actual = deadlines.at(-1);
    const expected = defaultDeadlineMs(mode, semanticPolicy);
    assert.equal(actual?.policy, semanticPolicy);
    assert.ok(actual && actual.remaining <= expected && actual.remaining > expected - 100);
  }
  await javaImpact(context, { ...args("compact"), deadlineMs: 15_000 });
  assert.ok((deadlines.at(-1)?.remaining ?? 0) > 14_900);
});

test("java_impact includes request-local timings in diagnostic detail", async () => {
  const standard = await javaImpact(contextFor("standard"), args("standard")) as ImpactResult;
  const diagnostic = await javaImpact(contextFor("diagnostic"), args("diagnostic")) as ImpactResult;

  assert.equal(Object.hasOwn(standard.metrics ?? {}, "phaseMs"), false);
  assert.equal(Object.hasOwn(standard.metrics ?? {}, "cache"), false);
  assert.equal(Object.hasOwn(standard.metrics ?? {}, "sourceFacts"), false);
  assert.equal(standard.cost.resultBytes, Buffer.byteLength(JSON.stringify(standard), "utf8"));
  assert.equal(Object.hasOwn(diagnostic.metrics ?? {}, "phaseMs"), true);
  assert.deepEqual(diagnostic.metrics?.phaseMs, { resolveAnchors: 3 });
  assert.equal(diagnostic.cost.resultBytes, Buffer.byteLength(JSON.stringify(diagnostic), "utf8"));
});

test("java_impact carries the request's held view labels, counted in resultBytes", async () => {
  const indexView = { state: "STALE" as const, workspaceId: "w-demo", snapshotId: "s-held", contentManifestId: "a".repeat(64), bindingVersion: 4, coveredThroughSeq: 9 };
  const context = { ...contextFor("standard"), indexView };
  const out = await javaImpact(context, args("standard")) as ImpactResult & { indexView?: unknown };
  assert.deepEqual(out.indexView, indexView);
  assert.equal(out.cost.resultBytes, Buffer.byteLength(JSON.stringify(out), "utf8"));
  const bare = await javaImpact(contextFor("standard"), args("standard")) as ImpactResult & { indexView?: unknown };
  assert.equal(Object.hasOwn(bare, "indexView"), false, "no view, no labels");
});

test("S4 rechecks the parent deadline after adding the held view to the response", async () => {
  let now = 0;
  const request = createRequestContext({
    repoRoot: "/tmp/demo", repoHash: "demo", generation: 0, freshnessMode: "NORMAL",
    cacheReadAllowed: true, cacheWriteAllowed: true, negativeLookupAllowed: false,
    mode: "balanced", semanticPolicy: "fast", budget: DeadlineBudget.fromTimeout(100, () => now)
  });
  const context: ToolContext = {
    ...contextFor("standard"),
    get indexView() {
      now = 100;
      return undefined;
    }
  };
  await assert.rejects(javaImpact(context, args("standard"), request), { code: "DEADLINE_EXCEEDED" });
});

test("java_impact semanticPolicy=required fails permanently and offers the static migration", async () => {
  const seen: ImpactOptions[] = [];
  await assert.rejects(
    javaImpact(capturingContext(seen), { ...args("compact"), semanticPolicy: "required" }),
    { code: "JDT_REMOVED", message: /semanticPolicy=fast.*static candidates/ }
  );
  assert.deepEqual(seen, []);
});

test("java_impact gates file/line/column and anchors[] targets on static index readiness before routing", async () => {
  const seen: ImpactOptions[] = [];
  const context: ToolContext = {
    ...capturingContext(seen),
    javaIndexClient: new NotReadyJavaIndexClient()
  };
  const request = createRequestContext({
    repoRoot: "/tmp/demo",
    repoHash: "demo",
    generation: 0,
    freshnessMode: "WATCHER_NOT_READY",
    cacheReadAllowed: false,
    cacheWriteAllowed: false,
    negativeLookupAllowed: false,
    mode: "balanced",
    semanticPolicy: "fast",
    budget: DeadlineBudget.fromTimeout(5000)
  });
  for (const target of [
    { file: "src/main/java/demo/Demo.java", line: 1, column: 1 },
    { anchors: [{ file: "src/main/java/demo/Demo.java", line: 1, column: 1 }] }
  ]) {
    await assert.rejects(
      () => javaImpact(context, target, request),
      error => error instanceof JavaIntelligenceError
        && error.code === "INDEX_PARTIAL"
        && error.cause instanceof JavaIntelligenceError
        && error.cause.code === "INDEX_PARTIAL"
    );
  }
  assert.equal(seen.length, 0, "cold NOT_READY index must fail before calling AgentRouter.impact");
});

test("java_impact forwards DeadlineBudget to waitStaticIndexReady and does not alter FRESH/STALE output", async () => {
  const seenBudgets: Array<DeadlineBudget | undefined> = [];
  class ExpiringBuildingClient extends NotReadyJavaIndexClient {
    override async awaitPrewarmReady(options?: { budget?: DeadlineBudget }): Promise<never> {
      seenBudgets.push(options?.budget);
      throw new JavaIntelligenceError("DEADLINE_EXCEEDED", "budget expired");
    }
  }
  const budget = DeadlineBudget.fromTimeout(250);
  const request = createRequestContext({
    repoRoot: "/tmp/demo",
    repoHash: "demo",
    generation: 0,
    freshnessMode: "WATCHER_NOT_READY",
    cacheReadAllowed: false,
    cacheWriteAllowed: false,
    negativeLookupAllowed: false,
    mode: "balanced",
    semanticPolicy: "fast",
    budget
  });
  await assert.rejects(
    () => javaImpact({ ...contextFor("compact"), javaIndexClient: new ExpiringBuildingClient() }, { file: "src/main/java/demo/Demo.java", line: 1, column: 1 }, request),
    error => error instanceof JavaIntelligenceError && error.code === "DEADLINE_EXCEEDED"
  );
  assert.equal(seenBudgets[0], budget);

  class ReadyStubClient extends NotReadyJavaIndexClient {
    override async status() {
      return { state: "READY" as const, indexedGeneration: 1, files: 1, types: 1, methods: 1, edges: 0, snapshotBytes: 0, pendingForeground: 0, pendingBackground: 0, coverage: [], resourceCoverage: [] };
    }
    override async awaitPrewarmReady(): Promise<never> {
      assert.fail("READY index must not await prewarm");
    }
  }
  const indexView = { state: "FRESH" as const, workspaceId: "w-demo", snapshotId: "s-1", contentManifestId: "a".repeat(64), bindingVersion: 1, coveredThroughSeq: 1 };
  const withoutClient = await javaImpact({ ...contextFor("compact"), indexView }, args("compact")) as ImpactResult;
  const withClient = await javaImpact({ ...contextFor("compact"), indexView, javaIndexClient: new ReadyStubClient() }, args("compact")) as ImpactResult;
  assert.deepEqual(withClient, withoutClient);
  assert.equal(withClient.cost.resultBytes, withoutClient.cost.resultBytes);
});

function capturingContext(seen: ImpactOptions[]): ToolContext {
  return {
    repoRoot: "/tmp/demo",
    router: {
      async impact(options: ImpactOptions) {
        seen.push(options);
        return sampleResult({ routingVersion: 6, elapsedMs: 1 });
      }
    }
  } as unknown as ToolContext;
}

function args(verbosity: NonNullable<ImpactOptions["verbosity"]>): Parameters<typeof javaImpact>[1] {
  return {
    anchors: [{ file: "src/main/java/demo/Demo.java", line: 1, column: 1 }],
    mode: "balanced",
    profile: "auto",
    semanticPolicy: "fast",
    testReadMode: "defer",
    focusModules: [],
    excludeModules: [],
    taskKeywords: [],
    crossModulePolicy: "auto",
    verbosity
  };
}

function contextFor(verbosity: NonNullable<ImpactOptions["verbosity"]>): ToolContext {
  return {
    repoRoot: "/tmp/demo",
    router: {
      async impact(options: ImpactOptions) {
        const payload = sampleResult(
          verbosity === "diagnostic"
            ? { routingVersion: 6, elapsedMs: 1, phaseMs: { resolveAnchors: 3 }, cache: {}, sourceFacts: {} }
            : { routingVersion: 6, elapsedMs: 1 }
        );
        payload.semantic.policy = options.semanticPolicy;
        return payload;
      }
    }
  } as unknown as ToolContext;
}

function sampleResult(metrics: NonNullable<ImpactResult["metrics"]>): ImpactResult {
  const payload: ImpactResult = {
    version: 6,
    target: {
      file: "src/main/java/demo/Demo.java",
      symbol: "Demo",
      profile: "service",
      range: { start: { line: 1, column: 1 }, end: { line: 1, column: 1 } }
    },
    freshness: { requestGeneration: 0, indexedGeneration: 0, coverage: "COMPLETE", changedDuringRequest: false },
    semantic: { policy: "fast", used: false, completion: "COMPLETE" },
    files: [],
    readPlan: [],
    evidenceGaps: [],
    cost: { resultBytes: 0, readBytes: 0, estimatedTokens: 0, suppressedRawBytes: 0 },
    metrics
  };
  payload.cost.resultBytes = Buffer.byteLength(JSON.stringify(payload), "utf8");
  return payload;
}
