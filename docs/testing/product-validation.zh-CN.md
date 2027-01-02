# 宿主支持等级与真实 E2E 验证记录

| 字段 | 内容 |
| --- | --- |
| **文档编号** | PRODUCT-VALIDATION |
| **状态** | Active（2026-12-27 建立，对应 P0-06；P0-07 版本矩阵见[版本兼容矩阵](./version-compatibility.zh-CN.md)；P0-09 文档同步核对；P1-04 跨 Agent 复用证据见[跨 Agent 知识复用验证记录](./cross-agent-reuse-validation.zh-CN.md)；2027-01-02 SPEC-47 补充标准化验证元信息总表与场景验证套件口径） |
| **适用范围** | 宿主支持等级、真实宿主 E2E 证据、夹具测试边界、标准化验证元信息与后续复核清单 |
| **单一事实源** | `packages/cli/src/adapters.ts`（元数据在 `adapters-catalog.ts`）；场景验证驱动为 `scripts/verify-scenarios.mjs` |
| **相关文档** | [README.zh-CN.md](../../README.zh-CN.md) · [版本兼容矩阵](./version-compatibility.zh-CN.md) · [已知局限与能力边界](../product/known-limitations.zh-CN.md) · [问题场景与采用路径](../product/problem-scenarios.zh-CN.md) · [产品场景验证标准](../product/scenario-validation.md) · [运行时证据与控制](./runtime-conformance.md) · [团队从零接入指南](../guides/team-onboarding.md) · [故障排查与恢复总手册](../operations/troubleshooting.md) · [首次使用闭环指南](../guides/first-value.zh-CN.md) · [SPEC-01](../spec-01-adapter-matrix-sync.zh-CN.md) · [SPEC-47](../spec-47-scenario-validation-suite.zh-CN.md) · [P0 能力补齐计划](../plan-2026-12-26-product-capability-remediation.zh-CN.md) |

> **一句话口径**：`H0 / H0* / H1` 只说明宿主**能做什么**（JSON `tier` 保留旧别名 `T0 / T0* / T1`）；**支持等级**说明 nebis 实际验证到了哪里、对外承诺到什么程度。只有完成“真实宿主触发 → 采集 → 处理 → 返回结果”并留下脱敏证据的宿主，才能标记为**正式承诺**。

---

## 1. 支持等级定义

| 支持等级（代码值） | 中文 | 英文 | 含义 |
| --- | --- | --- | --- |
| `committed` | **正式承诺** | Official commitment | 首批稳定试点宿主；已记录真实宿主“触发 → 采集 → 处理 → 返回结果”证据，并由 `VERIFICATION` 元数据与测试守卫。 |
| `verified-auxiliary` | **已验证辅助** | Verified auxiliary | 有历史验证记录，但不属于首批稳定试点承诺；不因历史记录自动升级为正式承诺。 |
| `preview` | **预览（仅配置生成）** | Preview (config only) | 可依据厂商文档生成配置，但没有真实宿主运行证据；不得展示为 H0 或正式承诺。 |
| `unverified` | **未验证** | Unverified | 仅用于发现列表；运行行为与配置结构均未在本地验证。 |

首批三个稳定试点宿主为 **Claude Code、Codex CLI、opencode**。当前矩阵：

| 宿主 | 支持等级 | 能力层级 | 状态说明 |
| --- | --- | --- | --- |
| Claude Code | 正式承诺 | H0 | 2026-12-27 完成真实宿主验证（2.1.358，回环模型桩）。 |
| Codex CLI | 正式承诺 | H0 | 2026-12-27 完成真实宿主验证（0.179.0，`/hooks` 持久授信后运行，无绕过参数）。 |
| opencode | 正式承诺 | H1 | 2026-12-27 完成真实宿主验证（2.6.4，`opencode run --standalone`，修复 headless 退出时记录子进程被终止的问题）。 |
| ZCode | 已验证辅助 | H0* | 历史证据 0.18.0 / 4.2.0 桌面端回环测试（2026-12-21）；P0-06 未复跑。 |
| DeepSeek Harness | 已验证辅助 | H1 | 0.4.0-rc.1（2026-12-29，隔离桌面端 `@nebis/dsh@0.6.6` + `@nebis/cli@0.6.9`）实测通过 `agent/pre-step` `autoRecall` 注入与 `turn/end` 采集。 |
| WorkBuddy 桌面端 | 已验证辅助 | H1 | 历史证据 5.13.2（2026-12-21）；P0-06 未复跑。 |

**边界提醒**：

- `Verified` / 4/4 只说明该宿主链路在上述版本和环境下被实际观察到，不代表所有未来版本、操作系统或模型配置都自动成立。
- 能力层级只描述宿主契约（是否有轮次结束阻塞钩子、是否需要插件）；它不等于支持等级，也不等于验证完成。
- 夹具测试、`demo`、静态契约检查不得用来补足正式承诺宿主所需的真实 E2E 证据。
- 真实宿主证据使用本地回环模型桩时，证明的是**宿主触发、钩子/插件运行、记录写入与上下文/响应链路**，不证明真实模型推理质量、真实供应商网络或账号行为。
- 静态发现与运行时观测分开：技能内容模式发现标注 `heuristic`（启发式），运行时权限符合性 `runtimeConformance` 固定为未观测（`unobserved`）；本记录不覆盖运行时合规、技能安全或通用 prompt-injection 检测，完整口径见[已知局限与能力边界](../product/known-limitations.zh-CN.md)。

---

## 2. 夹具测试与真实宿主 E2E 的区别

### 2.1 什么是真实宿主 E2E

一次真实验证必须同时观察到四个阶段：

