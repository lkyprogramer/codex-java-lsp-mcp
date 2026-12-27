# 基准测试与 Task36 验证入口

本文档整理 `codex-java-lsp-mcp` 的隔离 benchmark 与 Task36 故障/确定性验证入口。所有命令都必须在隔离验证运行根下执行，遵守 [README.md](../../README.md#开发与验证) 中的隔离硬门禁。

## Benchmark 入口

```bash
sh scripts/run-isolated-node.sh scripts/run-isolated-validation.mjs --profile targeted -- \
  node scripts/run-isolated-jdt-benchmark.mjs \
  --repo-root /source/java-repo --revision <exact-sha> -- \
  node dist/benchmark-agent-impact.js --repo-root {repo} --project-id <id> \
  --warm-state cold-nolsp --strategy impact --runs 5 --verbosity diagnostic

sh scripts/run-isolated-node.sh scripts/run-three-repo-cold-matrix.mjs \
  --baseline <approved-baseline-sha> \
  --output-dir /tmp/java-v32-matrix-<id> \
  --<repo-a> <repo-root-a> --<repo-b> <repo-root-b> --<repo-c> <repo-root-c>

sh scripts/run-isolated-node.sh scripts/run-isolated-validation.mjs --profile targeted -- \
  node --test scripts/run-three-repo-cold-matrix.test.mjs scripts/verify-three-repo-cold-matrix.test.mjs
```

三仓矩阵的仓库参数名称与冻结 golden 场景配置见 [three-repo-cold-matrix-runbook](../three-repo-cold-matrix-runbook.md)；同预算检索评测方法见 [scripts/README.md](../../scripts/README.md#同预算比较-java-查询)。

## 真实 JDT 基准的双层隔离

`warm-auto`、`warm-required`、semantic first-touch 等会启动真实 JDT 的基准，必须把目标 Java 仓库和精确 revision 交给双层隔离 harness；不得把当前在线项目目录直接作为 JDT workspace：

```bash
sh scripts/run-isolated-node.sh scripts/run-isolated-validation.mjs --profile targeted -- \
  node scripts/run-isolated-jdt-benchmark.mjs \
  --repo-root /path/to/source-java-repo --revision <exact-sha> -- \
  node dist/benchmark/semantic-first-touch.js --repo-root {repo} <other-args>
```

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
