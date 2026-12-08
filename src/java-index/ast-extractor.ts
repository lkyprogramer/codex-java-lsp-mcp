import type { JavaParserBackend, JavaSyntaxNode, JavaSyntaxTree } from "./java-parser-backend.js";
import type {
  JavaFieldFacts,
  JavaFileFacts,
  JavaImportFact,
  JavaLeadingComment,
  JavaMethodFacts,
  JavaParseState,
  JavaSourceSet,
  JavaTypeFacts,
  JavaTypeKind,
  JavaTypeParameterFact,
  JavaTypeRef
} from "./index-types.js";
import { javaFieldId, javaFileId, javaMethodId, javaTypeId } from "./stable-id.js";

import { collectCallSites } from "./ast-call-sites.js";
import {
  buildParameter, buildTypeRef, countDimensions, extractAnnotations, findChildOfType,
  parameterTypeNode, rangeOf, simpleNameOf, textOf, TYPE_DECL_TYPES, unknownTypeRef, type EnclosingFrame
} from "./ast-fact-syntax.js";

export type ExtractJavaInput = {
  repoRoot: string;
  absolutePath: string;
  relativePath: string;
  sourceRoot: string;
  module: string;
  sourceSet: JavaSourceSet;
  content: string;
  size: number;
  contentHash: string;
  generation: number;
};

export type ExtractedJavaFile = {
  file: JavaFileFacts;
  types: JavaTypeFacts[];
  fields: JavaFieldFacts[];
  methods: JavaMethodFacts[];
};

const METHOD_DECL_TYPES = new Set(["method_declaration", "constructor_declaration", "compact_constructor_declaration"]);

type ExtractContext = {
  input: ExtractJavaInput;
  source: string;
  packageName: string;
  imports: JavaImportFact[];
  topLevelTypeIds: string[];
  allTypeIds: string[];
  types: JavaTypeFacts[];
  fields: JavaFieldFacts[];
  methods: JavaMethodFacts[];
  enclosing: EnclosingFrame[];
};

export function extractJavaFile(input: ExtractJavaInput, backend: JavaParserBackend): ExtractedJavaFile {
  const tree = backend.parse(input.content);
  return extractFromParsedTree(input, tree);
}

export function extractFromParsedTree(input: ExtractJavaInput, tree: JavaSyntaxTree): ExtractedJavaFile {
  const context: ExtractContext = {
    input,
    source: input.content,
    packageName: "",
    imports: [],
    topLevelTypeIds: [],
    allTypeIds: [],
    types: [],
    fields: [],
    methods: [],
    enclosing: []
  };

  const root = tree.rootNode;
  for (const child of root.namedChildren) visitCompilationUnit(child, context);
  // Direct comments (JavaDoc, //, /* */) are discovery clues: they are bound
  // to the nearest declaration below them, never the other way around - a
  // comment may hint, program facts stay authoritative.
  attachLeadingComments(root, context.source, context.types, context.methods);

  // countErrorNodes should already catch every ERROR/MISSING node, but a
  // non-COMPLETE parse must never persist parseErrorCount: 0 - that would be
  // an incoherent fact if some other tree-sitter recovery mechanism sets
  // hasError without producing either node kind.
  const errorCount = Math.max(countErrorNodes(root), root.hasError ? 1 : 0);
  const parseState: JavaParseState = !root.hasError
    ? "COMPLETE"
    : context.topLevelTypeIds.length > 0
      ? "RECOVERED"
      : "FAILED";

  const file: JavaFileFacts = {
    fileId: javaFileId(input.relativePath),
    relativePath: input.relativePath,
    sourceRoot: input.sourceRoot,
    module: input.module,
    sourceSet: input.sourceSet,
    packageName: context.packageName,
    imports: context.imports,
    topLevelTypeIds: context.topLevelTypeIds,
    allTypeIds: context.allTypeIds,
    contentHash: input.contentHash,
    size: input.size,
    parseState,
    parseErrorCount: errorCount,
    generation: input.generation
  };

  return { file, types: context.types, fields: context.fields, methods: context.methods };
}

