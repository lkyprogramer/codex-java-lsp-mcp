import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { sha256 } from "./ilv2-mac-contracts.mjs";
import { buildSchedule, convertDataset, readJsonl } from "./ilv2-mac-eval-dataset.mjs";
import { FIX_TESTS, MOVED_FIX_TEST, evalFixture, removeTree } from "./ilv2-mac-eval-fixture.mjs";
import { DRIVER_KINDS, SLOT_STATUS, aggregate, hasExactImpactAnchor, materializeCorpus, nearestRank, planQueries, readSpan, readWindow, runBudgetedSlot, runRetrieval, scoreSlot } from "./ilv2-mac-retrieval-eval.mjs";

const RG = process.env.ILV2_RG_BIN ?? "/opt/homebrew/bin/rg";
const text = lines => lines.join("\n");
const receipt = (ordinal, file, startLine, lines, extra = {}) => {
  const body = text(lines);
  return { ordinal, path: file, startLine, endLine: startLine + lines.length - 1, text: body, sha256: sha256(body), bytes: Buffer.byteLength(body), atMs: ordinal * 10, ...extra };
};

test("scoreSlot: credit needs a received range that covers the evidence and hashes to the gold", () => {
  const required = [{ path: "A.java", startLine: 2, endLine: 3, sha256: sha256("b\nc") }, { path: "B.java", startLine: 1, endLine: 1, sha256: sha256("x") }];
  const full = scoreSlot({ status: "COMPLETE", required, receipts: [receipt(1, "Z.java", 1, ["z"]), receipt(2, "A.java", 1, ["a", "b", "c", "d"]), receipt(3, "B.java", 1, ["x"])] });
  assert.deepEqual([full.credited, full.recall, full.firstCorrect.ordinal, full.allRequired.ordinal], [2, 1, 2, 3]);
  assert.equal(full.firstCorrect.bytesThrough, 1 + 7, "bytes received up to the first correct evidence");
  // Missing evidence: B never received.
  assert.equal(scoreSlot({ status: "COMPLETE", required, receipts: [receipt(1, "A.java", 2, ["b", "c"])] }).recall, 0.5);
  // Wrong hash: the right range with other bytes (a stale corpus) earns nothing.
  const stale = scoreSlot({ status: "COMPLETE", required, receipts: [receipt(1, "A.java", 1, ["a", "B", "c"])] });
  assert.deepEqual([stale.credited, stale.wrongHash, stale.firstCorrect], [0, 1, null]);
  // Partial: a window that cuts the evidence is not credit.
  assert.deepEqual(Object.values((({ credited, partial }) => ({ credited, partial }))(scoreSlot({ status: "COMPLETE", required, receipts: [receipt(1, "A.java", 3, ["c", "d"])] }))), [0, 1]);
  // Duplicate candidates: the same range twice counts once and is reported.
  const twice = scoreSlot({ status: "COMPLETE", required, receipts: [receipt(1, "A.java", 2, ["b", "c"]), receipt(2, "A.java", 2, ["b", "c"])] });
  assert.deepEqual([twice.credited, twice.duplicates, twice.bytes], [1, 1, 6]);
  // A missing slot received nothing and keeps its status.
  assert.deepEqual((({ status, recall, receipts }) => ({ status, recall, receipts }))(scoreSlot({ status: "MISSING", required, receipts: [] })), { status: "MISSING", recall: 0, receipts: 0 });
});

test("aggregate: every planned slot is in the denominator; timeouts and missing slots are not zero-latency hits", () => {
  const slot = (driverId, status, recall, firstMs) => ({ driverId, score: { status, recall, required: 2, credited: recall * 2, bytes: 10, duplicates: 0, wrongHash: 0, partial: 0,
    firstCorrect: firstMs == null ? null : { elapsedMs: firstMs, bytesThrough: 5 } } });
  const report = aggregate([slot("p", "COMPLETE", 1, 30), slot("p", "TIMEOUT", 0.5, 90), slot("p", "MISSING", 0, null), slot("p", "ERROR", 0, null)]);
  assert.equal(report.p.planned, 4);
  assert.equal(report.p.meanRecall, 1.5 / 4);
  assert.deepEqual(report.p.status, { COMPLETE: 1, TIMEOUT: 1, MISSING: 1, ERROR: 1 });
  assert.deepEqual([report.p.firstCorrect.n, report.p.firstCorrect.p50Ms, report.p.firstCorrect.maxMs], [2, 30, 90]);
  assert.equal(nearestRank([5, 1, 3, 2, 4], 0.95), 5);
  assert.equal(nearestRank([], 0.5), null);
});

