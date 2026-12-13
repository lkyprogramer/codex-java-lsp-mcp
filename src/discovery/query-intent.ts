// input: A raw discovery query string and the requested search mode.
// output: Whether the query is an exact code shape (class/FQN/owner#method) or
//         free-text task intent. Mixed strings such as "OrderService rollback
//         refund" are text: the class name is a scope clue, not an early
//         return condition.
// pos: T04 - exact names and task intent must take different search routes.
import { parseExactSelector } from "../java-index/entity-search.js";

export type QueryIntent = "exact" | "text";

export function classifyQuery(raw: string, mode: "auto" | "exact" | "text" = "auto"): QueryIntent {
  const q = raw.trim();
  if (!q || q.length > 512) throw new Error("query length must be 1..512");
  if (mode !== "auto") return mode;
  // An owned method selector is code even with spaces in its parameter list.
  if (q.includes("#")) return parseExactSelector(q).length > 0 ? "exact" : "text";
  // Plain CJK words and mixed descriptions default to text.
  if (/\s|[\u3400-\u9fff]/.test(q) || parseExactSelector(q).length === 0) return "text";
  return /\./.test(q) || /[A-Z]/.test(q) ? "exact" : "text";
}
