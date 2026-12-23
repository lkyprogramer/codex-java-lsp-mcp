# 从业务问题定位 Java 入口，按需返回关键源码

方案修订稿 · 已结合 ZeroGrep、SpannerCG 和 Astra xhigh 独立评审。本文给出设计和验证顺序，尚未实施或实测。

## 1. 决策

**先验证现有工具能否找对入口，再验证同一次调用附带一个方法能省掉多少次真实读取。** 继续使用本地 SQLite 快照和现有五个 MCP 工具。暂不接入 ZeroGrep 或 SpannerCG，不新增图数据库、向量库、SCIP 构建步骤、跨仓服务或常驻进程。

| 用户要解决的问题 | 现在就可以试 | 有证据后再开发 |
|---|---|---|
| P0-A 只知道业务症状，怎么找到该看的方法 | 原始症状加少量代码词查 `java_symbol`，用签名、注释、接口路径辨别入口。已知准确符号时直接调 `java_impact` | 先分辨未召回、被截断、排名低和选错。根据原因单独试验预览或排序 |
| P0-B 已经定位方法，为什么还要再读文件 | 用同一次 impact 的计划和后续实际读取做离线比对，计算单方法可替代上限 | 只有重复读取确实集中在锚点方法时，才试验 `java_impact(inlineSource=true)`。默认关闭，首版只返回一个 Java 方法的全文或窗口 |
| 问题涉及多个入口或调用路径 | 保留现有 `anchors[]`、结构关系和阅读范围。按缺口核对实际调用点 | 单独验证是否经常缺少连接两个已知方法的证据。暂缓第二份源码、XML 内联和多跳路径输出 |

实施分两道决策。先用已有样本做小规模验证，判断是否值得改产品。再用独立留出任务判断候选改动是否值得保留。**离线覆盖率只能说明可能少读多少，不能证明任务更快或更省。**

源码基线为本地 `main` 的 `b22085910d28bf5701266bf6d7468b5ba874e6a5`。修订时另对照了本地远端跟踪引用 `origin/main` 的 `19a88e33`。两者相差 41 个提交。相关改动涉及索引适配层导入、SQL 语句缓存、内部图搜索和 Hook 提示。下文以当前工作区的公共调用链为准，不推断生产部署版本。真正实施前，按候选提交复查入口和测量基线。

## 2. 两个外部项目改变了哪些判断

### 2.1 先选对比较对象

