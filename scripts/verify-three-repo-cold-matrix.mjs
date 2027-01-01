#!/usr/bin/env node
// input: A three-repository AB/BA/AB cold-nolsp impact matrix.
// output: Reproducible paired quality/latency gate summary with a failing exit code on any hard-gate regression.
// pos: Shared verifier for Task 30 and later ranking/framework changes.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { sha256 } from "./isolation-utils.mjs";

export const MATRIX_PROJECTS = ["lishuedu", "cipherlink", "exam-parent-v3"];
export const MATRIX_ROUNDS = [1, 2, 3];
export const MATRIX_VARIANTS = ["old", "new"];
export const VERIFIER_VERSION = 6;
export const FORMAL_REQUEST_DEADLINE_MS = 2_000;
export const COMPARISON_POLICY_EXECUTABLE = "executable-code-baseline";
export const COMPARISON_POLICY_ENV_LOCKED = "env-locked-same-tree";
export const ENV_AB_ALLOWLIST = Object.freeze(["JAVA_LSP_ENGINE"]);
export const CONTINUE_POLICY_IN_POOL_FIFO = "in-pool-fifo";

const EPSILON = 1e-12;
const P_READ_TOLERANCE = 0.02;
const P95_ABSOLUTE_SLACK_MS = 50;
/**
 * p95 contract versions. LEGACY is the formula historical v32/v3.2 manifests were judged by
 * (newP95 <= max(oldP95 x limit, oldP95 + 50 ms)); it still verifies those manifests unchanged and is
 * never relabelled. STRICT is the ILV2 plan's commitment (MAC-08C): newP95 <= oldP95 x 1.25, no slack.
 */
export const P95_CONTRACT_LEGACY = "v32-p95-ratio-or-50ms";
export const P95_CONTRACT_STRICT = "ilv2-p95-strict-ratio-v1";
export const P95_STRICT_RATIO = 1.25;

/** One cell's p95 verdict with its inputs, so a report shows old/new/ratio and the policy that judged it. */
export function p95Gate({ oldP95, newP95, contract, limit = P95_STRICT_RATIO }) {
  const valid = Number.isFinite(oldP95) && oldP95 > 0 && Number.isFinite(newP95) && newP95 >= 0;
  if (contract === P95_CONTRACT_STRICT) {
    // A zero or invalid baseline has no ratio: it is an invalid experiment, never a silent pass.
    if (!valid || limit !== P95_STRICT_RATIO) {
      return { contractVersion: contract, oldP95Ms: oldP95, newP95Ms: newP95, ratio: null, limit, thresholdMs: null,
        policy: "newP95 <= oldP95 x 1.25", status: "INVALID_EXPERIMENT",
        reason: !valid ? "old p95 must be a positive finite baseline and new p95 finite" : "strict contract ratio is fixed at 1.25" };
    }
    const thresholdMs = oldP95 * P95_STRICT_RATIO;
    return { contractVersion: contract, oldP95Ms: oldP95, newP95Ms: newP95, ratio: newP95 / oldP95, limit, thresholdMs,
      policy: "newP95 <= oldP95 x 1.25", status: newP95 <= thresholdMs + EPSILON ? "PASS" : "FAIL" };
  }
  if (contract === P95_CONTRACT_LEGACY) {
    const thresholdMs = Math.max(oldP95 * limit, oldP95 + P95_ABSOLUTE_SLACK_MS);
    return { contractVersion: contract, oldP95Ms: oldP95, newP95Ms: newP95, ratio: newP95 / oldP95, limit, thresholdMs,
      policy: `newP95 <= max(oldP95 x ${limit}, oldP95 + ${P95_ABSOLUTE_SLACK_MS} ms)`, status: newP95 <= thresholdMs + EPSILON ? "PASS" : "FAIL" };
  }
  throw new MatrixValidationError(`unknown p95 contract: ${contract}`);
}

/** The p95 contract a manifest was produced under; manifests from before the strict contract are LEGACY. */
export function manifestP95Contract(policy) {
  return policy?.p95ContractVersion ?? P95_CONTRACT_LEGACY;
}

