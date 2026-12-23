import assert from "node:assert/strict";
import test from "node:test";
import { classifyEvidenceRole, layoutPrefix, pathNameTokens } from "./context-helpers.js";
import type { ProvingStep } from "./evidence-bundle.js";

function step(kind: string): ProvingStep {
  return { kind, fromId: "src/A.java#A", toId: "src/B.java#B" };
}

test("classifyEvidenceRole returns ANCHOR for hop 0 regardless of proving steps", () => {
  assert.equal(classifyEvidenceRole([], 0), "ANCHOR");
  assert.equal(classifyEvidenceRole([step("MYBATIS_METHOD_BINDS_STATEMENT")], 0), "ANCHOR");
  assert.equal(classifyEvidenceRole([step("CALLS_EXACT")], 0), "ANCHOR");
});

test("classifyEvidenceRole maps every edge-kind branch to its EvidenceRole", () => {
  assert.equal(classifyEvidenceRole([step("MYBATIS_METHOD_BINDS_STATEMENT")], 1), "PERSISTENCE");
  assert.equal(classifyEvidenceRole([step("JPA_RELATION")], 1), "PERSISTENCE");
  assert.equal(classifyEvidenceRole([step("REPOSITORY_MANAGES_ENTITY")], 1), "PERSISTENCE");
  assert.equal(classifyEvidenceRole([step("SQL_TOUCHES_TABLE")], 1), "PERSISTENCE");

  assert.equal(classifyEvidenceRole([step("SPRING_INJECTS")], 1), "FRAMEWORK");
  assert.equal(classifyEvidenceRole([step("PUBLISHES_EVENT")], 1), "FRAMEWORK");
  assert.equal(classifyEvidenceRole([step("CONSUMES_EVENT")], 1), "FRAMEWORK");

  assert.equal(classifyEvidenceRole([step("TEST_COVERS")], 1), "TEST");
  assert.equal(classifyEvidenceRole([step("MOCKS_TYPE")], 1), "TEST");
  assert.equal(classifyEvidenceRole([step("USES_FIXTURE")], 1), "TEST");

  assert.equal(classifyEvidenceRole([step("IMPLEMENTS")], 1), "IMPLEMENTATION");
  assert.equal(classifyEvidenceRole([step("DISPATCHES_TO")], 1), "IMPLEMENTATION");
  assert.equal(classifyEvidenceRole([step("PERMITS")], 1), "IMPLEMENTATION");

  assert.equal(classifyEvidenceRole([step("CALLED_BY")], 1), "CALLER");

  assert.equal(classifyEvidenceRole([step("CALLS_EXACT")], 1), "CALLEE");
  assert.equal(classifyEvidenceRole([step("CALLS_VIRTUAL")], 1), "CALLEE");
  assert.equal(classifyEvidenceRole([step("CONSTRUCTS")], 1), "CALLEE");
  assert.equal(classifyEvidenceRole([step("METHOD_REFERENCE")], 1), "CALLEE");

  assert.equal(classifyEvidenceRole([step("EXTENDS")], 1), "CONTRACT");
  assert.equal(classifyEvidenceRole([step("DECLARES")], 1), "CONTRACT");
  assert.equal(classifyEvidenceRole([step("IMPORTS")], 1), "CONTRACT");

  assert.equal(classifyEvidenceRole([], 1), "DATAFLOW");
  assert.equal(classifyEvidenceRole([step("UNKNOWN_EDGE")], 2), "DATAFLOW");
});

test("classifyEvidenceRole enforces the seven-branch precedence ladder", () => {
  assert.equal(classifyEvidenceRole([step("IMPORTS"), step("MYBATIS_XML")], 2), "PERSISTENCE");
  assert.equal(classifyEvidenceRole([step("SPRING_BEAN"), step("JPA_RELATION")], 2), "PERSISTENCE");
  assert.equal(classifyEvidenceRole([step("TEST_COVERS"), step("SPRING_BEAN")], 2), "FRAMEWORK");
  assert.equal(classifyEvidenceRole([step("IMPLEMENTS"), step("MOCKS_TYPE")], 2), "TEST");
  assert.equal(classifyEvidenceRole([step("CALLED_BY"), step("DISPATCHES_TO")], 2), "IMPLEMENTATION");
  assert.equal(classifyEvidenceRole([step("CALLS_EXACT"), step("CALLED_BY")], 2), "CALLER");
  assert.equal(classifyEvidenceRole([step("EXTENDS"), step("CONSTRUCTS")], 2), "CALLEE");
  assert.equal(classifyEvidenceRole([step("CONTAINS"), step("DECLARES")], 2), "CONTRACT");
});

test("layoutPrefix extracts module prefixes for /src/, src/, and fallback paths", () => {
  assert.equal(layoutPrefix("billing-service/src/main/java/com/acme/Pay.java"), "billing-service");
  assert.equal(layoutPrefix("services/billing/src/test/java/com/acme/PayTest.java"), "services/billing");
  assert.equal(layoutPrefix("/src/main/java/App.java"), "");
  assert.equal(layoutPrefix("src"), "src");
  assert.equal(layoutPrefix("src/main/java/App.java"), "src");
  assert.equal(layoutPrefix("module/sub/deep/App.java"), "module/sub");
  assert.equal(layoutPrefix("App.java"), "App.java");
  assert.equal(layoutPrefix(""), "");
});

test("pathNameTokens splits Java basenames with and without stopWords", () => {
  const path = "billing/src/main/java/com/acme/OrderV2PaymentServiceImpl.java";
  assert.deepEqual(
    pathNameTokens(path),
    new Set(["order", "payment", "service", "impl"])
  );

  const stopWords = new Set(["service", "impl"]);
  assert.deepEqual(
    pathNameTokens(path, stopWords),
    new Set(["order", "payment"])
  );

  assert.deepEqual(pathNameTokens("src/DTO.java"), new Set());
  assert.deepEqual(pathNameTokens("OrderItem2026Handler.JAVA"), new Set(["order", "item", "handler"]));
  assert.deepEqual(pathNameTokens("OrderItem2026Handler.JAVA", new Set(["handler"])), new Set(["order", "item"]));
  assert.deepEqual(pathNameTokens(""), new Set());
});
