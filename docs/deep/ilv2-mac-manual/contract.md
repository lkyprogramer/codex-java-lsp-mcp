# ILV2-MAC 目标合同（§2）

[索引](../codex-java-lsp-mcp-index-lifecycle-v2-ai-execution-manual-2026-10-13.md) · 门状态见 [`status.json`](../../index-lifecycle-v2/mac/status.json)

## 2. 唯一目标合同

### 2.1 Mac 平台、唯一owner和最小launcher

- 一个launchd job运行一个Node daemon；小型C launcher获取独占锁后直接`exec`冻结的Node，不新增常驻guardian。cache/scheduler/publisher/GC只有一个owner；stdio仅转发本机MCP transport。
- 默认选择launchd进程组清理 + flock生命周期锁。Apple文档支持job退出时清理同进程组剩余进程，`AbandonProcessGroup=false`；这不证明任意后代都在同PGID，也不证明Node默认继承锁。MAC-02B必须实测后才能认定该路线成立。
- 锁文件固定在canonical cache root内，生命周期内不unlink、rename或被GC重建，防止不同inode上各持一把锁。launcher单次等待锁最多5 s，用monotonic时钟、`LOCK_NB`与约100 ms的sleep重试，期间不exec、不spawn、不偷锁；到期以非零退出码返回OWNER_BUSY。launchd配置显式固定`RunAtLoad=true`、`KeepAlive={SuccessfulExit=false}`、`ThrottleInterval=1`、`AbandonProcessGroup=false`，OWNER_BUSY与异常退出可重启；有意停服使用bootout或约定的正常退出0。默认10 s节流不能与故障后10 s恢复门混用；这些配置也不保证系统调度时延，G02B须实测整个故障时间线。
- launcher把锁映射到固定fd4，清除该fd的`FD_CLOEXEC`后exec绝对`NODE_BIN`。Node的Darwin spawn默认关闭未显式映射的fd，所有访问服务缓存/持有快照的受管子进程必须显式传递同一open-file-description的锁fd（IPC用fd3，lock用fd4）；下一层spawn也遵守。子进程只close自己的引用，禁止`LOCK_UN`，因为它会解除共享锁。不得靠每个子进程重新open锁文件冒充继承。
- daemon、builder/query/parser 子进程及 FSEvents helper 属于 `OWNER_PROCESS`。它们留在受管进程组内，逐级验证 PGID 和 fd 继承。`ps -o lstart` 仅辅助诊断，进程清理必须核验身份。
- 服务状态根是 `<runtime>/state/`。正式安装默认 runtime 为 `~/Library/Application Support/codex-java-lsp-ilv2`。canary 和 fixture 使用各自登记的服务状态根。静态安装只需要冻结 Node、签名 launcher 和封存凭证。
- 停止 owner 时拒绝新请求并收敛既有请求、查询和构建。异常退出后由 launchd 清理受管进程组。旧 `OWNER_PROCESS` 仍持锁时第二 launcher 只做有界等待。原锁独占且 workspace binding 可恢复后接纳静态请求。隔离 launchd 验收记录组内进程退出、锁交接、收敛和正确查询。
- MAC-02B 覆盖刚启动或稳定运行后 SIGKILL、锁暂占用、等待超时及 `OWNER_BUSY` 重启。G02B 验证原语，G09 验证活动 builder、query 和 lease 下产品恢复，按同一故障起点核对 10 秒恢复门。G06C 验证调度准入。用实际进程及锁时间线留证。
- 从旧版升级时，按原版本合同确认受管进程及旧私有 Gradle daemon 已退出。保留原 release、工具链、旧配置、私有目录和前序指针，供 [安装与回滚](../../operations/mac-17-release.md) 使用。新 owner 不启动 JVM，也不读取历史 `semantic-edges-v2.json.gz`。
- 原生部分限于capability、clonefile、FSEvents和小型exec/flock launcher，使用C17系统API；架构/协议/binary digest可验证，不做universal或Node ABI addon。clonefile只用于**缓存卷内**SEALED DB→私有tmp DB。APFS、同卷是缓存路径硬前提；业务仓库可在另一卷，capture读取实际字节，不调用clonefile。
- 不支持clone、helper缺失或runtime身份不符明确失败，不转普通复制。Node/OS升级重新冻结并跑受影响门；不能把另一PATH会话的版本当本候选版本。
- **TCC责任进程（开放决定）：** 2026-10-14的隔离launchd探针中，job的Program是本launcher，exec冻结Node后读取`~/Documents`下的文件，仍触发`kTCCServiceSystemPolicyDocumentsFolder`的`AUTHREQ_PROMPTING`。TCC把launcher记为`responsible_path`，`binary_path`为node（`status.json`的`openDecisions`引用该证据）。业务仓库位于`~/Documents/program/`，所以生产owner首次读取业务仓会等待隐私授权，未获授权时capture被阻塞。可选路线有三条：给launcher稳定的代码签名身份，再由用户一次性授权；把业务worktree迁出保护目录；或换用另一种经同一探针证明的启动拓扑。**用户2026-10-15选定第一条**，业务仓库与worktree保持原位：设`ILV2_CODESIGN_IDENTITY`时`build-macos-native.mjs`以固定identifier `com.lky.codex-java-lsp-mcp.ilv2-mac`签名，要求有团队ID且designated requirement不是cdhash，并把它写进native manifest；未设时仍为ad-hoc（隔离测试默认）。验收：签名launcher经A4探针首次读取时由用户点“允许”，之后不再提示；重编译并重新签名后仍不提示。授权的时间、designated requirement和团队ID记入`status.json`。2026-10-15已在dev路径上实测通过：首次读取弹框、用户允许后读到文件；再读无提示；改代码重编译重签（cdhash改变）后仍无提示。tccd把责任进程记为签名launcher（binary_path为node），且按**launcher绝对路径**（`identifier_type=Path`）保存授权，因此MAC-17必须把launcher装在不带版本号的固定路径，升级时原地原子替换，不能让launchd从`releases/<id>/`启动，否则每次发布都会重新弹框、daemon阻塞；经`current`软链接启动时记录的是链接还是解析后路径尚未验证，MAC-17须实测。生产路径授权并实测前，不得把生产读取业务仓视为已验证。按TCC以cdhash识别ad-hoc签名的一般行为推断，每次重建的候选binary身份都会变；该推断尚未实测，不能据此复用授权。

