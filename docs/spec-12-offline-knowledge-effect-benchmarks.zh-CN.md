# SPEC-12：离线知识效果基准套件深化（Fix Rate / Regression Rate / 多项目对比）

| 字段 | 内容 |
| --- | --- |
| **编号** | SPEC-12 |
| **状态** | 已完成（2026-12-24） |
| **优先级** | P0 |
| **所属计划** | [SPEC-PLAN-2026-12-24-ROADMAP](./spec-plan-2026-12-24-roadmap.zh-CN.md) |
| **依赖** | [SPEC-06](./spec-06-team-manifest-and-policy.zh-CN.md)、[SPEC-07](./spec-07-team-publish-and-skill-gates.zh-CN.md)、[SPEC-08](./spec-08-team-repo-ci-validation.zh-CN.md) |
| **预估规模** | M（2 人日） |

---

## 1. 背景与问题

[RFC-0002](./rfc-0002-long-term-positioning-and-slimming.zh-CN.md) 已将 nebis 定位为 **AI Coding 知识资产治理层（知识治理与效果验证基础设施）**，并明确**保留离线基准测评**（区别于在线 A/B 实验与费用/BI 平台）。

当前 [benchmarks/](../benchmarks/README.md) 已具备三套基础脚本与回归测试：

- `benchmarks/eval-corrections.mjs`（纠正识别：Precision / Recall / F1 / 分层）；
- `benchmarks/eval-recall.mjs`（召回质量：`recallAt1` / `recallAt3` / `mrr` / `precisionAtReturned` / 分层 `slices` / `falseRecallRate`）；
- `benchmarks/eval-e2e.mjs`（On/Off 端到端对比，支持 `mock` 与外部 `--driver`，当前统计 `passRate` 与 `recurrenceRate`）；
- `benchmarks/run-all.mjs` 与回归门禁 `packages/cli/test/eval-benchmarks.mjs`。

但要作为“效果验证基础设施”向上层平台与团队交付可信度量，仍有三项关键缺口：

1. **核心治理指标尚未标准化**：`eval-e2e.mjs` 未显式定义和汇总 **Knowledge Fix Rate（复发/失败消除率）** 与 **Regression Rate（引入回归率）**；`eval-recall.mjs` 的精确率仅有整体值，缺少按 `lexical` / `synonym` / `bilingual` 分层的 Recall Precision；
2. **多项目横向对比缺失**：当前默认只跑单套语料/任务集，无法在同一次离线评估中横向对比不同技术栈/项目语料在开启知识治理前后的收益与副作用，也缺少回归守护任务（`off` 本身通过、`on` 不应被规则干扰变差）的覆盖；
3. **版本间基线对比与结构化报告不足**：缺少统一 `schema: 1` JSON 报告与 `--baseline <prev.json>` 差值/告警，不便于 CI 回归门禁与上层平台数据消费（SPEC-13）。

---

## 2. 目标与非目标

### 目标

- 明确定义并计算三项核心离线治理指标：
  - **Recall Precision（分层）**：正例查询返回项精确率（按 `lexical` / `synonym` / `bilingual` 分层）+ 负例查询误召回率（`False-Recall Rate`）；
  - **Knowledge Fix Rate**：`off` 模式下失败（未通过或触发 `antiPattern`）的配对运行中，`on` 模式通过且未触发 `antiPattern` 的比例；
  - **Regression Rate**：`off` 模式下原本通过的配对运行中，`on` 模式转为失败或触发 `antiPattern` 的比例。
- 扩展 `benchmarks/run-all.mjs` 支持**多项目语料清单**（`--projects <manifest.json>`，内置至少 2 套不同技术栈的匿名项目集，每套含修复任务与回归守护任务）与**基线对比**（`--baseline <report.json>`），产出统一 `schema: 1` 的 JSON 报告与可读 Markdown 摘要。
- 强化 `packages/cli/test/eval-benchmarks.mjs` 回归门禁：锁死核心离线指标下限与 `regressionRate` 上限（默认 `0`），并校验报告 schema、多项目与基线差值。

