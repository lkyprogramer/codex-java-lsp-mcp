#!/usr/bin/env node
// input: The V3.2-07a six holdout tasks, optional Sprint0' identity, and explicit external-call authorization.
// output: A source-locked Agent-trace plan, or BLOCKED_EXTERNAL with UNMEASURED usage — never invented zeros.
// pos: V4-10 harness. External model calls stay off until the user supplies a key and --authorize-external.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { loadTraceTasks } from "./record-mcp-trace-matrix.mjs";
import { applyLiveModelProfile, resolveLiveModelProfile } from "./live-model-profiles.mjs";
import {
  V4_SPRINT0_IDENTITY_COMMIT,
  V4_SPRINT0_PRODUCTION_TREE
} from "./verify-v4-sprint0-baseline.mjs";

export const AGENT_TRACE_SCHEMA_VERSION = "java-intelligence-jin-n5-three-arm-trace/v2";
export const AGENT_TRACE_ROUNDS = ["ABC", "CBA"];
export const AGENT_TRACE_VARIANTS = ["old", "jin", "serena"];
export const AGENT_TRACE_ARM_TOOLS = {
  old: "java_impact",
  jin: "java_context",
  serena: "serena-public-mcp"
};

export function blockedExternalResult(reason = "missing API key or --authorize-external") {
  return {
    schemaVersion: AGENT_TRACE_SCHEMA_VERSION,
    status: "BLOCKED_EXTERNAL",
    reason,
    modelUsage: { status: "UNMEASURED" },
    taskSuccess: { status: "UNMEASURED" },
    blindReview: { status: "UNMEASURED" }
  };
}

export function hasExternalAgentCredentials(env = process.env) {
  return Boolean(env.ANTHROPIC_API_KEY || env.OPENAI_API_KEY || env.JAVA_LSP_AGENT_API_KEY);
}

export function parseAgentTraceCli(args, env = process.env) {
  let values;
  try {
    ({ values } = parseArgs({
      args,
      options: {
        help: { type: "boolean", default: false }, "authorize-external": { type: "boolean", default: false },
        "dry-run": { type: "boolean", default: false }, "execute-live": { type: "boolean", default: false },
        "sprint0-manifest": { type: "string" }, "output-dir": { type: "string" },
        "old-side": { type: "string" }, "new-side": { type: "string" },
        "max-tasks": { type: "string" }, "live-offset": { type: "string" },
        "model-profile": { type: "string" }, lishuedu: { type: "string" },
        cipherlink: { type: "string" }, "exam-parent-v3": { type: "string" }
      },
      strict: true,
      allowPositionals: false
    }));
  } catch (error) {
    throw new Error(`invalid argument: ${error.message}`, { cause: error });
  }
  const parsed = {
    help: values.help,
    dryRun: values["dry-run"],
    authorizeExternal: values["authorize-external"],
    executeLive: values["execute-live"],
    sprint0Manifest: values["sprint0-manifest"],
    outputDir: values["output-dir"],
    oldSide: values["old-side"] ?? V4_SPRINT0_IDENTITY_COMMIT,
    newSide: values["new-side"],
    maxTasks: values["max-tasks"] ? Number(values["max-tasks"]) : 3,
    liveOffset: values["live-offset"] ? Number(values["live-offset"]) : 0,
    modelProfileName: values["model-profile"] || env.JAVA_LSP_MODEL_PROFILE || "local-qwen",
    repositories: {
      lishuedu: values.lishuedu || env.LISHUEDU_ROOT,
      cipherlink: values.cipherlink || env.CIPHERLINK_ROOT,
      "exam-parent-v3": values["exam-parent-v3"] || env.EXAM_PARENT_V3_ROOT
    },
    env
  };
  const modelProfile = resolveLiveModelProfile(parsed.modelProfileName, parsed.env);
  parsed.modelProfile = {
    id: modelProfile.id,
    host: modelProfile.host,
    model: modelProfile.model,
    baseUrl: modelProfile.baseUrl
  };
  parsed.env = applyLiveModelProfile(parsed.env, parsed.modelProfileName);
  return parsed;
}