服务域最多一个owner。不同baseline/candidate测试实例使用隔离root和临时PGID，不构成正式多owner支持；常驻实例限制见§0.1。

### 2.2 四类状态，不共用一个 READY

| 对象 | 状态及真源 | 禁止推导 |
| --- | --- | --- |
| Job | `QUEUED → RUNNING → RESULT_RECEIVED → REAPING → SUCCEEDED/FAILED/CANCELLED`；scheduler/真实子进程退出 | result 到达不等于槽释放；数据库字段不选择 full/delta |
| Snapshot | `PRIVATE → SEALED → 可绑定 → RECLAIMED`；封存 manifest | SEALED 不等于每文件解析完整；published 是绑定关系，不是可变 DB 状态 |
| Coverage | 每文件 `COMPLETE/PARTIAL/FAILED`，另记解析/引用/构图缺口 | 坏语法不能阻止其余可用内容发布；旧成功事实不能冒充坏文件当前事实 |
| Workspace freshness | `UNVERIFIED/VERIFYING/FRESH/STALE/INVALID_ROOT`；已验证绑定 + 当前 pending | 作业失败不抹掉旧可服务快照；全局最新状态不改变已持有 view 的标签 |

全仓 census 必须覆盖所有纳入索引的文件及其结果，包括失败、删除和资源文件。结构完整但 coverage 降级的快照允许封存、绑定和查询。否定回答必须证明**查询依赖范围 coverage 完整且满足请求水位**；全仓“无调用方”需要全仓相关 coverage。无法可靠计算缺口影响闭包时返回 PARTIAL，不猜测缺口无关。

### 2.3 内容捕获、环境与身份

