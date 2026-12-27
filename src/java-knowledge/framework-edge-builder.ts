// input: JavaIndex types/fields/methods plus already-resolved ANNOTATED_WITH / call facts.
// output: Spring inject/bean/event knowledge-graph edges. Annotation set matches the existing Spring adapter.
// pos: N2a-02. Does not invent extra annotations. Multi-implementer injection binds the declared type only.
import type { JavaAnnotationFact, JavaFileBundle, JavaMethodFacts } from "../java-index/index-types.js";
import type { FactsReader } from "../java-index/facts-reader.js";
import { emitGraphEdge, type GraphSink } from "./graph-fragment.js";
import { resolveTypeRefKnowledgeId } from "./entity-id.js";

const AUTOWIRED = "org.springframework.beans.factory.annotation.Autowired";
const EVENT_LISTENER = "org.springframework.context.event.EventListener";
const BEAN = "org.springframework.context.annotation.Bean";
const PUBLISHER = "org.springframework.context.ApplicationEventPublisher";

function annotationNames(annotations: readonly JavaAnnotationFact[]): Set<string> {
  const names = new Set<string>();
  for (const annotation of annotations) {
    const raw = (annotation.qualifiedName ?? annotation.name).replace(/^@/, "");
    names.add(raw);
    const simple = raw.includes(".") ? raw.slice(raw.lastIndexOf(".") + 1) : raw;
    names.add(simple);
  }
  return names;
}

function hasName(annotations: readonly JavaAnnotationFact[], fqn: string): boolean {
  const names = annotationNames(annotations);
  const simple = fqn.slice(fqn.lastIndexOf(".") + 1);
  return names.has(fqn) || names.has(simple);
}

function injectingConstructor(methods: readonly JavaMethodFacts[]): JavaMethodFacts | undefined {
  const constructors = methods.filter(method => method.constructor);
  const autowired = constructors.filter(method => hasName(method.annotations, AUTOWIRED));
  if (autowired.length === 1) return autowired[0];
  if (constructors.length === 1) return constructors[0];
  return undefined;
}

export function addFrameworkEdges(
  graph: GraphSink,
  bundle: JavaFileBundle,
  store: FactsReader,
  generation: number,
  resolve: (javaIndexId: string) => string | undefined
): void {
  const ownerFile = bundle.file.relativePath;
  const methodsByType = new Map<string, JavaMethodFacts[]>();
  for (const method of bundle.methods) {
    const bucket = methodsByType.get(method.ownerTypeId) ?? [];
    bucket.push(method);
    methodsByType.set(method.ownerTypeId, bucket);
  }

  for (const type of bundle.types) {
    const typeId = resolve(type.typeId);
    if (!typeId) continue;
    const methods = methodsByType.get(type.typeId) ?? [];
    const constructor = injectingConstructor(methods);
    if (constructor) {
      const fromId = resolve(constructor.methodId) ?? typeId;
      for (const parameter of constructor.parameters) {
        const toId = resolveTypeRefKnowledgeId(parameter.type, store);
        if (toId) emitGraphEdge(graph, "SPRING_INJECTS", fromId, toId, generation, ownerFile);
      }
    }
    for (const field of bundle.fields) {
      if (field.ownerTypeId !== type.typeId) continue;
      if (!hasName(field.annotations, AUTOWIRED)) continue;
      const fieldId = resolve(field.fieldId);
      const toId = resolveTypeRefKnowledgeId(field.type, store);
      if (fieldId && toId) emitGraphEdge(graph, "SPRING_INJECTS", fieldId, toId, generation, ownerFile);
    }
    for (const method of methods) {
      const methodId = resolve(method.methodId);
      if (!methodId) continue;
      if (hasName(method.annotations, BEAN)) {
        const toId = resolveTypeRefKnowledgeId(method.returnType, store);
        if (toId) emitGraphEdge(graph, "SPRING_BEAN_BINDS_TO", methodId, toId, generation, ownerFile);
      }
      if (hasName(method.annotations, EVENT_LISTENER)) {
        const toId = resolveTypeRefKnowledgeId(method.parameters[0]?.type, store);
        if (toId) emitGraphEdge(graph, "CONSUMES_EVENT", methodId, toId, generation, ownerFile);
      }
      for (const call of method.callSites) {
        if (call.name !== "publishEvent" || call.arity !== 1) continue;
        const receiver = call.receiverDeclaredType;
        const receiverFqn = receiver?.resolution.state === "EXTERNAL"
          ? receiver.resolution.qualifiedName
          : receiver?.resolution.state === "RESOLVED_REPO"
            ? store.typesById.get(receiver.resolution.typeId)?.fqn
            : undefined;
        const isPublisher = receiverFqn === PUBLISHER || (receiver?.text.includes("ApplicationEventPublisher") ?? false);
        if (!isPublisher) continue;
        const eventId = resolveTypeRefKnowledgeId(call.argumentTypeHints[0], store);
        if (eventId) emitGraphEdge(graph, "PUBLISHES_EVENT", methodId, eventId, generation, ownerFile);
      }
    }
  }
}

export function isAutowiredAnnotation(annotations: readonly JavaAnnotationFact[]): boolean {
  return hasName(annotations, AUTOWIRED);
}