/** Pre-order, children left to right, with an explicit stack: a malformed file's ERROR nesting is unbounded (see collectCallSites). */
function visitCompilationUnit(root: JavaSyntaxNode, context: ExtractContext): void {
  const stack = [root];
  while (stack.length > 0) {
    const node = stack.pop()!;
    switch (node.type) {
      case "package_declaration": {
        const nameNode = node.namedChildren[0];
        if (nameNode) context.packageName = textOf(nameNode, context.source);
        continue;
      }
      case "import_declaration":
        context.imports.push(buildImport(node, context.source));
        continue;
      case "class_declaration":
      case "interface_declaration":
      case "record_declaration":
      case "enum_declaration":
      case "annotation_type_declaration": {
        const typeFacts = extractType(node, context, false);
        context.topLevelTypeIds.push(typeFacts.typeId);
        continue;
      }
      default: {
        const children = node.namedChildren;
        for (let index = children.length - 1; index >= 0; index -= 1) stack.push(children[index]!);
      }
    }
  }
}

function extractType(node: JavaSyntaxNode, context: ExtractContext, isLocal: boolean): JavaTypeFacts {
  const modifiersNode = findChildOfType(node, "modifiers");
  const nameNode = node.childForFieldName("name");
  const simpleName = nameNode ? textOf(nameNode, context.source) : "";
  const range = rangeOf(node);
  const parent = context.enclosing[context.enclosing.length - 1];
  const fqn = isLocal || (parent !== undefined && parent.fqn === undefined)
    ? undefined
    : parent?.fqn
      ? `${parent.fqn}$${simpleName}`
      : `${context.packageName}.${simpleName}`;

  const typeId = javaTypeId({ fqn, relativePath: context.input.relativePath, range });
  const typeParametersNode = node.childForFieldName("type_parameters");
  const interfacesNode = node.childForFieldName("interfaces");
  const permitsNode = node.childForFieldName("permits");
  const bodyNode = node.childForFieldName("body");

  const fieldIds: string[] = [];
  const methodIds: string[] = [];

  const typeFacts: JavaTypeFacts = {
    typeId,
    ...(fqn !== undefined ? { fqn } : {}),
    simpleName,
    kind: typeKindOf(node.type),
    fileId: javaFileId(context.input.relativePath),
    ...(parent ? { enclosingTypeId: parent.typeId } : {}),
    range,
    ...(nameNode ? { nameRange: rangeOf(nameNode) } : {}),
    modifiers: extractModifiers(modifiersNode),
    annotations: extractAnnotations(modifiersNode, context.source),
    typeParameters: typeParametersNode
      ? typeParametersNode.namedChildren.map(p => buildTypeParameter(p, context.source))
      : [],
    extends: extractExtends(node, context.source),
    implements: extractInterfaceList(interfacesNode, context.source),
    permits: extractInterfaceList(permitsNode, context.source),
    fieldIds,
    methodIds,
    confidence: node.hasError ? 0.5 : 1
  };

  context.types.push(typeFacts);
  context.allTypeIds.push(typeId);
  context.enclosing.push({ typeId, simpleName, fqn });

  if (bodyNode) {
    const memberNodes = bodyNode.namedChildren;
    // Pass 1: fields first, so pass 2's methods can see every sibling field
    // regardless of source order (Java allows a method to reference a field
    // declared later in the same type).
    for (const member of memberNodes) {
      if (member.type === "field_declaration") {
        for (const field of buildFields(member, context, typeId)) {
          context.fields.push(field);
          fieldIds.push(field.fieldId);
        }
      }
    }
    if (node.type === "record_declaration") {
      for (const field of buildRecordComponentFields(node, context, typeId)) {
        context.fields.push(field);
        fieldIds.push(field.fieldId);
      }
    }
    // Pass 2: methods/constructors (call sites can now resolve sibling
    // field receivers) and nested member types.
    for (const member of memberNodes) {
      if (METHOD_DECL_TYPES.has(member.type)) {
        const method = buildMethod(member, context, typeId, node.childForFieldName("parameters"));
        context.methods.push(method);
        methodIds.push(method.methodId);
        visitLocalTypeDeclarations(member, context);
      } else if (TYPE_DECL_TYPES.has(member.type)) {
        extractType(member, context, false);
      } else if (member.type === "enum_body_declarations") {
        for (const enumMember of member.namedChildren) {
          if (METHOD_DECL_TYPES.has(enumMember.type)) {
            const method = buildMethod(enumMember, context, typeId);
            context.methods.push(method);
            methodIds.push(method.methodId);
            visitLocalTypeDeclarations(enumMember, context);
          } else if (TYPE_DECL_TYPES.has(enumMember.type)) {
            extractType(enumMember, context, false);
          } else {
            visitLocalTypeDeclarations(enumMember, context);
          }
        }
      } else {
        visitLocalTypeDeclarations(member, context);
      }
    }
  }

  context.enclosing.pop();
  return typeFacts;
}

