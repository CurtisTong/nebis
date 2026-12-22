# SPEC-02：分级技能核验策略（T0–T3 按资产规则共存）

| 字段 | 内容 |
| --- | --- |
| **编号** | SPEC-02 |
| **状态** | 已完成（2026-12-22） |
| **优先级** | P0 |
| **所属计划** | [SPEC-PLAN-2026-12-22](./spec-plan-2026-12-22.zh-CN.md) |
| **预估规模** | M（1–2 人日） |

---

## 1. 背景与问题

当前 [packages/cli/src/risk.mjs](../packages/cli/src/risk.mjs#L69) 中 `SKILL_VERIFICATION` 是**全存储库二选一**开关：

- 设为 `"before-after"`（默认）时，所有技能（含构建、修复、安全、支付规则）都可仅凭两段不同样例通过 T2 门禁；
- 设为 `"replay"` 时，所有普通业务 SOP、文档模板也都被迫编写回放脚本，摩擦过高。

在双轨定位（通用资产底座 + 研发可信闭环）与小团队试点场景中，同一仓库往往同时存在普通 SOP/文案规范和高风险研发/安全 Skill，需要按资产属性分别施加 T2 或 T3 门槛。

---

## 2. 目标与非目标

### 目标

- 在 `config.json` 中引入可选的声明式策略 `SKILL_VERIFICATION_RULES`，允许按技能名称前缀、分类或标签指定核验级别（`"before-after"` 或 `"replay"`）。
- 100% 保持既有 `SKILL_VERIFICATION` 配置的向后兼容。
- 为策略拒绝提供独立稳定拒绝码与中英文可执行建议，接入 `refusal.mjs` 与 `nebis explain`。

### 非目标

- 不引入基于用户身份/角色的审批权（RBAC 不属于内核职责）。
- 不允许提案自身修改 `SKILL_VERIFICATION_RULES`（`config.json` 仍受 `touchesProtected` 结构性保护）。
- 不引入正则引擎以防 ReDoS 或难审计配置，仅支持简单前缀与精确标签/分类匹配。

---

## 3. 核心契约设计

### 3.1 配置格式（`config.json` & `DEFAULTS`）

在 `risk.mjs` 的 `DEFAULTS` 中新增：

```json
{
  "SKILL_VERIFICATION": "before-after",
  "SKILL_VERIFICATION_RULES": []
}
```

每条规则结构（按数组顺序首条命中生效，最多 32 条）：

```json
{
  "match": {
    "namePrefix": "security-",
    "category": "dev",
    "tag": "payment"
  },
  "require": "replay"
}
```

匹配语义：
- `match` 为非空对象，仅允许 `namePrefix`（非空字符串，按技能 `target` 匹配）、`category`（`dev | doc | review | comms | general`，匹配提案/frontmatter 声明的 category）、`tag`（非空字符串，匹配提案或技能 frontmatter 中的 tags）；
- 同一条规则内若提供多个字段，采用 **AND** 语义；
- `require` 仅允许 `"before-after"` 或 `"replay"`；
- 全部规则未命中时，回退到 `cfg.SKILL_VERIFICATION`。

### 3.2 配置校验（`checkConfigValues`）

- 校验 `SKILL_VERIFICATION_RULES` 必须是数组且长度 ≤ 32；
- 拒绝空 `match` 对象、未知 `match` 键、非法 `require` 值、含控制字符或超长（> 64 字符）的模式串；
- 非法配置在 `checkConfigValues()` 报错，遵循现有“配置错误不静默吞掉”原则。

### 3.3 闸门判定（`risk.mjs`）

在 `classify(proposal, config, usage, opts)` 处理 `proposal.scope === 'skill'` 时：

1. 新增纯函数 `resolveSkillVerification(proposal, cfg)`，返回 `{ required: 'before-after' | 'replay', ruleIndex: number | null }`；
2. 当 `required === 'replay'`：
   - 即使 `proposal.verification === 'before-after'` 且 `beforeAfter` 完整，也**不允许**走 `before-after` 放行；
   - 若无 `proposal.replay`，升级理由记录为 `replay-required-by-policy`（若配置了规则）或沿用 `replay-missing`（若来自全局 `SKILL_VERIFICATION: "replay"`）；
   - 若有 `proposal.replay`，沿用现有全部 replay 校验（`verdict`、`stale`、`candidateVerified`、`taskChanged`、`REPLAY_REQUIRE_ISOLATION`、`selection`）。
3. 当 `required === 'before-after'`：保持现有逻辑不变。

### 3.4 拒绝码与可观测性（`refusal.mjs` / `proposal.mjs`）

- 在 [packages/cli/src/refusal.mjs](../packages/cli/src/refusal.mjs) 注册 `replay-required-by-policy`：
  - 分类：`evidence` 或 `policy`（明确：该升级项仍可通过人类显式 `--force` 覆盖并留痕，因此应归类为需要补充证据/回放的门禁项，而不是结构性不可覆盖项）；
  - 附中英文可执行建议：说明命中了哪条核验策略，需运行 `nebis replay run` 并绑定回放结果，或由人工核对后显式决策。
- `nebis proposal show <id>` 输出当前命中的核验要求（`verification required: replay (rule #1)`），让审阅者一眼看清为什么要求回放。

---

## 4. 涉及文件

- [packages/cli/src/risk.mjs](../packages/cli/src/risk.mjs)
- [packages/cli/src/refusal.mjs](../packages/cli/src/refusal.mjs)
- [packages/cli/src/proposal.mjs](../packages/cli/src/proposal.mjs)
- `packages/cli/builtin/defaults.json`
- 中英文 `README` 与 `packages/skill/skills/nebis/references/risk-rules.md`
- 对应单元测试（`packages/cli/test/`）

---

## 5. 验收标准

1. 未配置 `SKILL_VERIFICATION_RULES` 时，所有存量测试行为 100% 不变。
2. 同一存储库配置 `SKILL_VERIFICATION: "before-after"` + `{ match: { namePrefix: "sec-" }, require: "replay" }`：
   - 普通 SOP 技能凭有效 `beforeAfter` 判定为 `low`；
   - `sec-auth-check` 仅凭 `beforeAfter` 被升为 `high`，理由包含 `replay-required-by-policy`；
   - `sec-auth-check` 附带通过的 replay run 后可正常通过门禁。
3. 非法 `SKILL_VERIFICATION_RULES` 配置会被 `doctor` / `checkConfigValues` 明确拒绝。
4. `nebis explain replay-required-by-policy` 输出清晰中英文建议。
5. `npm test` 全部通过。
