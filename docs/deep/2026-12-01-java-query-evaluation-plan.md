# Java 查询质量与时延的两周探索方案

2026-12-01。生产基线为 `77d835430c58`。最值得先修的是继承重载的错误绑定，已在隔离环境里复现到公开的 `java_impact` 读计划。其次是衡量 impact 对日常任务的增益，以及保存文件后多久能查到新事实。建议跨两周收集任务，初轮评估投入控制在 1–2 个工作日。比较优化前后时，先看相同阅读预算内能否避开错指、读全证据，再看找到证据花了多久。

## 生产遥测告诉了我们什么

取 11 月 27 日 23:27:59 升级验收结束之后、12 月 1 日 15:20 之前的本地请求（北京时间）。窗口共 94 次，首末记录为 11 月 29 日 09:18 和 12 月 1 日 15:18。涉及 12 个工作树标识，单个标识贡献 39 次。以下 p95 用最近秩，耗时为服务端记录值。12 月 1 日的首次查询恢复候选尚未部署。

| 入口 | 请求数 | p50 / p95 | 可核对的结果 |
| --- | ---: | ---: | --- |
| `java_symbol query/static` | 31 | 42 / 1084 ms | 29 次 FRESH 成功，其 p95 为 69 ms。另有 2 次 `INDEX_PARTIAL` |
| `java_impact fast` | 24 | 507 / 1236 ms | 19 次 FRESH PLAN、1 次 STALE PLAN、1 次 STALE 返回 NOT_READY、3 次 `INDEX_PARTIAL`，请求超时 0 次 |
| `java_status start=false` | 39 | 3 / 77 ms | 23 次 FRESH、15 次 NOT_READY、1 次 STALE，均正常返回状态 |

