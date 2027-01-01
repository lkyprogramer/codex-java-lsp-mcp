一旦我所属的文件夹有所变化，请更新我。
本目录承载 `java_impact` 的 agent 级 Java 静态路由器。
它合并 SQLite 源码索引、内部 rg、调用关系和框架证据，生成有界阅读计划。
公共 MCP 工具面是 ImpactResult V6，不是历史 v5 handler 面。

## 文件清单

- `README.md` | 目录说明 | 说明 agent router 目录职责。
- `index.ts` | 路由实现 | 解析 anchor/profile，生成 rgPlan，执行安全 rg，合并静态候选，评分并输出 readPlan、suppressed、evidenceGaps 和 metrics。