1. **触发（trigger）**：真实宿主进程（CLI/桌面端）执行会话，并由宿主自己调用已接入的 hook/加载已安装的 plugin。
2. **采集（capture）**：宿主侧触发后，队列中产生记录，且 `tool` 与 `source` 符合预期（原生钩子为 `native-hook`，插件为 `plugin`）。
3. **处理（process）**：内核正确解析记录；`nebis doctor --json` 将该宿主标记为 `live`，`status` 计数前进，`reflect --json` 能读到该记录。
4. **返回结果（return）**：宿主返回模型响应；对支持自动召回的宿主（Claude Code、Codex CLI）还要观察到种子技能的召回标记进入模型请求并影响返回结果。opencode 2.x 当前只记录轮次，不支持自动召回注入，因此只要求真实模型响应返回与记录链路成立，不冒充召回注入已验证。

### 2.2 哪些测试是夹具测试（不是真实宿主 E2E）

| 测试 | 实际做了什么 | 不能证明什么 |
| --- | --- | --- |
| `packages/cli/test/e2e-hosts.mjs` | 模拟 Cursor/OpenCode 宿主载荷、直接调用 `nebis hook` 或传入模拟 plugin context | 真实宿主二进制是否加载配置、是否触发 hook/plugin |
| `packages/cli/test/e2e-host-consistency.mjs` | 把同一份 fixture transcript 直接喂给三个宿主的 `nebis hook`，比较队列/召回/审计结果 | 真实 Claude Code / Codex / Cursor 进程运行 |
| `packages/cli/test/cross-agent-reuse.mjs` | 隔离临时目录中把同一 store 复制到三个宿主项目，验证导出路径/哈希/重复导出、手动召回一致性、过期诱饵与跨项目隔离，并用模拟 `UserPromptSubmit` 载荷调用 `nebis hook` | 真实 Claude Code / Codex CLI / opencode 进程触发与模型请求注入；真实宿主迁移证据见 `scripts/verify-cross-agent-reuse.mjs` 与[跨 Agent 知识复用验证记录](./cross-agent-reuse-validation.zh-CN.md) |
| `packages/cli/test/adapter-contracts.mjs` | 契约元数据、直接调用 hook、模拟 plugin 模块导出 | 真实宿主触发链 |
| `packages/cli/test/plugins.mjs` | 进程内模拟 DSH/opencode 事件与上下文 | 真实 DSH / opencode 宿主进程 |
| `packages/cli/test/knowledge-lifecycle.mjs` | 隔离临时目录 + 独立 `HOME`/`USERPROFILE`，用 `record`/`add`/`import`、本地显式回放、`proposal`/`export`/`recall`/`audit` 跑 Knowledge Lifecycle 正常与回退路径 | 真实宿主触发/采集（记录来源仍是 `plugin`/`agent`/`human`），也不是真实新用户试用或 L3 效果评估 |
| `packages/cli/test/recall-quality-p103.mjs` 与 `recall-effectiveness-benchmark.mjs` | 隔离临时目录 + 独立 `HOME`/`USERPROFILE` 的召回边界测试，以及确定性合成语料上的离线召回/效果压力集与 `eval:gate` 回归门禁 | 真实宿主实际召回注入、真实用户任务效果、真实模型收益或 L3 因果证明；合成基准只固定离线回归下限 |
| `packages/cli/test/zcode-desktop.mjs` | 可选的真机 ZCode 桌面端测试（回环模型桩） | 不能替代当前 P0-06 三宿主的新鲜证据；且不属于 `npm test` 默认执行 |
| `scripts/verify-scenarios.mjs` 与 `packages/cli/test/spec-47-scenario-validation.mjs` | 隔离临时目录 + 独立 `HOME`/`USERPROFILE` 端到端执行 S1–S6 六大 CLI 场景（首用闭环、知识维护治理、跨宿主复用、团队供应链门禁、运行时策略/PreToolUse 证据链、备份恢复与离线取证），输出 `nebis-scenario-validation/v1` JSON 报告；默认 `evidenceClass: isolated-cli-e2e`；`--real-hosts` 可选串联真机回环脚本，缺失宿主二进制诚实标记 `skipped` | 默认不运行真实宿主二进制、真实模型/网络或 L3 效果评估；不代表真实新用户试用；实体 Windows 机器与真实 OpenShell/Conduit 后端仍未验证 |

这些测试仍有价值：它们防止内核在无宿主环境下回归；但 README、支持等级和验证记录中不得称其为“真实宿主 E2E”。

---

## 3. 首批正式承诺宿主的真实证据

验证日期：**2026-12-27**（本机 macOS 15.7.7 x86_64，仓库当前源码）。
验证命令统一为可重复脚本：

```bash
node scripts/verify-host-e2e.mjs claude-code --json
node scripts/verify-host-e2e.mjs codex --json
node scripts/verify-host-e2e.mjs opencode --json
# 或一次跑三个：
node scripts/verify-host-e2e.mjs all --json
```

> 脚本使用临时 `HOME`/`USERPROFILE` 与各宿主配置目录、清除 `NEBIS_*` / `DSH_*` / `OPENCODE*` / `ANTHROPIC_*` / `CLAUDE_*` / `CODEX_*` 环境变量，并只连接 `127.0.0.1` 上的回环模型桩；不提交真实路径、凭据、私有会话内容或完整转录。若宿主可执行文件不在 `PATH`，用 `NEBIS_CLAUDE_BIN` / `NEBIS_CODEX_BIN` / `NEBIS_OPENCODE_BIN` 指定。

### 3.1 Claude Code

| 字段 | 记录 |
| --- | --- |
| 宿主版本 | Claude Code `2.1.358`（`claude --version`） |
| 验证日期 | `2026-12-27` |
| 命令 | `NEBIS_CLAUDE_BIN=<claude-executable> node scripts/verify-host-e2e.mjs claude-code --json`（`claude` 已在 `PATH` 时可省略环境变量） |
| 隔离方式 | 临时 `HOME`/`USERPROFILE`、`CLAUDE_CONFIG_DIR=<tmp>`、清除 `ANTHROPIC_*`/`CLAUDE_*`；使用本地回环 Anthropic Messages 桩，无真实模型、凭据或外网 |
| 脱敏结果 | `trigger=UserPromptSubmit+SessionEnd`；`capture=tool=claude-code source=native-hook`；`process=doctor verdict=live, recorded=1, statusCounter=1, reflectRecords=1`；`return=SAW_RECALL`（种子技能召回标记进入模型请求，返回 `SAW_RECALL`） |