1. 每文件捕获一次实际字节；contentHash、AST、原始语法事实、search 文本、声明片段都从这一份字节产生。parse/resolve/graph 阶段禁止重读 live 文件。
2. capture 包含完整相对路径 census、Java/XML 内容身份，以及真正影响结果的布局、build 配置和 resolver 环境。目录新增、删除、rename、dirty/untracked、Git conflict 状态均有显式处理；不能只读 Git blob 代替过滤后的工作树字节。不得跟随符号链接越出授权 root，外部依赖按明确输入合同处理。
3. 常规 capture 只读源文件字节，可在受管 tmp 保存 staging。常规索引不用 clonefile 捕获业务文件，因此不要求业务仓库与cache同卷。逐文件读取不是整棵树的原子快照。捕获结果可代表不同文件的不同捕获时刻，但必须自洽、可追溯；扫描期间还有变化则发布后仍 STALE，并继续追赶。禁止为了等全树静止无界重启。
4. `snapshotId` 标识封存产物；`contentManifestId` 标识排序后的路径/内容/环境清单；`buildKey` 包含 schema、parser/grammar、extractor/resolver 版本及实际相关环境输入。daemon 的整体 Git SHA 只用于构建可追溯性，不自动作为解析失效键。
5. 事实库只保存相对路径、内容 hash、语法/关系和 coverage。canonical root、文件stat和访问时间在workspace sidecar；原生watch游标只在内存。禁止 seed 时全表重写目标 worktree 的 mtime/root。
6. 查询源码 preview 若需读 live 文件，必须校验 hash 与持有 snapshot 一致；不一致时返回明确缺口或读取保存的捕获片段，不能以旧 hash 标记新文本。

7. 受管创建只允许使用当前 owner 核验的私有模板。Git tree 决定纳入的路径、模式和对象。首次准备逐文件核对检出字节、Git blob 和 SHA-256。验证成员清单、布局和 buildKey 与已封存基线一致。相同策略下，后续 tree 只复用原模板中路径、模式和 blob 全部一致的普通文件。重新核对模板代次和成员清单。禁止直接从可编辑工作区继承 stat。主仓、私有模板及目标须支持同卷 APFS 克隆。普通索引不受同卷限制。

### 2.4 FSEvents、水位和 verified-noop

本地确认水位是 `(workspaceGeneration, trackerEpoch, seq)`，原生游标 `(volumeIdentity, streamIdentity, eventId)` 仅保留在当前事件流的内存状态/诊断中，不写入sidecar或binding，也不用于跨重启回放。eventId 不连续不是掉事件证据。原生 helper 传递原始恢复信号；Node 不用 `fs.watch` 猜测这些信号。

- 先建 watcher，再开始初始扫描。dispatch 先 flush/fence 已到达事件，冻结 `coveredThroughSeq = s`、root/environment 身份及 pending 集合。helper 必须定义 fence 响应的顺序，不能声称它证明今后没有迟到事件。
- pending 为 `path → maxSeq`，另有带水位的全局 `rescanRequiredThroughSeq`。drop/root/resume/无路径信号也递增本地 seq；dispatch 冻结本轮 rescan cut。本轮只清除 `maxSeq ≤ s` 且实际验证过的项；扫描期间或迟到事件生成更高 seq，留给下一轮。部分路径验证不能清全局 suspect；完整扫描也只能清除其覆盖的 rescan cut，扫描期间新增 drop/重扫水位必须保留。
- suspect 路径强制 hash。普通启动、重启、drop/事件流重建、root 身份变化、resume 后强制全量内容验证；稳定路径可用包含纳秒 mtime/ctime、size、file identity 的 stat 缓存缩小普通扫描范围。每个 active workspace 至少每 10 分钟安排一次完整 hash；idle workspace 下次使用先校验。
- 受管创建可在新 tracker 的第一轮继承一次经过认证的内容清单。发布前监听暂存目录和目标目录的共同父目录。目标监听启动后刷新临时监听，核对同一根对象、全部已登记对象身份、纳秒 ctime/mtime、模式、大小及根目录成员。Git 移动时对根 `.git` 的写入由双向登记校验覆盖。源码事件、监听中断、身份变化、策略不匹配或租约失效禁止继承。只抵消本次启动的初始核验，不继承旧水位。独立检查当前布局和 buildKey。十分钟周期从成功接管时起算。
- `MustScanSubDirs` 对作用子树递归验证；`UserDropped/KernelDropped` 或无法界定范围时全量；`RootChanged` 先重建 root 身份，根失效返回 INVALID_ROOT。重扫标记只有完整确认且当前 rescan 水位不高于本轮 cut 时解除。
- verified-noop 是成功结果：已验证的完整 manifest/environment 与绑定 base 一致，可不生成 DB，原子更新确认水位。touch、edit-revert、启动同内容校验因此可以恢复 FRESH。
- noop/publish 先核对workspaceGeneration和trackerEpoch，再使用dispatch时的绑定版本作CAS前提；epoch不同即拒绝旧结果，即使seq相同。如果base/根/环境已变，不得把旧确认套到新绑定上，重新校验或丢弃结果。pending清理仍受本轮实际覆盖范围约束。
- FRESH 只表示所声明水位已验证且当前没有已知未确认提示，不承诺文件系统在响应后绝不再改。启动后旧持久水位不能直接恢复 FRESH，必须先重新验证。

