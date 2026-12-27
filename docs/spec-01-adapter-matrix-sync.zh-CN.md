# SPEC-01：宿主验证矩阵单一事实源与文档同步

| 字段 | 内容 |
| --- | --- |
| **编号** | SPEC-01 |
| **状态** | 已完成（2026-12-22） |
| **优先级** | P0 |
| **所属计划** | [SPEC-PLAN-2026-12-22](./spec-plan-2026-12-22.zh-CN.md) |
| **预估规模** | S（0.5–1 人日） |

---

## 1. 背景与问题

当前仓库中多处文档对各 Agent 宿主的验证状态描述存在漂移：

1. `README.zh-CN.md` 将 Codex CLI 标注为 `3/4`（端到端为 `·`），ZCode 标注为“已通过 4.2.0 桌面端回归测试”，且包含第 7 个宿主 WorkBuddy（`4/4`）；
2. `docs/archive/value-grill.zh-CN.md` 仍停留在 2026-12-11/14 取材快照：仅列 6 个宿主、将 Codex CLI 记为 `4/4`、仍称 ZCode 4.x 路径不生效，并保留已被 RFC-0002 删除的 `@nebis/ledger` / `analytics`（V13）；
3. `packages/cli/src/adapters.mjs` 中的实测表与 README 之间缺少自动化一致守卫，后续更新单个宿主时极易再次漂移。

---

## 2. 目标与非目标

### 目标

- 确立 `packages/cli/src/adapters.mjs` 为宿主能力档位与四级验证状态（`schema` / `runtime` / `events` / `e2e`）的唯一事实源。
- 统一 `README.md`、`README.zh-CN.md` 与 `adapters.mjs` 对全部 7 个宿主的验证口径。
- 明确 `docs/archive/value-grill.zh-CN.md` 的历史快照边界与 RFC-0002 之后的增量修订注记，避免外部评审误读。
- 在测试套件中增加轻量一致性守卫，防止代码与 README 再次分叉。

### 非目标

- 不在本 Spec 中强行补齐 Cursor 本机实测（仍诚实标注 `0/4`）。
- 不引入自动跑真机宿主的新 CI 流水线。

---

## 3. 设计与变更范围

### 3.1 `packages/cli/src/adapters.mjs`

- 核对并补齐全部 7 个宿主（`claude-code`、`codex`、`cursor`、`zcode`、`opencode`、`dsh`、`workbuddy`）的实测元数据：
  - `tier`（`T0` / `T0*` / `T1`）
  - 四级布尔值：`schema`、`runtime`、`events`、`e2e`
  - `testedVersion`（宿主演练版本号）与 `testedAt`（ISO 日期，如 `2026-12-21`）
  - `gaps`（凡 `false` 的级别必须带一句清晰原因，维持既有不变量）
- 确保 `nebis adapters --json` 与 `nebis doctor --json` 稳定输出上述字段（不破坏既有字段名，仅增量补充或保持兼容）。

### 3.2 `README.md` 与 `README.zh-CN.md`

- 逐行核对「能力层级」与「实际验证状态」两张表，使其与 `adapters.mjs` 完全逐项一致（特别是 Codex CLI、ZCode 4.2.0、WorkBuddy 5.13.2）。
- 表格旁注明“验证状态由 `packages/cli/src/adapters.mjs` 维护并由测试校验”。

### 3.3 `docs/archive/value-grill.zh-CN.md`

- 保留 2026-12-11/14 历史评审的技术结论与证据以便追溯，并在文档顶部增加显眼的「基线说明（2026-12-22 补注）」：
  - 说明该文档对应 RFC-0002 之前（`0.1.11`）的审查快照；
  - 明确列出 3 项已变更事实：① `@nebis/ledger` 与 `eval` 分组已按 RFC-0002 移除；② WorkBuddy 5.13.2 MCP-only 宿主已接入并实测；③ 最新宿主验证矩阵以 `adapters.mjs` 与 `README` 为准。

### 3.4 自动化一致性守卫

- 在 `packages/cli/test/` 中新增测试（或并入 `rfc-guards.mjs`）：
  - 读取 `adapters.mjs` 中全部宿主的四级验证结果；
  - 解析 `README.md` 与 `README.zh-CN.md` 的验证状态表，校验每个宿主的 `✓` / `·` 组合与 `adapters.mjs` 100% 匹配；
  - 校验不存在 `false` 却缺 `gaps` 说明的宿主。

---

## 4. 验收标准

1. `adapters.mjs`、`README.md`、`README.zh-CN.md` 对 7 个宿主的 4 级验证标记逐项一致。
2. `docs/archive/value-grill.zh-CN.md` 顶部清晰标明历史基线与 RFC-0002 后的关键差异，不再存在无说明的口径冲突。
3. 故意修改 `README.zh-CN.md` 中任意宿主的 `✓` 为 `·` 时，守卫测试能够失败报错。
4. 根目录运行 `npm test` 全部通过。

---

## 5. 后续修订

- **2026-12-27（P0-06）**：在宿主验证矩阵之上新增 `supportLevel`（正式承诺 / 已验证辅助 / 预览（仅配置生成）/ 未验证）与 `evidence[]` 脱敏证据字段；首批稳定试点宿主明确为 Claude Code、Codex CLI、opencode；Cursor 降级为 `preview`（tier 不再展示 T0）；验证矩阵与真实 E2E 记录同步到根 README 中英文与 [docs/testing/product-validation.zh-CN.md](../testing/product-validation.zh-CN.md)。夹具测试仍只作为回归守卫，不冒充真实宿主 E2E。
- **2026-12-27（P0-07）**：新增[版本兼容矩阵](./testing/version-compatibility.zh-CN.md)，集中列出 7 个工作区包版本关系、7 个宿主支持等级/能力层级/实测版本/验证日期/证据与 Node.js `>=20` 基线；`packages/cli/test/version-compatibility.mjs` 对照 `package.json`/`package-lock.json`/适配器元数据/插件清单/README 自动核对，并断言预览与未验证项不得写成已验证。命令面保持不变。
