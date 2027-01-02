# SPEC-46：一键初始化、五步主流程与配置分层

| 字段 | 内容 |
| --- | --- |
| **编号** | SPEC-46 |
| **状态** | Ready |
| **优先级** | P0 / P1 |
| **依赖** | SPEC-45 |
| **对应优化项** | P0 #4（首次安装和初始化复杂）、P1 #8（配置项和命令较多）、架构改进 E（`init → doctor → work → review → improve`）、修订 `docs/guides/first-value*.md` |

## 1. 背景与现状问题

1. 首次接入路径在三承诺宿主间割裂：Claude Code 使用 `nebis setup --tool claude-code --write`，而 Codex / opencode 在指南中仍要求用户分步执行 `init` + `adapters --apply` + `export`；
2. 用户使用 `npx @nebis/nebis` 无全局安装时容易落入 `PATH` 找不到 `nebis` 的静默失效陷阱；
3. 30+ 配置项与全部高级命令（签名、Replay、SBOM、Forensics、Cedar/OpenShell）在 `--help` 与首用流程中平铺，导致普通开发者第一天认知负荷过高。

## 2. 目标与非目标

- **目标**：
  1. 强化 `nebis setup [--tool <id>] [--preset <strict|balanced|permissive>] [--write]` 成为三承诺宿主（`claude-code`、`codex`、`opencode`）的统一一键初始化入口（基于 SPEC-45 `capabilityMatrix` 驱动，无宿主名硬编码分支）：自动初始化 `.nebis/`、写入 preset、完成 Hook 或插件接线（含 `opencode` 插件/配置）、按需给出导出与授信提示，并内建 **Preflight 诊断**（检测 `nebis` 是否在 `PATH`、是否通过 `npx` 临时运行并给出可执行修复命令、检测目录权限与宿主降级提示）。
  2. 将默认 `HELP_SHORT`（`packages/cli/src/cli-help.ts`）与 `lifecycle-flow.ts` 主流程引导收敛为清晰的 5 步日常路径：**`init/setup → doctor → work (recall/add) → review (today/proposal/export) → improve (reflect/health)`**，高级功能折叠至 `nebis --help --all` 与 `asset`/`remote`/`ops` 分组（严守 `rfc-guards.mjs` 12 核心命令 + 3 分组不变量）。
  3. 在 `risk-config.ts` 中新增只读元数据 `CONFIG_TIERS`（区分 `basic` 基础配置与 `advanced` 高级配置），供 `status` / 诊断 / 文档分层消费，不改动 `DEFAULTS` 与 `defaults.json`。
  4. 同步修订 `docs/guides/first-value.md` 与 `docs/guides/first-value.zh-CN.md`，新增“首次成功验收检查表（Acceptance Checklist）”。
- **非目标**：不新增顶层 CLI 命令；不改变 `COMMAND_GROUPS`（14/5/16）；不自动执行宿主交互式 `/hooks` 授信。

## 3. 详细设计

### 3.1 `packages/cli/src/setup.ts`
- 支持 `opencode` 作为 `setup --tool opencode [--preset <p>] [--write]` 的一等目标（复用 `adapters.ts` / `wire.ts` 规划 `.opencode/plugin/nebis.js` 或插件提示 + `host-policy-wire.ts` 的 `opencode` 策略编译接线）；
- 新增 `preflight` 诊断块写入 `setup --json` 输出与文本摘要：
  - `kernelOnPath: boolean`
  - `npxRisk: boolean`（检测 `kernelOnPath === false` 或 `process.env.npm_execpath` 提示）
  - `remediationCommand: string | null`（当 `npxRisk` 为真时返回可直接复制的 `nebis adapters --apply --tool <id> --command "npx -y @nebis/cli hook --tool <id>" --write`）
  - `capabilitySummary` 与 `degradationNotes`（来自 SPEC-45 `adapters-catalog.ts`）
  - `postSetupChecklist: Array<{ step: string; command: string; expected: string }>`（对齐 `init → doctor → work → review → improve`）。

### 3.2 `packages/cli/src/cli-help.ts` 与 `packages/cli/src/lifecycle-flow.ts`
- 重排 `HELP_SHORT`：保留全部 12 核心命令名称与 3 命令分组说明（确保 `rfc-guards.mjs` 中 `HELP_SHORT` 与 `MACHINE_ALIASES` 断言 100% 通过！先读 `rfc-guards.mjs` 中关于 `HELP_SHORT` 的精确检查再修改），增加一行醒目的 5 步日常主流程指引：
  `Daily workflow: init/setup -> doctor -> work (recall/add) -> review (today/proposal/export) -> improve (reflect/health)`
- 在 `lifecycle-flow.ts` 的 `buildLifecycleOverview` 返回结构中增补只读字段 `coreWorkflow`（5 阶段：`init`、`doctor`、`work`、`review`、`improve` 及对应推荐命令），保持既有 `stages` 与 `nextActions` 完全兼容。

### 3.3 `packages/cli/src/risk-config.ts`
- 导出 `CONFIG_TIERS: Record<string, 'basic' | 'advanced'>` 与 `BASIC_CONFIG_KEYS`（核心 5 项：`SECURITY_PRESET`、`RECALL_STACK_TAGS`、`N_TASKS`、`SKILL_VERIFICATION`、`KNOWLEDGE_EXPIRY_WINDOW_DAYS`，其余全部标记为 `'advanced'`），并在测试中校验 `Object.keys(CONFIG_TIERS)` 与 `Object.keys(DEFAULTS)` 完全一致。

### 3.4 修订 `docs/guides/first-value.md` 与 `docs/guides/first-value.zh-CN.md`
- 统一三承诺宿主首次接入命令为 `nebis setup --tool <claude-code|codex|opencode> [--preset balanced] --write`；
- 增加明确的 **首次成功验收标准（First-Value Acceptance Criteria）** 表格（检查项、命令、预期关键字段与退出码）。

## 4. 改动文件清单
- 修改：`packages/cli/src/setup.ts`、`packages/cli/src/cli-help.ts`、`packages/cli/src/lifecycle-flow.ts`、`packages/cli/src/risk-config.ts`、`packages/cli/src/inspect-status.ts`
- 修改：`docs/guides/first-value.md`、`docs/guides/first-value.zh-CN.md`
- 新增测试：`packages/cli/test/spec-46-guided-setup-and-core-workflow.mjs`

## 5. 验收标准
- `npm run build && npm run typecheck` 通过；
- `node --test packages/cli/test/spec-46-guided-setup-and-core-workflow.mjs packages/cli/test/spec-41-cap-draft-and-unified-setup.mjs packages/cli/test/first-value.mjs packages/cli/test/rfc-guards.mjs packages/cli/test/docs-sync.mjs` 全通过。
