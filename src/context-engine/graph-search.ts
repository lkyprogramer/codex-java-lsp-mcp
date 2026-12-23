// input: Knowledge graph, compiled intent, budgets, and an anchor file.
// output: Evidence-bundle candidates with proving paths, unresolved obligations, and metrics.
// pos: N3-02. One RPC path; no provider pipeline. Planner selection stays N4.
import type { EdgeKind } from "../java-knowledge/edge-kinds.js";
import type { GraphEdge, GraphNode } from "../java-knowledge/schema.js";
import type { GraphReader } from "../java-knowledge/graph-reader.js";
import type { CompiledIntent } from "./intent-compiler.js";
import type { Obligation } from "./obligations.js";
import { pathCost } from "./path-cost.js";

export type GraphSearchBudgets = {
  maxHops: number;
  maxExpansions: number;
  tokenBudget: number;
};

export type EvidenceBundleCandidate = {
  path: string;
  hops: number;
  estimatedTokens: number;
  provingPath: Array<{ kind: EdgeKind; fromId: string; toId: string }>;
  closedObligations: string[];
};

export type GraphSearchResult = {
  resolvedIntent: CompiledIntent["resolvedIntent"];
  coverage: "COMPLETE" | "PARTIAL";
  bundles: EvidenceBundleCandidate[];
  unresolved: Array<{ id: string; role: string }>;
  metrics: { expansions: number; hops: number; estimatedTokens: number };
};

const NON_BUNDLE_PATH_KINDS = new Set(["REPOSITORY", "MODULE", "SOURCE_ROOT", "PARAMETER", "LOCAL", "STATEMENT", "CONFIG_KEY"]);
const PERSISTENCE_EDGE = /MYBATIS_|JPA_|REPOSITORY_MANAGES_ENTITY|SQL_TOUCHES_TABLE/;

function isPersistenceKind(kind: EdgeKind): boolean {
  return PERSISTENCE_EDGE.test(kind);
}

function annotatePersistenceProof(graph: GraphReader, bundles: Map<string, EvidenceBundleCandidate>): void {
  for (const bundle of bundles.values()) {
    if (bundle.provingPath.some(step => isPersistenceKind(step.kind))) continue;
    for (const node of graph.nodesByPath(bundle.path)) {
      const hit = [...graph.successors(node.id), ...graph.predecessors(node.id)].find(edge => isPersistenceKind(edge.kind));
      if (!hit) continue;
      bundle.provingPath = [{ kind: hit.kind, fromId: hit.fromId, toId: hit.toId }, ...bundle.provingPath];
      break;
    }
  }
}

function upgradeBundle(
  existing: EvidenceBundleCandidate,
  hop: number,
  path: GraphEdge[],
  newlyClosed: readonly string[],
  nextClosed: readonly string[]
): void {
  existing.hops = Math.min(existing.hops, hop);
  const persist = path.some(item => isPersistenceKind(item.kind));
  const already = existing.provingPath.some(item => isPersistenceKind(item.kind));
  if (persist && !already) {
    existing.provingPath = path.map(item => ({ kind: item.kind, fromId: item.fromId, toId: item.toId }));
    existing.closedObligations = newlyClosed.length > 0 ? [...new Set(newlyClosed)] : [...nextClosed];
  }
}

function fileFromNode(node: GraphNode | undefined): string | undefined {
  if (!node || NON_BUNDLE_PATH_KINDS.has(node.kind)) return undefined;
  if (node.relativePath) return node.relativePath;
  if (node.kind === "FILE") return node.id;
  return undefined;
}

function modulePrefixOf(path: string | undefined): string | undefined {
  if (!path) return undefined;
  const slash = path.indexOf("/");
  return slash > 0 ? path.slice(0, slash) : undefined;
}

type Frame = { id: string; hop: number; cost: number; seq: number; path: GraphEdge[]; closed: string[] };

const EMPTY_IDS: readonly string[] = [];

function comesBefore(left: Frame, right: Frame): boolean {
  return left.cost < right.cost || (left.cost === right.cost && left.seq < right.seq);
}

class FrameMinHeap {
  private readonly items: Frame[] = [];

  get size(): number {
    return this.items.length;
  }

  push(frame: Frame): void {
    const items = this.items;
    let index = items.length;
    items.push(frame);
    while (index > 0) {
      const parentIndex = (index - 1) >> 1;
      const parent = items[parentIndex];
      if (!parent || !comesBefore(frame, parent)) break;
      items[index] = parent;
      index = parentIndex;
    }
    items[index] = frame;
  }

