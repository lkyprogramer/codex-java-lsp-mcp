# S5c 验收报告 · APFS 文件身份与源码哈希复用

2026-12-29 · 基线 `a91251f446ea8d096eafc7c3257cfa9db4cc4a49` · [第一阶段方案 §4.4](static-runtime-stage-1-2026-12-29.md#44-s5c--验证-apfs-信息能否减少源码读取)

**保留首次全量哈希和 10 分钟周期核验。** 隔离实验通过。减少读取的目标未达成。属性采样与使用之间发生改写时，实验预测会错误复用旧哈希。完整读取识别了变化。没有错误哈希进入快照。

| 验收条件 | 最终候选结果 | 判断 |
|---|---|---|
| 预测无错误，且有充分的内容一致性依据 | 采样后改写产生 1 次错误预测。仅看当前两个文件的克隆关系也会误用历史哈希 | 失败 |
| 完整扫描的成员、逐文件 SHA-256 和 `contentManifestId` 一致 | 主实验 78 轮，82,369 次成员核验，差异 0 | 已验证 |
| 未修改成员的读取字节减少至少 90% | 两组每轮各读 4,726,450 个逻辑字节，减少 0% | 失败 |
| 计入属性开销后核验 P95 下降 | Twig 组从 94.01 ms 升至 107.85 ms | 失败 |

实验只记录预测。按方案，出现错误预测就停止考虑跳读。未测试跳读的耗时。生产路径、快照格式、候选排序和工具接口均未修改。

## 1. 文件克隆为什么没有免除读取

本机使用 macOS 26.7.2、APFS、Node 22.16.0、Git 2.52.0 和 git-twig 0.9.0。实验先构建真实 SQLite 快照并封存，再用 `git twig new` 创建同一提交的工作区。普通 Git 对照使用 `git worktree add --detach`。

`TWIG_TRACE=1` 记录了 1,057 个通过校验的文件克隆，Git 重写 0 个文件。Twig 仍校验了 4,727,281 字节。该次检出内部的快照阶段用时 28 ms，内容校验和修复用时 142 ms。两项均不计入下文的索引核验时间。

索引清单包含 1,054 个 Java 文件和 2 个 XML 文件。Git 还跟踪了构建描述文件。索引器独立核对工作区实际内容。Git 提交号无法描述未提交修改和未跟踪文件。

本机 SDK 的 `man 2 getattrlist` 说明，`ATTR_CMNEXT_CLONEID` 标识文件的数据流，`ATTR_CMNEXT_CLONE_REFCNT` 统计完整克隆的数量。前者描述观测时的关系。后者不标识具体配对文件。历史哈希属于某次封存的内容。

## 2. 预测与反例

[探针](../scripts/s5c-apfs/clone-attributes.c)按文件描述符读取属性。卷和 Clone ID 用十进制字符串保存。[预测规则](../scripts/s5c-apfs/compare.mjs#L39)要求相对路径存在、同一 APFS 卷、有效且相同的 Clone ID、两端引用数均大于 1。探针失败或缺少属性时不预测。实验单独保留封存时与检出后的源端观测值。

| 取样条件 | 结果 |
|---|---|
| 封存时采集源端属性，随后创建工作区 | 全部 1,056 个源文件的引用数为 1。双端引用数规则命中 0 个 |
| 检出后重新采集源端属性，并用完整扫描确认源端仍与快照一致 | 干净 Twig 工作区预测 1,056 个，错误 0 个。普通 Git 对照预测 0 个 |
| 去掉引用数条件，仅按封存时的卷、路径和 Clone ID 离线复算 | 干净 Twig 工作区命中 1,056 个。采样后改写仍产生 1 次错误预测 |
| 屏蔽全部目标端克隆属性 | 1,056 个成员全部读取，预测 0 个 |

**反例一，采样后改写。** `edit-after-probe` 先记录匹配，再原地改写目标文件的一个字节，随后执行完整核验。inode 与文件长度不变，Clone ID 在写入后发生变化。旧预测仍命中，SHA-256 从 `a6ba8491…` 变为 `7712ccd4…`。该结果证明旧观测会过期。它不说明两个同时观测到的纯克隆具有不同字节。

**反例二，源端偏离快照。** `donor-after-seal` 修改源文件后，再把新内容克隆到目标。当前两个文件的 Clone ID 相同，引用数为 2。它们的内容相同，但都与历史快照不同。仅凭引用数或当前配对关系，各会错误预测同一个文件。与之前保存的源端属性比较可以排除该文件。

**共享标志。** 单字节改写后，`mayShareBlocks` 仍为真。仅凭部分共享不能推断全文件内容相同。

## 3. 计时与覆盖

每组 30 轮，在同一个干净 Twig 工作区交替执行 AB、BA。每轮都新建 tracker，强制首轮 `full-hash`。P50 和 P95 使用排序后的第 15、29 个样本。30 对中有 28 对在增加属性采样后耗时更长。

| 目标端阶段 | P50（ms） | P95（ms） |
|---|---:|---:|
| 基线，分发与完整核验 | 60.89 | 94.01 |
| 属性探针进程，含启动和输入输出 | 23.56 | 31.30 |
| 属性采集，含文件枚举、探针和解析 | 26.46 | 34.88 |
| 属性采集与配对 | 26.88 | 35.15 |
| 实验组，属性采集、配对、分发与完整核验 | 89.11 | 107.85 |

表中阶段相互包含。总耗时取每轮实测值，再计算分位数。源端一次性属性采集另耗时 34.56 ms。目标端计时不含源端完整复核、Git 检出、初始快照构建、tracker 启停和独立扫描。逻辑读取量按本轮完整哈希的成员长度求和，不代表物理磁盘读取量。

**普通 Git 回退。** 单独从隔离进程的 PATH 移除 git-twig 后，实验完成 78 轮，成员核验差异 0。干净工作区预测 0 个。30 对中有 27 对在增加采样后耗时更长。P50 从 61.52 ms 升至 85.51 ms。P95 从 166.46 ms 降至 139.58 ms，最大值从 282.95 ms 升至 605.97 ms。该组尾部波动较大，未节省源码读取。两组数据分开报告。

[场景代码](../scripts/s5c-apfs/fixtures.mjs)和[逐轮断言](../scripts/s5c-apfs/run.mjs#L169)覆盖 18 个场景。

- 干净检出、普通 Git 对照、缺少属性。
- 单字节改写、跨块局部写、截断、原子替换、XML 改写。
- 重命名、仅大小写变化、未跟踪文件、指向工作区外的符号链接。
- 检出过滤、切换分支、不同提交且内容相同、同一提交且两端修改不同。
- 采样后改写、封存后源端内容变化。

变更场景按顺序执行。Git 恢复字节后，文件不一定重获原克隆关系。场景命中数不能直接相减来估计单项影响。实验在工作区外保留一个大文件的控制克隆，用于截断与改写场景。该副本不进入成员清单。普通 Git 回退实验也仅在这些受控场景中显式创建 APFS 克隆。

## 4. 验收与复现

[工作区核验](../src/java-index/snapshot/workspace-tracker.ts#L520)在本次样本上走并行全量读取。[源码读取](../src/java-index/source-capture.ts#L59)逐文件计算 SHA-256。[独立扫描](../scripts/s5c-apfs/compare.mjs#L59)从夹具固定的 Java 和资源根重新枚举，独立重算哈希与清单标识。内容发生预期变化时，核对的是当前工作区与独立扫描的结果。

- 最终候选的编译、环境探针、lint 和仓库卫生检查通过。66 项定向测试全部通过，跳过 0 项。覆盖原生探针、真实 FSEvents、工作区核验、候选复用和封存完整性。
- Astra High 独立复评无阻塞。修订项包含检出过滤时机、截断前克隆关系、两端不同修改、Git 环境隔离、原生锁和实验配额。旧脚本在无有效锁时将 8 字节标记改为 34,304 字节。最终回归确认标记和缓存目录不变。
- 未在真实非 APFS 卷或大型业务仓库运行。非 APFS 属性判定使用测试输入。结果仅适用于本机隔离样本，不代表线上首次查询耗时。未运行 MAC-17 发布验收，未部署。

复现时按 [Mac 验证规范](deep/ilv2-mac-manual/verification.md)登记新的运行根，使用冻结 Node 运行环境探针。将其返回的 `validationRoot` 设置为 `BROKER_ROOT`。输出目录必须尚不存在。执行以下命令。

```sh
sh scripts/run-isolated-node.sh scripts/run-isolated-validation.mjs \
  --name s5c-experiment --profile targeted --reuse "$BROKER_ROOT" -- \
  node scripts/s5c-apfs/run.mjs "$ILV2_RUN_ROOT/raw/s5c-experiment"

sh scripts/run-isolated-node.sh scripts/run-isolated-validation.mjs \
  --name s5c-tests --profile targeted --reuse "$BROKER_ROOT" -- \
  node --test --test-concurrency=1 scripts/s5c-apfs.test.mjs \
  dist/java-index/snapshot/workspace-tracker.test.js \
  dist/java-index/snapshot/owner-seed.test.js \
  dist/java-index/snapshot/seal-integrity.test.js scripts/ilv2-mac-tracker.test.mjs
```

本次持久运行 ID 为 `s5c-apfs-20261229-2158`。运行根的 `result.json` 记录候选身份、校验摘要及离线复算结果。主实验位于 `raw/experiment4/`，普通 Git 回退位于 `raw/fallback4/`。各自保留 `baseline.json`、`donor-after-checkout.json`、`samples.jsonl`、`summary.json` 和逐场景记录。首次启动错误和隔离回归失败分别保留在 `logs/trial1.log` 和 `logs/guardBefore.log`。