### 非目标

- 严禁将任何基准测评代码移入 `packages/cli/src/`（严格留在 `benchmarks/` 与测试目录）。
- 不做在线 A/B 实验、实时流量分桶、费用/Token 计费账单或 BI 报表。
- 默认 `mock` 驱动继续保持 100% 离线零网络；外部真实模型评估仍通过现有 `--driver "<cmd>"` 显式传入，且 `mock` 结果在报告中持续标注 `mock-non-causal`，不冒充真实因果效果。

> **验证等级说明（P1-05）**：离线基准的 `mock-non-causal` 报告**不是 L3 效果证明**。L3 需要外部独立 driver、声明为 held-out 的任务集、每任务至少 3 次运行，以及记录的基线/对照（off）与处理（on）结果；`benchmarks/eval-e2e.mjs` 报告以 `heldOut` 与 `verification` 叠加字段标注 `not-claimed` 或 `L3`（`mock-non-causal` 永远为 `not-claimed`）。T0–T3 是闸门/证据档位，不是 L1–L3 验证等级（T3 replay 只对应 L2，不是 L3）。详见 [Replay、验证等级与 Promotion 指南](./guides/replay-and-promotion.zh-CN.md)。

---

## 3. 核心契约与设计

### 3.1 指标定义与计算口径

所有比率字段在报告中均为 **0–100 的百分数数值**（保留 2 位小数，沿用现有 `eval-recall` / `eval-e2e` 的百分比口径）；计数为整数。

**Recall Precision（分层）**：对同一查询集按 `slice` 分组。

- 正例查询（`slice` ∈ `lexical` / `synonym` / `bilingual`）：
  - 设返回命中集合 `hitKeys = hits.map(h => `${h.kind}:${h.id}`)`，期望集合 `expected`；
  - `precision = totalReturned === 0 ? 0 : 100 * (hitKeys 中属于 expected 的数量) / totalReturned`；
  - 分层对象输出 `{ total, recallAt1, recallAt3, precision, mrr }`；整体 `suites.recall.precision`（并保留现有 `precisionAtReturned` 同值别名）。
- 负例查询（`slice === 'negative'`，`expected` 为空）：
  - `False-Recall Rate = 100 * (返回至少 1 条命中的负例查询数) / 负例查询总数`；
  - 分层对象输出 `{ total, falseRecalls, falseRecallRate }`；整体 `suites.recall.falseRecallRate` 与现有字段一致。
- 除数为 0 时：正例 precision/recall 为 `0`，负例 falseRecallRate 为 `0`。

**Knowledge Fix Rate / Regression Rate**：在 `eval-e2e.mjs` 中按 `(taskId, runIndex)` 将 `off` 与 `on` 的每次运行配对（同一任务同一 runIndex 为一对；现有运行模型两种模式 runs 数一致，按索引配对确定且无随机性）：

- `offFailing`：`off` 模式下未通过（`!requiredPattern` 或触发 `antiPattern`）的配对数；
- `fixedOn`：`offFailing` 中 `on` 模式通过且未触发 `antiPattern` 的数量；
- `offPassing`：`off` 模式下原本通过（`requiredPattern` 匹配且未触发 `antiPattern`）的配对数；
- `regressedOn`：`offPassing` 中 `on` 模式转为失败或触发 `antiPattern` 的数量；
- **Knowledge Fix Rate** = `offFailing === 0 ? null : round(100 * fixedOn / offFailing, 2)`；
- **Regression Rate** = `offPassing === 0 ? 0 : round(100 * regressedOn / offPassing, 2)`。

任务集需同时支持两类任务：修复任务（默认 `off` 失败、`on` 依预期规则通过）与回归守护任务（`off` 本身通过，`on` 也应通过且不触发 `antiPattern`）。守护任务的 `expectedRuleId` 可为 `null` 或一个已召回规则；mock 驱动下其 `mockOffOutput` 与 `mockOnOutput` 均满足 `requiredPattern` 且不含 `antiPattern`。

