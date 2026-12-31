import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  PathContainmentResolver,
  canonicalPotentialPath,
  isPotentiallyWithin,
  isWithin,
  resolveContainedRelativePath
} from "./path-utils.js";

function scratch(): { repo: string; outside: string } {
  // Canonicalize first: on macOS tmpdir is itself a symlink, which would make
  // the isWithin comparison below fail for an unrelated reason.
  const base = realpathSync.native(mkdtempSync(path.join(tmpdir(), "path-utils-")));
  const repo = path.join(base, "repo");
  const outside = path.join(base, "outside");
  mkdirSync(path.join(repo, "src"), { recursive: true });
  mkdirSync(outside, { recursive: true });
  writeFileSync(path.join(repo, "src", "A.java"), "class A {}\n", "utf8");
  writeFileSync(path.join(outside, "Library.java"), "class Library {}\n", "utf8");
  return { repo, outside };
}

test("a real file inside the repo is contained", () => {
  const { repo } = scratch();
  assert.equal(isPotentiallyWithin(repo, path.join(repo, "src", "A.java")), true);
  assert.equal(isPotentiallyWithin(repo, repo), true);
});

test("a real file outside the repo is not contained", () => {
  const { repo, outside } = scratch();
  assert.equal(isPotentiallyWithin(repo, path.join(outside, "Library.java")), false);
});

test("a nonexistent child under a symlink that escapes the repo is not contained", () => {
  const { repo, outside } = scratch();
  symlinkSync(outside, path.join(repo, "link"), "dir");
  const candidate = path.join(repo, "link", "Missing.java");

  assert.equal(isWithin(repo, candidate), false);
  assert.equal(isPotentiallyWithin(repo, candidate), false);
});

test("a filename starting with .. inside the repo is contained", () => {
  const { repo } = scratch();
  const candidate = path.join(repo, "..notes.java");
  assert.equal(isWithin(repo, candidate), true);
  assert.equal(isPotentiallyWithin(repo, candidate), true);
});

test("an existing file reached through an escaping symlink is not contained", () => {
  const { repo, outside } = scratch();
  symlinkSync(outside, path.join(repo, "link"), "dir");
  assert.equal(isPotentiallyWithin(repo, path.join(repo, "link", "Library.java")), false);
});

test("a nonexistent file in a real repo directory is still contained", () => {
  const { repo } = scratch();
  assert.equal(isPotentiallyWithin(repo, path.join(repo, "src", "NotYetWritten.java")), true);
});

test("a parent-escaping relative path is not contained", () => {
  const { repo } = scratch();
  assert.equal(isPotentiallyWithin(repo, path.join(repo, "..", "Other.java")), false);
});

test("a sibling directory sharing the repo name prefix is not contained", () => {
  const { repo } = scratch();
  assert.equal(isPotentiallyWithin(repo, `${repo}-other/A.java`), false);
});

test("canonicalPotentialPath resolves the deepest existing ancestor", () => {
  const { repo, outside } = scratch();
  symlinkSync(outside, path.join(repo, "link"), "dir");
  const resolved = canonicalPotentialPath(path.join(repo, "link", "Deep", "Missing.java"));
  assert.equal(resolved.startsWith(canonicalPotentialPath(outside)), true);
  assert.equal(path.basename(resolved), "Missing.java");
});

test("PathContainmentResolver matches isPotentiallyWithin across existing, missing, and symlinked paths", () => {
  const { repo, outside } = scratch();
  symlinkSync(path.join(repo, "src"), path.join(repo, "src-link"), "dir");
  symlinkSync(outside, path.join(repo, "escape-link"), "dir");
  const nonAsciiFile = path.join(repo, "src", "订单Service.java");
  writeFileSync(nonAsciiFile, "class Order {}\n", "utf8");

  const resolver = new PathContainmentResolver(repo);
  const cases = [
    path.join(repo, "src", "A.java"),
    repo,
    nonAsciiFile,
    path.join(repo, "src", "NotYetWritten.java"),
    path.join(repo, "src-link", "A.java"),
    path.join(repo, "src-link", "MissingInside.java"),
    path.join(repo, "..notes.java"),
    path.join(outside, "Library.java"),
    path.join(repo, "escape-link", "Library.java"),
    path.join(repo, "escape-link", "MissingOutside.java"),
    path.join(repo, "..", "Other.java"),
    `${repo}-other/A.java`
  ];

  for (const candidate of cases) {
    const expectedContained = isPotentiallyWithin(repo, candidate);
    assert.equal(resolver.isWithin(candidate), expectedContained, `isWithin mismatch for ${candidate}`);
    assert.equal(
      resolver.resolveRelative(candidate),
      resolveContainedRelativePath(repo, candidate),
      `resolveRelative mismatch for ${candidate}`
    );
  }

  assert.equal(resolver.resolveRelative(path.join(repo, "src-link", "A.java")), path.join("src", "A.java"));
  assert.equal(resolver.resolveRelative(repo), "");
  assert.equal(resolver.resolveRelative(path.join(repo, "escape-link", "MissingOutside.java")), undefined);
});

test("PathContainmentResolver memoizes both contained and rejected candidates", (t) => {
  const { repo, outside } = scratch();
  symlinkSync(outside, path.join(repo, "escape-link"), "dir");
  const insideFile = path.join(repo, "src", "A.java");
  const outsideFile = path.join(repo, "escape-link", "Library.java");

  const realpathSpy = t.mock.method(realpathSync, "native");
  const resolver = new PathContainmentResolver(repo);
  assert.equal(realpathSpy.mock.callCount(), 1);

  for (let i = 0; i < 5; i += 1) {
    assert.equal(resolver.isWithin(insideFile), true);
    assert.equal(resolver.isWithin(outsideFile), false);
  }

  // 1 call for root + 1 call for insideFile + 1 call for outsideFile.
  assert.equal(realpathSpy.mock.callCount(), 3);
});