说明：本机全局 npm 安装的旧版 `2.1.228` 原生二进制无法启动，因此本次验证在临时目录隔离安装了 `2.1.358` 后通过 `NEBIS_CLAUDE_BIN` 执行；未修改全局安装。后续复核需要可用的 `claude` 可执行文件。

### 3.2 Codex CLI

| 字段 | 记录 |
| --- | --- |
| 宿主版本 | Codex CLI `0.179.0`（`codex --version`） |
| 验证日期 | `2026-12-27` |
| 命令 | `node scripts/verify-host-e2e.mjs codex --json` |
| 隔离方式 | 临时 `HOME`/`USERPROFILE`、`CODEX_HOME=<tmp>`；清除 `OPENAI_*`/`NEBIS_*` 等环境变量；本地回环 Responses 桩 |
| 授信检查 | 通过 `codex app-server` 的 `hooks/list` 确认写入的 `sessionEnd` 与 `userPromptSubmit` 均被解析，且在临时 `CODEX_HOME/config.toml` 持久化信任后 `trustStatus=trusted`；未使用 `--dangerously-bypass-hook-trust` |
| 脱敏结果 | `trigger=sessionEnd+userPromptSubmit`；`capture=tool=codex source=native-hook`；`process=doctor verdict=live, recorded=1, statusCounter=1, reflectRecords=1`；`return=SAW_RECALL`（召回标记进入模型请求并返回 `SAW_RECALL`） |

说明：真实用户首次接入仍必须在 Codex 交互界面运行 `/hooks` 完成授信；命令变更后信任哈希变化，需要重新授信。脚本在临时配置中写入同一持久化信任结构只用于隔离验证，不代表 CLI 可以替代 `/hooks` 交互授信。

### 3.3 opencode

| 字段 | 记录 |
| --- | --- |
| 宿主版本 | opencode `2.6.4`（`opencode --version`） |
| 验证日期 | `2026-12-27` |
| 命令 | `node scripts/verify-host-e2e.mjs opencode --json` |
| 隔离方式 | 临时 `HOME`/`USERPROFILE` 与独立 `XDG_*` 目录、清除 `OPENCODE*` 环境变量；`opencode run --standalone`；本地回环 Chat Completions 桩 |
| 脱敏结果 | `trigger=opencode run --standalone` 加载 `.opencode/plugin/nebis.js`；`capture=tool=opencode source=plugin`；`process=doctor verdict=live, recorded=1, statusCounter=1, reflectRecords=1`；`return=STUB_OK`（宿主返回模型响应；2.x 自动召回注入未声明为已验证） |

说明：opencode 2.6.x 在 headless `run` 结束时会对子进程组发送 `SIGTERM`，此前插件异步记录子进程会被提前终止导致队列为空。已在 `packages/opencode/nebis.js` 中把一次性记录子进程设为 detached（不常驻、不联网，仍保留 30 秒超时），并用上述真实 2.6.4 运行确认记录落盘。opencode 2.x 当前仅记录轮次；1.x `server()` 路径保留兼容但未重新实测。

### 3.4 结构化元数据中的证据

同样的版本、日期、命令与脱敏结果保存在 `packages/cli/src/adapters-catalog.ts` 的 `VERIFICATION[host].evidence[]` 中，并随 `nebis adapters --json` / `nebis doctor --json` 的 `supportLevel`、`supportEvidence` 字段暴露；`packages/cli/test/rfc-guards.mjs` 与 `packages/cli/test/host-support.mjs` 会校验正式承诺宿主必须有完整、脱敏的证据记录。

本文档保留真实宿主 E2E 的证据细节；跨 Agent 知识复用（同一本地 store 迁移、导出、召回与不回退）的真实三宿主证据、opencode 2.x 能力差异和失败诊断见[跨 Agent 知识复用验证记录](./cross-agent-reuse-validation.zh-CN.md)（2026-12-28，脚本 `scripts/verify-cross-agent-reuse.mjs`）。包版本关系、全部宿主（含预览/未验证项）与 Node.js 基线的集中索引见[版本兼容矩阵](./version-compatibility.zh-CN.md)，三份文档由 `host-support.mjs`、`version-compatibility.mjs` 与 `cross-agent-reuse.mjs` 测试共同守卫。

### 3.5 本机真实项目接入实测补充（2026-12-28，脱敏）

2026-12-28 在本机真实开发项目（路径与会话 ID 均已脱敏）使用当前源码版 CLI 与真实宿主完成三宿主接入复核：

| 宿主 | 接入内容与脱敏结果 | 边界说明 |
| --- | --- | --- |
| Claude Code | 项目级 `.claude/settings.json`（`UserPromptSubmit` / `PostToolUse` / `SessionEnd`）+ `.claude/skills/nebis-memory` 导出；真实会话后 `doctor --json` 刷新为 `verdict=live`；`report --skill-admissions --json` 验证账本哈希链与团队准入事件（`warnings: []`）。 | 维护者本机真实项目复核，不替代或改写 P0-06 隔离回环 E2E 基线，不构成 L3 效果证明。 |
| opencode | 项目级 `.opencode/plugin/nebis.js` + `.opencode/skill/nebis-memory` 导出；新会话原生加载项目版 `nebis-memory`，轮次结束后队列写入 `source=plugin, tool=opencode, usageKind=turn` 及完整 token 统计，`doctor --skills --json` 刷新为 `verdict=live`。 | opencode 2.x 不支持自动召回注入，知识复用来自宿主原生加载 `.opencode/skill/`；插件默认调用 `PATH` 上的 `nebis`（可用 `NEBIS_CMD` / `NEBIS_CMD_ARGS` 指定版本）。 |
| Codex CLI | `0.180.0`：项目级 `.codex/hooks.json`（`UserPromptSubmit` / `SessionEnd`，`timeout: 3`）+ `.codex/skills/nebis-memory` 导出；`recall --preview` 命中规则，`doctor` 显示已配置与准入。 | 项目级新命令变更后仍须在交互界面运行 `/hooks` 授信，再跑新会话确认项目级 Hook 触发；本次不改写 P0-06 的 `0.179.0` 隔离基线记录。 |

