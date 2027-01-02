# 配置参考

本文档列出 `codex-java-lsp-mcp` 的静态运行时的配置文件格式、按子系统分组的环境变量、缓存维护命令与默认资源策略。快速上手和最常用的基础配置见 [README.md](../../README.md#配置)。

## `projects.json`

`projects.json` 用于登记 Java 仓库 alias、静态预热和缓存保护选项 以及项目布局类型：

```json
{
  "aliases": [
    {
      "id": "my-java-app",
      "root": "/absolute/path/to/my-java-app",
      "pinned": true,
      "layoutProfile": "maven-reactor"
    }
  ],
  "defaults": {}
}
```

`layoutProfile` 可选 `ddd-gradle`、`maven-reactor` 或 `generic-java`。同一规范根的任一 alias 选中即预热。读取优先级是 `pinned ?? lspEnabled ?? false`。`lspEnabled` 仅用于迁移旧配置。

## 环境变量

### Runtime、安装与 Daemon 服务

| 变量 | 说明 |
| --- | --- |
| `CODEX_JAVA_LSP_RUNTIME_DIR` | 安装和升级默认使用 `~/Library/Application Support/codex-java-lsp-ilv2`，包含 immutable release、`current` symlink 与 daemon `state/`。 |
| `CODEX_JAVA_LSP_LAUNCH_AGENTS_DIR` | LaunchAgent plist 目录；默认 `~/Library/LaunchAgents`，主要用于隔离验证。 |
| `CODEX_JAVA_LSP_LOG_DIR` | daemon stdout/stderr 日志目录，默认 `~/Library/Logs/codex-java-lsp-ilv2`。 |
| `CODEX_JAVA_LSP_LAUNCH_AGENT_LABEL` | LaunchAgent 标识，默认 `com.lky.codex-java-lsp-ilv2`。 |
| `JAVA_LSP_PROJECTS_JSON` | 覆盖 `projects.json` 路径。 |
| `JAVA_LSP_SERVICE_STATE_ROOT` | 受管安装的服务状态根为 runtime 的 `state/`。 |
| `ILV2_CODESIGN_IDENTITY` | 稳定 launcher 签名 identity；MAC-17 安装拒绝 ad-hoc bundle。 |
| `JAVA_LSP_OWNER_ENDPOINT` | stdio 入口转发的 owner MCP 地址（仅 loopback `http://`）；未设置时读取 daemon 在 cache base 下写的 `owner-endpoint.json`。由 owner 管理索引，owner 不可达时请求直接失败。 |
| `JAVA_LSP_HTTP_PORT` | HTTP daemon 固定 loopback 监听端口；HTTP entrypoint 必填。 |
| `JAVA_LSP_HTTP_INSTANCE_ID` | installer 为每个 managed release 自动生成的 health identity；不要手工复用或配置，doctor/start/smoke 会用它拒绝端口遗留进程。 |
| `JAVA_LSP_HTTP_CANARY_PORT` | installer candidate 的独立 loopback 端口；必须不同于固定端口，默认 `38457`。 |
| `JAVA_LSP_HTTP_ALLOWED_ORIGINS` | 逗号分隔的精确 loopback HTTP origins；未配置时只允许不带 Origin 的原生 MCP client。 |
| `JAVA_LSP_EXPERIMENTAL_SYMBOL_OPS` | 在 owner 进程环境中设为 `1` 并重启 owner 后，开启 `java_symbol` 的实验操作 `operation=outline` 与 `operation=evidence`；默认关闭。 |

### 旧安装配置

JDT LS、项目 JDK、私有 Gradle 与 Lombok javaagent 的启动变量已退役。升级保留旧 release 及回滚所需的配置、缓存和工具链。详见 [MAC-17](../operations/mac-17-release.md)。

### 静态索引、SQLite 与查询

| 变量 | 说明 |
| --- | --- |
| `JAVA_LSP_SQLITE_CACHE_KB` | SQLite page cache，默认 `32768`（32 MiB / 打开的连接）。 |
| `JAVA_LSP_CONN_IDLE_MS` | 只读 SQLite 连接空闲后关闭的时间，默认 `600000`；关闭后会 truncate WAL。 |
| `JAVA_LSP_BUILDER_PARALLELISM` | 冷建解析并行度，默认 `min(4, cpus-1)`。 |
| `JAVA_LSP_IDLE_TTL_MS` | 静态 runtime entry 闲置回收时间。内存不超过 24 GiB 时默认 15 分钟，超过 24 GiB 时默认 45 分钟。 |
| `JAVA_LSP_MAX_RUNTIME_ENTRIES` | Node 进程最多保留的 repo runtime context 数；默认 `16`。新建 entry 超限时按 LRU 退役一个空闲（无进行中请求）、非 pin 的 entry；pin 与使用中的 entry 不退役，所以总数可暂时超过上限，等有 entry 空闲时再收敛。 |
| `JAVA_LSP_MAX_DELTA_LINEAGE` | 连续 delta 的血缘上限，默认 `256`；自身基底已累计这么多次 delta 时，下一次构建改为全量（`fullReason=lineage-limit`），限制 delta 与全量结果漂移的累积。`0` 关闭。 |
| `JAVA_LSP_RG_CONCURRENCY` | `java_impact` 内部 `rg` section 并行度。 |
| `JAVA_LSP_RG_CACHE_TTL_MS` | complete-only `rg` cache TTL；generation 变化仍会立即失效。 |

### 缓存、Ownership 与清理

| 变量 | 说明 |
| --- | --- |
| `JAVA_LSP_CACHE_BASE` | 覆盖统一 cache base；安装器默认 `~/Library/Caches/codex-java-lsp-ilv2`，canonical 路径绑定 native owner。 |
| `JAVA_LSP_OWNERSHIP_BASE` | 覆盖 canonical-root 跨进程 ownership 目录；主要用于隔离 canary/测试，生产默认位于用户 cache。 |
| `JAVA_LSP_CACHE_JANITOR_INTERVAL_MS` | cache janitor 周期；默认 `21600000`（6 小时），设为 `0` 关闭周期执行。L0 格式回收在 TTL=0 时仍会跑。 |
| `JAVA_LSP_STATIC_WORKTREE_GC` | 默认关闭。支持 `observe`（记录闲置 workspace 解绑候选）、`enforce`（执行到期解绑）、`off` 或留空（关闭），忽略首尾空白且大小写不敏感；非法值会在启动时输出 `[codex-java-lsp]` 告警并保持关闭。 |
| `JAVA_LSP_STATIC_WORKTREE_IDLE_MS` | 静态 worktree GC 的闲置超时毫秒数（正整数）。未设置或非法（输出 `[codex-java-lsp]` 启动告警）时回退到正的 `JAVA_LSP_WORKTREE_CACHE_TTL_DAYS`（换算为毫秒），当该值为 `0`、未设置或非法时回退到默认 `172800000`（48 小时）。 |
| `JAVA_LSP_WORKTREE_CACHE_TTL_DAYS` | 非 pin 目录按 `lastRequestAt` 过期删除的天数；默认 `2`。`0` 关闭 TTL 删除（静态 worktree GC 此时回退到 48 小时默认窗口，不会立即解绑），仍做死路径 / L0 / L2。配置中被 pin 的规范根受保护。 |
| `JAVA_LSP_CACHE_UNPINNED_MAX_DIRS` | 非 pin hash 目录数硬顶，默认 `48`；`0` 关闭。超出按 `lastRequestAt` LRU 驱逐。 |
| `JAVA_LSP_CACHE_UNPINNED_MAX_BYTES` | 非 pin 目录合计体积硬顶，默认 `6 GiB`；`0` 关闭。 |

## 缓存维护

静态索引按 worktree 绑定回收。启用 `observe` 或 `enforce` 后，可通过无参 `java_status` 的 `index.worktreeIdle` 或 HTTP `/healthz`、`/readyz` 的 `worktreeIdle` 字段查看当前 `mode`、`idleMs` 和最近一次扫描结果 `lastSweep`（仅在静态索引 owner 已打开时返回）。启用 `enforce` 后，未固定的 linked worktree 连续超过闲置窗口（默认 48 小时，可通过 `JAVA_LSP_STATIC_WORKTREE_IDLE_MS` 或正的 `JAVA_LSP_WORKTREE_CACHE_TTL_DAYS` 调整）没有前台静态读取才会解绑。正常重启延续计时，首次升级、异常退出、跟踪曾关闭或记录无效时重新计时。旧 schema 绑定在重建前返回 `NOT_READY`，也可按闲置规则解绑。共享快照等最后一个引用和租约释放后才可删除。该规则不删除 Git 工作树。上表的目录数、字节和 TTL 限制针对仓库哈希目录，不限制 `mac1` 快照。

生产 cache 不要 `rm -rf` cache base，也不要手删其中的 snapshot、job 或 WAL 文件：snapshot 由 owner 的 GC 按绑定和租约回收。janitor 只处理按 hash 命名或带 `repoRoot` meta 的仓库目录，拒绝把 `/`、`$HOME` 及其祖先、`~/Library`、`~/Library/Caches` 当作 cache base。一次性收割（默认 dry-run）：

```bash
"$HOME/Library/Application Support/codex-java-lsp-ilv2/daemonctl.sh" harvest-cache
"$HOME/Library/Application Support/codex-java-lsp-ilv2/daemonctl.sh" harvest-cache --apply
```

自定义安装请调用对应 runtime 目录下的 `daemonctl.sh`。该命令读取安装时写入的缓存、ownership、项目配置、TTL 和容量上限，使用当前已安装 release 自带的回收脚本。仅预览时可覆盖缓存和项目路径。受管 `--apply` 拒绝路径覆盖，显式配置的项目文件缺失时中止。也可从已构建的源码 checkout 运行 `npm run cache:harvest`。

## 32GB 内存机器默认资源策略

32GB 内存机器的默认资源策略通常是：

- `JAVA_LSP_IDLE_TTL_MS=2700000`
- `JAVA_LSP_MAX_RUNTIME_ENTRIES=16`
- `JAVA_LSP_WORKTREE_CACHE_TTL_DAYS=2`
- `JAVA_LSP_CACHE_UNPINNED_MAX_DIRS=48`
- `JAVA_LSP_CACHE_UNPINNED_MAX_BYTES=6442450944`
- `JAVA_LSP_RG_CONCURRENCY=4`