### 3.2 统一离线基准报告 Schema（`schema: 1`）

```json
{
  "schema": 1,
  "generatedAt": "2026-12-24T00:00:00.000Z",
  "driver": "mock",
  "suites": {
    "corrections": { "precision": 100.0, "recall": 98.2, "f1": 99.09 },
    "recall": {
      "recallAt1": 55.56,
      "recallAt3": 63.89,
      "precision": 48.94,
      "falseRecallRate": 8.33,
      "bySlice": {
        "lexical": { "total": 12, "recallAt1": 100, "recallAt3": 100, "precision": 100, "mrr": 1 },
        "synonym": { "total": 12, "recallAt1": 58.33, "recallAt3": 75, "precision": 0, "mrr": 0.667 },
        "bilingual": { "total": 12, "recallAt1": 8.33, "recallAt3": 16.67, "precision": 0, "mrr": 0.111 },
        "negative": { "total": 12, "falseRecalls": 1, "falseRecallRate": 8.33 }
      }
    },
    "e2e": {
      "knowledgeFixRate": 90.0,
      "regressionRate": 0.0,
      "passRateOff": 0.0,
      "passRateOn": 90.0,
      "counts": { "offFailing": 30, "fixedOn": 27, "offPassing": 0, "regressedOn": 0 }
    }
  },
  "projects": [
    {
      "id": "backend-api",
      "stack": ["java", "spring-boot"],
      "tasks": 6,
      "runsPerTask": 3,
      "recallPrecision": 80.0,
      "falseRecallRate": 0.0,
      "knowledgeFixRate": 100.0,
      "regressionRate": 0.0,
      "passRateOff": 33.33,
      "passRateOn": 100.0,
      "counts": { "offFailing": 12, "fixedOn": 12, "offPassing": 6, "regressedOn": 0 }
    }
  ],
  "baselineDiff": null
}
```

说明：

- `projects[]` 至少包含 2 个项目，每个项目包含 `id`、`stack[]`、任务/查询计数、召回指标、fix/regression 指标与计数；按 `manifest.projects` 顺序输出。
- `suites` 为全局默认套件（既有纠正/召回/端到端基线），`suites.recall.bySlice` 必须包含 `lexical` / `synonym` / `bilingual` / `negative` 四个键；`suites.recallAliases` 可保留为附加套件。
- 为兼容既有脚本，报告顶层继续保留现有 `corrections` / `recall` / `recallAliases` / `e2e` 字段（内容与旧版一致或为 `suites` 对应项的扩展视图）；`schema`、`driver`、`projects`、`baselineDiff` 为新增顶层字段。
- 所有报告与测试数据不得包含密钥/本机路径；`findSecrets` 校验扩展覆盖新数据集与报告。

### 3.3 多项目清单与内置数据集

- 清单文件 `benchmarks/projects/manifest.json`（`schema: 1`）：

```json
{
  "schema": 1,
  "projects": [
    {
      "id": "backend-api",
      "stack": ["java", "spring-boot"],
      "tasks": "backend-api/tasks.json",
      "corpus": "backend-api/corpus.json",
      "queries": "backend-api/queries.jsonl"
    },
    {
      "id": "web-ui",
      "stack": ["react", "typescript"],
      "tasks": "web-ui/tasks.json",
      "corpus": "web-ui/corpus.json",
      "queries": "web-ui/queries.jsonl"
    }
  ]
}
```

- 相对路径按清单文件所在目录解析；校验 `schema === 1`、`id` 唯一且符合 `^[a-z0-9][a-z0-9-]{0,63}$`、栈标签为非空小写 slug 数组、文件存在且可解析、任务 `antiPattern` / `requiredPattern` 为合法正则；非法清单退出码 `2`。
- 内置至少 2 套不同栈的匿名数据集：`benchmarks/projects/backend-api/` 与 `benchmarks/projects/web-ui/`，各自包含 `corpus.json`（记忆与技能，不复用真实项目内容）、`queries.jsonl`（含 `lexical` / `synonym` / `bilingual` / `negative` 分层）与 `tasks.json`（≥2 个修复任务 + ≥2 个回归守护任务），全部脱敏且通过 `findSecrets` 扫描。
- `--projects <file>` 覆盖默认清单；省略时使用内置 `benchmarks/projects/manifest.json`。

