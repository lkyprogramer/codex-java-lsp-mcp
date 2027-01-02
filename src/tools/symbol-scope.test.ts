import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";
import { prepareJavaSymbol, symbolSchema } from "./symbol.js";
import { publicModule } from "../repo-layout.js";

test("the root module is \".\" in public locations, matching the scope a caller passes back", () => {
  assert.equal(publicModule(undefined, "src/main/java/demo/A.java"), ".");
  assert.equal(publicModule("", "src/test/java/demo/A.java"), ".");
  assert.equal(publicModule(undefined, "src\\main\\java\\demo\\A.java"), ".");
  assert.equal(publicModule("a/core", "a/core/src/main/java/demo/A.java"), "a/core");
  assert.equal(publicModule("billing", "modules/billing/src/main/java/A.java"), "billing");
  assert.equal(publicModule(undefined, "lib/A.java"), undefined, "no recognised layout stays unknown");
  assert.equal(publicModule(undefined, "srcx/A.java"), undefined);
  assert.equal(publicModule(undefined, undefined), undefined);
});

test("symbol admission preserves scope validation before reporting a retired backend", () => {
  const parse = (options: Record<string, unknown>) => z.object(symbolSchema).parse({ query: "Pay", ...options });
  for (const scope of [{ module: "." }, { sourceSet: "main" }, { layer: "service" }]) {
    assert.throws(() => prepareJavaSymbol(parse({ backend: "jdt", ...scope })), { code: "INVALID_INPUT" });
  }
  assert.throws(() => prepareJavaSymbol(parse({ layer: "service" })), { code: "INVALID_INPUT" });
  assert.throws(() => prepareJavaSymbol(parse({ backend: "jdt" })), { code: "JDT_REMOVED" });
  assert.doesNotThrow(() => prepareJavaSymbol(parse({ module: "." })));
});

test("static symbol admission rejects position arguments on a text query and gates operation=evidence hints on experimentalSymbolOps", () => {
  const schema = z.object(symbolSchema);
  const query = { query: "支付", file: "src/支付.java" };
  assert.doesNotThrow(() => prepareJavaSymbol(schema.parse(query)));
  for (const operation of [undefined, "query"] as const) {
    assert.throws(() => prepareJavaSymbol(schema.parse({ ...query, operation, line: 3, column: 4 })), error => {
      assert.equal((error as { code?: string }).code, "INVALID_INPUT");
      const message = error instanceof Error ? error.message : String(error);
      assert.match(message, /line and column/);
      assert.doesNotMatch(message, /operation=evidence/);
      assert.match(message, /operation=query|java_impact/);
      return true;
    });
    assert.throws(() => prepareJavaSymbol(schema.parse({ ...query, operation, line: 3, column: 4 }), { experimentalSymbolOps: true }), {
      code: "INVALID_INPUT", message: /line and column.*operation=evidence/
    });
  }
  for (const invalid of [
    { operation: "query", query: "支付", symbolId: "jsym:mac1:demo" },
    { file: "src/支付.java", line: 3, column: 4, symbolId: "jsym:mac1:demo" }
  ]) {
    assert.throws(() => prepareJavaSymbol(schema.parse(invalid)), error => {
      assert.equal((error as { code?: string }).code, "INVALID_INPUT");
      const message = error instanceof Error ? error.message : String(error);
      assert.match(message, /symbolId/);
      assert.doesNotMatch(message, /operation=evidence/);
      assert.match(message, /operation=query|java_impact/);
      return true;
    });
    assert.throws(() => prepareJavaSymbol(schema.parse(invalid), { experimentalSymbolOps: true }), {
      code: "INVALID_INPUT", message: /symbolId.*operation":"evidence/
    });
  }
});

test("static evidence rejects discovery fields it would otherwise ignore", () => {
  const schema = z.object(symbolSchema);
  const position = { operation: "evidence", file: "src/支付.java", line: 3, column: 4 };
  assert.doesNotThrow(() => prepareJavaSymbol(schema.parse(position)));
  assert.throws(() => prepareJavaSymbol(schema.parse({ ...position, query: "支付", module: ".", limit: 1 })), {
    code: "INVALID_INPUT", message: /query, limit, module/
  });
});