24 次 impact 有 21 次正常返回，其中 20 次给出读计划（83.3%）。计划项数中位数为 3，计划源码字节中位数为 5849 B。生产遥测记录到生成计划为止，缺少用户要解决的问题、调用端实际读了哪些行、哪几行足以回答。它可以量化未就绪的影响、挑隔离回放的场景，无法给这 20 份计划打准确性分数。服务器计时也未包含完整传输。复核时固定上述窗口，分别按 `tool`、`backend/semanticPolicy`、`indexState`、`resultKind/errorCode` 分组。本机原始文件位于 `~/Library/Caches/codex-java-lsp-ilv2/telemetry/impact-*.jsonl`。[生产遥测字段与计时](https://github.com/lkyprogramer/codex-java-lsp-mcp/blob/77d835430c5843b826a5982a9cb64f4d3fc1ad9a/src/mcp-server-factory.ts#L238-L253)

## 先从一个可复现的错答入手

三个合成样例都在 `Child.run()` 调用 `m("x")`。JDK 21 的 `JavacTask.analyze` 与 `Trees.getElement` 均选中 `Parent.m(String)`，按 Java 17 目标编译后的调用描述符及运行结果也一致。改变重载在继承链上的位置后，工具的行为如下。

| 样例 | 冻结生产版本的实际结果 |
| --- | --- |
| 父子类同文件，子类声明 `m(Object)` | 静态边生成器指向 `Child.m(Object)`，规则权重 0.92。只看命中文件会把这条错误绑定算对 |
| 父子类分文件，声明相同 | 发布后的 SQLite 仍指向 `Child.m(Object)`。查询 `Child.run` 时读计划包含父类声明范围，类型关系补上了正确文件。这里没有观察到公开结果错标 `CALLS` |
| 父、中、子类分文件，`Middle.m(Object)` 与 `Parent.m(String)` 均被继承 | SQLite 把唯一的 `CALLS` 绑定到 `Middle.m(Object)`，规则权重 0.85。查询 `Child.run` 时，compact 和 diagnostic 均将 `Middle.java` 第 2–4 行标为 `CALLS`，计划中缺少 `Parent.java` |

同名同参数个数的局部唯一候选会提前结束搜索，漏掉继承链上更具体的重载。两组分文件实验各用 3 个方法锚点、2 种输出格式，经 MCP SDK 内存传输调用真实注册的 `java_impact(fast)`，共 12 次 FRESH。每组使用独立的索引发布器、合成工作树跟踪输入和封存 SQLite，diagnostic 返回的快照 ID 与只读查询一致。第三例的错标有编译器绑定、表中唯一调用边和公开响应三项互相印证。实际用户遇到的频率、后续是否读错或答错尚无数据。本机复核目录为 `~/.codex/evidence/java-query-overload-20261201/`，其中 `two-files/` 和 `three-files/` 保留原始响应、快照、复现脚本与编译器输出。[调用边解析](https://github.com/lkyprogramer/codex-java-lsp-mcp/blob/77d835430c5843b826a5982a9cb64f4d3fc1ad9a/src/java-index/edge-builder.ts#L213-L240) · [读计划生成 CALLS 理由的位置](https://github.com/lkyprogramer/codex-java-lsp-mcp/blob/77d835430c5843b826a5982a9cb64f4d3fc1ad9a/src/agent-router/providers/relationship-provider.ts#L329-L340) · [Java 重载选择规则](https://docs.oracle.com/javase/specs/jls/se21/html/jls-15.html#jls-15.12.2.5)

**首个修复候选。** 将两种继承层级纳入回归，加上普通同类调用、相同签名 override 和已有明确参数类型的重载作为对照。能够判定时绑定到编译器选中的签名，无法可靠区分时允许放弃这条调用边。分别核对 full 与 delta 发布后的表、公开读计划和对照样例的召回。验收看错指是否消失、正确关系是否保住、放弃了多少条边。SCIP-Java 的逐位置快照适合复用到这类测试。[SCIP-Java 索引快照](https://github.com/scip-code/scip-java/tree/main/scip-snapshots) · [JDK Trees API](https://docs.oracle.com/en/java/javase/21/docs/api/jdk.compiler/com/sun/source/util/Trees.html#getElement(com.sun.source.util.TreePath))

## 用日常任务测查询准确性

历史 D15 的 20 道已看开发题，按题平均的证据范围召回为产品 38.9%、原生 `rg` 42.8%，配对 4 胜、4 负、12 平。Spring 为 0.70 对 0.52（4 题），DTO 为 0.81 对 0.58（3 题），调用方为 0.29 对 0.44（4 题）。33 道开发题中，扩大读取预算的 C3 相比默认 C0 多召回 3.79 个百分点，实际收到的源码字节中位数增加 45.82%。真实代理实验 Q10 比较了 query 与 query 加 outline/evidence 两种工具组合，两组都未给代理提供 impact。它对任务成功率的贡献仍待测量。[D15 对照与预算实验](../post-ilv2/d15-discovery-ranking.md) · [各类样本](../long-term-direction-2026-11-16.md#29-评测方法) · [Q10 工具配置](../../scripts/evaluate-java-task.mjs)

**把遥测对到真实任务。** 平日遇到有代表性的查询时，在本机记下时间、工作树、原题、已有锚点和后续采用或回退的原因。按同一工作树的时间窗口和工具路由对照遥测。若有多次并发调用无法唯一对应，就只用于该类调用的频次统计。发布记录中的 `workspaceId` 和请求的 `repoHash` 采用不同生成规则，单凭 `bindingVersion` 无法跨工作树关联。回放时再冻结快照、收集实际读行和哈希。这样可以得到“常见在哪、为何失败、修后能否改善”三类证据，无需持续记录查询正文。[请求字段](../../src/telemetry/impact-telemetry.ts) · [工作树标识](../../src/java-index/snapshot/workspace-tracker.ts)

1. **收 12 个独立任务组。** 两周内从日常使用选 8 组探索、4 组预留复核。兼收顺利和失败的任务，选有代表性的 Spring 入口、DTO 字段变更、调用方或实现定位。实际遇到 Mapper XML 时再收入。三个历史评测仓的真实 MyBatis statement 样本数为 0。一次任务的重试、多个锚点和重复运行均算一组。任务记录只存在本机，每例保留可复现的最小输入。这批小样本用于逐题决策，总体生产准确率仍然未知。
2. **先写好问题和答案依据。** 每组冻结修复前的代码版本、模块、题面和当时已经知道的锚点。只给评分端提供必需证据的路径、方法或行段与内容哈希，可接受的替代证据，以及明确的错误目标。重载取编译器绑定，Spring 取给定 profile 下的注册结果或独立测试，Mapper 可核对 namespace、statement ID 和 Java 方法。只有症状、没有标识符的题单列，保留从原题得到首个锚点的步骤与成本。[既有盲化与范围评分](../../scripts/ilv2-mac-retrieval-eval.mjs) · [MyBatis statement 定义](https://mybatis.org/mybatis-3/sqlmap-xml.html)
3. **在同一题上配对。** A 用 `rg + read`，B 在 A 上加静态 `java_symbol query`，C 在 B 上加 `java_impact(fast)`。B−A 衡量符号查询的增益，C−B 衡量 impact 的增益。三组获得相同的题面、锚点、截止和总源码预算。首轮建议每任务各 14 KiB，涵盖匹配行、预览和后续读取，重复传输也计入。另记工具响应字节。产品默认的 14 KiB 约束单份 balanced 计划，跨工具累计限额需要在隔离驱动补齐。先用确定性驱动测证据，人工或代理的实际完成时间另在少量新题上测。[现有驱动与评分器](../../scripts/ilv2-mac-retrieval-eval.mjs) · [任务组配对](../../scripts/ilv2-mac-paired-compare.mjs)
4. **每题留下一行结果。** 记录首个正确范围的时间和累计字节、必需范围命中数/总数、是否全部命中、是否给出错误的精确目标、是否需要回退。保留超时、未就绪及预算耗尽的题，并报出到截止仍无正确证据的题数。分辨目标从未进入候选、进入候选后被裁掉、计划指对但调用端未读到这三种情况。先比同预算内是否读全，再在命中相同证据的题上比用时和字节，报告逐题胜/负/平。若要估算每周省下多少时间，再用该类真实任务频次乘以配对耗时差，并计入失败后的回退成本。

公开语料可作交叉验证。有本地重复问题时，挑少数未看过的同类 Java 样例。Long Code Arena 提供修复前 SHA、issue 和人工核验的 50 个 Java 文件定位样例。SWE-PolyBench 提供 Java 任务的基线提交和补丁。只把原问题给查询端，给评分端看补丁。文件级任务按文件命中计分。变更文件可以标注修复目标，业务解释所需的支持证据需独立标注。[Long Code Arena 论文](https://arxiv.org/html/2406.11612#A5) · [作者的 Java 数据卡](https://huggingface.co/datasets/JetBrains-Research/lca-bug-localization) · [SWE-PolyBench 作者仓库](https://github.com/amazon-science/SWE-PolyBench) · [Verified 数据字段](https://huggingface.co/datasets/AmazonScience/SWE-PolyBench_Verified)

## 分别测编辑后的首答和已就绪查询

| 优先问题 | 现有线索 | 隔离验证与决策 |
| --- | --- | --- |
| 保存后多久读到新事实 | 一次 STALE 等准备 990 ms 后给出计划，另一次等 721 ms 后返回 NOT_READY。发布历史只保留最近 128 次绑定，缺少编辑起点和失败轮次 | 复用 G11。分别改变 Java 方法体中的调用、Mapper XML 中的 statement，引入唯一标记，同时检查旧证据消失。记录编辑开始、写盘完成、绑定发布和公开查询首次命中新范围的时刻。保留首次查询触发准备及重试的完整时长。已有快照、兼容 seed、无 base 分开 |
| FRESH 的 impact 为什么慢 | 19 次 FRESH 均有计划，准备阶段 p95 仅 2 ms。两次请求总耗时为 1149 和 1236 ms，准备均为 0 ms。19 个样本的 p95 即最大值 | 从有锚点的真实任务选高引用和普通对照，在同一封存快照按实际默认 deadline 交替回放基线/候选。先看 impact diagnostic 的 `metrics.phaseMs`，区分锚点定位、框架、关系收集与组装计划。只给可重复的慢阶段补排队、SQL 或文件加载计时。保留客户端耗时、超时、证据命中和计划摘要 |

G11 已有单文件编辑至少 20 轮、构建 p95 ≤2 s、编辑到首个正确查询 p95 ≤3 s 的门槛。兼容 base 已就绪时，≤20 文件的 seed 首答 p95 ≤5 s，21–200 文件 ≤15 s，每档至少 20 次。无 base 单列。原脚本在写入动作前开始计时，以约 150 ms 间隔查询。沿用原指标做验收，附加时间点用于归因。出现旧哈希冒充新内容、跨工作树证据或增量与干净全量不一致，均先查正确性。gopls 的基准可借用每轮唯一修改、等对应结果的方法。若证实耗时在无效传播，再考虑 Salsa 的等值结果截断，并核对坐标变化和方法体内调用边。[现行门槛](ilv2-mac-manual/verification.md#61-工程与收益指标) · [G11 驱动](../../scripts/ilv2-mac-system-loop.test.mjs) · [gopls 实测方法](https://github.com/golang/go/issues/82152) · [Salsa 增量算法](https://salsa-rs.github.io/salsa/reference/algorithm.html#backdating-sometimes-we-can-be-smarter)

PR #23 的 256 次回放保住了 16 组固定输入的诊断计划摘要，但默认超时的改善方向在两轮间不一致。本轮用真实 deadline 测结果，耗时归因可另开长 deadline 的诊断轮次。对同一输入交替运行基线和候选，记录缓存与宿主负载。比较前选定该慢任务值得投入的最低收益，并核对查询质量及编辑时延。历史 MAC-12 用三对同输入、目标成本改善至少 20% 衡量相对 MAC-11 的收益，适用于当时的收口。若本轮耗时差不能复现，停止该候选。[PR #23](https://github.com/lkyprogramer/codex-java-lsp-mcp/pull/23) · [impact 分段计时](../../src/agent-router/index.ts) · [MAC-12 判据与收口范围](ilv2-mac-manual/cards/MAC-12.md) · [SQLite 查询实测工具](https://sqlite.org/profile.html)

## 两周后怎么做决定

| 时间 | 个人投入与产出 | 决策 |
| --- | --- | --- |
| 第 1 周 | 约半天把已复现的两种误绑及正常对照转成可评分回归，建立首批真实任务卡。平日遇到典型成功或失败时登记一例 | 公开 `CALLS` 错标已经达到修复优先级。对于新能力，同类缺口在至少两个独立真实任务组复现，再选一个候选 |
| 第 2 周 | 约半天至一天半做三组配对，复核预留任务。按实际问题在编辑首答或 FRESH 慢查询中选一项定向回放 | 候选缺失才看抽取或关系，候选已有但证据未读到才看排序、范围或消费方式。若同预算下无可重复增益、引入错指，或只有旧题变好，保留现有策略 |

JDT 继续作为精确导航的可选路径。11 月 19 日起至本窗口截止，709 次带后端或策略标签的 symbol/impact 调用中，仅识别到两次 JDT references 和一次实际启用 JDT 的 auto impact。诊断、无标签记录和用户放弃的任务不能从这个分母推断。按既定约 12 月 19 日复盘，挑确实需要精确引用或定位的任务，比较编译器/人工核验的签名和引用集合，分开测 JDT 冷启动与热查询成本，同时记录静态查询加 `rg` 的回退代价。重载反例可作为精确导航的对照，JDT 的保留或删除仍需要这些收益与成本证据。[生产版本交接](https://github.com/lkyprogramer/codex-java-lsp-mcp/blob/77d835430c5843b826a5982a9cb64f4d3fc1ad9a/HANDOFF.md#L13-L18)

现有标识符和文本检索已经使用 BM25。向量检索只在新任务反复出现“问题里的词与代码没有字面重合，相关证据始终没有进入候选”时值得做小样本对照。旧调用方、传递实现类和扩大默认预算的路线均已有停止依据。按个人项目的投入衡量，两周后能指出一个应修的错答、一个有效场景，或一项可以停止的优化，就足以做下一步决定。[现有检索实现](../../src/java-index/sql/entity-search.ts) · [真实失败进入条件](../failure-ledger.md) · [既有关系查询决策](../post-ilv2/decisions.md)
