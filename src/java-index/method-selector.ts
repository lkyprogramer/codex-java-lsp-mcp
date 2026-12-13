import type { JavaMethodFacts, JavaTypeFacts, JavaTypeParameterFact, JavaTypeRef } from "./index-types.js";

export const JAVA_IDENTIFIER = "[\\p{ID_Start}_$][\\p{ID_Continue}$]*";
const IDENTIFIER = new RegExp(`^${JAVA_IDENTIFIER}$`, "u");
const PARAMETER_TOKENS = new RegExp(`${JAVA_IDENTIFIER}|\\.\\.\\.|\\S`, "gu");
const ANNOTATION = new RegExp(`^@\\s*${JAVA_IDENTIFIER}(?:\\s*\\.\\s*${JAVA_IDENTIFIER})*`, "u");

/** Parse an owned method selector and reduce its parameter types to erased names. */
export function selectorParameters(symbol: string): { name: string; parameters: string[] } | undefined {
  const match = /^([^()]*#[^#()]+)\((.*)\)$/s.exec(symbol.trim());
  const name = match?.[1];
  const list = match?.[2];
  if (name === undefined || list === undefined) return undefined;
  const parameters = parseParameterTypes(list);
  return parameters ? { name: name.trim(), parameters } : undefined;
}

function parseParameterTypes(list: string): string[] | undefined {
  const source = withoutAnnotations(list);
  if (source === undefined) return undefined;
  const tokens = source.match(PARAMETER_TOKENS) ?? [];
  const parameters: string[] = [];
  let index = 0;
  const take = (token: string): boolean => {
    if (tokens[index] !== token) return false;
    index += 1;
    return true;
  };
  const identifier = (): string | undefined => {
    const token = tokens[index];
    if (token === undefined || !IDENTIFIER.test(token)) return undefined;
    index += 1;
    return token;
  };
  const arrays = (): string => {
    let suffix = "";
    while (tokens[index] === "[" && tokens[index + 1] === "]") {
      index += 2;
      suffix += "[]";
    }
    return suffix;
  };
  const type = (): string | undefined => {
    let name = "";
    do {
      const segment = identifier();
      if (segment === undefined || segment === "void") return undefined;
      name += name ? `.${segment}` : segment;
      if (take("<")) {
        do {
          // An unbounded wildcard has no type after it.
          if (take("?") && !take("extends") && !take("super")) continue;
          if (type() === undefined) return undefined;
        } while (take(","));
        if (!take(">")) return undefined;
      }
    } while (take("."));
    return name.replace(/\$/g, ".") + arrays();
  };
  if (tokens.length === 0) return list.trim() === "" ? parameters : undefined;
  do {
    take("final");
    const erased = type();
    if (erased === undefined) return undefined;
    const varargs = take("...");
    // Accept source-style parameters as well as type-only selectors.
    const suffix = identifier() === undefined ? "" : arrays();
    if (varargs && (suffix || index < tokens.length)) return undefined;
    parameters.push(erased + (varargs ? "[]" : suffix));
  } while (take(","));
  return index === tokens.length ? parameters : undefined;
}

/** "@Named(value = {"a", "b"}) int" -> " int": an annotation's arguments may hold commas, parentheses and strings. */
function withoutAnnotations(text: string): string | undefined {
  let out = "";
  for (let index = 0; index < text.length;) {
    const name = text[index] === "@" ? ANNOTATION.exec(text.slice(index)) : undefined;
    if (!name) { out += text.charAt(index++); continue; }
    index += name[0].length;
    const open = /^\s*\(/.exec(text.slice(index));
    if (open) {
      index += open[0].length;
      let depth = 1, quote = "";
      for (; index < text.length && depth > 0; index++) {
        const character = text.charAt(index);
        if (quote) { if (character === "\\") index++; else if (character === quote) quote = ""; }
        else if (character === "\"" || character === "'") quote = character;
        else if (character === "(") depth++;
        else if (character === ")") depth--;
      }
      if (depth !== 0) return undefined;
    }
    out += " ";
  }
  return out;
}

export type ParameterFit = "yes" | "no" | "maybe";

/** Distinguish same-arity overloads without copying annotation arguments or generic bodies. */
export function declarationSignature(method: JavaMethodFacts): string {
  const names = method.parameters.map(({ type }) => {
    const base = parseParameterTypes(type.text)?.[0]?.replace(/(\[\])+$/, "") ?? type.simpleName;
    return base + "[]".repeat(type.arrayDepth);
  });
  return `${method.name}(${names.join(", ")})`;
}
type MethodFacts = Pick<JavaMethodFacts, "parameters" | "typeParameters" | "ownerTypeId">;

type OwnerFacts = Pick<JavaTypeFacts, "typeId" | "enclosingTypeId" | "typeParameters">;

/**
 * Whether a declared parameter list is the wanted one, read from the parsed parameter facts (never the erased
 * key text: its array spelling depends on how the source wrote the type). "maybe" when the facts cannot decide,
 * such as a type variable whose bound is out of reach or a simple source name against a qualified one.
 */
export function parametersFit(method: MethodFacts, wanted: readonly string[], types: readonly OwnerFacts[] = []): ParameterFit {
  if (method.parameters.length !== wanted.length) return "no";
  let fit: ParameterFit = "yes";
  for (const [index, name] of wanted.entries()) {
    const parameter = method.parameters[index];
    if (!parameter) return "maybe";
    const one = typeFits(parameter.type, name, method, types);
    if (one === "no") return "no";
    if (one === "maybe") fit = "maybe";
  }
  return fit;
}

function typeFits(type: JavaTypeRef, wanted: string, method: MethodFacts, types: readonly OwnerFacts[]): ParameterFit {
  const dimensions = (/(\[\])*$/.exec(wanted)?.[0].length ?? 0) / 2;
  if (dimensions !== type.arrayDepth) return "no";
  const name = wanted.slice(0, wanted.length - dimensions * 2);
  return type.resolution.state === "TYPE_VARIABLE"
    ? variableFits(type.resolution.name, name, method, types, 0)
    : concreteNameFits(type, name);
}

function variableFits(variableName: string, name: string, method: MethodFacts, types: readonly OwnerFacts[], hops: number): ParameterFit {
  if (name === variableName) return "yes";
  // A type variable erases to its first bound (Object when unbounded).
  const variable = typeVariable(variableName, method, types);
  if (!variable) return "maybe";
  const bound = variable.bounds[0];
  if (!bound) return name === "Object" || name === "java.lang.Object" ? "yes" : "no";
  // A first bound may itself name a type variable, with or without binding facts.
  const chained = bound.resolution.state === "TYPE_VARIABLE" ? bound.resolution.name
    : bound.text !== variableName && typeVariable(bound.text, method, types) ? bound.text : undefined;
  if (chained !== undefined) {
    return hops >= 8 || chained === variableName ? "maybe" : variableFits(chained, name, method, types, hops + 1);
  }
  return concreteNameFits(bound, name);
}

function concreteNameFits(type: JavaTypeRef, name: string): ParameterFit {
  const simple = (text: string) => text.slice(text.lastIndexOf(".") + 1);
  // The first generic argument list may precede the leaf type (Box<T>.Entry<U>).
  const source = parseParameterTypes(type.text)?.[0]?.replace(/(\[\])+$/, "");
  const declaredSimple = simple(source ?? type.simpleName.replace(/\$/g, "."));
  if (!declaredSimple) return "maybe";
  if (declaredSimple !== simple(name)) return "no";
  if (!name.includes(".")) return "yes";
  const nested = (outer: string, inner: string) => outer === inner || outer.endsWith(`.${inner}`);
  const resolution = type.resolution;
  // Only an import, java.lang, the enclosing scope or a repo match proves the FQN. An EXTERNAL "QUALIFIED"
  // name is the source spelling ("Map.Entry" under an import of Map), and a wildcard or repo-unique pick is a guess.
  const resolved = resolution.state === "EXTERNAL" ? (resolution.strategy !== "QUALIFIED" ? resolution.qualifiedName : undefined)
    : resolution.state === "RESOLVED_REPO" ? fqnOfNamedTypeId(resolution.typeId) : undefined;
  const proven = resolved?.replace(/\$/g, ".");
  // The resolver may have bound the outer type of a generic nested reference.
  if (proven && simple(proven) === declaredSimple) {
    if (nested(proven, name)) return "yes";
    const guessed = resolution.state === "RESOLVED_REPO" && (resolution.strategy === "WILDCARD_IMPORT" || resolution.strategy === "REPO_UNIQUE_SIMPLE_NAME");
    return guessed ? "maybe" : "no";
  }
  // Otherwise only the source spelling is known.
  return source === undefined ? "maybe" : nested(source, name) ? "yes" : nested(name, source) ? "maybe" : "no";
}

function typeVariable(name: string, method: MethodFacts, types: readonly OwnerFacts[]): JavaTypeParameterFact | undefined {
  const own = method.typeParameters.find(parameter => parameter.name === name);
  if (own) return own;
  const byId = new Map(types.map(type => [type.typeId, type]));
  for (let owner = byId.get(method.ownerTypeId), hops = 0; owner && hops < 32; owner = owner.enclosingTypeId ? byId.get(owner.enclosingTypeId) : undefined, hops++) {
    const found = owner.typeParameters.find(parameter => parameter.name === name);
    if (found) return found;
  }
  return undefined;
}

function fqnOfNamedTypeId(typeId: string): string | undefined {
  if (!typeId.startsWith("type:v2:")) return undefined;
  try { return decodeURIComponent(typeId.slice(typeId.lastIndexOf("#") + 1)); } catch {
    // An undecodable declaration id does not supply a qualified name.
    return undefined;
  }
}
