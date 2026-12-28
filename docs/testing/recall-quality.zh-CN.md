# Recall 质量与离线回归记录（P1-03）

| 字段 | 内容 |
| --- | --- |
| **文档编号** | RECALL-QUALITY-2026-12-28 |
| **状态** | Active（P1-03 已完成；离线基准与回归门禁已固定） |
| **基线提交** | `0785f20`（P1-02 合入后） |
| **适用基准** | `benchmarks/gates.mjs`、`benchmarks/run-all.mjs`、`scripts/check-eval-regression.mjs` |
| **相关文档** | [离线基准说明](../../benchmarks/README.md) · [Recall 结果契约](../archive/spec-18-recall-result-contract.zh-CN.md) · [已知局限与能力边界](../product/known-limitations.zh-CN.md) · [P1 任务拆解](../plan-2026-12-26-product-capability-remediation.zh-CN.md) |

> **一句话口径**：本记录证明的是**固定合成语料上的离线检索指标**变化，不是真实用户收益、真实宿主 E2E 或 L3 效果验证；不引入模型调用、网络或向量检索。

---

## 1. 改动范围

| 改动 | 位置 | 作用 |
| --- | --- | --- |
| `when` / `notWhen` 词面适用性 | `packages/cli/src/recall-hybrid.mjs` `evaluateApplicationNotes` + `recall.mjs` lookup | 强 `notWhen` 反例（完整短语或高覆盖内容词）过滤候选；`when` 命中给 1.1 倍小幅加权；不改变默认排序字段。 |
| 目录型 `applicability.paths` | `recall-hybrid.mjs` `globToRegExp` | `packages/web/**` 也匹配只提到 `packages/web` 的查询，不再误过滤。 |
| 双语概念桥扩展 | `recall-hybrid.mjs` 内置概念组 | 补齐本地监听/仪表盘、报价/价格明细/必填条款、故障复盘/根因等中英桥接并微调双语权重。 |
| 重复/暂停/冲突/过期提示 | `recall.mjs` + `recall-contract.mjs` | `details.notices` 输出 `conflict` / `duplicate` / `paused` / `expiring-soon` / `low-confidence`；精确重复主张去重并在存活条目上保留 `duplicate` 提示。 |
| 生命周期过滤 | `recall.mjs` | 过期/未生效/退役/回滚记忆与暂停项不进入自动召回；手动 `recall` 保留冲突/暂停项供人工复核并带提示；非活跃技能跳过。 |
| 离线门禁 | `benchmarks/gates.mjs`、`scripts/check-eval-regression.mjs`、`benchmarks/run-all.mjs`、`benchmarks/cli-runner.mjs` | 单一阈值源；`recallEffectiveness` 纳入 baseline diff 与 CI floor；`cli-runner` 仅对宿主侧 `spawnSync` 的 `ETIMEDOUT` 做有限重试（真实命令失败不重试）。 |

`recall --preview` 不写曝光、不改变默认文本/预算/排序字段。

---

## 2. 前后数据（同一夹具、同一命令）

日期：2026-12-28；命令：`npm run eval:offline`。延迟受单机负载影响，不作为固定门禁。

### 2.1 Recall baseline（`corpus.json`，48 条查询）

| 指标 | 改动前 | 改动后 | 变化 |
| --- | ---: | ---: | ---: |
| Recall@1 | 72.22% | **83.33%** | +11.11pp |
| Recall@3 | 91.67% | **100%** | +8.33pp |
| MRR | 0.815 | **0.917** | +0.102 |
| nDCG@3 | 0.841 | **0.938** | +0.097 |
| Precision（正例返回项） | 63.46% | **66.67%** | +3.21pp |
| False-Recall Rate（负例） | 0% | **0%** | 0 |

### 2.2 Alias lift（`corpus-aliases.json`）

| 指标 | 改动前 | 改动后 |
| --- | ---: | ---: |
| Recall@3 | 100% | 100% |
| Precision | 66.67% | **67.92%** |
| False-Recall Rate | 0% | 0% |

### 2.3 Recall effectiveness（`corpus-effectiveness.json` + `queries-effectiveness.jsonl`，36 条查询）

| 指标 | 改动前 | 改动后 | 变化 |
| --- | ---: | ---: | ---: |
| Recall@1 | 90% | **93.33%** | +3.33pp |
| Recall@3 | 93.33% | **100%** | +6.67pp |
| MRR | 0.917 | **0.967** | +0.050 |
| nDCG@3 | 0.921 | **0.975** | +0.054 |
| Precision（正例返回项） | 82.35% | **88.24%** | +5.89pp |
| False-Recall Rate（负例） | 0% | **0%** | 0 |
| Distractor Suppression | 92.31% | **100%** | +7.69pp |

