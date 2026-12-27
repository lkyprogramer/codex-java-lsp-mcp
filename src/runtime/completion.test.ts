import assert from "node:assert/strict";
import test from "node:test";
import { completionForError, isCacheableCompletion } from "./completion.js";

test("only COMPLETE results are cacheable", () => {
  assert.equal(isCacheableCompletion("COMPLETE"), true);
  assert.equal(isCacheableCompletion("PARTIAL_TIMEOUT"), false);
  assert.equal(isCacheableCompletion("PARTIAL_LIMIT"), false);
  assert.equal(isCacheableCompletion("CANCELLED"), false);
  assert.equal(isCacheableCompletion("FAILED"), false);
});

test("completionForError maps terminal and failure error codes to Completion", () => {
  assert.equal(completionForError("DEADLINE_EXCEEDED"), "PARTIAL_TIMEOUT");
  assert.equal(completionForError("CANCELLED"), "CANCELLED");
  assert.equal(completionForError("JDT_SERVER_ERROR"), "FAILED");
  assert.equal(completionForError("JDT_BROKEN"), "FAILED");
  assert.equal(completionForError("JDT_NOT_READY"), "FAILED");
  assert.equal(completionForError("JDT_BACKOFF"), "FAILED");
  assert.equal(completionForError("INVALID_INPUT"), "FAILED");
});
