import type { JavaCallSiteFact, JavaFieldFacts, JavaImportFact, JavaTypeRef } from "./index-types.js";
import type { JavaSyntaxNode } from "./java-parser-backend.js";
import {
  baseRef, buildParameter, buildTypeRef, countDimensions, findChildOfType, rangeOf,
  simpleNameOf, textOf, TYPE_DECL_TYPES, unknownTypeRef, type EnclosingFrame
} from "./ast-fact-syntax.js";

type CallContext = {
  source: string;
  imports: readonly JavaImportFact[];
  enclosing: readonly EnclosingFrame[];
  fields: readonly JavaFieldFacts[];
};

type BoundType = JavaTypeRef | null;
type Scope = {
  fields: ReadonlyMap<string, JavaTypeRef>;
  values: Map<string, BoundType>;
  patternNames: ReadonlySet<string> | undefined;
  previousBindings: Array<[name: string, previous: BoundType | undefined]>;
};
type CallWalkTask = JavaSyntaxNode | (() => void);

/**
 * Walks a method body with an explicit stack: an expression chain (a generated `a + b + ... + z` or
 * builder chain) is as deep as it is long, and a recursive walk would overflow the call stack at a
 * depth that depends on the thread's stack size, so the same file would index differently in a full
 * build (main thread) and an off-thread delta. The stack also schedules each binding's introduction
 * and restoration without copying the current scope or searching through enclosing blocks.
 */
export function collectCallSites(
  root: JavaSyntaxNode,
  context: CallContext,
  ownerTypeId: string,
  parameters: readonly { name: string; type: JavaTypeRef }[]
): { callSites: JavaCallSiteFact[]; localTypes: JavaTypeRef[] } {
  const fields = new Map<string, JavaTypeRef>();
  const values = new Map<string, BoundType>();
  const enclosingTypes = new Set(context.enclosing.map(frame => frame.typeId));
  for (const field of context.fields) {
    if (field.ownerTypeId === ownerTypeId) fields.set(field.name, field.type);
    else if (enclosingTypes.has(field.ownerTypeId)) values.set(field.name, null);
  }
  for (const [name, type] of fields) values.set(name, type);
  for (const parameter of parameters) values.set(parameter.name, parameter.type);
  const scope: Scope = {
    fields, values, patternNames: patternBindingNames(root, context.source), previousBindings: []
  };
  const callSites: JavaCallSiteFact[] = [];
  const localTypes: JavaTypeRef[] = [];

  const stack: CallWalkTask[] = [root];
  const then = (tasks: readonly CallWalkTask[]) => {
    for (let index = tasks.length - 1; index >= 0; index -= 1) {
      const task = tasks[index];
      if (task) stack.push(task);
    }
  };
  for (let task = stack.pop(); task !== undefined; task = stack.pop()) {
    if (typeof task === "function") { task(); continue; }
    collectCallSitesAt(task, context, scope, callSites, localTypes, then);
  }
  return { callSites, localTypes };
}

function collectCallSitesAt(
  node: JavaSyntaxNode,
  context: CallContext,
  scope: Scope,
  callSites: JavaCallSiteFact[],
  localTypes: JavaTypeRef[],
  then: (tasks: readonly CallWalkTask[]) => void
): void {
  // A local type's methods own their calls; do not attribute them to the
  // containing method while walking its body.
  if (TYPE_DECL_TYPES.has(node.type)) return;
  if (node.type === "local_variable_declaration") {
    then(localDeclarationTasks(node, context.source, scope, localTypes));
    return;
  }
  const scopedTasks = scopedCallTasks(node, scope, context.source);
  if (scopedTasks) {
    then(scopedTasks);
    return;
  }
  switch (node.type) {
    case "method_invocation": {
      const nameNode = node.childForFieldName("name");
      const objectNode = node.childForFieldName("object");
      const argsNode = node.childForFieldName("arguments");
      const argumentNodes = argsNode ? argumentNodesOf(argsNode) : [];
      const receiverDeclaredType = objectNode ? receiverTypeOf(objectNode, scope, context) : undefined;
      callSites.push({
        kind: "METHOD_INVOCATION",
        name: nameNode ? textOf(nameNode, context.source) : "",
        ...(objectNode ? { receiverText: textOf(objectNode, context.source) } : {}),
        ...(receiverDeclaredType ? { receiverDeclaredType } : {}),
        arity: argumentNodes.length,
        argumentTypeHints: argumentNodes.map(arg => argumentTypeHintOf(arg, scope, context)),
        range: rangeOf(node)
      });
      then(objectNode ? [objectNode, ...argumentNodes] : argumentNodes);
      return;
    }
    case "object_creation_expression": {
      const typeNode = node.childForFieldName("type");
      const argsNode = node.childForFieldName("arguments");
      const argumentNodes = argsNode ? argumentNodesOf(argsNode) : [];
      callSites.push({
        kind: "CONSTRUCTOR_INVOCATION",
        name: typeNode ? simpleNameOf(textOf(typeNode, context.source)) : "",
        arity: argumentNodes.length,
        argumentTypeHints: argumentNodes.map(arg => argumentTypeHintOf(arg, scope, context)),
        range: rangeOf(node)
      });
      then(argumentNodes);
      return;
    }
    case "method_reference": {
      const children = node.namedChildren;
      const objectNode = children[0];
      const nameNode = children[children.length - 1];
      const receiverDeclaredType = objectNode ? receiverTypeOf(objectNode, scope, context) : undefined;
      callSites.push({
        kind: "METHOD_REFERENCE",
        name: nameNode ? textOf(nameNode, context.source) : "",
        ...(objectNode ? { receiverText: textOf(objectNode, context.source) } : {}),
        ...(receiverDeclaredType ? { receiverDeclaredType } : {}),
        arity: 0,
        argumentTypeHints: [],
        range: rangeOf(node)
      });
      return;
    }
    default:
      then(node.namedChildren);
  }
}