test("planQueries reads only the marked identifiers of the agent-visible task: anchors first, then backtick spans, capped", () => {
  const plan = planQueries({ taskId: "T", anchors: ["PriceRule"], prompt: "Which classes implement `PriceRule` and call `OrderService.total` via quoteAmount? A method is written fqcn#methodName. `A1` `B2` `C3` `D4` `E5`" });
  assert.deepEqual(plan.terms, ["PriceRule", "OrderService.total", "A1", "B2", "C3", "D4"]);
  // A pure-symptom report marks nothing: the plan is empty, never mined from prose.
  assert.deepEqual(planQueries({ taskId: "R", anchors: [], prompt: "Uploading an EmptyFile via FileService.upload returns the wrong type." }).terms, []);
});

async function fixtureRun(t, { kinds, editCuration, deadlineMs = 60000, drivers = [{ id: "native", kind: "native-rg/v1", rg: RG }] } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "mac10-retrieval-"));
  t.after(() => removeTree(root));
  const fixture = await evalFixture(root);
  const datasetDir = path.join(root, `dataset-${Math.random().toString(36).slice(2)}`);
  if (editCuration) {
    const curation = JSON.parse(await readFile(fixture.curationFile, "utf8"));
    editCuration(curation);
    await writeFile(fixture.curationFile, `${JSON.stringify(curation)}\n`);
  }
  const manifest = await convertDataset({ curationFile: fixture.curationFile, inputsFile: fixture.inputsFile, candidateFiles: [fixture.candidatesFile], out: datasetDir });
  const tasksFile = path.join(datasetDir, "tasks-dev.jsonl");
  const scheduleFile = path.join(root, "schedule.jsonl");
  const rows = buildSchedule({ tasks: await readJsonl(tasksFile), drivers: drivers.map(driver => driver.id), repeats: 1, seed: "s", deadlineMs });
  await writeFile(scheduleFile, rows.map(row => JSON.stringify(row)).join("\n") + "\n");
  const driversFile = path.join(root, "drivers.json");
  await writeFile(driversFile, `${JSON.stringify({ schema: "ilv2-mac10-drivers/v1", drivers })}\n`);
  const out = path.join(root, "run");
  const report = await runRetrieval({ datasetFile: path.join(datasetDir, "dataset-manifest.json"), tasksFile, goldFile: path.join(datasetDir, "private/gold-dev.jsonl"),
    scheduleFile, driversFile, inputsFile: fixture.inputsFile, out, driverKinds: { ...DRIVER_KINDS, ...kinds } });
  return { root, fixture, manifest, out, report, scheduleFile, datasetDir };
}

