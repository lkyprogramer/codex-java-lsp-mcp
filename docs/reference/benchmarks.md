# 基准测试与 Task36 验证入口

本文档整理 `codex-java-lsp-mcp` 的隔离 benchmark 与 Task36 故障/确定性验证入口。所有命令都必须在隔离验证运行根下执行，遵守 [README.md](../../README.md#开发与验证) 中的隔离硬门禁。

## Benchmark 入口

```bash
sh scripts/run-isolated-node.sh scripts/run-isolated-validation.mjs --profile targeted -- \
  node dist/benchmark-agent-impact.js --repo-root {candidate}/fixtures/generic-java --project-id generic-java \
  --warm-state cold-nolsp --strategy impact --runs 5 --verbosity diagnostic

sh scripts/run-isolated-node.sh scripts/run-three-repo-cold-matrix.mjs \
  --baseline <approved-baseline-sha> \
  --output-dir /tmp/java-v32-matrix-<id> \
  --<repo-a> <repo-root-a> --<repo-b> <repo-root-b> --<repo-c> <repo-root-c>

sh scripts/run-isolated-node.sh scripts/run-isolated-validation.mjs --profile targeted -- \
  node --test scripts/run-three-repo-cold-matrix.test.mjs scripts/verify-three-repo-cold-matrix.test.mjs
```

三仓矩阵的仓库参数名称与冻结 golden 场景配置见 [three-repo-cold-matrix-runbook](../three-repo-cold-matrix-runbook.md)；同预算检索评测方法见 [scripts/README.md](../../scripts/README.md#同预算比较-java-查询)。

`cold-nolsp` 是静态影响基准的执行模式。固定 Java 输入的 commit、场景、请求预算和样本数，使用独立的 Java fixture 与运行根。保留历史 `warm-auto`、`warm-required` 和 semantic first-touch 报告供比较时辨认能力差异，其驱动已退役。

## Task36 机器可读产物入口

```bash
sh scripts/run-isolated-node.sh scripts/run-isolated-validation.mjs --keep --profile targeted -- \
  node dist/benchmark/task36-mutation-matrix.js --output '{state}/task36-mutation.json'

sh scripts/run-isolated-node.sh scripts/run-isolated-validation.mjs --profile targeted -- \
  node --test scripts/task36-fault-suite.test.mjs

sh scripts/run-isolated-node.sh scripts/run-isolated-validation.mjs --profile targeted -- \
  node --test scripts/task36-multiprocess-smoke.test.mjs

sh scripts/run-isolated-node.sh scripts/run-isolated-validation.mjs --profile targeted -- \
  node dist/benchmark/verify-determinism.js --input /tmp/<repo>-determinism-20.json --expected-runs 20
```

需要保留输出的 Task36 命令必须使用 `--keep` 与 `{state}`；以 wrapper 最后打印的 `preserved isolated validation root` 作为产物根。不要把 `--output` 指向当前 checkout、在线 cache 或正在使用的 Java 仓库。
