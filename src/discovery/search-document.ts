import { signatureText } from "../java-index/declaration-signature.js";
// input: One parsed Java bundle, the file content (for signature slices) and
//         the MyBatis resources whose namespace belongs to this bundle.
// output: Source-linked search documents (signature / direct comment /
//         framework key). The target declaration and the evidence source are
//         separate: a MyBatis statement targets the Java mapper method while
//         its source is the XML path/hash/range the text was read from.
// pos: T05 - Java search text must come from source, not from invented
//         business summaries; secret VALUES are never indexed (safe keys only).
import type { JavaFileBundle, JavaMethodFacts, JavaTypeFacts } from "../java-index/index-types.js";
import type { MyBatisMapperResourceFacts } from "../java-index/mybatis-types.js";
import { tokenize } from "../java-index/entity-scoring.js";

export type SearchDocumentSourceKind = "signature" | "comment" | "framework-key" | "mybatis-table";

/** Where the document text was read from (1-based inclusive lines). */
export type SearchDocumentSource = {
  relativePath: string;
  contentHash: string;
  startLine: number;
  endLine: number;
};

export interface SearchDocument {
  documentId: string;
  /** Target: the Java declaration a hit on this document resolves to. */
  declarationId: string;
  /** Evidence source; the only provenance a preview may be read from. */
  source: SearchDocumentSource;
  /** v1 flat aliases of `source` (set once from it, never independently). */
  path: string;
  contentHash: string;
  startLine: number;
  endLine: number;
  representationVersion: 2;
  sourceKind: SearchDocumentSourceKind;
  normalizedText: string;
}

export const SEARCH_DOCUMENT_REPRESENTATION_VERSION = 2;

type DocIdentity = Pick<SearchDocument, "declarationId" | "sourceKind" | "source" | "representationVersion">;

/** The id names target, kind, source path/range/hash and representation, so
 *  a source change (XML or Java) is a new document, never an in-place reuse. */
export function searchDocumentId(d: DocIdentity): string {
  const { source } = d;
  return [d.declarationId, d.sourceKind, source.relativePath, source.startLine, source.endLine, source.contentHash, d.representationVersion].join("|");
}

type DocInput = Pick<SearchDocument, "declarationId" | "sourceKind" | "source"> & { text: string };

function finish(input: DocInput): SearchDocument {
  const { text, declarationId, sourceKind, source } = input;
  const identity: DocIdentity = { declarationId, sourceKind, source, representationVersion: SEARCH_DOCUMENT_REPRESENTATION_VERSION };
  return {
    documentId: searchDocumentId(identity),
    declarationId,
    source,
    path: source.relativePath,
    contentHash: source.contentHash,
    startLine: source.startLine,
    endLine: source.endLine,
    representationVersion: SEARCH_DOCUMENT_REPRESENTATION_VERSION,
    sourceKind,
    // Same rules as previews: value shape plus secret-named assignments, per line.
    normalizedText: text.split("\n").map(redactPreviewLine).join("\n")
  };
}

const SIGNATURE_MAX_LINES = 5;

// Secret-looking keys may be indexed by KEY NAME only; their values must never
// enter a document, summary, or vector input. Route/path-like values are safe.
const SECRET_KEY_PATTERN = /secret|token|password|passwd|credential|api[_-]?key|authorization/i;
const SAFE_VALUE_PATTERN = /^["']?\/[\x21-\x7e]{0,128}["']?$/;

function looksLikeSecretValue(value: string): boolean {
  if (SAFE_VALUE_PATTERN.test(value)) return false;
  return SECRET_KEY_PATTERN.test(value) ||
    (value.length > 32 && /^[\p{L}][$\p{L}\d._-]*$/u.test(value));
}

/** String literals whose values look like credentials are redacted in every
 *  document text, so a secret can never be retrieved, embedded, or echoed -
 *  including inside raw signature lines that carry annotation arguments. */
export function redactSecretLiterals(text: string): string {
  return text.replace(/"([^"]{1,200})"/g, (literal, value: string) =>
    looksLikeSecretValue(value) ? '"<value-redacted>"' : literal
  );
}

