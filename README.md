# codex-java-lsp-mcp

![License: Apache-2.0](https://img.shields.io/badge/License-Apache--2.0-blue.svg)
![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22-43853c.svg)
![Platform](https://img.shields.io/badge/platform-macOS-lightgrey.svg)

`codex-java-lsp-mcp` 是面向 coding agent 的 Java-only 本地代码智能服务。定位是**不需要构建、不需要 IDE 的 Java 结构事实与框架关系**：符号在哪、长什么样，改它会碰到哪些 Spring 装配、DTO/字段映射和配置，并给出受 token 预算约束的 `readPlan`。事实来自 Tree-sitter 增量索引；JDT 是可选增强。找调用方、实现类和精确引用时，原生搜索（`rg`）或宿主的 LSP 通常更合适，本项目不在这些方向上继续投入。

**单用户项目。** 只为作者本人在自己的 Mac 上使用而维护：不做多用户、鉴权、跨平台或版本兼容承诺，不提供安装支持。代码按 Apache-2.0 公开，欢迎阅读和自行改用。

它不是完整 IDE，也不是通用语言平台。项目边界以 canonical `repoRoot` 和 `repoHash` 为准，`projectId` 只作为 alias/display name；所有请求都受绝对 deadline、仓库边界和完整性状态约束。

生产运行 ILV2 单 owner 与不可变 workspace snapshot。固定签名 native launcher 持有 canonical cache root 的 fd4 锁后直接 exec 冻结 Node；stdio 只转发到同一 owner。当前部署版本和任务边界只看 [HANDOFF](HANDOFF.md) 开头两节。

## 目录

- [核心能力与设计边界](#核心能力与设计边界)
- [环境要求](#环境要求)
- [快速开始](#快速开始)
- [项目启用](#项目启用)
- [Codex Hook](#codex-hook)
- [Public MCP Tools](#public-mcp-tools)
- [配置](#配置)
- [开发与验证](#开发与验证)
- [故障排查](#故障排查)
- [安全说明](#安全说明)
- [贡献规范](#贡献规范)
- [许可证](#许可证)
- [延伸文档](#延伸文档)

## 核心能力与设计边界

- 注册一个 Codex MCP server：`codex-java-lsp`，公共工具面固定为 5 个工具：`java_status`、`java_impact`、`java_symbol`、`java_diagnostics`、`java_runtime`。
- 默认推荐入口是 `java_impact`，生成影响面、候选文件、`readPlan`、证据缺口和指标；未启用 LSP 的 Java repo 仍可走 Tree-sitter 静态索引与有界 streaming `rg`（`semanticPolicy=fast`）。
- 启用 LSP 后，JDT LS 为 symbol、references、hierarchy、diagnostics 和精确位置语义提供可选增强；`semanticPolicy=auto`（`java_impact` 默认）仅在剩余预算内按策略使用 JDT，`semanticPolicy=required` 显式要求 live JDT 语义。
- 所有工具都不修改目标 Java repo；`java_runtime` 只影响本 MCP 管理的 JDT LS 进程，stdio relay 关闭不影响共享 HTTP owner。
- 一个 canonical cache root 只有一个 owner；静态索引采用不可变 SQLite snapshot，Git worktree family 可继承 LSP enablement，各 worktree 的索引视图、JDT workspace 和日志互相隔离。
- 共享 JDT 启动分两段计时：初始工程导入受 `JDTLS_START_TIMEOUT_MS`（默认 120 秒）限制，导入完成后等待只读搜索索引屏障另有 `JDTLS_INDEX_TIMEOUT_MS`（默认 600 秒）；Gradle 导入使用 `-Dorg.gradle.parallel=false` 且不预下载外部依赖源码附件。
- 非目标：非 Java 语言索引、替代 Maven/Gradle 编译、远程/共享可变索引、任意图查询 API、自动修改目标仓库，以及用 partial evidence 伪装完整答案。

## 环境要求

- macOS。目前 `run.sh` 和检查脚本会在非 macOS 平台直接退出。
- Node.js `>=22` 和 npm。
- Codex CLI，且可执行 `codex mcp`。
- Java runtime。
- Eclipse JDT Language Server，可用 Homebrew 安装：

```bash
brew install jdtls
```

## 快速开始

1. **检查已安装的 runtime 与 Codex MCP 注册状态**。未指定 runtime 时，检查脚本优先读取 ILV2 状态，仅在旧版状态单独存在时回退到 `codex-java-lsp-mcp`。

```bash
./check-codex-mcp.sh --fast
```

2. **本地隔离编译验证**（使用冻结的 `ILV2_NODE_BIN` 和 `ILV2_RUNTIME_MANIFEST`，在已登记的隔离运行根执行）：

```bash
sh scripts/run-isolated-node.sh scripts/run-isolated-validation.mjs --profile compile
```

3. **启用目标 Java 仓库并调用工具**：见下文 [项目启用](#项目启用) 与 [Public MCP Tools](#public-mcp-tools)。

> 正式安装、签名验收（`--profile full --release-sha`）、原地升级（`install-runtime.sh --upgrade`）、launchd plist 与回滚合同已独立归档至 [MAC-17 安装与发布合同](docs/operations/mac-17-release.md)。

## 项目启用

启用一个 Java repo：

```bash
"$HOME/Library/Application Support/codex-java-lsp-ilv2/register-alias.sh" \
  --enable-lsp my-java-app /absolute/path/to/my-java-app \
  --layout-profile maven-reactor
```

禁用 LSP 但保留 alias：

```bash
"$HOME/Library/Application Support/codex-java-lsp-ilv2/register-alias.sh" \
  --disable-lsp my-java-app /absolute/path/to/my-java-app
```

可选 `layoutProfile`：`ddd-gradle`、`maven-reactor`、`generic-java`。

每次调用都显式传当前 worktree 的绝对 `repoRoot`，不需要先调 `java_status`。daemon 从入参 `repoRoot` 向上找构建根（Gradle settings，或最外层 Maven 聚合 `pom.xml`）：普通仓库和独立目录的 worktree 就是它本身；worktree 放在另一个 Maven/Gradle 工程目录之下时可能解析成外层工程，这种布局先用 `java_status` 核对返回的 `repoRoot`。静态结果的 `indexView` 标明所用的索引视图（`workspaceId`、snapshot、新鲜度 `state`）。

### Worktree 规则

- 如果当前 worktree 与某个 `lspEnabled=true` 配置 root 共享同一个 Git `common-dir`，允许继承“可启动 LSP”的权限。
- 继承的只是 enablement，不继承主工作区的 runtime/cache；当前 worktree 仍使用自己的 canonical `repoRoot`、`repoHash`、generation、`index.sqlite`、JDT LS workspace 和日志。
- 独立 clone、复制目录、不同 Git `common-dir` 的 review worktree 不自动继承，需要单独注册绝对路径。
- 如果多个 enabled alias 共享同一 Git family 且无法唯一判断，hook 静默放行，`java_status` 返回 conflict。

## Codex Hook

管理 Codex `UserPromptSubmit` advisory hook 时，默认读写 `${CODEX_HOME:-$HOME/.codex}/hooks.json`。用 `--config <path>` 可指定其他文件。新文件仅当前用户可读写，更新已有文件时沿用原权限。

```bash
# 查看用法与默认目标文件路径
"$HOME/Library/Application Support/codex-java-lsp-ilv2/install-hook.sh" --help

# 仅输出 JSON 到 stdout（不带参数与 --print 等价）
"$HOME/Library/Application Support/codex-java-lsp-ilv2/install-hook.sh" --print

# 幂等写入或校验 hook（不覆盖文件中其他无关 hook）
"$HOME/Library/Application Support/codex-java-lsp-ilv2/install-hook.sh" --write
"$HOME/Library/Application Support/codex-java-lsp-ilv2/install-hook.sh" --check

# 移除本项目的 hook（保留其他 hook）
"$HOME/Library/Application Support/codex-java-lsp-ilv2/install-hook.sh" --uninstall
```

hook 行为：

- 每次执行重新读取 `projects.json`，结合 Maven/Gradle 构建根检测将当前目录分为 `lsp`、`static-only` 和静默跳过三类；Git worktree family 冲突、非 Java 仓库或非 Java 提示时静默放行（`{"continue":true}`）。
- 支持中英双语触发词：强 Java 信号直接触发，通用编码词仅在不指向非 Java 文件时触发。
- 只追加 180 字符以内的紧凑动态提示（包含 `repoRoot`、能力模式、`java_symbol`/`java_impact` 入口），不启动 JDT LS，也不阻断 shell/`rg`。
- 入口脚本 `run-hook-gate.sh` 优先从 `$RUNTIME_DIR/state/daemon.env` 解析 `NODE_BIN` / `ILV2_NODE_BIN`，不可用时 fail-open 返回 `{"continue":true}` 并以 0 退出。

## Public MCP Tools

| Tool | 用途 | 是否要求 LSP |
| --- | --- | --- |
| `java_status` | 指定仓库且 `start=false` 默认返回 v2 就绪摘要（根、仓库标识、索引视图状态、快照、覆盖、JDT、退避和准备动作），只读内存，不启动索引或 JDT。需要布局/代次/资源等旧版字段传 `detail=summary`，排障传 `detail=diagnostic`。`start=true` 启动 JDT LS。 | 启动时需要启用 |
| `java_impact` | 推荐入口。生成 Java 影响面、候选文件、内部 `rg` 摘要、`readPlan`、证据缺口和指标。目标三选一：`symbol`（`declaration.symbolId` 或 `Type#method` / `Type#method(ParamType, ...)`）、`file`/`line`/`column` 或 `anchors[]`。默认 `detail=compact`，**省略** `readPlanMaxItems`（最大 30）和 `deadlineMs`（最大 15000）。 | `semanticPolicy=fast` 不要求；`required` 要求 |
| `java_symbol` | `operation=query`（默认，给了 `query`）走静态索引（`java-discovery/v1`，**不需要 JDT**；`backend=jdt` 走 JDT）。`operation=position`（给了 `file`/`line`/`column`）查 hover/definition/implementation；`operation=references` 查 summary-only references（两者均走 JDT）。传 `detail=compact` 取 `symbolId`，`detail=locate` 仅看位置（`java-discovery/v2`）。 | query 默认否（`backend=jdt`、position、references 是） |
| `java_diagnostics` | 逐文件返回 JDT 诊断。**省略 `detail` 时默认即为 compact（v2）输出**（总数、相对路径和诊断列表，与显式传 `detail=compact` 等价，空数组表示该文件本次没有返回诊断）；需要 v1 字段传 `detail=summary`，需要原始 JDT 诊断传 `detail=diagnostic`。 | 是 |
| `java_runtime` | `action=restart` 重启当前 repo 的 JDT LS session；`action=shutdown` 停止当前或全部（`all=true`，HTTP daemon 固定拒绝）JDT LS 子进程，MCP server 保持存活。 | restart 是；shutdown 否 |

五个工具均接受 `detail=compact|summary|diagnostic`。`java_symbol` 仅在静态 `operation=query` 时额外支持 `detail=locate`。`java_impact` 兼容旧参数 `verbosity`，其中 `standard` 对应 `detail=summary`，`compact` 和 `diagnostic` 同名。两个参数冲突时返回 `INVALID_INPUT`。

### 推荐调用示例

直接调用目标工具即可，无需先调 `java_status`；名称有歧义时从返回的候选里取 `symbolId` 再调用：

```json
{"tool":"java_impact","arguments":{"repoRoot":"/absolute/repo","symbol":"demo.OrderService#create","semanticPolicy":"auto"}}
{"tool":"java_impact","arguments":{"repoRoot":"/absolute/repo","anchors":[{"file":"src/main/java/demo/OrderService.java","line":42,"column":18}],"semanticPolicy":"auto"}}
```

需要强语义符号查询或排障诊断字段时：

```json
{"tool":"java_symbol","arguments":{"repoRoot":"/absolute/repo","query":"OrderService","backend":"jdt"}}
{"tool":"java_status","arguments":{"repoRoot":"/absolute/repo","start":false,"detail":"diagnostic"}}
```

### 使用要点

- **冷启动与 `INDEX_NOT_READY`**。当 `java_status(start=false)` 返回 `indexPreparation.state=NOT_STARTED` 时，直接发起静态 `java_symbol` 查询或 `java_impact(semanticPolicy=fast)` 以启动索引。遇到 `retryable=true` 的 `INDEX_NOT_READY`，可先用原生搜索继续任务，等待 `retryAfterMs` 后按 `nextAction` 查询状态。确认 `indexView.snapshotId` 存在且状态为 `FRESH` 或 `STALE` 后重试原调用。若为 `UNAVAILABLE`，检查 `indexPreparation.lastError`。
- **输入错误**。遇到 `INVALID_INPUT` 时按提示修正参数。`DISCOVERY_UNSUPPORTED` 表示静态查询不支持该表达式，可按提示改用原始名称。
- **先静态后 JDT**：先用 `java_symbol(operation=query)` 定位声明，再读源码或传给 `java_impact`；只有需要精确 references、hover 或 implementation 时才走 JDT。默认不要在每次查询后调用 `java_runtime(action=shutdown)`，让 idle TTL 自动回收以复用 workspace 和磁盘索引。
- **部分结果语义**：请检查 `indexView.state`、`scopeState`、`selectionLimited` 和 `truncated`；状态为 `PARTIAL` 或 `NOT_READY` 时，未命中不代表符号不存在。
- **方法键与源集**：方法声明键为 `method:v3:<owner>#signature`（`identityVersion=3`、`factsRevision=8`），旧 method key 返回 `REJECTED` 并提示重新用 `java_symbol(operation=query)` 定位；Gradle 显式注册的集成测试源集可用 `sourceSet=integrationTest` 查询。
- **实验开关**：`java_symbol` 的 `operation=outline` 与 `operation=evidence` 默认关闭（不在 `tools/list` 中，见 [post-ilv2 决策](docs/post-ilv2/decisions.md)）。如需开启，在 owner 进程环境设置 `JAVA_LSP_EXPERIMENTAL_SYMBOL_OPS=1` 并重启 owner。

## 配置

`projects.json` 示例：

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

最常用环境变量：

| 变量 | 说明 |
| --- | --- |
| `CODEX_JAVA_LSP_RUNTIME_DIR` | 安装和升级默认使用 `~/Library/Application Support/codex-java-lsp-ilv2`，包含 immutable release、`current` symlink 与 daemon `state/`。 |
| `CODEX_JAVA_LSP_LOG_DIR` | daemon stdout/stderr 日志目录，默认 `~/Library/Logs/codex-java-lsp-ilv2`。 |
| `CODEX_JAVA_LSP_LAUNCH_AGENT_LABEL` | LaunchAgent 标识，默认 `com.lky.codex-java-lsp-ilv2`。 |
| `JAVA_LSP_PROJECTS_JSON` | 覆盖 `projects.json` 路径。 |
| `JAVA_LSP_CACHE_BASE` | 覆盖统一 cache base；安装器默认 `~/Library/Caches/codex-java-lsp-ilv2`。 |
| `JDTLS_BIN` | 指定 `jdtls` 可执行文件。 |
| `JDTLS_JAVA_HOME` | 指定运行 JDT LS 的 Java home。 |
| `JAVA_LSP_PROJECT_JAVA_HOME` | 指定默认项目 JDK（单仓库可用 `JAVA_LSP_PROJECT_JAVA_HOME_<ALIAS>`）。 |
| `JAVA_LSP_JDTLS_XMX` | 覆盖 JDT LS heap，例如 `2g`。 |
| `JAVA_LSP_MAX_ACTIVE_REPOS` | 限制同时活跃的 JDT LS repo 数（32GB 机器默认 `3`）。 |
| `JAVA_LSP_IDLE_TTL_MS` | repo 空闲后自动停止 JDT LS 的时间（32GB 机器默认 `2700000`）。 |

完整环境变量列表（按子系统分组）、缓存收割（`npm run cache:harvest`）与 32GB 默认资源策略见 [配置参考](docs/reference/configuration.md)。

## 开发与验证

> **隔离硬门禁**：在线 MCP/LSP 正在运行时，禁止在本 checkout 执行 `npm run build`、`npm run clean` 或裸 `node dist/<benchmark-or-smoke>.js`。开发验证必须通过 `scripts/run-isolated-node.sh` 在隔离运行根执行；`check-codex-mcp.sh` 是在线服务运维检查，不属于隔离开发验证。只有在确认当前 checkout 未被在线 runtime 使用时，才执行 `npm ci`、`npm run build` 或清理命令。

开发阶段按需运行隔离编译或定向测试：

```bash
sh scripts/run-isolated-node.sh scripts/run-isolated-validation.mjs --profile compile
sh scripts/run-isolated-node.sh scripts/run-isolated-validation.mjs --profile targeted -- node --test scripts/ilv2-mac-release.test.mjs
```

仅需开发全测时显式使用 `--profile full --development-only`（不生成生产回执）。准备正式发布时直接按 [MAC-17 安装与发布合同](docs/operations/mac-17-release.md) 执行签名验收。

在线服务健康与 smoke 检查：

```bash
./check-codex-mcp.sh --fast
./check-codex-mcp.sh --smoke --repo-root /absolute/path/to/java-repo
./check-codex-mcp.sh --smoke --repo-root /absolute/path/to/java-repo --require-lsp
./check-codex-mcp.sh --stdio-smoke --repo-root /absolute/path/to/java-repo
```

Benchmark 与 Task36 验证入口见 [基准测试与 Task36 验证入口](docs/reference/benchmarks.md)。

## 故障排查

- `codex-java-lsp currently supports macOS only`：当前平台不是 macOS，回退到 `rg`、build、日志证据。
- `jdtls not found`：执行 `brew install jdtls`，或设置 `JDTLS_BIN`。
- `Missing dist/server.js`：若该 checkout 没有被在线服务使用，可运行 `npm run build`；在线服务场景只运行 `npm run build:isolated` 做源码验证，用户级 runtime 通过 `./install-runtime.sh` 重新安装。
- `HTTP daemon down`：运行 `daemonctl.sh status` 检查 LaunchAgent、固定端口与 daemon stderr log；不要直接再起一个随机端口的生产 daemon。
- `HTTP daemon build SHA differs from current release`：停止 daemon 后执行 `daemonctl.sh restart`；若仍失败执行 `daemonctl.sh rollback-release`。
- `Project root is not LSP-enabled`：用 `register-alias.sh --enable-lsp <id> <absolute-root>` 显式启用。
- `Multiple enabled aliases share this Git common-dir`：为当前 worktree 单独注册绝对路径，消除 family 继承歧义。
- `No idle Java LSP runtime available`：降低并发、关闭空闲 repo，或调整 `JAVA_LSP_MAX_ACTIVE_REPOS`。
- `Deadline exceeded before runtime.create`：repo 级 `java_status` 是 15s 预算。若仍超时，等几秒再调一次（create 在后台继续）；不要为了「不超时」乱传 `deadlineMs=120000`。
- `Too big … readPlanMaxItems` / `deadlineMs`：省略这两个字段，或分别 ≤30 / ≤15000。不要用旧记忆里的 80 / 120000。
- hook 没有 `JAVA_LSP_ADVISOR`：cwd 既未启用 LSP 也不在 Maven/Gradle Java 构建根内（或存在 Git worktree family 冲突），或 prompt 指向非 Java 文件且未命中强 Java 信号。工具仍可用，模型可直接调 `java_symbol` / `java_impact`。

## 安全说明

- MCP tools 不会写入目标 Java repo。
- JDT LS 可能读取项目配置并执行语言服务器需要的导入流程；不要对不可信 repo 启用 LSP。
- 不要在公开 issue 中粘贴私有路径、源码片段、日志中的 token 或企业内部包名。
- 发现安全问题时，优先通过 GitHub Security Advisory 或私有渠道报告；不要先公开 PoC。

## 贡献规范

- 这是单用户项目，不接受外部功能需求；以下规范约束作者自己的改动。
- 保持改动小而可审阅；不要为单次需求提前抽象。
- 不要扩大 5 个 public tools 的工具面，除非 issue 或设计说明给出明确需求。
- 优先补定向测试：repo 解析、worktree 继承、资源限制、JDK 解析、JavaIndex coverage/freshness、tool handler 行为。
- 独立 PR 走 `gate:pr`。发布提交在定向验证通过且获得本地提交授权后生成，按 [MAC-17 安装与发布合同](docs/operations/mac-17-release.md) 一次完成正式验收。验收失败不得发布。
- 贡献代码默认按 Apache License 2.0 授权，除非贡献者在提交中明确说明更严格且兼容的授权边界。

## 许可证

本项目采用 [Apache License 2.0](LICENSE)。

使用、复制、修改、分发本项目时需要遵守 Apache-2.0 的核心约束：

- 保留版权声明、许可证文本和已有 NOTICE 内容。
- 修改过的文件应按许可证要求保留显著的变更说明。
- Apache-2.0 包含专利授权和专利诉讼终止条款。
- Apache-2.0 不授予项目名称、商标、服务标识或产品名的使用权。
- 本项目按 “AS IS” 提供，不提供明示或默示担保。
- 第三方依赖保留其各自许可证；分发时需要同时满足第三方许可证要求。

## 延伸文档

- [HANDOFF.md](HANDOFF.md) — 当前部署版本与任务边界
- [MAC-17 安装与发布合同](docs/operations/mac-17-release.md) — 签名验收、原地升级、launchd、canary 与回滚
- [配置参考](docs/reference/configuration.md) — 完整环境变量表、缓存收割与 32GB 默认资源策略
- [基准测试与 Task36 验证入口](docs/reference/benchmarks.md) — 隔离 benchmark、三仓矩阵与 Task36 套件
- [等预算评测方法](scripts/README.md#同预算比较-java-查询) — 脚本索引与同预算检索对比
- [README 历史归档（2026-11-16 前）](docs/archive/readme-history-2026-11-16.md) · [README 历史归档（2026-12-26）](docs/archive/readme-history-2026-12-26.md)