// Stop at each declaration: extractType owns its nested members and methods.
// Method and initializer blocks may contain real local declarations; these
// retain position-based identities rather than inventing a package FQN.
/** Pre-order, children left to right, with an explicit stack (see collectCallSites: a body's depth is unbounded). */
function visitLocalTypeDeclarations(root: JavaSyntaxNode, context: ExtractContext): void {
  const stack = [root];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (TYPE_DECL_TYPES.has(node.type)) {
      extractType(node, context, true);
      continue;
    }
    const children = node.namedChildren;
    for (let index = children.length - 1; index >= 0; index -= 1) stack.push(children[index]!);
  }
}

function typeKindOf(nodeType: string): JavaTypeKind {
  switch (nodeType) {
    case "interface_declaration":
      return "interface";
    case "record_declaration":
      return "record";
    case "enum_declaration":
      return "enum";
    case "annotation_type_declaration":
      return "annotation";
    default:
      return "class";
  }
}

function extractExtends(node: JavaSyntaxNode, source: string): JavaTypeRef[] {
  const superclassNode = node.childForFieldName("superclass");
  if (superclassNode) {
    const typeNode = superclassNode.namedChildren[0];
    return typeNode ? [buildTypeRef(typeNode, source)] : [];
  }
  // interface_declaration's "extends B, C" clause is a positional
  // extends_interfaces node (not a field), distinct from superclass/interfaces.
  const extendsInterfacesNode = findChildOfType(node, "extends_interfaces");
  if (extendsInterfacesNode) {
    const typeListNode = findChildOfType(extendsInterfacesNode, "type_list") ?? extendsInterfacesNode;
    return typeListNode.namedChildren.map(t => buildTypeRef(t, source));
  }
  return [];
}

function extractInterfaceList(wrapperNode: JavaSyntaxNode | undefined | null, source: string): JavaTypeRef[] {
  if (!wrapperNode) return [];
  const typeListNode = findChildOfType(wrapperNode, "type_list") ?? wrapperNode;
  return typeListNode.namedChildren.map(t => buildTypeRef(t, source));
}

function buildImport(node: JavaSyntaxNode, source: string): JavaImportFact {
  const isStatic = node.children.some(c => c.type === "static");
  const wildcard = node.namedChildren.some(c => c.type === "asterisk");
  const pathNode = node.namedChildren.find(c => c.type === "scoped_identifier" || c.type === "identifier");
  return {
    qualifiedName: pathNode ? textOf(pathNode, source) : "",
    wildcard,
    static: isStatic,
    range: rangeOf(node)
  };
}

function buildFields(node: JavaSyntaxNode, context: ExtractContext, ownerTypeId: string): JavaFieldFacts[] {
  const modifiersNode = findChildOfType(node, "modifiers");
  const typeNode = node.childForFieldName("type");
  const baseType = typeNode ? buildTypeRef(typeNode, context.source) : unknownTypeRef(rangeOf(node));
  const modifiers = extractModifiers(modifiersNode);
  const annotations = extractAnnotations(modifiersNode, context.source);
  const range = rangeOf(node);

  return node.namedChildren
    .filter(c => c.type === "variable_declarator")
    .map(decl => {
      const nameNode = decl.childForFieldName("name") ?? decl.namedChildren[0];
      const name = nameNode ? textOf(nameNode, context.source) : "";
      const dimsNode = decl.childForFieldName("dimensions");
      const extraDepth = dimsNode ? countDimensions(dimsNode) : 0;
      const type: JavaTypeRef = extraDepth > 0
        ? { ...baseType, arrayDepth: baseType.arrayDepth + extraDepth }
        : baseType;
      return {
        fieldId: javaFieldId(ownerTypeId, name),
        ownerTypeId,
        name,
        type,
        modifiers,
        annotations,
        range
      };
    });
}

