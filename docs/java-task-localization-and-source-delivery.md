# 从业务问题定位 Java 入口，按需返回关键源码

方案修订稿 · 依据 Astra xhigh 对 `main` 的复审更新。源码基线为 `4460b9d4a97dcc6760b6a973c7ff76630784ba2b`。下文区分现有能力和拟议改动，验收数字均为待验证的建议值，现有仓库门禁除外。实施时记录实际候选提交与目标仓版本。

## 决策与顺序

**先用现有工具验证定位效果和重复读取，再校准评测，最后按证据决定是否开发单方法内联。** 继续使用本地 SQLite 快照和现有五个 MCP 工具。暂不引入 ZeroGrep、SpannerCG、图数据库、向量库、SCIP 构建步骤或跨仓服务。

| 阶段 | 要回答的问题 | 允许的变更 | 交付与去向 |
|---|---|---|---|
| 一 · 验证现状 | P0-A 能否更快选对入口？P0-B 单个锚点方法最多能省几次读取？ | 使用已有工具、样本和轨迹，不改代码 | 逐题对照表，A、B 分别给出继续、停止或证据不足的结论 |
| 二 · 校准评测 | 评测能否证明模型收到了哪一版源码，实际用了多少 Token？ | 仅隔离评测脚本、固定样本和测试 | 可复核的请求、源码收据和计量结果。可与第一阶段并行准备 |
| 三 · 验证单方法内联 | 同一次 impact 附带源码能否降低任务总成本？ | 仅在满足准入条件后开发可选的 `inlineSource` 并做对照 | 先验证接口合同与固定锚点，再对照自主任务，决定保留或停用 |

**两项 P0 独立决策。** A 达标即可推广调用方式。A 的检索改进、第二个方法、XML 内联和多跳图查询均不在这三阶段的开发范围内。B 缺少真实轨迹时，可用第二阶段校准后的工具补采现有版本的基线，再回到第一阶段判定。模拟覆盖率不能证明实际节省。

## 第一阶段 · 用现有工具验证业务定位与重复读取

### 实施范围

先选少量已有且获准使用的任务，优先覆盖中文症状、混合标识符或路径、精确签名或重载、跨模块问题。每题固定修复前的完整仓库版本、索引状态、模块范围、原始题面和预算。同一业务问题的变体归入一个任务组。补充词根据题面预先写定，禁止从补丁或标准答案反推。独立标注可接受的声明、必要源码范围及判断依据，允许多个正确入口或没有可确认入口。

#### A · 按已知信息选择入口

| 已知信息 | 首次动作 | 何时可以继续 |
|---|---|---|
| 准确类名、带参数的方法选择器或仍有效的 `symbolId` | 分析影响直接调 `java_impact(symbol=...)`。只查名称位置用 `java_symbol(operation=query, query=..., detail=locate)` | 歧义时核对签名和模块。精确查询不拼接 `terms`。[静态查询](../src/tools/symbol.ts)的 `locate` 不能与 `symbolId` 组合 |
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

确认一个入口后，用候选的 `declaration.symbolId` 调 `java_impact`。评测先固定为 `fast`，日常需要精确绑定时仍可用 JDT。`taskKeywords` 只在锚点确定后参与分析。

```json
{
  "repoRoot": "/work/example",
  "symbol": "<已确认候选的 declaration.symbolId>",
  "taskKeywords": ["examReport", "visible", "schoolId"],
  "semanticPolicy": "fast"
}
```

- [符号解析](../src/tools/symbol-target.ts)会在本次请求重新定位。上次只有坐标时，先核对声明文件的哈希和身份。compact v2 可能需要从 `files[fileIndex]` 取路径及哈希。跨文件 XML 的 `evidenceRange` 不能代替声明位置。若文件变化或无法确认，重新定位，避免旧行号落进另一个方法。
- 纯中文在英文仓中没有词汇重叠时，依据新线索换一次英文领域词或独立路径。验证阶段将补查与首轮结果分开记录。没有证据就说明缺口。`PARTIAL`、`NOT_READY`、`truncated` 不能证明不存在。`selectionLimited` 表示还有排名靠后的结果。

#### 两个已知入口如何核对

