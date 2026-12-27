# MAC-17 安装与发布合同

本文档定义 `codex-java-lsp-mcp` 在 macOS 上的 ILV2 正式安装、签名验收、原地升级、launchd 托管与回滚合同。日常开发上手见 [README.md](../../README.md)，完整环境变量说明见 [配置参考](../reference/configuration.md)。

## 原地升级与验收流程

已有 ILV2 owner 可用 `./install-runtime.sh --upgrade --sealed-release <seal.json> <sha256>` 原地升级。安装器先校验封存候选，再用隔离端口 smoke，通过后切换固定端口。升级与回滚保留缓存和私有 Gradle home。[2026-11-18 生产升级与 stats 验收](../index-lifecycle-v2/mac/mac-17/production-upgrade-2026-11-18.md) · [2026-11-17 生产切换与 JDT 冷启动记录](../index-lifecycle-v2/mac/mac-17/production-upgrade-2026-11-17.md)。

**发布只在验收时跑一次签名 full。** 迭代先做定向验证。准备完整验收时先取得本地提交授权，把本次变更固定到 `main`。未授权时在 full 前询问。使用独立、干净的 `main` 发布 checkout，保留原工作区的无关文件。签名验收不安装、不推送。

使用冻结的 `ILV2_NODE_BIN` 和 `ILV2_RUNTIME_MANIFEST`，不设 `JAVA_LSP_ISOLATED_VALIDATION`。同一完整 SHA 优先恢复已登记的 `ILV2_RUN_ROOT`，首次验收可用 `$ILV2_WORK_ROOT/runs/upgrade/$SHA`。见[运行根登记](../deep/ilv2-mac-manual/verification.md)和[封存复用、失败定位和耗时基线](../index-lifecycle-v2/mac/mac-17/release-latency.md)。

1. 正式验收时设好 `ILV2_TOOLCHAINS`、`JAVA_HOME`、`ILV2_CODESIGN_IDENTITY`、`ILV2_CODESIGN_KEYCHAIN`，指定 `TMPDIR="$ILV2_RUN_ROOT/tmp"` 和 `ILV2_EVIDENCE_ROOT="$ILV2_RUN_ROOT/raw"`。传入完整提交，执行一次：

   ```sh
   sh scripts/run-isolated-node.sh scripts/run-isolated-validation.mjs --profile full --release-sha "$SHA"
   ```

   该命令直接调用 `ilv2-mac-release.mjs prepare`，包含 `npm ci`、hygiene、lint、编译、稳定签名、全部 dist 和脚本测试及 stdio smoke。无需再串跑本地 compile、PR 或其他 full。确认 `seal-result.json` 为 PASS，保存输出的 `gitSha`、`receipt` 路径和 `sealedRelease.sha256`，保留运行根、发布 checkout 和依赖。同一运行根重复验收只复核成功回执。若提交或产物发生变化，原回执不能用于新候选。

2. 获准上线后在相同发布环境中直接传入已验收的 SHA 和摘要：

   ```sh
   sh scripts/run-isolated-node.sh scripts/ilv2-mac-release.mjs deploy "$SHA" "$SEAL_SHA256"
   ```

   缺少回执或身份不符时停止，不触发重新构建。安装器负责切换前后两次 smoke。切换后核对业务查询及 `daemonctl.sh stats --since 1d`，按授权单独打标签。回滚用 `daemonctl.sh rollback-release`。

## Gradle 预备与隔离安装选项

隔离安装增加 `--prepare-gradle <plan>`。该计划绑定同一私有 repo、HOME、Gradle home 和冻结工具链。恢复 Eclipse 与 APT 模型后，Gradle 先退出，再固定依赖清单。真实 JDT 验收使用准备后的缓存。该入口要求隔离标记和注册运行根，不切换服务。

安装器支持 `--port`、`--canary-port`、`--preflight-runtime`，要求冻结 Node/runtime manifest 和 `ILV2_CODESIGN_IDENTITY` 稳定签名，不修改 Codex MCP registration。隔离构建还需显式 `ILV2_CODESIGN_KEYCHAIN`；仅 codesign 签名子进程使用账户 HOME 查找该身份，其他构建与运行进程保持隔离。

