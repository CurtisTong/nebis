# SPEC-03：观测级证据追溯（Evidence v2）与 opencode 注入过滤

| 字段 | 内容 |
| --- | --- |
| **编号** | SPEC-03 |
| **状态** | 已完成（2026-12-22） |
| **优先级** | P1 |
| **所属计划** | [SPEC-PLAN-2026-12-22](./spec-plan-2026-12-22.zh-CN.md) |
| **预估规模** | M（2–3 人日） |

---

## 1. 背景与问题

当前信号与证据链路存在两处已核实的真实缺口：

1. **证据核验仅精确到会话级**：[packages/cli/src/risk.mjs](../packages/cli/src/risk.mjs#L306-L386) 仅核对“该 `session` 是否存在”以及“该 `session` 是否产生过 `S1`/`S2`”。在一个长会话包含多次不同失败或纠正时，提案引用的 `step` 无法与队列中某一条具体观测建立机器可核对的绑定关系。
2. **opencode 缺少宿主注入文本过滤**：[归档的 value-grill.zh-CN.md](./archive/value-grill.zh-CN.md#L143) 记录了 DSH 已实现结构性 + 文本前缀过滤，而 [packages/opencode/nebis.js](../packages/opencode/nebis.js#L165-L250) 尚未过滤 `<skill_content>` / `<skill_resources>` 等宿主注入块，可能把非用户文本误记为 `plugin` 来源的 S2 证据。

---

## 2. 目标与非目标

### 目标

- 为新写入队列的每条观测分配稳定、不可变的 `id`（即 `observationId`）。
- 扩展提案 `evidence[]` 结构，支持可选字段 `observationId`；当提案携带 `observationId` 时，门禁精确核验该观测的存在性、所属 `session`、包含的 `signal` 及来源可信度。
- 在 `@nebis/opencode` 插件的纠正识别之前加入宿主注入文本过滤，对齐 `@nebis/dsh` 的防误报标准。

### 非目标

- 不在队列中保存完整原始对话转录（保持本地隐私最小化）。
- 不强制废止历史无 `id` 队列记录和历史无 `observationId` 提案（保持向后兼容）。

---

## 3. 核心契约设计

### 3.1 队列观测 ID（`record.mjs` / `store.mjs`）

- `normalizeRecord()`（或队列落盘前）为每条观测生成稳定 `id`：
  - 格式：`obs-<YYYYMMDD>-<12位hex>`（由时间戳与 `randomBytes(6)` 生成，全局唯一且单行无特殊字符）；
  - 若输入已有合法 `id` 且为内部回放/迁移场景外，忽略外部伪造输入，由内核统一生成（避免调用方碰撞或注入）。
- `nebis reflect` / `views.mjs` 在向复盘视图输出队列摘要时，把每条观测的 `id` 一并暴露给复盘者/Agent，方便直接引用。

### 3.2 提案 Evidence v2 校验（`validate.mjs` / `views.mjs` / `risk.mjs`）

- `validate.mjs` 允许 `evidence[]` 条目携带可选字符串字段 `observationId`：
  - 校验格式为 `/^obs-\d{8}-[a-f0-9]{12}$/`（或最大 64 字符安全标识符），拒绝换行或非法字符。
- `views.mjs`（构建 `usage` 投影）新增 `observedRecords` 索引表（按 `id` 映射 `{ session, signals, source, correctionCategories }`）。
- `risk.mjs` 的 `classify()` 对携带 `observationId` 的证据条目执行精确核验：
  1. 若 `usage.observedRecords` 非空但找不到该 `observationId` → 升级为 `evidence-observation-missing(<id>)`；
  2. 若找到该观测，但其 `session !== entry.session` → 升级为 `evidence-observation-session-mismatch(<id>)`；
  3. 若该观测未包含 `entry.signal` → 升级为 `evidence-observation-signal-mismatch(<id>:<signal>)`；
  4. 若该观测的 `source === 'agent'` → 沿用 `evidence-agent-asserted`；
  5. 若 `entry.signal === 'S2'` 且该观测仅含弱纠正分类（无 `explicit`）且非 `human` 来源 → 沿用 `evidence-correction-weak`；
  6. 若队列保留窗口已清空（`observedRecords` 为空）→ 沿用 `evidence-unverifiable`，明确提示超出保留期不可复核。
- 未携带 `observationId` 的旧提案继续走现有 session 级核验，不破坏存量数据。
- 在 `refusal.mjs` 中为新增的 3 个拒绝码补充 `evidence` 分类与中英文可执行建议。

### 3.3 `@nebis/opencode` 注入文本过滤（`packages/opencode/nebis.js`）

- 在 `summarize()` 将 `role === 'user'` 的文本送入纠正启发式前，增加过滤函数 `isInjectedContext(text, rawMessage)`：
  - 跳过以 `<skill_content`、`<skill_resources`、`<system-reminder`、`<nebis-recall` 等已知宿主/技能注入标记开头的文本块；
  - 若消息元数据显式标记为非人工输入（如 `synthetic: true`、`source.kind && source.kind !== 'user'`、`ignored: true`），一律失败关闭不计入 S2；
  - 抽离共享规则说明，确保与 `packages/dsh/index.js` 口径一致。

---

## 4. 涉及文件

- [packages/cli/src/record.mjs](../packages/cli/src/record.mjs)
- [packages/cli/src/validate.mjs](../packages/cli/src/validate.mjs)
- `packages/cli/src/views.mjs`
- [packages/cli/src/risk.mjs](../packages/cli/src/risk.mjs)
- [packages/cli/src/refusal.mjs](../packages/cli/src/refusal.mjs)
- [packages/opencode/nebis.js](../packages/opencode/nebis.js)
- `packages/skill/skills/nebis/SKILL.md`（复盘指引补充优先填写 `observationId`）
- 对应单元测试（CLI 与 opencode 插件测试）

---

## 5. 验收标准

1. 新写入队列记录均自动带有 `obs-<YYYYMMDD>-<12hex>` 格式 `id`。
2. 同一 `session` 存在一条 `S1` 观测和一条 `S2` 观测时：
   - 提案引用正确 `observationId` + 对应 `signal` → 通过核验；
   - 提案把 `S1` 观测的 `observationId` 错写成 `S2` 或错填其他 `session` → 门禁精准拦截并给出对应拒绝码。
3. 历史无 `observationId` 的提案和无 `id` 的队列文件仍可正常解析与核验。
4. `@nebis/opencode` 回归测试：注入 `<skill_content>` / `synthetic: true` 等含纠正关键词的块产出 0 条 S2；真实用户纠正文本仍正常产出 S2。
5. `npm test` 全部通过。
