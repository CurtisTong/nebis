# SPEC-44：统一内部事件协议与运行时证据链

| 字段 | 内容 |
| --- | --- |
| **编号** | SPEC-44 |
| **状态** | Ready |
| **优先级** | P0 |
| **依赖** | 无（基座） |
| **对应优化项** | P0 #2（运行时安全控制证据不统一）、架构改进 A（统一事件模型）、新增文档 `docs/testing/runtime-conformance.md` |

## 1. 背景与现状问题

当前仓库中存在三套互不打通的事件表示：
1. 队列采集 `NormalizedRecord`（`packages/cli/src/record.ts`，`queue/*.jsonl`）；
2. 运行时证据 `RuntimeEvent`（`packages/cli/src/runtime-evidence.ts`，`evidence/*.json`，缺少 `eventId`/`sessionId`/`host`/`projectId`/`outcome`/`eventTier`）；
3. `PreToolUse` 拦截日志（`packages/cli/src/pre-tool-guard.ts`，`<store>/evidence/guard-events.jsonl`，未进入统一证据链与 `runtime-evidence` 汇总）。

同时缺少统一的运行时安全控制验收规范文档 `docs/testing/runtime-conformance.md`。

## 2. 目标与非目标

- **目标**：
  1. 建立零依赖、无环的内部事件协议 `nebis-event/v1`（`packages/cli/src/event-protocol.ts`），强制包含 9 项核心字段：`eventId`、`sessionId`、`host`、`projectId`、`eventType`、`timestamp`、`source`、`evidence`、`outcome`，并显式区分事件层级 `eventTier: 'raw' | 'normalized' | 'inferred'`。
  2. 为 `record.ts`、`pre-tool-guard.ts`、`runtime-evidence.ts` 打通向后兼容的 `nebis-event/v1` 投影/持久化，`PreToolUse` 拦截事件进入统一运行时证据链与 `forensics.ts` / `trace.ts`。
  3. 保持严格证据纪律：推断事件（`inferred`）与外部扫描（`advisory`）绝不冒充已验证执行证据；缺失遥测仍标 `runtimeConformance: 'unobserved'`。
  4. 新增 `docs/testing/runtime-conformance.md`（中英清晰或英文主文含双语术语表），定义 Tier 0 / 1 / 1.5 / 2 运行时安全控制验证规范。
- **非目标**：不引入网络、模型调用、常驻进程或新顶层 CLI 命令；不破坏既有 `queue/*.jsonl` / `evidence/*.json` / `guard-events.jsonl` 旧数据读取。

## 3. 详细设计

### 3.1 新模块 `packages/cli/src/event-protocol.ts`
- 常量：`UNIFIED_EVENT_SCHEMA = 'nebis-event/v1'`
- 类型：
  - `EventTier = 'raw' | 'normalized' | 'inferred'`
  - `EventOutcome = 'allow' | 'deny' | 'ask' | 'observed' | 'violation' | 'error' | 'unknown'`
  - `UnifiedEvent`:
    ```ts
    export interface UnifiedEvent {
      schema: 'nebis-event/v1'
      eventId: string
      sessionId: string | null
      host: string
      projectId: string | null
      eventType: string
      timestamp: string
      source: string
      eventTier: EventTier
      evidence: Record<string, unknown>
      outcome: EventOutcome
    }
    ```
- 纯函数：
  - `createEventId(seedParts: readonly unknown[]): string`（确定性 SHA-256 截断前缀 `ev-<16hex>`，不依赖网络）
  - `normalizeUnifiedEvent(input: Partial<UnifiedEvent> & Record<string, unknown>): UnifiedEvent`（保证 9 个必填字段结构完整，缺省安全补齐，非法 `eventTier` 归入 `'inferred'`）
  - `validateUnifiedEvent(value: unknown): { ok: boolean; errors: string[] }`
  - `classifyEventTier(source: string, kind?: string): EventTier`（如 `advisory`/`heuristic` → `'inferred'`；`openshell`/`mcp-gateway`/`pre-tool-guard`/`native-hook` → `'normalized'`；`raw-*` → `'raw'`）