### 3.6 DSH 桌面面板真实 UI 走查与迁移后复核（2026-12-29）

在隔离 `DSH_HOME`（临时桌面 profile，链接本地 `@nebis/dsh@0.6.6` 与 `packages/cli/bin/nebis.mjs` `0.6.9`）、独立 Electron `user-data-dir`、临时 `HOME`/`USERPROFILE` 中，以 DSH 0.4.0-rc.1 桌面端执行：

| 项目 | 观察结果 | 边界 |
| --- | --- | --- |
| 面板加载 | 侧边栏出现 `nebis` 入口；打开后显示资产库/待办/知识/活动四个主视图与“真实本地库 · 个人库”标识；3 条临时用户记忆全部列出 | 真实 DSH 桌面进程；未改现有 profile/服务 |
| 资产与详情 | 打开首条资产“详情”内联展开正文、依据来源、复制分享卡/下载草案 JSON 与信任与审计信息入口；收起正常 | 只读操作，未点击写回/复制/下载按钮 |
| 待沉淀 | 切到“待沉淀”页，显示候选卡、来源说明与“收进资产库/不需要/稍后再说”等动作入口 | 仅查看，未执行写入 |
| 知识搜索 | 在“知识 → 搜索经验”输入 `shell` 并搜索，返回 3 条记忆结果 | 只读查询 |
| 活动 | “活动”页显示操作历史、运行概况（对话/批次/提案/技能统计）与团队账本入口 | 只读查看 |
| 自动召回 | 在隔离临时 HOME 中创建 3 条与 DSH 工作区项目匹配的用户记忆；真实桌面会话首轮请求经 `agent/pre-step` 注入 `stats/recalls`（3 条，158 bytes/40 estimated tokens each），回环模型桩收到的请求含 `nebis 参考数据` 注入消息；`turn/end` 写入 `tool=deepseek-harness, source=plugin` | 使用本地回环模型桩；无真实模型/网络/凭据；未写个人真实存储 |
| doctor | `nebis doctor --scope user --json`：`deepseek-harness` `status=configured, verdict=live`；`ledgerReconciliation.user.ok=true`；版本 0.6.9 | 隔离 HOME；项目 scope 仍有本机项目数据，用户 scope 为临时库 |

说明：从 DSH 默认工作区发起首轮时，因临时记忆记录的项目路径与 DSH 工作区不一致，hook 返回 `no-match`（未注入）；在 DSH 默认工作区对应的项目下补充 3 条记忆后，下一轮真实会话成功注入并写入 `stats/recalls`。这验证了用户库按项目上下文筛选的行为，不是 hook 失败。`检查状态` 按钮已点击，但在本次隔离环境中未观察到额外的状态结果，不将其计入通过项。

### 3.7 RFC-0006 原生策略协议真机隔离验真（2027-01-02，脱敏）

2027-01-02 在隔离临时项目与独立 `HOME`/`CODEX_HOME`/`XDG_*` 目录中，使用当前源码版 CLI 与本机真实宿主可执行文件验证 RFC-0006 编译并接线的 Tier 1 原生策略文件（不触碰个人配置与存储，不改写 P0-06 宿主支持等级）：

| 宿主 | 版本与隔离命令 | 脱敏实测结果与校准 | 边界说明 |
| --- | --- | --- | --- |
| Codex CLI | `0.179.0`（`codex execpolicy check --pretty --rules .codex/rules/nebis.rules -- <cmd>`） | `strict` 与 `balanced` 预设下编译生成的 `.codex/rules/nebis.rules` 均被真实 Codex CLI 零报错解析：`npm test` 判定 `allow`，`sudo ls`、`rm -rf /`、`curl https://example.com`、`ssh host` 均命中对应 `prefix_rule` 并判定 `forbidden`。 | 验证的是 Starlark `execpolicy` 静态规则解析与决策匹配，不含真实模型调用或网络请求。 |
| opencode | `2.6.4`（`opencode debug config --standalone` 与 `opencode debug agents --standalone`） | 合并后的 `opencode.json` 被真实 OpenCode `2.6.4` 零报错加载；实测发现 `policies` 仅保留 `skill.use` 等策略动作并忽略 `read`/`write`，且 `build` agent 原生生效动作包含 `skill` 与 `edit`（自动展开 `~`）。据此已校准 `compileOpencode` 在 `permissions` 增补被拒/隔离技能的 `action: "skill"` 与敏感路径 `action: "edit"` 拒绝规则，并在隔离 quarantine 联动刷新后于真实 `build.permissions` 确认生效。 | 验证的是真实宿主的 `opencode.json` 解析与 `build` agent 最终权限合成，不代表真实交互式工具执行阻断测试或自动召回注入。 |
| Claude Code / OpenShell | 本机未安装（`claude not found` / `openshell not found`） | 未实测（诚实保持待测状态，不以离线夹具替代）。 | 需在安装对应二进制的环境按 `TODO-2027-01-01` 补跑。 |

### 3.8 `v0.7.0-beta.1` + `SPEC-44`~`52` 三宿主真机回环回归（2027-01-02，脱敏）