export function verifyMatrix({ matrixDir, manifestFile, expectedRuns = 5, p95Limit = 1.25, summaryFile, requireP95Contract } = {}) {
  if (!matrixDir) throw new MatrixValidationError("--matrix-dir is required");
  if (!Number.isInteger(expectedRuns) || expectedRuns <= 0) {
    throw new MatrixValidationError("expectedRuns must be a positive integer");
  }
  if (!(Number.isFinite(p95Limit) && p95Limit > 0)) {
    throw new MatrixValidationError("p95Limit must be a positive number");
  }

  const resolvedMatrixDir = path.resolve(matrixDir);
  const manifest = readAndValidateManifest(
    manifestFile ? path.resolve(manifestFile) : path.join(path.dirname(resolvedMatrixDir), "run-manifest.json"),
    expectedRuns,
    p95Limit
  );
  const p95Contract = manifestP95Contract(manifest.value.comparisonPolicy);
  // A gate that names the strict contract cannot be met by a manifest judged under another one.
  if (requireP95Contract !== undefined && p95Contract !== requireP95Contract) {
    throw new MatrixValidationError(`manifest p95 contract ${p95Contract} is not the required ${requireP95Contract}`);
  }
  const cells = [];
  const projectSummaries = [];

  for (const project of MATRIX_PROJECTS) {
    const byVariant = new Map();
    for (const variant of MATRIX_VARIANTS) {
      const aggregate = aggregateProject(resolvedMatrixDir, project, variant, expectedRuns, cells, manifest);
      byVariant.set(variant, aggregate);
    }

    const oldRun = byVariant.get("old");
    const newRun = byVariant.get("new");
    const p95 = p95Gate({ oldP95: oldRun.p95, newP95: newRun.p95, contract: p95Contract, limit: p95Limit });
    const p95Ratio = p95.ratio;
    const p95ThresholdMs = p95.thresholdMs;
    const oldHoldout = oldRun.splits.holdout;
    const newHoldout = newRun.splits.holdout;
    const gate = {
      rReadMust: newRun.minReadMust === 1,
      rTaskBlocking: newRun.rTaskBlocking + EPSILON >= oldRun.rTaskBlocking,
      recall: newRun.recall + EPSILON >= oldRun.recall,
      pRead: newRun.pRead + P_READ_TOLERANCE + EPSILON >= oldRun.pRead,
      estimatedTokens: newRun.estimatedTokensP50 <= oldRun.estimatedTokensP50 + EPSILON,
      p95: p95.status === "PASS",
      rangeLineRecall: completeRangeGate(newRun.rangeEvidence.line),
      rangeCoordinateRecall: completeRangeGate(newRun.rangeEvidence.coordinate),
      holdoutRReadMust: newHoldout.minReadMust === 1,
      holdoutRTaskBlocking: newHoldout.rTaskBlocking + EPSILON >= oldHoldout.rTaskBlocking,
      holdoutRecall: newHoldout.recall + EPSILON >= oldHoldout.recall,
      holdoutPRead: newHoldout.pRead + P_READ_TOLERANCE + EPSILON >= oldHoldout.pRead
    };
    projectSummaries.push({
      project,
      old: oldRun,
      new: newRun,
      delta: {
        recall: newRun.recall - oldRun.recall,
        pRead: newRun.pRead - oldRun.pRead,
        rReadMust: newRun.rReadMust - oldRun.rReadMust,
        rTaskBlocking: newRun.rTaskBlocking - oldRun.rTaskBlocking,
        estimatedTokensP50: newRun.estimatedTokensP50 - oldRun.estimatedTokensP50,
        p95Ratio,
        p95ThresholdMs,
        holdout: {
          recall: newHoldout.recall - oldHoldout.recall,
          pRead: newHoldout.pRead - oldHoldout.pRead,
          rReadMust: newHoldout.rReadMust - oldHoldout.rReadMust,
          rTaskBlocking: newHoldout.rTaskBlocking - oldHoldout.rTaskBlocking
        }
      },
      p95Contract: p95,
      gate,
      passed: Object.values(gate).every(Boolean)
    });
  }

  const scenarioFiles = scenarioFilesByProject(cells);
  const inputSha256 = sha256(JSON.stringify({
    manifest: manifest.sha256,
    verifierVersion: VERIFIER_VERSION,
    expectedRuns,
    p95Limit,
    // Historical inputs keep their original hash; only strict-contract runs hash the contract in.
    ...(p95Contract === P95_CONTRACT_LEGACY ? {} : { p95Contract }),
    cells: cells.map(cell => ({
      file: path.basename(cell.file),
      sha256: cell.sha256,
      stderrSha256: cell.stderrSha256
    }))
  }));
  const result = {
    version: VERIFIER_VERSION,
    verifiedAt: new Date().toISOString(),
    matrixDir: resolvedMatrixDir,
    manifest: {
      file: manifest.file,
      sha256: manifest.sha256,
      verifierVersion: manifest.value.verifierVersion,
      runtimes: manifest.value.runtimes,
      repositories: manifest.value.repositories,
      scenarios: manifest.value.scenarios,
      candidatePatch: manifest.value.candidatePatch,
      comparisonPolicy: manifest.value.comparisonPolicy
    },
    inputSha256,
    configuration: {
      projects: MATRIX_PROJECTS,
      rounds: MATRIX_ROUNDS,
      variants: MATRIX_VARIANTS,
      expectedCells: MATRIX_PROJECTS.length * MATRIX_ROUNDS.length * MATRIX_VARIANTS.length,
      expectedRuns,
      p95Limit,
      p95Contract
    },
    scenarioFiles,
    cells,
    projects: projectSummaries,
    warnings: [],
    stderrWaivedLines: cells.reduce((sum, cell) => sum + cell.stderrWaivedLines, 0),
    // INVALID_EXPERIMENT is not a FAIL of the candidate: the run cannot judge it at all.
    status: projectSummaries.some(project => project.p95Contract.status === "INVALID_EXPERIMENT") ? "INVALID_EXPERIMENT"
      : projectSummaries.every(project => project.passed) ? "PASS" : "FAIL",
    passed: projectSummaries.every(project => project.passed)
  };

  if (typeof summaryFile === "string" && summaryFile.length > 0) {
    const target = path.resolve(summaryFile);
    result.summaryFile = target;
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, `${JSON.stringify(result, null, 2)}\n`);
  }
  return result;
}

function aggregateProject(matrixDir, project, variant, expectedRuns, cells, manifest) {
  const attempts = [];
  const scenarioManifest = manifest.value.scenarios[project];
  const holdoutIds = new Set(scenarioManifest.holdoutRowIds);
  const scenarioDescriptors = manifest.scenarioDescriptors[project];
  const scenarioFiles = new Set();
  for (const round of MATRIX_ROUNDS) {
    const file = path.join(matrixDir, `${project}-r${round}-${variant}.json`);
    const payloadRead = readPayload(file);
    const payload = payloadRead.value;
    validateMetadata(payload, { file, project, variant, expectedRuns, manifest });
    validateRows(payload.rows, { file, expectedRowIds: manifest.value.scenarios[project].rowIds });
    scenarioFiles.add(payload.metadata.scenarioFile);
    const stderr = readStderr(file);
    cells.push({
      project,
      round,
      variant,
      file,
      sha256: payloadRead.sha256,
      scenarioFile: payload.metadata.scenarioFile,
      stderrBytes: stderr.bytes,
      stderrSha256: stderr.sha256,
      stderrWaivedLines: stderr.waivedLines,
      rows: payload.rows.length
    });
    for (const row of payload.rows) {
      if (!Array.isArray(row.attempts) || row.attempts.length !== expectedRuns) {
        throw new MatrixValidationError(`${file}: ${String(row.id || "unknown scenario")} must contain exactly ${expectedRuns} attempts`);
      }
      for (const attempt of row.attempts) {
        const descriptor = scenarioDescriptors.get(row.id);
        validateAttempt(attempt, file, row.id, payload.metadata);
        attempts.push({
          scenario: row.id,
          evaluationSplit: holdoutIds.has(row.id) ? "holdout" : "tuning",
          rangeLineExpected: descriptor.hasLineRanges,
          rangeCoordinateExpected: descriptor.hasCoordinateRanges,
          ...attempt,
          rangeLineRecall: normalizedRangeLineRecall(attempt),
          rangeCoordinateRecall: attempt.RangeCoordinateRecall,
          rTaskBlocking: taskBlockingRecall(attempt, file, row.id)
        });
      }
    }
  }
  if (scenarioFiles.size !== 1) {
    throw new MatrixValidationError(`${project}/${variant} did not use exactly one frozen scenario file`);
  }
  if (attempts.length === 0) throw new MatrixValidationError(`${project}/${variant} contains no attempts`);
  const aggregate = summarizeAttemptGroup(attempts);
  return {
    ...aggregate,
    scenarioFile: scenarioFiles.values().next().value,
    splits: {
      tuning: summarizeAttemptGroup(attempts.filter(attempt => attempt.evaluationSplit === "tuning")),
      holdout: summarizeAttemptGroup(attempts.filter(attempt => attempt.evaluationSplit === "holdout"))
    }
  };
}

