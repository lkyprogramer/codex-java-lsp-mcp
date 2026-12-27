import assert from "node:assert/strict";
import test from "node:test";
import type { JavaTypeRef } from "../java-index/index-types.js";
import {
  knowledgeEdgeId,
  knowledgeExternalTypeId,
  knowledgeFileId,
  knowledgeIdForType,
  knowledgeMemberId,
  knowledgeParameterId,
  knowledgeTypeId,
  resolveTypeRefKnowledgeId,
  signatureHash
} from "./entity-id.js";

test("entity ids are repo-relative and independent of path separators", () => {
  const left = knowledgeFileId("src/main/java/demo/A.java");
  const right = knowledgeFileId("src\\main\\java\\demo\\A.java");
  assert.equal(left, right);
  assert.equal(left.includes("/Users/"), false);
  assert.equal(left, "src/main/java/demo/A.java");
});

test("type and member ids follow file#type#member#signatureHash", () => {
  const typeId = knowledgeTypeId("src/main/java/demo/A.java", "demo.A");
  assert.equal(typeId, "src/main/java/demo/A.java#demo.A");
  const memberId = knowledgeMemberId(typeId, "save", "save(java.lang.String)");
  assert.equal(memberId.startsWith(`${typeId}#save#`), true);
  assert.equal(memberId.split("#").length, 4);
  assert.equal(signatureHash("save(java.lang.String)"), signatureHash("save(java.lang.String)"));
  assert.notEqual(signatureHash("save(java.lang.String)"), signatureHash("save(int)"));
});

test("same inputs produce the same ids", () => {
  const first = knowledgeMemberId(knowledgeTypeId("a/B.java", "B"), "m", "m()");
  const second = knowledgeMemberId(knowledgeTypeId("a/B.java", "B"), "m", "m()");
  assert.equal(first, second);
  assert.equal(knowledgeParameterId(first, 0), knowledgeParameterId(first, 0));
  assert.notEqual(knowledgeParameterId(first, 0), knowledgeParameterId(first, 1));
});

test("edge ids stay root-independent", () => {
  const id = knowledgeEdgeId({
    kind: "CONTAINS",
    fromId: "src/A.java",
    toId: "src/A.java#A"
  });
  assert.equal(id.includes("/Users/"), false);
});

test("resolveTypeRefKnowledgeId resolves RESOLVED_REPO, EXTERNAL, and unresolved fallback", () => {
  const repoType = { fileId: "file:src/main/java/demo/Order.java", fqn: "demo.Order", typeId: "type:demo.Order" };
  const store = { typesById: new Map([[repoType.typeId, repoType]]) };

  const repoRef: JavaTypeRef = {
    text: "Order",
    simpleName: "Order",
    qualifiedName: "demo.Order",
    typeArguments: [],
    arrayDepth: 0,
    resolution: { state: "RESOLVED_REPO", typeId: repoType.typeId, strategy: "EXPLICIT_IMPORT" }
  };
  assert.equal(resolveTypeRefKnowledgeId(repoRef, store), knowledgeIdForType(repoType));

  const externalRef: JavaTypeRef = {
    text: "String",
    simpleName: "String",
    qualifiedName: "java.lang.String",
    typeArguments: [],
    arrayDepth: 0,
    resolution: { state: "EXTERNAL", qualifiedName: "java.lang.String", strategy: "JAVA_LANG" }
  };
  assert.equal(resolveTypeRefKnowledgeId(externalRef, store), knowledgeExternalTypeId("java.lang.String"));

  const unresolvedRef: JavaTypeRef = {
    text: "Missing",
    simpleName: "Missing",
    typeArguments: [],
    arrayDepth: 0,
    resolution: { state: "UNRESOLVED" }
  };
  assert.equal(resolveTypeRefKnowledgeId(unresolvedRef, store), undefined);
  assert.equal(
    resolveTypeRefKnowledgeId(unresolvedRef, store, ref => `fallback:${ref.simpleName}`),
    "fallback:Missing"
  );

  let calledForUndefined = false;
  assert.equal(
    resolveTypeRefKnowledgeId(undefined, store, () => {
      calledForUndefined = true;
      return "unexpected";
    }),
    undefined
  );
  assert.equal(calledForUndefined, false);
});

test("resolveTypeRefKnowledgeId returns undefined without calling onUnresolved when RESOLVED_REPO entry is missing", () => {
  const store = { typesById: new Map<string, { fileId: string; fqn?: string; typeId: string }>() };
  const missingRepoRef: JavaTypeRef = {
    text: "Ghost",
    simpleName: "Ghost",
    qualifiedName: "demo.Ghost",
    typeArguments: [],
    arrayDepth: 0,
    resolution: { state: "RESOLVED_REPO", typeId: "type:demo.Ghost", strategy: "EXPLICIT_IMPORT" }
  };
  let fallbackCalled = false;
  const resolved = resolveTypeRefKnowledgeId(missingRepoRef, store, () => {
    fallbackCalled = true;
    return "ext:demo.Ghost";
  });
  assert.equal(resolved, undefined);
  assert.equal(fallbackCalled, false);
});