test("native-rg end to end: receipts are real reads of the corpus clone with the repair pre-state overlaid", async t => {
  const { out, report } = await fixtureRun(t);
  assert.equal(report.status, "MEASURED");
  const byTask = Object.fromEntries(report.slots.map(slot => [slot.taskId, slot.score]));
  assert.equal(byTask["FX-CALLERS"].recall, 1);
  assert.equal(byTask["FX-IMPLS"].recall, 1);
  // The repair evidence hash is the pre-state's: credit proves the clone carries the overlay, not the fix.
  assert.equal(byTask["FX-REPAIR"].required, 1);
  // The repair report marks no identifier: an empty plan is counted, not hidden as a zero-recall search.
  assert.equal(report.slots.find(slot => slot.taskId === "FX-REPAIR").planTerms, 0);
  assert.equal(report.byDriver.native.emptyPlanSlots, 1);
  const corpusCalc = await readFile(path.join(out, "corpora/fixture/src/main/java/demo/Calc.java"), "utf8");
  assert.doesNotMatch(corpusCalc, /value > high/);
  // The tests that would reveal the fix are not in the corpus a driver searches; an unrelated test is.
  for (const file of Object.keys(FIX_TESTS).concat(MOVED_FIX_TEST, "src/testFixtures/java/demo/CalcFixtures.java")) assert.equal(existsSync(path.join(out, "corpora/fixture", file)), false, file);
  assert.ok(existsSync(path.join(out, "corpora/fixture/src/test/java/demo/OrderControllerTest.java")));
  assert.equal(existsSync(path.join(out, "corpora/fixture/.git")), false, "the history that holds the fix is not cloned");
  const calls = await readJsonl(path.join(out, "calls.jsonl"));
  assert.ok(calls.every(call => call.receipts.every(item => item.sha256 === sha256(item.text))));
  const identity = JSON.parse(await readFile(path.join(out, "identity.json"), "utf8"));
  assert.match(identity.driverIdentities.native.rgSha256, /^[0-9a-f]{64}$/);
  assert.equal(identity.planner, "anchor-identifier/v2");
});

test("gold is not an input of the plan or the calls: two golds, identical plans and receipts", async t => {
  const first = await fixtureRun(t);
  const second = await fixtureRun(t, { editCuration: curation => {
    curation.tasks[1].answer.value.implementations = ["demo.FlatRule"];
    curation.tasks[1].evidence = curation.tasks[1].evidence.slice(0, 1);
  } });
  assert.notEqual(first.report.identity.goldSha256, second.report.identity.goldSha256);
  assert.equal(first.report.identity.planSha256, second.report.identity.planSha256);
  const receipts = async out => (await readJsonl(path.join(out, "calls.jsonl"))).map(call => call.receipts.map(item => [call.slotId, item.path, item.startLine, item.endLine, item.sha256]));
  assert.deepEqual(await receipts(first.out), await receipts(second.out));
});

test("a slot past its deadline is TIMEOUT, a failing driver ERROR, and both stay scored with what they received", async t => {
  const slow = () => ({ identity: async () => ({ kind: "slow" }), open: async () => ({
    query: async () => { await new Promise(resolve => setTimeout(resolve, 400)); return { payloadBytes: 1, receipts: [] }; }, close: async () => {} }) });
  const broken = () => ({ identity: async () => ({ kind: "broken" }), open: async () => ({ query: async () => { throw new Error("tool exploded"); }, close: async () => {} }) });
  const { report } = await fixtureRun(t, { deadlineMs: 150, kinds: { "slow/v1": slow, "broken/v1": broken },
    drivers: [{ id: "slow", kind: "slow/v1" }, { id: "broken", kind: "broken/v1" }] });
  assert.equal(report.status, "INCOMPLETE");
  // FX-REPAIR's agent-visible text names no code identifier: an empty plan has nothing to time out.
  assert.deepEqual(report.byDriver.slow.status, { TIMEOUT: 2, COMPLETE: 1 });
  assert.deepEqual(report.byDriver.broken.status, { ERROR: 2, COMPLETE: 1 });
  assert.equal(report.byDriver.slow.meanRecall, 0);
  assert.ok(report.slots.filter(slot => slot.driverId === "broken" && slot.taskId !== "FX-REPAIR").every(slot => /tool exploded/.test(slot.error)));
});

