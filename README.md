# codex-java-lsp-mcp

![License: Apache-2.0](https://img.shields.io/badge/License-Apache--2.0-blue.svg)
![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22-43853c.svg)
![Platform](https://img.shields.io/badge/platform-macOS-lightgrey.svg)

`codex-java-lsp-mcp` 是面向 coding agent 的 Java-only 本地代码智能服务。定位是**不需要构建、不需要 IDE 的 Java 结构事实与框架关系**：符号在哪、长什么样，改它会碰到哪些 Spring 装配、DTO/字段映射和配置，并给出受 token 预算约束的 `readPlan`。事实来自 Tree-sitter 增量索引与封存 SQLite 快照。调用方和实现类是静态候选，需核实源码。

**单用户项目。** 只为作者本人在自己的 Mac 上使用而维护：不做多用户、鉴权、跨平台或版本兼容承诺，不提供安装支持。代码按 Apache-2.0 公开，欢迎阅读和自行改用。

它不是完整 IDE，也不是通用语言平台。项目边界以 canonical `repoRoot` 和 `repoHash` 为准，`projectId` 只作为 alias/display name；所有请求都受绝对 deadline、仓库边界和完整性状态约束。

生产运行 ILV2 单 owner 与不可变 workspace snapshot。固定签名 native launcher 持有 canonical cache root 的 fd4 锁后直接 exec 冻结 Node；stdio 只转发到同一 owner。当前部署版本和任务边界只看 [HANDOFF](HANDOFF.md) 开头两节。

## 目录

- [核心能力与设计边界](#核心能力与设计边界)
- [环境要求](#环境要求)
- [快速开始](#快速开始)
- [项目预热](#项目预热)
- [工作区预热](#工作区预热)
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
- `java_impact` 结合静态调用和类型关系、框架/XML 证据与有界 streaming `rg`，输出候选、阅读计划和证据缺口。
- JDT LS 已退役。`java_symbol` 查询静态声明，`java_impact` 查询静态影响面。旧 JDT 操作收到迁移提示。
- 所有工具只读目标 Java 仓库。一个 canonical cache root 对应一个 owner，stdio 转发到同一共享 HTTP owner。每个 worktree 使用各自验证过的 workspace binding。
- 非目标：非 Java 语言索引、替代 Maven/Gradle 编译、远程/共享可变索引、任意图查询 API、自动修改目标仓库，以及用 partial evidence 伪装完整答案。

## 环境要求

- macOS。目前 `run.sh` 和检查脚本会在非 macOS 平台直接退出。
- Node.js `>=22` 和 npm。
- Codex CLI，且可执行 `codex mcp`。
- 源码构建需要 macOS 命令行开发工具。`java_impact` 的文本检索使用 `rg`。正式安装使用冻结 Node 和签名 native launcher。

## 快速开始

1. **检查已安装的 runtime 与 Codex MCP 注册状态**。未指定 runtime 时，检查脚本优先读取 ILV2 状态，仅在旧版状态单独存在时回退到 `codex-java-lsp-mcp`。

```bash
./check-codex-mcp.sh --fast
```

2. **本地隔离编译验证**（使用冻结的 `ILV2_NODE_BIN` 和 `ILV2_RUNTIME_MANIFEST`，在已登记的隔离运行根执行）：

```bash
sh scripts/run-isolated-node.sh scripts/run-isolated-validation.mjs --profile compile
```

3. **调用静态工具或配置预热**：见下文 [项目预热](#项目预热) 与 [Public MCP Tools](#public-mcp-tools)。

> 正式安装、签名验收（`--profile full --release-sha`）、原地升级（`install-runtime.sh --upgrade`）、launchd plist 与回滚合同已独立归档至 [MAC-17 安装与发布合同](docs/operations/mac-17-release.md)。

## 项目预热

固定一个仓库用于静态索引预热。

```bash
"$HOME/Library/Application Support/codex-java-lsp-ilv2/register-alias.sh" \
  --pin my-java-app /absolute/path/to/my-java-app \
  --layout-profile maven-reactor
```

取消预热并保留 alias。

```bash
"$HOME/Library/Application Support/codex-java-lsp-ilv2/register-alias.sh" \
  --unpin my-java-app /absolute/path/to/my-java-app
```

`layoutProfile` 可选 `ddd-gradle`、`maven-reactor` 或 `generic-java`。索引查询无需注册 alias。

每次调用都显式传当前 worktree 的绝对 `repoRoot`，不需要先调 `java_status`。daemon 从入参 `repoRoot` 向上找构建根（Gradle settings，或最外层 Maven 聚合 `pom.xml`）：普通仓库和独立目录的 worktree 就是它本身；worktree 放在另一个 Maven/Gradle 工程目录之下时可能解析成外层工程，这种布局先用 `java_status` 核对返回的 `repoRoot`。静态结果的 `indexView` 标明所用的索引视图（`workspaceId`、snapshot、新鲜度 `state`）。

### Worktree 规则

- 预热和缓存保护按规范化绝对根生效。多个 alias 指向同一根时，任一选中即预热。需要长期保护独立 worktree 时，注册该 worktree 的绝对路径。
- 每个 worktree 保有自己的 canonical `repoRoot`、`repoHash`、代次和 workspace binding。相容内容可按快照复用合同验证后复用。

## 工作区预热

在已登记的 Java 主仓目录中，使用配套的 [Git Twig Fork](https://github.com/lkyprogramer/git-twig) 创建工作区。主仓无需固定。

```bash
git twig new -b feature/demo "$HOME/.codex/worktrees/demo" HEAD
```

- Git Twig 负责检出提交树、校验 Git 对象、生成独立 Git index 和 APFS 克隆。首次建立私有模板。相同提交树复用模板。主仓文件和暂存区不会进入模板。
- MCP 从用户目录 `~/.local/bin/git-twig` 启动文件提供程序。HTTP 请求不能指定可执行文件或清单。MCP 校验回执、构建指纹和索引成员。索引不匹配时保留检出结果并重新验证索引。
- 支持 `-b <新分支>`、`-d` 和 `--detach`。主仓需要已验证快照。起点须与主仓 HEAD 同树。目标目录须尚未创建。主仓、缓存和目标目录须位于同一 APFS 卷。owner 在私有缓存中只保留最近一份 Twig 模板的凭证。切换提交树时只复用模式和对象一致的普通文件。重启后 Twig 校验清单和文件元数据，owner 重新核对当前索引，校验通过可复用模板。凭证丢失或权限掩码变化时重建。模板异常时本次走普通创建路径，下次重建。
- 原有 `scripts/new-java-worktree.sh` 入口仍可使用。测试配套版本时，在隔离验证环境中设置 `TEST_TWIG` 为候选可执行文件的绝对路径。
- 创建器用 `--no-checkout` 登记并安装独立 Git index；暂存的 `checkout` 与 `index` 放在 `.java-worktree-XXXXXX` 下的私有子目录中，因此目标工作区命名为 `index` 或 `checkout` 也可正常走受管继承路径。发布目标目录前先启动临时监听。监听接管后，创建器最多等 200 ms 让首次绑定完成。超时后校验继续在后台执行。收到 `watching` 仅表示目标监听已接管。关闭受管创建可设置 `JAVA_LSP_WORKTREE_INHERIT=0`。
- 设置 `JAVA_LSP_WORKTREE_TRACE=1` 时，所有诊断信息均以 `[java-worktree] <reason>` 输出到 `stderr`（`stdout` 严格保留给协议标记 `fallback` / `register`）：包括包装脚本跳过受管路径（`managed-skipped: no-checkout|prewarm-disabled|inherit-disabled|helper-missing|non-macos|node-missing|twig-no-checkout-unsupported`）与回退（`fallback: using git ...`）、全部本地预检回退原因（`unsupported-arguments`、`invalid-destination-or-ref`、`owner-endpoint-unavailable`、`not-primary-worktree`、`ineligible-target-path`、`native-capability-probe-failed`、`unsupported-filesystem`、`invalid-prepare-response`）、daemon 拒绝原因（如 `no-verified-base`、`policy-or-head-changed`、`checkout-unavailable`），以及后台通知失败（`notify-failed: ...`）。
- 有检出 hook、属性转换、稀疏检出、未验证基线等情况时走普通入口。Git 登记后出现故障（如 `checkout-changed`、`unexpected-registration`、`checkout-exchange-failed`、`tree-or-destination-changed`、`destination-occupied`、`destination-identity-changed`）时不会再次创建，脚本会在 `stderr` 输出暂存/登记路径、可读原因说明以及恢复命令：先执行 `git worktree list --porcelain` 核实登记情况，若仍处于已登记状态再按提示执行 `git worktree remove --force -- <path>` 清理。交接失败不会撤销已完成的检出。
- 普通入口成功检出后，后台通知进程先给立即查询留出 250 ms，再校验工作区并通知现有 owner。Git 不等待通知。仅注册、无已检出的 Java 文件、主仓未登记、owner 未启动或繁忙时，由首次查询按需准备。
- 预热只核验本工作区，零差异时绑定已验证的快照。无自身绑定且无兼容快照时，后台不计算源码哈希。发现差异时，首次查询可以接管同一跟踪器保留的未提交清单。事件、根身份、布局、构建输入或绑定变化时重新核验。首次查询重新选库，必要时按原调度规则构建。未查询的跟踪器在首次尝试结束后最多保留 60 秒，期间不重复扫描。首次查询恢复正常闲置策略。
- 创建方自行执行原命令时，仅在成功检出后调用一次 `"$runtime/current/scripts/new-java-worktree.sh" --notify "$target"`。使用本次创建的确切路径。跳过失败和 `--no-checkout`。包装脚本创建时无需再通知。
- 直接使用 Git、Twig 或其他客户端创建工作区不会触发通知。脚本不改 Git 配置、Git hook 或目标仓库。设置 `JAVA_LSP_WORKTREE_PREWARM=0` 可只执行创建。自定义安装可指定 `CODEX_JAVA_LSP_RUNTIME_DIR` 或 `JAVA_LSP_CACHE_BASE`。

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

- hook 识别 Java 构建根并提供静态工具入口。非 Java 仓库或无 Java 信号的提示静默放行（`{"continue":true}`）。
- 支持中英双语触发词。强 Java 信号直接触发，通用编码词仅在不指向非 Java 文件时触发。
- 动态提示包含 `repoRoot` 与 `java_symbol`、`java_impact` 入口。hook 不启动服务，也不阻断 shell 或 `rg`。
- 入口脚本 `run-hook-gate.sh` 优先从 `$RUNTIME_DIR/state/daemon.env` 解析 `NODE_BIN` / `ILV2_NODE_BIN`，不可用时 fail-open 返回 `{"continue":true}` 并以 0 退出。

## Public MCP Tools

| 工具 | 行为 |
| --- | --- |
| `java_status` | 无仓库选择器时读取 daemon 状态。指定仓库时只读内存中的 workspace view、快照和索引准备状态。`start=true` 返回 `started:false` 和退役说明。用 `detail=summary` 看布局和代次，`detail=diagnostic` 取排障详情。 |
| `java_impact` | 用 `symbol`、`file`/`line`/`column` 或 `anchors[]` 生成静态候选与阅读计划。`auto`（默认）和 `fast` 均返回 `semantic.used=false`，原默认期限分别为 3 秒和 2 秒，`minimal` 的 `fast` 为 1.5 秒。`required` 返回 `JDT_REMOVED`。 |
| `java_symbol` | 默认在提供 `query` 时查询静态声明。`detail=locate` 返回声明位置，`detail=compact` 保留 `symbolId`。`backend=jdt`、`operation=position`、`operation=references` 返回 `JDT_REMOVED`，包含根据文件位置推断 `position` 的旧调用。 |
| `java_diagnostics` | 参数校验通过后返回 `JDT_REMOVED`。编译诊断可由项目自身的构建流程提供。 |
| `java_runtime` | 合法的 `restart`、`shutdown` 及携带 `clearCache` 的旧控制请求返回 `JDT_REMOVED`。共享 HTTP 继续拒绝 `all=true`。 |

五个工具均接受 `detail=compact|summary|diagnostic`。`java_symbol` 仅在静态 `operation=query` 时额外支持 `detail=locate`。`java_impact` 兼容旧参数 `verbosity`，其中 `standard` 对应 `detail=summary`，`compact` 和 `diagnostic` 同名。两个参数冲突时返回 `INVALID_INPUT`。

### 推荐调用示例

直接用 `java_symbol` 定位声明。有歧义时选中候选并用其 `symbolId` 调用 `java_impact`。查调用方时可加 `taskKeywords`，并核实调用表达式、接收者类型和重载。

```jsonl
{"tool":"java_symbol","arguments":{"repoRoot":"/absolute/repo","operation":"query","query":"demo.OrderService#create","detail":"compact"}}
{"tool":"java_impact","arguments":{"repoRoot":"/absolute/repo","symbol":"demo.OrderService#create","semanticPolicy":"fast","taskKeywords":["调用方"]}}
{"tool":"java_impact","arguments":{"repoRoot":"/absolute/repo","anchors":[{"file":"src/main/java/demo/OrderService.java","line":42,"column":18}]}}
{"tool":"java_status","arguments":{"repoRoot":"/absolute/repo","start":false,"detail":"diagnostic"}}
```

### 使用要点

- **冷启动与 `INDEX_NOT_READY`**。当 `java_status(start=false)` 返回 `indexPreparation.state=NOT_STARTED` 时，直接发起静态 `java_symbol` 查询或 `java_impact(semanticPolicy=fast)` 以启动索引。遇到 `retryable=true` 的 `INDEX_NOT_READY`，可先用原生搜索继续任务，等待 `retryAfterMs` 后按 `nextAction` 查询状态。确认 `indexView.snapshotId` 存在且状态为 `FRESH` 或 `STALE` 后重试原调用。若为 `UNAVAILABLE`，检查 `indexPreparation.lastError`。
- **输入错误**。遇到 `INVALID_INPUT` 时按提示修正参数。`DISCOVERY_UNSUPPORTED` 表示静态查询不支持该表达式，可按提示改用原始名称。
- **退役操作**。`JDT_REMOVED` 是不可重试错误。静态候选不覆盖完整的动态分派、生成代码和编译诊断。
- **影响计划预算**。通常省略 `readPlanMaxItems` 和 `deadlineMs`。显式值的上限分别为 30 个文件和 15000 毫秒。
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
      "pinned": true,
      "layoutProfile": "maven-reactor"
    }
  ],
  "defaults": {}
}
```

预热读取优先级是 `pinned ?? lspEnabled ?? false`。升级保留旧配置。

最常用环境变量。

| 变量 | 说明 |
| --- | --- |
| `CODEX_JAVA_LSP_RUNTIME_DIR` | 安装和升级默认使用 `~/Library/Application Support/codex-java-lsp-ilv2`，包含 immutable release、`current` symlink 与 daemon `state/`。 |
| `CODEX_JAVA_LSP_LOG_DIR` | daemon stdout/stderr 日志目录，默认 `~/Library/Logs/codex-java-lsp-ilv2`。 |
| `CODEX_JAVA_LSP_LAUNCH_AGENT_LABEL` | LaunchAgent 标识，默认 `com.lky.codex-java-lsp-ilv2`。 |
| `JAVA_LSP_PROJECTS_JSON` | 覆盖 `projects.json` 路径。 |
| `JAVA_LSP_CACHE_BASE` | 覆盖统一 cache base；安装器默认 `~/Library/Caches/codex-java-lsp-ilv2`。 |
| `JAVA_LSP_MAX_RUNTIME_ENTRIES` | 静态工作区 runtime entry 上限，默认 16。 |
| `JAVA_LSP_IDLE_TTL_MS` | 静态 runtime entry 的闲置回收时间。 |
| `JAVA_LSP_STATIC_WORKTREE_GC` | 默认关闭。`observe` 只记闲置解绑候选，`enforce` 执行到期解绑。 |

完整静态环境变量和缓存维护见 [配置参考](docs/reference/configuration.md)。

## 开发与验证

> **隔离硬门禁**：在线 MCP 正在运行时，禁止在本 checkout 执行 `npm run build`、`npm run clean` 或裸 `node dist/<benchmark-or-smoke>.js`。开发验证必须通过 `scripts/run-isolated-node.sh` 在隔离运行根执行；`check-codex-mcp.sh` 是在线服务运维检查，不属于隔离开发验证。只有在确认当前 checkout 未被在线 runtime 使用时，才执行 `npm ci`、`npm run build` 或清理命令。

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
./check-codex-mcp.sh --stdio-smoke --repo-root /absolute/path/to/java-repo
```

Benchmark 与 Task36 验证入口见 [基准测试与 Task36 验证入口](docs/reference/benchmarks.md)。

## 故障排查

- `codex-java-lsp currently supports macOS only`：当前平台不是 macOS，回退到 `rg`、build、日志证据。
- `Missing dist/server.js`：若该 checkout 没有被在线服务使用，可运行 `npm run build`；在线服务场景只运行 `npm run build:isolated` 做源码验证，用户级 runtime 通过 `./install-runtime.sh` 重新安装。
- `HTTP daemon down`：运行 `daemonctl.sh status` 检查 LaunchAgent、固定端口与 daemon stderr log；不要直接再起一个随机端口的生产 daemon。
- `HTTP daemon build SHA differs from current release`：停止 daemon 后执行 `daemonctl.sh restart`；若仍失败执行 `daemonctl.sh rollback-release`。
- `Too big … readPlanMaxItems` / `deadlineMs`：省略这两个字段，或分别 ≤30 / ≤15000。不要用旧记忆里的 80 / 120000。
- hook 没有 `JAVA_LSP_ADVISOR`：当前目录未识别为 Java 项目，或输入没有匹配 Java 提示规则。工具仍可用，模型可直接调 `java_symbol` / `java_impact`。

## 安全说明

- MCP tools 不会写入目标 Java repo。
- 不要在公开 issue 中粘贴私有路径、源码片段、日志中的 token 或企业内部包名。
- 发现安全问题时，优先通过 GitHub Security Advisory 或私有渠道报告；不要先公开 PoC。

## 贡献规范

- 这是单用户项目，不接受外部功能需求；以下规范约束作者自己的改动。
- 保持改动小而可审阅；不要为单次需求提前抽象。
- 不要扩大 5 个 public tools 的工具面，除非 issue 或设计说明给出明确需求。
- 优先补定向测试：repo 解析、worktree 隔离、资源限制、JavaIndex coverage/freshness、tool handler 行为。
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
- [基准测试与 Task36 验证入口](docs/reference/benchmarks.md) — 隔离 benchmark、三仓矩阵与 Task36 套件
- [等预算评测方法](scripts/README.md#同预算比较-java-查询) — 脚本索引与同预算检索对比
- [README 历史归档（2026-11-16 前）](docs/archive/readme-history-2026-11-16.md) · [README 历史归档（2026-12-26）](docs/archive/readme-history-2026-12-26.md)
