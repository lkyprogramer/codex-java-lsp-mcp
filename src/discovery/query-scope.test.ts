// input: runStaticDiscovery with a fake client publishing index coverage
//        roots, over a real temp repo layout.
// output: R06 review regression lock: an EMPTY scope is complete only for a
//         READY index that covers everything on disk for that scope; Maven
//         artifactIds name modules whose directory differs; the static query
//         limit text derives from the shared constant.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { DISCOVERY_DEFAULT_LIMIT, DISCOVERY_MAX_LIMIT, runStaticDiscovery } from "./query.js";
import { symbolSchema, STATIC_QUERY_LIMIT_DESCRIPTION } from "../tools/symbol.js";
import type { EntitySearchOptions } from "../java-index/entity-search.js";
import type { JavaIndexClientApi } from "../java-index/java-index-client-api.js";
import { probeLayout, probeLayoutOffThread } from "../layout-probe.js";

function client(roots: string[], state: "READY" | "BUILDING", calls: EntitySearchOptions[]): JavaIndexClientApi {
  return {
    status: async () => ({ state, indexedGeneration: 1, coverage: roots.map(root => ({ root, state: "COMPLETE", generation: 1 })) }),
    querySearch: async (_task: string, options: EntitySearchOptions) => {
      calls.push(options);
      return { hits: [], truncated: false, selectionLimited: false, work: { postings: 0 }, generation: 1 };
    }
  } as unknown as JavaIndexClientApi;
}

async function layout(dirs: string[], files: Record<string, string> = {}): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "query-scope-"));
  for (const dir of dirs) await mkdir(path.join(root, dir), { recursive: true });
  for (const [rel, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, rel)), { recursive: true });
    await writeFile(path.join(root, rel), text, "utf8");
  }
  return root;
}

