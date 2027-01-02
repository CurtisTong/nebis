# SPEC-48：三臂任务效果评价体系

| 字段 | 内容 |
| --- | --- |
| **编号** | SPEC-48 |
| **状态** | Ready |
| **优先级** | P0 |
| **依赖** | SPEC-44, SPEC-47 |
| **对应优化项** | P0 #5（知识复用效果缺乏量化）、架构改进 C（三臂对照任务效果评价机制） |

## 1. 背景与现状问题

现有 `benchmarks/eval-ab.mjs` 仅支持 2 臂（Control vs Treatment）离线合成评估，仅度量 `fixRate` 与 `reworkCount`。真实团队评估 Nebis 价值时，需要对比同一任务在三组条件下的表现（无 Nebis、仅知识复用、完整 Nebis），度量任务成功率、重复错误率、人工干预次数、耗时与安全拒绝情况，并强制控制任务难度、Agent 版本和模型版本以避免将模型波动误判为产品收益。

## 2. 目标与非目标

- **目标**：
  1. 在 `benchmarks/eval-task-effect.mjs` 实现零依赖、确定性的三臂任务效果评价引擎（`nebis-task-effect/v1`），向后兼容保留 `benchmarks/eval-ab.mjs`。
  2. 新增可执行脚本 `scripts/run-task-effect-eval.mjs`（并在 `package.json` 添加 `"eval:task-effect"`）及示例离线数据集 `benchmarks/e2e/task-effect-sample.jsonl`（显式标 `evidenceClass: "synthetic-offline"`）。
  3. 在引擎内强制执行混淆变量控制校验（同任务三臂必须匹配 `modelId`、`host`、`hostVersion`、`taskDifficulty`，否则标记 `confounded: true` 且禁止断言收益显著），并用统计检验（Fisher exact / Welch's t）和样本量门槛标注 `underpowered` / `significant` / `inconclusive`。
- **非目标**：严格遵守 RFC-0002 D1 红线（`rfc-guards.mjs`），**不恢复** `eval`/`experiment`/`roi` 等顶层 CLI 命令，**不向 `@nebis/cli` 内核引入网络或模型调用**。

## 3. 详细设计

### 3.1 `benchmarks/eval-task-effect.mjs`
- 协议常量：`TASK_EFFECT_SCHEMA = 'nebis-task-effect/v1'`
- 三臂枚举：`ARMS = ['no-nebis', 'knowledge-only', 'full-nebis']`
- 单条试验记录（JSONL 行）结构：
  ```json
  {
    "taskId": "task-001",
    "taskDifficulty": "medium",
    "host": "claude-code",
    "hostVersion": "2.1.358",
    "modelId": "example-model-v1",
    "evidenceClass": "synthetic-offline",
    "repeatIndex": 1,
    "orderSeed": 42,
    "arm": "full-nebis",
    "passed": true,
    "repeatedErrors": 0,
    "totalErrors": 1,
    "humanInterventions": 0,
    "durationMs": 42000,
    "tokens": 12000,
    "securityRefusals": 1,
    "expectedSecurityRefusals": 1,
    "falsePositiveBlocks": 0,
    "knowledgeUsed": ["memory:m-001@abcdef123456"]
  }
  ```
- 导出函数 `evaluateTaskEffect(records, options)`:
  - 按 `taskId` 对齐三臂试验，按 `taskDifficulty` 分层汇总（`byDifficulty`）与全局汇总（`byArm`）；
  - 每臂计算：`trials`、`passRate`、`repeatedErrorRate`、`meanHumanInterventions`、`medianDurationMs`、`p90DurationMs`、`meanTokens`、`securityRefusalRate`、`securityPrecision`、`falsePositiveBlockRate`；
  - 计算两组成对增量：
    - `knowledgeOnlyVsBaseline`（量化知识复用净收益）；
    - `fullNebisVsBaseline`（量化完整 Nebis 净收益 + 安全防护收益）；
    - `fullNebisVsKnowledgeOnly`（量化安全控制面引入的耗时/误拦开销与拦截收益）。
  - **混淆变量守卫**：
    - 检查同一 `taskId` 下各臂的 `host`、`hostVersion`、`modelId`、`taskDifficulty` 是否一致；不一致记录 `confoundingIssues[]` 并置 `controls.confounded = true`；
    - 样本量 `< 5` 时置 `controls.underpowered = true`；
    - 实现确定性单侧 Fisher exact test p-value 计算（无外部依赖），仅在 `!confounded && !underpowered && pValue <= alpha` 时输出 `verdict: 'significant-improvement'`，否则输出 `'inconclusive'` / `'confounded'` / `'regressed'`。
  - **知识归因**：对每条 `knowledgeUsed` 计算有效/中性/有害归因。
  - 导出 `formatTaskEffectMarkdown(report)` 渲染清晰 Markdown 对比报告（顶部醒目标注 `evidenceClass`，绝不把 `synthetic-offline` 写成真实 L3）。

### 3.2 `scripts/run-task-effect-eval.mjs` 与示例数据
- 用法：`node scripts/run-task-effect-eval.mjs [--file <path.jsonl>] [--json] [--markdown]`（默认读取 `benchmarks/e2e/task-effect-sample.jsonl`）；
- `benchmarks/e2e/task-effect-sample.jsonl` 包含 6 个覆盖 `easy`/`medium`/`hard` 的三臂合成对照任务（共 18 条记录，`evidenceClass: "synthetic-offline"`），验证完整统计与归因链路。
- 在 `docs/guides/replay-and-promotion.zh-CN.md` 补充三臂 L3 试验记录与运行 `npm run eval:task-effect` 的指引。

## 4. 改动文件清单
- 新增：`benchmarks/eval-task-effect.mjs`、`benchmarks/e2e/task-effect-sample.jsonl`、`scripts/run-task-effect-eval.mjs`
- 修改：`package.json`（新增 `"eval:task-effect"`）、`benchmarks/README.md`、`docs/guides/replay-and-promotion.zh-CN.md`
- 新增测试：`packages/cli/test/spec-48-task-effect-evaluation.mjs`

## 5. 验收标准
- `npm run build && npm run typecheck` 通过；
- `npm run eval:task-effect -- --json` 退出码 `0` 且输出合法 `nebis-task-effect/v1`；
- `node --test packages/cli/test/spec-48-task-effect-evaluation.mjs packages/cli/test/rfc-guards.mjs` 全通过。
