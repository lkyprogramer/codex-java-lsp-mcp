# README 历史归档（2026-12-26 拆分移出）

以下内容在 2026-12-26 精简 `README.md` 时移出，仅作历史验收与实验背景记录，不构成现行上手、运行或部署依据。现行说明见 [README.md](../../README.md)、[MAC-17 安装与发布合同](../operations/mac-17-release.md) 与 [HANDOFF.md](../../HANDOFF.md)。

## 原 README · MAC-17 历史验收记录

历史[索引就绪修复与单次真实验收](../index-lifecycle-v2/mac/mac-17/index-ready-fix-acceptance.md)通过：启动事务在原 120 秒预算内等待只读索引屏障，再提交 READY（历史验收口径；`07c6ccf` 起索引屏障改为导入后独立的 600 秒预算，见 [README.md](../../README.md) 设计边界）。17 项定向检查和唯一真实语义验收通过。客户端 106.150 秒 READY，首次引用 430.448 ms。历史正式 G17 FAIL 保留，候选供本地审查，尚未部署。

此前隔离失败见[安装期恢复与准备后语义验收](../index-lifecycle-v2/mac/mac-17/install-prepared-acceptance.md)。依赖恢复通过。JDT 在原 120 秒内 READY。精确定义通过，首次引用超时，完整验收仍失败。

## 原 README · 已归档实验计划与容量评审索引

以下 `archive/evidence-2026-11-17` 标签下的文档记录了 `java_symbol(operation=evidence)` 的分阶段实验计划，以及 `measure-query-load --worker-count 1|2` 的容量与模型对照评审结论：

- 实验计划：`git show archive/evidence-2026-11-17:docs/next-stage/evidence-protocol-experiment-plan.md`
- 实验评审：`git show archive/evidence-2026-11-17:docs/next-stage/evidence-protocol-experiment-review.md`