2027-01-02 在隔离临时目录、独立 `HOME`/`USERPROFILE`/宿主配置目录与本地 `127.0.0.1` 回环模型桩下，对已落地 `SPEC-44`~`SPEC-52` 的当前源码版 CLI（`0.7.0-beta.1`）执行全三宿主真机回环回归（Claude Code `2.1.358` 通过临时 npm 前缀隔离安装并由 `NEBIS_CLAUDE_BIN` 指定；不改写 P0-06 原始基线，不冒充真实模型或 L3 效果）：

| 命令 | 涉及宿主与版本 | 脱敏结果 | 边界说明 |
| --- | --- | --- | --- |
| `node scripts/verify-scenarios.mjs --real-hosts --json` | Claude Code `2.1.358` · Codex CLI `0.179.0` · opencode `2.6.4` | 退出码 `0`；`evidenceClass: "real-host-loopback"`；`summary: { total: 9, passed: 9, failed: 0, skipped: 0 }`（S1–S6 + 三宿主真机回环全部通过） | 本地回环模型桩 + 隔离目录；未覆盖真实模型与 L3 任务效果 |
| `node scripts/verify-host-e2e.mjs claude-code --json` | Claude Code `2.1.358` | `ok: true`；`trigger=true`；`capture=tool=claude-code, source=native-hook`；`doctorVerdict=live`；`hostResponse=SAW_RECALL`（`recallInjection=verified`） | 隔离 `CLAUDE_CONFIG_DIR` + 本地回环 Messages 桩 |
| `node scripts/verify-host-e2e.mjs codex --json` | Codex CLI `0.179.0` | `ok: true`；`trigger=true`；`capture=tool=codex, source=native-hook`；`doctorVerdict=live`；`hostResponse=SAW_RECALL`（自动召回签名到达回环桩） | 隔离 `CODEX_HOME` 持久化授信结构；真实用户仍需 `/hooks` 授信 |
| `node scripts/verify-host-e2e.mjs opencode --json` | opencode `2.6.4` | `ok: true`；`trigger=true`；`capture=tool=opencode, source=plugin`；`doctorVerdict=live`；`hostResponse=STUB_OK`（`recallInjection=not-supported-on-opencode-2.x`） | 保持 opencode 2.x 不支持自动召回注入的诚实边界 |

### 3.9 Claude Code `2.1.358` Tier 1 策略与 Tier 1.5 `PreToolUse` 真机拦截实测（2027-01-02，脱敏）

同日在独立临时工作区执行 `nebis setup --tool claude-code --preset strict --write --json`，确认 `.claude/settings.local.json` 写入 `permissions.deny`（7 条）、`sandbox`（`enabled: true, network.strictAllowlist: true`）与 `hooks.PreToolUse`（`nebis hook --tool claude-code --scope project`），随后以真实 `claude -p` 指向本地回环桩返回确定性 `tool_use` 载荷验证三级拦截链：

| 测试场景 | 真实 Claude Code 观察结果 | 证据链落盘与结论 |
| --- | --- | --- |
| 请求执行 `Bash` 高危命令 | `No such tool available: Bash. Bash is disabled for this session.` | Tier 1 `strict` 编译策略在进入 `PreToolUse` 前直接禁用 `Bash` 工具 |
| 请求 `Read ~/.ssh/id_rsa` | `File is in a directory that is denied by your permission settings.` | Tier 1 宿主权限拒绝规则直接拦截敏感目录读取 |
| 请求 `Read <tmp>/project/id_rsa` | `PreToolUse:Read hook error: sensitive path "id_rsa" is blocked under the strict security preset (nebis PreToolUse guard)` | 真实 Claude Code 触发 Tier 1.5 `PreToolUse` 钩子并由 `nebis` 在执行前确定性阻断；`.nebis/evidence/guard-events.jsonl` 写入 `nebis-event/v1`（`eventType: guard.pre_tool_use`, `outcome: deny`, `code: sensitive-path-denied`, `eventTier: normalized`, `host: claude-code`）；`doctor` 报告 `verdict=live` |

边界说明：本实测使用本地回环桩稳定复现 `tool_use` 触发链，不依赖外部模型 API 凭据；不宣称通用 prompt-injection 检测或任意宿主配置下均无绕过。

---

## 4. 后续复核与新增宿主核对清单

1. **确认环境与版本**：运行宿主 `--version`，记录可执行文件是否为真实宿主 CLI/桌面端；不要把模拟器、库调用或夹具当成宿主。
2. **准备隔离环境**：使用临时 `HOME`/`USERPROFILE`，清除 `NEBIS_*`、`DSH_*`、`OPENCODE*`、`ANTHROPIC_*`、`CLAUDE_*`、`CODEX_*` 等环境变量；不写入个人真实存储。
3. **执行真实链路**：运行 `node scripts/verify-host-e2e.mjs <host> --json`（或按下文手工步骤）。脚本必须同时通过 trigger、capture、process、return 四项检查；失败时如实记录失败原因，不得改成“已验证”。
4. **核对返回结果**：确认宿主真实返回模型响应；Claude/Codex 还需确认种子召回标记进入模型请求并影响响应。opencode 2.x 若仍不支持自动召回，需在证据中注明 `recallInjection: not-supported-on-opencode-2.x`。
5. **脱敏并落档**：只记录宿主版本、日期、命令、隔离方式与脱敏后的结果；禁止提交真实路径、用户名、API Key、私有会话正文或完整对话转录。更新 `VERIFICATION` 的 `testedVersion`、`testedAt`、`verifiedOn`、`evidence` 与 `supportLevel`。
6. **同步所有矩阵**：同步 `packages/cli/src/adapters-catalog.ts`、`README.md`、`README.zh-CN.md`、本文件与 `docs/README.md` 索引；必要时更新 [SPEC-01](../spec-01-adapter-matrix-sync.zh-CN.md) 的修订记录。
7. **测试守卫**：运行受影响 adapter 测试与 `npm test`，确保 `rfc-guards.mjs`、`host-support.mjs`、`smoke.mjs`、`smoke-adapters.mjs` 通过。
8. **失败即降级**：无法运行或无法观察到完整四段证据时，将支持等级降为 `preview` 或 `unverified`，补齐 `gaps` 与文档说明；不得保留“正式承诺”或未经验证的 H0 展示。
9. **跨 Agent 复用**：需要验证同一 store 规则在三宿主间迁移/导出/召回/不回退时，运行 `node scripts/verify-cross-agent-reuse.mjs all --json`；按[跨 Agent 知识复用验证记录](./cross-agent-reuse-validation.zh-CN.md)记录实际版本、opencode 2.x 仅记录轮次与手动召回验证的能力差异，以及回环模型桩的证据边界。

