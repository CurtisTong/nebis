# SPEC-45：统一宿主能力矩阵与降级标准

| 字段 | 内容 |
| --- | --- |
| **编号** | SPEC-45 |
| **状态** | Ready |
| **优先级** | P0 |
| **依赖** | 无 |
| **对应优化项** | P0 #3（多宿主功能存在能力差异）、架构改进 B（统一宿主能力声明）、修订 `docs/product/known-limitations*.md` |

## 1. 背景与现状问题

当前 `packages/cli/src/adapters-catalog.ts` 中的 `AdapterCapabilities` 仅包含 5 个与学习循环相关的布尔值（`taskIds`/`skillRead`/`promptSubmit`/`promptIngest`/`autoRecall`），而 `host-policy-wire.ts` 另行硬编码了 `TIER1_HOST_TARGETS` 与 `supportsPreToolGuardWiring`。各宿主在“支持哪些 Hook、执行前拦截、执行后采集、上下文注入、实时撤销、任务级隔离”六个安全与运行时关键维度上没有统一声明，降级行为也分散在文本说明中。

## 2. 目标与非目标

- **目标**：
  1. 在 `adapters-catalog.ts` 建立单一事实源 `HostCapabilityMatrix` 与 `HostDegradationRule[]`，覆盖全部 7 个内置宿主（`claude-code`、`codex`、`opencode`、`zcode`、`deepseek-harness`、`workbuddy`、`cursor`）。
  2. `adapters --json`、`adapters` 文本输出与 `doctor --json` 透出 `capabilityMatrix` 与 `degradation`（向后兼容保留 `tier`/`capabilityLevel`/`capabilities`）。
  3. `host-policy-wire.ts` 从 `adapters-catalog.ts` 消费能力声明，避免重复维护宿主清单。
  4. 同步修订 `docs/product/known-limitations.zh-CN.md` 与 `docs/product/known-limitations.md`（版本升级至 `0.7.0-beta.1`，增补统一宿主能力矩阵与降级标准表），并由测试守卫一致性。
- **非目标**：不改变 `SUPPORT_LEVELS` 与 `VERIFICATION` 实测证据口径（`cursor` 仍保持 `preview` 且 `tier: null`）；不新增顶层 CLI 命令。

## 3. 详细设计

### 3.1 `packages/cli/src/adapters-catalog.ts`
新增类型与字段（Additive）：
```ts
export interface HostCapabilityMatrix {
  supportedHooks: string[]
  preExecutionBlock: 'native-hook' | 'host-policy' | 'external-sandbox' | 'none'
  postExecutionCapture: 'native-hook' | 'plugin' | 'mcp-agent' | 'none'
  contextInjection: 'auto-hook' | 'plugin-middleware' | 'exported-skill-only' | 'manual-recall'
  realtimeRevocation: 'pre-tool-guard' | 'next-session-export' | 'manual-reupload'
  taskIsolation: 'host-sandbox' | 'external-replay-docker' | 'none'
  policyCompileTargets: string[]
  supportsPreToolGuard: boolean
}

export interface HostDegradationRule {
  capability: keyof HostCapabilityMatrix
  limitation: string
  fallbackBehavior: string
  userAction: string | null
}
```
为每个 `BUILTIN_ADAPTERS` 精确填充 `capabilityMatrix` 与 `degradation`（例如：
- `claude-code`：hooks `['SessionEnd', 'UserPromptSubmit', 'PostToolUse', 'PreToolUse']`，`preExecutionBlock: 'native-hook'`，`postExecutionCapture: 'native-hook'`，`contextInjection: 'auto-hook'`，`realtimeRevocation: 'pre-tool-guard'`，`taskIsolation: 'host-sandbox'`，`policyCompileTargets: ['claude-code']`，`supportsPreToolGuard: true`；
- `codex`：hooks `['SessionEnd', 'UserPromptSubmit']`，`preExecutionBlock: 'host-policy'`，`postExecutionCapture: 'native-hook'`，`contextInjection: 'auto-hook'`，`realtimeRevocation: 'next-session-export'`，`taskIsolation: 'external-replay-docker'`，`policyCompileTargets: ['codex', 'codex-rules']`，`supportsPreToolGuard: false`，降级说明包含 `/hooks` 授信要求与无实时 `PreToolUse` 拦截；
- `opencode`：hooks `[]`，`preExecutionBlock: 'host-policy'`，`postExecutionCapture: 'plugin'`，`contextInjection: 'exported-skill-only'`，`realtimeRevocation: 'next-session-export'`，`taskIsolation: 'external-replay-docker'`，`policyCompileTargets: ['opencode']`，`supportsPreToolGuard: false`，降级说明包含 2.x 无自动上下文注入，降级为导出 `.opencode/skill/` + 手动 `nebis recall`；
- `zcode` / `deepseek-harness` / `workbuddy` / `cursor` 各自据实声明）。

新增辅助导出：`hostCapabilityMatrixOf(adapterId: string): HostCapabilityMatrix | null`、`hostDegradationOf(adapterId: string): HostDegradationRule[]`。

### 3.2 `adapters.ts` / `commands-adapters.ts` / `inspect-doctor.ts` / `host-policy-wire.ts`
- `inspectAdapter` / `inspectAll` 返回每行新增 `capabilityMatrix` 与 `degradation`；
- `commands-adapters.ts` 文本输出展示关键能力矩阵摘要（不破坏既有测试解析）；
- `host-policy-wire.ts` 的 `supportsPreToolGuardWiring` 委托 `hostCapabilityMatrixOf` 判定；
- `inspect-doctor.ts` 的 `adapters[]` 透出 `capabilityMatrix` 与 `degradation`。

### 3.3 文档同步
- 更新 `docs/product/known-limitations.zh-CN.md` 与 `docs/product/known-limitations.md`：
  - 更新适用版本为 `0.7.0-beta.1`；
  - 增补“多宿主能力矩阵与降级标准”统一对照表，与 `adapters-catalog.ts` 单一事实源一致。

## 4. 改动文件清单
- 修改：`packages/cli/src/adapters-catalog.ts`、`packages/cli/src/adapters.ts`、`packages/cli/src/commands-adapters.ts`、`packages/cli/src/host-policy-wire.ts`、`packages/cli/src/inspect-doctor.ts`、`packages/cli/src/inspect-shared.ts`
- 修改：`docs/product/known-limitations.zh-CN.md`、`docs/product/known-limitations.md`
- 新增测试：`packages/cli/test/spec-45-host-capability-matrix-and-degradation.mjs`

## 5. 验收标准
- `npm run build && npm run typecheck` 通过；
- `node --test packages/cli/test/spec-45-host-capability-matrix-and-degradation.mjs packages/cli/test/host-support.mjs packages/cli/test/rfc-guards.mjs packages/cli/test/docs-sync.mjs` 全通过。