function localDeclarationTasks(
  node: JavaSyntaxNode,
  source: string,
  scope: Scope,
  localTypes: JavaTypeRef[]
): CallWalkTask[] {
  const typeNode = node.childForFieldName("type");
  const type = typeNode ? buildTypeRef(typeNode, source) : undefined;
  if (type && !localTypes.some(existing => existing.text === type.text)) localTypes.push(type);
  const next: CallWalkTask[] = [];
  for (const decl of node.namedChildren) {
    if (decl.type !== "variable_declarator") continue;
    const nameNode = decl.childForFieldName("name");
    if (nameNode) next.push(() => bindValue(scope, textOf(nameNode, source), declaratorType(decl, type)));
    const value = decl.childForFieldName("value");
    if (value) next.push(value);
  }
  return next;
}

function bindValue(scope: Scope, name: string, type: BoundType): void {
  scope.previousBindings.push([name, scope.values.get(name)]);
  scope.values.set(name, type);
}

function restoreBindings(scope: Scope): () => void {
  const start = scope.previousBindings.length;
  return () => {
    for (const [name, previous] of scope.previousBindings.splice(start).reverse()) {
      if (previous === undefined) scope.values.delete(name);
      else scope.values.set(name, previous);
    }
  };
}

function declaratorType(node: JavaSyntaxNode, base: JavaTypeRef | undefined): BoundType {
  if (!base || base.text === "var") return null;
  const dimensions = node.childForFieldName("dimensions");
  return dimensions ? { ...base, arrayDepth: base.arrayDepth + countDimensions(dimensions) } : base;
}

function scopedCallTasks(node: JavaSyntaxNode, scope: Scope, source: string): CallWalkTask[] | undefined {
  switch (node.type) {
    case "block":
    case "for_statement":
    case "switch_block":
      return [...node.namedChildren, restoreBindings(scope)];
    case "enhanced_for_statement": {
      const name = node.childForFieldName("name");
      const type = node.childForFieldName("type");
      const value = node.childForFieldName("value");
      const body = node.childForFieldName("body");
      if (!name || !value || !body) return undefined;
      // The iteration variable is in scope only in the body, not in the iterable expression.
      return [value, () => bindValue(scope, textOf(name, source), declaratorType(node, type ? buildTypeRef(type, source) : undefined)),
        body, restoreBindings(scope)];
    }
    case "lambda_expression":
      return lambdaBodyTasks(node, scope, source);
    case "resource": {
      const name = node.childForFieldName("name");
      const type = node.childForFieldName("type");
      if (name) bindValue(scope, textOf(name, source), declaratorType(node, type ? buildTypeRef(type, source) : undefined));
      return [...node.namedChildren];
    }
    case "catch_clause": {
      const parameter = findChildOfType(node, "catch_formal_parameter");
      const name = parameter?.childForFieldName("name");
      const body = node.childForFieldName("body");
      if (!parameter || !name || !body) return undefined;
      const restore = restoreBindings(scope);
      const alternatives = findChildOfType(parameter, "catch_type")?.namedChildren
        .filter(part => part.type !== "line_comment" && part.type !== "block_comment");
      const type = alternatives?.length === 1 ? alternatives[0] : undefined;
      // A multi-catch variable has an inferred common type beyond this syntax walk.
      bindValue(scope, textOf(name, source), type ? buildTypeRef(type, source) : null);
      return [body, restore];
    }
    case "try_with_resources_statement": {
      const resources = node.childForFieldName("resources");
      const body = node.childForFieldName("body");
      if (!resources || !body) return undefined;
      const handlers = node.namedChildren.filter(child => child.type === "catch_clause" || child.type === "finally_clause");
      return [resources, body, restoreBindings(scope), ...handlers];
    }
    default:
      return undefined;
  }
}