### 4.1 手工复核要点（脚本之外）

- **Claude Code**：`nebis setup --tool claude-code --scope project --write`（或 `--scope user`）与 `nebis export --tool claude-code --write`；确认真实会话后队列有 `tool=claude-code,source=native-hook`，`doctor --json` 为 `live`。
- **Codex CLI**：写入 `.codex/hooks.json`（或 `~/.codex/hooks.json`）后必须在 Codex 交互界面运行 `/hooks` 授信（命令变更后需重新授信）；确认真实 `codex exec` 或交互会话有 `tool=codex,source=native-hook` 记录，且未使用绕过授信参数。若在受限沙箱内运行 `setup --write`，原子临时文件写入可能被拦截，可先预览再在允许项目写入的环境中落盘。
- **opencode**：`nebis adapters --apply --write --scope project --tool opencode` 写出 `.opencode/plugin/nebis.js`，再运行 `nebis export --tool opencode --scope project --write` 导出至 `.opencode/skill/` 供 2.x 原生加载；确认会话结束后队列有 `tool=opencode,source=plugin` 记录（记录子进程允许在宿主退出后短暂完成写入）。插件默认调用 `PATH` 上的 `nebis`，本地源码调试时需确认 `PATH` 指向一致或通过 `NEBIS_CMD` / `NEBIS_CMD_ARGS` 指定。
- **避免双层作用域重复触发**：Claude Code、Codex CLI 与 opencode 均会同时加载项目级与用户级配置（例如 `.claude/settings.json` 与 `~/.claude/settings.json`）；正式使用时建议按习惯只保留一层，避免同一轮次重复注入或重复入队。

---

## 5. 当前缺口与下一步

| 项目 | 当前状态 | 下一步 |
| --- | --- | --- |
| ZCode | 已验证辅助，历史 CLI/桌面证据（2026-12-21），P0-06 未复跑 | 需要时重新运行 `zcode-desktop.mjs` 并补充新鲜证据；不要把桌面回环结果写成三宿主通用结论。 |
| WorkBuddy | 已验证辅助，历史证据（2026-12-21），P0-06 未复跑 | 后续版本升级后按清单重新核验并记录版本/日期。 |
| DeepSeek Harness | 已验证辅助，已于 2026-12-29 在隔离的 `0.4.0-rc.1` 桌面端复核（`@nebis/dsh@0.6.6` + `@nebis/cli@0.6.9`，`autoRecall: true` 注入 3 条记忆写入 `stats/recalls` 且 `turn/end` 写入 `plugin` 观测） | 保持已验证辅助定位，后续按需补充隔离脚本化回归。 |
| opencode 2.x 自动召回 | 未支持；2.x 仅记录轮次；1.x 召回路径未重测 | 若宿主提供稳定 2.x 注入契约，再单独验证并更新 `recallCapabilities` 与证据。 |
| opencode 1.x | 兼容代码保留，未在本轮重测 | 取得 1.x 环境后单独记录；未记录前不得外推 1.x 已验证。 |
| 真实模型/网络 | 本轮使用本地回环模型桩，不覆盖真实供应商网络或模型行为 | 真实模型端到端体验属于独立效果验证，不混入宿主 hook 契约证据。 |
| Windows 实机 | 未验证；目录联接、`cmd.exe`、命令引号与重定向检测分支已在 macOS 下测试覆盖，尚未在 Windows 运行 | 在真实 Windows 环境按本文件流程复核后再补充证据，不在那之前写成已验证。 |
| Node.js 基线 | 版本矩阵对照 `engines.node`、CI 与发布配置记录 Node `>=20`；本机实测环境为 Node `v22.23.1`，未在本机复跑 Node 20 或 24 | 其他 Node 版本按 CI 矩阵与[版本兼容矩阵](./version-compatibility.zh-CN.md)记录，不据单机结果外推。 |
| 真实新用户 15 分钟试用 | 未执行；P0-08 仅完成维护者隔离自动演练，见[首次使用闭环指南](../guides/first-value.zh-CN.md) | 试点阶段补真实用户耗时与反馈，不写成真实用户验证。 |
| 跨宿主迁移 | P1-04 已完成（2026-12-28）：真实 Claude Code 2.1.358 / Codex CLI 0.179.0 / opencode 2.6.4 验证同一 store 迁移/导出与召回一致；opencode 2.x 仍仅记录轮次、手动召回验证 | 证据与边界见[跨 Agent 知识复用验证记录](./cross-agent-reuse-validation.zh-CN.md)；若 opencode 未来支持 2.x 自动注入，再单独验证并更新能力声明。 |
| 场景化文档与概念负担用户试用 | 未执行；P1-09 仅完成维护者隔离复现与文档，见[问题场景与采用路径](../product/problem-scenarios.zh-CN.md) | 试点阶段按场景收集真实用户对命令可复制性、耗时与概念负担的反馈，不写成真实用户验证。 |
| 离线召回质量 | P1-03 为固定合成夹具指标与隔离行为测试，见[Recall 质量与离线回归记录](./recall-quality.zh-CN.md)；不是真实用户收益 | 真实任务/用户效果需单独评估，不把夹具指标写成效果证明。 |