### 2.5 FullPlan / DeltaPlan 与工作量

`BuildPlan` 必含 jobId、ownerIncarnation、workspaceGeneration、captureId、contentManifestId、buildKey、确认水位、baseSnapshotId（可空）、bindingVersion、changed/deleted/affected 清单及预算。builder 不读 `buildState` 决定工作类型。

- FullPlan 从捕获清单构建全量 census 与派生关系；DeltaPlan 从兼容 SEALED base 的 clone 开始，仅更新变化文件及必要依赖闭包。坏文件移除旧事实并保存缺口；未变文件复用原有语法事实，不重读源码。
- 类型/方法导出变化、跨模块继承、调用和 XML 绑定的依赖闭包需要专门 fixture。不能证明闭包完整或 buildKey 不兼容时显式 FullPlan，原因写遥测；不得静默进入 recovering。
- 全量重解析、依赖重解析、SQL 写入分别计数。`parsedFiles` 必须等于计划要求的集合，不能用最终查询正确掩盖 delta 退化成 full。
- 私有 tmp 允许分批事务，读者不会访问它。单批 resolve/graph/SQL 必须可观测并有预算，不再用巨型事务保护不存在的读者。初始 `deltaMaxTouched=400`，MAC-11 依据时间/写放大校准；正式门前冻结。
- build 无内容变化返回 verified-noop；失败保留旧绑定；发布前必须通过封存验证。失败重试只对明确暂时原因有界一次，语法失败走 coverage，不触发重建循环。

### 2.6 调度、截止和释放

