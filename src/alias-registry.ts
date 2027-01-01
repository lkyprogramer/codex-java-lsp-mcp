// input: ~/.config/codex-java-lsp/projects.json.
// output: Reloadable alias and LSP enablement registry.
// pos: Shared registry for MCP server and hook gate.
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { z } from "zod";
import { canonicalPath } from "./path-utils.js";

const aliasSchema = z.object({
  id: z.string().min(1),
  root: z.string().min(1).refine(value => path.isAbsolute(value), {
    message: "root must be an absolute path"
  }),
  lspEnabled: z.boolean().default(false),
  layoutProfile: z.enum(["ddd-gradle", "maven-reactor", "generic-java"]).optional()
});

const configSchema = z.object({
  aliases: z.array(aliasSchema).default([]),
  defaults: z.record(z.string(), z.unknown()).default({})
});

export type ProjectAliasConfig = z.infer<typeof aliasSchema> & {
  root: string;
};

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
      this.lastReloadError = error instanceof Error ? error.message : String(error);
      this.lastReloadErrorAt = new Date();
      // Before any valid config has ever loaded there is no last-known-good
      // to fall back to, so a broken first load must still fail loudly.
      if (!this.loadedOnce) throw error;
      console.error(`[codex-java-lsp] failed to reload ${this.configPath}; keeping last-known-good aliases:`, this.lastReloadError);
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

  /** Destructive cache GC must use the current file, never the last-known-good request configuration. */
  isUnpinnedForReclaim(canonicalRoot: string): boolean {
    let config: z.infer<typeof configSchema>;
    try {
      config = configSchema.parse(JSON.parse(readFileSync(this.configPath, "utf8")));
    } catch {
      // Fail closed if projects.json is unreadable or malformed.
      return false;
    }
    for (const alias of config.aliases) {
      if (!alias.lspEnabled) continue;
      try {
        if (realpathSync.native(path.resolve(alias.root)) === canonicalRoot) {
          return false;
        }
      } catch (error) {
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
