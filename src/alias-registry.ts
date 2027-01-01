// input: ~/.config/codex-java-lsp/projects.json.
// output: Reloadable alias and static prewarm registry.
// pos: Shared registry for MCP server and hook gate.
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { rethrowIfTerminal } from "./runtime/intelligence-error.js";
import { z } from "zod";
import { canonicalPath } from "./path-utils.js";

const aliasSchema = z.object({
  id: z.string().min(1),
  root: z.string().min(1).refine(value => path.isAbsolute(value), {
    message: "root must be an absolute path"
  }),
  pinned: z.boolean().optional(),
  lspEnabled: z.boolean().optional(),
  layoutProfile: z.enum(["ddd-gradle", "maven-reactor", "generic-java"]).optional()
});

const configSchema = z.object({
  aliases: z.array(aliasSchema).default([]),
  defaults: z.record(z.string(), z.unknown()).default({})
});

type ProjectAliasConfig = z.infer<typeof aliasSchema> & {
  root: string;
};

function isPinned(alias: ProjectAliasConfig): boolean {
  return alias.pinned ?? alias.lspEnabled ?? false;
}

type RegistrySnapshot = {
  aliases: ProjectAliasConfig[];
  defaults: Record<string, unknown>;
  mtimeMs?: number;
  size?: number;
};

export type AliasRegistryStatus = {
  lastReloadError?: string;
  lastReloadErrorAt?: string;
};

export class AliasRegistry {
  private snapshot: RegistrySnapshot = { aliases: [], defaults: {} };
  private loadedOnce = false;
  private lastReloadError?: string;
  private lastReloadErrorAt?: Date;

  constructor(private readonly configPath = defaultConfigPath()) {}

  async reloadIfChanged(): Promise<void> {
    if (!existsSync(this.configPath)) {
      // Deletion is a valid state, not a parse failure: aliases become empty
      // rather than retaining a now-stale last-known-good snapshot.
      this.snapshot = { aliases: [], defaults: {} };
      this.lastReloadError = undefined;
      this.lastReloadErrorAt = undefined;
      return;
    }
    const stat = statSync(this.configPath);
    if (this.snapshot.mtimeMs === stat.mtimeMs && this.snapshot.size === stat.size) {
      return;
    }
    try {
      const parsed = configSchema.parse(JSON.parse(await readFile(this.configPath, "utf8")));
      this.snapshot = {
        aliases: parsed.aliases.map(alias => ({
          ...alias,
          root: canonicalPath(alias.root)
        })),
        defaults: parsed.defaults,
        mtimeMs: stat.mtimeMs,
        size: stat.size
      };
      this.loadedOnce = true;
      this.lastReloadError = undefined;
      this.lastReloadErrorAt = undefined;
    } catch (error) {
      rethrowIfTerminal(error);
      // Keep the last good snapshot. Parser messages can include fragments of projects.json.
      const reason = error instanceof SyntaxError ? "Invalid projects.json JSON"
        : error instanceof z.ZodError ? "Invalid projects.json schema: " + error.issues.map(issue => issue.message).join(", ")
        : "Cannot read projects.json";
      if (this.loadedOnce && this.lastReloadError !== reason) {
        console.error("[codex-java-lsp] failed to reload projects.json; keeping last-known-good aliases:", reason);
      }
      this.lastReloadError = reason;
      this.lastReloadErrorAt = new Date();
      // Before any valid config has ever loaded there is no last-known-good
      // to fall back to, so a broken first load must still fail loudly.
      if (!this.loadedOnce) throw error;
    }
  }

  status(): AliasRegistryStatus {
    return {
      lastReloadError: this.lastReloadError,
      lastReloadErrorAt: this.lastReloadErrorAt?.toISOString()
    };
  }

  aliases(): ProjectAliasConfig[] {
    return this.snapshot.aliases;
  }

  pinnedAliases(): ProjectAliasConfig[] {
    const byRoot = new Map<string, ProjectAliasConfig>();
    for (const alias of this.snapshot.aliases) {
      if (isPinned(alias) && !byRoot.has(alias.root)) byRoot.set(alias.root, alias);
    }
    return [...byRoot.values()];
  }

  /** Destructive cache GC must use the current file, never the last-known-good request configuration. */
  isUnpinnedForReclaim(canonicalRoot: string): boolean {
    let config: z.infer<typeof configSchema>;
    try {
      config = configSchema.parse(JSON.parse(readFileSync(this.configPath, "utf8")));
    } catch (error) {
      rethrowIfTerminal(error);
      // Fail closed if projects.json is unreadable or malformed.
      return false;
    }
    for (const alias of config.aliases) {
      if (!isPinned(alias)) continue;
      try {
        if (realpathSync.native(path.resolve(alias.root)) === canonicalRoot) {
          return false;
        }
      } catch (error) {
        rethrowIfTerminal(error);
        const code = fsErrorCode(error);
        // A deleted or non-directory alias path cannot match an existing worktree; skip it.
        if (code === "ENOENT" || code === "ENOTDIR") continue;
        // Fail closed on ambiguous resolution errors (e.g. ELOOP, EACCES).
        return false;
      }
    }
    return true;
  }

  defaults(): Record<string, unknown> {
    return this.snapshot.defaults;
  }

  findById(projectId: string): ProjectAliasConfig | undefined {
    return this.snapshot.aliases.find(alias => alias.id === projectId);
  }
}

function fsErrorCode(error: unknown): string | undefined {
  return error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : undefined;
}

function defaultConfigPath(): string {
  return process.env.JAVA_LSP_PROJECTS_JSON || path.join(homedir(), ".config", "codex-java-lsp", "projects.json");
}