- 服务域最多 2 个活动 builder，最多 1 个 full/大作业；另一槽保留给 capture/seed/小 delta。误估的小作业发现超过阈值时保存可复用捕获、释放槽并进入 full 队列，不能占住保留槽继续长跑。
- 同 workspace 最多一个作业，其余提示合并；dispatch 重新选 base，不能把排队时的 CURRENT 路径当永久有效。队列同类 FIFO，等待中的旧 full 必须在前一 full 退出后获得机会；测量小 delta 的等待上限。
- parser worker 总量由 owner 授予 token，初始全域 ≤ 4，MAC-12 在 {1,2,4} 中冻结；不能每个 builder 各开 8 个。query 子进程初始池上限 2，有界排队，SQL/大范围解析/目录遍历不在 daemon 主事件循环同步执行。
- 请求从入口创建 budget，覆盖 resolve/create/prepare/query/preview/序列化。所有调用在 `deadline + 1000 ms` 内返回。freshness prepare 在首次 acquire 前，通常最多等 1 秒。无绑定且当前轮有可复用的兼容快照时可等到 4 秒，进入构建前停止额外等待。两种情况都最多使用进入准备阶段时剩余预算的一半。`java_status` 只读内存状态，`start=true` 返回 `started:false` 和退役说明。两个调用均不建 entry、不准备索引。
- deadline/取消撤销请求等待和响应权；共享 build 归 scheduler 管理，不因一个 caller 超时而取消。请求专属 worker 必须可终止，stop 时 queued promise 全部 settle；只做 Promise.race 和 finally 不算完成。
- 进程或worker真正停止/reap前不能释放其snapshot lease。query取消到资源收敛上限2 s；owner完整恢复仍从故障注入起≤10 s，分别核验OWNER_PROCESS和本域EXTERNAL_BUILD_DAEMON退出，超时则完整恢复门FAIL。旧OWNER_PROCESS未退出时不接纳任何请求、不开放槽或publisher/GC；它们退出且锁/binding恢复后允许静态服务，外部清理只阻塞语义，状态按§2.1披露。正式性能窗口必须等两类遗留进程清到0，不带残留JVM继续矩阵/K29；这项“零残留”不禁止语义专项按计划新启动的受管进程。
- builder 心跳每 1 s 最多一次、正常到达间隔目标 ≤ 2 s；协调线程发送 liveness，另有真实阶段 work counter。两者分开，心跳存在不能掩盖无限工作。阶段无工作进展 30 s 进入诊断，按冻结预算终止；健康大阶段必须拆批或提供可观察进展。
- full 作业上限 `max(600 s, 3 × B_full)`，B_full 在 MAC-00 取基线无故障完整 full 的中位数；无法测得基线时用 900 s 并标 UNMEASURED_BASELINE。MAC-00补测B_full=409.9 s，故full上限为1,230 s。seed/delta 作业上限 60 s。它们是终止上限，不是性能通过阈值。

### 2.7 封存、绑定、读 lease 与 GC

目标缓存格式为一个新的 `mac1/`，不读取 v9/v10/legacy 库：

```text
mac1/
  owner/                         # 稳定inode的锁文件；incarnation仅作身份/诊断
  snapshots/<snapshotId>/         # index.sqlite + sealed manifest；发布后永不写
  workspaces/<workspaceId>/
    binding.json                 # 唯一正确性提交点
    observations.json            # stat、访问统计等可丢弃观测
  jobs/<jobId>/                   # 私有捕获、tmp DB、进程身份
  verified/<snapshotId>.json      # 后台全量校验结论（VERIFIED+文件sha256 / FAILED）；2026-10-22起
```

旧版私有 Gradle home 位于快照树之外。升级保留该目录供回滚，snapshot/workspace GC 不遍历它。

已存在的 linked worktree 可以按静态索引闲置期回收。默认 48 小时，仅 `JAVA_LSP_STATIC_WORKTREE_IDLE_MS` 可指定正安全整数毫秒数，旧缓存目录的 TTL 不影响该窗口。默认关闭，`JAVA_LSP_STATIC_WORKTREE_GC=observe` 仅记录候选，`enforce` 才允许到期解绑。主仓库和配置中按 `pinned ?? lspEnabled ?? false` 选中的规范根受保护。实际前台静态事实读取续期，包括内存命中。状态读取、预热和后台构建不续期。`observations.json` 是批量写入的观测记录。正常关停时，owner 刷新待写的访问记录并写入 `mac1/idle-checkpoint.json`。重启时消费该检查点，以首次观察、最后静态访问与可信时间下限中的最晚时间恢复闲置时长，运行中用单调时钟计时。首次升级、异常退出、停用过跟踪或时间记录无效时重新给足完整闲置窗口。旧 SQL schema 绑定不能用于请求或作为种子，重建期间返回 `NOT_READY`。仅因 schema 不兼容而隔离的绑定也按同一闲置规则回收。活跃请求、在途构建和共享快照租约可以延后解绑。解除绑定后，现有快照 GC 才判断能否删除 SQLite。回收单位是 workspace binding 和可回收快照。Git worktree、未提交文件和旧版私有目录保留。

发布次序：私有写入完成 → checkpoint/关闭所有写句柄 → integrity/外键/census/派生校验 → 保证无 WAL/SHM → 写封存 manifest → 同卷 rename 到 snapshots 并同步文件/目录 → 写临时 binding、同步并原子 rename → 同步 workspace 目录。失败结果不得进入绑定。SIGKILL 恢复与断电耐久分开报告；fsync API 调用过不等于做过断电试验。

