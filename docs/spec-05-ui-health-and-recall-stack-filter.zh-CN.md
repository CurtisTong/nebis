# SPEC-05：轻量 UI 健康/冲突视图与 Recall 技术栈过滤

| 字段 | 内容 |
| --- | --- |
| **编号** | SPEC-05 |
| **状态** | 已完成（2026-12-22） |
| **优先级** | P2 |
| **所属计划** | [SPEC-PLAN-2026-12-22](./spec-plan-2026-12-22.zh-CN.md) |
| **预估规模** | M（1–2 人日） |

---

## 1. 背景与问题

1. **UI 缺少健康与冲突闭环**：[packages/cli/src/assets-ui.mjs](../packages/cli/src/assets-ui.mjs) 与 [packages/cli/ui/server.mjs](../packages/cli/ui/server.mjs) 已支持资产库浏览、待审提案审批、手动录入与导出，但尚未展示 [health.mjs](../packages/cli/src/health.mjs)（读后仍失败/被纠正的技能）和 [conflicts.mjs](../packages/cli/src/conflicts.mjs)（互相矛盾的主张/规则），小团队维护者仍需切回 CLI 逐条排查。
2. **跨技术栈误召回风险**：[packages/cli/src/recall.mjs](../packages/cli/src/recall.mjs) 已具备项目隔离、有效期与冲突过滤，但在 Java + React 混合团队复用个人/团队库时，通用关键词（如 `build`、`test`、`dependency`）仍可能把 Java 规则注入前端任务或反之。

---

## 2. 目标与非目标

### 目标

- 在 `nebis ui` / `nebis-ui` 中新增轻量的「健康与冲突」面板，直接复用 `health` 与 `conflicts` 的核心分析结果。
- 在 `recall.mjs` 中支持按项目配置的技术栈标签过滤（`RECALL_STACK_TAGS`），在不引入向量数据库的前提下降低跨栈噪声。

### 非目标

- 不引入任何前端构建工具、框架或第三方运行时依赖（严格遵守 RFC-0002 D4 红线）。
- 不引入向量数据库或外部 embedding / rerank API。
- 不在 UI 中绕过 CLI 门禁（`ui/server.mjs` 继续只通过 CLI 执行且永不传 `--force`）。

---

## 3. 核心契约设计

### 3.1 `nebis ui` / `nebis-ui` 健康与冲突视图

- **数据层**：从 `health.mjs` 与 `conflicts.mjs` 导出纯数据构建函数（不直接写 stdout），供 `assets-ui.mjs` 在构建页面 JSON payload 时复用：
  - `healthSummary`：列出高风险/低健康技能（读取次数、失败/纠正次数、告警原因、建议下一步 CLI 命令如 `nebis asset improve <name>`）；
  - `conflictsSummary`：列出检测到的规则冲突对（双方来源 scope、id、冲突片段摘要）。
- **视图层（`assets-ui.mjs`）**：
  - 在现有离线单页 HTML 中新增轻量 Tab 或折叠区「健康与冲突（Health & Conflicts）」；
  - 显示异常数量角标（0 条时展示“当前无已知冲突或失效技能”）；
  - 离线模式提供可复制的修复/治理命令；本机写回模式（`nebis-ui`）保持只读展示或跳转到已有提案审阅，不新增绕过门禁的写接口。

### 3.2 Recall 技术栈标签过滤（`recall.mjs` & `risk.mjs`）

- 在 `config.json` 与 `DEFAULTS` 中新增可选配置：
  - `RECALL_STACK_TAGS: []`（字符串数组，最多 16 项，均为小写短 slug，如 `["java", "maven", "spring-boot"]` 或 `["react", "webpack", "typescript"]`）。
- 过滤语义（仅当当前项目配置了非空 `RECALL_STACK_TAGS` 时生效）：
  - 若候选记忆/技能**未声明**技术栈标签（或未落入已知栈标签集合），视为通用知识，**照常参与召回**；
  - 若候选记忆/技能显式声明了栈标签（如 `tags: ["stack:java"]` 或 frontmatter `stack: ["java"]`），则仅当其与当前项目的 `RECALL_STACK_TAGS` 存在交集时才参与召回；无交集则直接排除，避免跨栈误注入。
- `checkConfigValues()` 校验 `RECALL_STACK_TAGS` 格式合法性。

---

## 4. 涉及文件

- [packages/cli/src/health.mjs](../packages/cli/src/health.mjs)
- [packages/cli/src/conflicts.mjs](../packages/cli/src/conflicts.mjs)
- [packages/cli/src/assets-ui.mjs](../packages/cli/src/assets-ui.mjs)
- [packages/cli/ui/server.mjs](../packages/cli/ui/server.mjs)（确认 `/api/data` 透传新字段）
- [packages/cli/src/recall.mjs](../packages/cli/src/recall.mjs)
- [packages/cli/src/risk.mjs](../packages/cli/src/risk.mjs)
- 对应单元测试与中英文 `README`

---

## 5. 验收标准

1. `nebis ui --json` 与 `nebis ui --html` 包含 `health` 与 `conflicts` 摘要；存在冲突或低健康技能时在页面清晰展示。
2. 配置 `RECALL_STACK_TAGS: ["react"]` 的项目执行 `nebis recall "build failed"` 时：
   - 无栈标签的通用经验正常命中；
   - 标注 `stack:react` 的经验正常命中；
   - 标注 `stack:java` 的经验被过滤，不注入上下文。
3. 未配置 `RECALL_STACK_TAGS` 时，现有召回行为 100% 不变。
4. `packages/cli/test/rfc-guards.mjs`（零网络、零依赖、`127.0.0.1` 边界）与 `npm test` 全部通过。