function buildRecordComponentFields(
  recordNode: JavaSyntaxNode,
  context: ExtractContext,
  ownerTypeId: string
): JavaFieldFacts[] {
  const paramsNode = recordNode.childForFieldName("parameters");
  if (!paramsNode) return [];
  return paramsNode.namedChildren
    .filter(p => p.type === "formal_parameter")
    .map(param => {
      const typeNode = param.childForFieldName("type");
      const nameNode = param.childForFieldName("name");
      const name = nameNode ? textOf(nameNode, context.source) : "";
      const type = typeNode ? buildTypeRef(typeNode, context.source) : unknownTypeRef(rangeOf(param));
      return {
        fieldId: javaFieldId(ownerTypeId, name),
        ownerTypeId,
        name,
        type,
        modifiers: ["private", "final"],
        annotations: [],
        range: rangeOf(param)
      };
    });
}

function buildMethod(
  node: JavaSyntaxNode,
  context: ExtractContext,
  ownerTypeId: string,
  recordParameters?: JavaSyntaxNode | null
): JavaMethodFacts {
  const isCompactConstructor = node.type === "compact_constructor_declaration";
  const isConstructor = node.type === "constructor_declaration" || isCompactConstructor;
  const modifiersNode = findChildOfType(node, "modifiers");
  const nameNode = node.childForFieldName("name");
  const name = nameNode ? textOf(nameNode, context.source) : "<init>";
  const typeParametersNode = node.childForFieldName("type_parameters");
  const typeNode = node.childForFieldName("type");
  // A compact constructor implicitly declares the canonical record parameters.
  const parametersNode = isCompactConstructor ? recordParameters : node.childForFieldName("parameters");
  const throwsNode = findChildOfType(node, "throws");
  const bodyNode = node.childForFieldName("body");

  const parameterNodes = parametersNode
    ? parametersNode.namedChildren
        .filter(p => p.type === "formal_parameter" || p.type === "spread_parameter")
    : [];
  const parameters = parameterNodes.map(p => buildParameter(p, context.source));
  const varargs = parameters.length > 0 && parameters[parameters.length - 1]!.varargs;
  const signatureKey = erasedSignatureKey({
    name: isConstructor ? "<init>" : name,
    parameterTypeTexts: parameters.map((p, index) => erasedTypeText(p.type, parameterNodes[index]!, context.source)),
    varargs
  });
  const methodId = javaMethodId(ownerTypeId, signatureKey);
  const returnType = !isConstructor && typeNode && typeNode.type !== "void_type"
    ? buildTypeRef(typeNode, context.source)
    : undefined;

  const { callSites, localTypes } = bodyNode
    ? collectCallSites(bodyNode, context, ownerTypeId, parameters)
    : { callSites: [], localTypes: [] };

  return {
    methodId,
    ownerTypeId,
    name,
    constructor: isConstructor,
    signatureKey,
    range: rangeOf(node),
    ...(nameNode ? { nameRange: rangeOf(nameNode) } : {}),
    ...(bodyNode ? { bodyRange: rangeOf(bodyNode) } : {}),
    modifiers: extractModifiers(modifiersNode),
    annotations: extractAnnotations(modifiersNode, context.source),
    typeParameters: typeParametersNode
      ? typeParametersNode.namedChildren.map(p => buildTypeParameter(p, context.source))
      : [],
    ...(returnType ? { returnType } : {}),
    parameters,
    throws: throwsNode ? throwsNode.namedChildren.map(t => buildTypeRef(t, context.source)) : [],
    callSites,
    localTypes
  };
}

function erasedTypeText(type: JavaTypeRef, parameterNode: JavaSyntaxNode, source: string): string {
  let elementNode = parameterTypeNode(parameterNode);
  while (elementNode?.type === "array_type") elementNode = elementNode.childForFieldName("element") ?? undefined;
  const base = (elementNode ? textOf(elementNode, source) : type.text).split("<")[0]!.trim();
  return `${base}${"[]".repeat(type.arrayDepth)}`;
}