function validateMetadata(payload, { file, project, variant, expectedRuns, manifest }) {
  if (!payload || typeof payload !== "object" || !payload.metadata || !Array.isArray(payload.rows)) {
    throw new MatrixValidationError(`${file}: missing metadata or rows`);
  }
  const metadata = payload.metadata;
  if (metadata.projectId !== project) throw new MatrixValidationError(`${file}: projectId mismatch`);
  if (metadata.warmState !== "cold-nolsp") throw new MatrixValidationError(`${file}: warmState must be cold-nolsp`);
  if (metadata.strategy !== "impact") throw new MatrixValidationError(`${file}: strategy must be impact`);
  if (metadata.semanticPolicy !== "fast") {
    throw new MatrixValidationError(`${file}: cold-nolsp semanticPolicy must be fast`);
  }
  if (metadata.verbosity !== "standard") {
    throw new MatrixValidationError(`${file}: formal default-Token gate verbosity must be standard`);
  }
  if (metadata.deadlineMs !== manifest.value.requestDeadlineMs) {
    throw new MatrixValidationError(`${file}: metadata.deadlineMs must be ${manifest.value.requestDeadlineMs}`);
  }
  if (metadata.runs !== expectedRuns) throw new MatrixValidationError(`${file}: metadata.runs must be ${expectedRuns}`);
  if (!(typeof metadata.scenarioFile === "string" && path.isAbsolute(metadata.scenarioFile))) {
    throw new MatrixValidationError(`${file}: scenarioFile must be an absolute frozen path`);
  }
  const expectedRepo = manifest.value.repositories[project];
  const expectedScenario = manifest.value.scenarios[project];
  const expectedRuntime = manifest.value.runtimes[variant];
  if (path.resolve(metadata.repoRoot || "") !== path.resolve(expectedRepo.root)) {
    throw new MatrixValidationError(`${file}: repoRoot does not match manifest`);
  }
  if (!(typeof metadata.repoCommit === "string" && metadata.repoCommit.length >= 12 && expectedRepo.head.startsWith(metadata.repoCommit))) {
    throw new MatrixValidationError(`${file}: repoCommit does not match manifest repo HEAD`);
  }
  if (path.resolve(metadata.scenarioFile) !== path.resolve(expectedScenario.file)) {
    throw new MatrixValidationError(`${file}: scenarioFile does not match manifest`);
  }
  if (stableJson(normalizeBuildStamp(metadata.runtimeBuild)) !== stableJson(expectedRuntime.buildStamp)) {
    throw new MatrixValidationError(`${file}: runtime build stamp does not match manifest ${variant} runtime`);
  }
  const provenance = metadata.matrixProvenance;
  if (!provenance || typeof provenance !== "object") {
    throw new MatrixValidationError(`${file}: missing matrixProvenance`);
  }
  const exactFields = {
    manifestSha256: manifest.sha256,
    variant,
    runtimeCommit: expectedRuntime.commit,
    runtimeCommitTree: expectedRuntime.commitTree,
    runtimeExecutableTree: expectedRuntime.executableTree,
    candidatePatchSha256: manifest.value.candidatePatch.sha256,
    repoHead: expectedRepo.head,
    repoTree: expectedRepo.tree,
    repoStatusSha256: expectedRepo.statusSha256,
    scenarioSha256: expectedScenario.sha256
  };
  if (manifest.value.comparisonPolicy?.baseline === COMPARISON_POLICY_ENV_LOCKED) {
    exactFields.treatmentFingerprint = manifest.value.comparisonPolicy.envLock[variant].fingerprint;
  }
  for (const [key, expected] of Object.entries(exactFields)) {
    if (provenance[key] !== expected) {
      throw new MatrixValidationError(`${file}: matrixProvenance.${key} does not match manifest`);
    }
  }
  if (!sameStringArray(provenance.scenarioIds, expectedScenario.rowIds)) {
    throw new MatrixValidationError(`${file}: matrixProvenance scenario ids do not match manifest`);
  }
}

function validateRows(rows, { file, expectedRowIds }) {
  const rowIds = rows.map(row => row?.id);
  if (rowIds.some(id => typeof id !== "string" || id.length === 0)) {
    throw new MatrixValidationError(`${file}: every row must have a non-empty id`);
  }
  if (new Set(rowIds).size !== rowIds.length) {
    throw new MatrixValidationError(`${file}: duplicate scenario row id`);
  }
  if (!sameStringSet(rowIds, expectedRowIds)) {
    throw new MatrixValidationError(`${file}: scenario row set does not match manifest`);
  }
}