**2026-10-22 按用户要求修订（MAC-12 方案B）**：上一段的"integrity/外键/census/派生校验"对空库 full 构建照旧在绑定前完成，并同时写入 `verified/` 结论。克隆 base 的 delta/rescan 候选，绑定前只做与改动成比例的检查：checkpoint、无 sidecar、census/pipeline/schema 完整，以及本次构建写出的行。这些行是 generation 等于本次 indexedGeneration 的 file，挂在这些 file 下的 type、field、method、edge、type_ref_name，经 owner 索引查到的这些 file 拥有的 kg_node、kg_edge 及其 owner 行，再加上全部 mybatis_resource；检查内容为安全整数、引用存在和 facts 可解码。SQLite 页级 integrity、外键、未改动行和文件 sha256 移到后台校验。后台每次只查一个仍被绑定的快照，被新发布取代时放弃。结论为 FAILED 时：隔离该快照及其上派生、尚未校验的绑定，进入 NOT_READY；派生的在途作业拒绝发布（`base-failed`）；工作区下一轮必须 full 构建，不回退到旧快照。未校验快照可以作为零差量或 seed 的来源，FAILED 结论作用于共享它的全部绑定和由它克隆的作业；已校验快照做零差量绑定时，按结论中的 sha256 重新哈希比对。manifest 升级为 `mac3`（去掉 file.sha256），旧格式按严格读取规则隔离后重建。此修订只用于新运行；历史运行保留原口径和结论。

`binding.json` 一次提交：formatVersion、workspaceId、canonicalRoot、root/volume identity、workspaceGeneration、bindingVersion、snapshotId、contentManifestId、buildKey、trackerEpoch、coveredThroughSeq。统计字段可另写；这些正确性字段不能拆成 CURRENT 与游标两次无关系写入。

SnapshotStore 在唯一 owner 内串行处理 acquire/publish/GC 删除决策；所有使用者用同一种 lease：请求、query worker、候选扫描、builder base、正在发布的候选。base 从选中到 clone 完成保持 lease；base/reader 最后一个使用者结束才能回收。已标记删除的对象不再授予 lease。

请求在有界 prepare 之后一次 acquire，直到结束固定同一 snapshot。发布不会更新该请求的 view 或 freshness 标签。跨发布的 hits/coverage/preview 必须仍指向同一内容身份；无法取得本工作区已验证绑定时返回 NOT_READY，不能借未核验 sibling 应答。

零差量目标 worktree 完整核验 manifest/buildKey 后可直接绑定现有快照；响应 repoRoot/workspaceId 来自目标绑定。这是已证明的同内容复用，不是 sibling 推测。不同内容使用 clonefile + delta；文件 hash 和证据路径仍按目标工作区验证。

**S5a · 零差量绑定的摘要校验。** 每次绑定已验证快照都需要当轮的完整数据库 SHA-256。只有同一 owner 内、同一快照和同一有效 VERIFIED 记录、文件身份一致且读取仍在进行的订阅者可以共读一次。读取前后核对设备、inode、长度及纳秒级 mtime 和 ctime。各轮预读结果只能用于本轮的一次绑定。读取结束后新请求必须重新读取。文件属性只能使结果失效，不能单独证明内容正确。禁止按已完成摘要跳读或跨 owner 保存校验信任。

单候选沿用原预读时机。多候选只允许在目标内容清单确定后，预读一个清单精确匹配、已验证且尚未缓存候选内容的首选快照。认证的零改目标可优先选择对应候选。同一不可变清单对象可免逐项比较。其他候选仍按原规则逐文件比较。换候选或转构建时退订。取消只影响本轮，最后一位订阅者退出后中止读取。实际读者退出前保留快照租约。

每次绑定单独核验清单、封存权限、旁路文件、内容身份和验证记录。提交前再次核对源库身份和目标工作区的根、代次、事件流及绑定版本。撤销 VERIFIED 后，在重新验证成功前禁止据此新增绑定。首次等待后台验证的增量库沿用 MAC-12 规则。失败、隔离、替换、回收、记录变更和 owner 重启均不得沿用旧结果。