function erasedSignatureKey(input: { name: string; parameterTypeTexts: string[]; varargs: boolean }): string {
  return `${input.name}(${input.parameterTypeTexts.join(",")})`;
}

function buildTypeParameter(node: JavaSyntaxNode, source: string): JavaTypeParameterFact {
  const nameNode = node.namedChildren[0];
  const name = nameNode ? textOf(nameNode, source) : textOf(node, source);
  const boundNode = findChildOfType(node, "type_bound");
  const bounds = boundNode ? boundNode.namedChildren.map(b => buildTypeRef(b, source)) : [];
  return { name, bounds, range: rangeOf(node) };
}

function countErrorNodes(root: JavaSyntaxNode): number {
  // Iterative for the same reason as collectCallSites. A node without hasError has no ERROR or MISSING
  // descendant (a MISSING node itself reports false), so most files skip the walk below the root.
  let total = 0;
  const stack = [root];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (node.type === "ERROR" || node.isMissing) total += 1;
    if (node.hasError) for (const child of node.children) stack.push(child);
  }
  return total;
}

function extractModifiers(modifiersNode: JavaSyntaxNode | undefined): string[] {
  if (!modifiersNode) return [];
  return modifiersNode.children.filter(c => !c.isNamed).map(c => c.type);
}

const COMMENT_NODE_TYPES = new Set(["comment", "line_comment", "block_comment", "documentation_comment"]);
const LEADING_COMMENT_GAP_LINES = 3;
const LEADING_COMMENT_MAX = 4;

type CollectedComment = { text: string; startLine: number; endLine: number };

function collectComments(root: JavaSyntaxNode, source: string, out: CollectedComment[]): void {
  for (const node of root.descendantsOfType([...COMMENT_NODE_TYPES])) {
    const text = stripCommentMarkers(textOf(node, source));
    if (text.length > 0) {
      out.push({ text, startLine: node.startPosition.row + 1, endLine: node.endPosition.row + 1 });
    }
  }
}

function attachLeadingComments(
  root: JavaSyntaxNode,
  source: string,
  types: JavaTypeFacts[],
  methods: JavaMethodFacts[]
): void {
  const comments: CollectedComment[] = [];
  collectComments(root, source, comments);
  if (comments.length === 0) return;
  const decls = [
    ...types.map(type => ({ start: type.range.start.line, end: type.range.end.line, target: type })),
    ...methods.map(method => ({ start: method.range.start.line, end: method.range.end.line, target: method }))
  ];
  const assign = (decl: { start: number; end: number; target: { leadingComments?: JavaLeadingComment[] } }): void => {
    const startLine = decl.start;
    // A comment inside the body of a *sibling* declaration (one the target
    // does not live inside, such as the previous method) belongs to that
    // declaration and must not become the next declaration's leading comment;
    // enclosing types are ancestors and never block a direct comment.
    const leads = comments
      .filter(comment => comment.endLine <= startLine - 1 && comment.endLine >= startLine - LEADING_COMMENT_GAP_LINES)
      .filter(comment => !decls.some(other =>
        other !== decl &&
        !(startLine > other.start && startLine <= other.end) &&
        comment.startLine >= other.start &&
        comment.endLine <= other.end
      ))
      .sort((a, b) => a.startLine - b.startLine)
      .slice(-LEADING_COMMENT_MAX);
    if (leads.length > 0) decl.target.leadingComments = leads;
  };
  for (const decl of decls) assign(decl);
}

function stripCommentMarkers(text: string): string {
  const trimmed = text.trim();
  if (trimmed.startsWith("/*")) {
    const inner = trimmed.replace(/^\/\*+/, "").replace(/\*+\/$/, "");
    const joined = inner
      .split(/\r?\n/)
      .map(line => line.replace(/^\s*\*+\s?/, "").trim())
      .filter(Boolean)
      .join(" ");
    return joined || trimmed;
  }
  if (trimmed.startsWith("//")) return trimmed.replace(/^\/\/\s?/, "");
  return trimmed;
}