### 2.4 其他套件

Corrections、E2E mock 与两个项目基准未因本次改动变化：E2E mock FixRate 100%、RegressionRate 0%、Pass 0%→100%、RuleRecall 100%；两个项目 FixRate 100%、RegressionRate 0%、FalseRecall 0%。这些仍是 mock/离线证据，不代表真实模型收益。

---

## 3. 回归门禁

`benchmarks/gates.mjs` 是唯一阈值源，`scripts/check-eval-regression.mjs`（`npm run eval:gate`）与测试共同校验：

| 套件 | 关键 Floor |
| --- | --- |
| recall | R@3 ≥ 95、MRR ≥ 0.85、nDCG@3 ≥ 0.88、Precision ≥ 62、lexical R@3 ≥ 95、lexical Precision ≥ 60、FalseRecall ≤ 10 |
| recallAliases | R@3 ≥ 98、synonym R@3 ≥ 98、bilingual R@3 ≥ 98、nDCG@3 ≥ 0.96、FalseRecall ≤ 10 |
| recallEffectiveness | R@1 ≥ 90、R@3 ≥ 95、MRR ≥ 0.93、nDCG@3 ≥ 0.93、Precision ≥ 85、FalseRecall ≤ 10、Distractor Suppression ≥ 95、path_scoped R@3 ≥ 90、not_when_guard R@3 ≥ 90 |
| e2e / project | FixRate ≥ 80/60、RegressionRate 0、FalseRecall ≤ 20 |

`benchmarks/run-all.mjs` 的 `availableMetrics` 与 baseline diff 已纳入 `recallEffectiveness` 的 R@3、Precision、False-Recall 与 Distractor Suppression；`QUALITY_METRICS` 中 R@3/Precision/Distractor 下降超过 2pp 会触发 `quality-drop`，False-Recall 上升超过 2pp 会触发 `false-recall-worse`。

复现：

```bash
node benchmarks/eval-recall.mjs --show-errors 10
node benchmarks/eval-recall.mjs --corpus benchmarks/recall/corpus-effectiveness.json \
  --queries benchmarks/recall/queries-effectiveness.jsonl --show-errors 10
npm run eval:offline
npm run eval:gate
node --test packages/cli/test/recall-quality-p103.mjs packages/cli/test/recall-effectiveness-benchmark.mjs
```

若用基线报告做 diff：

```bash
node benchmarks/run-all.mjs --json --out before.json   # 旧版本生成
node benchmarks/run-all.mjs --json --baseline before.json --fail-on-regression
```

---

## 4. 行为测试

`packages/cli/test/recall-quality-p103.mjs` 在隔离临时目录 + 独立 `HOME`/`USERPROFILE` 下覆盖：

- `when` / `notWhen` 词面适用性、目录 glob 与排序的本地确定性；
- 冲突、过期/未生效/暂停条目不被误召回及提示可审计；
- `notWhen` 反例与路径适用范围在排序前过滤 distractor；
- 手动 recall 保留冲突/暂停项并带 notice，自动 `--preview` 扣留并警告。

`packages/cli/test/recall-effectiveness-benchmark.mjs` 与 `eval-benchmarks.mjs` 校验 baseline/effectiveness 底线与门禁一致性。

---

## 5. 证据边界与剩余限制

- 夹具为合成语料，指标只能说明这些固定样例上的检索行为；不是真实用户收益，也不能外推到真实项目或真实任务收益。
- 内置双语概念表是**人工维护的有限表**；未覆盖的领域不会自动获得跨语言桥接，新增概念必须同时跑负例与 distractor 守卫。
- `notWhen` 是保守的自然语言反例过滤，可能漏掉改写/同义表达；不会取代人工审阅。
- 重复提示基于归一化主张与词面信号，可能漏掉语义重复或把措辞相近但意图不同的规则标为提示；提示不改变知识，也不自动合并/修复。
- 本记录不构成真实宿主 E2E、真实新用户 15 分钟试用、L2 行为验证或 L3 效果证明。

---

## 6. 修订记录

- **2026-12-28**：P1-03 完成。加入 `when`/`notWhen` 词面适用性、目录型路径匹配、双语概念覆盖/权重、重复/暂停/过期/冲突提示与生命周期过滤；`benchmarks/gates.mjs` 统一阈值并接入 `eval:gate` 与 baseline diff；记录改动前后指标与证据边界。
