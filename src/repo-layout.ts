// input: Repository paths and LSP file locations.
// output: Normalized repo metadata, DDD layer classification, and source previews.
// pos: Shared path helper for the lishuedu JDT LS MCP bridge.
import { existsSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { canonicalPath, canonicalPotentialPath, isWithin, repoHash } from "./path-utils.js";
import { JavaIntelligenceError } from "./runtime/intelligence-error.js";

export type PathContext = {
  absolutePath: string;
  relativePath?: string;
  module?: string;
  projectPath?: string;
  layer?: string;
  sourceSet?: string;
};

export type SourcePreview = {
  startLine: number;
  endLine: number;
  text: string;
};

export function findRepoRoot(explicitRoot?: string): string {
  const start = explicitRoot ? path.resolve(explicitRoot) : process.cwd();
  const root = findBuildRoot(start);
  if (root) {
    return canonicalPath(root);
  }
  if (explicitRoot) {
    return canonicalPath(explicitRoot);
  }
  throw new JavaIntelligenceError("INVALID_INPUT", "Unable to locate Java repo root. Pass repoRoot/projectId/file.");
}

export function findBuildRoot(startDir: string): string | undefined {
  let current = existsSync(startDir) ? startDir : path.dirname(startDir);
  let mavenRoot: string | undefined;
  let gradleBuildRoot: string | undefined;
  while (true) {
    if (existsSync(path.join(current, "settings.gradle.kts")) || existsSync(path.join(current, "settings.gradle"))) {
      return current;
    }
    if (!gradleBuildRoot && (existsSync(path.join(current, "build.gradle.kts")) || existsSync(path.join(current, "build.gradle")))) {
      gradleBuildRoot = current;
    }
    if (existsSync(path.join(current, "pom.xml"))) {
      if (isMavenAggregator(current)) {
        mavenRoot = current;
      } else if (!mavenRoot) {
        mavenRoot = current;
      }
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return mavenRoot || gradleBuildRoot;
    }
    current = parent;
  }
}

/** The owner's snapshot store under the cache base (contract §2.7): never a per-repo cache, never the janitor's. */
export const OWNER_STORE_DIR = "mac1";

export function repoCacheRoot(repoRoot: string, cacheBase = repoCacheBase()): string {
  return path.join(cacheBase, repoHash(repoRoot));
}

export function repoCacheBase(env: NodeJS.ProcessEnv = process.env): string {
  const cacheBase = env.JAVA_LSP_CACHE_BASE?.trim();
  if (cacheBase) {
    return resolveConfiguredBase(cacheBase, "JAVA_LSP_CACHE_BASE", env);
  }
  const cacheRoot = env.JAVA_LSP_CACHE_ROOT?.trim();
  if (cacheRoot) {
    return path.resolve(cacheRoot);
  }
  return path.join(env.HOME || homedir(), "Library", "Caches", "codex-java-lsp-ilv2");
}

export function resolveConfiguredBase(value: string, variableName: string, env: NodeJS.ProcessEnv = process.env): string {
  if (value === "~") {
    return env.HOME || homedir();
  }
  if (value.startsWith(`~${path.sep}`)) {
    return path.join(env.HOME || homedir(), value.slice(2));
  }
  if (!path.isAbsolute(value)) {
    throw new Error(`${variableName} must be an absolute path or start with ~/; relative paths would split repository identity across working directories.`);
  }
  return path.normalize(value);
}

export function toFileUri(filePath: string): string {
  return pathToFileURL(filePath).toString();
}

export function fromFileUri(uri: string): string | undefined {
  if (!uri.startsWith("file://")) {
    return undefined;
  }
  return fileURLToPath(uri);
}

export function normalizeRepoFile(repoRoot: string, inputFile: string): string {
  const absolutePath = path.isAbsolute(inputFile)
    ? path.normalize(inputFile)
    : path.resolve(repoRoot, inputFile);
  if (!isWithin(repoRoot, absolutePath)) {
    throw new JavaIntelligenceError("OUTSIDE_REPO", `File is outside repo root: ${inputFile}`);
  }
  const relativePath = path.relative(canonicalPotentialPath(repoRoot), canonicalPotentialPath(absolutePath));
  return path.resolve(repoRoot, relativePath);
}

/**
 * The public module of a repo-relative path: "." for the repository root module (`src/...` at the top level, which
 * classifyPath and the facts leave empty), else the given module, else undefined (no module layout recognised).
 * Matches the static scope contract, where "." names the root module.
 */
export function publicModule(module: string | undefined, relativePath: string | undefined): string | undefined {
  if (module) return module;
  return relativePath?.replaceAll("\\", "/").split("/")[0] === "src" ? "." : undefined;
}

export function classifyPath(repoRoot: string, filePath: string, options?: { exactSourceSet?: true }): PathContext {
  const absolutePath = path.normalize(filePath);
  const relativePath = path.relative(repoRoot, absolutePath);
  const context: PathContext = { absolutePath };

  if (relativePath.startsWith("..") || path.isAbsolute(relativePath)) {
    return context;
  }

  context.relativePath = relativePath;
  const parts = relativePath.split(path.sep);
  if (parts[0] === "modules" && parts[1]) {
    context.module = parts[1];
    context.projectPath = `:modules:${parts[1]}`;
  } else if (parts[0] === "apps" && parts[1]) {
    context.module = parts[1];
    context.projectPath = `:apps:${parts[1]}`;
  } else {
    const srcIndex = parts.findIndex(part => part === "src");
    if (srcIndex > 0) {
      context.module = parts.slice(0, srcIndex).join("/") || ".";
      context.projectPath = context.module;
    }
  }

  const sourceSetIndex = parts.findIndex((part, index) => parts[index - 1] === "src");
  if (sourceSetIndex >= 0) {
    const sourceSet = parts[sourceSetIndex];
    context.sourceSet = (sourceSet === "integrationTest" || sourceSet === "testFixtures") && !options?.exactSourceSet ? "test" : sourceSet;
  }

  for (const layer of ["interfaces", "application", "domain", "infrastructure", "controller", "service", "repository", "mapper", "entity", "dto", "vo"]) {
    if (parts.includes(layer)) {
      context.layer = layer;
      break;
    }
  }

  return context;
}

function isMavenAggregator(dir: string): boolean {
  try {
    const text = readFileSync(path.join(dir, "pom.xml"), "utf8");
    return /<packaging>\s*pom\s*<\/packaging>/.test(text) || /<modules>/.test(text);
  } catch {
    return false;
  }
}

export async function sourcePreview(filePath: string, line: number, radius = 2): Promise<SourcePreview | undefined> {
  if (!existsSync(filePath)) {
    return undefined;
  }
  const content = await readFile(filePath, "utf8");
  const lines = content.split(/\r?\n/);
  const targetLine = Math.max(1, line);
  const startLine = Math.max(1, targetLine - radius);
  const endLine = Math.min(lines.length, targetLine + radius);
  const text = lines
    .slice(startLine - 1, endLine)
    .map((value, index) => `${String(startLine + index).padStart(5, " ")} | ${value}`)
    .join("\n");
  return { startLine, endLine, text };
}

export function clampLimit(limit: number | undefined, defaultLimit = 80, maxLimit = 300): number {
  if (limit === undefined || Number.isNaN(limit)) {
    return defaultLimit;
  }
  return Math.max(1, Math.min(maxLimit, Math.floor(limit)));
}
