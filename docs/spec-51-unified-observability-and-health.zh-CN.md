# SPEC-51：统一运行时可观测性、健康状态与报告体验

| 字段 | 内容 |
| --- | --- |
| **编号** | SPEC-51 |
| **状态** | Ready |
| **优先级** | P2 |
| **依赖** | SPEC-44, SPEC-45 |
| **对应优化项** | P2 #10（诊断和报告体验有待统一）、架构改进 D（强化运行时可观测性六维统一视图） |

## 1. 背景与现状问题

当前运行时状态分散在四个命令里：
- `doctor` 看适配器、缺陷、账本对账、撤销、`--skills`；
- `status` 看 scopes、计数、`channels.capture`/`channels.recall`、生命周期阶段；
- `report` 看漏斗、拒绝分类、准入报告；
- `health` 看技能失败与反馈项。

用户无法一眼看到“Agent 连接、Hook 触发、事件采集、知识注入、安全策略执行、Ledger 写入”六大维度的统一健康状态，且各命令的状态词与提示风格不一致。

## 2. 目标与非目标

- **目标**：
  1. 新增纯读共享投影模块 `packages/cli/src/observability.ts`（零写副作用、无环依赖），定义 `nebis-health/v1` 统一健康模型：
     - 顶层枚举：`overallHealth: 'healthy' | 'degraded' | 'unobserved' | 'blocked'`；
     - 六大运行时维度（每维均含 `status`、`summary`、`metrics`、`code`、`nextCommand`）：
       1. `agentConnection`（Agent 连接状态）
       2. `hookTrigger`（Hook/插件触发状态）
       3. `eventCapture`（事件采集状态：近期记录、7 日丢弃 `drops`、统一事件来源统计）
       4. `knowledgeInjection`（知识注入状态：召回/导出可见性与使用统计）
       5. `policyEnforcement`（安全策略执行状态：`preset`、`enforcementTier`、隔离数、锁状态、`PreToolUse` 拦截统计、`runtimeConformance`）
       6. `ledgerIntegrity`（Ledger 写入与完整性状态：链校验、对账漂移、未完成事务）
  2. 将 `buildObservabilitySnapshot` 同源接入三个入口（Additive 扩展，完全保留原有 JSON 字段与退出码语义）：
     - `inspect-doctor.ts`：`doctor --json` 新增 `observability`，文本输出顶部渲染紧凑的 6 维健康摘要；
     - `inspect-status.ts`：`status --json` 新增 `observability`，与 `doctor` 100% 同源；
     - `report.ts` / `report-format.ts` / `report-html.ts`：`report --json` 与文本/HTML 报告嵌入同一 `observability` 区块。
- **非目标**：不新增顶层 CLI 命令；不改变 `doctor` 默认退出码 `0` 与 `--strict` 退出码 `3` 语义；不在 `assets-ui*.ts` 新增复杂交互前端。

## 3. 详细设计

### 3.1 `packages/cli/src/observability.ts`
- `OBSERVABILITY_SCHEMA = 'nebis-health/v1'`
- `HealthLevel = 'healthy' | 'degraded' | 'unobserved' | 'blocked'`
- `DimensionStatus`:
  ```ts
  export interface DimensionStatus {
    status: HealthLevel
    code: string
    summary: string
    metrics: Record<string, unknown>
    nextCommand: string | null
  }
  ```
- `ObservabilitySnapshot`:
  ```ts
  export interface ObservabilitySnapshot {
    schema: 'nebis-health/v1'
    scope: string
    generatedAt: string
    overallHealth: HealthLevel
    dimensions: {
      agentConnection: DimensionStatus
      hookTrigger: DimensionStatus
      eventCapture: DimensionStatus
      knowledgeInjection: DimensionStatus
      policyEnforcement: DimensionStatus
      ledgerIntegrity: DimensionStatus
    }
    nextActions: Array<{ dimension: string; code: string; command: string }>
  }
  ```
- 顶层聚合规则（严格确定性）：
  - 任一维度 `blocked`（如账本断链、隔离/锁漂移/违规、有效策略拒绝）→ `overallHealth = 'blocked'`；
  - 否则任一维度 `degraded`（如丢弃轮次 `drops.current`、配置损坏、宿主降级未授信）→ `overallHealth = 'degraded'`；
  - 否则若核心观测维度处于未触发/未观测 → `overallHealth = 'unobserved'`；
  - 否则 → `overallHealth = 'healthy'`。
- 复用 SPEC-44 `readRuntimeEvidenceChain`（`guard-events` + `evidence/*.json`）与 SPEC-45 `adapters` 能力矩阵。

### 3.2 `inspect-doctor.ts` / `inspect-status.ts` / `report.ts` / `report-format.ts` / `report-html.ts`
- 统一调用 `buildObservabilitySnapshot`，并在文本/HTML 视图中提供清晰一致的 6 维状态渲染（中英双语友好）。

## 4. 改动文件清单
- 新增：`packages/cli/src/observability.ts`
- 修改：`packages/cli/src/inspect-doctor.ts`、`packages/cli/src/inspect-doctor-text.ts`、`packages/cli/src/inspect-text.ts`、`packages/cli/src/inspect-status.ts`、`packages/cli/src/report.ts`、`packages/cli/src/report-format.ts`、`packages/cli/src/report-html.ts`、`packages/cli/src/api.ts`
- 新增测试：`packages/cli/test/spec-51-unified-observability-and-health.mjs`

## 5. 验收标准
- `npm run build && npm run typecheck` 通过；
- `node --test packages/cli/test/spec-51-unified-observability-and-health.mjs packages/cli/test/rfc-guards.mjs` 全通过；
- 同一 store 下 `doctor --json`、`status --json`、`report --json` 的 `observability.overallHealth` 与 6 维 `status` 完全一致。
