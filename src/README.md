# `src/` architecture map

本目录是 `codex-java-lsp` MCP 的 TypeScript 源码层。生产请求经 workspace binding 持有封存 SQLite 快照，从同一请求视图读取静态索引和源码位置。`java_impact` 结合类型、调用、框架和文本证据生成有界 `readPlan`。stdio 与 HTTP daemon 共用 `JavaLspApplication`。

## 文件清单

- `agent-router/` | `java_impact` 的 typed evidence、family ranking、framework packs、candidate materialization 与文件/范围级 `readPlan`。
- `agent-types.ts` | public options、ImpactResultV6、候选、readPlan、freshness 与 metrics 类型。
- `application.ts` | transport-neutral application | 集中拥有 registry、resolver、runtime、request drain、正常 close 与 deadline-bounded forceClose。
- `alias-registry.ts` | 读取并热更新 `projects.json` alias 与静态预热 pin 配置。
- `benchmark-agent-impact.ts`、`benchmark/` | frozen golden、质量/成本/确定性/mutation 验收工具；不属于 MCP 请求路径。
- `cross-process-lease.ts` | machine-level sweep 固定槽位、same-worktree runtime ownership、heartbeat 与 owner-token release。
- `hooks/hook-gate.ts` | Codex advisory hook，复用 registry/resolver/path 判断。
- `http-server.ts` | loopback stateless Streamable HTTP host。
- `http-server-lifecycle.ts` | HTTP READY/DRAINING/CLOSED 状态、in-flight 计数与有界 drain。
- `java-index/` | Tree-sitter Java AST、FQN/import resolution、静态 edges、MyBatis resources、coverage、incremental refresh；`snapshot/` 为 owner（FSEvents tracker、全局 BuildScheduler、sealed snapshot store、request view、query worker 池）。
- `mcp-server-factory.ts` | 每个 transport/session 创建独立 MCP server，并共享 application。
- `repo-ownership-lease.ts` | cross-process ownership | 通过原子目录交接、PID 启动身份和 owner token 保证同 root 单 owner。
- `repo-runtime-manager.ts` | 管理每个 repo/worktree 的静态运行实例、请求预算与生命周期。请求经 `IndexOwner` 的 request view 读取封存快照，发布事件推进缓存代次。
- `path-utils.ts` | canonical/potential path、segment-safe containment、repo hash。
- `repo-layout.ts` | 识别 repo root、模块、layer、sourceSet 和路径规范化。
- `repo-resolver.ts` | 将 `projectId/repoRoot/file` 解析为 canonical repoRoot、repoHash 与 prewarm pin；daemon 模式严格拒绝 CWD/跨 root 推断。
- `server.ts` | stdio compatibility entry | 仅把本机 MCP 消息转发到 owner daemon（`stdio-owner-proxy.ts`），由 owner 管理 runtime 和索引。
- `smoke.ts` | 启动已构建 MCP server，验证 `tools/list`、状态、退役错误与后续静态查询。
- `smoke-http.ts` | 连接显式 loopback URL，验证 5 tools、daemon 状态、build SHA、退役错误与静态查询。
- `tools/` | 5 个 public MCP tool 的薄 handler 与共享 context。
- `worktree-cache-cleanup.ts` | owner-token/lease-aware cache janitor；只清理已确认非活跃的 stale worktree cache。

目录或生产 ownership 变化时必须同步更新本文件。