## Runtime 路径默认值与目录结构

- `check-codex-mcp.sh`、`install-hook.sh` 与 `install-runtime.sh --upgrade`（非隔离模式）均优先并默认使用 `~/Library/Application Support/codex-java-lsp-ilv2`（`check-codex-mcp.sh` 和 `install-hook.sh` 仅在不存在 ILV2 状态且存在旧版目录状态时回退到 `codex-java-lsp-mcp`）。
- `install-runtime.sh --upgrade`（非隔离模式）同时默认使用 `CODEX_JAVA_LSP_LOG_DIR=~/Library/Logs/codex-java-lsp-ilv2` 和 `CODEX_JAVA_LSP_LAUNCH_AGENT_LABEL=com.lky.codex-java-lsp-ilv2`。
- 首次非 `--upgrade` 安装 ILV2 时，由于 `install-runtime.sh` 非升级模式仍以历史目录 `~/Library/Application Support/codex-java-lsp-mcp`（及 `~/Library/Logs/codex-java-lsp-mcp`）为默认值，必须显式设置 `CODEX_JAVA_LSP_RUNTIME_DIR`（以及按需设置 `CODEX_JAVA_LSP_LOG_DIR`、`CODEX_JAVA_LSP_LAUNCH_AGENT_LABEL`）指向新的 ILV2 目录。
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
  state/{daemon.env,previous-current,rollback-<build-id>/,jdt-gradle-home/}
  run-daemon.sh
  run.sh
  run-hook-gate.sh
  install-hook.sh
  register-alias.sh
  daemonctl.sh
```

## launchd、缓存与 Canary 约束

launchd Program 直接指向固定 `launcher/dist/native/ilv2-mac`；HTTP entry 指向具体 immutable release。完整 bundle 校验文件集合、权限、hash、native/runtime 身份及实际稳定签名。升级保持 launcher 绝对路径与签名身份。plist 使用 `RunAtLoad=true`、`KeepAlive={SuccessfulExit=false}`、`ThrottleInterval=1`、`AbandonProcessGroup=false`；native owner 最多等待锁 5 秒，锁忙以非零状态退出。

默认新缓存是 `~/Library/Caches/codex-java-lsp-ilv2`。service-state 固定为该 runtime 的 `state/`，私有 Gradle home 为 `state/jdt-gradle-home/`，独立于 snapshot GC。canary 使用独立 runtime/cache/state/HOME/log/label。冻结 Node 采用默认堆策略；不添加 heap/RSS 杀进程阈值。

## 切换、回滚与 `daemonctl.sh`

安装先构建并校验候选、完成隔离 smoke 和配置检查，再备份前序状态、停止旧 job、替换完整 bundle/env/plist/current，最后启动并 smoke。`daemonctl.sh rollback-release` 在停服前核验备份，恢复完整 bundle、immutable release、env/plist、稳定入口和 predecessor pointer；cache/state 数据目录保留。首次安装没有完整前序备份时不能执行 release rollback。

控制器还支持 `status`、`start`、`stop`、`restart`、`wait-ready`、`smoke`、`stats`。`stats [--since 7d] [--json]` 只读本地工具遥测，按工具和 operation 汇总调用数、成功率、p50/p95、错误码和索引状态。成功的静态 `java_symbol/query` 按样本数汇总精确命中、歧义、未命中，以及候选数和有效源码预览数的 P50。旧记录缺少这些字段时不计入样本。对于 `java_impact`，`plan%` 单列实际返回 `PLAN` 的比例。分母计入工具错误和明确无计划的结果，成功但缺少结果类型的旧记录单列为 `unknown`。stdio 是 owner relay，不创建另一套 runtime。HTTP 只绑定 loopback，提供 `/mcp`、`/healthz`、`/readyz`；浏览器 Origin 默认拒绝。不要把 token、业务源码或完整 tool payload 写入公共材料。

定向单测不能替代真实签名、launchd、TCC 和实际安装验收。历史两小时 canary 只覆盖原候选身份。每次验收以对应的结果记录与候选清单为准。
