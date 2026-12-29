# 配置参考

本文档列出 `codex-java-lsp-mcp` 的完整配置文件格式、按子系统分组的环境变量、缓存维护命令与默认资源策略。快速上手和最常用的基础配置见 [README.md](../../README.md#配置)。

## `projects.json`

`projects.json` 用于登记 Java 仓库 alias、是否允许启动 JDT LS 以及项目布局类型：

```json
{
  "aliases": [
    {
      "id": "my-java-app",
      "root": "/absolute/path/to/my-java-app",
      "lspEnabled": true,
      "layoutProfile": "maven-reactor"
    }
  ],
  "defaults": {}
}
```

可选 `layoutProfile`：`ddd-gradle`、`maven-reactor`、`generic-java`。

## 环境变量

### Runtime、安装与 Daemon 服务

| 变量 | 说明 |
| --- | --- |
| `CODEX_JAVA_LSP_RUNTIME_DIR` | 安装和升级默认使用 `~/Library/Application Support/codex-java-lsp-ilv2`，包含 immutable release、`current` symlink 与 daemon `state/`。 |
| `CODEX_JAVA_LSP_LAUNCH_AGENTS_DIR` | LaunchAgent plist 目录；默认 `~/Library/LaunchAgents`，主要用于隔离验证。 |
| `CODEX_JAVA_LSP_LOG_DIR` | daemon stdout/stderr 日志目录，默认 `~/Library/Logs/codex-java-lsp-ilv2`。 |
| `CODEX_JAVA_LSP_LAUNCH_AGENT_LABEL` | LaunchAgent 标识，默认 `com.lky.codex-java-lsp-ilv2`。 |
| `JAVA_LSP_PROJECTS_JSON` | 覆盖 `projects.json` 路径。 |
| `JAVA_LSP_SERVICE_STATE_ROOT` | 服务状态根；受管安装为 runtime 的 `state/`，私有 Gradle home 为 `jdt-gradle-home/`。 |
| `ILV2_CODESIGN_IDENTITY` | 稳定 launcher 签名 identity；MAC-17 安装拒绝 ad-hoc bundle。 |
| `JAVA_LSP_OWNER_ENDPOINT` | stdio 入口转发的 owner MCP 地址（仅 loopback `http://`）；未设置时读取 daemon 在 cache base 下写的 `owner-endpoint.json`。stdio 自身不建 index/JDT，owner 不可达时请求直接失败。 |
| `JAVA_LSP_HTTP_PORT` | HTTP daemon 固定 loopback 监听端口；HTTP entrypoint 必填。 |
| `JAVA_LSP_HTTP_INSTANCE_ID` | installer 为每个 managed release 自动生成的 health identity；不要手工复用或配置，doctor/start/smoke 会用它拒绝端口遗留进程。 |
| `JAVA_LSP_HTTP_CANARY_PORT` | installer candidate 的独立 loopback 端口；必须不同于固定端口，默认 `38457`。 |
| `JAVA_LSP_HTTP_ALLOWED_ORIGINS` | 逗号分隔的精确 loopback HTTP origins；未配置时只允许不带 Origin 的原生 MCP client。 |
| `JAVA_LSP_EXPERIMENTAL_SYMBOL_OPS` | 在 owner 进程环境中设为 `1` 并重启 owner 后，开启 `java_symbol` 的实验操作 `operation=outline` 与 `operation=evidence`；默认关闭。 |

### JDT LS 与 JDK

| 变量 | 说明 |
| --- | --- |
| `JDTLS_BIN` | 指定 `jdtls` 可执行文件。 |
| `JDTLS_JAVA_HOME` | 指定运行 JDT LS 的 Java home。 |
| `JDTLS_EXTRA_ARGS` | 追加传给在线 `jdtls` launcher 的参数，例如额外 `--jvm-arg=`；隔离 benchmark 会丢弃调用者提供的值，禁止用第二个 `-data` 覆盖私有 workspace。 |
| `JDTLS_INDEX_TIMEOUT_MS` | JDT 初次导入后等待搜索索引的独立时限，默认 `600000`（10 分钟）。请求超时后，索引可继续运行。用 `java_status(start=false)` 查看 `progress.indexBarrier`。 |
| `JAVA_LSP_PROJECT_JAVA_HOME` | 指定默认项目 JDK。 |
| `JAVA_LSP_PROJECT_JAVA_HOME_<ALIAS>` | 为某个 alias 指定项目 JDK，alias 会转成大写并把非字母数字替换成 `_`。 |
| `JAVA_LSP_JDTLS_XMX` | 覆盖 JDT LS heap，例如 `2g`。 |
| `JAVA_LSP_MAX_ACTIVE_REPOS` | 限制同时活跃的 JDT LS repo 数。 |
| `JAVA_LSP_IDLE_TTL_MS` | repo 空闲后自动停止 JDT LS 的时间。 |
| `JAVA_LSP_AUTOBUILD` | 设为 `on` 时启用 JDT LS auto build；默认关闭以降低 import 等待。 |
| `JAVA_LSP_IMPORT_CONCURRENCY` | 透传给 JDT LS `java.maxConcurrentBuilds`。 |
| `JAVA_LSP_DOCUMENT_SYMBOL_ATTEMPT_TIMEOUT_MS` | 单次 `documentSymbol` 尝试预算；默认 `10000`。 |
| `JAVA_LSP_LOMBOK_JAR` | 指定 Lombok javaagent。 |

`streamable_http` 模式拒绝 `JDTLS_DATA_DIR` / `JDTLS_LOG_DIR` 单例目录覆盖；stdio 兼容模式仅把它们视为 base，并强制追加 canonical `repoHash`。

### 静态索引、SQLite 与查询

| 变量 | 说明 |
| --- | --- |
| `JAVA_LSP_SQLITE_CACHE_KB` | SQLite page cache，默认 `32768`（32 MiB / 打开的连接）。 |
| `JAVA_LSP_CONN_IDLE_MS` | 只读 SQLite 连接空闲后关闭的时间，默认 `600000`；关闭后会 truncate WAL。 |
| `JAVA_LSP_BUILDER_PARALLELISM` | 冷建解析并行度，默认 `min(4, cpus-1)`。 |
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
| `JAVA_LSP_WORKTREE_CACHE_TTL_DAYS` | 非 pin 目录按 `lastRequestAt` 过期删除的天数；默认 `2`。`0` 关闭 TTL 删除，仍做死路径 / L0 / L2。`projects.json` 里 `lspEnabled` 的 root 永不因 TTL 删除。 |
| `JAVA_LSP_CACHE_UNPINNED_MAX_DIRS` | 非 pin hash 目录数硬顶，默认 `48`；`0` 关闭。超出按 `lastRequestAt` LRU 驱逐。 |
| `JAVA_LSP_CACHE_UNPINNED_MAX_BYTES` | 非 pin 目录合计体积硬顶，默认 `6 GiB`；`0` 关闭。 |

## 缓存维护

生产 cache 不要 `rm -rf` cache base，也不要手删其中的 snapshot、job 或 WAL 文件：snapshot 由 owner 的 GC 按绑定和租约回收。janitor 只处理按 hash 命名或带 `repoRoot` meta 的仓库目录，拒绝把 `/`、`$HOME` 及其祖先、`~/Library`、`~/Library/Caches` 当作 cache base。一次性收割默认 `--dry-run`，优先通过已安装的 immutable runtime 执行，在线 daemon 运行时无需在源码 checkout 中执行 `npm run build`：

```bash
"$HOME/Library/Application Support/codex-java-lsp-ilv2/daemonctl.sh" harvest-cache
"$HOME/Library/Application Support/codex-java-lsp-ilv2/daemonctl.sh" harvest-cache --apply

# 在未构建的源码 checkout 中也可直接调用（自动解析已安装的 runtime dist/，默认扫描 ~/Library/Caches/codex-java-lsp-ilv2）
npm run cache:harvest
npm run cache:harvest -- --apply
```

## 32GB 内存机器默认资源策略

32GB 内存机器的默认资源策略通常是：

- `JAVA_LSP_MAX_ACTIVE_REPOS=3`
- `JAVA_LSP_JDTLS_XMX=2g`
- `JAVA_LSP_IDLE_TTL_MS=2700000`
- `JAVA_LSP_MAX_RUNTIME_ENTRIES=16`
- `JAVA_LSP_WORKTREE_CACHE_TTL_DAYS=2`
- `JAVA_LSP_CACHE_UNPINNED_MAX_DIRS=48`
- `JAVA_LSP_CACHE_UNPINNED_MAX_BYTES=6442450944`
- `JAVA_LSP_IMPORT_CONCURRENCY=2`
- `JAVA_LSP_RG_CONCURRENCY=4`
- `JAVA_LSP_DOCUMENT_SYMBOL_ATTEMPT_TIMEOUT_MS=10000`
