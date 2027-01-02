# MCP 工具

公开工具面由 [PUBLIC_JAVA_TOOLS](../mcp-server-factory.ts) 固定为五个工具。工具负责参数校验、传递请求预算和格式化响应。

- `java_status` 无仓库选择器时返回跨传输统一的 server 状态（`server`、`resource`、`index` 及按需 `registry`）；指定仓库时只读内存状态，默认 `compact` 返回 `version: 3` 与派生静态 `state`（`READY`、`PREPARING`、`NOT_STARTED`、`UNAVAILABLE`）及恢复指引，普通 `start=false` 不返回旧版 `started`/`lsp`。`start=true` 不启动 runtime，返回 JDT 退役说明（带仓库选择器时附带退役元数据）。
- `java_symbol` 用 `operation=query` 查询静态声明。`detail=locate` 只返回定位信息，`detail=compact` 保留可供 `java_impact` 使用的 `symbolId`。实验性 `outline` 和 `evidence` 由 `JAVA_LSP_EXPERIMENTAL_SYMBOL_OPS=1` 启用。
- `java_impact` 用符号、位置或多个锚点生成静态影响计划。`auto` 与 `fast` 使用相同的静态路径并保留各自的默认期限。调用方和实现关系应在源码中核实。
- `java_diagnostics` 在参数校验后返回 `JDT_REMOVED`。编译诊断可由项目自身的构建流程提供。
- `java_runtime` 的旧控制参数在校验后返回 `JDT_REMOVED`。共享 HTTP 拒绝 `all=true`。

旧版 `backend=jdt`、`operation=position`、`operation=references` 和 `semanticPolicy=required` 调用会收到 `JDT_REMOVED`。