### 3.4 `benchmarks/run-all.mjs` 命令行与基线对比

保留现有参数 `--json`、`--out <file>`（写入 JSON 报告），新增：

```bash
node benchmarks/run-all.mjs \
  [--projects <manifest.json>] \
  [--baseline <report.json>] \
  [--json] [--markdown] [--out <file>] \
  [--fail-on-regression]
```

- `--json`：stdout 输出 `schema: 1` JSON 报告；`--out` 同时写文件。
- `--markdown`：stdout 输出可读 Markdown 摘要（含全局指标表、各项目对比表、基线差值/告警表）；可与 `--out` 同用。
- 默认（无 `--json`/`--markdown`）：输出人类可读摘要，保留原有三段摘要语义并追加多项目与基线段。
- `--baseline <report.json>`：
  - 读取并校验基线报告必须为 `schema === 1` 且含可比较指标，否则退出码 `2`；
  - 输出 `baselineDiff`：
    ```json
    {
      "baselineGeneratedAt": "...",
      "baselineDriver": "mock",
      "metrics": {
        "suites.recall.recallAt3": { "baseline": 63.89, "current": 65.0, "deltaPp": 1.11 },
        "suites.e2e.knowledgeFixRate": { "baseline": 90.0, "current": 90.0, "deltaPp": 0.0 },
        "suites.e2e.regressionRate": { "baseline": 0.0, "current": 0.0, "deltaPp": 0.0 },
        "projects.backend-api.knowledgeFixRate": { "baseline": 100.0, "current": 100.0, "deltaPp": 0.0 }
      },
      "missing": [],
      "alerts": [
        {
          "metric": "suites.e2e.regressionRate",
          "scope": "global",
          "baseline": 0,
          "current": 5.0,
          "deltaPp": 5.0,
          "reason": "regression-rate-nonzero"
        }
      ]
    }
    ```
  - 指标路径固定覆盖：`suites.recall.recallAt3`、`suites.recall.precision`、`suites.recall.falseRecallRate`、`suites.e2e.knowledgeFixRate`、`suites.e2e.regressionRate`、`suites.e2e.passRateOn`，以及各项目 `projects.<id>.recallPrecision`、`projects.<id>.falseRecallRate`、`projects.<id>.knowledgeFixRate`、`projects.<id>.regressionRate`；无基线对应项计入 `missing[]` 不臆造基线值。
  - 告警规则（确定性）：
    1. 任一范围（全局/项目）当前 `regressionRate > 0` → `reason: "regression-rate-nonzero"`；
    2. `regressionRate` 相对基线上升（`deltaPp > 0`）→ `reason: "regression-rate-worse"`；
    3. `recallAt3` / `precision` / `recallPrecision` / `knowledgeFixRate` / `passRateOn` 任一下降 `> 2.0 pp` → `reason: "quality-drop"`；
    4. `falseRecallRate` 上升 `> 2.0 pp` → `reason: "false-recall-worse"`。
  - `--fail-on-regression`：`baselineDiff.alerts` 非空时退出码 `1`；未传该参数时仅标记告警，退出码 `0`。

### 3.5 回归门禁阈值（`packages/cli/test/eval-benchmarks.mjs`）

在保留现有断言基础上扩展并锁定：