// A secret-named key given a literal on the same line: assigned
// (`String API_TOKEN = "..."`, `"password": "..."`, `db.password='...'`) or
// passed to a secret-named call (`setPassword("...")`, `.apiKey("...")`).
// The key word must end an identifier word (camelCase/`_`/`.` boundary), so
// `tokenizerName = "ws"` and `tokenizer.split(",")` keep their source text.
// Name-based, so it also catches short values the value-shape test misses;
// a limited per-line rule (text blocks and multi-line literals are not
// covered), not a claim to recognise every secret.
const SECRET_KEY_WORD = "(?:[Ss]ecret|SECRET|[Tt]oken|TOKEN|[Pp]assw(?:or)?d|PASSW(?:OR)?D|[Cc]redentials?|CREDENTIALS?|[Aa]pi[_-]?[Kk]ey|API[_-]?KEY|[Aa]uthorization|AUTHORIZATION)(?![a-z])";
const SECRET_ASSIGNMENT_PATTERN = new RegExp(`${SECRET_KEY_WORD}(?:[A-Z_.-][\\w.-]*)?["']?\\s*[=:]\\s*["']|${SECRET_KEY_WORD}\\s*\\(\\s*["']`);
const ANY_LITERAL = /"([^"]{1,200})"|'([^']{1,200})'/g;

/** Preview-side redaction of one physical source line (terminator kept). */
export function redactPreviewLine(line: string): string {
  const redacted = redactSecretLiterals(line);
  // The key is judged on the original line: the literal rule may already
  // have redacted a quoted key (`"password": ...`).
  if (!SECRET_ASSIGNMENT_PATTERN.test(line)) return redacted;
  return redacted.replace(ANY_LITERAL, (literal, double: string | undefined, single: string | undefined) => {
    const value = double ?? single ?? "";
    if (value === "<value-redacted>" || SAFE_VALUE_PATTERN.test(value)) return literal;
    return double !== undefined ? '"<value-redacted>"' : "'<value-redacted>'";
  });
}

