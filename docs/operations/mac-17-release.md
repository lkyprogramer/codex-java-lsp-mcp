# MAC-17 安装与发布合同

本文档定义 `codex-java-lsp-mcp` 在 macOS 上的 ILV2 正式安装、签名验收、原地升级、launchd 托管与回滚合同。日常开发上手见 [README.md](../../README.md)，完整环境变量说明见 [配置参考](../reference/configuration.md)。

## 首装、原地升级与验收流程

首次安装使用 `./install-runtime.sh --sealed-release <sealed-release.json> <sha256>`，适用于新的 runtime 目录和 LaunchAgent。已有 ILV2 owner 通过 `./install-runtime.sh --upgrade --sealed-release <sealed-release.json> <sha256>` 原地升级。安装器先校验封存候选，再用隔离端口执行 smoke，通过后切换固定端口。升级与回滚保留缓存、工作区别名和前序版本所需的外部依赖。[2026-11-18 生产升级与 stats 验收](../index-lifecycle-v2/mac/mac-17/production-upgrade-2026-11-18.md)

**发布只在验收时跑一次签名 full。** 迭代先做定向验证。准备完整验收时先取得本地提交授权，把本次变更固定到 `main`。未授权时在 full 前询问。使用独立、干净的 `main` 发布 checkout，保留原工作区的无关文件。签名验收不安装、不推送。

使用冻结的 `ILV2_NODE_BIN` 和 `ILV2_RUNTIME_MANIFEST`，不设 `JAVA_LSP_ISOLATED_VALIDATION`。同一完整 SHA 优先恢复已登记的 `ILV2_RUN_ROOT`，首次验收可用 `$ILV2_WORK_ROOT/runs/upgrade/$SHA`。见[运行根登记](../deep/ilv2-mac-manual/verification.md)和[封存复用、失败定位和耗时基线](../index-lifecycle-v2/mac/mac-17/release-latency.md)。

完整测试中的 MAC-10 修复验证需要冻结 JDK。将 `ILV2_TOOLCHAINS` 指向已登记的工具链清单，按清单中的 `javaHome` 设置 `JAVA_HOME`。该依赖仅供验收脚本编译测试样例。安装和运行静态服务无需 JDK 或 JDT。

新构建在创建 `prepare-started.json` 前检查目录、可执行文件和登记摘要。已有成功回执或完整的 `seal-proof.json` 时，使用对应提交原有的发布 checkout 复核，无需重新配置 JDK。只有证明且回执尚未发布时，同根执行原验收命令可补写回执。已开始构建但没有完整证明的失败轮留存现场，不能拼接或补跑。

验收期间，可在同一发布 checkout 读取当前阶段、正在执行的测试文件和已完成用例数。

```sh
sh scripts/run-isolated-node.sh scripts/ilv2-mac-release-timeline.mjs "$ILV2_RUN_ROOT"
```

两组测试仍依次串行执行。原始 TAP 与逐文件事件分别保存在 `raw/validation/upgrade/`，准备命令的双流日志在 `prepare-commands/`，阶段记录在 `release-events.jsonl`。保留整个登记根。控制器核对命令、TAP、文件事件、清理和签名后才发布证明。新版本的直接安装入口也需要匹配的成功回执。旧回执沿用原始 checkout 的校验逻辑。

1. 正式验收时设好 `ILV2_CODESIGN_IDENTITY`、`ILV2_CODESIGN_KEYCHAIN`，指定 `TMPDIR="$ILV2_RUN_ROOT/tmp"` 和 `ILV2_EVIDENCE_ROOT="$ILV2_RUN_ROOT/raw"`。传入完整提交，执行一次：

   ```sh
   sh scripts/run-isolated-node.sh scripts/run-isolated-validation.mjs --profile full --release-sha "$SHA"
   ```

   该命令直接调用 `ilv2-mac-release.mjs prepare`，包含 `npm ci`、hygiene、lint、编译、稳定签名、全部 dist 和脚本测试及 stdio smoke。无需再串跑本地 compile、PR 或其他 full。确认 `seal-result.json` 为 PASS，保存输出的 `gitSha`、`receipt` 路径和 `sealedRelease.sha256`，保留运行根、发布 checkout 和依赖。同一运行根重复验收只复核成功回执。若提交或产物发生变化，原回执不能用于新候选。

2. 已有正式安装时，获准上线后在相同发布环境中直接传入已验收的 SHA 和摘要：

   ```sh
   sh scripts/run-isolated-node.sh scripts/ilv2-mac-release.mjs deploy "$SHA" "$SEAL_SHA256"
   ```

   缺少回执或身份不符时停止，不触发重新构建。安装器负责切换前后两次 smoke。切换后核对业务查询及 `daemonctl.sh stats --since 1d`，按授权单独打标签。回滚用 `daemonctl.sh rollback-release`。

   首次正式安装时，在相同发布环境中将封存凭证绝对路径与摘要交给 `install-runtime.sh --sealed-release`。使用该命令前确认目标为新 runtime 和预定的固定端口。

   首装在候选物料化或 canary 阶段失败时，安装器已创建 runtime 目录。先保存错误和其 `state/candidate-*.log`。核对目标 LaunchAgent 未加载、目标 plist 未创建，且 runtime 内没有 `current` 链接与 `state/daemon.env`。核对通过后，将本次失败的 runtime 目录完整移动至同级留档目录，再用同一已验收凭证重试首装。已有 `current`、daemon 状态或 LaunchAgent 时，先检查切换和回滚结果，保留现场配置。

## 静态运行时与隔离安装