function validateAttempt(attempt, file, scenarioId, metadata) {
  if (!attempt || typeof attempt !== "object" || attempt.strategy !== "impact") {
    throw new MatrixValidationError(`${file}: ${scenarioId} attempt strategy must be impact`);
  }
  const semantic = attempt.timing?.semantic;
  const completion = attempt.determinism?.completion;
  const diagnosticSemanticIsSafe = semantic?.policy === "fast"
    && semantic.used === false
    && semantic.timeout === false;
  // Standard is the production/default Token-gate projection and deliberately
  // removes diagnostic metrics. Cross-version baselines therefore prove the
  // same cold contract through the determinism snapshot that is retained in
  // every benchmark attempt: semantic was unused and completed without a
  // timeout/partial state. Diagnostic artifacts continue to use the stricter
  // timing.semantic tuple above.
  const standardSemanticIsSafe = metadata?.verbosity === "standard"
    && metadata.semanticPolicy === "fast"
    && completion?.semanticUsed === false
    && completion.semantic === "COMPLETE";
  if (!diagnosticSemanticIsSafe && !standardSemanticIsSafe) {
    throw new MatrixValidationError(`${file}: ${scenarioId} violates cold-nolsp semantic completion policy`);
  }
  for (const metric of ["recall", "pRead", "rReadMust"]) {
    requireMetric(attempt[metric], metric, file, scenarioId, { max: 1 });
  }
  for (const metric of ["estimatedTokens", "elapsedMs"]) {
    requireMetric(attempt[metric], metric, file, scenarioId);
  }
  for (const metric of ["readPlanRangeRecall", "RangeLineRecall", "RangeCoordinateRecall"]) {
    if (attempt[metric] !== undefined) requireMetric(attempt[metric], metric, file, scenarioId, { max: 1 });
  }
  if (attempt.readPlanRangeRecall !== undefined
    && attempt.RangeLineRecall !== undefined
    && Math.abs(attempt.readPlanRangeRecall - attempt.RangeLineRecall) > EPSILON) {
    throw new MatrixValidationError(`${file}: ${scenarioId} readPlanRangeRecall and RangeLineRecall disagree`);
  }
}

function normalizedRangeLineRecall(attempt) {
  if (attempt.RangeLineRecall !== undefined) return attempt.RangeLineRecall;
  return attempt.readPlanRangeRecall;
}

function taskBlockingRecall(attempt, file, scenarioId) {
  if (attempt.rTaskBlocking !== undefined) {
    requireMetric(attempt.rTaskBlocking, "rTaskBlocking", file, scenarioId, { max: 1 });
    return attempt.rTaskBlocking;
  }
  if (!Array.isArray(attempt.goldenAttribution)) {
    throw new MatrixValidationError(`${file}: ${scenarioId} has no rTaskBlocking or derivable golden attribution`);
  }
  const blockingByFile = new Map();
  for (const row of attempt.goldenAttribution) {
    if (!row || typeof row.file !== "string") continue;
    if (row.kind === "must" || (row.kind === "should" && row.shouldBlocksTask === true)) {
      blockingByFile.set(row.file, row.inReadPlan === true);
    }
  }
  if (blockingByFile.size === 0) return 1;
  return [...blockingByFile.values()].filter(Boolean).length / blockingByFile.size;
}

function requireMetric(value, metric, file, scenarioId, { max } = {}) {
  if (!(typeof value === "number" && Number.isFinite(value) && value >= 0 && (max === undefined || value <= max))) {
    throw new MatrixValidationError(`${file}: ${scenarioId} has invalid ${metric}`);
  }
}

function summarizeAttemptGroup(attempts) {
  if (attempts.length === 0) throw new MatrixValidationError("matrix split contains no attempts");
  return {
    attempts: attempts.length,
    recall: mean(attempts, "recall"),
    pRead: mean(attempts, "pRead"),
    rReadMust: mean(attempts, "rReadMust"),
    rTaskBlocking: mean(attempts, "rTaskBlocking"),
    minReadMust: Math.min(...attempts.map(attempt => attempt.rReadMust)),
    minTaskBlocking: Math.min(...attempts.map(attempt => attempt.rTaskBlocking)),
    estimatedTokensP50: percentile(attempts.map(attempt => attempt.estimatedTokens), 0.5),
    estimatedTokensP95: percentile(attempts.map(attempt => attempt.estimatedTokens), 0.95),
    rangeEvidence: {
      line: summarizeRangeEvidence(attempts, "rangeLineRecall", "rangeLineExpected"),
      coordinate: summarizeRangeEvidence(attempts, "rangeCoordinateRecall", "rangeCoordinateExpected")
    },
    p50: percentile(attempts.map(attempt => attempt.elapsedMs), 0.5),
    p95: percentile(attempts.map(attempt => attempt.elapsedMs), 0.95),
    max: Math.max(...attempts.map(attempt => attempt.elapsedMs)),
    mustFailureScenarios: [...new Set(attempts
      .filter(attempt => attempt.rReadMust !== 1)
      .map(attempt => attempt.scenario))]
  };
}

function summarizeRangeEvidence(attempts, metric, expectedFlag) {
  const expected = attempts.filter(attempt => attempt[expectedFlag] === true);
  const measured = expected
    .map(attempt => attempt[metric])
    .filter(value => typeof value === "number" && Number.isFinite(value));
  const measuredAttempts = measured.length;
  const expectedAttempts = expected.length;
  const unmeasuredAttempts = expectedAttempts - measuredAttempts;
  return {
    status: expectedAttempts === 0 || measuredAttempts === 0 ? "UNMEASURED" : unmeasuredAttempts === 0 ? "MEASURED" : "PARTIAL",
    expectedAttempts,
    measuredAttempts,
    unmeasuredAttempts,
    mean: measuredAttempts > 0 ? measured.reduce((total, value) => total + value, 0) / measuredAttempts : undefined,
    min: measuredAttempts > 0 ? Math.min(...measured) : undefined
  };
}