function frameworkKeyText(annotationName: string, argumentsText: string | undefined): string {
  if (!argumentsText) return `@${annotationName}`;
  const value = argumentsText.trim().replace(/^["']|["']$/g, "");
  const isSecret = SECRET_KEY_PATTERN.test(annotationName) || looksLikeSecretValue(value) || !SAFE_VALUE_PATTERN.test(value);
  if (isSecret) {
    // Key only: the value may identify a deployment credential and must not
    // be retrievable, embedded, or echoed.
    return `@${annotationName} <value-redacted>`;
  }
  return `@${annotationName} ${value}`;
}

const ROUTE_ANNOTATIONS = new Set([
  "RequestMapping", "GetMapping", "PostMapping", "PutMapping", "PatchMapping", "DeleteMapping",
  "FeignClient", "Mapper", "WebServiceRoute", "MessageMapping"
]);

/** Whether a mapper XML may bind to this bundle's declaration of its
 *  namespace (module visibility, see myBatisBindingFilter); default: yes. */
export type MyBatisBindingFilter = (resource: MyBatisMapperResourceFacts, bundle: JavaFileBundle) => boolean;

export type MyBatisResourcesByNamespace = ReadonlyMap<string, readonly MyBatisMapperResourceFacts[]>;
type MyBatisResourceInput = readonly MyBatisMapperResourceFacts[] | MyBatisResourcesByNamespace;

export function indexMyBatisResourcesByNamespace(
  resources: Iterable<MyBatisMapperResourceFacts>
): Map<string, MyBatisMapperResourceFacts[]> {
  const byNamespace = new Map<string, MyBatisMapperResourceFacts[]>();
  for (const resource of resources) {
    if (!resource.namespace) continue;
    const bucket = byNamespace.get(resource.namespace);
    if (bucket) bucket.push(resource);
    else byNamespace.set(resource.namespace, [resource]);
  }
  return byNamespace;
}

function isMyBatisResourceMap(resources: MyBatisResourceInput): resources is MyBatisResourcesByNamespace {
  return !Array.isArray(resources);
}

function normalizeMyBatisResources(
  resources: MyBatisResourceInput | undefined,
  types: readonly JavaTypeFacts[]
): MyBatisResourcesByNamespace | undefined {
  if (!resources) return undefined;
  if (isMyBatisResourceMap(resources)) return resources;
  if (resources.length === 0 || !types.some(type => Boolean(type.fqn))) return undefined;
  return indexMyBatisResourcesByNamespace(resources);
}

type DocBuilderArgs = {
  bundle: JavaFileBundle;
  content?: string;
  myBatisResources?: MyBatisResourceInput;
  bindsMyBatis?: MyBatisBindingFilter;
};

function methodsByOwnerAndName(bundle: JavaFileBundle): Map<string, JavaMethodFacts[]> {
  const byKey = new Map<string, JavaMethodFacts[]>();
  for (const method of bundle.methods) {
    const bucket = byKey.get(`${method.ownerTypeId}#${method.name}`) ?? [];
    bucket.push(method);
    byKey.set(`${method.ownerTypeId}#${method.name}`, bucket);
  }
  return byKey;
}

// MyBatis mapper statements target the same-named interface method (so a
// namespace+statement query resolves to the Java declaration), but their
// evidence source is the XML element: XML path, XML hash, XML lines. A
// statement without a located element range has no source range and gets no
// document - it is never re-labelled with Java lines.
function pushMyBatisDocuments(
  bundle: JavaFileBundle,
  type: JavaTypeFacts,
  methods: ReadonlyMap<string, JavaMethodFacts[]>,
  resourcesByNamespace: MyBatisResourcesByNamespace | undefined,
  push: (input: DocInput) => void,
  bindsMyBatis?: MyBatisBindingFilter
): void {
  if (!type.fqn || !resourcesByNamespace) return;
  const matching = resourcesByNamespace.get(type.fqn);
  if (!matching) return;
  for (const resource of matching) {
    if (resource.namespace !== type.fqn) continue;
    if (bindsMyBatis && !bindsMyBatis(resource, bundle)) continue;
    for (const statement of resource.statements) {
      if (!statement.range) continue;
      for (const method of methods.get(`${type.typeId}#${statement.id}`) ?? []) {
        push({
          declarationId: method.methodId,
          sourceKind: "framework-key",
          source: {
            relativePath: resource.relativePath,
            contentHash: resource.contentHash,
            startLine: statement.range.start.line,
            endLine: statement.range.end.line
          },
          text: `mybatis ${statement.kind} ${resource.namespace}.${statement.statementId}`
        });
      }
    }
  }
}

const MYBATIS_ANNOTATION_PACKAGE = "org.apache.ibatis.annotations";
const MYBATIS_SQL_ANNOTATIONS: ReadonlySet<string> = new Set(["Select", "Insert", "Update", "Delete"]);
const SQL_IDENTIFIER = "[A-Za-z_][A-Za-z0-9_]*";
const QUALIFIED_SQL_TABLE = new RegExp(`^${SQL_IDENTIFIER}\\.${SQL_IDENTIFIER}$`);
const MAX_SQL_ANNOTATION_CHARS = 16_384;

/** Only an explicit schema-qualified text query takes the table route. */
export function qualifiedSqlTable(query: string): string | undefined {
  const name = query.trim();
  return QUALIFIED_SQL_TABLE.test(name) ? name.toLowerCase() : undefined;
}

/** Match SQL table references in a single Java literal without reading SQL data as SQL code. */
function* sqlTableOccurrences(sql: string): Iterable<{ name: string; offset: number }> {
  const tokens = new RegExp(
    `--[^\\r\\n]*|/\\*[\\s\\S]*?\\*/|'(?:''|[^'])*'|"(?:""|[^"])*"|(?<![\\w$])\\$(?:${SQL_IDENTIFIER})?\\$|\\b(?:FROM|JOIN|UPDATE|INSERT\\s+INTO)\\s+(${SQL_IDENTIFIER}\\.${SQL_IDENTIFIER})(?![\\w.])`,
    "gi"
  );
  for (let match = tokens.exec(sql); match; match = tokens.exec(sql)) {
    const token = match[0];
    if (token.startsWith("$")) {
      // SQL keywords are case-insensitive, but PostgreSQL dollar tags are not.
      const end = sql.indexOf(token, tokens.lastIndex);
      if (end === -1) return;
      tokens.lastIndex = end + token.length;
    } else if (match[1]) {
      yield { name: match[1], offset: match.index + token.lastIndexOf(match[1]) };
    }
  }
}

function myBatisTableLines(method: JavaMethodFacts, bundle: JavaFileBundle): ReadonlyMap<number, Set<string>> {
  const tablesByLine = new Map<number, Set<string>>();
  for (const annotation of method.annotations) {
    const { argumentsText, argumentsStartLine, name, qualifiedName, range } = annotation;
    if (!argumentsText || argumentsText.length > MAX_SQL_ANNOTATION_CHARS || !MYBATIS_SQL_ANNOTATIONS.has(name)) continue;
    const expected = `${MYBATIS_ANNOTATION_PACKAGE}.${name}`;
    if (qualifiedName ? qualifiedName !== expected : !bundle.file.imports.some(item =>
      !item.static && !item.wildcard && item.qualifiedName === expected)) continue;
    // Tokenize only literal fragments. Java comments, SQL comments and SQL
    // string values cannot supply table names. Concatenations whose fragments
    // split a keyword or a table name do not yield evidence.
    const javaLiterals = /\/\/[^\r\n]*|\/\*[\s\S]*?\*\/|"""((?:\\.|(?!""")[\s\S])*)"""|"((?:\\.|[^"\\\r\n])*)"/g;
    for (const literal of argumentsText.matchAll(javaLiterals)) {
      const sql = literal[1] ?? literal[2];
      if (sql === undefined || literal.index === undefined) continue;
      const contentOffset = literal.index + (literal[1] === undefined ? 1 : 3);
      for (const table of sqlTableOccurrences(sql)) {
        const tableOffset = contentOffset + table.offset;
        const line = (argumentsStartLine ?? range.start.line) + (argumentsText.slice(0, tableOffset).match(/\n/g)?.length ?? 0);
        const tables = tablesByLine.get(line) ?? new Set<string>();
        tables.add(table.name.toLowerCase());
        tablesByLine.set(line, tables);
      }
    }
  }
  return tablesByLine;
}

function collector(): { docs: SearchDocument[]; push: (input: DocInput) => void } {
  const docs: SearchDocument[] = [];
  return {
    docs,
    push: input => {
      if (input.text.trim().length === 0) return;
      docs.push(finish(input));
    }
  };
}

/** Only the XML-sourced documents of one Java bundle: used when a mapper XML
 *  changes while the Java file (and its own documents) did not. */
export function buildMyBatisSearchDocuments(args: {
  bundle: JavaFileBundle;
  myBatisResources: MyBatisResourceInput;
  bindsMyBatis?: MyBatisBindingFilter;
}): SearchDocument[] {
  const { docs, push } = collector();
  const methods = methodsByOwnerAndName(args.bundle);
  const resourcesByNamespace = normalizeMyBatisResources(args.myBatisResources, args.bundle.types);
  for (const type of args.bundle.types) pushMyBatisDocuments(args.bundle, type, methods, resourcesByNamespace, push, args.bindsMyBatis);
  return docs;
}

export function buildSearchDocuments(args: DocBuilderArgs): SearchDocument[] {
  const { bundle, content, myBatisResources, bindsMyBatis } = args;
  const { file } = bundle;
  const { docs, push } = collector();
  const java = (startLine: number, endLine: number): SearchDocumentSource => ({
    relativePath: file.relativePath,
    contentHash: file.contentHash,
    startLine,
    endLine
  });
  const methods = methodsByOwnerAndName(bundle);
  const resourcesByNamespace = normalizeMyBatisResources(myBatisResources, bundle.types);

  for (const type of bundle.types) {
    const signature = type.capturedSignature ?? signatureText(content, type.range.start.line, type.range.end.line);
    if (signature) {
      push({ declarationId: type.typeId, sourceKind: "signature", source: java(type.range.start.line, type.range.start.line), text: signature });
    }
    if (type.leadingComments) {
      for (const comment of type.leadingComments) {
        push({ declarationId: type.typeId, sourceKind: "comment", source: java(comment.startLine, comment.endLine), text: comment.text });
      }
    }
    for (const annotation of type.annotations) {
      if (!ROUTE_ANNOTATIONS.has(annotation.name) || !annotation.argumentsText) continue;
      push({
        declarationId: type.typeId,
        sourceKind: "framework-key",
        source: java(annotation.range.start.line, annotation.range.end.line),
        text: frameworkKeyText(annotation.name, annotation.argumentsText)
      });
    }
    pushMyBatisDocuments(bundle, type, methods, resourcesByNamespace, push, bindsMyBatis);
  }

  for (const method of bundle.methods) {
    const bodyStart = method.bodyRange?.start.line ?? method.range.end.line;
    const endLine = Math.min(bodyStart, method.range.start.line + SIGNATURE_MAX_LINES - 1);
    const signature = method.capturedSignature ?? signatureText(content, method.range.start.line, endLine);
    if (signature) {
      push({ declarationId: method.methodId, sourceKind: "signature", source: java(method.range.start.line, endLine), text: signature });
    }
    if (method.leadingComments) {
      for (const comment of method.leadingComments) {
        push({ declarationId: method.methodId, sourceKind: "comment", source: java(comment.startLine, comment.endLine), text: comment.text });
      }
    }
    for (const [line, tables] of myBatisTableLines(method, bundle)) {
      push({ declarationId: method.methodId, sourceKind: "mybatis-table", source: java(line, line), text: [...tables].join(" ") });
    }
  }

  return docs;
}

// Indexing vocabulary for one document: the query side tokenizes with the same
// function (whole identifiers plus camel/snake splits; CJK runs plus bigrams),
// so both sides share one normalization.
export function documentTokens(doc: Pick<SearchDocument, "normalizedText" | "sourceKind">): string[] {
  return doc.sourceKind === "mybatis-table" ? doc.normalizedText.split(" ") : tokenize(doc.normalizedText);
}