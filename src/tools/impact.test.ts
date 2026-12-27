import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";
import {
  IMPACT_DEADLINE_MS_ERROR,
  IMPACT_DETAIL_DESCRIPTION,
  IMPACT_READ_PLAN_MAX_ITEMS_ERROR,
  IMPACT_SEMANTIC_POLICY_DESCRIPTION,
  JAVA_IMPACT_TOOL_DESCRIPTION,
  impactSchema,
  javaImpact
} from "./impact.js";
import type { ToolContext } from "./context.js";
import type { ImpactOptions, ImpactResult } from "../agent-types.js";
import { JavaIntelligenceError } from "../runtime/intelligence-error.js";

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

test("impact schema describes when auto skips JDT and how to retry", () => {
  assert.match(IMPACT_SEMANTIC_POLICY_DESCRIPTION, /service-profile/);
  assert.match(IMPACT_SEMANTIC_POLICY_DESCRIPTION, /semantic\.used=false/);
  assert.match(IMPACT_SEMANTIC_POLICY_DESCRIPTION, /java_symbol/);
  assert.equal(impactSchema.semanticPolicy.description, IMPACT_SEMANTIC_POLICY_DESCRIPTION);
  assert.match(JAVA_IMPACT_TOOL_DESCRIPTION, /semanticPolicy=auto/);
  assert.match(JAVA_IMPACT_TOOL_DESCRIPTION, /java_symbol/);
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

test("impact projects the absolute deadline onto the internal semantic stage timeout", async () => {
  const seen: ImpactOptions[] = [];
  const context = capturingContext(seen);

  await javaImpact(context, { ...args("standard"), deadlineMs: 200 });
  assert.equal(seen[0].semanticTimeoutMs <= 200, true);
  assert.equal(seen[0].semanticTimeoutMs > 0, true);

  await javaImpact(context, { ...args("standard"), deadlineMs: 15000 });
  assert.equal(seen[1].semanticTimeoutMs, 1500);
});

test("java_impact preserves request-local timings and excludes shared session timings", async () => {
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

test("java_impact semanticPolicy=required throws JDT_CONFIG_ERROR with both reason and enableHint", async () => {
  const context: ToolContext = {
    ...contextFor("compact"),
    lsp: {
      enabled: false,
      matchedBy: "conflict",
      effectiveRepoRoot: "/tmp/demo",
      reason: "Multiple enabled aliases (a, b) share this Git common-dir; configure this worktree explicitly.",
      enableHint: "Register this worktree explicitly with /abs/register-alias.sh --enable-lsp <id> /tmp/demo or disable conflicting aliases in projects.json."
    }
  };
  await assert.rejects(
    () => javaImpact(context, { ...args("compact"), semanticPolicy: "required" }),
    error => error instanceof JavaIntelligenceError
      && error.code === "JDT_CONFIG_ERROR"
      && error.message.includes(context.lsp?.reason ?? "")
      && error.message.includes(context.lsp?.enableHint ?? "")
  );
});

function capturingContext(seen: ImpactOptions[]): ToolContext {
  return {
    repoRoot: "/tmp/demo",
    session: {
      drainPhaseMetrics() {
        return {};
      }
    },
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
    session: {
      drainPhaseMetrics() {
        return { sessionDrain: 1 };
      }
    },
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
