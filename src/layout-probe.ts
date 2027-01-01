// input: Java repository root plus coarse layout hint.
// output: Detected source/resource roots for router and watcher reuse.
// pos: Shared lightweight layout probe; falls back to current broad scan behavior.
import { lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { rethrowIfTerminal } from "./runtime/intelligence-error.js";
import { Worker } from "node:worker_threads";

export type LayoutKind = "gradle-multi" | "maven-multi" | "single" | "flat-layers";

export const JAVA_LAYOUT_SOURCE_SETS = ["main", "test", "integrationTest"] as const;
export type JavaLayoutSourceSet = typeof JAVA_LAYOUT_SOURCE_SETS[number];

export type SourceRootInfo = {
  relativePath: string;
  module: string;
  sourceSet: JavaLayoutSourceSet;
  includesUnitTestOutput?: true;
  testFixtureRoots?: string[];
};

export type GradleProjectDirectory = { projectPath: string; modulePath: string };
export type MavenArtifactDirectory = { artifactId: string; modulePath: string };

export type LayoutContext = {
  layout: LayoutKind;
  layoutProfile: string;
  sourceRoots: SourceRootInfo[];
  resourceRoots: string[];
  broadRoots: string[];
  moduleBases: string[];
  gradleProjectDirectories?: GradleProjectDirectory[];
  mavenArtifactDirectories?: MavenArtifactDirectory[];
  /** Conventional integration-test roots whose registration the static probe could not verify. */
  unconfirmedSourceRoots?: string[];
  /**
   * Source/resource roots reached through a symlink: neither indexed nor tracked. The tracker's
   * census never follows links, so discovery must not either; publishes report them as a
   * coverage gap instead of claiming their content.
   */
  symlinkedRoots?: string[];
};

export function probeLayout(repoRoot: string, layoutProfile = "generic-java"): LayoutContext {
  const linked = new Set<string>();
  const contentRoot = (relativePath: string): boolean => {
    if (!isDirectory(path.join(repoRoot, relativePath))) return false;
    const symlinked = throughSymlink(repoRoot, relativePath);
    if (symlinked) linked.add(relativePath);
    return symlinked === false;
  };
  const gradleProjectDirectories = readGradleProjectDirectories(repoRoot);
  const moduleBases = [...new Set([
    ...moduleBaseRelatives(repoRoot),
    ...gradleProjectDirectories.map(project => project.modulePath).filter(dir => dir !== ".")
  ])].sort();
  const { sourceRoots, unconfirmedSourceRoots } = sourceRootInfos(repoRoot, moduleBases, contentRoot, gradleProjectDirectories);
  const resourceRoots = resourceRootInfos(moduleBases, contentRoot);
  const layout = detectLayout(repoRoot, sourceRoots);
  const mavenArtifactDirectories = layout !== "gradle-multi" && gradleProjectDirectories.length === 0
    ? readMavenArtifactDirectories(repoRoot, sourceRoots, unconfirmedSourceRoots)
    : undefined;
  return {
    layout,
    layoutProfile,
    sourceRoots,
    resourceRoots,
    moduleBases: moduleBases.filter(base => throughSymlink(repoRoot, base) === false),
    broadRoots: broadRoots(repoRoot, sourceRoots),
    ...(linked.size ? { symlinkedRoots: [...linked].sort() } : {}),
    ...(gradleProjectDirectories.length ? { gradleProjectDirectories } : {}),
    ...(mavenArtifactDirectories !== undefined ? { mavenArtifactDirectories } : {}),
    ...(unconfirmedSourceRoots.length ? { unconfirmedSourceRoots } : {})
  };
}

type Prober = { worker: Worker; waiting: Map<number, { resolve: (layout: LayoutContext) => void; reject: (error: Error) => void }>; next: number };
let prober: Prober | undefined;

/**
 * probeLayout on one shared worker thread: the walk's synchronous stat/readdir never block the calling
 * event loop. The worker keeps the process alive only while a probe is outstanding; if it dies, the
 * waiting probes reject and the next call starts a new one.
 */
export function probeLayoutOffThread(repoRoot: string, layoutProfile = "generic-java"): Promise<LayoutContext> {
  const state = prober ??= startProber();
  const id = state.next++;
  return new Promise((resolve, reject) => {
    if (state.waiting.size === 0) state.worker.ref();
    state.waiting.set(id, { resolve, reject });
    state.worker.postMessage({ id, repoRoot, layoutProfile });
  });
}

function startProber(): Prober {
  const worker = new Worker(new URL("./layout-probe-worker.js", import.meta.url), { execArgv: ["--disable-warning=ExperimentalWarning"] });
  worker.unref();
  const state: Prober = { worker, waiting: new Map(), next: 1 };
  worker.on("message", (reply: { id: number; value?: LayoutContext; error?: string; code?: string }) => {
    const waiter = state.waiting.get(reply.id);
    state.waiting.delete(reply.id);
    if (state.waiting.size === 0) worker.unref();
    if (reply.error !== undefined) waiter?.reject(Object.assign(new Error(reply.error), reply.code ? { code: reply.code } : {}));
    else waiter?.resolve(reply.value!);
  });
  const fail = (error: Error) => {
    if (prober === state) prober = undefined;
    for (const waiter of state.waiting.values()) waiter.reject(error);
    state.waiting.clear();
  };
  worker.on("error", fail);
  worker.on("exit", code => fail(new Error(`layout probe worker exited ${code}`)));
  return state;
}

/** Whether any component of `relativePath` below the repo root is a symlink; undefined if it vanished. */
function throughSymlink(repoRoot: string, relativePath: string): boolean | undefined {
  let current = repoRoot;
  for (const part of relativePath.split(path.sep)) {
    current = path.join(current, part);
    try {
      if (lstatSync(current).isSymbolicLink()) return true;
    } catch (error) {
      if (!isMissing(error)) throw error;
      return undefined;
    }
  }
  return false;
}

function sourceRootInfos(
  repoRoot: string,
  moduleBases: readonly string[],
  contentRoot: (relativePath: string) => boolean,
  gradleProjectDirectories: readonly GradleProjectDirectory[]
): Pick<Required<LayoutContext>, "sourceRoots" | "unconfirmedSourceRoots"> {
  const sourceRoots: SourceRootInfo[] = [];
  const unconfirmedSourceRoots: string[] = [];
  let rootBuildSuites: Map<string, IntegrationSuite> | undefined;
  const fixtures = gradleFixtureRoots(repoRoot, moduleBases, gradleProjectDirectories);
  for (const moduleDir of moduleBases) {
    const module = moduleDir === "" ? "." : path.basename(moduleDir);
    for (const sourceSet of [...JAVA_LAYOUT_SOURCE_SETS, "testFixtures"] as const) {
      const relativePath = path.join(moduleDir, "src", sourceSet, "java");
      if (sourceSet !== "integrationTest") {
        if (sourceSet === "testFixtures" && !fixtures.providers.has(relativePath)) continue;
        if (contentRoot(relativePath)) {
          const testFixtureRoots = sourceSet === "test" ? fixtures.consumers.get(moduleDir) : undefined;
          sourceRoots.push({ relativePath, module, sourceSet: sourceSet === "testFixtures" ? "test" : sourceSet, ...(testFixtureRoots?.length ? { testFixtureRoots } : {}) });
        }
        continue;
      }
      if (!isDirectory(path.join(repoRoot, relativePath))) continue;
      const local = readGradleScripts(repoRoot, moduleDir, "build").map(integrationSuite).find(suite => suite !== undefined);
      rootBuildSuites ??= rootIntegrationSuites(repoRoot, gradleProjectDirectories);
      const integration = local ?? rootBuildSuites.get(moduleDir);
      if (!integration) unconfirmedSourceRoots.push(relativePath);
      else if (contentRoot(relativePath)) sourceRoots.push({ relativePath, module, sourceSet, ...integration });
    }
  }
  return {
    sourceRoots: sourceRoots.sort((left, right) => left.relativePath.localeCompare(right.relativePath)),
    unconfirmedSourceRoots: unconfirmedSourceRoots.sort()
  };
}

/** Only literal plugin/dependency declarations are evidence of fixture classpath visibility. */
function gradleFixtureRoots(
  repoRoot: string, moduleBases: readonly string[], directories: readonly GradleProjectDirectory[]
): { providers: Set<string>; consumers: Map<string, string[]> } {
  const modulesWithTests = moduleBases.filter(moduleDir =>
    ["test", "testFixtures"].some(set => isDirectory(path.join(repoRoot, moduleDir, "src", set, "java"))));
  const scriptsByModule = new Map(modulesWithTests.map(moduleDir => [moduleDir, readGradleScripts(repoRoot, moduleDir, "build")]));
  const providers = new Set<string>();
  const consumers = new Map<string, string[]>();
  const projectDirectories = new Map(directories.map(project => [project.projectPath, project.modulePath]));
  const fixtureRoot = (moduleDir: string) => path.join(moduleDir, "src", "testFixtures", "java");
  for (const [moduleDir, scripts] of scriptsByModule) {
    if (isDirectory(path.join(repoRoot, fixtureRoot(moduleDir))) && scripts.some(hasFixturePlugin)) providers.add(fixtureRoot(moduleDir));
  }
  for (const [moduleDir, scripts] of scriptsByModule) {
    const visible = new Set<string>();
    if (providers.has(fixtureRoot(moduleDir))) visible.add(fixtureRoot(moduleDir));
    for (const script of scripts) {
      for (const block of gradleBlocks(script, /^\s*dependencies\s*\{/gm)) {
        const dependency = /(?:^|[;\n])\s*testImplementation\s*\(?\s*testFixtures\s*\(\s*project\s*\(\s*(["'])(:[^"'$\\\r\n]+)\1\s*\)\s*\)/g;
        for (const match of block.body.matchAll(dependency)) {
          const projectDir = projectDirectories.get(match[2]) ?? match[2].slice(1).split(":").join(path.sep);
          const root = fixtureRoot(projectDir);
          if (providers.has(root)) visible.add(root);
        }
      }
    }
    if (visible.size) consumers.set(moduleDir, [...visible].sort());
  }
  return { providers, consumers };
}

function hasFixturePlugin(script: string): boolean {
  return gradleBlocks(script, /^\s*plugins\s*\{/gm).some(block =>
    /(?:^|[;\n])\s*(?:`java-test-fixtures`|id\s*\(?\s*["']java-test-fixtures["']\s*\)?)(?![^\n;]*apply\s+false)/m.test(block.body)
  ) || /^\s*apply\s+plugin\s*:\s*(["'])java-test-fixtures\1/m.test(script);
}

type IntegrationSuite = Pick<SourceRootInfo, "includesUnitTestOutput">;

const GRADLE_TOKENS = /"""[\s\S]*?"""|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\/\/[^\r\n]*|\/\*[\s\S]*?\*\/|[{}]/g;

function readGradleScripts(repoRoot: string, moduleDir: string, name: "build" | "settings"): string[] {
  const scripts: string[] = [];
  for (const suffix of [".gradle", ".gradle.kts"]) {
    const relative = path.join(moduleDir, name + suffix);
    if (throughSymlink(repoRoot, relative) !== false) continue;
    try {
      const text = readFileSync(path.join(repoRoot, relative), "utf8");
      scripts.push(text.replace(GRADLE_TOKENS, token => token.startsWith("/") || token.startsWith('"""')
        ? token.replace(/[^\r\n]/g, " ") : token));
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
  }
  return scripts;
}

/** Literal projectDir assignments, including the Kotlin map/forEach idiom. */
function readGradleProjectDirectories(repoRoot: string): GradleProjectDirectory[] {
  const directories = new Map<string, string>();
  const addProject = (project: string, directory: string) => {
    const projectPath = ":" + project.replace(/^:/, "");
    const modulePath = path.normalize(directory).replace(/\/+$/, "") || ".";
    if (projectPath === ":" || projectPath.includes("/") || path.isAbsolute(directory)) return;
    if (modulePath.split(path.sep).some(part => part === ".." || part === "src" || MODULE_DISCOVERY_IGNORED.has(part))) return;
    if (throughSymlink(repoRoot, modulePath) === false && isDirectory(path.join(repoRoot, modulePath))) {
      directories.set(projectPath, modulePath);
    }
  };
  for (const source of readGradleScripts(repoRoot, "", "settings")) {
    const direct = /^\s*project\(\s*(["'])([^"'$\\\r\n]+)\1\s*\)\s*\.\s*projectDir\s*=\s*file\(\s*(["'])([^"'$\\\r\n]+)\3\s*\)/gm;
    for (const match of source.matchAll(direct)) addProject(match[2], match[4]);

    const mappings = /^\s*(?:val|var)\s+(\w+)\s*=\s*mapOf\s*\(([^)]*)\)/gm;
    const loops = /^\s*(\w+)\.forEach\s*\{\s*\(\s*(\w+)\s*,\s*(\w+)\s*\)\s*->\s*project\(\s*":\$\2"\s*\)\s*\.\s*projectDir\s*=\s*file\(\s*\3\s*\)\s*\}/gm;
    const projectMaps = new Set([...source.matchAll(loops)].map(match => match[1]));
    for (const match of source.matchAll(mappings)) {
      if (!projectMaps.has(match[1])) continue;
      const entries = /"([^"$\\\r\n]+)"\s+to\s+"([^"$\\\r\n]+)"/g;
      for (const entry of match[2].matchAll(entries)) addProject(entry[1], entry[2]);
    }
  }
  return [...directories].map(([projectPath, modulePath]) => ({ projectPath, modulePath }));
}

/** Immediate literal blocks, ignoring braces inside quoted strings and nested blocks. */
function gradleBlocks(source: string, headers: RegExp): Array<{ match: RegExpMatchArray; body: string }> {
  const blocks = new Map<number, number>();
  let depth = 0;
  let start = 0;
  for (const token of source.matchAll(GRADLE_TOKENS)) {
    if (token[0] === "{") {
      if (depth === 0) start = token.index;
      depth += 1;
    } else if (token[0] === "}") {
      depth -= 1;
      if (depth === 0) blocks.set(start, token.index);
    }
  }
  return [...source.matchAll(headers)].flatMap(match => {
    const open = match.index + match[0].length - 1;
    const end = blocks.get(open);
    return end === undefined ? [] : [{ match, body: source.slice(open + 1, end) }];
  });
}

/** Root declarations must bind a literal project path to the integration source set. */
function rootIntegrationSuites(repoRoot: string, directories: readonly GradleProjectDirectory[]): Map<string, IntegrationSuite> {
  const declared = new Map(directories.map(project => [project.projectPath, project.modulePath]));
  const suites = new Map<string, IntegrationSuite>();
  const register = (projectPath: string, body: string) => {
    const suite = integrationSuite(body);
    if (!suite) return;
    const modulePath = declared.get(projectPath) ?? projectPath.slice(1).split(":").join(path.sep);
    if (modulePath && modulePath !== ".") suites.set(modulePath, suite);
  };
  for (const source of readGradleScripts(repoRoot, "", "build")) {
    for (const project of gradleBlocks(source, /^\s*(?:subprojects|allprojects)\s*\{/gm)) {
      const conditions = /^\s*if\s*\(\s*path\s*==\s*(["'])(:[^"'$\\\r\n]+)\1\s*\)\s*\{/gm;
      for (const branch of gradleBlocks(project.body, conditions)) register(branch.match[2], branch.body);
      for (const dispatch of gradleBlocks(project.body, /^\s*when\s*\(\s*path\s*\)\s*\{/gm)) {
        const branches = /^\s*(["'])(:[^"'$\\\r\n]+)\1\s*->\s*\{/gm;
        for (const branch of gradleBlocks(dispatch.body, branches)) register(branch.match[2], branch.body);
      }
    }
  }
  return suites;
}

function integrationSuite(source: string): IntegrationSuite | undefined {
  const declaration = /^\s*(?:(?:val|def|var)\s+[\w$]+\s*=\s*)?sourceSets\s*\.\s*(?:create|register)\s*\(\s*(["'])integrationTest\1\s*\)(?:[^\S\n]*\{([^}]*))?/m.exec(source);
  if (!declaration) return undefined;
  // Observe only the explicit compile classpath of the declared source set.
  const unitOutput = /^\s*compileClasspath\s*\+=\s*(?:sourceSets\.main\.get\(\)\.output\s*\+\s*)?sourceSets\.test\.get\(\)\.output\b/m;
  return unitOutput.test(declaration[2] ?? "") ? { includesUnitTestOutput: true } : {};
}

function resourceRootInfos(moduleBases: readonly string[], contentRoot: (relativePath: string) => boolean): string[] {
  const roots = new Set<string>();
  const addResourceRoot = (baseRelative: string) => {
    const relativePath = path.join(baseRelative, "src", "main", "resources");
    if (contentRoot(relativePath)) {
      roots.add(relativePath);
    }
  };

  for (const baseRelative of moduleBases) {
    addResourceRoot(baseRelative);
  }
  if (contentRoot(path.join("docs", "sql"))) {
    roots.add(path.join("docs", "sql"));
  }
  return [...roots].sort();
}

export function detectLayout(repoRoot: string, sourceRoots: SourceRootInfo[]): LayoutKind {
  if (pathExists(path.join(repoRoot, "settings.gradle")) || pathExists(path.join(repoRoot, "settings.gradle.kts"))) {
    return sourceRoots.some(root => root.relativePath.startsWith("modules/") || root.relativePath.startsWith("apps/")) ? "gradle-multi" : "single";
  }
  if (pathExists(path.join(repoRoot, "pom.xml"))) {
    return mavenModules(repoRoot).length > 0 || sourceRoots.some(root => root.module !== ".") ? "maven-multi" : "single";
  }
  return sourceRoots.length > 0 ? "single" : "flat-layers";
}

function broadRoots(repoRoot: string, sourceRoots: SourceRootInfo[]): string[] {
  const roots = ["modules", "apps"].filter(item => isDirectory(path.join(repoRoot, item)));
  if (roots.length > 0) {
    return roots;
  }
  const hasRootSource = sourceRoots.some(root => root.module === ".");
  const modules = new Set([
    ...mavenModules(repoRoot),
    ...sourceRoots
      .map(root => moduleBaseRelative(root.relativePath))
      .filter(module => module !== ".")
  ]);
  if (hasRootSource) {
    modules.add(".");
  }
  return compactBroadRoots([...modules]);
}

const MODULE_DISCOVERY_MAX_DEPTH = 4;
const MODULE_DISCOVERY_IGNORED = new Set([
  ".git", ".gradle", ".idea", ".mvn", ".cache", ".worktrees", "build", "dist", "node_modules", "out", "target"
]);

/**
 * A Maven reactor may have a grouping module such as `exam-service/` whose
 * actual Java modules live one level below it.  Discover module bases by a
 * bounded directory walk, stopping before source/build trees, so every
 * a module's `src/{main,test}/{java,resources}` root is visible to both the index and
 * the router without turning normal discovery into an unbounded repository
 * scan.
 */
function moduleBaseRelatives(repoRoot: string): string[] {
  const bases = new Set<string>([""]);
  const visit = (relative: string, depth: number): void => {
    if (depth >= MODULE_DISCOVERY_MAX_DEPTH) {
      return;
    }
    const absolute = path.join(repoRoot, relative);
    for (const child of listDirectories(absolute)) {
      if (MODULE_DISCOVERY_IGNORED.has(child) || child === "src") {
        continue;
      }
      const nested = relative ? path.join(relative, child) : child;
      bases.add(nested);
      visit(nested, depth + 1);
    }
  };
  visit("", 0);
  return [...bases].sort();
}

function moduleBaseRelative(sourceRoot: string): string {
  const parts = sourceRoot.split(path.sep);
  const srcSegmentIndex = parts.lastIndexOf("src");
  if (srcSegmentIndex <= 0) {
    return ".";
  }
  return parts.slice(0, srcSegmentIndex).join(path.sep);
}

function compactBroadRoots(roots: string[]): string[] {
  const sorted = [...new Set(roots.filter(Boolean))].sort((left, right) => left.length - right.length || left.localeCompare(right));
  const compact = sorted.filter(root => !sorted.some(parent => parent !== root && (parent === "." || root.startsWith(`${parent}${path.sep}`))));
  return compact.length > 0 ? compact.sort() : ["."];
}

export function extractMavenArtifactId(pomXml: string): string | undefined {
  const own = pomXml.replace(/<!--[\s\S]*?-->/g, "").replace(/<parent>[\s\S]*?<\/parent>/, "");
  return /<artifactId>\s*([^<\s]+)\s*<\/artifactId>/.exec(own)?.[1];
}

function readMavenArtifactDirectories(
  repoRoot: string,
  sourceRoots: readonly SourceRootInfo[],
  unconfirmedSourceRoots: readonly string[]
): MavenArtifactDirectory[] {
  const moduleDirs = [...new Set([
    ...sourceRoots.map(root => moduleBaseRelative(root.relativePath)),
    ...unconfirmedSourceRoots.map(moduleBaseRelative)
  ])].sort();
  const aliases: MavenArtifactDirectory[] = [];
  for (const moduleDir of moduleDirs) {
    const pomRelative = moduleDir === "." ? "pom.xml" : path.join(moduleDir, "pom.xml");
    let pom: string;
    try {
      if (throughSymlink(repoRoot, pomRelative) !== false) continue;
      pom = readFileSync(path.join(repoRoot, pomRelative), "utf8");
    } catch (error) {
      rethrowIfTerminal(error);
      // A source root need not have a readable Maven descriptor.
      continue;
    }
    const artifactId = extractMavenArtifactId(pom);
    if (!artifactId) continue;
    const modulePath = moduleDir === "." ? "." : moduleDir.split(path.sep).join("/");
    aliases.push({ artifactId, modulePath });
  }
  return aliases;
}

function mavenModules(repoRoot: string): string[] {
  try {
    const text = readFileSync(path.join(repoRoot, "pom.xml"), "utf8");
    return [...text.matchAll(/<module>\s*([^<\s]+)\s*<\/module>/g)].map(match => match[1]);
  } catch (error) {
    if (!isMissing(error)) throw error;
    return [];
  }
}

function listDirectories(dir: string): string[] {
  if (!isDirectory(dir)) {
    return [];
  }
  return readdirSync(dir).filter(item => isDirectory(path.join(dir, item)));
}

function isDirectory(filePath: string): boolean {
  try {
    return statSync(filePath).isDirectory();
  } catch (error) {
    if (!isMissing(error)) throw error;
    return false;
  }
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

function pathExists(filePath: string): boolean {
  try {
    statSync(filePath);
    return true;
  } catch (error) {
    if (!isMissing(error)) throw error;
    return false;
  }
}