- 直方/指标下限（默认 mock + 内置语料）：
  - `eval-corrections`：Precision ≥ 95、Recall ≥ 90、F1 ≥ 92（既有）；
  - `eval-recall`：整体 Recall@3 ≥ 60、lexical Recall@3 ≥ 95、`falseRecallRate <= 10`、alias 语料 Recall@3 ≥ 95、synonym/bilingual alias Recall@3 ≥ 95、alias falseRecall ≤ 10（既有）；新增：整体与各正例分层的 `precision` 字段存在且为 0–100 数值，lexical precision ≥ 60，`suites.recall.bySlice.negative.falseRecallRate` 存在；
  - `eval-e2e`：`expectedRuleRecallRate >= 85`、`passRateOn >= 85`、`recurrenceRate <= 15`（既有）；新增：`knowledgeFixRate` 为数值且 ≥ 80，`regressionRate === 0`。
- 多项目门禁：`projects[]` 数量 ≥ 2、每个项目 `knowledgeFixRate >= 60`、`regressionRate === 0`、`falseRecallRate <= 20`；任一项目不达标测试失败。
- 报告与基线：`run-all.mjs --json` 输出满足 `schema === 1` 且含 `suites.recall.bySlice`、`suites.e2e` 新字段、`projects[]`；`--baseline` 差值字段 `deltaPp` 计算正确，注入一个含回归/质量下降的旧报告能产生对应 `alerts[]`，`--fail-on-regression` 返回退出码 `1`。
- 所有临时目录清理，外部 driver 测试继续断言任务脱敏 payload（不泄露评分字段）。

---

## 4. 涉及模块与修改清单

- [benchmarks/eval-recall.mjs](../benchmarks/eval-recall.mjs)：`slices` 正例分层补充 `precision`（并保留既有字段）；导出纯函数供 `run-all.mjs` 复用。
- [benchmarks/eval-e2e.mjs](../benchmarks/eval-e2e.mjs)：按 `(taskId, runIndex)` 配对计算 `knowledgeFixRate`、`regressionRate` 与 `counts`，保留现有 `passRate` / `recurrenceRate` / `delta` / `warnings` / `causalValidity`。
- [benchmarks/run-all.mjs](../benchmarks/run-all.mjs)：解析 `--projects` / `--baseline` / `--markdown` / `--fail-on-regression`，输出统一 `schema: 1` 报告、Markdown 摘要、`baselineDiff.metrics/missing/alerts`，并保持 `--json` / `--out` 兼容。
- `benchmarks/projects/manifest.json` 及 `benchmarks/projects/backend-api/`、`benchmarks/projects/web-ui/`：新增匿名多技术栈离线对比数据集（含回归守护用例）。
- [packages/cli/test/eval-benchmarks.mjs](../packages/cli/test/eval-benchmarks.mjs)：新增报告 schema、分层 precision、fix/regression 指标、多项目、基线差值/告警与退出码断言；扫描新数据集无密钥。
- [benchmarks/README.md](../benchmarks/README.md)：同步三项指标公式、schema、字段单位、多项目与基线使用方式、阈值说明。

---

## 5. 验收标准

1. `npm run eval:offline` 或 `node benchmarks/run-all.mjs --json` 离线零网络稳定产出 `schema: 1` JSON 报告，包含分层 Recall Precision（`bySlice` 四层）、`knowledgeFixRate`、`regressionRate`、计数与至少 2 套不同栈项目的横向对比结果；指标值符合 §3.1 公式。
2. 传入 `--baseline <report.json>` 时正确计算各指标 `deltaPp`；当出现任一范围 `regressionRate > 0`、`regressionRate` 上升、关键质量指标下降 > 2pp 或 `falseRecallRate` 上升 > 2pp 时在 `alerts[]` 标出；传 `--fail-on-regression` 时退出码 `1`，否则 `0`；`--markdown` 输出包含全局与项目对比及告警的可读摘要。
3. `node --test packages/cli/test/eval-benchmarks.mjs` 全绿：覆盖 §3.5 全部阈值（含 `regressionRate === 0`、多项目 ≥2、新数据集无密钥、driver payload 脱敏），且 `packages/cli/test/rfc-guards.mjs` 确认 `benchmarks/` 之外未新增基准内核代码。
4. 根目录 `npm test` 通过。
