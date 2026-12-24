# nebis 知识治理深化与平台集成路线计划（2026-12-24）

| 字段 | 内容 |
| --- | --- |
| **文档编号** | SPEC-PLAN-2026-12-24-ROADMAP |
| **状态** | 已完成（2026-12-24，SPEC-10 至 SPEC-14 已落地） |
| **承接基线** | [RFC-0002（AI Coding 知识资产治理层定位与瘦身终态）](./rfc-0002-long-term-positioning-and-slimming.zh-CN.md) · [SPEC-PLAN-2026-12-24（SPEC-06~09 团队基础设施加固）](./spec-plan-2026-12-24.zh-CN.md) |
| **编写日期** | 2026-12-24 |
| **范围** | Phase 2 ~ Phase 4，SPEC-10 至 SPEC-14 Standard Spec |

> **本文档是什么**：围绕 **Nebis = AI Coding Knowledge Governance Layer** 的最终定位与 **团队级 AI Coding Platform 三大集成契约面**（Git+CI 门禁、MCP/宿主分发、数据消费），将 Phase 2 ~ Phase 4 拆分为 5 份可按 Spec 轴独立验收的 Standard Spec（SPEC-10 至 SPEC-14）。本计划只定义规格与验收边界，不改变 RFC-0002 已拍板的产品定位、命令面与离线红线。

---

## 0. 定位与平台边界锚点

- **产品定位**：位于 Claude Code、Codex、Cursor、ZCode、opencode 等编码 Agent 之上的**知识治理与效果验证基础设施**；在团队级 AI Coding Platform 中作为 **Knowledge Governance 子系统**，不承担整个平台职责。
- **三大集成契约面**：

| 集成面 | Nebis 输出的契约 | 上层平台承担的职责 | 对应 Spec |
| --- | --- | --- | --- |
| **1. Git 仓库 + CI 门禁面** | `nebis-team.json`、`policy` canonical hash、`nebis remote team policy-hash` / `validate`、技能 Replay 隔离与 Digest 硬门禁 | 仓库托管与分支策略、MR/PR 审批、Identity/RBAC、CI 调度 | SPEC-08、SPEC-13 |
| **2. MCP / 宿主分发面** | `nebis mcp`（`recall` / `capture` / `list_assets`）、`nebis export`、`nebis adapters`、按技术栈/适用范围召回 | 统一研发入口、多 Agent 宿主与模型路由、配额 | SPEC-10、SPEC-13 |
| **3. 数据消费面** | CLI `--json` 契约、`@nebis/registry` 资产索引与团队侧元数据、健康/冲突/审计/离线基准结构化输出 | 组织级看板、资产目录、Owner/权限治理、研发效能度量 | SPEC-10、SPEC-11、SPEC-12、SPEC-13、SPEC-14 |

---

## 1. Spec 清单与推进顺序

| 编号 | 阶段 | Spec 文档 | 优先级 | 依赖 | 预估规模 | 核心交付 | 验收测试入口 |
| --- | --- | --- | :---: | --- | :---: | --- | --- |
| **SPEC-10** | Phase 2 | [知识衰减检测、适用范围校验与退场闭环](./spec-10-knowledge-decay-scope-and-retirement.zh-CN.md) | **P0** | SPEC-06~08 | M（1–2d） | 统一过期/零命中/读后失败/范围冲突检测，打通 `knowledge` / `today` → `knowledge govern` 退场闭环与审计轨迹 | `packages/cli/test/spec-10-knowledge-decay.mjs` |
| **SPEC-11** | Phase 2 | [跨项目晋级评估与多仓冲突裁决](./spec-11-cross-project-promotion-and-conflict-resolution.zh-CN.md) | P1 | SPEC-10 | M（1–2d） | `@nebis/registry` 补齐晋级评估报告、多仓正文冲突裁决清单与显式裁决流转；与 `nebis promote` 对齐门槛口径 | `packages/registry/test/` 新增用例 |
| **SPEC-12** | Phase 3 | [离线知识效果基准套件深化](./spec-12-offline-knowledge-effect-benchmarks.zh-CN.md) | **P0** | SPEC-06~08 | M（2d） | `benchmarks/` 补齐 Recall Precision 分层、Knowledge Fix Rate、Regression Rate、多项目离线对比与回归门禁 | `node --test packages/cli/test/eval-benchmarks.mjs` |
| **SPEC-13** | Phase 4 | [AI Coding Platform 三大集成契约（v1）与 Registry 团队侧元数据](./spec-13-platform-integration-contracts-and-registry-metadata.zh-CN.md) | **P0** | SPEC-08、10、12 | M（1–2d） | 冻结三大集成面 v1 契约文档与契约测试；`@nebis/registry` 补齐 `owner` 与多项目消费聚合元数据 | `packages/cli/test/platform-contracts.mjs`、registry 测试 |
| **SPEC-14** | Phase 4 | [`nebis-ui` 版本 Diff、审计与回滚可视化](./spec-14-ui-version-diff-audit-and-rollback.zh-CN.md) | P1 | SPEC-10 | M（1–2d） | 离线页与 `nebis-ui` 补齐版本 Diff、审计列表与经 `reviewToken` 确认的本地回滚/治理交互 | `packages/cli/test/assets-ui.mjs`、`packages/cli/test/p1-provider-ui-bridge.mjs` |