  pop(): Frame | undefined {
    const items = this.items;
    if (items.length === 0) return undefined;
    const top = items[0];
    const last = items.pop();
    if (items.length === 0 || !last) return top;
    let index = 0;
    const length = items.length;
    while (true) {
      const leftIndex = (index << 1) + 1;
      if (leftIndex >= length) break;
      const rightIndex = leftIndex + 1;
      let smallestIndex = leftIndex;
      let smallest = items[leftIndex];
      if (rightIndex < length) {
        const right = items[rightIndex];
        if (right && smallest && comesBefore(right, smallest)) {
          smallestIndex = rightIndex;
          smallest = right;
        }
      }
      if (!smallest || !comesBefore(smallest, last)) break;
      items[index] = smallest;
      index = smallestIndex;
    }
    items[index] = last;
    return top;
  }
}

function buildObligationsByKind(obligations: readonly Obligation[]): Map<EdgeKind, readonly string[]> {
  const byKind = new Map<EdgeKind, string[]>();
  for (const obligation of obligations) {
    for (const kind of new Set(obligation.edgeKinds)) {
      const ids = byKind.get(kind);
      if (ids) ids.push(obligation.id);
      else byKind.set(kind, [obligation.id]);
    }
  }
  return byKind;
}

const DEFAULT_BUDGETS: GraphSearchBudgets = { maxHops: 3, maxExpansions: 4096, tokenBudget: 12000 };

export function searchContextGraph(
  graph: GraphReader,
  startRelativePath: string,
  compiled: CompiledIntent,
  budgets: Partial<GraphSearchBudgets> = {},
  restrictToObligationKinds = false,
  startNodeIds?: readonly string[]
): GraphSearchResult {
  const maxHops = Math.min(8, Math.max(0, budgets.maxHops ?? DEFAULT_BUDGETS.maxHops));
  const maxExpansions = Math.min(2048, Math.max(1, budgets.maxExpansions ?? DEFAULT_BUDGETS.maxExpansions));
  const tokenBudget = Math.max(256, budgets.tokenBudget ?? DEFAULT_BUDGETS.tokenBudget);
  const pathNodes = graph.nodesByPath(startRelativePath).map(node => node.id);
  const startNode = graph.nodesById.get(startRelativePath);
  if (startNode && !pathNodes.includes(startNode.id)) pathNodes.push(startNode.id);
  const scoped = (startNodeIds ?? []).filter(id => graph.nodesById.has(id));
  const startNodes = scoped.length > 0 ? scoped : pathNodes;
  const bundles = new Map<string, EvidenceBundleCandidate>();
  const closed = new Set<string>();
  let expansions = 0;
  let deepest = 0;
  if (pathNodes.length > 0) {
    bundles.set(startRelativePath, {
      path: startRelativePath,
      hops: 0,
      estimatedTokens: 64,
      provingPath: [],
      closedObligations: compiled.obligations.filter(item => item.role === "anchor-method").map(item => item.id)
    });
    for (const id of compiled.obligations.filter(item => item.role === "anchor-method").map(item => item.id)) closed.add(id);
  }
  const allowedKinds = restrictToObligationKinds
    ? new Set(compiled.obligations.flatMap(item => item.edgeKinds))
    : undefined;
  const obligationsByKind = buildObligationsByKind(compiled.obligations);
  const frontier = new FrameMinHeap();
  let nextSeq = 0;
  if (maxHops > 0) {
    const initialClosed = [...closed];
    for (const id of startNodes) {
      frontier.push({ id, hop: 0, cost: 0, seq: nextSeq++, path: [], closed: initialClosed });
    }
  }
  const seen = new Set(startNodes);
  while (frontier.size > 0 && expansions < maxExpansions) {
    const current = frontier.pop();
    if (!current || current.hop >= maxHops) continue;
    const currentFile = fileFromNode(graph.nodesById.get(current.id));
    const currentModule = modulePrefixOf(currentFile);
    const neighbors = [...graph.successors(current.id), ...graph.predecessors(current.id)];
    for (const edge of neighbors) {
      if (expansions >= maxExpansions) break;
      if (allowedKinds && !allowedKinds.has(edge.kind)) continue;
      const nextId = edge.fromId === current.id ? edge.toId : edge.fromId;
      const nextNode = graph.nodesById.get(nextId);
      const nextFile = fileFromNode(nextNode);
      const hop = currentFile && nextFile && currentFile === nextFile ? current.hop : current.hop + 1;
      const existingBundle = nextFile ? bundles.get(nextFile) : undefined;
      if (seen.has(nextId)) {
        if (existingBundle) {
          const newlyClosed = obligationsByKind.get(edge.kind) ?? EMPTY_IDS;
          const nextClosed = newlyClosed.length === 0 ? current.closed : [...new Set([...current.closed, ...newlyClosed])];
          upgradeBundle(existingBundle, hop, [...current.path, edge], newlyClosed, nextClosed);
        }
        continue;
      }
      if (nextNode && NON_BUNDLE_PATH_KINDS.has(nextNode.kind)) {
        seen.add(nextId);
        continue;
      }
      seen.add(nextId);
      expansions += 1;
      deepest = Math.max(deepest, hop);
      const newlyClosed = obligationsByKind.get(edge.kind) ?? EMPTY_IDS;
      const nextClosed = newlyClosed.length === 0 ? current.closed : [...new Set([...current.closed, ...newlyClosed])];
      const nextPath = [...current.path, edge];
      for (const id of newlyClosed) closed.add(id);
      const cost = current.cost + pathCost({
        kind: edge.kind,
        hop,
        crossModule: currentModule !== modulePrefixOf(nextFile),
        closesObligation: newlyClosed.length > 0,
        lexicalMatch: false
      });
      if (existingBundle) {
        upgradeBundle(existingBundle, hop, nextPath, newlyClosed, nextClosed);
      } else if (nextFile) {
        bundles.set(nextFile, {
          path: nextFile,
          hops: hop,
          estimatedTokens: Math.min(400, 48 + nextPath.length * 24),
          provingPath: nextPath.map(item => ({ kind: item.kind, fromId: item.fromId, toId: item.toId })),
          closedObligations: newlyClosed.length > 0 ? [...new Set(newlyClosed)] : [...nextClosed]
        });
      }
      if (hop < maxHops) {
        frontier.push({ id: nextId, hop, cost, seq: nextSeq++, path: nextPath, closed: nextClosed });
      }
    }
  }
  annotatePersistenceProof(graph, bundles);
  const ordered = [...bundles.values()].sort((left, right) => left.hops - right.hops || left.path.localeCompare(right.path));
  const tokens = ordered.reduce((sum, bundle) => sum + bundle.estimatedTokens, 0);
  const capped = ordered;
  const unresolved = compiled.obligations.filter(item => !closed.has(item.id)).map(item => ({ id: item.id, role: item.role }));
  return {
    resolvedIntent: compiled.resolvedIntent,
    coverage: unresolved.length === 0 ? "COMPLETE" : "PARTIAL",
    bundles: capped,
    unresolved,
    metrics: { expansions, hops: deepest, estimatedTokens: tokens }
  };
}