GC 仅处理无绑定、无任何 lease、无有效在途发布/进程的快照和 tmp。删除 workspace 绑定前必须确认无活动请求、排队/运行作业及待确认 root 状态；所有删除分支用同一个判定，不靠固定 grace 猜安全。进程退出后至多两个 GC 周期收敛；初始 GC 周期 30 s。历史生产缓存不在新 GC 删除范围。

**W1～W4 · 受管创建。** 私有 `POST /internal/worktree-checkout` 使用与检出通知相同的鉴权和请求上限。prepare 只接收已登记家族、固定提交和检出规则摘要。owner 最多保留一个热模板，最多同时接收四个创建请求。每次签发的凭据有效期 30 秒。arm 从 Git 注册槽反查私有暂存根，校验根对象后启动发布监听。claim 一次性核对最终注册、目标根与事件。abandon 或过期释放关联状态。仅创建器处理 Git 写入。owner 只管理自己的缓存。凭据不能跨 owner 使用。重启后首次准备在 owner 锁下回收旧代私有缓存。模板克隆按 Git 路径分为最多 6 批。全部批次结束后才认证或清理。首次绑定仍执行完整数据库摘要、封存检查、CAS、GC 与租约规则。目标监听接管后，claim 额外等待首次绑定最多 200 ms。超时不取消绑定。增量封存允许同一工作线程先关闭写连接，再检查旁路文件、设置只读权限并开启独立只读连接。发布前再次核对文件身份。无访问退休规则同 S5b。

**S5b · 工作区检出通知。** 仅创建调用方触发一次。Git 成功后记录目录设备号和 inode，后台复核注册、检出及 Java 成员。通知只发送 Git 家族标识、注册槽名和 workspaceId。owner 只从当前有效别名配置对应的 Git 公共目录反查注册槽。双向注册信息、根身份、实际构建根和 Java 检出必须匹配。家族标识只用于定位，不能证明内容相同。

内部 `POST /internal/worktree-ready` 只复用本机现有的 IPv4 回环 listener。每次监听启动生成独立随机凭据，仅写入用户私有的 `owner-endpoint.json`。拒绝 Origin、错误凭据、路径参数、压缩和超过 2 KiB 的正文。不采纳任意地址覆盖或重定向。202 仅表示接收通知，204 表示忽略。通知不改变五工具合同、状态查询语义、固定仓库列表或 Git 结果。

同时最多一个通知占用后台核验名额。首查与通知复用运行实例、tracker 和首轮任务。没有业务请求接管时只核验一次，允许零差异绑定，禁止投机启动 builder。提交前核对根和本轮跟踪水位，相关变化保留待处理状态。无访问时首次尝试结束后最长保留 60 秒，期间禁止周期核验和失败重试。首次查询接管后仍按正常时限、调度和发布规则执行。

首次核验结束后，如果没有可用绑定且仍在等待业务查询接管，状态返回 `NOT_STARTED`，提示直接发起静态查询，不提供定时轮询指令。仅预热的实例退休时不新建仓库缓存元数据。没有其他实例持有同一把锁时释放仓库所有权。

### 2.8 schema 与精度边界