### 推荐执行路径

1. **P0 主干（优先打通“防劣化 + 可验证 + 平台可嵌入”）**：`SPEC-10` 与 `SPEC-12` 并行实施 → 合流完成 `SPEC-13`。
2. **P1 增强（按需并行，不阻塞平台对接）**：`SPEC-11`、`SPEC-14`；二者的数据契约分别消费 SPEC-10 的衰减状态与治理审计轨迹。
3. 每个 Spec 独立合入前必须满足其“验收标准”与根仓库 `npm test`，跨 Spec 的公共行为变更以 `npm test` 为准。

### 依赖关系图

```text
SPEC-06~08（团队策略 / 发布门禁 / CI 校验，已落地）
   ├──> SPEC-10（衰减 / 范围校验 / 退场闭环） ──> SPEC-11（晋级评估与冲突裁决）
   │                                         └──> SPEC-14（UI 版本 Diff / 审计 / 回滚）
   ├──> SPEC-12（离线基准指标与多项目对比） ──> SPEC-13（平台集成契约 v1 + Registry 元数据）
   └──────────────────────────────────────────────^
```

---

## 2. 共同不可破坏的边界（继承 RFC-0002）

- **内核离线与零依赖**：`packages/cli/src/` 与 `packages/cli/bin/` 保持零第三方运行时依赖、零网络调用、零模型调用、零常驻后台进程，`packages/cli/test/rfc-guards.mjs` 全绿；基准测评代码仅位于 `benchmarks/` 与测试目录。
- **命令面收敛**：不新增默认 12 核心命令，不新增命令分组；新能力落在既有命令（`knowledge` / `today` / `audit` / `promote` / `remote`）、`@nebis/registry`、`benchmarks/` 与 `nebis-ui` 中。允许为既有子命令补充向后兼容的参数（如 `knowledge govern --id/--action`、`registry --resolution`），不得破坏既有位置参数与 stdin JSON 契约。
- **有证可查、不静默改写**：退场、降级、晋级、冲突裁决与 UI 回滚全部走“只读预览 → 显式确认（`reviewToken` / `--write` / `--resolution <file>`）→ 落盘并留存可追溯记录”链路；**永不静默删除，永不传 `--force`**。
- **向后兼容**：`nebis-team.json` `schema: 1`、`knowledge --json` / `today --json` / `audit --json` 既有顶层字段、`knowledge govern` stdin JSON 协议、`.nebis/` 存储格式保持向后兼容；新增字段必须为可选或叠加字段。
- **平台无关与隐私**：主仓库文档、测试与契约输出不得写入内部公司平台名称、内网域名、内部仓库地址或个人本机路径；测试样本必须脱敏。
- **测试隔离**：所有测试使用临时目录与独立 `HOME`/`USERPROFILE`（清除 `DSH_PROFILE_DIR`、`NEBIS_TEAM_DIR`、`NEBIS_REMOTE_DIR`），不得写入个人存储。

---

## 3. 跨 Spec 契约与数据流