### 3.2 接入 `record.ts`
- 导出 `recordToUnifiedEvent(record: NormalizedRecord): UnifiedEvent`：把 `id`/`session`/`tool`/`project`/`ts`/`source`/`outcome`/`signals` 映射到 `nebis-event/v1`（不改变 `NormalizedRecord` 既有字段）。

### 3.3 接入 `pre-tool-guard.ts`
- 写入 `<store>/evidence/guard-events.jsonl` 时，向后兼容保留原有字段（`ts`/`toolName`/`decision`/`code`/`skill`/`target`/`preset`），**增补** `nebis-event/v1` 核心字段：`schema`、`eventId`、`sessionId`、`host`、`projectId`、`eventType: 'guard.pre_tool_use'`、`timestamp`、`source: 'pre-tool-guard'`、`eventTier: 'normalized'`、`evidence`、`outcome`。
- 新增纯读函数 `readGuardEvents(storeRoot: string): UnifiedEvent[]`（兼容读取旧格式行并规范化为 `UnifiedEvent`）。

### 3.4 接入 `runtime-evidence.ts` 与 `forensics.ts` / `trace.ts`
- `RuntimeEvent` 向后兼容扩展可选字段：`eventId?`、`sessionId?`、`host?`、`projectId?`、`eventType?`、`eventTier?`、`outcome?`、`evidence?`。
- 导出 `runtimeEventToUnifiedEvent(event: RuntimeEvent, defaults?: { host?: string; projectId?: string | null }): UnifiedEvent`。
- `evaluateRuntimeEvidence` 在输出中新增向后兼容字段 `unifiedEvents: UnifiedEvent[]` 与 `evidenceChainSummary: { total, byTier: { raw, normalized, inferred }, byOutcome, guardDenies }`；并新增 `readRuntimeEvidenceChain(storeRoot: string)` 聚合最近 `evidence/*.json` 与 `guard-events.jsonl` 的统一事件流。
- `forensics.ts` 在生成取证包 `manifest.json` 时附带 `unifiedEventCount` 与 `guardEventCount`（若有 `guard-events.jsonl` 则打包脱敏版本）。
- `trace.ts` 支持传入 `ev-...` `eventId` 或在输出中关联匹配的 `guard-events` / `runtime-evidence` 摘要（向后兼容，不改变既有结构）。

### 3.5 新增 `docs/testing/runtime-conformance.md`
- 完整说明：
  1. 执行分层（Tier 0 Admission/Lock/Quarantine、Tier 1 Host Policy、Tier 1.5 `PreToolUse` Guard、Tier 2 External Sandbox/Gateway）；
  2. 统一事件协议 `nebis-event/v1` 9 字段与 `raw`/`normalized`/`inferred` 三层证据语义；
  3. Declared vs Observed 判定矩阵与 `unobserved` 边界；
  4. 可复现离线验证命令（`npm run verify:runtime-backends`、`spec-44` 测试）与真机 `--real` 未验证边界清单。

## 4. 改动文件清单
- 新增：`packages/cli/src/event-protocol.ts`
- 修改：`packages/cli/src/record.ts`、`packages/cli/src/pre-tool-guard.ts`、`packages/cli/src/runtime-evidence.ts`、`packages/cli/src/forensics.ts`、`packages/cli/src/trace.ts`、`packages/cli/src/api.ts`（导出 `event-protocol` 公共辅助）
- 新增：`docs/testing/runtime-conformance.md`
- 新增测试：`packages/cli/test/spec-44-unified-event-and-evidence-chain.mjs`

## 5. 验收标准
- `npm run build && npm run typecheck` 通过；
- `node --test packages/cli/test/spec-44-unified-event-and-evidence-chain.mjs` 全通过；
- `node --test packages/cli/test/rfc-guards.mjs packages/cli/test/spec-40-pre-tool-use-guard.mjs packages/cli/test/spec-43-otel-transcript-lkg-forensics-dsse.mjs` 零回归。