- 新 schema 使用安全小整数 surrogate PK；所有 Node number 读取必须满足正整数和 `Number.isSafeInteger`。hash 用固定长度 BLOB 做查找辅助并比较原文，碰撞不可合并两个实体；不把任意 int64 hash 当 number 主键。
- file/owner/kind 等重复身份正规化；对外ID与快照内部surrogate key分离。共享事实库只保存workspace无关的`declarationKey`（规范化相对路径/kind/owner/signature），对外`symbolId`在目标workspace绑定处组合workspaceId与该key，不把root/workspace前缀写进共享DB。对命名符号，`symbolId`由workspace身份、相对源码路径、声明kind、qualified owner/name及擦除后的成员签名派生，不含snapshotId、generation、行号或数据库行号；跨full/delta/noop及无关发布保持稳定。可编码规范化身份或hash并校验原文，不能以hash碰撞合并实体。多源根同FQN仍按源码路径区分。
- 方法声明键为 `method:v3:<owner>#signature`，`identityVersion=3`、`factsRevision=6`，外层 `jsym:mac1` 不变；type/field ID 保留。参数签名计入参数类型与声明符上的数组维度，并正确处理带注解 varargs。旧 method key（包括 mac1 包裹）返回 `REJECTED`，其中 mac1 包裹的旧键为 `reason=MALFORMED`，给出重新定位提示，不保留别名；mac1 之前的 ID 格式也拒绝。旧库和缓存按现有版本机制重建。当前格式的 mac1 符号ID在当前view解析，签名/名称/源路径改变或符号删除才失效，返回NOT_FOUND/AMBIGUOUS并给出重新定位提示，不猜测重绑定。root同路径重建生成新workspace身份，旧workspace ID明确拒绝。方法体、注释、行位移不改变命名符号ID，但sourceHash/range随新snapshot更新。匿名/局部符号若没有可证明的结构身份，显式返回`stability=SNAPSHOT`的evidence handle，不能混称长期symbolId。
- `evidenceHandle`才包含snapshot/capture/sourceHash与range，服务精确版本读取；它与跨请求symbolId是两种用途，不为每次发布重造符号ID。索引组织按真实查询计划验证。
- 当前 facts 已使用 deflate 压缩。字典编码不是预定必做项；先测重复列、索引和压缩 BLOB 的物理占比，再决定 MAC-12 的收益项。同一候选只读一个正式schema，内部试验缓存可重建；若选择提前发布，后续schema变更的重建成本按§3.1披露，不保留旧格式兼容读取。
- 同一相对路径的静态声明、调用者和源码仍按独立 workspace binding 查询。隔离验收见 K26。
- 内容寻址语法缓存仅在 MAC-12 的 profile 支持时引入；key 含字节与 grammar/extractor 版本，缓存位置无关语法数据。模块、路径和 resolver 结果不能仅凭相同 contentHash 复用。

### 2.9 标识符与数据模型

| 字段 | 定义/生成边界 | 存储和使用范围 |
| --- | --- | --- |
| workspaceId | canonical root与卷/根身份导出的工作区身份；同路径根替换产生新值 | binding和请求路由；不同worktree不同ID |
| workspaceGeneration | 同一workspace的输入边界变更代数，root/env重建递增 | binding/plan；拒绝旧作业结果，不是每次内容发布号 |
| trackerEpoch / seq / coveredThroughSeq | 当前watcher的随机epoch、提示序号与本轮已验证上界 | 当前epoch内是接受结果、清pending、确认FRESH的正确性字段；binding与snapshot身份原子提交。重启后的旧持久值仅供追溯，不能恢复FRESH；新 epoch 必须全量 hash，仅 §2.4 受管首次接管例外 |
| rescanRequiredThroughSeq | 最近要求全量/子树重扫的提示水位 | 内存；只有覆盖该cut的验证能清除 |
| captureId | 一次内容捕获尝试的唯一ID，不代表全树同一时刻 | job/结果/诊断；关联捕获字节与派生事实 |
| contentManifestId | 排序路径、内容hash和相关环境清单的digest | sealed manifest/binding；判断同内容复用 |
| buildKey | schema/parser/grammar/extractor/resolver及相关环境版本digest | 判断事实可复用；不含无关daemon提交号 |
| snapshotId | 一个封存产物身份 | store/lease/evidence；不承担符号长期身份 |
| bindingVersion | workspace绑定每次publish或noop确认递增的CAS版本 | 单次原子binding提交；旧验证不能覆盖新绑定 |
| declarationKey | workspace无关的相对路径/kind/owner/signature身份 | 共享事实库；surrogate PK只作库内关联 |
| symbolId / evidenceHandle | 跨发布命名符号身份 / 特定捕获版本的证据句柄 | 前者用于多步工具调用；后者校验版本/hash/范围 |
| ownerIncarnation / jobId | 单次daemon生命周期ID / 单次作业ID | IPC与日志，拒绝旧结果；不代替flock锁 |
| volumeIdentity / streamIdentity / eventId | 当前FSEvents来源和事件位置 | 内存/诊断；不是内容真源或持久恢复点 |