export async function planAgentTraceMatrix(cli, { loadTasks = loadTraceTasks } = {}) {
  const { tasks, goldenFiles } = await loadTasks();
  if (tasks.length !== 6) throw new Error("agent-trace contract must freeze exactly six holdout tasks");
  const cells = [];
  for (const task of tasks) {
    for (const round of AGENT_TRACE_ROUNDS) {
      for (const variant of AGENT_TRACE_VARIANTS) {
        cells.push({
          taskId: task.taskId,
          projectId: task.projectId,
          repoCommit: task.repoCommit,
          round,
          variant,
          oldSide: cli.oldSide,
          newSide: cli.newSide ?? "PHASE1_TREE_PENDING"
        });
      }
    }
  }
  return {
    schemaVersion: AGENT_TRACE_SCHEMA_VERSION,
    identity: {
      oldSide: cli.oldSide,
      newSide: cli.newSide ?? null,
      sprint0Commit: V4_SPRINT0_IDENTITY_COMMIT,
      sprint0ProductionTree: V4_SPRINT0_PRODUCTION_TREE
    },
    goldenFiles,
    tasks: tasks.map(task => ({
      taskId: task.taskId,
      projectId: task.projectId,
      scenarioId: task.scenarioId,
      repoCommit: task.repoCommit,
      requiredContextFiles: task.requiredContextFiles,
      anchor: task.anchor,
      taskText: task.taskText
    })),
    protocol: {
      rounds: AGENT_TRACE_ROUNDS,
      variants: AGENT_TRACE_VARIANTS,
      arms: AGENT_TRACE_ARM_TOOLS,
      cells: cells.length,
      locked: ["provider", "model", "version", "temperature", "seed", "maxRounds", "contextWindow"]
    },
    modelProfile: cli.modelProfile ?? null,
    cells
  };
}

export async function runAgentTraceMatrix(cli) {
  const plan = await planAgentTraceMatrix(cli);
  if (cli.sprint0Manifest) {
    if (!existsSync(cli.sprint0Manifest)) {
      throw new Error(`Sprint0' manifest is missing: ${cli.sprint0Manifest}`);
    }
    const sprint0 = JSON.parse(readFileSync(cli.sprint0Manifest, "utf8"));
    if (sprint0.identity?.commit !== V4_SPRINT0_IDENTITY_COMMIT) {
      throw new Error("agent-trace old side must bind the V4 Sprint0' merge identity");
    }
  }
  if (!cli.authorizeExternal || !hasExternalAgentCredentials(cli.env)) {
    return {
      ...blockedExternalResult(),
      plan
    };
  }
  if (!cli.executeLive) {
    return {
      schemaVersion: AGENT_TRACE_SCHEMA_VERSION,
      status: "READY_BUT_NOT_EXECUTED",
      reason: "external execution remains a separate, user-triggered step; pass --execute-live to send traffic",
      modelUsage: { status: "UNMEASURED" },
      taskSuccess: { status: "UNMEASURED" },
      blindReview: { status: "UNMEASURED" },
      plan
    };
  }
  if (cli.dryRun) {
    throw new Error("--execute-live cannot be combined with --dry-run");
  }
  if (!cli.outputDir) throw new Error("--execute-live requires --output-dir outside the source checkout");
  const { executeLiveTrace, selectLiveTasks } = await import("./run-agent-trace-live.mjs");
  const { mkdir, writeFile } = await import("node:fs/promises");
  await mkdir(cli.outputDir, { recursive: true });
  const selected = selectLiveTasks(plan.tasks, {
    maxTasks: cli.maxTasks,
    onePerProject: cli.maxTasks < 6,
    offset: cli.liveOffset
  });
  const live = await executeLiveTrace({
    tasks: selected,
    repositories: cli.repositories,
    outputDir: cli.outputDir,
    env: cli.env
  });
  const file = path.join(cli.outputDir, "live-trace.json");
  const planWithLive = { ...plan, liveTasks: selected.map(task => task.taskId) };
  await writeFile(file, `${JSON.stringify({ plan: planWithLive, live }, null, 2)}\n`);
  return {
    schemaVersion: AGENT_TRACE_SCHEMA_VERSION,
    status: live.status,
    modelUsage: live.modelUsage,
    taskSuccess: live.taskSuccess,
    blindReview: live.blindReview,
    lambdaMagnitude: live.lambdaMagnitude,
    outputFile: file,
    plan: planWithLive,
    live,
    pairedHitRate: live.pairedHitRate,
    modelProfile: cli.modelProfile
  };
}

function printUsage() {
  console.log(`usage: node scripts/run-agent-trace-matrix.mjs [--dry-run] [--authorize-external] [--execute-live] \\
  [--model-profile local-qwen|openrouter] [--max-tasks 3] [--live-offset 0] [--output-dir <dir>] \\
  [--lishuedu <root>] [--cipherlink <root>] [--exam-parent-v3 <root>] \\
  [--sprint0-manifest docs/phase-v4/v4-sprint0-manifest.json] [--old-side <sha>] [--new-side <sha>]`);
  console.log("three arms: old=java_impact, jin=java_context, serena=public Serena MCP (UNAVAILABLE unless SERENA_MCP_COMMAND is set).");
  console.log("model profiles: local-qwen=openclaw/Qwen3.8-27B-WORK at 47.106.205.246:1082; openrouter=stealth/ox-alpha.");
}

if (process.argv[1] && path.resolve(process.argv[1]) === import.meta.filename) {
  const cli = parseAgentTraceCli(process.argv.slice(2));
  if (cli.help) {
    printUsage();
  } else {
    runAgentTraceMatrix(cli).then(result => {
      console.log(JSON.stringify(result, null, 2));
      if (result.status === "BLOCKED_EXTERNAL") process.exitCode = 3;
    }).catch(error => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 2;
    });
  }
}
