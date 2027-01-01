import assert from "node:assert/strict";
import test from "node:test";
import { enumValue, isSha256, nonNegativeInteger, positiveInteger, required } from "./cli-utils.mjs";

test("isSha256 accepts lowercase 64-hex strings and rejects invalid inputs", () => {
  assert.equal(isSha256("a".repeat(64)), true);
  assert.equal(isSha256("0123456789abcdef".repeat(4)), true);
  assert.equal(isSha256("A".repeat(64)), false);
  assert.equal(isSha256("a".repeat(63)), false);
  assert.equal(isSha256("a".repeat(65)), false);
  assert.equal(isSha256("g".repeat(64)), false);
  assert.equal(isSha256(null), false);
  assert.equal(isSha256(undefined), false);
  assert.equal(isSha256(123), false);
});

test("required returns truthy values and throws Error or custom ErrorClass when missing", () => {
  assert.equal(required("/tmp/out", "--output"), "/tmp/out");
  assert.throws(() => required("", "--output"), { name: "Error", message: "--output is required" });
  assert.throws(() => required(undefined, "--events"), { name: "Error", message: "--events is required" });

  class CustomError extends Error {
    constructor(message) {
      super(message);
      this.name = "CustomError";
    }
  }
  assert.throws(
    () => required(undefined, "--trace", CustomError),
    error => error instanceof CustomError && error.message === "--trace is required"
  );
});

test("positiveInteger parses strictly positive integers and rejects 0, negatives, floats, and NaN", () => {
  assert.equal(positiveInteger("1", "--runs"), 1);
  assert.equal(positiveInteger(42, "--runs"), 42);
  for (const bad of ["0", 0, "-1", "1.5", "", "abc", undefined, Infinity]) {
    assert.throws(() => positiveInteger(bad, "--runs"), /--runs must be a positive integer/);
  }
});

test("nonNegativeInteger parses 0 and positive integers and rejects negatives, floats, and NaN", () => {
  assert.equal(nonNegativeInteger("0", "--warmup-ms"), 0);
  assert.equal(nonNegativeInteger(0, "--warmup-ms"), 0);
  assert.equal(nonNegativeInteger("250", "--warmup-ms"), 250);
  for (const bad of ["-1", -5, "1.5", "abc", undefined, Infinity]) {
    assert.throws(() => nonNegativeInteger(bad, "--warmup-ms"), /--warmup-ms must be a non-negative integer/);
  }
});

test("enumValue returns allowed members and throws listing allowed options otherwise", () => {
  const allowed = new Set(["present", "absent", "unknown"]);
  assert.equal(enumValue("present", "--java-index", allowed), "present");
  assert.throws(
    () => enumValue("invalid", "--java-index", allowed),
    /--java-index must be one of present, absent, unknown/
  );
});
