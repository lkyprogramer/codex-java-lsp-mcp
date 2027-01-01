// input: A static discovery query and the on-disk JavaIndex V2 client.
// output: java-discovery/v1 results: explicit declaration names, 1-based
//         UTF-16 locators that are re-verified against the on-disk content
//         hash (a changed file never yields a READY stale locator), and
//         bounded byte-for-byte previews of the evidence source that matched.
// pos: Discovery layer for the java_symbol static backend. Assembles index
//      results only; it never starts or queries JDT.
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { open, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { classifyQuery } from "./query-intent.js";
import { QueryTrace, type QueryStageTrace } from "./query-budget.js";
import { qualifiedSqlTable, redactPreviewLine } from "./search-document.js";
import { resolveSearchScope, sourceRootRecordFromPath, type ModuleDirectories, type ResolvedSearchScope, type SourceRootRecord, type DiscoverySourceSetFilter } from "./scope.js";
import { extractMavenArtifactId, JAVA_LAYOUT_SOURCE_SETS, type LayoutContext, type MavenArtifactDirectory } from "../layout-probe.js";
import { publicModule } from "../repo-layout.js";
import { JavaIntelligenceError, rethrowIfTerminal } from "../runtime/intelligence-error.js";
import type { JavaIndexClientApi } from "../java-index/java-index-client-api.js";
import {
  DISCOVERY_DEFAULT_LIMIT,
  ENTITY_SEARCH_MAX_LIMIT,
  parseExactSelector,
  type DetailedEntitySearchResult,
  type EntityHit,
  type EntitySearchMode,
  type ExactLookupOutcome
} from "../java-index/entity-search.js";

export const DISCOVERY_SCHEMA_VERSION = "java-discovery/v1" as const;

/**
 * M2 T08 M2-2: an exact discovery request can ask for a shape the static
 * index never stores (parameterized/generic type arguments). Failing with a
 * stable structured code keeps callers from reading a silent zero-hit result
 * as "symbol absent" and tells them the raw-name retry.
 */
export class DiscoveryUnsupportedError extends JavaIntelligenceError {
  override readonly code = "DISCOVERY_UNSUPPORTED" as const;
  constructor(message: string) {
    super("DISCOVERY_UNSUPPORTED", message);
    this.name = "DiscoveryUnsupportedError";
  }
}
/** R07: one limit contract for the tool, this API and the SQL clamp. */
export { DISCOVERY_DEFAULT_LIMIT, ENTITY_SEARCH_MAX_LIMIT as DISCOVERY_MAX_LIMIT } from "../java-index/entity-search.js";
export const DISCOVERY_QUERY_MAX_UNITS = 512;
export const DISCOVERY_MAX_TERMS = 6;
export const DISCOVERY_TERM_MAX_UNITS = 64;
export const DISCOVERY_PREVIEW_LINES = 12;
// R08 safety initial values (docs/03 §4), not profiled optima: bytes per
// preview, preview bytes per request, bytes read per file and per request.
export const DISCOVERY_PREVIEW_MAX_BYTES = 4096;
export const DISCOVERY_REQUEST_PREVIEW_MAX_BYTES = 16384;

/**
 * Preview modes. A preview is a discovery aid, not the evidence an agent reads
 * next, so the default is a short declaration head under a small per-request
 * cap: one discovery call cannot spend an agent's whole source budget (kit
 * tasks allow 160 lines / 16000 bytes in total). "window" is the R08 window;
 * "none" returns hash-verified locators only.
 */
export type DiscoveryPreviewMode = "none" | "head" | "window";
export const DISCOVERY_DEFAULT_PREVIEW_MODE: DiscoveryPreviewMode = "head";
export const DISCOVERY_HEAD_PREVIEW_LINES = 4;
export const DISCOVERY_HEAD_PREVIEW_MAX_BYTES = 1024;
export const DISCOVERY_HEAD_REQUEST_PREVIEW_MAX_BYTES = 2048;
const PREVIEW_PROFILES: Record<Exclude<DiscoveryPreviewMode, "none">, { lines: number; maxBytes: number; requestBytes: number }> = {
  head: { lines: DISCOVERY_HEAD_PREVIEW_LINES, maxBytes: DISCOVERY_HEAD_PREVIEW_MAX_BYTES, requestBytes: DISCOVERY_HEAD_REQUEST_PREVIEW_MAX_BYTES },
  window: { lines: DISCOVERY_PREVIEW_LINES, maxBytes: DISCOVERY_PREVIEW_MAX_BYTES, requestBytes: DISCOVERY_REQUEST_PREVIEW_MAX_BYTES }
};
export const DISCOVERY_FILE_READ_MAX_BYTES = 2 * 1024 * 1024;
export const DISCOVERY_REQUEST_READ_MAX_BYTES = 8 * 1024 * 1024;
export const DISCOVERY_READ_CONCURRENCY = 8;

export type DiscoverySourceSet = DiscoverySourceSetFilter;

export type StaticDiscoveryArgs = {
  query: string;
  terms?: readonly string[];
  searchMode?: EntitySearchMode;
  limit?: number;
  module?: string;
  sourceSet?: DiscoverySourceSet;
  /** Default "head" (see DiscoveryPreviewMode). */
  preview?: DiscoveryPreviewMode;
  repoRoot: string;
  layout?: LayoutContext;
  repoHash?: string;
  budget?: { remainingMs?: () => number };
  /** R09: return per-stage timings (status, SQL stages, preview). Off on the
   *  MCP wire; used by load measurement and tests. */
  trace?: boolean;
};

export type DiscoveryLocator = {
  id: string;
  name: string;
  relativePath: string;
  contentHash: string;
  module: string;
  sourceRoot: string;
  kind: "type" | "method";
  fqn: string;
  signature: string;
  selection: { line: number; column: number };
};

/** Why a candidate carries no preview; the locator itself stays usable
 *  unless the result says otherwise (scopeState/droppedStale). */
export type DiscoveryPreviewOmitted =
  | "not_requested"
  | "file_too_large"
  | "read_budget"
  | "deadline"
  | "preview_byte_cap"
  | "preview_budget"
  | "source_changed"
  | "range_invalid";

export type DiscoveryCandidate = {
  declaration: DiscoveryLocator;
  matchedBy: Array<"exact" | "identifier" | "comment" | "framework" | "dense">;
  /** The source the preview was read from: the declaration file, or the
   *  matched document's own source (e.g. a MyBatis XML statement). */
  evidenceRange?: { relativePath: string; contentHash: string; startLine: number; endLine: number };
  preview?: string;
  /** "redacted-preview" is not source text and must not be credited as such. */
  previewKind?: "source" | "redacted-preview";
  previewOmitted?: DiscoveryPreviewOmitted;
  binding: "source-declaration" | "ambiguous";
};

export type DiscoveryResult = {
  schemaVersion: typeof DISCOVERY_SCHEMA_VERSION;
  repoHash: string;
  generation: number;
  candidates: DiscoveryCandidate[];
  scopeState: "READY" | "PARTIAL";
  /** Budget/deadline stopped the scan: the candidate set may be incomplete. */
  truncated: boolean;
  /** More candidates matched than `limit`: this is a ranked top-K. */
  selectionLimited: boolean;
  /** Exact-intent outcome; a miss never falls back to a fuzzy search. */
  exact?: ExactLookupOutcome;
  stopReason?:
    | "candidate_budget"
    | "deadline"
    | "index_partial"
    | "layout_unknown"
    | "scope_empty"
    | "changed_during_request"
    | "source_changed"
    | "read_budget"
    | "queue_full";
  /** Hits that had no stored declaration range or file hash; they are not
   *  actionable locators and are reported, not rendered. */
  droppedUnlocatable: number;
  /** Hits whose file no longer matches the indexed content hash (or is
   *  gone): their locators are stale and are dropped, and the result is
   *  PARTIAL. */
  droppedStale: number;
  /** The scope the query actually ran under (module AND sourceSet over the
   *  indexed layout roots); EMPTY says why nothing was searched; NOT_RESOLVED
   *  when the deadline had passed before the scope was resolved. */
  scope: ResolvedSearchScope | { state: "NOT_RESOLVED" };
  /** R09: per-stage timings, only when requested (`trace: true`). */
  trace?: QueryStageTrace[];
  /** Why a complete answer is empty, when the index can tell: no query word
   *  exists in the index vocabulary. Rephrase with code identifiers; there is
   *  never a fuzzy fallback (R07). */
  emptyReason?: DiscoveryEmptyReason;
};

export type DiscoveryEmptyReason = {
  kind: "no_vocabulary_overlap";
  queryTokens: number;
  knownTokens: 0;
  /** Unicode scripts of the query words, e.g. ["Han"] or ["Latin"]. */
  queryScripts: string[];
  hint: string;
};

const NO_VOCABULARY_HINT =
  "No word of this query occurs in the indexed code, comments or framework keys. " +
  "Rephrase with likely code identifiers (class, method or field names, usually English), e.g. translate the key nouns.";

function queryScripts(query: string): string[] {
  const scripts: string[] = [];
  if (/\p{Script=Han}/u.test(query)) scripts.push("Han");
  if (/[A-Za-z]/.test(query)) scripts.push("Latin");
  return scripts;
}

function emptyReasonOf(query: string, vocabulary: DetailedEntitySearchResult["vocabulary"]): DiscoveryEmptyReason | undefined {
  if (!vocabulary || vocabulary.queryTokens === 0 || vocabulary.knownTokens !== 0) return undefined;
  return { kind: "no_vocabulary_overlap", queryTokens: vocabulary.queryTokens, knownTokens: 0, queryScripts: queryScripts(query), hint: NO_VOCABULARY_HINT };
}

const LAYER_MATCH: Record<EntityHit["layer"], DiscoveryCandidate["matchedBy"][number]> = {
  FQN: "exact",
  SIMPLE_NAME: "exact",
  BM25_IDENTIFIER: "identifier",
  CHUNK: "identifier",
  DOCUMENT: "comment"
};

/**
 * R07 input contract. `query` is kept verbatim; `terms` SUPPLEMENT it (never
 * replace it). Intent comes from the raw query alone: only an explicit exact
 * request, or a raw query that is as a whole one exact selector (and has no
 * terms), takes the exact route. `limit` is 1..DISCOVERY_MAX_LIMIT; anything
 * else is rejected rather than silently clamped.
 */
function validateArgs(args: StaticDiscoveryArgs): { task: string; limit: number; intent: "exact" | "text" } {
  const query = args.query;
  if (typeof query !== "string" || query.trim().length === 0) {
    throw new JavaIntelligenceError("INVALID_INPUT", "discovery query must be 1..512 code units");
  }
  if (query.length > DISCOVERY_QUERY_MAX_UNITS) {
    throw new JavaIntelligenceError("INVALID_INPUT", `discovery query exceeds ${DISCOVERY_QUERY_MAX_UNITS} code units`);
  }
  const terms: string[] = [];
  if (args.terms !== undefined) {
    if (!Array.isArray(args.terms) || args.terms.length > DISCOVERY_MAX_TERMS) {
      throw new JavaIntelligenceError("INVALID_INPUT", `discovery terms are limited to ${DISCOVERY_MAX_TERMS}`);
    }
    for (const term of args.terms) {
      if (typeof term !== "string" || term.trim().length === 0) {
        throw new JavaIntelligenceError("INVALID_INPUT", "discovery terms must be non-empty strings");
      }
      if (term.length > DISCOVERY_TERM_MAX_UNITS) {
        throw new JavaIntelligenceError("INVALID_INPUT", `discovery terms are limited to ${DISCOVERY_TERM_MAX_UNITS} code units`);
      }
      terms.push(term.trim());
    }
  }
  if (args.limit !== undefined && (!Number.isInteger(args.limit) || args.limit < 1 || args.limit > ENTITY_SEARCH_MAX_LIMIT)) {
    throw new JavaIntelligenceError("INVALID_INPUT", `discovery limit must be an integer 1..${ENTITY_SEARCH_MAX_LIMIT}`);
  }
  if (args.preview !== undefined && !["none", "head", "window"].includes(args.preview)) {
    throw new JavaIntelligenceError("INVALID_INPUT", "discovery preview must be none, head or window");
  }
  const limit = args.limit ?? DISCOVERY_DEFAULT_LIMIT;
  const searchMode: EntitySearchMode = args.searchMode ?? "auto";
  // M2-2: generic type arguments ("Map<String, V>") are not declarations the
  // static index stores; an explicit exact request must say so instead of
  // returning zero hits that read as "symbol absent". Auto mode keeps the
  // text route: there the query is task intent, not an address.
  if (searchMode === "exact" && parseExactSelector(query).length === 0) {
    if (!query.includes("<") || query.includes("#")) {
      throw new DiscoveryUnsupportedError("Use a Java type, Owner#method or Owner#method(Type,...) selector, or use searchMode=text.");
    }
    const raw = query.replace(/<.*>/, "").trim();
    throw new DiscoveryUnsupportedError(
      `exact discovery cannot address parameterized shapes: the static index stores raw declarations, so "${query}" never matches. ` +
      (raw ? `Retry with the raw name "${raw}" ` : "") + "or use searchMode auto/text for task intent."
    );
  }
  if (searchMode === "exact" && terms.length > 0) {
    throw new DiscoveryUnsupportedError("terms supplement a text search; an exact selector takes no terms. Drop terms or use searchMode auto/text.");
  }
  const intent = terms.length > 0 ? "text" : classifyQuery(query, searchMode);
  const task = terms.length > 0 ? [query, ...terms].join(" ") : query;
  return { task, limit, intent };
}

/** Index coverage roots (the layout roots the builder indexed) as scope records. */
export function sourceRootRecords(coverage: ReadonlyArray<{ root: string }> | undefined): SourceRootRecord[] {
  return (coverage ?? [])
    .map(entry => sourceRootRecordFromPath(entry.root))
    .filter((record): record is SourceRootRecord => record !== undefined);
}

/** Maven artifactIds of known Java modules, read asynchronously only when layout aliases are absent. */
async function mavenArtifactAliases(
  repoRoot: string,
  records: readonly SourceRootRecord[]
): Promise<ReadonlyMap<string, readonly string[]>> {
  const aliases = new Map<string, string[]>();
  const modulePaths = [...new Set(records.map(record => record.modulePath))];
  await runBoundedPool(modulePaths, DISCOVERY_READ_CONCURRENCY, async modulePath => {
    let pom: string;
    try {
      pom = await readFile(path.join(repoRoot, modulePath, "pom.xml"), "utf8");
    } catch (error) {
      rethrowIfTerminal(error);
      // Missing Maven descriptors leave directory-based resolution available.
      return;
    }
    const artifactId = extractMavenArtifactId(pom);
    if (!artifactId) return;
    const existing = aliases.get(artifactId);
    if (existing) existing.push(modulePath);
    else aliases.set(artifactId, [modulePath]);
  });
  return aliases;
}

function cachedMavenArtifactPaths(
  directories: readonly MavenArtifactDirectory[],
  module: string,
  knownModulePaths: ReadonlySet<string>
): string[] {
  return directories
    .filter(entry => entry.artifactId === module && knownModulePaths.has(entry.modulePath))
    .map(entry => entry.modulePath);
}

/** The requested scope exists on disk but is not in the index coverage (a
 *  module added since the last index publish): EMPTY there is not complete. */
function scopeOnDiskButUnindexed(repoRoot: string, modulePath: string, sourceSet: DiscoverySourceSet | undefined): boolean {
  const root = path.resolve(repoRoot);
  const moduleDir = path.resolve(root, modulePath);
  const inside = path.relative(root, moduleDir);
  if (inside === ".." || inside.startsWith(".." + path.sep) || path.isAbsolute(inside)) return false;
  return (sourceSet ? [sourceSet] : JAVA_LAYOUT_SOURCE_SETS).some(set => existsSync(path.join(moduleDir, "src", set, "java")));
}

async function buildModuleDirectories(
  args: StaticDiscoveryArgs,
  known: readonly SourceRootRecord[]
): Promise<ModuleDirectories> {
  const layout = args.layout;
  const javaKnown = known.filter(record => record.kind === "java");
  const knownModulePaths = new Set(javaKnown.map(record => record.modulePath));
  const cachedMaven = layout?.mavenArtifactDirectories;
  let mavenAliases: ReadonlyMap<string, readonly string[]> | undefined;
  if (
    args.module !== undefined
    && !layout?.gradleProjectDirectories
    && layout?.layout !== "gradle-multi"
    && cachedMaven === undefined
    && javaKnown.length > 0
  ) {
    const normalizedModule = args.module.trim().replaceAll("\\", "/").replace(/\/+$/, "") || ".";
    const matchesKnown = javaKnown.some(record => record.modulePath === normalizedModule || record.module === normalizedModule);
    if (!matchesKnown) {
      mavenAliases = await mavenArtifactAliases(args.repoRoot, javaKnown);
    }
  }
  return (module, hasLayoutName) => {
    const projects = layout?.gradleProjectDirectories;
    if (projects) {
      return projects.filter(({ projectPath }) => projectPath === module
        || projectPath.slice(1) === module
        || projectPath.split(":").at(-1) === module).map(project => project.modulePath);
    }
    if (hasLayoutName || layout?.layout === "gradle-multi") return [];
    if (cachedMaven !== undefined) return cachedMavenArtifactPaths(cachedMaven, module, knownModulePaths);
    return mavenAliases?.get(module) ?? [];
  };
}

async function resolveDiscoveryScope(
  coverage: ReadonlyArray<{ root: string }> | undefined,
  args: StaticDiscoveryArgs
): Promise<{ resolved: ResolvedSearchScope; layoutCoverageGap: boolean }> {
  const records = sourceRootRecords(coverage);
  const covered = new Set(records.filter(record => record.kind === "java").map(record => record.id));
  const layout = args.layout;
  const layoutRoots = [
    ...layout?.sourceRoots.map(root => root.relativePath) ?? [],
    ...layout?.unconfirmedSourceRoots ?? [],
    ...layout?.symlinkedRoots ?? []
  ];
  const missing = sourceRootRecords(layoutRoots.filter(root => !covered.has(root)).map(root => ({ root })))
    .filter(record => record.kind === "java");
  if (args.module === undefined && args.sourceSet === undefined) {
    return { resolved: { state: "UNSCOPED" }, layoutCoverageGap: missing.length > 0 };
  }

  // Resolve before intersecting with the snapshot. An unindexed module can
  // make a short name ambiguous, even when only one path could yield a hit.
  const known = [...records, ...missing];
  const moduleDirectories = await buildModuleDirectories(args, known);
  const requested = resolveSearchScope(known, args, moduleDirectories);
  if (requested.state === "RESOLVED") {
    const indexed = requested.sourceRootIds.filter(id => covered.has(id));
    return {
      resolved: indexed.length > 0 ? { state: "RESOLVED", sourceRootIds: indexed } : { state: "EMPTY", reason: "NO_SOURCE_ROOT" },
      layoutCoverageGap: indexed.length !== requested.sourceRootIds.length
    };
  }
  if (requested.state !== "EMPTY" || requested.reason === "AMBIGUOUS_MODULE" || args.module === undefined) {
    return { resolved: requested, layoutCoverageGap: false };
  }
  // The folder can appear before the tracker reads a new layout. Check the
  // conventional root under the resolved directory, including short names and aliases.
  const moduleScope = resolveSearchScope(known, { module: args.module }, moduleDirectories);
  const firstRootId = moduleScope.state === "RESOLVED" ? moduleScope.sourceRootIds[0] : undefined;
  const modulePath = known.find(record => record.id === firstRootId)?.modulePath ?? args.module.trim();
  return { resolved: requested, layoutCoverageGap: scopeOnDiskButUnindexed(args.repoRoot, modulePath, args.sourceSet) };
}

type SourceRead =
  | { state: "ok"; contentHash: string; lines: string[] }
  /** Over the per-file preview cap: hashed by streaming (freshness known),
   *  content not kept, so no preview. */
  | { state: "hashed_only"; contentHash: string }
  | { state: "missing" }
  | { state: "file_too_large" | "read_budget" | "deadline" };

/** Physical lines with their terminators, numbered like the index parser
 *  (tree-sitter) and rg: a line ends at LF (a CRLF is one terminator, a lone
 *  CR is line content). A trailing terminator does not create a phantom line. */
export function splitSourceLines(content: string): string[] {
  if (content.length === 0) return [];
  const lines = content.split(/(?<=\n)/);
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

type SourceReaderIo = {
  stat?: (filePath: string) => Promise<{ size: number }>;
  readFile?: (filePath: string) => Promise<Buffer>;
};

async function runBoundedPool<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<void>
): Promise<void> {
  if (items.length === 0) return;
  const limit = Math.max(1, Math.min(Math.floor(concurrency), items.length));
  let next = 0;
  const runWorker = async (): Promise<void> => {
    for (;;) {
      const index = next;
      if (index >= items.length) return;
      next += 1;
      const item = items[index];
      if (item !== undefined) await worker(item, index);
    }
  };
  await Promise.all(Array.from({ length: limit }, runWorker));
}

type PendingPrefetch = {
  relativePath: string;
  absolute: string;
  resolve: (result: SourceRead) => void;
};

type PrefetchStat =
  | { kind: "ok"; size: number }
  | { kind: "missing" }
  | { kind: "deadline" };

/**
 * One request's file reads: each unique path is read at most once (shared by
 * every candidate in that file), asynchronously, under per-file and
 * per-request byte caps and the request deadline. The hash is recomputed
 * from the bytes on every request - never inferred from mtime.
 */
export class RequestSourceReader {
  private readonly cache = new Map<string, Promise<SourceRead>>();
  private readonly root: string;
  private readonly statFn: (filePath: string) => Promise<{ size: number }>;
  private readonly readFileFn?: SourceReaderIo["readFile"];
  private bytesRead = 0;
  private reservedBytes = 0;
  private reads = 0;

  constructor(repoRoot: string, private readonly remainingMs?: () => number, io?: SourceReaderIo) {
    this.root = path.resolve(repoRoot);
    this.statFn = io?.stat ?? stat;
    this.readFileFn = io?.readFile;
  }

  /** Physical file reads and bytes read so far (profiling and tests). */
  work(): { filesRead: number; bytesRead: number } {
    return { filesRead: this.reads, bytesRead: this.bytesRead };
  }

  read(relativePath: string): Promise<SourceRead> {
    let pending = this.cache.get(relativePath);
    if (!pending) {
      pending = this.load(relativePath);
      this.cache.set(relativePath, pending);
    }
    return pending;
  }

  async prefetch(relativePaths: readonly string[], concurrency = DISCOVERY_READ_CONCURRENCY): Promise<void> {
    const pending = this.collectUncached(relativePaths);
    if (pending.length === 0) return;
    const stats = new Array<PrefetchStat | undefined>(pending.length);
    await runBoundedPool(pending, concurrency, async (item, index) => {
      if (this.expired()) {
        stats[index] = { kind: "deadline" };
        return;
      }
      try {
        stats[index] = { kind: "ok", size: (await this.statFn(item.absolute)).size };
      } catch (error) {
        rethrowIfTerminal(error);
        // The source may have disappeared since indexing.
        stats[index] = { kind: "missing" };
      }
    });
    const admitted: Array<{ item: PendingPrefetch; size: number }> = [];
    for (let i = 0; i < pending.length; i += 1) {
      const item = pending[i];
      const entry = stats[i];
      if (!item) continue;
      if (!entry || entry.kind === "deadline") {
        item.resolve({ state: "deadline" });
      } else if (entry.kind === "missing") {
        item.resolve({ state: "missing" });
      } else if (this.expired()) {
        item.resolve({ state: "deadline" });
      } else if (this.bytesRead + this.reservedBytes + entry.size > DISCOVERY_REQUEST_READ_MAX_BYTES) {
        item.resolve({ state: entry.size > DISCOVERY_FILE_READ_MAX_BYTES ? "file_too_large" : "read_budget" });
      } else {
        this.reservedBytes += entry.size;
        admitted.push({ item, size: entry.size });
      }
    }
    await runBoundedPool(admitted, concurrency, async ({ item, size }) => {
      item.resolve(await this.readReserved(item.absolute, size));
    });
  }

  private expired(): boolean {
    return this.remainingMs !== undefined && this.remainingMs() <= 0;
  }

  private resolveInside(relativePath: string): string | undefined {
    const absolute = path.resolve(this.root, relativePath);
    const inside = path.relative(this.root, absolute);
    if (inside === "" || inside.startsWith("..") || path.isAbsolute(inside)) return undefined;
    return absolute;
  }

  private collectUncached(relativePaths: readonly string[]): PendingPrefetch[] {
    const pending: PendingPrefetch[] = [];
    const seen = new Set<string>();
    for (const relativePath of relativePaths) {
      if (seen.has(relativePath) || this.cache.has(relativePath)) continue;
      seen.add(relativePath);
      const absolute = this.resolveInside(relativePath);
      if (!absolute) {
        this.cache.set(relativePath, Promise.resolve({ state: "missing" }));
        continue;
      }
      if (this.expired()) {
        this.cache.set(relativePath, Promise.resolve({ state: "deadline" }));
        continue;
      }
      let resolveResult: ((result: SourceRead) => void) | undefined;
      const promise = new Promise<SourceRead>(resolve => {
        resolveResult = resolve;
      });
      this.cache.set(relativePath, promise);
      if (resolveResult) pending.push({ relativePath, absolute, resolve: resolveResult });
    }
    return pending;
  }

  private async load(relativePath: string): Promise<SourceRead> {
    const absolute = this.resolveInside(relativePath);
    if (!absolute) return { state: "missing" };
    if (this.expired()) return { state: "deadline" };
    let size: number;
    try {
      size = (await this.statFn(absolute)).size;
    } catch (error) {
      rethrowIfTerminal(error);
      // The source may have disappeared since indexing.
      return { state: "missing" };
    }
    if (this.expired()) return { state: "deadline" };
    if (this.bytesRead + this.reservedBytes + size > DISCOVERY_REQUEST_READ_MAX_BYTES) {
      return { state: size > DISCOVERY_FILE_READ_MAX_BYTES ? "file_too_large" : "read_budget" };
    }
    this.reservedBytes += size;
    return this.readReserved(absolute, size);
  }

  private async readReserved(absolute: string, reservedSize: number): Promise<SourceRead> {
    let consumed = 0;
    try {
      if (this.expired()) return { state: "deadline" };
      this.reads += 1;
      if (this.readFileFn && reservedSize <= DISCOVERY_FILE_READ_MAX_BYTES) {
        const bytes = await this.readFileFn(absolute);
        if (bytes.length > DISCOVERY_FILE_READ_MAX_BYTES) return { state: "file_too_large" };
        if (bytes.length > reservedSize) return { state: "read_budget" };
        consumed = bytes.length;
        return this.previewSource(bytes);
      }

      // Never read past this hit's reservation, even if the file grows after stat.
      const file = await open(absolute, "r");
      try {
        const hashOnly = reservedSize > DISCOVERY_FILE_READ_MAX_BYTES;
        const hash = hashOnly ? createHash("sha256") : undefined;
        const buffer = Buffer.allocUnsafe(hashOnly ? 64 * 1024 : reservedSize);
        while (consumed < reservedSize) {
          const offset = hashOnly ? 0 : consumed;
          const length = Math.min(buffer.length, reservedSize - consumed);
          const { bytesRead } = await file.read(buffer, offset, length, consumed);
          if (bytesRead === 0) break;
          hash?.update(buffer.subarray(0, bytesRead));
          consumed += bytesRead;
        }
        // A prefix hash cannot verify a locator. Check the same descriptor, including empty files.
        const actualSize = (await file.stat()).size;
        if (actualSize > consumed) {
          return { state: !hashOnly && actualSize > DISCOVERY_FILE_READ_MAX_BYTES ? "file_too_large" : "read_budget" };
        }
        if (actualSize < consumed) return { state: "missing" };
        if (hash) return { state: "hashed_only", contentHash: hash.digest("hex") };
        return this.previewSource(buffer.subarray(0, consumed));
      } finally {
        await file.close();
      }
    } catch (error) {
      rethrowIfTerminal(error);
      // A vanished or unreadable source cannot verify the indexed locator.
      return { state: "missing" };
    } finally {
      this.bytesRead += consumed;
      this.reservedBytes -= reservedSize;
    }
  }

  private previewSource(bytes: Buffer): SourceRead {
    // Hash the actual bytes, including malformed UTF-8, just like capture.
    return {
      state: "ok",
      contentHash: createHash("sha256").update(bytes).digest("hex"),
      lines: splitSourceLines(bytes.toString("utf8"))
    };
  }
}

type PreviewWindow =
  | { preview: string; previewKind: "source" | "redacted-preview"; startLine: number; endLine: number; bytes: number }
  | { omitted: DiscoveryPreviewOmitted };

/**
 * Whole physical lines only, starting at `startLine`, at most
 * DISCOVERY_PREVIEW_LINES lines and `lastLine`, and at most `maxBytes` UTF-8
 * bytes; the range is recomputed from the lines actually kept, so a preview
 * always equals its evidenceRange and never cuts a character. A line that
 * would carry a recognised secret is redacted and the preview is then
 * labelled redacted-preview (not source evidence).
 */
function previewWindow(
  lines: readonly string[],
  startLine: number,
  lastLine: number,
  budgetBytes: number,
  profile: { lines: number; maxBytes: number }
): PreviewWindow {
  if (startLine < 1 || startLine > lines.length || lastLine < startLine) return { omitted: "range_invalid" };
  const maxBytes = Math.min(profile.maxBytes, budgetBytes);
  const end = Math.min(lines.length, lastLine, startLine + profile.lines - 1);
  const kept: string[] = [];
  let bytes = 0;
  let redacted = false;
  for (let line = startLine; line <= end; line += 1) {
    const raw = lines[line - 1]!;
    const text = redactPreviewLine(raw);
    const size = Buffer.byteLength(text, "utf8");
    if (bytes + size > maxBytes) break;
    if (text !== raw) redacted = true;
    kept.push(text);
    bytes += size;
  }
  if (kept.length === 0) {
    const first = Buffer.byteLength(redactPreviewLine(lines[startLine - 1]!), "utf8");
    return { omitted: first > profile.maxBytes ? "preview_byte_cap" : "preview_budget" };
  }
  return {
    preview: kept.join(""),
    previewKind: redacted ? "redacted-preview" : "source",
    startLine,
    endLine: startLine + kept.length - 1,
    bytes
  };
}

async function traced<T>(trace: QueryTrace | undefined, operation: string, fn: () => Promise<{ value: T; visited: number }>): Promise<T> {
  return trace ? trace.stageAsync(operation, fn) : (await fn()).value;
}

const DOCUMENT_MATCH: Record<string, DiscoveryCandidate["matchedBy"][number]> = {
  comment: "comment",
  "framework-key": "framework",
  "mybatis-table": "framework",
  signature: "identifier"
};

async function prefetchHitSources(
  reader: RequestSourceReader,
  hits: readonly EntityHit[],
  hasPreview: boolean
): Promise<void> {
  const locatable = hits.filter(hit => Boolean(hit.line && hit.column && hit.contentHash));
  if (locatable.length === 0) return;
  await reader.prefetch(locatable.map(hit => hit.relativePath));
  if (!hasPreview) return;
  const evidencePaths: string[] = [];
  for (const hit of locatable) {
    const evidencePath = hit.evidence?.relativePath;
    if (!evidencePath || evidencePath === hit.relativePath) continue;
    const declarationRead = await reader.read(hit.relativePath);
    if (declarationRead.state === "ok" && declarationRead.contentHash === hit.contentHash) {
      evidencePaths.push(evidencePath);
    }
  }
  if (evidencePaths.length > 0) {
    await reader.prefetch(evidencePaths);
  }
}

export async function runStaticDiscovery(client: JavaIndexClientApi, args: StaticDiscoveryArgs): Promise<DiscoveryResult> {
  const { task, limit, intent } = validateArgs(args);
  const remainingMs = args.budget?.remainingMs;
  const trace = args.trace ? new QueryTrace(remainingMs) : undefined;
  const expired = () => remainingMs !== undefined && remainingMs() <= 0;
  // R09: one absolute deadline for the whole request. Already expired on
  // entry -> PARTIAL/deadline without reading status or running any SQL.
  if (expired()) {
    return {
      schemaVersion: DISCOVERY_SCHEMA_VERSION,
      repoHash: args.repoHash ?? "",
      generation: 0,
      candidates: [],
      scopeState: "PARTIAL",
      truncated: true,
      selectionLimited: false,
      stopReason: "deadline",
      droppedUnlocatable: 0,
      droppedStale: 0,
      scope: { state: "NOT_RESOLVED" },
      ...(trace ? { trace: trace.stages } : {})
    };
  }
  // docs/03 §2: module/sourceSet resolve against the roots the index was
  // built from, as an AND, BEFORE the query; the resolved roots are pushed
  // down into every SQL route ahead of postings budget, ranking and cap.
  const status = await traced(trace, "status", async () => ({ value: await client.status(), visited: 1 }));
  const { resolved, layoutCoverageGap } = await resolveDiscoveryScope(status.coverage, args);
  if (resolved.state === "EMPTY") {
    const incomplete = status.state !== "READY" || layoutCoverageGap;
    return {
      schemaVersion: DISCOVERY_SCHEMA_VERSION,
      repoHash: args.repoHash ?? "",
      generation: status.indexedGeneration ?? 0,
      candidates: [],
      scopeState: incomplete ? "PARTIAL" : "READY",
      truncated: false,
      selectionLimited: false,
      stopReason: incomplete ? "index_partial" : "scope_empty",
      droppedUnlocatable: 0,
      droppedStale: 0,
      scope: resolved,
      ...(trace ? { trace: trace.stages } : {})
    };
  }
  // The query itself checks the same deadline on entry and at every stage.
  const autoTable = intent === "exact" && (args.searchMode ?? "auto") === "auto" && qualifiedSqlTable(task) !== undefined;
  const result = await traced(trace, "query", async () => {
    const value = await client.querySearch(task, {
      limit,
      mode: intent,
      ...(autoTable ? { tableOnMiss: true } : {}),
      ...(resolved.state === "RESOLVED" || resolved.state === "PARTIAL" ? { scope: { sourceRoots: resolved.sourceRootIds } } : {}),
      budget: remainingMs ? { remainingMs } : undefined
    });
    return { value, visited: value.work?.postings ?? 0 };
  });
  if (trace && result.trace) {
    for (const stage of result.trace) trace.stages.push({ ...stage, operation: `sql:${stage.operation}` });
  }
  const endPreview = trace?.start("preview");
  const javaSelector = intent === "exact" && !(autoTable && result.hits[0]?.evidence?.sourceKind === "mybatis-table");
  const ambiguousExact = javaSelector && (result.exact === "ambiguous" || result.hits.length > 1);
  const reader = new RequestSourceReader(args.repoRoot, args.budget?.remainingMs);
  const candidates: DiscoveryCandidate[] = [];
  let droppedUnlocatable = 0;
  let droppedStale = 0;
  let staleEvidence = 0;
  const unverified = new Set<"deadline" | "read_budget">();
  const previewMode = args.preview ?? DISCOVERY_DEFAULT_PREVIEW_MODE;
  const previewProfile = previewMode === "none" ? undefined : PREVIEW_PROFILES[previewMode];
  let previewBudget = previewProfile?.requestBytes ?? 0;
  await prefetchHitSources(reader, result.hits, previewProfile !== undefined);
  for (const hit of result.hits) {
    if (!hit.line || !hit.column || !hit.contentHash) {
      droppedUnlocatable += 1;
      continue;
    }
    // docs/03 §4: the locator is only actionable while its file still hashes
    // to the indexed contentHash. A changed or deleted file drops the
    // candidate (counted, result PARTIAL) instead of returning READY with a
    // stale line/column.
    const declarationRead = await reader.read(hit.relativePath);
    const declarationHash = declarationRead.state === "ok" || declarationRead.state === "hashed_only" ? declarationRead.contentHash : undefined;
    if (declarationRead.state === "missing" || (declarationHash !== undefined && declarationHash !== hit.contentHash)) {
      droppedStale += 1;
      continue;
    }
    const declaration: DiscoveryLocator = {
      id: hit.entityId,
      // Explicit name from the index; adapters must not parse display labels.
      name: hit.simpleName,
      relativePath: hit.relativePath,
      contentHash: hit.contentHash,
      // "." for the root module, matching the module a caller passes back in a scoped query.
      module: publicModule(hit.module, hit.relativePath) ?? "",
      sourceRoot: hit.sourceRoot ?? "",
      kind: hit.kind,
      fqn: hit.fqn,
      signature: hit.signature ?? (hit.kind === "method" ? `${hit.simpleName}(...)` : hit.fqn),
      selection: { line: hit.line, column: hit.column }
    };
    const candidate: DiscoveryCandidate = {
      declaration,
      matchedBy: [hit.layer === "DOCUMENT" && hit.evidence ? DOCUMENT_MATCH[hit.evidence.sourceKind] ?? "comment" : LAYER_MATCH[hit.layer]],
      binding: ambiguousExact ? "ambiguous" : "source-declaration"
    };
    if (declarationRead.state === "hashed_only") {
      // Verified fresh, but too large to preview.
      candidate.previewOmitted = "file_too_large";
      candidates.push(candidate);
      continue;
    }
    if (!previewProfile && declarationRead.state === "ok") {
      // Hash-verified locator; the caller asked for no preview.
      candidate.previewOmitted = "not_requested";
      candidates.push(candidate);
      continue;
    }
    if (declarationRead.state !== "ok") {
      // Not read (cap/deadline): a safe locator with the reason, unverified.
      candidate.previewOmitted = declarationRead.state;
      unverified.add(declarationRead.state === "deadline" ? "deadline" : "read_budget");
      candidates.push(candidate);
      continue;
    }
    // The preview shows what actually matched: a document hit's own source
    // (comment lines, framework key, MyBatis XML statement), else the
    // declaration head.
    const evidence = hit.evidence ?? {
      relativePath: hit.relativePath,
      contentHash: hit.contentHash,
      startLine: hit.declarationStartLine ?? hit.line,
      endLine: Number.MAX_SAFE_INTEGER
    };
    const sourceRead = evidence.relativePath === hit.relativePath ? declarationRead : await reader.read(evidence.relativePath);
    const sourceHash = sourceRead.state === "ok" || sourceRead.state === "hashed_only" ? sourceRead.contentHash : undefined;
    if (sourceRead.state === "missing" || (sourceHash !== undefined && sourceHash !== evidence.contentHash)) {
      candidate.previewOmitted = "source_changed";
      staleEvidence += 1;
    } else if (sourceRead.state !== "ok") {
      candidate.previewOmitted = sourceRead.state === "hashed_only" ? "file_too_large" : sourceRead.state;
    } else {
      const window = previewWindow(sourceRead.lines, evidence.startLine, evidence.endLine, previewBudget, previewProfile!);
      if ("omitted" in window) {
        candidate.previewOmitted = window.omitted;
      } else {
        previewBudget -= window.bytes;
        candidate.preview = window.preview;
        candidate.previewKind = window.previewKind;
        candidate.evidenceRange = {
          relativePath: evidence.relativePath,
          contentHash: evidence.contentHash,
          startLine: window.startLine,
          endLine: window.endLine
        };
      }
    }
    candidates.push(candidate);
  }
  endPreview?.(result.hits.length);
  // Completeness comes from the index snapshot, the query budget and the
  // source verification, never from the candidates list being non-empty.
  const indexPartial = status.state !== "READY";
  // The hits carry the generation of their own read snapshot; a status from
  // another generation must not be stitched onto them as READY (K20).
  const changedDuringRequest = typeof status.indexedGeneration === "number" && status.indexedGeneration !== result.generation;
  const sourceChanged = droppedStale > 0 || staleEvidence > 0;
  const partial = indexPartial || layoutCoverageGap || changedDuringRequest || result.truncated || result.stopReason !== undefined
    || droppedUnlocatable > 0 || sourceChanged || unverified.size > 0 || resolved.state === "PARTIAL";
  // A scan that never opened a snapshot (expired before it ran, or rejected
  // by a full queue) observed no generation to compare; once a snapshot was
  // read, a generation change still outranks a later deadline.
  const notStarted = result.stopReason === "queue_full" || (result.stopReason === "deadline" && result.generation === 0)
    ? result.stopReason
    : undefined;
  const stopReason: DiscoveryResult["stopReason"] = indexPartial
    ? "index_partial"
    : notStarted
      ? notStarted
      : changedDuringRequest
        ? "changed_during_request"
        : result.stopReason === "postings"
          ? "candidate_budget"
          : result.stopReason === "deadline" || unverified.has("deadline")
            ? "deadline"
            : sourceChanged
            ? "source_changed"
            : unverified.has("read_budget")
              ? "read_budget"
              : layoutCoverageGap
                ? "index_partial"
                : resolved.state === "PARTIAL"
                  ? "layout_unknown"
                  : undefined;
  return {
    schemaVersion: DISCOVERY_SCHEMA_VERSION,
    repoHash: args.repoHash ?? "",
    generation: result.generation,
    candidates,
    scopeState: partial ? "PARTIAL" : "READY",
    truncated: result.truncated,
    selectionLimited: result.selectionLimited === true,
    // A partial lookup cannot establish an exact miss.
    ...(javaSelector && (!partial || (result.hits.length > 0 && !task.includes("(")))
      && (result.exact !== undefined || result.stopReason === undefined)
      ? { exact: result.exact ?? (result.hits.length === 0 ? "miss" : result.hits.length > 1 ? "ambiguous" : "match") }
      : {}),
    ...(stopReason ? { stopReason } : {}),
    droppedUnlocatable,
    droppedStale,
    scope: resolved,
    ...(trace ? { trace: trace.stages } : {}),
    ...(candidates.length === 0 && !partial ? (reason => (reason ? { emptyReason: reason } : {}))(emptyReasonOf(args.query, result.vocabulary)) : {})
  };
}