function completeRangeGate(evidence) {
  return evidence.expectedAttempts > 0
    && evidence.status === "MEASURED"
    && evidence.measuredAttempts === evidence.expectedAttempts
    && evidence.min === 1;
}

function scenarioFilesByProject(cells) {
  const result = {};
  for (const project of MATRIX_PROJECTS) {
    const files = new Set(cells.filter(cell => cell.project === project).map(cell => cell.scenarioFile));
    if (files.size !== 1) {
      throw new MatrixValidationError(`${project} old/new cells did not share the same frozen scenario file`);
    }
    result[project] = files.values().next().value;
  }
  return result;
}

function readPayload(file) {
  try {
    const bytes = readFileSync(file);
    return { value: JSON.parse(bytes.toString("utf8")), sha256: sha256(bytes) };
  } catch (error) {
    throw new MatrixValidationError(`cannot read ${file}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function readStderr(file) {
  try {
    const bytes = readFileSync(`${file}.stderr`);
    const kept = [];
    for (const line of bytes.toString("utf8").split(/\r?\n/)) {
      if (line === "") continue;
      kept.push(line);
    }
    if (kept.length > 0) {
      throw new MatrixValidationError(`${file}.stderr must be empty for a formal matrix`);
    }
    return { bytes: bytes.length, sha256: sha256(bytes), waivedLines: 0 };
  } catch (error) {
    if (error instanceof MatrixValidationError) throw error;
    if (error && typeof error === "object" && error.code === "ENOENT") {
      throw new MatrixValidationError(`${file}.stderr is missing`);
    }
    throw error;
  }
}

function readAndValidateManifest(file, expectedRuns, p95Limit) {
  let bytes;
  let value;
  try {
    bytes = readFileSync(file);
    value = JSON.parse(bytes.toString("utf8"));
  } catch (error) {
    throw new MatrixValidationError(`cannot read manifest ${file}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!value || value.version !== VERIFIER_VERSION || value.verifierVersion !== VERIFIER_VERSION) {
    throw new MatrixValidationError(`${file}: manifest version/verifierVersion must be ${VERIFIER_VERSION}`);
  }
  if (value.runs !== expectedRuns) {
    throw new MatrixValidationError(`${file}: manifest runs must be ${expectedRuns}`);
  }
  if (value.p95Limit !== p95Limit) {
    throw new MatrixValidationError(`${file}: manifest p95Limit must be ${p95Limit}`);
  }
  if (manifestP95Contract(value.comparisonPolicy) === P95_CONTRACT_STRICT && value.p95Limit !== P95_STRICT_RATIO) {
    throw new MatrixValidationError(`${file}: the strict p95 contract fixes p95Limit at ${P95_STRICT_RATIO}`);
  }
  if (value.requestDeadlineMs !== FORMAL_REQUEST_DEADLINE_MS) {
    throw new MatrixValidationError(`${file}: manifest requestDeadlineMs must be ${FORMAL_REQUEST_DEADLINE_MS}`);
  }
  validateComparisonPolicy(value.comparisonPolicy, value, file);
  if (!sameStringArray(value.rounds, ["old/new", "new/old", "old/new"])) {
    throw new MatrixValidationError(`${file}: manifest rounds must be AB/BA/AB`);
  }
  for (const suite of ["dist", "scripts"]) {
    const result = value.candidateTests?.[suite];
    if (!result || !Number.isInteger(result.discoveredTests) || result.discoveredTests <= 0
      || result.passedTests + (result.skippedTests ?? []).length !== result.discoveredTests) {
      throw new MatrixValidationError(`${file}: candidate ${suite} tests must prove a non-empty all-green suite`);
    }
    validateCandidateTestEvidence(result, file, suite);
  }
  validateDependencyInventory(value.dependencies, file);
  for (const variant of MATRIX_VARIANTS) {
    validateRuntime(value.runtimes?.[variant], file, variant, value.comparisonPolicy);
  }
  if (value.comparisonPolicy.baseline === COMPARISON_POLICY_EXECUTABLE
    && value.runtimes.old.executableTree === value.runtimes.new.executableTree) {
    throw new MatrixValidationError(`${file}: old and new runtime executable trees must be different`);
  }
  validateHashBoundFile(value.candidatePatch, file, "candidate patch");
  if (value.candidatePatch.appliedToCommit !== value.runtimes.new.commit
    || value.candidatePatch.appliedToCommitTree !== value.runtimes.new.commitTree
    || value.candidatePatch.resultingExecutableTree !== value.runtimes.new.executableTree) {
    throw new MatrixValidationError(`${file}: candidate patch resulting executable tree does not match the new runtime identity`);
  }
  if (!Array.isArray(value.candidatePatch.untrackedInputs)) {
    throw new MatrixValidationError(`${file}: candidate patch untracked input manifest is missing`);
  }
  const untrackedPaths = new Set();
  for (const input of value.candidatePatch.untrackedInputs) {
    if (!input || typeof input.path !== "string" || path.isAbsolute(input.path) || input.path.split(/[\\/]+/).includes("..")) {
      throw new MatrixValidationError(`${file}: invalid untracked source input path`);
    }
    if (untrackedPaths.has(input.path)) {
      throw new MatrixValidationError(`${file}: duplicate untracked source input ${input.path}`);
    }
    untrackedPaths.add(input.path);
    validateHashBoundFile(input, file, `untracked source input ${input.path}`);
  }
  const scenarioDescriptors = {};
  for (const project of MATRIX_PROJECTS) {
    const repo = value.repositories?.[project];
    if (!repo
      || typeof repo.root !== "string"
      || !path.isAbsolute(repo.root)
      || !gitObjectId(repo.head)
      || !gitObjectId(repo.tree)
      || repo.clean !== true
      || repo.statusSha256 !== sha256("")) {
      throw new MatrixValidationError(`${file}: invalid repository manifest for ${project}`);
    }
    const scenario = value.scenarios?.[project];
    if (!scenario || typeof scenario.file !== "string" || !path.isAbsolute(scenario.file) || !sha256Value(scenario.sha256)) {
      throw new MatrixValidationError(`${file}: invalid scenario manifest for ${project}`);
    }
    if (!Array.isArray(scenario.rowIds) || scenario.rowIds.length === 0 || scenario.rowIds.some(id => typeof id !== "string" || !id)) {
      throw new MatrixValidationError(`${file}: ${project} scenario row-id manifest is empty or invalid`);
    }
    if (new Set(scenario.rowIds).size !== scenario.rowIds.length) {
      throw new MatrixValidationError(`${file}: ${project} scenario row-id manifest contains duplicates`);
    }
    validateScenarioSplit(scenario, file, project);
    validateHashBoundFile(scenario, file, `${project} scenario`);
    const actualScenarioRows = scenarioRowsFromJsonl(scenario.file);
    const actualScenarioIds = actualScenarioRows.map(row => row.id);
    if (!sameStringSet(actualScenarioIds, scenario.rowIds)) {
      throw new MatrixValidationError(`${file}: ${project} scenario row ids do not match frozen scenario contents`);
    }
    const actualTuningIds = actualScenarioRows.filter(row => row.evaluationSplit === "tuning").map(row => row.id);
    const actualHoldoutIds = actualScenarioRows.filter(row => row.evaluationSplit === "holdout").map(row => row.id);
    if (!sameStringSet(actualTuningIds, scenario.tuningRowIds)
      || !sameStringSet(actualHoldoutIds, scenario.holdoutRowIds)) {
      throw new MatrixValidationError(`${file}: ${project} frozen scenario split does not match the manifest`);
    }
    scenarioDescriptors[project] = new Map(actualScenarioRows.map(row => [row.id, row]));
  }
  return { file, value, sha256: sha256(bytes), scenarioDescriptors };
}

/** LEGACY manifests carry the 50 ms slack and no contract version; STRICT ones carry the version and no slack. */
function validP95Policy(policy) {
  if (policy.p95ContractVersion === undefined) return policy.p95AbsoluteSlackMs === P95_ABSOLUTE_SLACK_MS;
  return policy.p95ContractVersion === P95_CONTRACT_STRICT && policy.p95AbsoluteSlackMs === undefined;
}

function validateComparisonPolicy(policy, value, file) {
  if (!policy
    || policy.baselineRevision !== value.runtimes?.old?.commit
    || policy.goldenSchema !== "java-intelligence-v32-range-holdout-v2"
    || policy.pReadTolerance !== P_READ_TOLERANCE
    || !validP95Policy(policy)
    || policy.taskBlockingBaseline !== "attempt-or-derived-attribution") {
    throw new MatrixValidationError(`${file}: invalid executable-baseline comparison policy`);
  }
  if (policy.baseline === COMPARISON_POLICY_EXECUTABLE) {
    if (policy.envLock != null) {
      throw new MatrixValidationError(`${file}: executable-code-baseline forbids envLock`);
    }
    return;
  }
  if (policy.baseline !== COMPARISON_POLICY_ENV_LOCKED) {
    throw new MatrixValidationError(`${file}: invalid comparison policy baseline`);
  }
  const oldRuntime = value.runtimes.old;
  const newRuntime = value.runtimes.new;
  if (oldRuntime.commit !== newRuntime.commit
    || oldRuntime.commitTree !== newRuntime.commitTree
    || oldRuntime.executableTree !== newRuntime.executableTree) {
    throw new MatrixValidationError(`${file}: env-locked-same-tree requires identical old/new commit and executable trees`);
  }
  validateEnvLock(policy.envLock, file);
}

function validateEnvLock(envLock, file) {
  if (!envLock || typeof envLock !== "object") {
    throw new MatrixValidationError(`${file}: env-locked-same-tree requires envLock`);
  }
  if (!sameStringArray(envLock.allowlist, [...ENV_AB_ALLOWLIST])) {
    throw new MatrixValidationError(`${file}: envLock allowlist does not match ENV_AB_ALLOWLIST`);
  }
  for (const variant of MATRIX_VARIANTS) {
    const side = envLock[variant];
    if (!side || typeof side !== "object") {
      throw new MatrixValidationError(`${file}: envLock.${variant} is missing`);
    }
    const env = side.env && typeof side.env === "object" && !Array.isArray(side.env) ? side.env : null;
    const benchArgs = Array.isArray(side.benchArgs) ? side.benchArgs : null;
    if (!env || !benchArgs || benchArgs.some(arg => typeof arg !== "string")) {
      throw new MatrixValidationError(`${file}: envLock.${variant} must bind env object and benchArgs array`);
    }
    for (const key of Object.keys(env)) {
      if (!ENV_AB_ALLOWLIST.includes(key) || typeof env[key] !== "string" || env[key].length === 0) {
        throw new MatrixValidationError(`${file}: envLock.${variant}.env contains an illegal key or value`);
      }
    }
    const expected = fingerprintTreatment({ env, benchArgs });
    if (side.fingerprint !== expected) {
      throw new MatrixValidationError(`${file}: envLock.${variant}.fingerprint does not match env/benchArgs`);
    }
  }
  if (envLock.old.fingerprint === envLock.new.fingerprint) {
    throw new MatrixValidationError(`${file}: env-locked-same-tree old/new treatments must differ`);
  }
}

function validateRuntime(runtime, manifestFile, variant, policy) {
  if (!runtime
    || !gitObjectId(runtime.commit)
    || !gitObjectId(runtime.commitTree)
    || !gitObjectId(runtime.executableTree)) {
    throw new MatrixValidationError(`${manifestFile}: invalid ${variant} runtime commit/tree`);
  }
  if (policy?.baseline === COMPARISON_POLICY_EXECUTABLE
    && variant === "old"
    && runtime.commitTree !== runtime.executableTree) {
    throw new MatrixValidationError(`${manifestFile}: baseline executable tree must equal its commit tree`);
  }
  if (!runtime.buildStamp || typeof runtime.buildStamp !== "object") {
    throw new MatrixValidationError(`${manifestFile}: missing ${variant} runtime build stamp`);
  }
  const gitSha = runtime.buildStamp.gitSha;
  if (!(typeof gitSha === "string" && gitSha.length >= 12 && runtime.commit.startsWith(gitSha))) {
    throw new MatrixValidationError(`${manifestFile}: ${variant} build stamp gitSha does not match runtime commit`);
  }
}

function validateHashBoundFile(entry, manifestFile, label) {
  if (!entry || typeof entry.file !== "string" || !path.isAbsolute(entry.file) || !sha256Value(entry.sha256)) {
    throw new MatrixValidationError(`${manifestFile}: invalid ${label} file/hash binding`);
  }
  let bytes;
  try {
    bytes = readFileSync(entry.file);
  } catch (error) {
    throw new MatrixValidationError(`${manifestFile}: cannot read ${label} ${entry.file}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (sha256(bytes) !== entry.sha256) {
    throw new MatrixValidationError(`${manifestFile}: ${label} sha256 does not match current bytes`);
  }
  if (entry.bytes !== undefined && entry.bytes !== bytes.length) {
    throw new MatrixValidationError(`${manifestFile}: ${label} byte length does not match current bytes`);
  }
}

function validateCandidateTestEvidence(result, manifestFile, suite) {
  validateHashBoundFile(result.stdout, manifestFile, `candidate ${suite} test stdout`);
  validateHashBoundFile(result.stderr, manifestFile, `candidate ${suite} test stderr`);
  const summary = candidateSuiteSummary(readFileSync(result.stdout.file, "utf8"));
  if (summary.tests !== result.discoveredTests
    || summary.pass !== result.passedTests
    || JSON.stringify(summary.skippedTests) !== JSON.stringify(result.skippedTests ?? [])
    || !greenCandidateSuite(summary)) {
    throw new MatrixValidationError(`${manifestFile}: candidate ${suite} TAP summary does not match the manifest`);
  }
}

// Env-gated measurement drivers skip outside their own runs, so a green
// candidate suite is: nothing failed, cancelled or left todo, and every test
// that did not pass is a skip that names its reason.
export function candidateSuiteSummary(tap) {
  const count = name => {
    const match = [...tap.matchAll(new RegExp(`^# ${name} (\\d+)$`, "gm"))].at(-1);
    return match ? Number(match[1]) : undefined;
  };
  const skippedTests = [...tap.matchAll(/^\s*ok \d+ - (.+?) # SKIP(?: (.*))?$/gm)]
    .map(match => ({ name: match[1], reason: (match[2] ?? "").trim() }));
  return {
    tests: count("tests"),
    pass: count("pass"),
    fail: count("fail"),
    cancelled: count("cancelled"),
    skipped: count("skipped") ?? 0,
    todo: count("todo") ?? 0,
    skippedTests
  };
}

export function greenCandidateSuite(summary) {
  return Number.isInteger(summary.tests) && summary.tests > 0
    && Number.isInteger(summary.pass) && summary.pass > 0
    && summary.fail === 0 && summary.cancelled === 0 && summary.todo === 0
    && summary.pass + summary.skipped === summary.tests
    && summary.skippedTests.length === summary.skipped
    && summary.skippedTests.every(entry => entry.reason.length > 0);
}

function validateDependencyInventory(dependencies, manifestFile) {
  const inventory = dependencies?.inventory;
  if (dependencies?.copyMode !== "private-content-verified-copy"
    || !inventory
    || inventory.schemaVersion !== 1
    || inventory.algorithm !== "sha256-path-type-size-content-v1"
    || !Number.isInteger(inventory.fileCount) || inventory.fileCount < 0
    || !Number.isInteger(inventory.directoryCount) || inventory.directoryCount < 0
    || !Number.isInteger(inventory.symlinkCount) || inventory.symlinkCount < 0
    || !Number.isInteger(inventory.totalBytes) || inventory.totalBytes < 0
    || !sha256Value(inventory.sha256)) {
    throw new MatrixValidationError(`${manifestFile}: invalid isolated dependency inventory`);
  }
}

function validateScenarioSplit(scenario, manifestFile, project) {
  const tuning = scenario.tuningRowIds;
  const holdout = scenario.holdoutRowIds;
  if (!Array.isArray(tuning) || tuning.length !== 8 || !Array.isArray(holdout) || holdout.length !== 2) {
    throw new MatrixValidationError(`${manifestFile}: ${project} scenario split must contain 8 tuning and 2 holdout rows`);
  }
  if (tuning.some(id => typeof id !== "string" || !id) || holdout.some(id => typeof id !== "string" || !id)) {
    throw new MatrixValidationError(`${manifestFile}: ${project} scenario split contains an invalid row id`);
  }
  if (new Set([...tuning, ...holdout]).size !== scenario.rowIds.length
    || !sameStringSet([...tuning, ...holdout], scenario.rowIds)) {
    throw new MatrixValidationError(`${manifestFile}: ${project} tuning/holdout split must partition the frozen row ids`);
  }
}

function scenarioRowsFromJsonl(file) {
  const seen = new Set();
  return readFileSync(file, "utf8").split(/\r?\n/).map(line => line.trim()).filter(Boolean).map((line, index) => {
    let row;
    try {
      row = JSON.parse(line);
    } catch (error) {
      throw new MatrixValidationError(`${file}:${index + 1}: invalid scenario JSON: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (!row || typeof row.id !== "string" || !row.id) {
      throw new MatrixValidationError(`${file}:${index + 1}: scenario id is required`);
    }
    if (seen.has(row.id)) throw new MatrixValidationError(`${file}:${index + 1}: duplicate scenario id ${row.id}`);
    if (row.evaluationSplit !== "tuning" && row.evaluationSplit !== "holdout") {
      throw new MatrixValidationError(`${file}:${index + 1}: evaluationSplit must be tuning or holdout`);
    }
    seen.add(row.id);
    const lineRanges = row.golden?.mustReadRanges;
    const coordinateRanges = row.golden?.mustReadCoordinateRangesV2;
    return {
      id: row.id,
      evaluationSplit: row.evaluationSplit,
      hasLineRanges: Boolean(lineRanges && typeof lineRanges === "object" && !Array.isArray(lineRanges) && Object.keys(lineRanges).length > 0),
      hasCoordinateRanges: Array.isArray(coordinateRanges) && coordinateRanges.length > 0
    };
  });
}

function normalizeBuildStamp(value) {
  if (!value || typeof value !== "object") return value;
  const { stampPath: _stampPath, ...stamp } = value;
  return stamp;
}

function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function sameStringArray(actual, expected) {
  return Array.isArray(actual) && actual.length === expected.length && actual.every((value, index) => value === expected[index]);
}

function sameStringSet(actual, expected) {
  return Array.isArray(actual) && actual.length === expected.length && actual.every(value => expected.includes(value));
}

function gitObjectId(value) {
  return typeof value === "string" && /^[0-9a-f]{40,64}$/.test(value);
}

function sha256Value(value) {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}

export function parseEnvAssignment(raw, flag) {
  if (typeof raw !== "string") throw new Error(`${flag} must be KEY=VAL`);
  const eq = raw.indexOf("=");
  if (eq <= 0 || eq === raw.length - 1) throw new Error(`${flag} must be KEY=VAL`);
  const key = raw.slice(0, eq);
  const value = raw.slice(eq + 1);
  if (!ENV_AB_ALLOWLIST.includes(key)) throw new Error(`${flag} key is not allowlisted: ${key}`);
  if (/[\r\n]/.test(value)) throw new Error(`${flag} value contains newlines`);
  return { key, value };
}

export function assignmentsFromPairs(pairs, flag) {
  const assignments = {};
  for (const pair of pairs) {
    if (Object.hasOwn(assignments, pair.key)) throw new Error(`${flag} duplicate key ${pair.key}`);
    assignments[pair.key] = pair.value;
  }
  return assignments;
}

export function fingerprintTreatment(treatment) {
  const env = {};
  for (const key of Object.keys(treatment.env || {}).sort()) env[key] = treatment.env[key];
  const benchArgs = Array.isArray(treatment.benchArgs) ? [...treatment.benchArgs] : [];
  return sha256(JSON.stringify({ env, benchArgs }));
}

export function continueBenchArgs(policy) {
  if (!policy) return [];
  throw new Error("retrieval continuation was removed in JIN N0");
}

export function buildEnvLock(oldTreatment, newTreatment) {
  return {
    allowlist: [...ENV_AB_ALLOWLIST],
    old: { env: oldTreatment.env, benchArgs: oldTreatment.benchArgs, fingerprint: fingerprintTreatment(oldTreatment) },
    new: { env: newTreatment.env, benchArgs: newTreatment.benchArgs, fingerprint: fingerprintTreatment(newTreatment) }
  };
}

function mean(items, key) {
  return items.reduce((total, item) => total + item[key], 0) / items.length;
}

function percentile(values, fraction) {
  const sorted = [...values].sort((left, right) => left - right);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * fraction) - 1));
  return sorted[index];
}

export class MatrixValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = "MatrixValidationError";
  }
}

function parseCli(args) {
  let values;
  try {
    ({ values } = parseArgs({
      args,
      options: {
        help: { type: "boolean", default: false }, "matrix-dir": { type: "string" },
        "expected-runs": { type: "string" }, "p95-limit": { type: "string" },
        manifest: { type: "string" }, "summary-file": { type: "string" },
        "require-p95-contract": { type: "string" }
      },
      strict: true,
      allowPositionals: false
    }));
  } catch (error) {
    throw new MatrixValidationError(`invalid argument: ${error.message}`);
  }
  if (values.help) return { help: true };
  return {
    matrixDir: values["matrix-dir"],
    expectedRuns: numberOption(values["expected-runs"], 5, "--expected-runs"),
    p95Limit: numberOption(values["p95-limit"], 1.25, "--p95-limit"),
    manifestFile: values.manifest,
    summaryFile: values["summary-file"],
    requireP95Contract: values["require-p95-contract"]
  };
}

function numberOption(value, fallback, flag) {
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) throw new MatrixValidationError(`${flag} must be numeric`);
  return parsed;
}

function printUsage() {
  console.log(`usage: node scripts/verify-three-repo-cold-matrix.mjs --matrix-dir <dir> [--manifest <run-manifest.json>] [--expected-runs 5] [--p95-limit 1.25] [--summary-file <file>] [--require-p95-contract ${P95_CONTRACT_STRICT}]`);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === import.meta.filename;
if (isMain) {
  try {
    const cli = parseCli(process.argv.slice(2));
    if (cli.help) {
      printUsage();
    } else {
      const result = verifyMatrix({
        ...cli,
        summaryFile: cli.summaryFile ?? false
      });
      console.table(result.projects.map(project => ({
        project: project.project,
        oldRecall: project.old.recall.toFixed(4),
        newRecall: project.new.recall.toFixed(4),
        oldPRead: project.old.pRead.toFixed(4),
        newPRead: project.new.pRead.toFixed(4),
        newRReadMust: project.new.rReadMust.toFixed(4),
        p95Ratio: project.delta.p95Ratio === null ? "n/a" : project.delta.p95Ratio.toFixed(3),
        p95Policy: project.p95Contract.contractVersion,
        p95: project.p95Contract.status,
        gate: project.passed ? "PASS" : "FAIL"
      })));
      console.log(`status: ${result.status}`);
      console.log(`summary: ${result.summaryFile}`);
      if (result.warnings.length > 0) console.warn(`warnings:\n${result.warnings.join("\n")}`);
      if (!result.passed) process.exitCode = 1;
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 2;
  }
}