假设已经分别确认切换学校的方法和读取报告权限的方法。问题是“切换后写入的学校范围，下一次请求是否用到了”。可以借鉴 SpannerCG [按两个端点追踪流程](https://github.com/cloudspannerecosystem/spannercg/blob/e647ecc3732369f3ac5bdcbfcb592a780374b997/src/mcp/server-instructions.ts#L32-L37)的提问方式。当前 [`anchors[]`](../src/tools/impact.ts) 接收的是已核对的坐标，返回共同的阅读计划。它不承诺搜索出两点间的路径。

请求中的 `repoRoot` 和 `anchors[].file` 均使用绝对路径。[stdio 代理](../src/stdio-owner-proxy.ts)按客户端工作目录展开相对路径。客户端工作目录与仓库根目录不同时，可能触发[仓库边界检查](../src/repo-resolver.ts)的 `OUTSIDE_REPO`。

```json
{
  "repoRoot": "/work/example",
  "anchors": [
    {"file": "/work/example/src/main/java/example/SchoolSessionService.java", "line": 32, "column": 17},
    {"file": "/work/example/src/main/java/example/ExamReportService.java", "line": 46, "column": 9}
  ],
  "taskKeywords": ["schoolId", "scope"],
  "semanticPolicy": "fast"
}
```

先看写入处更新了什么、按哪个用户和学校标识保存，再看读取处取的是同一份状态、缓存还是请求参数。若出现直接调用，核对调用表达式、接收者与重载。若两次请求通过会话或缓存关联，关键证据是写入键、读取键、刷新时点和失效条件。即使两个文件都入选，缺少中间证据时也只能报告“已确认写入和读取入口，尚未确认状态如何传递”。这一类缺口优先查状态读写，增加调用图深度未必有帮助。

#### B · 逐次核对哪些读取可能省掉

使用现有 `java_impact`，只在离线分析时模拟第三阶段的单方法交付。对每个任务按调用顺序执行以下核对。

1. 固定每次 impact 的锚点、文件版本和最终 `contexts[].spans`。按第三阶段的归属、原文、敏感行和预算限制计算可返回的行。不能确认方法或哈希时标为无法验证。
2. 将后续每次实际读取按路径、文件哈希、行区间与此前可交付内容对齐。同一调用请求的全部源码都能由一次内联覆盖，且不需要重新校验新版本，才计一次可替代读取。仅覆盖部分行就只记重合行数和字节。一次读取命中多次 impact 也只计一次，写入后重新按版本核对。
3. 记录每题全程读取调用数、可替代次数、部分重合量及剩余读取去向。全程口径见第二阶段。按组汇总可替代次数占全程读取次数的比例，并保留未调用 impact、未命中、零读取和失败任务。分母为零时报告原始计数，比例无定义。

[现有遥测](../src/telemetry/impact-telemetry.ts)只有聚合信息。没有后续读取的路径、版本和范围时，只能给出固定样本的可交付行数，实际可替代次数、Token 和耗时均标为未知。

### 验收标准

| 交付 | 必须能从记录复核的内容 | 继续条件 |
|---|---|---|
| A 的定位对照 | 同一工具、题面和预算下比较日常 `rg` + Java MCP 与上述调用方式。另对同一文本查询仅切换是否加 `terms`，分别记首轮 Top 3、Top 8 命中、最终选择、误选、补查次数和到首个正确入口的耗时。精确符号直达单列。无正确入口的题看能否避免误选 | 至少两个独立任务组更快确认正确入口，且没有新增误选或丢失原有正确入口，才推广调用方式。未确认的任务逐题列出，不从分母删除 |
| B 的读取对照 | 逐次列出锚点、计划、可交付范围、后续读取和可替代理由。区分锚点本身、协作者、XML 与配置 | 建议至少两个独立任务组各有一次可完整替代的真实读取，且未触发下述停止条件，才把 B 列为开发候选。这个门槛只筛查需求，正式收益由第三阶段判定 |

### 停止条件

- **A 的调用方式达到推广门槛**，只更新调用说明。未达标且没有稳定失败模式时，保留日常方式。若至少两个独立组出现同类遗漏，先按附录区分索引覆盖、截断、排序和选择错误，单独提出最小试验。第一阶段不修改生产检索。
- **B 没有可替代读取，或重复读取主要集中在协作者、XML 或配置**，停止单方法内联。仅有一个独立组命中或轨迹不足时标为待补证，不以模拟值通过，也不阻塞 A。
- 两项都有逐题记录和明确结论后，本阶段即可结束。保留负结果，无需先凑齐正式对照的 24 题。

## 第二阶段 · 补齐评测链、源码收据和 Token 计量

### 实施范围

只改隔离评测脚本、样本和相应测试，沿用一条任务执行链。验证专用行为由 `JAVA_LSP_ISOLATED_VALIDATION=1` 或显式选项启用，默认关闭。以 [evaluate-java-task](../scripts/evaluate-java-task.mjs) 为入口，复用 [run-agent-trace-live](../scripts/run-agent-trace-live.mjs) 的执行和传输逻辑。先用固定的 MCP 响应模拟第三阶段合同，使用 `fetchImpl` 返回预制模型响应，走默认请求序列化并开启 `verifyRequestDelivery=true`。注入 `chat` 与请求校验互斥。此阶段无需真实新服务、付费模型或生产代码改动。

| 环节 | 现有缺口 | 最小实施范围 |
|---|---|---|
| 任务和判定 | [现有任务切分](../scripts/ilv2-mac-eval-dataset.mjs)未按业务问题隔离变体。[无模型检索](../scripts/ilv2-mac-retrieval-eval.mjs)会主动读候选和范围，纯症状题可能没有查询。[MAC-10 适配器](../scripts/eval-mac10-live.mjs)按语料库恢复冻结树，只评 QA 和限定单文件的 repair | 定位题按第一阶段的声明判定。QA 使用答案合同，repair 在隔离副本按允许修改范围和可执行测试判定。逐题核对修复前整树，跨文件修复缺少匹配判定器时单列未覆盖，不交给单文件判定器打分 |
| 工具声明和分发 | 任务入口未向模型开放 impact，发现结果投影可能丢失 `matchedBy`。旧调用适配只传部分参数，固定 impact 超时，并强制打开实验符号操作 | 比对模型可见声明、实际发出的 MCP 请求和原始响应。覆盖 `query/terms/searchMode/detail/preview`、作用域、`symbol` 或坐标、`taskKeywords`、`mode/verbosity/semanticPolicy/deadlineMs`、`inlineSource`。两组预算相同，默认场景关闭 `JAVA_LSP_EXPERIMENTAL_SYMBOL_OPS` |
| 原始版本留存 | `extractSourceEvents` 缺少 compact v2 和 impact 正文，repair 写入后可能只剩新文件 | 在工具返回、下一次写入前产生 `SOURCE_FETCHED`，按路径和 SHA-256 核对并复用现有快照保存原始版本。写入后再读须归到新版本。只保存获准的隔离样本，不在常规遥测存源码 |
| 投影和预算 | [旧序列化](../scripts/eval-tool-wire.mjs)把 impact 投影到 `files/readPlan` 并返回空 `slices`，`boundSourceResult` 未覆盖内联 | 保留 `contexts[].spans`、原文和省略原因。预览、内联、普通读共享每题累计源码行数及 UTF-8 字节预算，再受单条消息上限约束。同一预算下重复序列化应得到相同结果，按实际送达量扣减一次。只按完整行缩减，更新 `s/e`、完整性和截断原因 |
| [交付收据](../scripts/ilv2-mac-delivery-receipt.mjs) | 同层查找路径和起始行无法验证嵌套片段，原始结果也可能被宿主截断或转存 | 用调用 ID 和文本指针关联最终模型请求体与工具结果。[compact v2](../src/tools/symbol.ts) 优先取 `evidenceRange` 自带的路径和哈希。省略时才取 `declaration` 的文件信息或 `files[declaration.fileIndex]`，防止跨文件 XML 误归 Java。impact 从父级取 `path`、`source.contentHash`，从子片段取 `s/e/text`。逐段与对应版本原文比对，只为最终请求中可验证的正文签发收据 |
| [逐轮用量](../scripts/openai-compatible-chat.mjs) | `mergeUsage` 可能把「已测、缺失、已测」重新标为已测，缺字段也可能被当成零累加 | 保留每次真实请求的原始 usage，按字段检查所有轮次后再求和。某轮缺少输入量，整题输入量未知。只缺缓存明细则仅缓存量未知。禁止用总量、字节估算或最后一轮补缺 |

#### 统一计量口径

- **主指标为每题从开始到结束的独立源码读取调用数。** 一次显式读源码的工具调用计一次，批量多文件、多片段仍计一次。实际重读、失败尝试和转存后读取分别按调用计。返回源码行的 `rg` 计入，纯路径或计数查询不计。预先固定分类规则，两组相同。随定位和 impact 附送的内容计源码预算与 Token，工具本身计入总调用数，不再拆成独立读取。
- **另报 impact 后的读取及同版本重读。** 同一次调用只归一次。未调用 impact 的任务仍按实际读数进入主指标，后续读数标为不适用。固定脚本主动读取、服务端内部 I/O 和 Agent 自主读取分栏。缺轨迹标未知，不能补零。
- **交付量与用量分开核算。** 同一调用的同一结果经重复序列化或保留在历史消息中，源码预算只扣一次。新调用再次送达同一段则再次扣减。每轮模型输入按实际 usage 全计，含重复上下文，缓存输入若为输入子集不再相加。分别报告输入、缓存输入、输出、工具调用总数、任务及工具耗时中位数与 P95。
- **保留现有成本字段。** `cost.readBytes` 仍是计划量。`estimatedTokens` 合并响应和计划估算，可能重复包含已内联的源码。两者均不参与实测 Token 判定。剩余待读范围按同版本行区间取差集。

### 验收标准

用固定输入给出预期值，逐项核对实际参数、最终请求体、内容哈希、交付收据、预算余额和逐轮用量。至少覆盖以下正反例。

| 验证场景 | 必须观察到的结果 |
|---|---|
| 工具声明缺参、旧端忽略参数、超时被改写，或已知可交付的锚点既无正文也无原因 | 能识别不兼容并拒绝进入对照。歧义、未命中和失效 ID 归入原有分支，不冒充内联省略 |
| 不同文件同文、同文件重复文本、跨文件 XML、中文和 CRLF，随后写入再重读 | 旧收据仍能验证旧版本，新收据只匹配新版本。错路径、错行、错哈希、仅取回未发送均不得计为送达 |
| 完整方法、部分窗口、仅有省略原因、预算为空、恰好到上限及超一行或一字节、宿主截断或转存 | 最终文本与行号、字节、收据一致。截短的方法不能保留 `completeMethod=true`。消息中只剩文件指针时正文交付量为零，后续读取另计 |
| 两次序列化、同一次读多片段、后续真实重读、零读取、无 impact、任务失败 | 重复序列化不改变内容及计数。一次调用读三个片段后另读一次共计两次。全部任务保留，零与未知可区分 |
| 逐轮输入为 10,000、缺失、5,000，另有只缺缓存明细的样本 | 前者整题输入未知，不能报告 5,000 或 15,000 为完整值。后者仍可核算总输入，缓存明细保持未知 |

### 停止条件

- 任一正常样本对不上，或反例能被误判为通过，暂停成本对照，修正评测链。缺少某项必需证据时，该项不可判定，不得删题或按零计入收益。
- 全部固定样本符合预期即可结束本阶段。模拟通过只证明评测链可用。B 仍缺轨迹时，只补采获准的现有版本基线。真实候选服务的兼容性留在第三阶段核验。

## 第三阶段 · 实现并验证最小范围的 inlineSource

**只有第一阶段 B 达到开发候选门槛、第二阶段固定样本全部通过，且能用现有锚点事实与校验后的文件确认方法归属，才启动本阶段。**先用明确的方法声明验证最小路径。无法证明归属的输入只返回计划。A 是否需要改检索不影响本阶段。

### 实施范围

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

#### 方法归属和文件版本

1. **沿用首次解析事实。** 从 [queryAnchor 请求缓存](../src/agent-router/java-index-router.ts) 复用同一代次的 [AnchorFacts](../src/java-index/index-types.ts)，保留 `file.contentHash`、`file.parseState`、方法 ID、声明范围和 `bodyRange`。沿用[现有批量加载](../src/java-index/sql/anchor-loader.ts)，不新增 `queryFiles`、第二套缓存或请求视图。保持 [declaredMethodId](../src/agent-router/anchor.ts) 仅在精确命中方法声明名时用于调用方分析。
2. **单独验证位置归属。** [SQL 锚点查询](../src/java-index/sql/facts-store.ts)包含结束列且只返回排序首项，[阅读范围](../src/java-index/sql/sql-read-ranges.ts)在精确列未命中时还会按行回退。两者都不能单独证明唯一归属。要求 Java 文件解析为 `COMPLETE`、方法身份一致且有方法体。按[位置约定](../src/runtime/source-range.ts)核对真实行长、从 1 起算的 UTF-16 列及左闭右开区间 `[start, end)`。声明名核对 `nameRange`，正文位置还须落在 `bodyRange`。输出的 `s/e` 为从 1 起算、两端均包含的行号。
3. **不能唯一确认就省略。** 优先用本次解析的符号。裸坐标只描述当前版本，不能证明历史坐标仍指向同一声明。遇到仅表示行号的第 1 列、越界列、右花括号后一列、只能按行回退、无方法体或解析状态为 `RECOVERED`、`FAILED` 的情况，均省略正文。构造器、局部类中的方法或同一行多个声明，无法消除歧义或按整行分离时也只给计划。
4. **在范围查询返回时记下变化。** [请求视图](../src/java-index/snapshot/request-view.ts)固定索引代次，`changedDuringRequest` 无法验证磁盘内容。在 [buildReadPlan](../src/agent-router/read-plan.ts) 收到 [queryReadRanges](../src/java-index/snapshot/query-ops.ts) 的结果后、[物化窗口](../src/agent-router/retrieval/candidate-positions.ts)前，按路径保留锚点的 `sourceChanged`。无需在窗口、阅读单元和重建窗口之间逐层复制标记。已知变化时直接标记 `SOURCE_STALE`，避免被空范围掩盖。
5. **只对最终锚点做一次附加校验读取。** 复用[读取器](../src/discovery/evidence-source-reader.ts)的仓库边界、UTF-8、文件身份、2 MiB 上限和全文件哈希校验。读到的版本必须匹配所持快照。晚发现替换或哈希变化时同样清空该路径的失效范围，更新缺口和计划字节，保持 `items` 与 `selectedPaths` 对齐，禁止按旧行号切新文件或退回历史正文。

#### 请求与输出

- 在[工具入口](../src/tools/impact.ts)和 [ImpactOptions](../src/agent-types.ts) 传递开关。未传或为 `false` 时，选点、计划、响应结构和磁盘读取行为保持原样。不开启实验性 `outline/evidence`。
- 在[路由器](../src/agent-router/index.ts)确定最终计划后，复用[窗口选择](../src/discovery/evidence-unit.ts)的可用部分。逐行保留 LF、CRLF、末行和非 ASCII 原文。若 [redactPreviewLine](../src/discovery/search-document.ts) 会改写拟发送的任意一行，本次省略正文。该规则只能识别部分敏感内容。禁止附送配置值，禁止将源码写入常规遥测。
- 读取器当前未接收取消信号，超时抛普通 Error。沿用[请求预算](../src/runtime/deadline-budget.ts)，在读前、分块读取和返回前检查取消与 deadline。请求级终止使用带类型的错误，经 [rethrowIfTerminal](../src/runtime/intelligence-error.ts) 抛到边界。只在附加读取余量不足或遇到已识别的可恢复错误时省略正文。
- 在[结果组装](../src/agent-router/format.ts)和[紧凑输出](../src/agent-router/output-compact.ts)中按实际锚点路径挂载 `source` 或 `sourceOmitted`，两者互斥。框架锚点的显示角色可能为 `FW`，不能只找 `TGT`。加上 `indexView` 并完成裁剪后[核算最终字节](../src/agent-router/output-v6.ts)。不向 worker 请求所有候选的全文。

### 验收标准

#### 先验证真实服务与固定锚点

| 检查 | 通过标准 |
|---|---|
| 公开合同 | 按[现有合同测试](../src/mcp-server-factory.test.ts)覆盖 `stdio` 和 `streamable_http`。两种传输均保持 5 个工具，输入顶层无 `oneOf/anyOf`，保留隐藏的旧 `anchorRole` 兼容。序列化 `tools/list` 中的 `tools` 数组，默认 ≤7,902 B、实验配置 ≤8,760 B，禁止提高基线 |
| 真实运行端 | [注册入口](../src/mcp-server-factory.ts)允许额外字段，旧版[处理器](../src/tools/impact.ts)会剥掉未知参数。核实实际服务的 `tools/list` 显式声明 `inlineSource` 为可选布尔值。再用两个已知锚点验证，短方法应收到原文，无方法体的声明应收到明确省略原因。仅请求成功不能排除旧服务静默忽略。另验歧义、失效 ID 和多锚点错误合同 |
| 归属和原文 | 覆盖声明、正文、重载、相邻同一行声明、右开边界、列 1、行外列、局部类和构造器。逐段核对哈希、行范围与原文。无法证明身份的样本不得错发。框架锚点按实际路径交付，协作者和 XML 均无正文 |
| 边界和终止 | 覆盖空范围、长方法、超长单行、中文及非 BMP 字符、CRLF、无末尾换行、各项预算上限及上限加一、路径越界、敏感行、早晚两次变化检测、取消及 deadline。校验省略原因、剩余范围、计划字节和最终响应字节。参考[读取测试](../src/discovery/evidence-source-reader.test.ts)、[紧凑输出测试](../src/agent-router/output-compact.test.ts)和[工具响应测试](../src/tools/output-shape.test.ts) |
| 固定锚点对照 | 在同一版本、同一锚点、同一基础计划和预算下只切换开关。关闭时不增加 I/O，开启时除已验证失效的范围外不改变原计划。逐例记录交付、可替代读取、新增字节、真实 I/O 及工具耗时，核对第二阶段收据。固定锚点结果只用于确认实现和开销 |

#### 再验证 Agent 自主完成任务的效果

正式对照建议取 **24 个独立留出任务**，中文症状、混合标识符或路径、精确签名或重载、跨模块各 6 个。按业务任务组隔离开发样本和留出集，同一问题的变体不得跨组。预先冻结任务版本、正确入口、必需证据、失败条件和验收方式。保留多个合理入口、无可确认入口、长方法及零读取样本。没有独立任务判定的纯定位题只用于 A，不混入任务成功率。

两组使用相同候选版本、模型、推理档位、定位方式、工具权限、预算和超时。对照组关闭内联，实验组允许 Agent 自主选择。逐题配对，冷启动与稳态分报。保留未使用内联、未调用 impact、失败及超时的全部尝试，列出新增失败、误选和丢失的证据。按第二阶段统一口径同时满足以下条件才保留功能。

1. **全程独立源码读取调用数合计下降至少 25%。** 降幅为 `(对照组总次数 − 实验组总次数) / 对照组总次数`。同时列出两组原始调用数、任务数和 impact 后的读取情况，不能只统计成功启用内联的任务。
2. **每题实际输入 Token 总量的中位数、任务耗时中位数均不增加，任务成功数不下降。** 同时报告缓存输入、输出、总工具调用及 P95，说明慢任务和失败原因。
3. **正确性与兼容性检查全部通过。** 无错误归属、越界、已知陈旧源码、未标明截断、预算突破或默认行为回归。

### 停止条件

- 准入缺证据就留在前两阶段。真实服务不兼容、任何正确性检查失败或收据与实际交付不一致时，停止自主对照，先定位到产品或评测链。
- 样本不足、对照组读取总数为零或必需指标未知时，报告实际分子分母和未覆盖项，结论为证据不足。不得降低标准或用估算值判定通过。
- 完整对照未达收益门槛时，停止传 `inlineSource`，保留原计划交付。无需迁移数据、重建索引或调整检索排序。达标后仍由调用方显式开启，第二个方法、XML、多跳路径及默认开启均须另行评估。

## 附录 · 如何判断定位遗漏是否值得另做试验

以下只用于解释第一阶段的失败。先排除索引未覆盖、模块或源码集选错、扫描预算不足。至少两个独立任务组出现同类问题后才考虑对应试验，每次只验证一个变量。

| 观测结果 | 单独试验 | 采用指标 |
|---|---|---|
| 补充英文词后已经找到 | 复用现有查询方式 | 首个正确入口耗时、误选率 |
| 正确声明已在前列，Agent 仍选错 | 固定候选和顺序，仅替换成更能区分任务的直接注释或框架键预览。每项仍只发一份 | 正确选择率、误选率、定位耗时。排名应完全相同 |
| 多路都排在前列，合并后被挤出 | 仅离线比较当前轮转和按各路名次倒数求和。保留精确、表名路径和单路独有命中 | Top 3、Top 8、新增及丢失目标，分开报告 |
| 锚点正确，关键协作者仍被漏掉 | 核对 [原始关系信号](../src/agent-router/evidence.ts)、候选位置、计划入选和窗口覆盖。区分没有边、排序淘汰、无范围、已返回但未读 | 必需证据实际覆盖率。只有已存在的边反复被淘汰，才值得试一次有界的关系排序对照 |
| 只有报错原文可搜到 | 保留限定范围的字面量查找 | 是否找到正确方法及额外读取开销，不增加全仓内容索引 |

**诊断边界。** [当前检索](../src/java-index/sql/entity-search.ts)在 `limit=8` 时各路取到 9 条用于判断是否还有候选。三路顺序共享扫描预算，后一路可能根本没执行。文档路先保留每个声明的最佳文档，合并又只保留先到的命中。[公开结果](../src/discovery/query.ts)还将标识符和结构词都映射成 `identifier`。不能从 `matchedBy` 反算各路名次。需要每路 Top 20 时，在隔离环境对同一快照单独做深度 20 的诊断，记录各路是否完成。不要把诊断输出当成原请求的候选或耗时。

**图排序的边界。** 只在已确认锚点、范围和预算内对照，保护显式目标和方向。无向相关性最多参与排序。若正确目标没有进入索引、候选池或根本没有可用边，调权无法找回。本方案不实现随机游走、多跳扩展或新的公开图查询。

若后续另行验证排序，建议留出集至少两个独立组新增 Top 3 命中，原有精确命中不退化，响应字节中位数增幅 ≤10%。发现路径回归覆盖空输入、上限和上限加一、非 ASCII、模块隔离、同名重载、词汇无交集、单路未执行、XML 来源、取消及 deadline。参考[查询合同](../src/discovery/query-contract.test.ts)和[预算测试](../src/discovery/query-budget.test.ts)。

**首版只给一个方法的原因。** [候选物化](../src/agent-router/materialize-candidates.ts)会合并不同来源的位置，文件级关系无法证明第二个方法的身份。[MyBatis 适配器](../src/agent-router/framework/mybatis-adapter.ts)按 namespace 找资源，跨模块重名时仍需核对[模块可见性](../src/java-index/sql/search-docs.ts)。若将来有明确需求，须从同一锚点的原始信号关联精确位置，另验重载、跨模块同名与重复 statement。

## 附录 · 两个外部项目与现有实现的取舍

### 先选对比较对象

[Google Cloud 文章](https://cloud.google.com/blog/products/databases/cut-ai-coding-agent-token-costs-with-code-graphs-on-spanner)报告，在开源仓库内部 A/B 中，相比普通文件搜索，Token 用量最多减少 50%，工具调用最多减少 65%。文章明确指出效果受代码结构、语言、推理强度和宿主输出限制影响。没有提供足以推算本项目增量收益的逐题 Java 数据，也没有用我们的现有 MCP 作对照。

[ZeroGrep 的十项修复实验](https://github.com/yigitkucuk/zerogrep#benchmarks)则显示，平均读取次数从 17.9 降到 7.0，修复成功率同为 70%，平均任务耗时从 244.1 秒升至 416.7 秒。两个实验的基线和任务不同。这里采纳它们提出的问题，分别测定位质量、实际读取、全程成本和任务结果，不将外部百分比设为本项目目标。

### 从 SpannerCG 的实现中取舍

以下源码链接固定在 SpannerCG 的 `e647ecc3`。它面向团队共享图和跨仓查询，支持 Spanner Omni 本地部署。编译器提供的引用依赖可选的 SCIP 产物，缺少时允许按名称尽力解析。源码获取还支持读取已存储内容。因此，直接引入会增加索引维护、运行依赖和数据边界管理，当前单用户、单工作区任务没有证明这些成本值得承担。见[部署及 SCIP 说明](https://github.com/cloudspannerecosystem/spannercg/blob/e647ecc3732369f3ac5bdcbfcb592a780374b997/README.md#L234-L262)和[源码提供器](https://github.com/cloudspannerecosystem/spannercg/blob/e647ecc3732369f3ac5bdcbfcb592a780374b997/src/mcp/source-provider.ts#L125-L166)。

| SpannerCG 的做法 | 本项目的决定 |
|---|---|
| [默认暴露 explore](https://github.com/cloudspannerecosystem/spannercg/blob/e647ecc3732369f3ac5bdcbfcb592a780374b997/src/mcp/tools.ts#L861-L881)，把导航、关系和源码放在一次回答里 | 已知符号时用现有 `java_impact(symbol=...)` 直接分析。入口未知时允许先消歧，不为减少一次调用而猜目标。不新增第六个工具 |
| [点名符号优先，其他候选结合多词和图关联](https://github.com/cloudspannerecosystem/spannercg/blob/e647ecc3732369f3ac5bdcbfcb592a780374b997/src/mcp/tools.ts#L3491-L3635) | 区分用户明确给出的代码名与 Agent 推测的翻译词。保护明确锚点。中文仍沿用现有分词。多词解释先在固定候选上做实验 |
| [在候选子图上做带重启的随机游走](https://github.com/cloudspannerecosystem/spannercg/blob/e647ecc3732369f3ac5bdcbfcb592a780374b997/src/mcp/tools.ts#L2996-L3048)，对边双向计分 | 图上接近只说明相关。调用方向、重载、动态分派仍须看具体证据。暂不引入随机游走。先确认现有有向关系能否解释遗漏 |
| [大方法围绕路径上的调用点截取并保留签名](https://github.com/cloudspannerecosystem/spannercg/blob/e647ecc3732369f3ac5bdcbfcb592a780374b997/src/mcp/tools.ts#L4242-L4265) | 优先给真实命中行。没有正文命中位置时，明确只是开头窗口。其他文件保留计划，避免从文件级关系猜测方法 |
| [按宿主可内联容量裁剪，重新统计保留下来的内容](https://github.com/cloudspannerecosystem/spannercg/blob/e647ecc3732369f3ac5bdcbfcb592a780374b997/src/mcp/tools.ts#L4483-L4526) | 对最终 JSON 和模型实际收到的内容分别核算。标清已交付行、片段完整性与省略原因。宿主若把结果转存为文件，后续读取照计。不照搬字符阈值或按仓库大小放宽预算 |
| [区分磁盘源码、索引时源码和已变化文件](https://github.com/cloudspannerecosystem/spannercg/blob/e647ecc3732369f3ac5bdcbfcb592a780374b997/src/mcp/source-provider.ts#L145-L166) | 只发送读取时与所持快照哈希一致的工作区原文。文件变化就提示重新定位，不退回历史正文，也不按旧行号切新文件 |

### 本地已经具备的能力

- [静态发现](../src/discovery/query.ts)使用[意图分类](../src/discovery/query-intent.ts)、[中文双字及标识符拆词](../src/java-index/entity-scoring.ts)和[三路 SQL 检索](../src/java-index/sql/entity-search.ts)。标识符、参数及调用等结构词、[签名和框架文档](../src/discovery/search-document.ts)按名次轮转去重。方法体报错、配置值与任意 SQL 文本没有全量覆盖。
- [当前 impact](../src/agent-router/index.ts)汇合静态调用、方法关系、框架、词法和可选 JDT 证据。[排序](../src/agent-router/family-ranker.ts)对同类信号限制累计贡献，[阅读计划](../src/agent-router/read-plan.ts)保护锚点与核心关系。balanced 仍按 6 个文件、14 KiB 的原计划执行。[紧凑输出](../src/agent-router/output-compact.ts)的 `contexts[].spans` 代表建议阅读的行区间。
- 仓库还有[内部图查询](../src/java-index/sql/sql-queries.ts)和[上下文规划器](../src/context-engine/plan-query.ts)。其 `factsForStore` 提供方法、类型、XML 范围等事实，未提供已校验的工作区正文。当前公开 impact 也没有走这套规划。仅打开内部 `includeSource` 无法完成本需求，没必要把两套规划串在一次请求里。
- [历史决策 D15、Q10](post-ilv2/decisions.md)记录，曾有方案让平均召回提高 3.79 个百分点，收到的源码字节中位数却增加 45.82%。独立 `outline/evidence` 收益未定，当时模型未拿到 `java_impact`。继续保持实验开关关闭，不据此推断本次同调用交付的效果。