test("a tasks file or gold that is not a part of the dataset is refused before any slot runs", async t => {
  const { root, fixture, datasetDir, scheduleFile } = await fixtureRun(t);
  const driversFile = path.join(root, "drivers.json");
  const tampered = path.join(root, "gold-other.jsonl");
  await writeFile(tampered, (await readFile(path.join(datasetDir, "private/gold-dev.jsonl"), "utf8")).replace("demo.FlatRule", "demo.Other"));
  await assert.rejects(runRetrieval({ datasetFile: path.join(datasetDir, "dataset-manifest.json"), tasksFile: path.join(datasetDir, "tasks-dev.jsonl"), goldFile: tampered,
    scheduleFile, driversFile, inputsFile: fixture.inputsFile, out: path.join(root, "run-2") }), /not this dataset's dev gold/);
});

test("materializeCorpus refuses an overlay or an evidence file that is not the frozen one", async t => {
  const { root, fixture, datasetDir } = await fixtureRun(t);
  const record = JSON.parse(await readFile(fixture.inputsFile, "utf8")).find(row => row.name === "fixture");
  const corpus = JSON.parse(await readFile(path.join(datasetDir, "corpus-manifest.json"), "utf8")).corpora.find(row => row.corpusId === "fixture");
  const oraclesRoot = path.join(datasetDir, "private/oracles");
  assert.equal(corpus.overlays.length, 1);
  await assert.rejects(materializeCorpus({ record, oraclesRoot, target: path.join(root, "m-1"),
    corpus: { ...corpus, overlays: corpus.overlays.map(row => ({ ...row, preStateSha256: "0".repeat(64) })) } }), /overlay FX-REPAIR changed/);
  await assert.rejects(materializeCorpus({ record, oraclesRoot, target: path.join(root, "m-2"),
    corpus: { ...corpus, evidenceFiles: corpus.evidenceFiles.map(row => row.path === corpus.overlays[0].path ? row : { ...row, sha256: "0".repeat(64) }) } }), /differs from the frozen input/);
  await assert.rejects(materializeCorpus({ record, oraclesRoot, target: path.join(root, "m-3"),
    corpus: { ...corpus, hidden: corpus.hidden.map((row, index) => index === 0 ? { ...row, sha256: "0".repeat(64) } : row) } }), /hidden test .* differs from the frozen input/);
});

test("paired retrieval charges identical UTF-8 bytes for the same physical EOF window", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "retrieval-eof-"));
  t.after(() => removeTree(root));
  for (const ending of ["", "\n", "\r\n"]) {
    const text = "class C {\n  // 中文😀\n}" + ending;
    await writeFile(path.join(root, "C.java"), text);
    const ordinary = await readWindow(root, "C.java", 2);
    const exact = await readSpan(root, "C.java", 1, 3, undefined, { physicalEnd: true });
    assert.deepEqual(exact, ordinary);
    assert.equal(exact.endLine, text.split("\n").length);
    assert.equal(exact.endLine - Number(text.endsWith("\n")), 3);
    assert.equal(exact.text, text);
    assert.equal(exact.sha256, sha256(text));
    const required = [{ path: "C.java", startLine: 1, endLine: text.split("\n").length, sha256: sha256(text) }];
    const score = scoreSlot({ required, receipts: [ordinary, exact], status: "COMPLETE" });
    assert.equal(score.credited, 1);
    assert.equal(score.bytes, 2 * Buffer.byteLength(text));
    assert.equal(score.duplicates, 1);
    const limited = await readSpan(root, "C.java", 1, 3, { maxLines: 2 });
    assert.equal(limited.text, "class C {\n  // 中文😀");
    const single = await readSpan(root, "C.java", 3, 3, { maxLines: 1 });
    assert.equal(single.endLine, 3);
    assert.equal(single.text, text.split("\n")[2]);
    assert.deepEqual(await readSpan(root, "C.java", 3, 3, { maxLines: 1 }, { physicalEnd: true }), single);
  }
});

