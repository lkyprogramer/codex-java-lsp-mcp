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