function lambdaBodyTasks(node: JavaSyntaxNode, scope: Scope, source: string): CallWalkTask[] | undefined {
  const parameters = node.childForFieldName("parameters");
  const body = node.childForFieldName("body");
  if (!parameters || !body) return undefined;
  const restore = restoreBindings(scope);
  for (const parameter of parameters.type === "identifier" ? [parameters] : parameters.namedChildren) {
    if (parameter.type === "identifier") bindValue(scope, textOf(parameter, source), null);
    if (parameter.type === "formal_parameter" || parameter.type === "spread_parameter") {
      const binding = buildParameter(parameter, source);
      bindValue(scope, binding.name, binding.type.text === "var" ? null : binding.type);
    }
  }
  return [body, restore];
}

function patternBindingNames(root: JavaSyntaxNode, source: string): ReadonlySet<string> | undefined {
  // Avoid the extra tree query on ordinary bodies. A whole-body set makes no
  // flow-scope claims, including in guards or after branches that return.
  if (!/\b(?:instanceof|case)\b/.test(textOf(root, source))) return undefined;
  const nodes = root.descendantsOfType([
    "instanceof_expression", "type_pattern", "record_pattern_component", "class_body", ...TYPE_DECL_TYPES
  ]);
  const names = new Set<string>();
  let nestedTypeEnd = 0;
  for (const node of nodes) {
    // Native descendants arrive in source order. Nested type bodies own their own bindings.
    if (node.startIndex < nestedTypeEnd) continue;
    if (TYPE_DECL_TYPES.has(node.type) || node.type === "class_body") {
      nestedTypeEnd = node.endIndex;
      continue;
    }
    const name = node.type === "instanceof_expression"
      ? node.childForFieldName("name")
      : findChildOfType(node, "identifier");
    if (name) names.add(textOf(name, source));
  }
  return names;
}

function valueTypeOf(node: JavaSyntaxNode, scope: Scope, source: string): BoundType | undefined {
  if (node.type === "identifier") {
    const name = textOf(node, source);
    // A pattern can shadow a field or type qualifier. Until its flow scope is
    // known, do not fall back to either binding for a bare use of that name.
    return scope.patternNames?.has(name) ? null : scope.values.get(name);
  }
  if (node.type === "field_access") {
    const object = node.childForFieldName("object");
    const field = node.childForFieldName("field");
    if (object?.type === "this" && field) return scope.fields.get(textOf(field, source));
  }
  return undefined;
}

function receiverTypeOf(node: JavaSyntaxNode, scope: Scope, context: CallContext): JavaTypeRef | undefined {
  const valueType = valueTypeOf(node, scope, context.source);
  if (valueType !== undefined || node.type !== "identifier") return valueType ?? undefined;
  const name = textOf(node, context.source);
  const enclosingType = context.enclosing.find(frame => frame.simpleName === name);
  if (enclosingType?.fqn) return baseRef(enclosingType.fqn, name, [], 0, rangeOf(node));
  // An unshadowed explicit import is evidence for a static type receiver. Other unknown
  // identifiers, including possible wildcard imports, remain unresolved here.
  const explicitImports = new Set(context.imports
    .filter(imported => !imported.static && !imported.wildcard)
    .filter(imported => imported.qualifiedName.slice(imported.qualifiedName.lastIndexOf(".") + 1) === name)
    .map(imported => imported.qualifiedName));
  return explicitImports.size === 1 ? buildTypeRef(node, context.source) : undefined;
}

// tree-sitter-java counts comments as named children of an argument_list, so
// a raw `namedChildren` read shifts every argument after a leading/interior
// comment out of position - both `arity` and argumentTypeHints' positional
// alignment need this filtered view, not just one of them.
function argumentNodesOf(argsNode: JavaSyntaxNode): JavaSyntaxNode[] {
  return argsNode.namedChildren.filter(n => n.type !== "line_comment" && n.type !== "block_comment");
}

// A string literal always has the JDK type, even in a scope declaring its own String.
// Other expressions without an explicit construction or a local binding remain unknown.
function argumentTypeHintOf(node: JavaSyntaxNode, scope: Scope, context: CallContext): JavaTypeRef {
  if (node.type === "string_literal") return baseRef("java.lang.String", "String", [], 0, rangeOf(node));
  if (node.type === "object_creation_expression") {
    const typeNode = node.childForFieldName("type");
    return typeNode ? buildTypeRef(typeNode, context.source) : unknownTypeRef(rangeOf(node));
  }
  return valueTypeOf(node, scope, context.source) ?? unknownTypeRef(rangeOf(node));
}
