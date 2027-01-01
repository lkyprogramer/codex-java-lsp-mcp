# HANDOFF

## 当前 ILV2 owner 与 workspace snapshot

一个 canonical cache root 对应一个 owner。固定签名 native launcher 获取 fd4 独占锁后直接 exec 冻结 Node；受管子进程继承锁引用。stdio 只转发到 owner。静态真源是 `mac1/` 下封存的 SQLite snapshot 与 workspace binding；builder 写私有候选，发布前校验，请求持有 snapshot lease。

MAC-17 完整 launcher bundle 位于 `<runtime>/launcher/`；launchd Program 指向固定 native binary，HTTP entry 指向具体 immutable release。plist 使用 RunAtLoad、失败重启、1 秒 throttle、`AbandonProcessGroup=false`；native 锁等待最多 5 秒。恢复验收核对进程组退出、锁交接和静态查询。不新增 heap/RSS 杀进程阈值。

安装与升级默认使用 `~/Library/Application Support/codex-java-lsp-ilv2`，自定义安装通过 `CODEX_JAVA_LSP_RUNTIME_DIR` 显式指定原路径。已有 daemon.env/current 却没有 verified bundle 时，在停服前拒绝。默认新缓存 `~/Library/Caches/codex-java-lsp-ilv2`；service-state 是 runtime 的 `state/`。新安装使用封存凭证。旧生产 runtime、缓存与私有 Gradle home 保留供回滚。

升级与 rollback-release 成对管理完整 bundle、immutable release、env/plist、稳定入口及 predecessor pointer。回滚恢复路径绑定，不删除缓存或 Gradle home；首次安装没有完整前序备份时不具备 release rollback。

## 当前任务与证据边界

- **生产升级**：2026-11-24 已部署 `23546737bcbf`（tag `prod-2026-11-24`），包含首次索引未就绪的恢复提示及原生产 `950fd6ae87ae` 的统计修复。CI、完整封存、首次调用恢复链路和六仓静态查询均通过，28 个既有索引绑定保留。回滚记录指向 `950fd6ae87ae`。源码已从 `codex/index-readiness-recovery-20261124` 以 merge commit 合入 main。见[生产升级与恢复提示验收](docs/index-lifecycle-v2/mac/mac-17/production-upgrade-2026-11-24.md)。历史 tag `prod-2026-11-19` 仍须保留。
- **当前任务**：J0 源码收敛为静态五工具合同。旧版 JDT 调用得到明确退役响应。预热读取 `pinned ?? lspEnabled ?? false`。新进程无 JDT 会话或历史语义边读写。无 JDT 首装、旧版升级回滚验收与生产部署单独留证。见[静态 Java MCP 第一阶段](docs/static-runtime-stage-1-2026-12-29.md)。
- **使用数据**：`daemonctl.sh stats` 读取工具遥测。早期行可能包含 `static/jdt` 与 JDT 参与字段。新静态影响分析保留请求策略和实际策略。日常失败记入 [failure-ledger](docs/failure-ledger.md)。发布 tag 为 `prod-YYYY-MM-DD`。
- **改进线**：post-ILV2 的评测与关系类改进线已收尾，S2、S3 关闭（[decisions.md](docs/post-ilv2/decisions.md) P12、P13）。产品方向和封存集 v2 暂不投入。
- **审计**：代码质量审计已收尾，逐项处理状态见[审计](docs/code-quality-audit-2026-11-16.md) §9。各步 Mac 门禁结果在 `docs/post-ilv2/results/AUDIT-*-MAC-GATE.json`。
- **验证**：允许在开发机运行测试、tsc 和 eslint。`gate:pr` 由 GitHub macOS runner（`.github/workflows/gates.yml`）在发往 main 的 PR 和推到 main 时自动运行；正式发布验收使用冻结 Node、签名 launcher 和隔离运行根，按 [MAC-17 安装合同](docs/operations/mac-17-release.md) 封存。本仓库任务范围内的提交、推送和合入无需逐次请求用户授权。PR 的 CI 通过后使用 merge commit 合入 main。
- **边界**：不动生产 runtime、cache 与固定路径；生产部署、首次业务仓读取和升级复验须另行批准。不得新增第四个 live daemon；常驻测试只用已授权 `:38457`，fixture 全机最多 2 个。Mac 长时间验证按 `docs/deep/ilv2-mac-manual/` 执行。
- **归档**：冻结 V3 证据（`artifacts/`）、两套冻结评测 kit（`java-specialist-devkit-v1`、`java-specialist-release-audit-v1.1`，仅保留 `contracts/`）、v4 sprint0 基线及其驱动脚本，以及无代码读取的历史 `docs/`（阶段报告、`deep` 历史计划、多数 `phase-*`、未被 status/决策引用的门禁证据）已从主分支移除，原样保存在 tag `archive/evidence-2026-11-17`，用 `git show archive/evidence-2026-11-17:<path>` 读取。
- **历史**：2026-11-16 之前的任务边界与日志见 [docs/archive/handoff-history-2026-11-16.md](docs/archive/handoff-history-2026-11-16.md)，只作背景。