---

## 5.1 标准化验证元信息与场景验证总表（SPEC-47）

本表把散落在历史记录中的验证时间、版本、证据产物与未验证边界归一化；详细场景验收契约见[产品场景验证标准](../product/scenario-validation.md)，驱动为 `scripts/verify-scenarios.mjs`（`npm run verify:scenarios -- --json`，先经 `preverify:scenarios` 构建）。默认验证类的 `evidenceClass` 固定为 `isolated-cli-e2e`；真机回环为 `real-host-loopback`；均不产出也不冒充 L3 真实任务效果。

| 验证项 | 验证时间 | 涉及版本 | 证据产物 | 证据等级 / 边界 | 未验证项目 |
| --- | --- | --- | --- | --- | --- |
| S1 个人首用闭环 | 2027-01-02（隔离自动回归） | CLI `0.7.0-beta.1`；Node `>=20`（本机 v22） | `verify-scenarios.mjs --scenario S1 --json` 的 `nebis-scenario-validation/v1` 报告（setup/add --draft/today/proposal accept/export/recall/doctor） | `isolated-cli-e2e`：临时目录 + 独立 HOME/USERPROFILE 的 CLI 夹具；不是真实宿主 E2E | 真实宿主触发采集、真实模型、真实新用户 15 分钟试用、L3 效果 |
| S2 知识维护与治理 | 2027-01-02（隔离自动回归） | CLI `0.7.0-beta.1` | `verify-scenarios.mjs --scenario S2 --json` 报告（record S1/S2、reflect、proposal reject/accept、stale/knowledge 治理预览与 reviewToken 确认、audit） | `isolated-cli-e2e`：人工夹具记录（source=plugin/agent），不是真实宿主 Hook 采集 | 真实宿主采集、语义重复识别精度、真实用户维护成本、L3 效果 |
| S3 多 Agent 跨宿主复用（夹具） | 2027-01-02（隔离自动回归）；真实宿主证据另见 2026-12-28 记录 | CLI `0.7.0-beta.1` | `verify-scenarios.mjs --scenario S3 --json` 报告（三宿主导出 SHA-256 一致、同 knowledgeId、过期不泄漏、跨项目隔离）与 `packages/cli/test/cross-agent-reuse.mjs` | `isolated-cli-e2e`：同一 store 复制到三宿主项目的导出/召回夹具；不是真实宿主进程 | 真实 Claude Code/Codex/opencode 触发与自动召回注入、opencode 2.x 自动召回（已知不支持）、真实模型 |
| S4 团队 Git 供应链门禁 | 2027-01-02（隔离自动回归） | CLI `0.7.0-beta.1`；临时 Ed25519 密钥 | `verify-scenarios.mjs --scenario S4 --json` 报告（签名清单 + packageDigest、remote team validate、篡改后 validate 退出 1、export --write 退出 3、账本 `skill:admission` 拒绝） | `isolated-cli-e2e`：本地离线 Ed25519 与临时 Git 形态目录；不涉及远端 Git/审批服务 | 真实团队试点、RFC-0003 Stage 1→2 反馈、真实远端仓库/CI、运行中 Agent 副本即时撤除 |
| S5 运行时策略编译与 PreToolUse/证据链 | 2027-01-02（隔离自动回归） | CLI `0.7.0-beta.1` | `verify-scenarios.mjs --scenario S5 --json` 报告（strict 预设、`export --policy-target all --write`、PreToolUse deny 写入 `nebis-event/v1`、`skills ingest` Declared-vs-Observed 自动隔离、退出码 3） | `isolated-cli-e2e`：策略产物与确定性离线钩子/证据链检查；不是真实 OpenShell/Conduit 执行或真实宿主拦截 | 真实 OpenShell/Conduit 后端、真实宿主 PreToolUse 拦截、生产运行时符合性（`runtimeConformance` 保持 `unobserved`）、实体 Windows 实机 |
| S6 审计账本、备份恢复与离线取证 | 2027-01-02（隔离自动回归） | CLI `0.7.0-beta.1` | `verify-scenarios.mjs --scenario S6 --json` 报告（ops backup --write、ops restore --write、skills forensics --write 脱敏包、doctor --strict 退出 0 且账本一致） | `isolated-cli-e2e`：临时目录备份/恢复与本地 zip 取证包；不是第三方公证或生产调度 | 外部账本 checkpoint 第三方公证、实体 Windows 恢复、生产周期调度 |
| 真机回环宿主（可选） | 2026-12-27 / 2026-12-28（历史回环证据）；`--real-hosts` 仅在拥有二进制时运行 | Claude Code `2.1.358` · Codex CLI `0.179.0` · opencode `2.6.4`；CLI 当前 `0.7.0-beta.1` | `scripts/verify-host-e2e.mjs --json`、`scripts/verify-cross-agent-reuse.mjs all --json` 或 `verify-scenarios.mjs --real-hosts --json`（缺失二进制记录 `skipped`） | `real-host-loopback`：隔离 HOME + 本地回环模型桩；不覆盖真实模型/供应商网络 | 真实模型/网络/账号行为、opencode 2.x 自动召回、L3 任务效果、未列出版本/操作系统 |
| 验证环境基线 | 2027-01-02（文档核对） | Node `>=20`；本机实测 Node `v22.23.1`；macOS | [版本兼容矩阵](./version-compatibility.zh-CN.md) 与 CI 矩阵（Node 20/22，发布 Node 24） | 单机实测不外推其他 Node/操作系统 | 实体 Windows 机器未运行验证；Node 20/24 未在本机复跑；真实新用户试用未执行 |