test("budgeted paired retrieval uses real rg, static symbol and impact on the same frozen task", { timeout: 300000 }, async t => {
  const config = { kind: "budgeted-paired/v1", rg: RG, serverJs: path.resolve("dist/server.js"), sourceBudgetBytes: 14336, readyTimeoutMs: 120000 };
  const drivers = ["A", "B", "C", "D"].map(arm => ({ ...config, id: arm, arm }));
  const { report, out } = await fixtureRun(t, { drivers, editCuration: curation => {
    curation.tasks.find(task => task.id === "FX-REPAIR").anchors = ["apply"];
  } });
  assert.equal(report.status, "MEASURED", JSON.stringify(report.sessions));
  const slots = report.slots.filter(slot => slot.taskId === "FX-IMPLS");
  const byArm = Object.fromEntries(slots.map(slot => [slot.driverId, slot]));
  assert.deepEqual(Object.keys(byArm).sort(), ["A", "B", "C", "D"]);
  assert.ok(slots.every(slot => slot.score.recall === 1 && slot.score.firstCorrect.elapsedMs <= slot.score.allRequired.elapsedMs));
  assert.ok(slots.every(slot => slot.score.bytes <= config.sourceBudgetBytes));
  const calls = new Map((await readJsonl(path.join(out, "calls.jsonl"))).map(call => [call.slotId, call]));
  const stages = arm => [...new Set(calls.get(byArm[arm].slotId).receipts.map(item => item.stage))];
  assert.deepEqual(stages("A"), ["rg", "read"]);
  assert.deepEqual(stages("B"), ["symbol", "rg", "read"]);
  assert.deepEqual(stages("C"), ["symbol", "impact", "rg", "read"]);
  assert.deepEqual(stages("D"), stages("C"), "PriceRule resolves to a unique source declaration");
  assert.equal(byArm.D.responsesByStage.impact, 1);
  assert.equal(byArm.B.responsesByStage.impact ?? 0, 0);
  assert.ok(byArm.C.payloadBytes > byArm.B.payloadBytes);
  assert.ok(byArm.C.score.duplicates > 0, "repeated windows remain charged");
  const fuzzy = report.slots.find(slot => slot.driverId === "D" && slot.taskId === "FX-REPAIR");
  assert.equal(fuzzy.responsesByStage.impact ?? 0, 0);
  assert.deepEqual(fuzzy.fallbacks, [{ term: "apply", stage: "impact", reason: "NO_EXACT_ANCHOR" }]);
  assert.deepEqual([...new Set(calls.get(fuzzy.slotId).receipts.map(item => item.stage))], ["symbol", "rg", "read"]);
});

test("named configuration retrieval finds a path before spending the shared budget on its short terms", { timeout: 300000 }, async t => {
  const config = { kind: "budgeted-paired/v1", rg: RG, serverJs: path.resolve("dist/server.js"), sourceBudgetBytes: 14336, readyTimeoutMs: 120000 };
  const drivers = ["D", "E"].map(arm => ({ ...config, id: arm, arm }));
  const xml = "src/main/resources/demo/OrderMapper.xml";
  const { report, out } = await fixtureRun(t, { drivers, editCuration: curation => {
    Object.assign(curation.tasks.find(task => task.id === "FX-IMPLS"), {
      category: "xml", pinnedDev: true, prompt: "Which statement is declared in the mapper matching `Order*.xml`?",
      anchors: ["configuration", "Order*.xml"], answer: { slots: { ids: { type: "string-set" } }, value: { ids: ["findTotal"] } },
      evidence: [{ path: xml, startLine: 2, endLine: 4, why: "The mapper contains the requested statement." }]
    });
  } });
  assert.equal(report.status, "MEASURED", JSON.stringify(report.sessions));
  const calls = new Map((await readJsonl(path.join(out, "calls.jsonl"))).map(call => [call.slotId, call]));
  const slot = (taskId, arm) => report.slots.find(s => s.taskId === taskId && s.driverId === arm);
  const baseline = slot("FX-IMPLS", "D");
  const named = slot("FX-IMPLS", "E");
  assert.equal(baseline.score.credited, 0);
  assert.equal(named.score.recall, 1);
  const [first] = calls.get(named.slotId).receipts;
  assert.deepEqual([first.stage, first.path], ["named-file", xml]);
  assert.ok(named.budget.receivedBytes <= config.sourceBudgetBytes);
  const content = arm => calls.get(slot("FX-CALLERS", arm).slotId).receipts.map(r => [r.term, r.stage, r.path, r.startLine, r.endLine, r.sha256]);
  assert.deepEqual(content("E"), content("D"), "an ordinary Java query keeps the same stages and evidence");
});

