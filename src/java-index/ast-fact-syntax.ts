import type { SourceRange } from "../runtime/source-range.js";
import type { JavaAnnotationFact, JavaTypeRef } from "./index-types.js";
import type { JavaSyntaxNode } from "./java-parser-backend.js";

export const TYPE_DECL_TYPES = new Set([
  "class_declaration",
  "interface_declaration",
  "record_declaration",
  "enum_declaration",
  "annotation_type_declaration"
]);

export type EnclosingFrame = { typeId: string; simpleName: string; fqn?: string };

export function buildParameter(
  node: JavaSyntaxNode,
  source: string
): { name: string; type: JavaTypeRef; varargs: boolean; annotations: JavaAnnotationFact[]; range: SourceRange } {
  const modifiersNode = findChildOfType(node, "modifiers");
  const annotations = extractAnnotations(modifiersNode, source);
  const typeNode = parameterTypeNode(node);
  if (node.type === "spread_parameter") {
    const declaratorNode = findChildOfType(node, "variable_declarator");
    const nameNode = declaratorNode?.childForFieldName("name") ?? declaratorNode?.namedChildren[0];
    const name = nameNode ? textOf(nameNode, source) : "";
    const elementType = typeNode ? buildTypeRef(typeNode, source) : unknownTypeRef(rangeOf(node));
    return {
      name,
      type: { ...elementType, arrayDepth: elementType.arrayDepth + 1 },
      varargs: true,
      annotations,
      range: rangeOf(node)
    };
  }
  const nameNode = node.childForFieldName("name");
  const name = nameNode ? textOf(nameNode, source) : "";
  const baseType = typeNode ? buildTypeRef(typeNode, source) : unknownTypeRef(rangeOf(node));
  const dimensionsNode = node.childForFieldName("dimensions");
  const extraDepth = dimensionsNode ? countDimensions(dimensionsNode) : 0;
  const type = extraDepth > 0 ? { ...baseType, arrayDepth: baseType.arrayDepth + extraDepth } : baseType;
  return { name, type, varargs: false, annotations, range: rangeOf(node) };
}

export function parameterTypeNode(node: JavaSyntaxNode): JavaSyntaxNode | undefined {
  if (node.type !== "spread_parameter") return node.childForFieldName("type") ?? undefined;
  // The spread type has no grammar field; it precedes the ellipsis and declarator.
  return node.namedChildren.find(child =>
    child.type !== "modifiers" && child.type !== "line_comment" && child.type !== "block_comment"
  );
}

export function buildTypeRef(node: JavaSyntaxNode, source: string): JavaTypeRef {
  switch (node.type) {
    case "type_identifier":
    case "identifier": {
      const text = textOf(node, source);
      return baseRef(text, text, [], 0, rangeOf(node));
    }
    case "scoped_type_identifier": {
      const text = textOf(node, source);
      return baseRef(text, simpleNameOf(text), [], 0, rangeOf(node));
    }
    case "generic_type": {
      const [baseNode, argsNode] = node.namedChildren;
      if (!baseNode) {
        const text = textOf(node, source);
        return baseRef(text, simpleNameOf(text), [], 0, rangeOf(node));
      }
      const base = buildTypeRef(baseNode, source);
      const typeArguments = argsNode
        ? argsNode.namedChildren.map(child => buildTypeRef(child, source))
        : [];
      return { ...base, text: textOf(node, source), typeArguments, range: rangeOf(node) };
    }
    case "array_type": {
      const elementNode = node.childForFieldName("element");
      const dimensionsNode = node.childForFieldName("dimensions");
      const element = elementNode
        ? buildTypeRef(elementNode, source)
        : baseRef(textOf(node, source), textOf(node, source), [], 0, rangeOf(node));
      const extraDepth = dimensionsNode ? countDimensions(dimensionsNode) : 1;
      return {
        ...element,
        text: textOf(node, source),
        arrayDepth: element.arrayDepth + extraDepth,
        range: rangeOf(node)
      };
    }
    case "wildcard": {
      const boundNode = node.namedChildren[0];
      const hasSuper = node.children.some(c => c.type === "super");
      const hasExtends = node.children.some(c => c.type === "extends");
      const base = boundNode ? buildTypeRef(boundNode, source) : baseRef("?", "?", [], 0, rangeOf(node));
      return {
        ...base,
        text: textOf(node, source),
        wildcard: hasSuper ? "super" : hasExtends ? "extends" : "unbounded",
        range: rangeOf(node)
      };
    }
    case "integral_type":
    case "floating_point_type":
    case "boolean_type": {
      const text = textOf(node, source);
      return baseRef(text, text, [], 0, rangeOf(node));
    }
    default: {
      const text = textOf(node, source);
      return baseRef(text, simpleNameOf(text), [], 0, rangeOf(node));
    }
  }
}

export function baseRef(
  text: string,
  simpleName: string,
  typeArguments: JavaTypeRef[],
  arrayDepth: number,
  range: SourceRange
): JavaTypeRef {
  return { text, simpleName, typeArguments, arrayDepth, resolution: { state: "UNRESOLVED" }, range };
}

export function unknownTypeRef(range: SourceRange): JavaTypeRef {
  return baseRef("", "", [], 0, range);
}

export function extractAnnotations(modifiersNode: JavaSyntaxNode | undefined, source: string): JavaAnnotationFact[] {
  if (!modifiersNode) return [];
  return modifiersNode.namedChildren
    .filter(c => c.type === "marker_annotation" || c.type === "annotation")
    .map(c => buildAnnotation(c, source));
}

function buildAnnotation(node: JavaSyntaxNode, source: string): JavaAnnotationFact {
  const nameNode = node.childForFieldName("name");
  const name = nameNode ? textOf(nameNode, source) : textOf(node, source).replace(/^@/, "");
  const argsNode = node.childForFieldName("arguments");
  return {
    name: simpleNameOf(name),
    ...(name.includes(".") ? { qualifiedName: name } : {}),
    ...(argsNode ? { argumentsText: textOf(argsNode, source) } : {}),
    ...(argsNode && argsNode.startPosition.row !== node.startPosition.row
      ? { argumentsStartLine: argsNode.startPosition.row + 1 } : {}),
    range: rangeOf(node)
  };
}

export function findChildOfType(node: JavaSyntaxNode, type: string): JavaSyntaxNode | undefined {
  return node.namedChildren.find(c => c.type === type);
}

export function countDimensions(node: JavaSyntaxNode): number {
  return node.children.filter(child => child.type === "[").length;
}

export function simpleNameOf(dotted: string): string {
  const index = dotted.lastIndexOf(".");
  return index === -1 ? dotted : dotted.slice(index + 1);
}

export function textOf(node: JavaSyntaxNode, source: string): string {
  return source.slice(node.startIndex, node.endIndex);
}

export function rangeOf(node: JavaSyntaxNode): SourceRange {
  return {
    start: { line: node.startPosition.row + 1, column: node.startPosition.column + 1 },
    end: { line: node.endPosition.row + 1, column: node.endPosition.column + 1 }
  };
}
