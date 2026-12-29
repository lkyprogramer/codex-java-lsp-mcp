import type {
  AnchorFacts,
  IndexedReference,
  JavaFieldFacts,
  JavaFileBundle,
  JavaFileFacts,
  JavaMethodFacts,
  JavaTypeFacts,
  JavaTypeLookupResult,
  StaticEdge,
  StaticEdgeKind
} from "./index-types.js";
import type { MyBatisMapperResourceFacts } from "./mybatis-types.js";
import type { DeclarationLocation } from "./name-resolver.js";

export type FactsLookup<V> = {
  get(key: string): V | undefined;
  has(key: string): boolean;
  readonly size: number;
};

export type JavaReadRangeFacts = {
  contentHash: string;
  types: JavaTypeFacts[];
  methods: JavaMethodFacts[];
};

export type FactsReader = {
  readonly typesById: FactsLookup<JavaTypeFacts>;
  readonly methodsById: FactsLookup<JavaMethodFacts>;
  readonly fieldsById: FactsLookup<JavaFieldFacts>;
  readonly filesByPath: FactsLookup<JavaFileFacts>;
  /** Every declaration of an FQN (id order); never a single "winner". */
  readonly typeIdsByFqn: FactsLookup<readonly string[]>;
  readonly typeIdsBySimpleName: FactsLookup<ReadonlySet<string>>;
  readonly methodIdsByOwnerAndName: FactsLookup<ReadonlySet<string>>;
  files(paths: readonly string[]): JavaFileBundle[];
  readRangeFacts(path: string): JavaReadRangeFacts | undefined;
  file(path: string): JavaFileFacts | undefined;
  methodsOfOwner(typeId: string): JavaMethodFacts[];
  /** methodsOfOwner(typeId) named `name`, in order, when a reader can skip the rest. */
  methodsNamed?(typeId: string, name: string): JavaMethodFacts[];
  typesByFqn(fqn: string): JavaTypeFacts[];
  declarationLocation(typeId: string): DeclarationLocation | undefined;
  implementers(typeId: string, limit?: number): JavaTypeFacts[];
  callers(methodId: string, limit?: number): IndexedReference[];
  callees(methodId: string, limit?: number): IndexedReference[];
  typeReferencers(typeId: string, kinds: ReadonlySet<StaticEdgeKind>, limit?: number): IndexedReference[];
  methodsWithParameterTypes(typeIds: readonly string[], limit?: number): string[];
  anchor(path: string, line: number, col: number): AnchorFacts | undefined;
  typeLookup(typeText: string, scopeFile?: string): JavaTypeLookupResult;
  myBatisResource(path: string): MyBatisMapperResourceFacts | undefined;
  myBatisResourceForNamespace(ns: string): MyBatisMapperResourceFacts | undefined;
  myBatisStatement(qid: string): MyBatisMapperResourceFacts["statements"][number] | undefined;
  repositoryFactMarkers(importPrefixes: readonly string[], annotationPrefixes: readonly string[]): {
    importPrefixFound: boolean;
    annotationPrefixFound: boolean;
  };
  implementersOfAny(typeIds: readonly string[]): string[];
  typesBySimpleNameOrFqn(simple: string, fqn: string): JavaTypeFacts[];
};

export type FactsIter = {
  iterTypes(): IterableIterator<JavaTypeFacts>;
  iterFields(): IterableIterator<JavaFieldFacts>;
  iterMethods(): IterableIterator<JavaMethodFacts>;
  iterEdges(): IterableIterator<StaticEdge>;
  iterFiles(): IterableIterator<JavaFileFacts>;
};
