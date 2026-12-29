import { signatureText } from "./declaration-signature.js";
import { captureSourceWithin, type SourceCapture } from "./source-capture.js";
import { realpath } from "node:fs/promises";
import path from "node:path";
import type { LayoutContext } from "../layout-probe.js";
import { classifyPath, normalizeRepoFile } from "../repo-layout.js";
import { extractFromParsedTree, type ExtractJavaInput } from "./ast-extractor.js";
import type { JavaFileBundle, JavaSourceSet } from "./index-types.js";
import type { JavaParserBackend } from "./java-parser-backend.js";
import { refreshParseTree, type ParseTreeCache } from "./builder/parse-cache.js";
import { javaFileId } from "./stable-id.js";

export type JavaSourceLayout = {
  absolutePath: string;
  relativePath: string;
  sourceRoot: string;
  module: string;
  sourceSet: JavaSourceSet;
  includesUnitTestOutput?: true;
  testFixtureRoots?: string[];
};

/**
 * Prefers a layout-probe source root over classifyPath's synthesized module
 * prefix. The two disagree for modules/X and apps/X layouts; coverage and
 * discovery must key the same physical directory with one string.
 */
export function deriveJavaSourceLayout(
  repoRoot: string,
  inputPath: string,
  layout?: Pick<LayoutContext, "sourceRoots">
): JavaSourceLayout {
  const absolutePath = normalizeRepoFile(repoRoot, inputPath);
  const context = classifyPath(repoRoot, absolutePath, { exactSourceSet: true });
  const relativePath = (context.relativePath ?? path.relative(repoRoot, absolutePath))
    .split(path.sep)
    .join("/");
  const module = context.module && context.module !== "." ? context.module : "";
  const sourceSet: JavaSourceSet = context.sourceSet === "integrationTest" || context.sourceSet === "testFixtures" ? "test"
    : context.sourceSet === "main" || context.sourceSet === "test" ? context.sourceSet : "unknown";
  const sourceRoot = resolveSourceRoot(relativePath, module, context.sourceSet, layout);
  const includesUnitTestOutput = context.sourceSet === "integrationTest"
    && layout?.sourceRoots.some(root => root.relativePath === sourceRoot && root.includesUnitTestOutput);
  const testFixtureRoots = layout?.sourceRoots.find(root => root.relativePath === sourceRoot)?.testFixtureRoots;
  return { absolutePath, relativePath, sourceRoot, module, sourceSet, ...(includesUnitTestOutput ? { includesUnitTestOutput: true } : {}),
    ...(testFixtureRoots?.length ? { testFixtureRoots } : {}) };
}

export function resolveSourceRoot(
  relativePath: string,
  module: string,
  rawSourceSet: string | undefined,
  layout?: Pick<LayoutContext, "sourceRoots">
): string {
  if (layout) {
    const match = layout.sourceRoots.find(root =>
      relativePath === root.relativePath || relativePath.startsWith(`${root.relativePath}/`)
    );
    if (match) return match.relativePath;
  }
  return rawSourceSet ? [module, "src", rawSourceSet, "java"].filter(Boolean).join("/") : "";
}

export async function resolvedPathWithinRepo(
  absolutePath: string,
  resolvedRepoRoot: string
): Promise<string | undefined> {
  const resolvedFile = await realpath(absolutePath);
  const relative = path.relative(resolvedRepoRoot, resolvedFile);
  if (relative === "" || relative.startsWith(`..${path.sep}`) || relative === ".." || path.isAbsolute(relative)) {
    return undefined;
  }
  return resolvedFile;
}

/** Read + AST extract only. Caller owns the live store write. */
export async function parseJavaSourceFile(args: {
  repoRoot: string;
  resolvedRepoRoot: string;
  inputPath: string;
  generation: number;
  backend: JavaParserBackend;
  cache: ParseTreeCache;
  layout?: Pick<LayoutContext, "sourceRoots">;
  capture?: SourceCapture;
}): Promise<JavaFileBundle> {
  const sourceLayout = deriveJavaSourceLayout(
    args.repoRoot,
    args.inputPath,
    args.layout
  );
  const { absolutePath, relativePath, sourceRoot, module, sourceSet, includesUnitTestOutput, testFixtureRoots } = sourceLayout;
  let capture = args.capture;
  if (capture) {
    if (capture.repoRoot !== args.resolvedRepoRoot || capture.inputPath !== absolutePath) throw new Error("Captured source binding mismatch");
  } else {
    const readablePath = await resolvedPathWithinRepo(absolutePath, args.resolvedRepoRoot);
    if (!readablePath) throw new Error(`Java source resolves outside repo root: ${args.inputPath}`);
    capture = await captureSourceWithin(args.resolvedRepoRoot, absolutePath);
  }
  const { bytes, contentHash } = capture;
  try {
    return parseCaptured(args, sourceLayout, capture);
  } catch (error) {
    // The bytes were read: a parser/extractor failure on them (an extractor bug, a RangeError on a
    // deeply nested generated file) is a property of this content, not an I/O fault. Full and delta
    // builds both record it as a FAILED row under its content hash, so the census still matches the
    // tracker's and a later job neither fails nor retries it until the content changes.
    args.cache.delete(relativePath);
    return {
      file: {
        fileId: javaFileId(relativePath),
        relativePath,
        sourceRoot,
        module,
        sourceSet,
        ...(includesUnitTestOutput ? { includesUnitTestOutput } : {}),
        ...(testFixtureRoots?.length ? { testFixtureRoots } : {}),
        packageName: "",
        imports: [],
        topLevelTypeIds: [],
        allTypeIds: [],
        contentHash,
        size: bytes.length,
        parseState: "FAILED",
        parseErrorCount: 1,
        generation: args.generation
      },
      types: [],
      fields: [],
      methods: [],
      edges: [],
      parseFailure: error instanceof Error ? error.message : String(error),
      ...(capture.observed ? { observed: capture.observed } : {})
    };
  }
}

function parseCaptured(
  args: { repoRoot: string; generation: number; backend: JavaParserBackend; cache: ParseTreeCache },
  layout: JavaSourceLayout,
  capture: SourceCapture
): JavaFileBundle {
  const { absolutePath, relativePath, sourceRoot, module, sourceSet } = layout;
  const { bytes, contentHash } = capture;
  const content = bytes.toString("utf8");
  const { tree } = refreshParseTree(args.cache, args.backend, relativePath, content);
  const input: ExtractJavaInput = {
    repoRoot: args.repoRoot,
    absolutePath,
    relativePath,
    sourceRoot,
    module,
    sourceSet,
    content,
    size: bytes.length,
    contentHash,
    generation: args.generation
  };
  const extracted = extractFromParsedTree(input, tree);
  const sourceLines=content.split(/\r?\n/);
  for (const type of extracted.types) type.capturedSignature = signatureText(sourceLines, type.range.start.line, type.range.end.line);
  for (const method of extracted.methods) {
    method.capturedSignature = signatureText(sourceLines, method.range.start.line, method.bodyRange?.start.line ?? method.range.end.line);
  }
  return {
    ...extracted,
    file: { ...extracted.file, ...(layout.includesUnitTestOutput ? { includesUnitTestOutput: true } : {}),
      ...(layout.testFixtureRoots?.length ? { testFixtureRoots: layout.testFixtureRoots } : {}) },
    edges: [],
    ...(capture.observed ? { observed: capture.observed } : {})
  };
}