安装需要冻结 Node 和已签名的 native launcher。项目 JDK、JDT LS、私有 Gradle 和 JAR 索引已退出安装合同。旧的 `--prepare-gradle`、`--install-with-gradle` 会在检查运行环境前报告迁移命令。

隔离封存安装设置 `JAVA_LSP_ISOLATED_VALIDATION=1`，使用已登记的运行根、私有 HOME 和路径、隔离 LaunchAgent label 以及独立的固定端口。首装默认选择临时候选端口，也可用 `--canary-port` 指定；`--preflight-runtime` 只核验冻结 Node。隔离构建签名需显式设置 `ILV2_CODESIGN_KEYCHAIN`。仅 codesign 签名子进程使用账户 HOME 查找身份。Codex MCP registration 由调用方管理。

## Runtime 路径默认值与目录结构

- 安装与升级默认使用 `~/Library/Application Support/codex-java-lsp-ilv2`、日志目录 `~/Library/Logs/codex-java-lsp-ilv2` 和 label `com.lky.codex-java-lsp-ilv2`。可分别通过 `CODEX_JAVA_LSP_RUNTIME_DIR`、`CODEX_JAVA_LSP_LOG_DIR`、`CODEX_JAVA_LSP_LAUNCH_AGENT_LABEL` 覆盖。
- `--upgrade` 只用于已有的受管 ILV2 runtime。自定义安装须指定与原安装一致的路径和 label。正式安装复用 38456 端口前，须先停止并禁用旧版 LaunchAgent。
- 未显式指定 runtime 时，`check-codex-mcp.sh` 和源码仓库中的 `install-hook.sh` 优先查找 ILV2，仅在缺少 ILV2 且检测到旧版时回退到 `codex-java-lsp-mcp`。已安装的 `install-hook.sh` 默认使用自身所在目录。
- 已有 `daemon.env`/`current` 却没有 verified launcher bundle 时，安装器在停服前拒绝。旧生产 runtime、cache 和 state 保留。未来生产切换须另行批准具体 SHA/digest、固定 launcher 路径、label、端口和停用步骤。

```text
~/Library/Application Support/codex-java-lsp-ilv2/
  launcher/
    package.json
    bundle-artifacts.json
    dist/native/{ilv2-mac,manifest.json}
    dist/mac-platform/{owner-lock-guard,owner-lock,clonefile,native-protocol,native-exec}.js
  releases/<build-id>/
  current -> releases/<build-id>
  state/{daemon.env,runtime.json,previous-current,rollback-<build-id>/}
  run-daemon.sh
  run.sh
  run-hook-gate.sh
  install-hook.sh
  register-alias.sh
  daemonctl.sh
```

## launchd、缓存与 Canary 约束

launchd Program 直接指向固定 `launcher/dist/native/ilv2-mac`；HTTP entry 指向具体 immutable release。完整 bundle 校验文件集合、权限、hash、native/runtime 身份及实际稳定签名。升级保持 launcher 绝对路径与签名身份。plist 使用 `RunAtLoad=true`、`KeepAlive={SuccessfulExit=false}`、`ThrottleInterval=1`、`AbandonProcessGroup=false`；native owner 最多等待锁 5 秒，锁忙以非零状态退出。

默认新缓存是 `~/Library/Caches/codex-java-lsp-ilv2`。service-state 固定为该 runtime 的 `state/`。Canary 使用独立 cache、state 和 HOME。冻结 Node 采用默认堆策略。

## 切换、回滚与 `daemonctl.sh`

安装先校验封存候选，用私有 Java fixture 执行静态查询，再备份前序状态、停止旧 job、替换完整 bundle/env/plist/current，最后启动并执行固定端口 smoke。旧版升级在停服后用已安装私有 Gradle home 的 daemon 日志和系统进程身份核验遗留进程。若同域 daemon 仍在运行或无法确认进程身份，安装器会中止切换。旧发布指针与配置保持原样，旧服务此时已停止。确认旧私有 daemon 退出后，依次执行旧安装目录下的 `./daemonctl.sh start` 和 `./daemonctl.sh smoke`。确认旧版 `/readyz` 恢复，再用同一份封存回执重试 deploy。

升级后的 env 和 plist 保留静态配置。原始 env、plist、旧 JDT 和 Gradle 文件继续供前序版本回滚使用。

`daemonctl.sh rollback-release` 在停服前核验备份，恢复完整 bundle、immutable release、env/plist、稳定入口和 predecessor pointer。Cache、state 数据及旧版本外部依赖需要保留至回滚窗口结束。首次安装后执行 release rollback 会在操作服务前返回缺少前序发布的错误。

控制器还支持 `status`、`start`、`stop`、`restart`、`wait-ready`、`smoke`、`stats`。`stats [--since 7d] [--json]` 只读本地工具遥测，按工具和 operation 汇总调用数、成功率、p50/p95、错误码和索引状态。成功的静态 `java_symbol/query` 按样本数汇总精确命中、歧义、未命中，以及候选数和有效源码预览数的 P50。旧记录缺少这些字段时不计入样本。对于 `java_impact`，`plan%` 单列实际返回 `PLAN` 的比例。分母计入工具错误和明确无计划的结果，成功但缺少结果类型的旧记录单列为 `unknown`。stdio 是 owner relay，不创建另一套 runtime。HTTP 只绑定 loopback，提供 `/mcp`、`/healthz`、`/readyz`；浏览器 Origin 默认拒绝。不要把 token、业务源码或完整 tool payload 写入公共材料。

定向单测不能替代真实签名、launchd、TCC 和实际安装验收。历史两小时 canary 只覆盖原候选身份。每次验收以对应的结果记录与候选清单为准。