export function navigateGraph(
  graph: GraphReader,
  startRelativePath: string,
  options: { direction?: "callers" | "callees"; closure?: "persistence" | "framework"; maxHops?: number }
): GraphSearchResult {
  const compiled: CompiledIntent = options.direction === "callers"
    ? { requested: "UPSTREAM_IMPACT", resolvedIntent: "UPSTREAM_IMPACT", obligations: [{ id: "O1", role: "direct-callers", edgeKinds: ["CALLED_BY"] }] }
    : options.direction === "callees"
      ? { requested: "DOWNSTREAM_BEHAVIOR", resolvedIntent: "DOWNSTREAM_BEHAVIOR", obligations: [{ id: "O1", role: "callees", edgeKinds: ["CALLS_EXACT", "CALLS_VIRTUAL", "DISPATCHES_TO", "CONSTRUCTS"] }] }
      : options.closure === "persistence"
        ? { requested: "PERSISTENCE_FLOW", resolvedIntent: "PERSISTENCE_FLOW", obligations: [{ id: "O1", role: "entity", edgeKinds: ["MYBATIS_METHOD_BINDS_STATEMENT", "MYBATIS_STATEMENT_USES_ENTITY", "REPOSITORY_MANAGES_ENTITY", "JPA_RELATION"] }] }
        : { requested: "FRAMEWORK_WIRING", resolvedIntent: "FRAMEWORK_WIRING", obligations: [{ id: "O1", role: "inject", edgeKinds: ["SPRING_INJECTS", "PUBLISHES_EVENT", "CONSUMES_EVENT", "SPRING_BEAN_BINDS_TO"] }] };
  const result = searchContextGraph(graph, startRelativePath, compiled, { maxHops: Math.min(2, options.maxHops ?? 2), maxExpansions: 64, tokenBudget: 2048 }, true);
  return { ...result, bundles: result.bundles.map(bundle => ({ ...bundle, provingPath: bundle.provingPath.slice(0, 6) })) };
}