[Google Cloud 文章](https://cloud.google.com/blog/products/databases/cut-ai-coding-agent-token-costs-with-code-graphs-on-spanner)报告，在开源仓库内部 A/B 中，相比普通文件搜索，Token 用量最多减少 50%，工具调用最多减少 65%。文章明确指出效果受代码结构、语言、推理强度和宿主输出限制影响。没有提供足以推算本项目增量收益的逐题 Java 数据，也没有用我们的现有 MCP 作对照。

[ZeroGrep 的十项修复实验](https://github.com/yigitkucuk/zerogrep#benchmarks)则显示，平均读取次数从 17.9 降到 7.0，修复成功率同为 70%，平均任务耗时从 244.1 秒升至 416.7 秒。两个实验的基线和任务不同。这里采纳它们提出的问题，分别测定位质量、实际读取、全程成本和任务结果，不将外部百分比设为本项目目标。

### 2.2 从 SpannerCG 的实现中取舍

以下源码链接固定在 SpannerCG 的 `e647ecc3`。它面向团队共享图和跨仓查询，支持 Spanner Omni 本地部署。编译器提供的引用依赖可选的 SCIP 产物，缺少时允许按名称尽力解析。源码获取还支持读取已存储内容。因此，直接引入会增加索引维护、运行依赖和数据边界管理，当前单用户、单工作区任务没有证明这些成本值得承担。见[部署及 SCIP 说明](https://github.com/cloudspannerecosystem/spannercg/blob/e647ecc3732369f3ac5bdcbfcb592a780374b997/README.md#L234-L262)和[源码提供器](https://github.com/cloudspannerecosystem/spannercg/blob/e647ecc3732369f3ac5bdcbfcb592a780374b997/src/mcp/source-provider.ts#L125-L166)。

| SpannerCG 的做法 | 本项目的决定 |
|---|---|
| [默认暴露 explore](https://github.com/cloudspannerecosystem/spannercg/blob/e647ecc3732369f3ac5bdcbfcb592a780374b997/src/mcp/tools.ts#L861-L881)，把导航、关系和源码放在一次回答里 | 已知符号时用现有 `java_impact(symbol=...)` 直接分析。入口未知时允许先消歧，不为减少一次调用而猜目标。不新增第六个工具 |
| [点名符号优先，其他候选结合多词和图关联](https://github.com/cloudspannerecosystem/spannercg/blob/e647ecc3732369f3ac5bdcbfcb592a780374b997/src/mcp/tools.ts#L3491-L3635) | 区分用户明确给出的代码名与 Agent 推测的翻译词。保护明确锚点。中文仍沿用现有分词。多词解释先在固定候选上做实验 |
| [在候选子图上做带重启的随机游走](https://github.com/cloudspannerecosystem/spannercg/blob/e647ecc3732369f3ac5bdcbfcb592a780374b997/src/mcp/tools.ts#L2996-L3048)，对边双向计分 | 图上接近只说明相关。调用方向、重载、动态分派仍须看具体证据。暂不引入随机游走。先确认现有有向关系能否解释遗漏 |
| [大方法围绕路径上的调用点截取并保留签名](https://github.com/cloudspannerecosystem/spannercg/blob/e647ecc3732369f3ac5bdcbfcb592a780374b997/src/mcp/tools.ts#L4242-L4265) | 优先给真实命中行。没有正文命中位置时，明确只是开头窗口。其他文件保留计划，避免从文件级关系猜测方法 |
| [按宿主可内联容量裁剪，重新统计保留下来的内容](https://github.com/cloudspannerecosystem/spannercg/blob/e647ecc3732369f3ac5bdcbfcb592a780374b997/src/mcp/tools.ts#L4483-L4526) | 对最终 JSON 和模型实际收到的内容分别核算。标清已交付行、片段完整性与省略原因。宿主若把结果转存为文件，后续读取照计。不照搬字符阈值或按仓库大小放宽预算 |
| [区分磁盘源码、索引时源码和已变化文件](https://github.com/cloudspannerecosystem/spannercg/blob/e647ecc3732369f3ac5bdcbfcb592a780374b997/src/mcp/source-provider.ts#L145-L166) | 只发送读取时与所持快照哈希一致的工作区原文。文件变化就提示重新定位，不退回历史正文，也不按旧行号切新文件 |

### 2.3 本地已经具备的能力

- [静态发现](../src/discovery/query.ts)使用[意图分类](../src/discovery/query-intent.ts)、[中文双字及标识符拆词](../src/java-index/entity-scoring.ts)和[三路 SQL 检索](../src/java-index/sql/entity-search.ts)。标识符、参数及调用等结构词、[签名和框架文档](../src/discovery/search-document.ts)按名次轮转去重。方法体报错、配置值与任意 SQL 文本没有全量覆盖。
- [当前 impact](../src/agent-router/index.ts)汇合静态调用、方法关系、框架、词法和可选 JDT 证据。[排序](../src/agent-router/family-ranker.ts)对同类信号限制累计贡献，[阅读计划](../src/agent-router/read-plan.ts)保护锚点与核心关系。balanced 仍按 6 个文件、14 KiB 的原计划执行。[紧凑输出](../src/agent-router/output-compact.ts)的 `contexts[].spans` 代表建议阅读的行区间。
- 仓库还有[内部图查询](../src/java-index/sql/sql-queries.ts)和[上下文规划器](../src/context-engine/plan-query.ts)。其 `factsForStore` 提供方法、类型、XML 范围等事实，未提供已校验的工作区正文。当前公开 impact 也没有走这套规划。仅打开内部 `includeSource` 无法完成本需求，没必要把两套规划串在一次请求里。
- [历史决策 D15、Q10](post-ilv2/decisions.md)记录，曾有方案让平均召回提高 3.79 个百分点，收到的源码字节中位数却增加 45.82%。独立 `outline/evidence` 收益未定，当时模型未拿到 `java_impact`。继续保持实验开关关闭，不据此推断本次同调用交付的效果。

## 3. P0-A · 把业务症状变成可确认的 Java 入口

### 3.1 三种入口，按用户已经给出的信息选择

| 已知信息 | 首次动作 | 何时可以继续 |
|---|---|---|
| 准确类名、带参数的方法选择器或仍有效的 `symbolId`，目标是分析影响 | 直接调 `java_impact`。只想看定义位置时调 `java_symbol(detail=locate)` | 名称歧义时对照候选签名和模块，选定声明再继续。精确查询不拼接 `terms` |
| 业务症状，没有确切符号 | 用 `java_symbol(searchMode=text, detail=compact)`，同时传原始症状和少量领域词 | 候选签名、注释、接口路径或已知调用点能区分其他候选后，再取 `declaration.symbolId` |
| 只有确切报错、路径或配置名 | 报错原文用限定范围的 `rg -n -F`，已知配置文件按模块定位。明确的限定表名可单独走表名查询 | 命中 Java 正文后核对所属方法和文件版本。资源文件先找使用它的 Java 声明 |

以“校长切换学校后，部分考试报告无法查看”为例。以下均为示意值，使用时换成当前 worktree 的绝对路径。首轮用现有接口，暂不增加自然语言专用模式。

```json
{
  "repoRoot": "/work/example",
  "operation": "query",
  "query": "校长切换学校后，部分考试报告无法查看",
  "terms": ["principal", "school", "examReport", "visible"],
  "searchMode": "text",
  "sourceSet": "main",
  "detail": "compact",
  "preview": "head",
  "limit": 8
}
```

原文最多 512 个 UTF-16 码元，补充词最多 6 项、每项 64 个码元。原文和补充词合成一次文本查询。示例针对生产逻辑才限定 `main`。首轮短预览每条最多 4 行，合计最多 2 KiB。补充词只作检索线索，不能将猜出的 `examReport` 当成用户明确点名的声明。

若同时找到学校切换和报告权限两个入口，先用已知请求路径或报错区分。若一个负责生成学校范围，另一个负责消费该范围，可以分别保留两个假设。只有任务确实要求分析两处时才用现有 `anchors[]`。不自动分析第一名或所有候选，不把文件级 `CALLS` 当成已验证路径。

确认一个入口后，可发如下请求。评测先固定为 `fast`，日常需要精确绑定时仍可用 JDT。`taskKeywords` 只在锚点确定后参与分析。

```json
{
  "repoRoot": "/work/example",
  "symbol": "<已确认候选的 declaration.symbolId>",
  "taskKeywords": ["examReport", "visible", "schoolId"],
  "semanticPolicy": "fast"
}
```

- [符号解析](../src/tools/symbol-target.ts)会在本次请求重新定位。上次只有坐标时，先核对声明文件的哈希和身份。compact v2 可能需要从 `files[fileIndex]` 取路径及哈希。跨文件 XML 的 `evidenceRange` 不能代替声明位置。若文件变化或无法确认，重新定位，避免旧行号落进另一个方法。
- 纯中文在英文仓中没有词汇重叠时，依据新线索换一次英文领域词或独立路径。验证阶段记录补查次数。没有证据就说明缺口。`PARTIAL`、`NOT_READY`、`truncated` 不能证明不存在。`selectionLimited` 表示还有排名靠后的结果。

### 3.2 两个已知入口如何核对

假设已经分别确认切换学校的方法和读取报告权限的方法。问题是“切换后写入的学校范围，下一次请求是否用到了”。可以借鉴 SpannerCG [按两个端点追踪流程](https://github.com/cloudspannerecosystem/spannercg/blob/e647ecc3732369f3ac5bdcbfcb592a780374b997/src/mcp/server-instructions.ts#L32-L37)的提问方式。当前 [`anchors[]`](../src/tools/impact.ts) 接收的是已核对的坐标，返回共同的阅读计划。它不承诺搜索出两点间的路径。

```json
{
  "repoRoot": "/work/example",
  "anchors": [
    {"file": "src/main/java/example/SchoolSessionService.java", "line": 32, "column": 17},
    {"file": "src/main/java/example/ExamReportService.java", "line": 46, "column": 9}
  ],
  "taskKeywords": ["schoolId", "scope"],
  "semanticPolicy": "fast"
}
```

先看写入处更新了什么、按哪个用户和学校标识保存，再看读取处取的是同一份状态、缓存还是请求参数。若出现直接调用，核对调用表达式、接收者与重载。若两次请求通过会话或缓存关联，关键证据是写入键、读取键、刷新时点和失效条件。即使两个文件都入选，缺少中间证据时也只能报告“已确认写入和读取入口，尚未确认状态如何传递”。这一类缺口优先查状态读写，增加调用图深度未必有帮助。

### 3.3 先诊断，再选择一种改动

只在至少两个独立任务组出现同类问题后做对应试验。先排除索引未覆盖、scope 错误和扫描预算不足。

| 观测结果 | 单独试验 | 采用指标 |
|---|---|---|
| 补充英文词后已经找到 | 只改调用示例，停止 A 的产品开发 | 首个正确入口耗时、误选率 |
| 正确声明已在前列，Agent 仍选错 | 固定候选和顺序，仅替换成更能区分任务的直接注释或框架键预览。每项仍只发一份 | 正确选择率、误选率、定位耗时。排名应完全相同 |
| 多路都排在前列，合并后被挤出 | 仅离线比较当前轮转和按各路名次倒数求和。保留精确、表名路径和单路独有命中 | Top 3、Top 8、新增及丢失目标，分开报告 |
| 锚点正确，关键协作者仍被漏掉 | 核对 [原始关系信号](../src/agent-router/evidence.ts)、候选位置、计划入选和窗口覆盖。先区分没有边、排序淘汰、无范围、已返回但未读 | 必需证据实际覆盖率。只有已存在的边反复被淘汰，才值得试一次有界的关系排序对照 |
| 只有报错原文可搜到 | 保留限定范围的字面量查找 | 是否找到正确方法及额外读取开销，不增加全仓内容索引 |

**诊断边界。** [当前检索](../src/java-index/sql/entity-search.ts)在 `limit=8` 时各路取到 9 条用于判断是否还有候选。三路顺序共享扫描预算，后一路可能根本没执行。文档路先保留每个声明的最佳文档，合并又只保留先到的命中。[公开结果](../src/discovery/query.ts)还将标识符和结构词都映射成 `identifier`。不能从 `matchedBy` 反算各路名次。需要每路 Top 20 时，在隔离环境对同一快照单独做深度 20 的诊断，记录各路是否完成。不要把诊断输出当成原请求的候选或耗时。

**图排序的边界。** 只在已确认锚点、范围和预算内对照，保护显式目标和方向。无向相关性最多参与排序。若正确目标没有进入索引、候选池或根本没有可用边，调权无法找回。第一轮不实现随机游走、多跳扩展或新的公开图查询。

## 4. P0-B · 同一次 impact 只交付一个 Java 方法

### 4.1 先判断是否值得发送正文

问“有哪些模块受影响”时保留原计划。问“这个方法如何判断权限”、准备修改已确认的方法，或给出了方法内的报错位置时，才考虑取正文。这样能避免把源码加入每轮都会携带的上下文。

以下为**拟新增接口**，当前版本尚不支持。只增加可选布尔参数 `inlineSource`，默认关闭。开启时限定 `compact` 和单锚点。多锚点或其他 verbosity 明确返回 `INVALID_INPUT`。原有歧义、未找到、失效 ID 和索引未就绪分支优先按原合同结束，不推测目标。

```json
{
  "repoRoot": "/work/example",
  "symbol": "ExamReportService#canView",
  "semanticPolicy": "fast",
  "inlineSource": true
}
```

响应摘录如下。保留原有 `spans` 供后续选择，`source.fragments` 只描述本次实际返回的文本。

```json
{
  "contexts": [
    {
      "path": "src/main/java/example/ExamReportService.java",
      "role": "TGT",
      "spans": [{"s": 40, "e": 58, "b": 716}],
      "source": {
        "contentHash": "<所持快照中的文件哈希>",
        "completeMethod": true,
        "fragments": [
          {
            "s": 46,
            "e": 48,
            "kind": "method",
            "text": "boolean canView(Report r) {\n    return scope.contains(r.schoolId());\n}\n"
          }
        ]
      }
    }
  ]
}
```

示例的 46–48 行已经交付。若需要追踪 `scope` 如何赋值，应继续找它的来源。无需为了核实相同行再读一次 40–58 行。完整性只适用于这一个方法，不承诺整个文件、关系链或业务问题均已覆盖。编辑前若版本变化，仍须重新核对。

| 情况 | 交付规则 |
|---|---|
| 方法完整落在计划范围内且放得下 | `completeMethod=true`，返回单段 `method`。不把合并进同一 span 的类型头和相邻方法整体发送 |
| 方法过大或计划只覆盖部分 | `completeMethod=false`，最多给签名与一个连续窗口。优先保留请求的正文行，只有符号位置时才取开头。片段按源码顺序，重叠整行去重。未覆盖行仍以原 spans 为导航 |
| 没有可确认的方法、无方法体、解析恢复、无安全范围、敏感行或超预算 | 保留可用计划，锚点附 `sourceOmitted` 短原因。片段不得以省略号或脱敏文字充当原文 |
| 已知锚点文件变化 | 省略正文，标明 `SOURCE_STALE`，清空该文件已经失效的待读范围，提示重新定位。其他关系仅作线索 |

初始试验上限为 **1 个文件、1 个方法、合计 60 行和 6 KiB UTF-8 原文**，最终 JSON 相对同一无正文计划的增量最多 8 KiB。上述数字待校准。按完整行或完整片段缩减，任何片段都必须落在方法边界与最终 spans 的交集中。宿主可能对总工具消息另设上限。验收以实际送达为准，不能从服务端 JSON 大小推断模型一定收到正文。

### 4.2 最小实现边界

| 环节 | 修改点和必须保留的行为 |
|---|---|
| 请求 | 在[工具入口](../src/tools/impact.ts)和 [ImpactOptions](../src/agent-types.ts)传递开关。关闭时无附加读盘，不改变已有响应。工具描述保持简短，单独测量 `tools/list` 增量 |
| 锚点身份 | 复用 [queryAnchor 请求缓存](../src/agent-router/java-index-router.ts)和 [AnchorFacts](../src/java-index/index-types.ts) 的 `file.contentHash`、`parseState`、`methodId`、`range`、`bodyRange`。优先直接沿用首次解析事实，避免切换预算作用域后再次查库。无需新增批量 `queryFiles` 或修改 request-view |
| 选段 | 在[路由器](../src/agent-router/index.ts)确定最终计划后，组装响应前，只处理该锚点。要求解析状态 `COMPLETE`、归属唯一、方法有正文。正文位置可用所属方法事实。构造器、局部类嵌套、同一行多声明若不能可靠分离，只给计划 |
| 读取 | 复用[哈希校验读取器](../src/discovery/evidence-source-reader.ts)与[窗口选择](../src/discovery/evidence-unit.ts)。单文件沿用 2 MiB 读取上限，首版允许对最终锚点额外校验读取一次，记录 I/O。先不在 worker 和 owner 间传递候选全文 |
| 输出 | 在[结果组装](../src/agent-router/format.ts)与[紧凑输出](../src/agent-router/output-compact.ts)保留原计划，并按路径加上锚点原文或省略原因。完成 `indexView` 标签和所有裁剪后再[核算最终字节](../src/agent-router/output-v6.ts) |

需要纠正原方案的四个假设。

1. **所属方法与声明名有不同用途。** [declaredMethodId](../src/agent-router/anchor.ts)只在精确命中方法声明名时设置，且参与调用方查询。正文和构造器不能依赖它，不能为内联放宽此条件。用实际位置所属的方法事实，并按 1 基 UTF-16 行列判断。输出行区间两端包含，保留 LF、CRLF、末行和非 ASCII 字节。
2. **固定快照不代表磁盘未变。** [请求视图](../src/java-index/snapshot/request-view.ts)在一次请求中保持固定，`changedDuringRequest` 比较索引代次。保证限于读取时文件与所持快照哈希相符。若[范围查询](../src/java-index/snapshot/query-ops.ts)已经报告 `sourceChanged`，需经[候选窗口](../src/agent-router/retrieval/candidate-positions.ts)传到输出，不能仅剩空范围。晚发现变化时同步更新该路径的范围、字节和缺口，保持 `items` 与 `selectedPaths` 对齐。检测到旧坐标但无法证明身份时重新定位。
3. **文件读取器还需适配终止语义。** 它当前没有接收取消信号，超时抛普通 Error，[rethrowIfTerminal](../src/runtime/intelligence-error.ts)只识别带类型的终止错误。新路径须传递请求信号并用[原预算](../src/runtime/deadline-budget.ts)检查读前、分块读取和返回前的取消与超时。请求级终止抛到边界。仅附加阶段余量不足时跳过正文，保留计划。只对已识别的可恢复读取错误降级。
4. **文件级关系不能证明第二个方法的身份。** [候选物化](../src/agent-router/materialize-candidates.ts)会合并不同来源的位置，方法与关系不再一一对应。[MyBatis 适配器](../src/agent-router/framework/mybatis-adapter.ts)按 namespace 找资源，跨模块重名时仍需核对[模块可见性](../src/java-index/sql/search-docs.ts)。故首版不内联协作方法或 XML。若以后有明确需求，要从同一锚点的原始信号关联精确位置，另验重载、跨模块同名与重复 statement。

敏感内容沿用 [redactPreviewLine](../src/discovery/search-document.ts) 的有限识别规则。只要它会改变拟发送的任何一行，就省略该片段。保持仓库边界和 UTF-8 检查，禁止输出配置值作为附加证据，不在常规遥测里存源码。此规则无法保证识别全部敏感内容。

## 5. 验证顺序与停止条件

### 5.1 先用已有记录判断收益上限

选已有、允许使用的任务，覆盖中文症状、混合标识符、准确签名或重载、跨模块问题。先找能区分假设的样本，暂不为凑满题数搭新平台。

- **A 的入口可达性。** 同一修复前版本上比较原文与原文加代码词。提示词在看答案前冻结。人工标注可接受的声明和必须核对的证据，区分目标没有返回与返回后选错。明确符号单列，验证能否少走一次查询。
- **B 的可替代上限。** 只在有完整轨迹时，把每次 impact 的最终计划、方法原文、后续真实读取逐次对齐。同一文件版本且本次内联完全覆盖后续所需范围时，才算可能省掉一次。部分重合只记重合量。没有重复读取、锚点未命中、未调用 impact 和失败任务都保留在端到端分母。
- [现有遥测](../src/telemetry/impact-telemetry.ts)只有聚合信息，无法重建后续读取的路径、行号和哈希。缺轨迹时只对固定任务模拟覆盖范围，实际读取降幅、Token 和耗时均为未测。若已有轨迹显示重复读取主要发生在协作者或配置文件，暂停单方法内联，先复查需求。

### 5.2 在测 Agent 前，先证明评测链没有丢证据

旧脚本可以复用部分能力，不能原样用于本次对照。先用固定响应和模拟传输验证从实际工具参数到模型最终消息的完整链路，无需付费调用。以下为后续实验的接入清单，不要求同时维护两套评测系统。

| 现有路径 | 缺口和最小检查 |
|---|---|
| [任务生成](../scripts/ilv2-mac-eval-dataset.mjs)与[无模型检索](../scripts/ilv2-mac-retrieval-eval.mjs) | 旧切分以仓库、类别和题目 ID 为基础，repair 在冻结树上覆盖单文件。纯症状题可能零查询，驱动还会主动读候选和 spans。只复用题面隔离、预算和收据，另固定每题修复前的完整树与任务组。自动读取不能算 Agent 自主读取 |
| [实际工具分发](../scripts/evaluate-java-task.mjs)与[调用适配](../scripts/run-agent-trace-live.mjs) | 前者未开放 impact，投影会删除 `matchedBy`。后者只透传部分参数并固定 impact 超时。核对实际发出的 `detail`、`symbol`、`taskKeywords`、`inlineSource` 和两组等效的请求预算 |
| [模型消息序列化](../scripts/eval-tool-wire.mjs)与[旧 impact 投影](../scripts/run-agent-trace-live.mjs) | 旧投影取 `files/readPlan`，impact 切片为空。应保留 compact 的 `contexts/spans`，只对最终消息仍含有的原文计源码。验证宿主截断、结果转存、完整与部分方法、省略和后续重读 |
| [源码收据](../scripts/ilv2-mac-delivery-receipt.mjs) | 现有文本定位依赖同层路径和起始行。需识别 compact v2 文件引用及 impact 父级路径、文件哈希和子级 `s/e`。用两个文件同文、同文件重复文本、跨文件 XML 预览、CRLF 和中文验证不会错位或冒领 |

通过条件为实际请求参数、最终模型消息、文件版本、行范围、源码收据和预算逐项一致。若这一步不通过，暂停 Agent 成本对照，避免把评测脚本丢失的内容当成产品失败。

### 5.3 分开衡量入口、内联和任务成效

正式对照建议仍取 24 个已解决任务，每类 6 个，按业务任务组隔离开发与留出样本。同一问题的变体不得跨组。预先固定可接受入口、每题必要证据、失败条件和可执行验收，保留无正确入口、多个合理入口、长方法及读取量为零的样本。样本不足时报告实际分母。

| 对照 | 固定项 | 唯一变化 | 判读 |
|---|---|---|---|
| 调用方式 | 同一工具版本、同一题面、均允许 rg 和 Java MCP | 日常方式与第 3 节的调用方式 | 至少两个独立任务组更快到达正确入口，且无新增误选，才推广使用说明 |
| 预览或排序，按需 | 同一快照、相同预算和相同查询 | 每轮只改预览或排序其中一项 | 预览看正确选中率和耗时。排序看留出集至少两个任务组新增 Top 3 命中，原有精确命中不退化，响应字节中位数增幅 ≤10% |
| 单方法内联 | 同一已确认锚点、同一基础计划、同一预算 | 只切换 `inlineSource` | 核对每例能否替代读取，以及新增响应字节、额外 I/O、工具耗时。尚不能宣布任务级节省 |
| 自主完成任务 | 相同模型、推理档位、工具权限、任务分组和超时，冷热分报 | 两组共有已验证的定位方式，只有实验组可选择内联 | 建议保留门槛为后续实际源码读取次数合计下降 ≥25%，实际输入 Token 和任务耗时中位数均不增加，成功数不下降。未达标则停用内联，不扩大源码范围 |

**计量口径。** 保留现有 `cost.readBytes` 的计划量定义。`estimatedTokens` 将响应和计划相加后按字节估算，内联时会重复包含一部分源码。对照采用模型逐轮实际用量，分别报告输入、缓存输入、输出、实际读取次数、工具调用总数、任务耗时中位数和 P95。缓存输入若已包含在输入总量中，不再次累加。宿主未提供用量就标为未知，不能用字节估算替代。内联已经在响应内，后续真实重读另计。评估剩余范围时按同一文件版本的行区间取差集。

这些是建议门槛，尚无实测结果。逐题列出新增失败、丢失命中和误选，小样本同时列分子分母。任何错误归属、越界、已知陈旧内容冒充当前源码或未标明的截断，都阻断采用。

### 5.4 实施时的回归与回退

- 发现路径覆盖空、上限和上限加一、非 ASCII、模块隔离、同名重载、词汇无交集、单路未执行、XML 来源、取消及 deadline。参考[查询合同](../src/discovery/query-contract.test.ts)和[预算测试](../src/discovery/query-budget.test.ts)。
- 源码路径覆盖声明与正文位置、同一行多声明、构造器、局部类、无方法体、恢复解析、长方法、超长单行、CRLF、预算边界、路径越界、敏感内容、早晚两次变化检测及取消。检查范围和字节一致性、默认输出与计划不变。参考[读取测试](../src/discovery/evidence-source-reader.test.ts)、[紧凑输出测试](../src/agent-router/output-compact.test.ts)和[工具响应测试](../src/tools/output-shape.test.ts)。
- 调用方式、评测适配、可选内联与后续排序各自独立。停止传 `inlineSource` 即恢复原计划交付。检索试验单独撤销，不需要迁移数据、重建索引或开启 `outline/evidence`。

本次只修订方案。未安装外部项目、切换 Git 基线、接入业务仓、运行模型评测或修改产品代码。
