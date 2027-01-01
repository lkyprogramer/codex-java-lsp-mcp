# scripts 索引

`npm run check:hygiene` 要求每个新增脚本（`scripts/*.mjs`、`*.sh`，测试除外）被 package.json、另一个脚本或本文件引用。只由文档或 Mac 手册调用的脚本登记在这里，一行一个，写明用途和入口文档。

| 脚本 | 用途 | 入口 |
|---|---|---|
| `s5c-apfs/run.mjs` | 在隔离工作区比较 APFS 克隆属性与完整源码哈希。入口调用 `fixtures.mjs`、`compare.mjs` 和 `clone-attributes.c` | [S5c 实验与验收](../docs/s5c-apfs-source-reuse.md) |
| `new-java-worktree.sh` | 从主仓创建 Java 工作区，检出成功后异步通知现有 owner | [工作区预热](../README.md#工作区预热) |
| `managed-java-worktree.mjs` | 在私有目录安装 APFS 克隆和 Git index，向本机 owner 交接监听 | `new-java-worktree.sh` |
| `notify-java-worktree.mjs` | 验证 linked worktree 并向受管本机 owner 发送一次通知 | `new-java-worktree.sh` |
| `ilv2-mac-release.mjs` | 正式候选一次验收、复核和原地升级 | [发布流程](../docs/operations/mac-17-release.md) |
| `check-repo-hygiene.mjs` | 仓库卫生门禁（基线模式） | `gate:pr`、AGENTS.md |
| `ci-runtime-manifest.mjs` | CI 上为 runner 的 Node 生成 runtime manifest | `.github/workflows/gates.yml` |
| `ilv2-mac-fixture-exec.mjs` | 隔离安装候选准入与受管进程组执行 | `install-runtime.sh` |
| `run-release-contracts.mjs` | 独立 K01–K32 合同验证，K26 检查静态隔离，K28 检查共享构建取消 | [K 矩阵](release-k-contract-matrix.json) |
| `verify-candidate-health.mjs` | 校验候选实例健康检查响应与 `instanceId` | `install-runtime.sh` |
| `verify-clean-source-tree.mjs` | 发布打包前校验源码树干净（无未提交或未跟踪改动） | `install-runtime.sh` |
| `ilv2-mac-owner-scheduler.mjs` | G06C owner 调度测试入口（真实 `BuildScheduler` 与 `QueryPool`） | `src/index-builder/build-scheduler.test.ts` |
| `ilv2-mac-removed-paths.mjs` | MAC-14 历史已移除路径与生产可达性核查 | [AGENTS.md](../AGENTS.md) |
| `eval-pilot-compare.mjs` | MAC-10 frozen kit 试点对照组结果对比与证据汇总 | [MAC-10 验收卡](../docs/deep/ilv2-mac-manual/cards/MAC-10.md) |
| `generate-commit-tasks.mjs` | MAC-10 从 Java Git 提交历史生成冻结任务与 gold 范围 | [MAC-10 验收卡](../docs/deep/ilv2-mac-manual/cards/MAC-10.md) |
| `ilv2-mac-dev.mjs` | Tier-0 增量开发循环（持久化补丁树与隔离状态根） | [Mac 验证规范](../docs/deep/ilv2-mac-manual/verification.md) |
| `task36-fault-suite.mjs` | Task 36 故障注入验收套件（SHA256 绑定用例清单与门禁结果） | `package.json` (`test:task36-fault`)、[基准与验证](../docs/reference/benchmarks.md) |
| `check-facts-revision.mjs` | 检查 fact 写入代码变更是否同步递增修订号（F2 守卫） | [post-ilv2 acceptance](../docs/post-ilv2/acceptance.md) |

存量中未被引用的脚本记录在 `repo-hygiene-baseline.json` 的 `unreferencedScripts`，删除或登记后用 `--write-baseline` 收紧。

## Java 工作区创建通知

`new-java-worktree.sh [<Twig 创建选项>] [--] <path> [<commit>]` 从创建命令的工作目录解析显式目标。支持 `-b`、`-B`、`-d` / `--detach`、`--track` / `--no-track`、`-f` / `--force`、`--no-checkout`、`--lock` 和 `--reason`。脚本在执行前读取 Twig 帮助。有已知选项缺失时选择 `git worktree add`。创建参数原样传递，创建只执行一次，退出码和输出由创建命令决定。

已有完整 Git 或 Twig 命令的调用方保留原命令。在确认创建成功并完成检出后，立刻以确切的目标绝对路径调用 `new-java-worktree.sh --notify <path>` 一次。如果命令使用 `git -C` 或 Twig 从已采用的目录推导目标，调用方负责提供实际检出位置。注册而未检出的流程跳过通知。两种入口都支持 `JAVA_LSP_WORKTREE_PREWARM=0`，通知在后台执行。

## 同预算比较 Java 查询

`ilv2-mac-retrieval-eval.mjs` 使用同一份 MAC-10 数据集比较查询策略。A 用 `rg` 并读取命中上下文。B 先查静态 `java_symbol` 再用 `rg`。C 在 B 的两个步骤之间，对首个候选调用 `java_impact(fast)` 并读取建议范围。可选的 D 只在查询返回 `FRESH`、`READY` 且完整的唯一精确源码声明时执行同一跟进。模糊或歧义命中仍可由 `rg` 和源码窗口提供证据。每个任务累计收到的匹配行和源码范围共享一个字节上限，重复读取也计费。

E 在 D 前按任务给出的 XML、YAML 或 properties 文件名定位资源，支持仓库相对路径和文件名里一个带字面词干的 `*`。匹配的模块目录优先。同名文件共享剩余源码预算，按完整 UTF-8 行读取。实际读到的字面 `classpath:` 引用可在同一资源根跟进一层，显式文件和引用合计最多 8 个。没有资源名的任务直接执行 D。[命名配置读取](ilv2-mac-named-resources.mjs)

F 在 E 的配置读取后处理明确询问调用方且给出 `Type.method` 或 `Type#method` 的问题。它在提到该类型的 Java 文件中查找带点的单行方法调用，以实际匹配行为中心读取上下文。匹配位置是词法线索，接收者类型及重载仍需核对。询问明确限定主源码时，只选 `src/main/java` 下的匹配。每个类型最多选 128 个文件，每文件最多 8 个位置，每题最多交付 8 个去重合并后的窗口。默认向前、向后各读 20 行，所有读取共享原字节数和截止时间。路径和行号元数据分别记入 `caller-files`、`caller-lines`，实际源码记入 `caller-window`。[调用窗口](ilv2-mac-caller-windows.mjs)

按 MAC-10 的 `--dataset --tasks --gold --schedule --drivers --inputs --out` 入口运行。驱动文件使用 `ilv2-mac10-drivers/v1`，在 `drivers` 中登记 `budgeted-paired/v1` 驱动。可选择从 A/B/C 起依次增加 D、E、F，或单独比较 D/E、E/F。各组除 `id`、`arm` 外配置相同，均设置 `rg`、候选版本的 `serverJs` 和 `sourceBudgetBytes`（首轮 14336）。调度表为每个语料、任务、重复轮次安排每组各一个槽，使用相同的截止时间。

在 `report.json` 按任务对照 `score.recall`、`score.firstCorrect`、`score.allRequired`、预算和回退。`responsesByStage` 统计实际收到的工具响应数，`NO_EXACT_ANCHOR` 表示 D 遇到候选但未自动跟进。正确范围按实际收到的路径、行号及内容哈希计分。`calls.jsonl` 保留逐次读取。无命中、超时和错误均有记录。运行驱动和验证方法见 [MAC-10 验收卡](../docs/deep/ilv2-mac-manual/cards/MAC-10.md)。

E 的 `file-list` 记录路径枚举返回的元数据字节。`named-file` 和 `resource-ref` 分别记录实际读到的显式文件和本地引用源码，两者与后续 D 查询共享同一个截止时间和字节上限。