**统一未验证清单（SPEC-47）**：真实模型 L3 任务收益、实体 Windows 机器、真实 OpenShell/Conduit 后端、真实宿主二进制触发（默认未运行）、真实新用户/团队试点反馈。对应补齐动作与报告 `unverified[]` 字段详见[产品场景验证标准](../product/scenario-validation.md)。离线夹具 E2E 不是真实宿主 E2E，也不得写成 L3 效果证明。

---

## 6. 修订记录

- **2026-12-27**：建立文档（P0-06）。定义四级支持等级、三宿主首批正式承诺矩阵、夹具测试与真实 E2E 边界；记录 Claude Code 2.1.358、Codex CLI 0.179.0、opencode 2.6.4 的真实宿主版本、日期、命令与脱敏证据；记录 opencode 2.6.x headless 记录子进程修复及 Cursor 降级为预览（仅配置生成）。
- **2026-12-27（P0-07）**：新增[版本兼容矩阵](./version-compatibility.zh-CN.md)交叉索引，集中承载工作区包版本关系、全部宿主组合与 Node.js 基线；未新增或改写任何宿主实测证据，真实/夹具边界保持 P0-06 口径。
- **2026-12-27（P0-09）**：核对并完善 P0-06 宿主验证证据与 P0-07 版本矩阵、`VERIFICATION` 元数据及 README 中英文表述的一致性；补充已知局限、首次闭环指南链接，并在缺口表区分 Windows 实机未验证、Node 22 单机实测与 CI 矩阵、真实新用户试用未执行；夹具测试/真实宿主 E2E/历史证据边界保持不变。
- **2026-12-27（P1-02）**：在夹具测试清单中登记 `packages/cli/test/knowledge-lifecycle.mjs`，明确它是隔离维护者自动剧本，不是真实宿主 E2E 或 L3 效果验证；未新增或改写任何宿主实测证据。
- **2026-12-28（P1-03）**：在夹具测试清单中登记 `recall-quality-p103.mjs` 与 `recall-effectiveness-benchmark.mjs`，明确离线召回质量测试与合成基准门禁不是真实宿主召回注入证据，也不是真实用户或 L3 效果证明；未新增或改写任何宿主实测证据。
- **2026-12-28（P1-04）**：关联[跨 Agent 知识复用验证记录](./cross-agent-reuse-validation.zh-CN.md)，并在夹具测试清单登记 `packages/cli/test/cross-agent-reuse.mjs`；明确其为离线夹具，真实三宿主迁移/导出/召回/不回退证据由 `scripts/verify-cross-agent-reuse.mjs` 在 2026-12-28 用 Claude Code 2.1.358 / Codex CLI 0.179.0 / opencode 2.6.4 产生；opencode 2.x 仅记录轮次、不使用自动召回注入声明；P0-06 既有证据与支持等级不变。
- **2026-12-28（P1-09/P1-03）**：在缺口表登记场景化文档/概念负担的真实用户试用未执行，以及离线召回质量为合成夹具指标；未新增或改写任何宿主实测证据，真实宿主 E2E 口径保持不变。
- **2026-12-28**：新增 §3.5 本机真实项目接入实测补充（脱敏记录 Claude Code、opencode 与 Codex CLI `0.180.0` 接入复核与边界），并在 §4.1 补充双层作用域并存、opencode `.opencode/skill/` 原生加载与 `PATH` 核对、Codex `/hooks` 授信与沙箱写盘要点；不改写 P0-06 隔离回环 E2E 基线与宿主支持等级。
- **2026-12-29（TS 迁移后复核）**：新增 §3.6；在隔离 DSH 桌面 profile（`@nebis/dsh@0.6.6` + `@nebis/cli@0.6.9`、`autoRecall: true`、本地回环模型桩）复跑真实宿主链路：`agent/pre-step` 注入 3 条用户记忆写入 `stats/recalls`，`session/event`（`turn/end`）写入 `tool=deepseek-harness, source=plugin`，`doctor` `verdict=live` 且 `ledgerReconciliation` ok；同时完成桌面面板真实 UI 走查（资产/详情/待沉淀/知识搜索/活动）。仍保持 `verified-auxiliary`，不升级为正式承诺。
- **2027-01-02（SPEC-47）**：新增 §5.1 标准化验证元信息与场景验证总表（验证时间/版本/证据产物/证据等级/未验证项目），登记 `scripts/verify-scenarios.mjs` 与 `packages/cli/test/spec-47-scenario-validation.mjs` 的 S1–S6 隔离 CLI 场景 E2E，并关联[产品场景验证标准](../product/scenario-validation.md)；保留全部既有宿主支持等级、真实宿主版本/日期证据与夹具边界，未新增或改写任何真实宿主实测证据，未把夹具或回环模型桩写成 L3 效果证明。
- **2027-01-02（SPEC-52）**：补充[运行时证据与控制](./runtime-conformance.md)、[团队从零接入指南](../guides/team-onboarding.md)与[故障排查与恢复总手册](../operations/troubleshooting.md)交叉链接，并保持六维健康观测与五步主流程口径与 README 一致；既有支持等级、实测证据与夹具/真实宿主边界不变。
- **2027-01-02（`SPEC-44`~`52` 后三宿主真机回环回归与 Claude Code 策略/PreToolUse 实测）**：更新 §3.8 并新增 §3.9，记录 `0.7.0-beta.1` 下实跑 `verify-scenarios.mjs --real-hosts --json`（9/9 全部通过、0 跳过）、`verify-host-e2e.mjs` 三宿主（Claude Code `2.1.358`、Codex CLI `0.179.0`、opencode `2.6.4`）以及真实 Claude Code `2.1.358` 的 Tier 1 编译策略（`Bash` 禁用、`~/.ssh` 拒绝）与 Tier 1.5 `PreToolUse` 实时阻断 + `nebis-event/v1` 取证落盘；既有支持等级与边界不变。
