#!/usr/bin/env node
// input: Codex hook JSON on stdin.
// output: Hook JSON that silently continues or adds compact non-blocking Java advice.
// pos: Out-of-process advisory gate; uses local build-root detection.
import { readFileSync } from "node:fs";
import path from "node:path";
import { canonicalPath } from "../path-utils.js";
import { findBuildRoot } from "../repo-layout.js";
import { WorktreeIdentityCache } from "../worktree-identity.js";

type HookPayload = {
  cwd?: string;
  working_directory?: string;
  workspace_root?: string;
  prompt?: string;
  user_prompt?: string;
  userPrompt?: string;
  message?: string;
  input?: string;
};

const JAVA_FILE_RE = /\.java\b/i;
const JAVA_SYMBOL_RE = /\b[A-Z][A-Za-z0-9_$]*#[A-Za-z_$][A-Za-z0-9_$]*/;
const JAVA_ANNOTATION_RE = /(?<![A-Za-z0-9_])@[A-Z][A-Za-z0-9_]*\b/;
const TIER1_KEYWORD_RE =
  /\b(?:java|spring|mybatis|gradle|maven|interface|enum)\b|(?:controller|repository|mapper|entity|dto)\b|接口|调用链|影响面|调用方/i;
const TIER2_CODING_RE =
  /\b(?:refactor(?:ing|ed)?|debug(?:ging)?|callers?|class(?:es)?|methods?)\b|services?\b|修复|排查|实现|方法|类/i;
const NON_JAVA_FILE_RE =
  /(?:\.(?:ya?ml|json|md|markdown|sh|bash|zsh|css|scss|less|html?|toml|ini|txt|js|jsx|ts|tsx|mjs|cjs|py|go|rs|rb|lock|svg|png|jpe?g|csv|log)\b|\b(?:Dockerfile(?:\.[\w.-]+)?|Makefile)\b)/i;

const payload = readPayload();
const cwd = payload.cwd || payload.working_directory || payload.workspace_root || process.cwd();
const prompt = payload.prompt || payload.user_prompt || payload.userPrompt || payload.message || payload.input || "";

try {
  const root = matchesJavaPrompt(prompt) && findBuildRoot(path.resolve(cwd));
  if (!root) {
    writeContinue();
  } else {
    const repoRoot = canonicalPath(root);
    const identity = await new WorktreeIdentityCache().resolve(repoRoot);
    const worktree = identity.isLinkedWorktree ? ", Git worktree" : "";
    writeAdvice(`JAVA_LSP_ADVISOR: repoRoot="${repoRoot}" [static-only${worktree}]; use java_symbol/java_impact.`);
  }
} catch {
  // Advisory hook must never block prompt submission on unexpected filesystem or config errors.
  writeContinue();
}

function readPayload(): HookPayload {
  try {
    const input = readFileSync(0, "utf8").trim();
    return input ? (JSON.parse(input) as HookPayload) : {};
  } catch {
    // Malformed or empty hook stdin falls back to default cwd and empty prompt.
    return {};
  }
}

function matchesJavaPrompt(promptText: string): boolean {
  if (!promptText.trim()) {
    return false;
  }
  if (
    JAVA_FILE_RE.test(promptText) ||
    JAVA_SYMBOL_RE.test(promptText) ||
    JAVA_ANNOTATION_RE.test(promptText) ||
    TIER1_KEYWORD_RE.test(promptText)
  ) {
    return true;
  }
  if (NON_JAVA_FILE_RE.test(promptText)) {
    return false;
  }
  return TIER2_CODING_RE.test(promptText);
}

function writeContinue(): void {
  process.stdout.write(JSON.stringify({ continue: true }));
}

function writeAdvice(message: string): void {
  process.stdout.write(JSON.stringify({
    continue: true,
    hookSpecificOutput: {
      hookEventName: "UserPromptSubmit",
      additionalContext: message
    }
  }));
}