test("E/F routes explicit caller questions to call-site windows and preserves unrelated Java receipts", { timeout: 300000 }, async t => {
  const config = { kind: "budgeted-paired/v1", rg: RG, serverJs: path.resolve("dist/server.js"), sourceBudgetBytes: 14336, readyTimeoutMs: 120000 };
  const drivers = ["E", "F"].map(arm => ({ ...config, id: arm, arm }));
  const { report, out } = await fixtureRun(t, { drivers });
  assert.equal(report.status, "MEASURED", JSON.stringify(report.sessions));
  const calls = new Map((await readJsonl(path.join(out, "calls.jsonl"))).map(call => [call.slotId, call]));
  const result = (id, arm) => report.slots.find(slot => slot.taskId === id && slot.driverId === arm);
  const callers = result("FX-CALLERS", "F");
  assert.equal(callers.score.recall, 1);
  const first = calls.get(callers.slotId).receipts[callers.score.firstCorrect.ordinal - 1];
  assert.equal(first.stage, "caller-window");
  assert.equal(first.path, "src/main/java/demo/OrderService.java");
  assert.match(first.text, /Calc\.clamp\(/);
  assert.ok(callers.responsesByStage["caller-files"] > 0 && callers.responsesByStage["caller-lines"] > 0);
  assert.ok(callers.score.bytes <= config.sourceBudgetBytes);
  assert.equal(result("FX-CALLERS", "E").responsesByStage["caller-lines"], undefined);
  const receipts = arm => calls.get(result("FX-IMPLS", arm).slotId).receipts.map(r => [r.term, r.stage, r.path, r.startLine, r.endLine, r.sha256]);
  assert.deepEqual(receipts("F"), receipts("E"));
});

test("automatic impact requires one exact source declaration in a complete fresh result", () => {
  const declaration = { binding: "source-declaration", matchedBy: ["exact"], declaration: { name: "订单" } };
  const result = { indexView: { state: "FRESH" }, scopeState: "READY", exact: "match", candidates: [declaration], truncated: false, selectionLimited: false };
  assert.equal(hasExactImpactAnchor(result), true);
  for (const change of [
    { indexView: { state: "STALE" } }, { indexView: undefined }, { scopeState: "PARTIAL" },
    { exact: "ambiguous" }, { exact: "miss" }, { exact: undefined }, { truncated: true }, { selectionLimited: true },
    { truncated: undefined }, { selectionLimited: undefined },
    { candidates: [] }, { candidates: [declaration, declaration] }, { candidates: [{ ...declaration, binding: "ambiguous" }] },
    { candidates: [{ ...declaration, matchedBy: ["framework"] }] }, { candidates: [{ ...declaration, matchedBy: ["identifier"] }] }
  ]) assert.equal(hasExactImpactAnchor({ ...result, ...change }), false, JSON.stringify(change));
});

test("product-mcp: the candidate's static query locates the evidence through its own isolated owner", { timeout: 300000 }, async t => {
  const serverJs = path.resolve("dist/server.js");
  const { report, out } = await fixtureRun(t, { deadlineMs: 120000, drivers: [{ id: "product", kind: "product-mcp/v1", serverJs, readyTimeoutMs: 120000 }] });
  assert.equal(report.status, "MEASURED", JSON.stringify(report.sessions));
  const byTask = Object.fromEntries(report.slots.map(slot => [slot.taskId, slot.score]));
  const received = (await readJsonl(path.join(out, "calls.jsonl"))).map(call => [call.slotId, call.receipts.map(item => `${item.term}:${item.path}:${item.startLine}`)]);
  assert.equal(byTask["FX-IMPLS"].recall, 1, JSON.stringify(received));
  assert.ok(report.sessions["fixture/product"].readyMs > 0);
});

test("paired source budget charges repeated UTF-8 windows and keeps records received before cutoff", async () => {
  const item = receipt(1, "A.java", 1, ["界"]);
  const slot = { slotId: "paired", deadlineMs: 60000 };
  const plan = { terms: ["A", "B"] };
  const session = {
    sourceBudgetBytes: 6,
    query(term, { delivery }) {
      delivery.payload("rg", 20);
      delivery.source("rg", item);
      delivery.source("read", item);
      delivery.source("symbol", receipt(2, "B.java", 1, ["x"]));
    }
  };
  const result = await runBudgetedSlot({ slot, plan, session });
  assert.deepEqual(result.budget, { limitBytes: 6, receivedBytes: 6, blocked: { term: "A", stage: "symbol", bytes: 1, remainingBytes: 0 } });
  assert.equal(result.payloadBytes, 20);
  assert.deepEqual(result.responsesByStage, { rg: 1 });
  assert.equal(result.receipts.length, 2);
  assert.deepEqual(result.receipts.map(item => item.ordinal), [1, 2]);
  const required = [{ path: "A.java", startLine: 1, endLine: 1, sha256: sha256("界") }];
  const score = scoreSlot({ required, receipts: result.receipts, status: result.status });
  assert.equal(score.firstCorrect.bytesThrough, 3);
  assert.equal(score.allRequired.bytesThrough, 3);
  assert.equal(score.duplicates, 1);
  assert.equal(score.bytes, 6);
});

test("paired source budget preserves native evidence when the added tool fails", async () => {
  const slot = { slotId: "paired", deadlineMs: 60000 };
  const plan = { terms: ["A"] };
  const session = {
    sourceBudgetBytes: 3,
    query(term, { delivery }) {
      delivery.source("read", receipt(1, "A.java", 1, ["abc"]));
      delivery.payload("symbol", 70);
      delivery.fallback("symbol", "TOOL_ERROR");
      throw new Error("unready");
    }
  };
  const result = await runBudgetedSlot({ slot, plan, session });
  assert.equal(result.status, SLOT_STATUS.ERROR);
  assert.equal(result.error, "unready");
  assert.equal(result.receipts.length, 1);
  assert.equal(result.budget.receivedBytes, 3);
  assert.equal(result.payloadByStage.symbol, 70);
  assert.deepEqual(result.fallbacks, [{ term: "A", stage: "symbol", reason: "TOOL_ERROR" }]);
});

test("paired retrieval rejects different budgets or missing arms before opening a driver", async t => {
  const config = { kind: "budgeted-paired/v1", rg: RG, serverJs: path.resolve("dist/server.js"), sourceBudgetBytes: 40 };
  const drivers = ["A", "B", "C"].map(arm => ({ ...config, id: arm, arm }));
  await assert.rejects(fixtureRun(t, { drivers: drivers.slice(0, 2) }), /requires A, B and C/);
  await assert.rejects(fixtureRun(t, { drivers: drivers.map(driver => driver.arm === "C" ? { ...driver, sourceBudgetBytes: 41 } : driver) }), /identical driver settings/);
  await assert.rejects(fixtureRun(t, { drivers: [...drivers, { ...config, id: "E", arm: "E" }] }), /requires A, B and C/);
});

test("paired retrieval falls back for every term when the added backend is unavailable", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "mac10-native-fallback-"));
  t.after(() => removeTree(root));
  await writeFile(path.join(root, "Queries.java"), "class First {}\nclass Second {}\n");
  const kind = "budgeted-paired/v1";
  const driver = DRIVER_KINDS[kind]({ kind, arm: "B", rg: RG, serverJs: path.join(root, "missing", "server.js"), sourceBudgetBytes: 1024 });
  const session = await driver.open(root, { workDir: root });
  try {
    const terms = ["First", "Second"];
    const result = await runBudgetedSlot({ slot: { slotId: "fallback", deadlineMs: 60000 }, plan: { terms }, session });
    assert.equal(result.status, SLOT_STATUS.ERROR);
    assert.match(result.error, /owner entry missing/);
    assert.deepEqual(result.fallbacks.map(item => item.term), terms);
    assert.deepEqual(result.receipts.filter(item => item.stage === "rg").map(item => item.term), terms);
  } finally {
    await session.close();
  }
});