| 数据/字段 | 生产方 | 消费方 | 语义 |
| --- | --- | --- | --- |
| `versions[].decay`（`status` / `reasonCodes` / `scopeWarnings` / `recommendedAction` / `nextCommand`） | SPEC-10 `knowledge --json` | SPEC-11 晋级 `decayStatus`、SPEC-13 数据消费契约、SPEC-14 退场视图 | 单一确定性衰减判定，不在各命令重复实现规则 |
| `today --json` `priority[]` / `actions[]` | SPEC-10 `today` | 宿主待办、SPEC-13 | 最多 3 条知识优先动作、`actions` 总数不超过 5 |
| governance 事件中的 `reasonCodes[]` / `context` | SPEC-10 `knowledge govern` | `nebis audit --json`、SPEC-14 审计/回滚视图 | 记录退场原因与触发窗口快照，可追溯、可恢复 |
| `registry plan --json` `promotions[]` / `conflicts[].copies[]` | SPEC-11 `@nebis/registry` | 团队评审、SPEC-13 Registry 元数据 | 结构化晋级 readiness 与冲突裁决输入 |
| 离线基准报告 `schema: 1`（`suites` / `projects` / `baselineDiff`） | SPEC-12 `benchmarks/run-all.mjs --json` | CI 回归门禁、SPEC-13 数据消费契约 | 固定指标口径、单位与基线差值告警 |
| `docs/platform-integration.zh-CN.md` + 契约守卫测试 | SPEC-13 | 上游 AI Coding Platform 集成方 | 冻结三条集成面 v1 字段、退出码与只读/写入边界 |
| `nebis-team.json` 团队侧 `owner` 与 `consumers` 汇总 | SPEC-13 `@nebis/registry` | 平台看板、资产目录 | 可选元数据；无收据时不伪造消费数据 |
| `assets[].versions[]` / `auditEntries[]` / `decaySuggestions[]` UI JSON | SPEC-14 `nebis ui --json` | 离线页、`nebis-ui` 本机桥接 | 版本 Diff、审计与退场建议的统一视图数据 |

---

## 4. 完成定义（Definition of Done）

单个 Spec 完成需同时满足：

1. 文档 §5 全部验收标准可由自动化测试或可复现命令验证；
2. 涉及的模块修改清单逐项落地，必要时同步 `README.md` / `README.zh-CN.md` 与 `docs/README.md`；
3. 新增/更新测试在独立临时目录与隔离 `HOME` 下通过；
4. `node packages/cli/test/rfc-guards.mjs` 保持全绿（零网络/零依赖/UI 边界）；
5. 在根目录运行 `npm test` 全部通过；涉及基准时额外运行 `npm run eval:offline`。

---

## 5. 明确不在本路线范围内

- 不建设中心化 HTTP API、数据库、账号/RBAC、审批 SaaS 或常驻后台服务；
- 不做在线 A/B 实验、实时流量分桶、Token/费用计费或 BI 报表平台；
- 不引入模型推理/embedding/向量数据库做语义衰减、冲突裁决或晋级判断；
- 不做自动冲突合并、自动静默删除/暂停/回滚；
- 不引入前端构建工具链或第三方 UI 运行时依赖；
- 不在本仓记录任何内部公司平台名称、内网域名或私有流水线细节。

---

## 6. 文档状态

| 文档 | 状态 | 说明 |
| --- | --- | --- |
| [SPEC-PLAN-2026-12-24-ROADMAP](./spec-plan-2026-12-24-roadmap.zh-CN.md) | 已确认 | 本路线计划 |
| [SPEC-10](./spec-10-knowledge-decay-scope-and-retirement.zh-CN.md) | 已完成 | P0 |
| [SPEC-11](./spec-11-cross-project-promotion-and-conflict-resolution.zh-CN.md) | 已完成 | P1 |
| [SPEC-12](./spec-12-offline-knowledge-effect-benchmarks.zh-CN.md) | 已完成 | P0 |
| [SPEC-13](./spec-13-platform-integration-contracts-and-registry-metadata.zh-CN.md) | 已完成 | P0 |
| [SPEC-14](./spec-14-ui-version-diff-audit-and-rollback.zh-CN.md) | 已完成 | P1 |