test("R06 review: an unknown module is a complete EMPTY only when nothing on disk is unindexed", async () => {
  const root = await layout(["svc/src/main/java", "newmod/src/main/java"]);
  try {
    const calls: EntitySearchOptions[] = [];
    const roots = ["svc/src/main/java"];
    const unknown = await runStaticDiscovery(client(roots, "READY", calls), { repoRoot: root, query: "Order", module: "nope" });
    assert.deepEqual([unknown.scopeState, unknown.stopReason, unknown.scope], ["READY", "scope_empty", { state: "EMPTY", reason: "UNKNOWN_MODULE" }]);
    const added = await runStaticDiscovery(client(roots, "READY", calls), { repoRoot: root, query: "Order", module: "newmod" });
    assert.equal(added.scopeState, "PARTIAL", "a module on disk the index does not cover yet is not a complete empty answer");
    assert.equal(added.stopReason, "index_partial");
    const noTests = await runStaticDiscovery(client(roots, "READY", calls), { repoRoot: root, query: "Order", module: "svc", sourceSet: "test" });
    assert.deepEqual([noTests.scopeState, noTests.scope], ["READY", { state: "EMPTY", reason: "NO_SOURCE_ROOT" }]);
    const building = await runStaticDiscovery(client(roots, "BUILDING", calls), { repoRoot: root, query: "Order", module: "nope" });
    assert.equal(building.scopeState, "PARTIAL", "a non-READY index never yields a complete EMPTY");
    const escape = await runStaticDiscovery(client(roots, "READY", calls), { repoRoot: root, query: "Order", module: "../.." });
    assert.equal(escape.scopeState, "READY", "the on-disk probe never looks outside the repository");
    assert.equal(calls.length, 0, "EMPTY never runs a query");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("R06 review: a Maven artifactId names a module whose directory differs; the parent artifactId does not", async () => {
  const pom = (own: string) => `<project><parent><artifactId>platform-parent</artifactId></parent><!-- <artifactId>commented</artifactId> --><artifactId>${own}</artifactId></project>`;
  const root = await layout(["svc-dir/src/main/java", "api-dir/src/main/java"], {
    "svc-dir/pom.xml": pom("order-service"),
    "api-dir/pom.xml": pom("order-api")
  });
  try {
    const calls: EntitySearchOptions[] = [];
    const roots = ["svc-dir/src/main/java", "api-dir/src/main/java"];
    const byArtifact = await runStaticDiscovery(client(roots, "READY", calls), { repoRoot: root, query: "Order", module: "order-service" });
    assert.deepEqual(byArtifact.scope, { state: "RESOLVED", sourceRootIds: ["svc-dir/src/main/java"] });
    assert.deepEqual(calls[0]!.scope?.sourceRoots, ["svc-dir/src/main/java"]);
    for (const module of ["platform-parent", "commented"]) {
      const r = await runStaticDiscovery(client(roots, "READY", calls), { repoRoot: root, query: "Order", module });
      assert.deepEqual(r.scope, { state: "EMPTY", reason: "UNKNOWN_MODULE" }, module);
    }
    const byDir = await runStaticDiscovery(client(roots, "READY", calls), { repoRoot: root, query: "Order", module: "api-dir" });
    assert.deepEqual(byDir.scope, { state: "RESOLVED", sourceRootIds: ["api-dir/src/main/java"] }, "directory names still win");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("R07 review: the java_symbol static-query limit text comes from the shared constants", () => {
  assert.ok(STATIC_QUERY_LIMIT_DESCRIPTION.includes(`1..${DISCOVERY_MAX_LIMIT}`));
  assert.ok(STATIC_QUERY_LIMIT_DESCRIPTION.includes(`default ${DISCOVERY_DEFAULT_LIMIT}`));
});

test("registered integrationTest queries select only their own indexed roots", async () => {
  const roots = ["svc/src/main/java", "svc/src/test/java", "svc/src/integrationTest/java", "other/src/integrationTest/java"];
  const root = await layout(roots);
  try {
    const calls: EntitySearchOptions[] = [];
    const sourceSet = symbolSchema.sourceSet.parse("integrationTest");
    const args = { repoRoot: root, query: "Order", module: "svc", sourceSet } as const;
    const indexed = await runStaticDiscovery(client(roots, "READY", calls), args);
    assert.deepEqual(indexed.scope, { state: "RESOLVED", sourceRootIds: ["svc/src/integrationTest/java"] });
    assert.deepEqual(calls.at(-1)?.scope?.sourceRoots, ["svc/src/integrationTest/java"]);
    const main = await runStaticDiscovery(client(roots, "READY", calls), { ...args, sourceSet: "main" });
    assert.deepEqual(main.scope, { state: "RESOLVED", sourceRootIds: ["svc/src/main/java"] });
    const unit = await runStaticDiscovery(client(roots, "READY", calls), { ...args, sourceSet: "test" });
    assert.deepEqual(unit.scope, { state: "RESOLVED", sourceRootIds: ["svc/src/test/java"] });
    const oldIndex = await runStaticDiscovery(client(roots.slice(0, 2), "READY", calls), args);
    assert.equal(oldIndex.scopeState, "PARTIAL");
    assert.equal(oldIndex.stopReason, "index_partial");
    assert.equal(calls.length, 3);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("known unindexed roots make negative answers partial across module and source-set selectors", async () => {
  const main = "apps/后台/src/main/java";
  const it = "apps/后台/src/integrationTest/java";
  const root = await layout([main, it, "other/src/main/java"], {
    "settings.gradle.kts": 'project(":apps:backend-v2").projectDir = file("apps/后台")'
  });
  try {
    const calls: EntitySearchOptions[] = [];
    const args = { repoRoot: root, layout: probeLayout(root), query: "example.ExampleIT", searchMode: "exact" } as const;
    const index = client([main, "other/src/main/java"], "READY", calls);
    for (const filter of [
      {},
      { sourceSet: "integrationTest" },
      { module: "后台" },
      { module: "后台", sourceSet: "integrationTest" },
      { module: "apps/后台", sourceSet: "integrationTest" },
      { module: "backend-v2", sourceSet: "integrationTest" },
      { module: ":apps:backend-v2", sourceSet: "integrationTest" }
    ] as const) {
      const result = await runStaticDiscovery(index, { ...args, ...filter });
      assert.deepEqual([result.scopeState, result.stopReason, result.exact], ["PARTIAL", "index_partial", undefined], JSON.stringify(filter));
    }
    for (const filter of [{ module: "other" }, { sourceSet: "main" }] as const) {
      const result = await runStaticDiscovery(index, { ...args, ...filter });
      assert.deepEqual([result.scopeState, result.exact], ["READY", "miss"], JSON.stringify(filter));
    }
    const indexed = await runStaticDiscovery(client([main, it], "READY", calls), {
      ...args, module: "backend-v2", sourceSet: "integrationTest"
    });
    assert.deepEqual(indexed.scope, { state: "RESOLVED", sourceRootIds: [it] });
    assert.deepEqual(calls.at(-1)?.scope?.sourceRoots, [it]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("ambiguity includes an unindexed project and lists the selectable paths without querying", async () => {
  const main = "apps/a/src/main/java";
  const indexedRoots = [main, "src/main/java"];
  const root = await layout([...indexedRoots, "modules/b/src/integrationTest/java"], {
    "settings.gradle.kts": [
      'project(":apps:same").projectDir = file("apps/a")',
      'project(":modules:same").projectDir = file("modules/b")',
      '// project(":commented").projectDir = file("apps/a")',
      'project(":outside").projectDir = file("../outside")',
      'project(":absolute-outside").projectDir = file("/")'
    ].join("\n")
  });
  try {
    const calls: EntitySearchOptions[] = [];
    const index = client(indexedRoots, "READY", calls);
    const args = { repoRoot: root, layout: probeLayout(root), query: "example.ExampleIT", searchMode: "exact" } as const;
    const ambiguous = await runStaticDiscovery(index, { ...args, module: "same", sourceSet: "main" });
    assert.deepEqual(ambiguous.scope, { state: "EMPTY", reason: "AMBIGUOUS_MODULE", modulePaths: ["apps/a", "modules/b"] });
    for (const module of ["commented", "outside", "absolute-outside"]) {
      const unknown = await runStaticDiscovery(index, { ...args, module });
      assert.deepEqual(unknown.scope, { state: "EMPTY", reason: "UNKNOWN_MODULE" });
    }
    assert.equal(calls.length, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("an integration-test root that appears after layout capture uses the resolved module directory", async () => {
  const main = "apps/svc/src/main/java";
  const root = await layout([main]);
  try {
    const cachedLayout = probeLayout(root);
    await mkdir(path.join(root, "apps/svc/src/integrationTest/java"), { recursive: true });
    const calls: EntitySearchOptions[] = [];
    const result = await runStaticDiscovery(client([main], "READY", calls), {
      repoRoot: root, layout: cachedLayout, query: "example.ExampleIT", module: "svc", sourceSet: "integrationTest"
    });
    assert.deepEqual([result.scopeState, result.stopReason, result.exact], ["PARTIAL", "index_partial", undefined]);
    assert.equal(calls.length, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("cached LayoutContext resolves Maven artifact aliases in memory without reading pom.xml and refreshes on re-probe", async () => {
  const pom = (own: string) => `<project><parent><artifactId>platform-parent</artifactId></parent><artifactId>${own}</artifactId></project>\n`;
  const roots = [
    "svc-dir/src/main/java",
    "dup-a/src/main/java",
    "dup-b/src/main/java"
  ];
  const root = await layout(roots, {
    "pom.xml": pom("order-service"),
    "svc-dir/pom.xml": pom("order-service"),
    "dup-a/pom.xml": pom("shared-id"),
    "dup-b/pom.xml": pom("shared-id")
  });
  try {
    const cachedLayout = await probeLayoutOffThread(root);
    // Delete pom.xml files after probing: repeated queries must rely solely on cached LayoutContext.
    await rm(path.join(root, "svc-dir/pom.xml"));
    await rm(path.join(root, "dup-a/pom.xml"));
    await rm(path.join(root, "dup-b/pom.xml"));

    const calls: EntitySearchOptions[] = [];
    const index = client(roots, "READY", calls);

    for (let i = 0; i < 3; i += 1) {
      const resolved = await runStaticDiscovery(index, { repoRoot: root, layout: cachedLayout, query: "Order", module: "order-service" });
      assert.deepEqual(resolved.scope, { state: "RESOLVED", sourceRootIds: ["svc-dir/src/main/java"] });
    }
    assert.equal(calls.length, 3);

    const ambiguous = await runStaticDiscovery(index, { repoRoot: root, layout: cachedLayout, query: "Order", module: "shared-id" });
    assert.deepEqual(ambiguous.scope, { state: "EMPTY", reason: "AMBIGUOUS_MODULE", modulePaths: ["dup-a", "dup-b"] });

    const unknown = await runStaticDiscovery(index, { repoRoot: root, layout: cachedLayout, query: "Order", module: "missing-artifact" });
    assert.deepEqual(unknown.scope, { state: "EMPTY", reason: "UNKNOWN_MODULE" });

    // A POM-only parent entry on LayoutContext does not collide with a child Java module of the same artifactId.
    const withPomOnlyParent = {
      ...cachedLayout,
      mavenArtifactDirectories: [
        ...(cachedLayout.mavenArtifactDirectories ?? []),
        { artifactId: "order-service", modulePath: "." }
      ]
    };
    const filtered = await runStaticDiscovery(index, { repoRoot: root, layout: withPomOnlyParent, query: "Order", module: "order-service" });
    assert.deepEqual(filtered.scope, { state: "RESOLVED", sourceRootIds: ["svc-dir/src/main/java"] });

    // Re-probing after editing pom.xml refreshes the cached alias mapping.
    await writeFile(path.join(root, "svc-dir/pom.xml"), pom("renamed-order-service"), "utf8");
    const refreshedLayout = await probeLayoutOffThread(root);
    const afterRename = await runStaticDiscovery(index, { repoRoot: root, layout: refreshedLayout, query: "Order", module: "renamed-order-service" });
    assert.deepEqual(afterRename.scope, { state: "RESOLVED", sourceRootIds: ["svc-dir/src/main/java"] });
    const staleOldName = await runStaticDiscovery(index, { repoRoot: root, layout: refreshedLayout, query: "Order", module: "order-service" });
    assert.deepEqual(staleOldName.scope, { state: "EMPTY", reason: "UNKNOWN_MODULE" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("empty cached mavenArtifactDirectories prevents disk fallback on unknown module queries", async () => {
  const roots = ["svc-dir/src/main/java"];
  const root = await layout(roots);
  try {
    const cachedLayout = probeLayout(root);
    assert.deepEqual(cachedLayout.mavenArtifactDirectories, []);
    // Add a pom.xml after probing without re-probing: cached [] must not trigger disk reads.
    await writeFile(path.join(root, "svc-dir/pom.xml"), "<project><artifactId>late-artifact</artifactId></project>\n", "utf8");
    const calls: EntitySearchOptions[] = [];
    const result = await runStaticDiscovery(client(roots, "READY", calls), {
      repoRoot: root, layout: cachedLayout, query: "Order", module: "late-artifact"
    });
    assert.deepEqual(result.scope, { state: "EMPTY", reason: "UNKNOWN_MODULE" });
    assert.equal(calls.length, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
