// input: Tool selectors, aliases, cwd, and Git worktree metadata.
// output: Effective repo root and workspace identity.
// pos: Single root/worktree resolver shared by server and hook gate.
//      WorktreeIdentityCache is the only owner of Git common-dir discovery.
import { existsSync } from "node:fs";
import path from "node:path";
import { AliasRegistry } from "./alias-registry.js";
import { canonicalPath, isWithin } from "./path-utils.js";
import { findRepoRoot } from "./repo-layout.js";
import { JavaIntelligenceError } from "./runtime/intelligence-error.js";
import { WorktreeIdentityCache, type WorktreeIdentity } from "./worktree-identity.js";

export type RepoSelector = {
  projectId?: string;
  repoRoot?: string;
  file?: string;
  files?: string[];
  anchors?: Array<{ file: string }>;
};

export type RepoResolverOptions = {
  cwdFallback: "allow" | "reject";
};

export type RootSource = "explicit" | "projectId" | "cwd" | "inferred";

export type ResolvedRepo = {
  repoRoot: string;
  rootSource: RootSource;
  repoHash: string;
  aliases: string[];
  layoutProfile: "ddd-gradle" | "maven-reactor" | "generic-java";
  pinned: boolean;
  worktree: WorktreeIdentity;
};

export class RepoResolver {
  private readonly options: RepoResolverOptions;
  private readonly identities: WorktreeIdentityCache;

  constructor(
    private readonly registry: AliasRegistry,
    options: Partial<RepoResolverOptions> | WorktreeIdentityCache = {},
    identities?: WorktreeIdentityCache
  ) {
    if (options instanceof WorktreeIdentityCache) {
      this.options = { cwdFallback: "allow" };
      this.identities = options;
    } else {
      this.options = { cwdFallback: "allow", ...options };
      this.identities = identities ?? new WorktreeIdentityCache();
    }
  }

  cwdFallbackPolicy(): RepoResolverOptions["cwdFallback"] {
    return this.options.cwdFallback;
  }

  async resolve(selector: RepoSelector, options: { refreshWorktree?: boolean } = {}): Promise<ResolvedRepo> {
    await this.registry.reloadIfChanged();
    const resolvedRoot = this.resolveRoot(selector);
    const repoRoot = canonicalPath(resolvedRoot.repoRoot);
    // A status lookup can precede checkout or refer to the previous occupant of this path.
    if (options.refreshWorktree) this.identities.invalidate(repoRoot);
    const worktree = await this.identities.resolve(repoRoot);
    const matchingAliases = this.registry.aliases().filter(alias => alias.root === repoRoot);
    return {
      repoRoot,
      rootSource: resolvedRoot.source,
      repoHash: worktree.repoHash,
      aliases: matchingAliases.map(alias => alias.id),
      layoutProfile: matchingAliases[0]?.layoutProfile || inferLayoutProfile(repoRoot),
      pinned: this.registry.pinnedAliases().some(alias => alias.root === repoRoot),
      worktree
    };
  }

  /** Validate selectors without inspecting worktree identity or creating a runtime. */
  async validateSelector(selector: RepoSelector): Promise<void> {
    await this.registry.reloadIfChanged();
    this.resolveRoot(selector);
  }

  private resolveRoot(selector: RepoSelector): { repoRoot: string; source: RootSource } {
    if (this.options.cwdFallback === "reject" && selector.repoRoot && selector.projectId) {
      throw new JavaIntelligenceError("INVALID_INPUT", "repoRoot and projectId are mutually exclusive in daemon mode.");
    }
    let resolved: { repoRoot: string; source: RootSource };
    if (selector.repoRoot) {
      if (this.options.cwdFallback === "reject" && !path.isAbsolute(selector.repoRoot)) {
        throw new JavaIntelligenceError("INVALID_INPUT", "Daemon mode requires repoRoot to be an absolute path.");
      }
      resolved = { repoRoot: findRepoRoot(selector.repoRoot), source: "explicit" };
    } else if (selector.projectId) {
      const alias = this.registry.findById(selector.projectId);
      if (!alias) {
        throw new JavaIntelligenceError("INVALID_INPUT", `Unknown projectId: ${selector.projectId}`);
      }
      resolved = { repoRoot: findRepoRoot(alias.root), source: "projectId" };
    } else {
      const file = selectorFiles(selector)[0];
      if (file) {
        if (this.options.cwdFallback === "reject" && !path.isAbsolute(file)) {
          throw new JavaIntelligenceError("INVALID_INPUT", "Daemon mode requires repoRoot/projectId when file paths are relative.");
        }
        const absoluteFile = path.isAbsolute(file) ? file : path.resolve(process.cwd(), file);
        resolved = { repoRoot: findRepoRoot(path.dirname(absoluteFile)), source: "inferred" };
      } else {
        if (this.options.cwdFallback === "reject") {
          throw new JavaIntelligenceError("INVALID_INPUT", "Daemon mode requires an explicit repoRoot, projectId, or absolute file.");
        }
        resolved = { repoRoot: findRepoRoot(process.cwd()), source: "cwd" };
      }
    }
    const relativeBase = resolved.source === "inferred" && this.options.cwdFallback === "allow"
      ? process.cwd()
      : resolved.repoRoot;
    assertSelectorFilesWithinRoot(resolved.repoRoot, selectorFiles(selector), relativeBase);
    return resolved;
  }
}

function selectorFiles(selector: RepoSelector): string[] {
  return [
    ...(selector.file ? [selector.file] : []),
    ...(selector.files || []),
    ...(selector.anchors || []).map(anchor => anchor.file)
  ];
}

function assertSelectorFilesWithinRoot(repoRoot: string, files: string[], relativeBase = repoRoot): void {
  for (const file of files) {
    const candidate = path.isAbsolute(file) ? file : path.resolve(relativeBase, file);
    if (!isWithin(repoRoot, candidate)) {
      throw new JavaIntelligenceError("OUTSIDE_REPO", `Selector file is outside resolved repo root: ${file}`);
    }
  }
}

function inferLayoutProfile(repoRoot: string): "ddd-gradle" | "maven-reactor" | "generic-java" {
  if (existsSync(path.join(repoRoot, "settings.gradle")) || existsSync(path.join(repoRoot, "settings.gradle.kts"))) {
    return existsSync(path.join(repoRoot, "modules")) || existsSync(path.join(repoRoot, "apps")) ? "ddd-gradle" : "generic-java";
  }
  if (existsSync(path.join(repoRoot, "pom.xml"))) {
    return "maven-reactor";
  }
  return "generic-java";
}
