<p align="left">
  <img src="assets/icon.svg" alt="nebis 图标" width="64" height="64">
</p>

# nebis

[English](README.md) | **简体中文**

nebis 是一个本地、可审计的 **Agent Skills / Rules 离线安全控制平面**。在技能发布或规则变更进入你的编码智能体（Claude Code、Codex CLI、opencode、ZCode 等）之前，内核先离线核验可查证据：受信任的 Ed25519 发布签名与整包摘要、托管团队策略准入、版本化撤销状态、导入遥测后的运行证据符合性，以及变更提案的行为证据；同时沿渐进式执行档位编译宿主原生策略——Tier 0 准入/锁定/隔离，Tier 1 宿主策略与 `PreToolUse` 钩子，Tier 2 沙箱/MCP 网关策略——并在缺失遥测时如实保持 `runtimeConformance: "unobserved"`。每一次采纳、拒绝、撤销、策略编译、导出、LKG 回滚与取证包导出都记入哈希链本地账本。

它位于编码智能体之上而不替代它们，**不调用模型、不发起联网请求、默认不自动采纳任何未经审阅的改动**；既可独立运行，也可作为团队级 AI Coding Platform 的安全控制面与采纳子系统。

## 问题定位、适合谁与价值

**问题定位。** 规则与技能通常以复制文件或粘贴聊天指令的方式进入 AI 编程工具。仅仅“安装成功”或“签名有效”，回答不了四个关键问题：审阅后改了什么、哪条团队策略批准了它、提案有哪些证据支撑，以及当前生效的是哪个可回滚版本。

**适合谁。** 使用 Claude Code、Codex CLI 或 opencode、需要跨宿主共享可信规则与技能的个人与小团队；希望通过 Git+CI、MCP 与 JSON 契约嵌入离线安全控制平面的平台工程师；以及偏好本地优先、无需云账号的开发者。它**不是**托管 SaaS 控制面，不内置内核沙箱或通用 prompt-injection 检测，也不自主生成技能；执行约束按宿主策略、`PreToolUse` 钩子与外部沙箱/网关后端渐进落地，缺失遥测始终保持 `unobserved` 而非默认符合。

**价值。** 用同一道离线闸门守住发布完整性、策略准入、变更证据与审计账本——无法验证即 fail-closed 拒绝——同时保留“采集 → 复盘 → 提案”闭环，把真实失败与用户纠正沉淀为经人工审阅的规则、SOP 与技能。

### 一眼看清：控制平面复核什么，又不证明什么

| 复核维度 | 离线能证明什么 | 明确**不证明**什么（边界） |
|---|---|---|
| **发布复核** | Ed25519 发布签名、整包 `packageDigest`（覆盖全部普通文件）、清单与 `publishedAt` 完整性 | 不证明单个作者身份，也不证明技能内容绝对无害 |
| **策略与撤销复核** | 团队白黑名单、版本化 tombstone 撤销、跨 `project`/`user` 作用域的统一策略准入 | 无内置 RBAC/SSO；无法即时撤回已在运行中 Agent 加载的上下文 |
| **证据复核** | 真实会话观测 `evidence[]`、前后对比（L1）或 Evaluator Contract 回放（L2） | 不证明真实业务收益（L3）；逻辑空转的自证 checker 仍是边界 |
| **审计与恢复复核** | 哈希链 `ledger.jsonl`、外置签名 Checkpoint、事务性崩溃恢复、in-toto v1 Provenance（可选 DSSE 离线签名）与脱敏离线取证包 | 属于本地防篡改证据，不是远端公证；无法对抗本机同权限恶意进程 |
| **运行与执行档位复核** | Tier 0 准入/锁定/隔离；Tier 1 宿主原生策略与 `PreToolUse` 钩子；Tier 2 沙箱/MCP 网关编译策略；`runtimeConformance` 在显式导入遥测前保持 `unobserved`，OTLP GenAI/MCP Span 与宿主 transcript 按诚实来源标注（`host-transcript`、`mcp-gateway`、`advisory`、`heuristic`） | transcript 提取的事件**不是**内核沙箱强制隔离；缺失遥测始终 `unobserved`；无内置常驻沙箱进程，也不是通用 prompt-injection 检测 |

## 快速上手

需要 **Node.js 20+**。完整 15 分钟首次价值路径（含每步成功判定与排错）见[首次使用闭环指南](docs/guides/first-value.zh-CN.md)。

**30 秒无侵入体验**（在隔离临时目录运行，不改动当前项目）：

```bash
# 入口 A — 团队技能供应链验签与防篡改准入（Ed25519 + 整包 packageDigest + 篡改退出码 3 拦截）
npx @nebis/nebis demo --mode team --locale zh

# 入口 B — 本地学习与回放闭环（采集 → 召回 → 复盘 → 0/3 → 3/3 回放 → 待审提案）
npx @nebis/nebis demo --locale zh

# 入口 C — 30 秒控制平面演示（strict 预设、策略编译、运行越界隔离退出码 3、离线 provenance）
npx @nebis/nebis demo --mode control-plane --locale zh
```

三个演示均完全离线运行，结束后自动清理临时目录。

**5 步接入项目（`init/setup -> doctor -> work -> review -> improve`）：**

1. **init/setup**：运行 `npm i -g @nebis/cli`（或直接用 `npx @nebis/nebis`），执行 `nebis init`，再通过统一入口 `nebis setup --tool <claude-code|codex|opencode> [--preset balanced] --write` 连接宿主（先预览再加 `--write`；Codex 随后在 `/hooks` 授信；opencode 2.x 召回保持手动）。若使用托管团队技能目录，将 `NEBIS_TEAM_DIR` 指向含 `nebis-team.json` 的团队 Git 仓库，运行 `nebis remote team validate` 或 `nebis doctor --skills --json`：
   - 离线核验 Ed25519 发布签名、整包 `packageDigest`、信任公钥、版本化撤销、团队策略白黑名单、frontmatter 与 `heuristic` 静态发现。
   - `nebis export --write`、`export --pack --write` 与自动导出钩子共用同一准入门禁（不合规返回退出码 `3`，不可 `--force` 绕过），并写入哈希链 `ledger.jsonl` 的 `skill:admission` 事件；可用 `nebis report --skill-admissions --json|--write` 生成离线 JSON/HTML 审计报告。
2. **doctor**：运行 `nebis doctor --json` 查看适配器 `verdict`/`lastSeen`、`diagnostics[]` 与每条诊断（`code`、`severity`、`reason`、`impact`、`remediation`、`guide`、`nextCommand`、`expectedExitCode`）。完成一次真实会话后确认宿主采集（真实原生 Hook 记录出现前，`configured-never-triggered` 属预期；见 [Doctor 状态](#doctor-状态)）。同一命令渲染共享的六维 `nebis-health/v1` 健康快照；`status --json` 与 `report --json` 返回完全一致的 `observability` 区块（见[健康观测](#健康观测)）。
3. **work（recall/add）**：用 `nebis recall "任务关键词" --json` / `nebis recall --preview` 做可解释离线召回；用 `nebis add "对外报价必须注明含税"`（支持 `--when`、`--not-when`、`--tags`、`--aliases`、`--valid-until`、`--ttl <days>`、`--skill <name>` 与 `--draft`）、`nebis import --draft --write` 或宿主 Hook/插件（`source: "native-hook"`/`"plugin"`）采集。用 `nebis mcp --examples` 接入任意 stdio MCP 宿主（提供 `recall`、`capture`、`list_assets`）。可加载 [`nebis` 技能](packages/skill/skills/nebis/SKILL.md)配合智能体，并用 `nebis status --json` 查看 `lifecycle.stages`、`coreWorkflow` 与 `nextActions`。
4. **review（today/proposal/export）**：用 `nebis today`、`nebis proposal list`、`nebis proposal show <id>`（展示验证状态、`knowledgeState` 与相似规则提示）人工审阅，或用 `nebis ui --write` 与 `nebis-ui`（本机 `127.0.0.1` 写回桥接）可视化浏览和治理。显式接受/拒绝后，用 `nebis export --write` 刷新宿主可见链接。
5. **improve（reflect/health）**：用 `nebis reflect --compact --json` 打开失败与纠正，用 `nebis health --json` 排序复核，用 `nebis knowledge --json`、`nebis conflicts --json` 与 `nebis stale --json` 查看重复/冲突/新鲜度，用 `nebis improve` 生成修改草稿，并用 `nebis audit` / `nebis report` 核对审计轨迹。默认保持 `AUTO_MERGE_MEMORY_ADD=false`；反馈不会静默改变召回排序。

本文为 [README.md](README.md) 的简体中文译本，如有出入以英文版为准。

## 目录

- **起步** —— [问题定位、适合谁与价值](#问题定位适合谁与价值) · [快速上手](#快速上手) · [工作原理](#工作原理) · [安装](#安装) · [Doctor 状态](#doctor-状态) · [健康观测](#健康观测)
- **日常使用** —— [日常工作流](#日常工作流) · [采用路径](#采用路径) · [问题场景](docs/product/problem-scenarios.zh-CN.md) · [命令概览](#命令概览)
- **架构与信任** —— [宿主支持等级](#宿主支持等级) · [版本兼容矩阵](#版本兼容矩阵) · [知识层级](#知识层级) · [内核保证什么](#内核保证什么) · [哪些内容不可信](#哪些内容不可信)
- **安全与闸门** —— [闸门证明了什么，又没有证明什么](#闸门证明了什么又没有证明什么) · [风险与闸门](#风险与闸门)
- **长期运行** —— [提升](#提升) · [保留](#保留) · [审计线索](#审计线索) · [可观测性与漏斗报告](#可观测性与漏斗报告) · [并发与文件损坏处理](#并发与文件损坏处理)
- **边界与现状** —— [已知局限](#已知局限) · [在真实宿主上验证](#在真实宿主上验证) · [待决问题](#待决问题)
- **文档索引** —— [首次使用闭环指南](docs/guides/first-value.zh-CN.md) · [问题场景](docs/product/problem-scenarios.zh-CN.md) · [产品场景验证标准](docs/product/scenario-validation.md) · [运行时证据与控制](docs/testing/runtime-conformance.md) · [团队从零接入指南](docs/guides/team-onboarding.md) · [故障排查与恢复总手册](docs/operations/troubleshooting.md) · [错误恢复手册](docs/guides/recovery.zh-CN.md) · [备份恢复与误操作保护规程](docs/guides/backup-restore.zh-CN.md) · [Recall 结果契约](docs/archive/spec-18-recall-result-contract.zh-CN.md) · [Recall 质量与离线回归记录](docs/testing/recall-quality.zh-CN.md) · [宿主验证记录](docs/testing/product-validation.zh-CN.md) · [跨 Agent 复用验证记录](docs/testing/cross-agent-reuse-validation.zh-CN.md) · [多团队协作与治理规范](docs/team-multi-team-governance.zh-CN.md) · [版本兼容矩阵](docs/testing/version-compatibility.zh-CN.md) · [已知局限与能力边界](docs/product/known-limitations.zh-CN.md) · [文档总索引](docs/README.md)
- **项目与发布** —— [包列表](#包列表) · [发布](#发布) · [开发](#开发) · [许可](#许可)

## 两条核心价值工作流与共享底座

| 层次 | 解决什么 | 主要命令 |
|---|---|---|
| **Skill Trust Lifecycle（信任）** | 技能进入宿主前核验发布完整性、整包摘要、Ed25519 签名、版本化撤销与策略准入 | `remote team validate`、`doctor --skills`、`export`、`export --pack` |
| **Knowledge Lifecycle（学习）** | 从宿主采集失败与用户纠正，在新会话复盘，经证据审阅后才合入提案 | `reflect`、`propose`、`proposal`、`replay`、`recall` |
| **共享底座（审计与内核）** | 两条工作流共用同一离线内核、统一有效策略、证据模型与哈希链账本 | `doctor`、`audit`、`report --skill-admissions`、`ops backup/restore`、`ops ledger checkpoint` |

## 工作原理

nebis 通过两条入口把住变更，并共享同一套准入策略、同一种诊断模型与同一条审计轨迹：管理员签名的托管技能目录（入口 A：发布完整性与策略准入），以及本地从采集到提案的变更（入口 B：证据与回放核验）。

```text
入口 A — 托管团队技能供应链闸门（完全离线）
团队 Git 仓库（nebis-team.json + nebis-team.sig + skills/<name>/）
    ↓
nebis remote team validate / doctor --skills   核验 Ed25519 签名、整包摘要、版本化撤销与团队策略
    ↓
nebis export --write / export --pack --write   强准入门禁（篡改/拒绝退出码 3，不可 --force 绕过）
    ↓
ledger.jsonl + nebis report --skill-admissions 哈希链审计账本与离线准入报告

入口 B — 本地学习与提案采纳闭环
宿主钩子或插件 → 本地队列 → 复盘批次（batch.json）
    ↓
nebis reflect --compact --json      查看本批次的失败（S1）与纠正（S2）
    ↓
起草修改并写验证材料                默认写清 beforeAfter 前后例子；必要时跑 nebis replay run
    ↓
nebis propose --file proposal.json  提交附带证据的提案
nebis reflect --done                关闭当前批次
    ↓
nebis proposal show / accept <id>   经闸门核查后人工审阅并合入
nebis export --write                将记忆与技能导出到宿主目录
```

- **采集**：钩子（`nebis hook --tool <id>`）或插件（`nebis record`）记录工具、会话、信号（`S1` 机械失败、`S2` 用户纠正）及来源（`native-hook`、`plugin` 或 `agent`）。
- **复盘**：出现 S1/S2 信号且不同会话数达到 `N_TASKS`（默认 `5`）时开启 `batch.json`。应在**新会话**中按 [`nebis` 技能](packages/skill/skills/nebis/SKILL.md)审阅。
- **闸门**：提案必须引用真实会话的 `evidence[]`。改技能时，默认交一对改动前后的例子（`beforeAfter`）：同一件事改前是什么结果、改后是什么结果，两段不能一样。如果配置要求更严格的验证（`SKILL_VERIFICATION: "replay"`，或命中的 `SKILL_VERIFICATION_RULES` 要求回放），就要附上 `nebis replay run` 的实测结果，而且结果要对得上要合入的技能正文。L2 回放需要 Evaluator Contract（`contract.assertions` + 绑定 evaluator/输入摘要的 `nebis-evaluator-receipt/v1` 回执）；exit/binary 卡使用单侧 Fisher 精确检验（或预注册 `min_pass_delta`），number/ratio 卡使用 Welch t、`min_effect` 与离群点诊断。
- **存储**：项目状态保存在 `.nebis/`，个人状态保存在 `~/.nebis/`，均为普通文件。宿主上传包生成到 `<store>/exports/<host>/`（已在 `.gitignore` 中忽略 `exports/`）。

## 安装

需要 **Node.js 20+**。两个包名不要混淆：`@nebis/cli` 是带 `nebis` 命令的内核；`@nebis/nebis` 只是与内核同版本绑定的 `npx` 引导入口。完整安装 → 采集 → 提案 → 审阅 → 导出 → 召回演练与每步成功判定见[首次使用闭环指南](docs/guides/first-value.zh-CN.md)。

### 全局安装并连接宿主

```bash
npm i -g @nebis/cli
nebis --version
nebis init
```

`nebis init` 在项目根目录创建 `.nebis/` 存储（`nebis setup --write` 也会按需初始化）。随后在项目根目录执行（加 `--scope user` 可配置个人全局作用域）：

| 宿主 | 推荐接入方式 | 默认作用域 |
|---|---|---|
| Claude Code | `nebis setup --tool claude-code --write`（正式承诺） | 项目（Project） |
| Codex CLI | 先 `nebis init`，再 `nebis adapters --apply --tool codex --scope project --write`（正式承诺；随后在 `/hooks` 授信） | 项目（Project） |
| opencode | 先 `nebis init`，再 `nebis adapters --apply --tool opencode --scope project --write`，或按 [@nebis/opencode](packages/opencode/README.zh-CN.md) 配置插件（正式承诺） | 项目（Project） |
| ZCode | `nebis setup --tool zcode --write`（已验证辅助） | 项目（Project） |
| DeepSeek Harness | 先 `nebis init`，再按 [@nebis/dsh](packages/dsh/README.zh-CN.md) 配置插件（已验证辅助） | 取决于插件配置 |
| WorkBuddy 桌面端 | 先 `nebis mcp --examples --host workbuddy`，再 `nebis adapters --apply --tool workbuddy [--write]`；用 `nebis export --pack workbuddy --write` 生成技能上传包（已验证辅助） | 用户（`~/.nebis`） |
首批稳定试点宿主为 **Claude Code、Codex CLI 与 opencode**（正式承诺）。支持等级与能力层级分开展示。统一的 `HostCapabilityMatrix` 与 `HostDegradationRule[]` 位于 `packages/cli/src/adapters-catalog.ts`，由 `nebis adapters --json` 与 `nebis doctor --json` 透出 `capabilityMatrix` / `degradation`；详见[宿主支持等级](#宿主支持等级)与[真实宿主验证记录](docs/testing/product-validation.zh-CN.md)。

写入前先不加 `--write` 预览，卸载时先运行 `--uninstall` 预览再加 `--write`。WorkBuddy 桌面端没有公开 hooks，定位为 MCP-only（`H1`）：`capture` 由模型主动调用并记为 `source: "agent"`，不冒充原生钩子。详见 [WorkBuddy 快速开始](docs/workbuddy-quickstart.zh-CN.md)。

- **Codex CLI**：写入后在 Codex 中运行 `/hooks` 信任该钩子（修改 `--command` 后需重新信任）。
- **opencode**：运行 `nebis export --tool opencode --write` 将 `nebis-memory` 与技能导出到 `.opencode/skill/` 供 2.x 原生加载（2.x 仅通过插件记录轮次；插件默认调用 `PATH` 上的 `nebis`，可通过 `NEBIS_CMD` / `NEBIS_CMD_ARGS` 覆盖）。
- **避免项目级与用户级重复触发**：Claude Code、Codex CLI 与 opencode 会同时加载项目级与用户级配置；除刻意双写外，每个宿主建议只保留其中一层接线。
- **ZCode**：写入后请在 ZCode 设置中核对工作区钩子信任状态。
- **不全局安装（直接使用 `npx`）**：`npx @nebis/nebis` 只在本次进程临时生效，宿主 shell 找不到 `nebis`，因此必须显式传入完整 `--command`；先不加 `--write` 预览，确认后再加 `--write` 落盘（不要在没有 `--command` 时用 `npx` 运行 `setup --write`）：

```bash
npx @nebis/nebis --version
npx @nebis/nebis init
npx @nebis/nebis adapters --apply --tool claude-code --scope project --command "npx -y @nebis/cli hook --tool claude-code"
npx @nebis/nebis adapters --apply --tool claude-code --scope project --command "npx -y @nebis/cli hook --tool claude-code" --write
```

### 发布前验证本地打包产物

`npm run verify:install` 会自动执行下面的打包安装检查，并在隔离 `HOME` 中覆盖全局安装与 `npx` 两条路径的 `--version`、`init`、`setup` / `adapters --write` 与 `demo`。手动复现当前仓库构建结果：

```bash
(
  set -e
  scratch=$(mktemp -d)
  export npm_config_offline=true
  npm_config_pack_destination="$scratch" npm pack ./packages/*
  cd "$scratch"
  npm init -y
  npm install ./*.tgz
  node node_modules/@nebis/cli/bin/nebis.mjs --version
  node node_modules/@nebis/nebis/bin/nebis.mjs --version
  node_modules/.bin/nebis demo --locale zh
)
```

## Doctor 状态

完成一次真实会话后运行 `nebis doctor --json`，查看对应宿主的 `verdict` 与 `lastSeen`：

| `verdict` | 含义与排查方向 |
|---|---|
| `live` | 已有宿主记录；核对 `lastSeen` 是否对应刚结束的会话。 |
| `configured-never-triggered` | 已配置但队列无记录；检查宿主钩子信任与 `PATH`，再跑一次会话。 |
| `configured-mcp-awaiting-use` | MCP 配置有效但尚无 `source: "agent"` 记录；在 WorkBuddy 完成一次带 `capture(write: true)` 的任务（只读 `recall` 不会写入队列）。 |
| `mcp-config-invalid` | MCP 配置 JSON、`mcpServers.nebis` 结构或绝对命令路径无效；修复或重新运行 `nebis adapters --apply --tool workbuddy --write`。 |
| `present-but-unconfigured` | 存在宿主配置但无 nebis 标记；重新运行 `setup` 或 `adapters --apply` 预览。 |
| `absent` | 未发现配置；核对项目目录、`--tool` 与 `--scope`。 |
| `plugin-not-installed` | 未检测到插件包；仅在需要该宿主时安装。 |
| `plugin-installed-unconfigured` | 插件已安装但未注册；按对应插件 README 完成配置。 |

注意：手工 `nebis record` 默认来源为 `agent`，不能用来证明宿主钩子已生效。

`doctor --json` 还会为每个适配器行与对象型缺陷条目增加 `diagnosis` 字段，并在顶层提供 `diagnostics[]` 列表。每条诊断包含稳定的 `code`、`severity`、`source`、`target`、`reason`、`impact`、`remediation`、指向离线[错误恢复手册](docs/guides/recovery.zh-CN.md)对应条目的 `guide`；当存在可安全执行的修复命令时附带 `nextCommand` 与 `expectedExitCode`（无效 JSON、账本哈希链失败等需要手动处理的场景为 `null`）。终端文本以英文或 `--locale zh` 输出相同字段。既有字段保持不变，且 doctor 永远不会自动执行修复命令。错误恢复手册逐条列出安装/PATH 失败、Hook 未触发、MCP 配置无效、导出退出码 `3`、事务卡住、账本残行或哈希链失败、记忆损坏、权限/锁超时与不可用技能的症状、原因、影响、恢复步骤和验证命令。[首次使用闭环指南](docs/guides/first-value.zh-CN.md) 演示了首次采集 → 审阅 → 召回后如何核对这些诊断。

## 健康观测

`doctor --json`、`status --json` 与 `report --json` 通过 `observability` 字段共享同一份只读健康投影（`packages/cli/src/observability.ts`，schema `nebis-health/v1`）；终端与 HTML 报告渲染相同的六个维度。该投影不会写入存储。

- **整体健康**：`healthy`、`degraded`、`unobserved` 或 `blocked`（任一维度 `blocked` 优先；否则依次为 `degraded`、`unobserved`、`healthy`）。
- **六个维度**（每维含 `status`、`code`、`summary`、`metrics`、`nextCommand`）：
  1. `agentConnection` —— 宿主适配器与接线状态；
  2. `hookTrigger` —— Hook/插件是否真正触发；
  3. `eventCapture` —— 近期记录、7 日丢弃与统一事件来源统计；
  4. `knowledgeInjection` —— 召回/导出可见性与使用统计；
  5. `policyEnforcement` —— 预设、执行层级、隔离数、锁状态、`PreToolUse` 守卫统计与 `runtimeConformance`（未导入遥测时仍为 `unobserved`）；
  6. `ledgerIntegrity` —— 哈希链完整性、Store↔Ledger 对账与未完成事务。
- `nextActions[]` 给出可执行后续命令；缺失遥测报告为 `unobserved`，绝不会静默升级为 `healthy`；在尚未预期真实宿主采集前，缺少宿主记录不会被当作失败。

## 日常工作流

不确定该走哪条路径时，先看[问题场景与采用路径](docs/product/problem-scenarios.zh-CN.md)：个人首次闭环、个人日常维护、多 Agent 跨宿主共享、团队 Git 知识库、回放/提升与保留/审计；每个场景都列出适用/不适用、可复现命令、成功判定、限制与证据边界。下面是这些场景的日常命令切片。

### 今日待办

```bash
nebis today                        # 查看待审提案、重复纠正、知识复核动作，以及批次待处理时的 reflect 动作
nebis status --json                # 查看生命周期阶段、知识状态计数、nextActions 与通道指标
nebis reflect --compact --json     # 打开/读取复盘批次（返回 nextCommand）
```

团队与多 Agent 场景的日常检查还包括：

```bash
nebis doctor --json                        # 宿主 verdict、缺陷与 nextCommand
nebis doctor --skills --json               # 团队技能目录的逐技能信任报告
nebis export --write                       # 审阅后刷新宿主可见链接
nebis remote team validate --dir . --json  # 只读的团队仓库/CI 校验
```

在真实会话产生记录前，`configured-never-triggered` 属预期；手工 `add`/`import` 不会产生 Hook 证据。见[问题场景](docs/product/problem-scenarios.zh-CN.md) 场景 3–4 与[宿主支持等级](#宿主支持等级)。

### 排查重复失败、召回与规则健康度

```bash
nebis recall "任务关键词"          # 检索本地有效记忆与技能描述（默认 3 条）
nebis gaps --days 30               # 查找跨会话重复出现的 S1/S2 信号
nebis health                       # 按读取后的失败与纠正排序需复核技能
nebis conflicts                    # 检测当前生效技能中的冲突规则
nebis improve --days 30            # 为读取后重复失败的技能生成修改草稿
```

- **自动召回**：接入前先用 `nebis recall --preview --task-type bugfix -- "关键词"` 预览命中内容与预算；可在 `.nebis/config.json` 配置 `RECALL_SOURCES` 与 `RECALL_SEMANTIC_GROUPS`。
- **按技术栈过滤召回**：在 `.nebis/config.json` 里写 `RECALL_STACK_TAGS`（如 `["react", "typescript"]`），明确标了其他技术栈的经验和技能就不会被召回；没标技术栈的通用知识照常命中。
- **解释召回结果**：`nebis recall --json` 与 `nebis recall --preview --json` 新增稳定的 `contract`（`nebis.recall` v1）及逐条 `details`（内容、召回理由与通道、适用范围、来源/版本/审核元数据、生命周期状态、冲突/重复/暂停/过期/低置信度提示及反馈入口），不改变默认文本、预算、排序或 `--preview` 的曝光副作用；详见 [SPEC-18](docs/archive/spec-18-recall-result-contract.zh-CN.md)。召回保持离线可解释：只使用词面/BM25/别名/本地概念组（不引入模型、embedding、向量库或网络），支持 `when`/`notWhen` 反例过滤与目录型 `applicability.paths` glob；冲突或治理暂停项不会进入自动 preview/hook（手动 recall 保留供复核并带提示），过期/未生效/退役/回滚记忆与非活跃技能会被排除。合成离线基准底线在 `benchmarks/gates.mjs` 并由 `npm run eval:gate` 校验；改动前后指标见 [docs/testing/recall-quality.zh-CN.md](docs/testing/recall-quality.zh-CN.md)，不代表真实宿主或 L3 效果证明。
- **在页面里看健康、版本 Diff 与审计**：`nebis ui --write` 生成的离线页面和 `nebis-ui` 本机页面均提供「健康与冲突」、版本行级 Diff（含证据/回放摘要）与「审计与退场」视图；`nebis-ui` 支持基于 `reviewToken` 两步确认（永不 `--force`）的知识治理与审计回滚写回。
- **知识生命周期可见性与失败回退**：`status --json` / 文本给出 Capture → Reflect → Propose → Verify → Review → Recall 的阶段状态（`lifecycle.stages`）与下一步命令（`nextActions`）；`today` 在批次待处理或存在可学习记录时加入 `reflect` 动作；`reflect` 返回下一步 `nextCommand`；`propose` / `proposal list` / `proposal show` 共享七态 `knowledgeState` 与正交验证等级；`knowledge --json` 版本从已合入提案推导验证等级。`propose` 固化 `evidenceSnapshot`/`evidenceDigest`，`gc` 会 pin 待审提案引用的队列日、清理已合入提案的队列日前写入 `gc:queue-pruned`，`proposal show`/`list` 重新读取完整 replay run 并重算证据（`evidenceStatus`、`riskNow`、`vetoes`、`liveState`/`superseded`），因此已删除的被引用 observation、被保留期清理的队列日或被替换的技能正文会显示为 missing/pruned/superseded，不再作为有效 L1/L2 证据（legacy 会话级引用仅在保留队列中该会话仍有行时可解析）；`proposal verify <id>` 与 `audit` 会按账本重算 `proposalDigest`。零提案关闭、取消、缺失证据拒绝（退出码 `3`）、`proposal rollback`、`audit --rollback` 与导出/召回回退由隔离维护者剧本 `packages/cli/test/knowledge-lifecycle.mjs` 覆盖（不是真实宿主 E2E，也不是 L3 效果验证）。
- **重复纠正**：用 `nebis corrections --json` 查看跨会话纠正模式，用 `nebis corrections review --json` 预览处理决定，并用 `nebis recurrence <id>` 复核后续是否复发。
- **反馈到改进项**：`nebis health --json` 新增只读 `feedback` 块，把采用（`nebis usage` 读取）、拒绝（被拒提案与被忽略的纠正候选）、纠正（已接受的纠正候选）与失败（含 S1 或显式 S2 会话的技能健康行）映射为带稳定 `itemId`、`review` 命令与 `trace`/`recurrence` 入口的可审阅改进项；`usage --json` 汇总行、`improve --json` 建议与 `corrections --json` 候选/规则/`ignoredItems` 复用同一 `itemId`。该映射仅在本地只读运行：不自动改知识、不生成提案、不自动合入、不改变召回排序，也不复制原始会话、引用、正文或拒绝理由；`recall --json` 的 `details.feedback.recorded` 仍为 `null`（预留字段）。隔离端到端测试见 `packages/cli/test/feedback-loop.mjs`（维护者隔离测试，不是真实宿主 E2E 或效果证明），命令示例见[首次使用闭环指南](docs/guides/first-value.zh-CN.md)。

### 知识治理与审计

```bash
nebis knowledge --days 30 --json   # 知识版本、常见问题与治理建议
nebis audit                        # 检查超过 T+7 窗口无读取记录或强制合入的条目
```

- 使用 `nebis knowledge inspect` 与 `nebis knowledge govern`（支持 `--action`/`--id`/`--reason` 参数或 JSON stdin；先预览，再用 `reviewToken` + `--write` 确认）修订、合并、降权、暂停、恢复或归档过期/衰减知识版本。
- **重复/冲突/过期统一维护建议**：`nebis knowledge --json` 的 `governance.items[]` 给出重复（按 `claimKey` 归一，近似重复复用召回相似度阈值）、冲突与过期建议；可合并的记忆重复带可直接预览的 `nextCommand`（近似重复使用 `--text="<merged-body>"` 模板），多目标冲突逐条给出 `commands[]`，被暂停/降权或仅涉及技能的重复保持 `inspect` 只读复核。可合并重复同时以 `action: "merge-duplicate"` 进入 `priority`/`today`（`priority` 仍最多 3 条），`knowledge` 文本列出重复/冲突/过期建议与命令。不会自动修改知识：预览返回 `reviewToken`，`--write` 必须携带，动作记录在 `governance.history` / `audit.governance.memory`；`conflicts`/`stale` 输出结构不变。
- 运行 `nebis audit --rollback [--reason <原因>]` 可显式回滚过期条目（可选附加审计原因）。
- 将 nebis 嵌入团队级 AI Coding Platform 作为 Knowledge Governance 子系统（Git+CI 门禁、MCP/宿主分发与数据消费契约）见 [AI Coding Platform 集成契约 v1](docs/platform-integration.zh-CN.md)。
- 历史评测/BI 命令（`eval` 分组、`reflection-usage` 与 `@nebis/ledger`）已按 [RFC-0002](docs/rfc-0002-long-term-positioning-and-slimming.zh-CN.md) 归档移除。

## 采用路径

有三条采用路径；按你的处境选择即可。它们共用同一个本地存储、同一套闸门与同一条审计轨迹，也可以组合使用：

| 路径 | 适合谁 / 何时用 | 从这里开始 | 用到的能力 |
|---|---|---|---|
| **个人** | 一个人为项目或 `~/.nebis` 维护本地规则/SOP；不需要先接宿主 | [场景 1](docs/product/problem-scenarios.zh-CN.md) · [首次使用闭环指南](docs/guides/first-value.zh-CN.md) | `init`、`add`/`import`、`today`、`proposal`、`export`、`recall`；`--scope project` 或 `user` |
| **团队** | 小团队用 Git 仓库共享只读技能/知识并跑离线 CI 校验 | [场景 4](docs/product/problem-scenarios.zh-CN.md) · [团队 Git 仓库契约](docs/team-git-repo.zh-CN.md) | `NEBIS_TEAM_DIR`、`nebis-team.json`、`remote team validate`/`policy-hash`、`publish`/`pull`、外部 provider |
| **多 Agent** | 一个人或小团队在 Claude Code、Codex CLI、opencode 或 MCP 宿主间复用同一份知识 | [场景 3](docs/product/problem-scenarios.zh-CN.md) · [宿主支持等级](#宿主支持等级) | `setup` / `adapters --apply`、`export --write`、`doctor`、`recall`；各宿主的信任步骤 |

这些路径不提供托管 SaaS 控制面、账号/RBAC、云端同步、自动知识生成或运行时沙箱。团队模式对宿主存储只读：`--scope team` 写入一律拒绝，`nebis-team.json` 的 `policy` 会覆盖本机安全与发布开关。每个场景的适用/不适用见[问题场景与采用路径](docs/product/problem-scenarios.zh-CN.md)。

在任一采用路径内，按团队习惯选择提案审阅严格度（无需额外配置模式）：

| 实践方式 | 常用命令 | 行为 |
|---|---|---|
| 仅观察 | `nebis status`、`nebis gaps` | 采集记录并识别重复问题 |
| 逐条审阅 | `nebis proposal show <id>`、`accept`/`reject` | 逐份核对后决定是否合入 |
| 批量确认 | `nebis proposal accept --all` | 交互确认一次，逐项过闸门并导出 |

`AUTO_MERGE_MEMORY_ADD`（默认 `false`，安全优先）显式开启为 `true` 后，会在 `reflect --done` 时自动合入低风险、声明且推导置信度至少为 `medium`、证据来自互不重复的已观测 `native-hook`/`plugin` 会话的新增记忆，并在无冲突且仅涉及 `nebis-memory` 时自动导出；默认保持全人工审阅。提案本身不得修改 `config.json`。

`nebis recall -- "关键词"` 还可传 `--path <files>`（逗号分隔路径）按记忆/技能声明的 `applicability` 过滤并加权；`nebis status --json` 的每个作用域输出 `channels.capture` / `channels.recall` 指标；`nebis ui --json` 的 `governance` 块汇总团队策略状态、双通道健康度与 `ineffectiveSkills` 建议。负反馈不会静默改变召回排序，需要显式 `knowledge govern --action demote|pause`（带 `reviewToken`）才生效。

## 宿主支持等级

| 支持等级 | 含义 |
|---|---|
| **正式承诺** | 首批稳定试点宿主，已记录真实宿主“触发 → 采集 → 处理 → 返回结果”证据。 |
| **已验证辅助** | 有历史验证记录，但不属于首批稳定试点承诺。 |
| **预览（仅配置生成）** | 可依据厂商文档生成配置，但尚未在真实宿主中运行验证。 |
| **未验证** | 仅用于发现列表，本地未验证运行行为与配置结构。 |

首批稳定试点宿主：**Claude Code、Codex CLI、opencode**。

### 能力层级

能力层级（`H0`/`H0*`/`H1`，JSON 同时保留旧 `tier` 别名 `T0`/`T0*`/`T1`）只描述宿主能做什么，与闸门/证据档位 `T0–T3` 及支持等级分开，且不代表已验证或正式承诺：

- `H0`：完整钩子，含可在轮次结束阻塞或续跑的钩子（Claude Code、Codex CLI）。
- `H0*`：按轮次触发钩子，但没有 `SessionEnd`（ZCode）。
- `H1`：无原生轮次结束钩子；通过插件或 MCP 采集（opencode、DeepSeek Harness、WorkBuddy 桌面端）。

预览与未验证宿主的能力层级显示 `—`；即使厂商文档描述了 hooks，预览宿主仍保持**预览（仅配置生成）**。夹具测试与配置生成都不构成真实宿主证据。

| 工具 | 支持等级 | 能力层级 | 说明 |
|---|---|---|---|
| Claude Code | **正式承诺** | **H0** | 完整钩子；`Stop` 退出码 `2` 可续跑 |
| Codex CLI | **正式承诺** | **H0** | 完整钩子；`decision:"block"` 可续跑；首次使用需在 `/hooks` 授信 |
| opencode | **正式承诺** | **H1** | 无轮次结束阻塞钩子；通过插件订阅执行事件 / `session.idle`（2.x 仅记录轮次） |
| ZCode | 已验证辅助 | **H0\*** | 仅按轮次触发钩子；无 `SessionEnd` |
| DeepSeek Harness | 已验证辅助 | **H1** | 无 hooks 文件；通过 Cordis 插件监听 `session/event`（`turn/end`） |
| WorkBuddy 桌面端 | 已验证辅助 | **H1** | MCP-only（`recall` / `capture` / `list_assets`）；无公开 hooks，模型主动 `capture` 记为 `source: "agent"` |

### 实际验证状态

`·` 表示本地未实测，不代表不可用。验证状态由 `packages/cli/src/adapters.ts`（数据源 `adapters-catalog.ts`）维护并由测试校验：

| 工具 | 结构 | 运行时 | 事件 | 端到端 | 验证环境 |
|---|:--:|:--:|:--:|:--:|---|
| Claude Code | ✓ | ✓ | ✓ | ✓ | 2.1.358（2026-12-27）—— 真实 `claude -p` + 回环模型桩；召回注入 + SessionEnd 记录 |
| Codex CLI | ✓ | ✓ | ✓ | ✓ | 0.179.0（2026-12-27）—— `/hooks` 授信后的 `codex exec` + 回环桩；召回 + 原生钩子记录 |
| ZCode | ✓ | ✓ | · | · | 0.18.0（2026-12-21）—— `zcode -p` Stop 载荷；4.2.0 桌面端回环测试（历史辅助证据） |
| opencode | ✓ | ✓ | ✓ | ✓ | 2.6.4（2026-12-27）—— `opencode run` 无头模式 + 回环桩；插件端到端写入记录 |
| DeepSeek Harness | ✓ | ✓ | ✓ | ✓ | 0.4.0-rc.1（2026-12-29）—— Cordis 插件（`@nebis/dsh@0.6.6` + `@nebis/cli@0.6.9`）实测 `agent/pre-step` `autoRecall` 注入与 `turn/end` 采集（已验证辅助） |
| WorkBuddy 桌面端 | ✓ | ✓ | ✓ | ✓ | 5.13.2（2026-12-21）—— 配置被识别、3/3 工具启用、真实 capture 记录、接受后导出上架技能并在下一任务召回命中（历史辅助证据） |

正式承诺宿主的真实宿主版本、日期、命令与脱敏证据记录在 [docs/testing/product-validation.zh-CN.md](docs/testing/product-validation.zh-CN.md)。同一批正式承诺宿主的跨 Agent 复用证据（同一本地 store 在 Claude Code、Codex CLI、opencode 间迁移/导出并一致召回，含 opencode 2.x 仅手动召回的能力边界）记录在 [docs/testing/cross-agent-reuse-validation.zh-CN.md](docs/testing/cross-agent-reuse-validation.zh-CN.md)。`e2e-hosts.mjs`、`e2e-host-consistency.mjs`、`adapter-contracts.mjs` 与 `packages/cli/test/cross-agent-reuse.mjs` 等夹具测试使用模拟宿主载荷，**不是**真实宿主 E2E 证据。可用 `node scripts/verify-host-e2e.mjs <host> --json` 与 `node scripts/verify-cross-agent-reuse.mjs all --json` 重新执行可选验证。

精确版本与日期只对当次观测有效，不代表未测试版本自动成立；详见[版本兼容矩阵](#版本兼容矩阵)与[已知局限](docs/product/known-limitations.zh-CN.md)。

## 版本兼容矩阵

集中的[版本兼容矩阵](docs/testing/version-compatibility.zh-CN.md)覆盖各包版本、宿主组合与 Node.js 基线，并由 `packages/cli/test/version-compatibility.mjs` 对照 `package.json`、`package-lock.json` 与适配器元数据自动校验：

- **核心绑定（lockstep）**：`@nebis/cli` 与 `@nebis/nebis` 保持同一精确版本（`0.7.0-beta.1`）；`@nebis/nebis` 精确依赖该版本的 `@nebis/cli`。
- **外围独立 SemVer**：`@nebis/skill`、`@nebis/dsh`、`@nebis/opencode`、`@nebis/registry` 与 `@nebis/provider-gbrain` 独立发布；版本号与 CLI 不同属于正常，不是不匹配。
- **Node.js**：全部工作区包声明 `>=20`；CI 测试 Node `20` 与 `22`，发布任务使用 Node `24`。Node `<20` 明确不支持。
- **正式支持宿主组合**：Claude Code `2.1.358`、Codex CLI `0.179.0`、opencode `2.6.4`，均于 `2026-12-27` 使用本地回环模型桩对当前源码完成验证。这些精确版本是已验证记录，不代表未测试版本自动成立；预览与已验证辅助宿主仍按[宿主验证记录](docs/testing/product-validation.zh-CN.md)标注。

## 知识层级

技能与记忆按优先级读取：**项目**（`<repo>/.nebis`）> **团队**（`TEAM_DIR` / `NEBIS_TEAM_DIR`，只读）> **个人**（`~/.nebis`，`user` 作用域）> **内置**。`nebis skills` 会标出被遮蔽的副本；`nebis export --write` 会链接生效版本并生成 `nebis-memory`（`tier: domain` / `case` 技能另生成按需索引 `nebis-index`）。

团队目录包含 `nebis-team.json` 与 `skills/<name>/SKILL.md`（详见 [references/team-provider.md](packages/skill/skills/nebis/references/team-provider.md) 与 [@nebis/registry](packages/registry/README.zh-CN.md)）。所有写入命令一律拒绝 `--scope team`。

各采用路径用哪一层：个人项目通常用 `project`（跨项目规则放 `user`）；团队额外挂载只读的 `team` 目录；多 Agent 共用同一个 `project`/`user` 存储，并由 `export --write` 把生效副本链接到各宿主。`nebis skills` 会标出被遮蔽的副本。团队源只读，`--scope team` 写入一律拒绝，团队模式下 `policy` 覆盖本机配置。见[问题场景](docs/product/problem-scenarios.zh-CN.md) 场景 3–4 与[团队 Git 仓库契约](docs/team-git-repo.zh-CN.md)。

### 发布到托管团队知识库

`nebis publish` 通过已配置的**远端 provider** 发布已合入条目，并通过回查嵌入的提案 ID 与摘要确认写入成功，而不轻信 provider 的退出码：

- 仅 `merged/` 状态条目可发布；发布技能还要打开 `PUBLISH_ALLOW_SKILLS=true`，并保留一份还在保留期内的回放记录。
- 个人作用域的记忆主张在 `publish all` 时要求有来源项目（且不能包含本机路径）；对人工审阅过的跨项目或非 Git 个人经验，可通过单条显式 `nebis publish <id> --scope user --write --force` 以 `project: global` 发布并记入覆盖审计（本机路径等其余策略栅栏仍不可越过）。
- 先用 `nebis publish plan` 或 `nebis publish <id>` 预览，加 `--write` 执行；用 `nebis pull` 回读团队库内容。

内核**没有内置远端后端**：把 `NEBIS_REMOTE_PROVIDER`（环境变量）或 `REMOTE_PROVIDER`（配置）指向任意实现 `remote-provider/v1` stdin/stdout JSON 协议的可执行文件即可（[协议](packages/skill/skills/nebis/references/team-provider.md)）。两者都未设置时，`nebis remote provider list` 为空，`nebis pull` / `nebis publish all --write` / `nebis publish <id> --write` / `nebis remote provider doctor` 会提示“未配置远端 provider”。

团队 Git 仓库即共享知识库。将 `NEBIS_TEAM_DIR` / `NEBIS_REMOTE_DIR` 指向仓库根目录；当存在 `nebis-team.json` 时，团队模式用清单中的 `policy` 覆盖本机 `.nebis/config.json`，目录 provider 自动写入 `<repo>/assets/`，并可通过 `nebis remote team policy-hash` 与 `nebis remote team validate` 在 CI 中离线校验。完整清单、发布流程与 fail-closed 规则见[通用团队 Git 仓库契约](docs/team-git-repo.zh-CN.md)。

原内置的 gbrain 包装脚本（`gbrain-put-smart` / `gbrain-query-smart`）已迁出为独立包 [@nebis/provider-gbrain](packages/provider-gbrain/README.zh-CN.md)，配置方式与其他 provider 相同：

```bash
npm install -g @nebis/provider-gbrain
export NEBIS_REMOTE_PROVIDER="$(command -v nebis-provider-gbrain)"
nebis remote provider doctor
```

### 配置

优先级：`builtin/defaults.json` < `~/.nebis/config.json` < `<repo>/.nebis/config.json`。

| 配置键 | 默认值 / 作用 |
|---|---|
| `N_TASKS` | `5` —— 窗口内触发批次所需的独立会话数（需含 S1/S2） |
| `MIN_CONFIDENCE` | 低于该声明置信度的提案升为高风险 |
| `SIGMA_MULTIPLIER` | 仅旧卡使用的 `number` 回放阈值（仅当 run 记录了 `REPLAY_ALLOW_LEGACY_EVALUATOR`；新 run 使用 `REPLAY_ALPHA` 下的 Welch t） |
| `MAX_PROPOSALS_PER_BATCH` | 每个作用域的待审提案上限（默认 `3`） |
| `MAX_SKILLS`、`SKILL_DESC_BUDGET_PCT`、`BUDGET_RATIO`、`CONTEXT_TOKENS` | 技能数量与上下文预算上限（`CONTEXT_TOKENS` 默认 `200000`） |
| `AUTO_MERGE_MEMORY_ADD`、`AUTO_MERGE_ROLLBACK_DAYS` | 自动合入开关（默认 `false`，按需开启 `true`）与 T+7 审计窗口（`7` 天） |
| `KNOWLEDGE_EXPIRY_WINDOW_DAYS` | `7` —— 即将过期预警窗口（`1`–`365` 天），在 `knowledge` 与 `today` 中标出 `expiring-soon` 记忆 |
| `DAILY_BATCH`、`WEEKLY_REPLAY` | `nebis schedule` 输出的计划时间 |
| `QUEUE_RETENTION_DAYS`、`VERSION_RETENTION`、`REPLAY_RETENTION_DAYS`、`BATCH_RETENTION_DAYS`、`REPORT_RETENTION_DAYS`、`USAGE_RETENTION_DAYS` | 各类历史保留策略（队列/回放 `90` 天、版本 `50` 份、用量 `180` 天） |
| `REPLAY_MAX_RUN_AGE_DAYS` | 可选的 Replay 新鲜度上限（默认 `0` = 关闭）。设为正数时，超过该天数的 run 即使尚未被 GC 清理，也会在闸门被拒绝（`replay-run-stale`，需重跑或 `--force`）。 |
| `RECALL_LIMIT`、`RECALL_MAX_BYTES`、`RECALL_MAX_TOKENS`、`RECALL_SESSION_BYTES`、`RECALL_MIN_SCORE` | 自动召回上限（每次 `3` 条、`1024` 字节、`320` Token、24h 会话上限 `2048` 字节、最低分 `2`） |
| `RECALL_MANDATORY_MAX_ITEMS`、`RECALL_MANDATORY_MAX_BYTES`、`RECALL_MANDATORY_MAX_TOKENS` | 团队强制策略（Mandatory Skill）独立硬上限（`5` 条、`2048` 字节、`512` Token） |
| `RECALL_SOURCES`、`RECALL_SEMANTIC_GROUPS`、`RECALL_TASK_TYPE`、`RECALL_TASK_BUDGETS` | 额外召回来源、本地同义词与分任务类型预算 |
| `RECALL_STACK_TAGS` | 可选。写上本项目在用的技术栈（最多 16 个小写短名，如 `["react", "typescript"]`）。候选如果只标了别的技术栈，就不会被召回：记忆用 `stack:java` 这类标签，技能用 frontmatter 的 `stack`。没标技术栈的通用知识照常召回。 |
| `SKILL_VERIFICATION` | 改技能时默认怎么验：`"before-after"`（默认）只要一对不一样的 `beforeAfter` 前后例子；`"replay"` 要求用 `nebis replay run` 跑出实测结果。 |
| `SECURITY_PRESET` | 安全策略基线：`"balanced"`（默认）、`"strict"` 或 `"permissive"`；团队策略只能单调收紧，`nebis init --preset` 可写入。 |
| `REVOCATION_MAX_AGE_HOURS` | 离线撤销新鲜度闸门：`0` 关闭（默认）；正整数（≤ `87600`）时，若团队清单 `publishedAt` 或最新撤销锚点超过该小时数，则以 `revocation-stale` 阻断准入（退出码 `3`）。团队 `policy.skills.revocationMaxAgeHours` 只能单调收紧。 |
| `SKILL_VERIFICATION_RULES` | 可选，最多 32 条，用来给某些技能单独加严。按 `namePrefix`（技能名前缀）、`category`（分类）或 `tag`（标签）匹配，命中第一条就按它的 `require` 验；同一条规则里写多个条件要同时满足；都没命中就用 `SKILL_VERIFICATION`。 |
| `REPLAY_REQUIRE_ISOLATION`、`REPLAY_REQUIRE_IMAGE_DIGEST`、`REPLAY_PROJECT_MOUNT` | 团队/CI 的隔离要求（前两项默认关闭；`REPLAY_PROJECT_MOUNT` 默认 `null`，可选 `"ro"` / `"snapshot"` / `"rw"`）。打开 `REPLAY_REQUIRE_ISOLATION` 后，解析为本地 shell 的任务会在执行任何命令前被拒绝；Docker 回放只能断网运行，默认只读挂载项目目录（要写构建产物就用 `"snapshot"` 临时副本，每个样本都会重建干净副本，跑完删除），禁止 `"rw"`，并在超时时强制清理残留容器。再把 `REPLAY_REQUIRE_IMAGE_DIGEST` 打开，还要求镜像固定到 `@sha256` 摘要；它只在隔离开启时生效。任务卡还支持声明 `contract`（`fixturePaths`、`evaluatorPath`、`evaluatorVersion`、`assertions`、`minAssertions`、`rejectEmptyAssertions`、`receipt`、`evaluatorDigest`、`inputDigest`、`mode`、`executionScope`），在 `replay run` 与 `accept` 之间锁定测试夹具/评估脚本输入并要求断言回执。L2 还要求独立且由内核直接执行的评估器：必须声明 `evaluatorPath` 且内核直接启动经摘要校验的评估器快照（没有 `evaluatorPath` 的命令自报回执按 `replay-evaluator-self-reported` 拒绝）；`mode` 可显式声明 `independent` / `self-reported` / `legacy`（未知键拒绝），`executionScope` 为 `both`（默认）或 `candidate-only`。 |
| `REPLAY_ALLOW_LEGACY_EVALUATOR`、`REPLAY_SAMPLE_ISOLATION`、`REPLAY_MIN_PASS_DELTA`、`REPLAY_ALPHA`、`REPLAY_ORDER_SEED` | Replay Evaluator Contract/统计配置。`REPLAY_ALLOW_LEGACY_EVALUATOR`（`false`）允许无断言/回执的旧卡保留旧 L2 行为，并在 run 记录 `evaluator.legacyAllowed`；`REPLAY_SAMPLE_ISOLATION`（`false`）让每个本地样本在独立工作区副本中运行，否则共享工作区被改写会记 `replay-state-contaminated`；`REPLAY_MIN_PASS_DELTA`（`null`）为 exit/binary 卡预注册最小通过率差；`REPLAY_ALPHA`（`0.05`，校验 `> 0` 且 `≤ 0.05`）是记录在 run 上的单侧显著性水平；`REPLAY_ORDER_SEED`（`null`）为平衡样本顺序设种子（卡片 `order_seed` 优先）。由本内核写入的 run 按它记录的参数（`alpha`、`minPassDelta`、legacy `sigmaMultiplier`）判定，不受之后修改配置影响；缺少这些字段的更早 run 的 legacy 规则回退到当前配置。 |
| `REMOTE_PROVIDER` | 可选外部可执行脚本（或 `NEBIS_REMOTE_PROVIDER` 环境变量），通过 stdin/stdout JSON 接管远端发布/拉取；未设置即没有远端 provider（无内置回退） |
| `NEBIS_ADAPTER_PATHS` | 宿主声明的适配器发现根目录（按平台路径分隔符 `path.delimiter` 分隔的 `node_modules` 路径：POSIX 为 `:`，Windows 为 `;`；DSH 插件会传入自身 profile 的 `node_modules`）；`NEBIS_ADAPTERS` 仍是优先级更高的显式覆盖 |
| `NEBIS_HOST` | 未传 `--host` 时 `nebis` / `nebis-mcp` 使用的默认 MCP 宿主标识（默认 `mcp`；`workbuddy` 会把 `capture.tool` 记为 `workbuddy` 并使用用户作用域） |
| `NEBIS_SCOPE` | 未传 `--scope` 时的默认 MCP 存储作用域（`project` 或 `user`）；显式参数优先，WorkBuddy 兜底为 `user` |

适配器元数据来自 `adapters.ts` 与发现的 `nebis-adapter.json` 清单。清单可声明 `capabilities`、`protectedPaths`、`exportTargets: { project, user }`（只能是项目根目录 / home 之下的相对路径段；含 `..`、绝对路径或段内分隔符的目标会被忽略）与 `translator`（`claude`、`zcode` 或 `generic`；缺失或未知值按 `generic`）。

## 内核保证什么

- **离线且克制**：不联网、不调用模型、不启动常驻进程、不保存凭据（源码中唯一 URL 是 `schedule --emit launchd` 输出的 Apple plist DTD 头）。
- **默认只读预览**：`setup`、`adapters --apply`、`export`、`promote`、`gc`、`publish`、`knowledge govern` 未加 `--write` 前均只预览不落盘。
- **安全写入与备份**：无 `postinstall` 脚本；改写宿主配置前先保留 `.bak` 备份并原子替换；所有状态均存放在加锁的普通 JSON/JSONL 文件中。

## 哪些内容不可信

所有外部输入一律视作不可信，并按其可能造成的影响分别约束：

| 输入来源 | 处理方式 | 原因 |
|---|---|---|
| 钩子载荷 / `record` 标准输入 | 校验结构后提取信号 | 宿主转录与工具输出可能包含任意文本 |
| `transcript_path` | 仅从尾部读取最多 32 MiB | 避免超大转录文件阻塞读取 |
| 信号名、`refs`、`tool`、`outcome` | 归一化时折叠为单行并截断长度 | 保证队列摘要为单行结构 |
| 记录 `source` | 由内核判定（`native-hook` 对 `plugin`/`agent`） | 防止调用方伪造原生钩子来源 |
| 主张正文与 `evidence[]` | 提案主张限 300 字符、`evidence[]` 限 20 条（会话 ID ≤ 128）；渲染记忆超 500 字符以 `…` 截断 | 限制体量并核验引用的会话确实出现在队列中 |
| 文件名与报错信息 | 写入时校验格式；文本输出时折叠为单行 | 防止在终端列表中注入伪造条目 |
| `memory.jsonl` 与技能正文 | 一律视作数据，而非指令 | 防止已存储内容反过来覆盖规则 |

- **JSON 输出不折叠**：`--json` 保留真实路径、原文和错误文本，便于脚本打开对应文件。
- **折叠不是转义**：单行折叠只防终端列表伪造，不等于可直接拼入 shell 命令。

内核唯一会执行人工命令的地方是 `nebis replay run <task>`（执行 `replay/tasks/` 中任务卡的 `baseline.cmd` / `candidate.cmd`），运行前务必先审查任务卡和脚本内容。

## 闸门证明了什么，又没有证明什么

- **已证明**：引用的会话和信号确实存在于保留队列中（`evidence-not-observed` / `evidence-unverifiable`），可选的 `observationId` 会精确核验单条保留观测（`evidence-observation-*`）；技能改动有它应得的那种验证：默认是一对有效的前后对比（**L1** 结构材料），配置要求回放时是与 `sha256(patch.after)` 对得上的 `nebis replay run` 实测结果（**L2** 命名任务卡上的行为验证）；人工编辑受 `baseHash` 保护（`--force` 也不可越过）；配置和风控规则不可被提案篡改（`rule-tampering`）。
- **未证明**：前后对比里的例子有没有代表性、检测脚本是否真正测对了行为、记忆主张本身是否客观正确，或离线回放通过后在真实任务中一定带来收益；L1 材料与 L2 回放都不构成 L3 效果证明。

`T0–T3` 是闸门/证据档位，不是证明等级：`T0` 无/人工、`T1` 会话证据、`T2` `beforeAfter`（L1）、`T3` replay（L2）。**T2 不是 L2，T3 不是 L3**；L3 需要记录的基线/对照评估。详见 [Replay、验证等级与 Promotion 指南](docs/guides/replay-and-promotion.zh-CN.md)。

另外，团队模式下的发布校验证明的是：托管目录的清单与技能摘要与团队策略信任密钥签发的 Ed25519 签名一致、被撤销的技能已排除、生效策略已被应用；它不证明技能本身安全，也不证明技能运行时遵守其声明的权限。在宿主提供完整工具调用轨迹之前，运行时权限符合性仍属于未观测项。

复盘时能带上 `observationId` 就带上：`nebis reflect` 会给每条失败或纠正标出这个 id，提案引用它以后，门禁核对的是“就是这一条”，不再只看整个会话里有没有出过问题。旧提案没写也照常能用。

### 离线安全控制面能力（RFC-0005）

离线内核新增 RFC-0005 控制面原语，同时保持 `@nebis/cli` 零网络、零模型调用、零常驻进程的边界：

- `nebis init --preset <strict|balanced|permissive>` 写入 `SECURITY_PRESET`；`nebis remote team validate --explain` 输出单调继承的预设基线、显式覆盖与生效策略。
- `nebis skills pin|unpin|verify|quarantine|unquarantine|ingest` 管理本地 lockfile、依赖图、能力清单、运行证据导入与原子隔离/撤销文件；`nebis skills draft-caps` 推导最小权限能力草稿；`nebis skills rollback <name> --reason <text> [--write]` 回滚到最近一份已验证 LKG 快照（每个技能保留最新 5 份）并更新 `skills.lock.json`；`nebis skills forensics <name> [--out <path>] [--write]` 导出脱敏离线取证 zip。
- `nebis skills ingest --file <path>` 支持 SARIF/advisory JSON、运行事件 JSON/JSONL、OTLP JSON GenAI/MCP Span（`resourceSpans`）以及 Claude Code / Codex transcript JSONL；transcript 事件带 `detail: "host-transcript:…"`，不冒充内核沙箱强制隔离。
- `nebis export --policy-target <claude-code|codex|openshell|mcp-gateway|ahp|opencode|codex-rules|openshell-v1|mcp-cedar|all|all-extended>` 离线编译宿主/沙箱策略文件（默认预览，`--write` 写入），`nebis report --skill-admissions --provenance` 生成离线 in-toto Statement v1 准入声明（加 `--private-key <pem> [--key-id <id>]` 附加离线 Ed25519 DSSE `provenanceEnvelope`，`--sbom` 生成 CycloneDX 1.6）。
- `nebis export --apply-host-policy` 预览或写入 Tier 1 宿主原生策略条目（既有文件备份为 `.bak`，保留未托管条目，`--uninstall` 仅移除 nebis 托管项）；`nebis ui` / `nebis-ui` 提供「安全控制面 / Control Plane」视图与两步确认的隔离/解除隔离桥接；`npm run verify:runtime-backends` 运行离线 OpenShell/Conduit 回环校验（外部二进制探测模式缺失时如实标记 `skipped`）；详见[5 分钟 CI 控制平面快速上手](docs/guides/ci-control-plane-quickstart.zh-CN.md)。
- 证据边界：在显式导入运行遥测前，`runtimeConformance` 保持 `unobserved`；外部扫描器结果（SARIF/advisory JSON）始终标注 `advisory`，Markdown 引用发现标注 `heuristic`，OTLP Span 与宿主 transcript 保持带来源标签的证据而非内核沙箱强制隔离；`@nebis/cli` 仍不发起网络请求、不调用模型、不启动常驻进程、沙箱或代理守护进程。统一 `nebis-event/v1` 事件协议（`packages/cli/src/event-protocol.ts`）把记录、`PreToolUse` 守卫事件与运行证据投影到 `raw` / `normalized` / `inferred` 层级；详见[运行时证据与控制](docs/testing/runtime-conformance.md)。

最小回放任务卡示例（`.nebis/replay/tasks/rt-check.json`）：

```json
{"id":"rt-check","target":"build-guide","input":"artifact-stdin","runs":3,"score":{"type":"exit"},
 "baseline":{"cmd":"node check.mjs","artifact":"before.md"},
 "candidate":{"cmd":"node check.mjs","artifact":"after.md"}}
```

## 风险与闸门

| 变更类型 | 风险 | 闸门处理 |
|---|---|---|
| 新增记忆 | `low` | 证据已观测即可直接 `accept`，无需 `--force` |
| 新增技能 | `low` | 默认交一对不一样的 `beforeAfter` 前后例子；配置 `SKILL_VERIFICATION: "replay"`，或命中要求回放的 `SKILL_VERIFICATION_RULES` 时，要附上与 `patch.after` 对得上的回放实测 |
| 修改记忆/技能或退役记忆 | `high` | 需人工审阅后带 `--force` 且 `baseHash` 匹配（`retire` 仅用于记忆，技能 `retire` 会被校验器拒绝） |
| `baseHash` 过期、篡改规则、超 256 KiB、双层控制 | `forbidden` | 直接拒绝；`--force` 无法越过哈希栅栏与结构规则 |

普通 SOP 继续用前后对比，只让安全和支付类技能跑回放，可以在 `.nebis/config.json` 里这样写：

```json
{
  "SKILL_VERIFICATION": "before-after",
  "SKILL_VERIFICATION_RULES": [
    { "match": { "namePrefix": "sec-" }, "require": "replay" },
    { "match": { "category": "dev", "tag": "payment" }, "require": "replay" }
  ]
}
```

第一条规则看技能名是不是以 `sec-` 开头；第二条要求分类是 `dev` 且带 `payment` 标签，两个条件要同时满足。规则从上往下匹配，哪条先命中就按哪条验。

默认的 `before-after` 只检查提案方写的两段例子存在且不同。团队或 CI 的库建议把更严格的回放规则和 Docker 隔离一起提交：

```json
{
  "REPLAY_EXECUTOR": "docker",
  "REPLAY_REQUIRE_ISOLATION": true,
  "REPLAY_REQUIRE_IMAGE_DIGEST": true
}
```

个人默认仍是 `local`；这份仓库级策略会对使用该库的所有人拒绝宿主机测量、联网、可写挂载和未固定摘要的镜像。

### 失败时的 `--json` 输出

带 `--json` 失败时，stdout 会返回 `{ "error": "...", "code": <exit>, "errorCode": "..." }`，stderr 仍保留可读提示；向后兼容的 `error` 与 `code` 不变，`errorCode` 是新增的稳定分类（如 `ERR_LEDGER_TORN`、`ERR_TX_PENDING`、`ERR_TX_CORRUPT`、`ERR_MEMORY_TORN`、`ERR_EVIDENCE_*`）；所有 JSON 输出契约由 `packages/cli/test/json-contract.mjs` 约束。

## 命令概览

完整命令列表见 [packages/cli/README.zh-CN.md](packages/cli/README.zh-CN.md)。运行 `nebis --help` 查看精简的 12 个核心命令与 3 个分组（`asset`、`remote`、`ops`），运行 `nebis --help --all` 查看全部顶层命令（含长期保留的底层机器别名 `hook`、`record`、`usage`、`reflect-submit`、`propose`）与参数。运行 `nebis-ui` 可启动可选的本机回环写回 UI 桥接服务（`127.0.0.1`）。

| 分类 | 核心命令 |
|---|---|
| 资产库与通用捕获 | `add`（`--when`、`--not-when`、`--tags`、`--aliases`、`--valid-until`、`--ttl`）、`today`（新鲜度计数与预览命令）、`ui`（`--write`、`--html`、`--examples`）、`import`（`--file`、`--draft`、`--write`）、`mcp`（`--list`、`--examples`、`--scope`、`--host`；`capture` 支持 `when`、`notWhen`、`tags`、`aliases`、`validUntil`）、`recall` |
| 安装与状态 | `init`、`setup`、`demo`、`status`、`doctor`、`adapters`、`export`（`--write`、`--pack workbuddy`） |
| 采集与复盘 | `hook`、`record`、`reflect`、`reflect-submit`、`propose`、`proposal`（`list`/`show`/`accept`/`reject`/`rollback`） |
| 资产质量与治理 | `skills`、`knowledge`、`replay`、`versions`、`gaps`、`health`、`conflicts`、`stale`、`corrections`、`improve`、`patterns`、`recurrence` |
| 运维与远端 | `usage`、`promote`、`gc`、`audit`、`report`、`trace`、`explain`、`schedule`、`provider`、`publish`、`pull`、`remote team`（`policy-hash`/`validate`） |

退出码：`0` 成功、`1` 运行错误、`2` 参数或用法错误、`3` 规则拒绝、`4` 重复或已终结提案、`5` 部分目标失败。`proposal verify` 发现摘要不一致时退出码为 `3`；`audit` 发现提案摘要不一致时以 `5` 退出（部分检查未通过）。

## 提升

回放与提升的完整走查见[场景 5](docs/product/problem-scenarios.zh-CN.md)。`nebis demo --locale zh` 在隔离临时目录跑一个 `0/3 → 3/3` 回放示例；`nebis replay --examples` 只打印起始任务卡（不写文件）；`nebis replay run <task> --allow-unsafe-local` 执行本地任务卡并记录一次运行；`nebis replay show <run>` 回读该记录。L2 现在要求**独立且由内核直接执行的 Evaluator Contract**：`contract.assertions`、`contract.evaluatorPath`（内核无 shell 直接启动经摘要校验的评估器快照）以及绑定 evaluator/输入摘要的 `nebis-evaluator-receipt/v1` 回执（没有断言、没有有效回执、没有 `evaluatorPath` 的自报回执（`replay-evaluator-self-reported`）、或候选样本的 required 断言失败的 checker 会被拒绝；声明了断言且持续输出一致回执的 checker 会被当作该契约的证据接受，即使断言本身很弱；旧卡可运行，但除非显式配置 `REPLAY_ALLOW_LEGACY_EVALUATOR`，否则不是 L2；缺少记录 `evidenceLevel`/`kernelExecuted` 的历史 run 不按独立 L2 处理，需重跑）。exit/binary 卡使用单侧 Fisher 精确检验（或预注册 `min_pass_delta`）；number/ratio 卡使用 Welch t 并记录 median/MAD/离群点；样本顺序按 `orderSeed` 平衡随机，可设 `REPLAY_SAMPLE_ISOLATION` 为每个样本复制工作区。默认 `beforeAfter` 只是 L1 结构材料，`improved` 且有契约回执的 `replay run` 才是命名任务上的 L2 行为验证（`tie`/`regressed`/不显著保持 `unverified`）；L3 效果声明需要记录的基线/对照评估，二者都不蕴含 L3。L1/L2/L3 与 T0–T3 的定义及基线对照流程见[Replay、验证等级与 Promotion 指南](docs/guides/replay-and-promotion.zh-CN.md)。

`nebis promote --projects <a,b> --write` 在不调用模型的前提下，将至少两个不同项目库中出现过的相同有效记忆提升至 `~/.nebis/`；先用 `--json` 预览 `readiness` 与 `blockers`（如 `expired-in-source`），个人作用域中曾被回滚的条目默认跳过（除非显式 `--force`）。提升是显式动作，不是自动合并。

## 保留

保留策略适用于个人与团队存储。`nebis gc --write` 按保留期清理过期队列（`QUEUE_RETENTION_DAYS`）、多余技能版本（`VERSION_RETENTION`）、旧回放记录、已关闭批次、报告及过期 `usage.jsonl`，同时保留当前记忆、技能、未关闭批次及回滚依赖的历史版本/回放，并将被清理的汇总计数写入 `stats/daily.jsonl`；`.ledger-quarantine/` 隔离归档默认保留，不会自动清理。

存储快照使用 `ops` 分组子命令：`nebis ops backup [目录]`（预览，加 `--write` 创建）与 `nebis ops restore <目录>`（预览，默认 Safe 模式加 `--write` 保留额外文件，加 `--exact --write` 将备份中不存在的额外文件移入可逆的 `.restore-quarantine/<stamp>/`），不新增顶层命令。备份目录位于存储之外，带 SHA-256 清单，不备份锁/临时文件，且不覆盖已有备份；恢复前校验清单并在恢复后自动校验 Store/Ledger/Proposal 一致性。详见[场景 6](docs/product/problem-scenarios.zh-CN.md)与[备份、恢复与误操作保护规程](docs/guides/backup-restore.zh-CN.md)。

## 审计线索

`ledger.jsonl` 采用只追加写入，记录每次状态变更（`skill:write`、`proposal:*`、`memory:*`、`batch:pruned`、`gc:queue-pruned`、`hook:dropped`、`lock:stale-recovered`、`tx:quarantined`、`ledger:tail-repaired`）。每条新记录带 `seq`、唯一 `eventId`、`prevHash` 与内容 `hash`；首次在旧账本上追加链式记录时写入 `ledger:anchor` 固定旧字节摘要。`nebis doctor` 会报告 `ledgerIntegrity` 缺陷，`nebis report --skill-admissions` 在链校验失败时拒绝生成（退出码 `3`），直接篡改或删除本地 JSON 行不再显示为正常审计。

审计轨迹由所有采用路径共享：团队导出还会记录 `skill:admission` 事件，`nebis report --skill-admissions` 可生成离线审计报告；哈希链校验失败时 fail-closed（退出码 `3`）。`nebis audit` 列出超过 T+7 未使用或强制合入的条目，`nebis audit --rollback` 显式撤销它们；哈希链是本地防篡改证据，不是远端公证。见[场景 6](docs/product/problem-scenarios.zh-CN.md)。

## 可观测性与漏斗报告

- `nebis doctor` 与 `nebis status` 会显示 `hook:dropped` 记录，防止因锁超时或配置错误丢轮次却被误判为空闲仓库。
- `nebis report` 以端到端漏斗（采集 → 复盘 → 闸门 → 消费）呈现运行情况并按 `expected`、`defect`、`policy` 归类拒绝原因；`nebis report --skill-admissions` 从 `ledger.jsonl` 追加离线 `skillAdmissions` 区块（`--json` / `--write` 自包含 HTML）；`nebis trace <id|skill|session>` 可追踪单个对象的完整链路。

## 并发与文件损坏处理

读写路径通过 `.nebis/.lock` 加锁（`hook` 使用 `timeoutMs: 0` 直接跳过，避免阻塞宿主轮次），并以临时文件加原子重命名落盘。锁文件写入 `{ pid, 时间戳 }`；持有者已退出或陈旧锁被回收时会使用 `.steal` 串行化并在 `ledger.jsonl` 记录 `lock:stale-recovered`。未完成的事务日志（`.tx/active.json`）会阻断持久化写命令，直到 `proposal` 自动恢复或 `nebis doctor --recover-tx --write` 处理：doctor 会先对 VALID committed 日志前滚、对 VALID prepared 日志回滚（prepared memory accept 会撤销未提交行）再清理；只有 CORRUPT/INVALID/UNKNOWN 或显式 `--abandon` 才归档放弃（可能残留半状态）。`nebis init` 与 `nebis doctor` 会检测末尾残缺的 `ledger.jsonl` 而不静默修复，并提示运行 `nebis doctor --repair-ledger --write`。账本哈希链损坏、完整非法 JSON 行或残行会使追加 fail-closed，并返回稳定的 `ERR_LEDGER_TORN`/`ERR_LEDGER_CORRUPT`/`ERR_LEDGER_CHAIN`/`ERR_LEDGER_LOCK`/`ERR_LEDGER_IO`；`doctor --strict` 在 Store↔Ledger 对账漂移时以非零退出。

| 文件 | 损坏或格式异常时的处理 |
|---|---|
| `queue/*.jsonl`、`usage.jsonl`、`stats/daily.jsonl`、`replay/*` | 跳过无法解析的行或文件并在警告中列出 |
| `memory.jsonl` | 只读命令保留可解析行；`export --write` 拒绝生成（`exit 3`） |
| `ledger.jsonl`、`proposals/*` | 保留可读条目；末尾无换行的残行可读但阻断追加；`nebis doctor --repair-ledger --write` 在账本追加锁内先归档并 fsync 再截断，并记录 `ledger:tail-repaired`（`.ledger-quarantine/repair-pending.json` 标记让被中断的修复在下次运行补写审计行）；`gc` 暂停清理以保护回滚依据。隔离归档默认保留，`doctor` 与 `gc` 不会自动清理，仅在审计审阅后手动删除。`--exact` 恢复产生的 `.restore-quarantine/` 同样保留并已加入 Store `.gitignore` |
| `counter.json`、`batch.json`、`config.json` | `config.json` 回退默认值；`counter`/`batch` 在 `record` 时自愈，在 `status`/`reflect` 时报错拒绝 |
| `SKILL.md`（冲突 / 超 256 KiB / 坏 frontmatter） | 由 `doctor` 标出并被 `export --write` 跳过 |

### 规模与记忆索引暂缓

`memory.jsonl` 有意保持扁平追加文件、不引入派生索引：召回直接解析记忆行并在内存中过滤已退役条目，且不读取 `ledger.jsonl`（大账本不得增加召回成本）。`packages/cli/test/perf-recall.mjs` 固定两个离线规模上限：5,000 行记忆（3,000 条有效）配 20,000 行账本，预算 2,500 ms；20,000 行记忆（12,000 条有效）配 80,000 行账本，预算 6,000 ms，并约束两档之间 8× 增长阈值（下限 3,000 ms）；参考夹具上单次 CLI 召回约 0.3–0.35 s 与 0.5–0.75 s。派生索引暂缓引入：仅当真实存储超过 20k 有效行夹具、普通 CI 硬件上召回扫描 p95 超过预算，或召回热路径开始读取账本/历史时再评估；届时仍以 `memory.jsonl` 为唯一事实源并原子重建索引。

## 已知局限

集中清单见 [docs/product/known-limitations.zh-CN.md](docs/product/known-limitations.zh-CN.md)。关键边界：静态发现是启发式的（不是运行时权限符合性证明，也不是通用 prompt-injection 检测），Windows 路径/联接行为由 GitHub Actions CI（`windows-latest`）中的 `windows-e2e` 任务覆盖 `SPEC-29`~`SPEC-37` 与 Windows 路径回环而非本地实体 Windows 机器，容器回放与真实宿主检查存在下文所述限制，且用户反馈不会静默改变召回排序。

- **召回质量是离线且有边界的**：相关性、适用性、冲突/重复/过期/暂停提示与排序只使用本地词面/BM25/别名/概念信号和确定性合成夹具；`npm run eval:gate` 校验召回与效果压力集底线，但这些指标不证明真实宿主行为、真实用户价值或 L3 效果。召回不会写入反馈，也不会自动修复重复/冲突；治理与生命周期动作仍需显式确认。已记录指标见 [Recall 质量与离线回归记录](docs/testing/recall-quality.zh-CN.md)。
- **场景指南为维护者复现，尚未经真实用户试用**：[问题场景与采用路径](docs/product/problem-scenarios.zh-CN.md)、[产品场景验证标准](docs/product/scenario-validation.md) 与[首次使用闭环指南](docs/guides/first-value.zh-CN.md) 的命令在隔离临时目录中复现；真实用户对命令可复制性、首次耗时与概念负担的试用反馈尚未收集（未验证）。维护者隔离复现与 `npm run verify:scenarios -- --json`（`isolated-cli-e2e`）不等于真实用户验证、真实宿主 E2E 或 L3 效果证明。按症状排障见[故障排查与恢复总手册](docs/operations/troubleshooting.md)；运行时控制与 `nebis-event/v1` 证据边界见[运行时证据与控制](docs/testing/runtime-conformance.md)。
- **自动合入边界**：`AUTO_MERGE_MEMORY_ADD` 默认关闭（`false`），所有提案默认保留待人工审阅；显式设为 `true` 时，`reflect --done` 会自动合入低风险、声明且内核推导置信度至少为 `medium`、证据来自互不重复的已观测 `native-hook`/`plugin` 会话的新增记忆，并在无冲突且仅涉及 `nebis-memory` 时自动导出（技能、修改、退役一律不自动合入）。包含凭据或试图覆盖团队强制策略技能的提案会定级为 `critical`，永不自动合入且不可使用 `--force` 绕过。团队模式下 `nebis-team.json` 的 `policy` 强制覆盖本机 `config.json` 同名安全与发布开关（本地配置不能放宽或关闭团队约束），并支持下发 `policy.skills.verificationRules`、`requireDigest`、离线 Ed25519 `requireSignature`（`nebis-registry keygen`、`sign`、`verify`；内核重算清单发布摘要且仅信任 `policy.skills.trustedPublicKeys`，不读取本机环境变量公钥），以及 `staticFindings: "block"` 将启发式 `bypass-phrase` / `second-control-layer` 告警升级为阻断（`secret` / `local-path` 维持既有硬红线）。静态结果均标注 `heuristic`，`runtimeConformance` 在显式导入运行遥测前保持 `unobserved`；这些结论只覆盖 C1–C3 发布完整性、策略准入与内容诊断，不宣称运行时权限符合性或通用 prompt-injection 检测。多文件 `proposal accept` 通过 `.tx/active.json` 事务日志保障崩溃恢复。
- **闸门只验证来源与过程，不保证事实正确**：默认的前后对比只是人写的例子，并没有被执行过；回放要求独立且由内核直接执行的 Evaluator Contract（`contract.assertions` + 由内核从经摘要校验的快照直接执行的 `evaluatorPath` + 绑定 evaluator/输入摘要的 `nebis-evaluator-receipt/v1` 回执；没有 `evaluatorPath` 的自报回执 fail closed），检查 `candidateHash`、非零退出、平衡随机顺序、工作区状态隔离和重复次数，按记录样本重算 verdict、把整条 run 的 `runDigest` 绑定到哈希链账本、用执行前后 `inputDigest` 绑定声明的 evaluator/fixture 输入，选择历史改为读取账本（删除 run 文件不会重置 attempt）；无 `runDigest` 或无断言/回执的旧 run 不再静默作为 L2。exit/binary 闸门使用单侧 Fisher 精确检验（或预注册 `min_pass_delta`），number/ratio 使用 Welch t 与稳健统计/离群点警告。契约证明断言、回执和输入绑定存在，但仍无法证明断言测对了行为、无法发现刻意保持一致的“恒成功”检查器，也无法发现语义级信息泄漏。发布签名与策略检查覆盖托管目录的完整性与准入，不覆盖运行时权限符合性或通用 prompt-injection 检测；启发式内容发现也不等于安全证明。
- **采集与归因边界**：缺少 `transcript_path` 或任务钩子时，仅配 `Stop` 的宿主会记为 `unknown`；多任务 Codex 会话缺少边界时间戳时保留会话级总量；DSH 插件仅把 `source.kind === 'user'` 视为人工纠正。
- **容器隔离与测试范围**：回放默认只把白名单里的环境变量带进容器。通过 `nebis replay run` 执行未隔离的 `local` 回放必须显式传入 `--allow-unsafe-local`；打开 `REPLAY_REQUIRE_ISOLATION` 后，即使传入该参数，解析为本地执行器的任务也会在启动任何命令前被拒绝。Docker 回放断网运行，默认只读挂载项目目录（要写东西就用 `"snapshot"` 临时副本），并固定加上 `cap-drop ALL`、`security-opt no-new-privileges`、`pids-limit 256`、`memory 1g`。`executor.args` 里的资源参数有上限（`cpus` ≤ 8、`memory` ≤ 8g、`memory-swap` ≤ 16g 且不小于 `memory`、禁止 `-1`、`pids-limit` ≤ 1024、`shm-size` ≤ 1g、`ulimit` 只允许 `nofile`/`nproc` 且不超过 65536）。能力丢弃由内核控制，`executor.args` 不能覆盖这条 `cap-drop` 基线。每个基线和候选样本都会从 Git 已跟踪文件重建一份干净快照，避免前一个样本污染后一个；未跟踪的自定义凭证文件不会被复制，`executor.snapshot.exclude` 可以再排除已跟踪文件，非 Git 目录若未用 `executor.snapshot.include` 指明要复制的文件会直接拒绝。GitHub Actions 会用真实 Docker daemon 跑正/负向集成测试（`NEBIS_TEST_DOCKER=1`）。
- **记忆与导出上限**：`nebis-memory` 最多渲染 `100` 条有效记忆且单条超过 `500` 字符截断为 `…`；`tier: domain`/`case` 技能通过 `nebis-index` 按需索引而不直接链接。
- **技能整包与账本边界**：未包含 `packageDigest` 的旧清单仍只按 `SKILL.md` 校验，直至团队固定整包摘要（可用 `requirePackageDigest` 强制）；`export --write` 在建立宿主链接前会将已核验的团队技能冻结复制到只读快照 `<store>/exports/snapshots/<packageDigest>/<skill>/`，`export --pack --write` 会把已核验字节封入归档并写出 `pack-manifest.json`（`nebis doctor --json` 同时输出 `staleExports` 检出撤销残留与 `ledgerReconciliation` 检出 Store↔Ledger 漂移）。账本哈希链可检测首次链式追加后的改动（旧记录会先锚定），它属于本地防篡改证据，不等同于远端公证服务。如需检测整链重写或截断，可配合外置保存的 Ed25519 签名 `nebis-ledger-checkpoint/v1` Checkpoint：`nebis ops ledger checkpoint create|sign|verify`（同时由包 API 导出）要求 Checkpoint 放在 Store 之外、默认要求受信公钥，并拒绝 legacy（未链式）Checkpoint。`ops restore` 会把 `ledger.jsonl` 回退到备份时点并在输出中给出 Checkpoint 提示；恢复是逐文件覆盖，不是跨文件事务。
- **已准入团队技能视图与 user scope**：`recall`/`promptContext`/MCP `recall`/`nebis skills`/`trace` 只消费共享的 admitted 团队技能视图；被 deny、static block、mandatory denied 或 revoked 的团队技能不再列出或注入（active 豁免仍生效）。继承父级技能与父级问题进入同一诊断/校验，`remote team validate` 的页面检查使用合并后的有效策略。`export`/`export --pack` 在 `skill:admission.contentDigests` 记录已准入内容摘要，技能文件在准入后发生变化时以 `team-content-changed` 拒绝。**user scope 已纳入团队准入**：团队源配置时，`export`、`export --pack`（含 `--scope user` 与默认 user-scope pack）及 user-scope 自动导出运行同一预检；同名 local/user 技能命中团队 `deniedSkills` 或 `revoked` 时以 `ERR_SKILL_ADMISSION` 拒绝（REVOCATION-001）。残余边界：与团队拒绝/撤销不同名的 user 技能仍作为个人知识导出；准入发生在写入前，不拦截已加载的宿主副本或运行中 Agent；版本化撤销 tombstone、宿主副本/摘要清理、pack 自包含清单与“下次加载/新会话生效”的撤销语义已实现并记录在已知局限中。本地 `SKILL_VERIFICATION_RULES` 只能把团队验证收紧为 `replay`，不能降级为 `before-after`。

## 在真实宿主上验证

- **Claude Code、Codex CLI、opencode**：运行 `node scripts/verify-host-e2e.mjs all --json`（或单个宿主 id）。脚本隔离 `HOME`/`USERPROFILE` 与宿主配置目录，让真实宿主调用本地回环模型桩（不调用真实模型、不使用凭据或外网），并要求“触发 → 采集 → 处理 → 返回结果”四段证据；宿主不在 `PATH` 时用 `NEBIS_CLAUDE_BIN`、`NEBIS_CODEX_BIN` 或 `NEBIS_OPENCODE_BIN` 指定可执行文件。当前版本/日期/命令证据见 [docs/testing/product-validation.zh-CN.md](docs/testing/product-validation.zh-CN.md)；夹具测试不是真实宿主证据。
- **跨 Agent 知识复用（P1-04）**：运行 `node scripts/verify-cross-agent-reuse.mjs all --json`（或单个宿主 id），把同一本地 store 迁移/导出到三个真实宿主项目，校验同版本召回、过期诱饵排除与跨项目隔离。缺少宿主二进制时如实标记 `skipped`（绝不伪造通过）；离线夹具在 `npm test` 中运行。证据见 [docs/testing/cross-agent-reuse-validation.zh-CN.md](docs/testing/cross-agent-reuse-validation.zh-CN.md)；opencode 2.x 不支持自动召回注入，按手动 CLI 召回记录。
- **Codex CLI**：`nebis adapters --apply --write --tool codex` 写入 `~/.codex/hooks.json`，需在交互界面运行 `/hooks` 手动信任（命令行无法代为授信）。
- **Windows**：目录联接（`junction`）、Shell（`cmd.exe /d /s /c`）、命令引号（`CommandLineToArgvW`）与重定向检测（`isLink`）分支已实现，并由 GitHub Actions CI（`windows-latest`）中的 `windows-e2e` 任务覆盖 `SPEC-29`~`SPEC-37` 控制面套件与 Windows 路径/联接回环；尚未在本地实体 Windows 机器上运行验证。
- **DeepSeek Harness**：已在隔离的 DSH 0.4.0-rc.1 桌面端 profile（`@nebis/dsh@0.6.6`、`@nebis/cli@0.6.9`、启用 `autoRecall: true`、本地回环模型桩）完成实测（`2026-12-29`）：`agent/pre-step` 命中并注入 3 条活跃用户记忆写入 `stats/recalls`，`session/event`（`turn/end`）写入 `tool=deepseek-harness, source=plugin`，`nebis doctor --json` 返回 `verdict=live` 且 `ledgerReconciliation` 通过（已验证辅助）。
- **ZCode**：可选的桌面真机测试（不计入 `npm test`；`node packages/cli/test/zcode-desktop.mjs /Applications/ZCode.app/Contents/Resources`）使用回环模型桩验证钩子、召回、S1/S2、复发证据、健康度与卸载流程；已验证辅助（历史证据，P0-06 未复跑）。
- **WorkBuddy 桌面端**：已在 WorkBuddy 5.13.2（macOS）实机验证：`~/.workbuddy/mcp.json` 被识别，在 MCP 服务管理首次点击「信任」后 3/3 工具启用（`recall`、`capture`、`list_assets`），真实模型 `capture(write: true)` 写入 `tool=workbuddy, source=agent` 记录；`proposal accept` 后 `export --pack workbuddy --write` 生成的两个 zip 通过「上传技能」安装（安全扫描未检出风险），下一任务成功加载 `nebis-memory` 且 `recall` 命中新记忆。已验证辅助（历史证据，P0-06 未复跑）。详见 [快速开始](docs/workbuddy-quickstart.zh-CN.md)。

精确版本与日期连同脱敏证据记录在 [docs/testing/product-validation.zh-CN.md](docs/testing/product-validation.zh-CN.md)，并汇总于[版本兼容矩阵](#版本兼容矩阵)；过往验证只对该宿主版本与日期有效。当前本机状态请重新运行验证脚本，Windows 与未测试组合仍按[已知局限](docs/product/known-limitations.zh-CN.md)标注为未验证。

### npm：作用域与七个受信任发布者

发布由 `.github/workflows/release.yml` 通过 npm **受信任发布者**（OIDC `id-token: write`，Node 24 / npm ≥ 11.5.1）完成；默认无需在仓库存放发布 token，仅当 `workflow_dispatch` 显式启用 `allow_bootstrap_token=true` 时，才可为从未发布的新包使用一次性 `NPM_TOKEN` 兜底。

## 待决问题

### B1 — 低风险改动是否应不经人工直接合入？

**现状：** 默认关闭（`AUTO_MERGE_MEMORY_ADD: false`），所有合入均需人工执行 `proposal accept`。显式设为 `true` 时，`reflect --done` 会自动合入低风险、声明且内核推导置信度至少为 `medium`（声明 `high` 仍须推导为 `high`）、证据来自互不重复的已观测 `native-hook`/`plugin` 会话的新增记忆（记为 `forced: true`），并在无冲突且仅涉及 `nebis-memory` 时自动导出。

### B2 — 是否值得内置 T+7 后台守护进程？

**现状：** 无守护进程。`nebis audit` 按需执行，或由 `nebis schedule` 输出外部每周计划任务。

### B3 — 调度器是否应内置运行？

**现状：** 内核无后台守护进程；`nebis schedule --emit cron|launchd` 仅向标准输出打印模板，不直接安装系统定时任务。

### B4 — 语义扫描应做到多严格？

**现状：** 采用两层防护：19 条绕过模式黑名单将明显绕过闸门的文本升为高风险，另有结构规则直接拒绝包含 `second-control-layer` 审阅指令的技能与记忆提案（`--force` 不可绕过）；同时所有写入入口（`add`、`import`、MCP `capture`、`propose`）与 `publish` 前均会拦截常见密钥格式。

## 包列表

工作区共包含七个包；`@nebis/cli` 与 `@nebis/nebis` 强制同版本绑定，其余外围包采用独立 SemVer（见 RFC-0002）：

| 包名 | 当前版本 | 职责 |
|---|---|---|
| `@nebis/nebis` | `0.7.0-beta.1` | 引导入口包，用于 `npx @nebis/nebis`（与 `@nebis/cli` 同版本绑定） |
| `@nebis/cli` | `0.7.0-beta.1` | 零运行时依赖的本地 CLI 内核（含 `nebis`、`nebis-mcp`、`nebis-ui`） |
| `@nebis/skill` | `0.6.9-beta.0` | 面向 Agent Skills 生态的 `nebis` 技能 |
| `@nebis/dsh` | `0.6.7-beta.0` | DeepSeek Harness Cordis 插件 |
| `@nebis/opencode` | `0.6.5-beta.0` | opencode 插件 |
| `@nebis/registry` | `0.6.7-beta.0` | 离线团队知识分发与聚合工具 |
| `@nebis/provider-gbrain` | `0.6.7-beta.0` | 外置 gbrain 远端 provider（`remote-provider/v1`），内核不导入 |

## 发布

七个包通过 CI 发布（启用 provenance 与 OIDC 受信任发布者），核心绑定组（`@nebis/cli` + `@nebis/nebis`）强制同版本，其余外围包（`@nebis/skill`、`@nebis/dsh`、`@nebis/opencode`、`@nebis/registry`、`@nebis/provider-gbrain`）支持独立 SemVer：

1. 更新目标包版本（发布内核时保持 `@nebis/nebis` 与其对 `@nebis/cli` 的精确依赖同版本）及 `package-lock.json`，离线运行 `node .github/scripts/release.mjs dry-run`。发布脚本会在打包前校验全部工作区版本、`@nebis/cli` 精确依赖、根版本与 `package-lock.json` 的 `node_modules` 链接；若 `@nebis/skill` 或 `@nebis/opencode` 有内容改动但未升版，同版本内容变化会被阻断，请在 `vX.Y.Z` 前先升版。
2. 确认每个包已在 npmjs.com 配置对应的受信任发布者（工作流 `release.yml`，如启用环境审批则为 `release`）。
3. 推送 `vX.Y.Z`（核心 + 所有尚未发布的外围包，外围包使用各自清单版本）或 `@nebis/<dir>@X.Y.Z`（单个外围包独立发布）触发 `.github/workflows/release.yml`。`vX.Y.Z` 要求 `@nebis/cli`/`@nebis/nebis` 与 tag 同版本；历史已发布的外围包仅在已发布 tarball 摘要与本地内容一致时跳过。同版本内容不同会报 `version-reused-with-changed-content` 并要求升版；缺少 `gitHead` 的历史外围包仅在内容摘要一致时跳过，否则同样要求升版。`npm publish` 带 `--ignore-scripts`。
4. 发布前工作流校验 tag 指向 `HEAD` 且提交是 `origin/main` 的祖先；`verify` 再校验 `gitHead`、tarball SHA-512 与空缓存安装。`verify` 后生成 `release-manifest.json` 并作为 `release-manifest` artifact 上传，包含 `schema`、`tag`、`ref`、`gitSha`、`generatedAt`、`workflowRun`、`coreLockstep` 以及每个目标包的 `version`、`integrity`、`gitHead`、`provenance`、`files[]`、`packageDigest` 与发布/核验 `status`，列出实际发布目标。
5. `release.yml` 使用按 ref 的 `concurrency` 且 `cancel-in-progress: false`，`publish` 使用 `environment: release`，顶层仅 `contents: read`，`id-token: write` 只授予 `publish`，不使用 `secrets: inherit`。`workflow_dispatch` 默认 `dry_run=true`；分支 dispatch 必须显式指定七个目录中的 `packages`，经 `env` 传入并校验（不拼进 shell），且只有显式 `dry_run=false` 加 `allow_untagged_publish=true` 才能发布。`DISCLOSURE_DENY` 为可选，未配置时明确报告未检查。
6. OIDC 为主，无需存储 token；仅当 `workflow_dispatch` 显式设置 `allow_bootstrap_token=true` 时，才把可选的一次性 `NPM_TOKEN`（映射为 `NPM_PUBLISH_TOKEN`）用于从未发布过的新包首次发布；仓库默认未配置 secrets。
7. 历史记录：`v0.6.3` 因发布失败没有 cli/nebis/skill 产物；`v0.6.4`/`v0.6.5` 已发布 npm 产物的 `gitHead` 不在当前 `main`，其 tag 指向重写后的提交。历史产物不重写；修复路径是发布新版本（`0.6.9+`）并由维护者执行外部 GitHub 设置：禁止移动/删除 `v*` 的 tag ruleset、`main` 分支保护，以及可选的 `release` 环境审批。`@nebis/provider-gbrain@0.6.2` 是历史上无 `gitHead`/provenance 的发布，仅按内容一致的 legacy 跳过处理。

## 开发

需要 Node.js ≥ 20。先运行 `npm ci && npm run build`；在仓库根目录运行 `node packages/cli/bin/nebis.mjs --help` 可验证构建后的 `dist/` 产物（避免全局旧版本干扰）；日常修改可跑 `npm run smoke`，跨包或公共行为修改跑 `npm test`（含构建前置）。`npm test` 还会运行拆分后的 smoke 子系统入口（`smoke-scope-team`、`smoke-contracts-cli`、`smoke-wiring`、`smoke-replay-selection`、`smoke-adapters`），通过 `npm run client:check` 校验 `packages/dsh/client.js` 与 `src/client/` 一致，并包含 `npm run bench` 性能预算（hook 队列扫描与 DSH 面板轮询）。类型检查跑 `npm run typecheck`，离线效果基准跑 `npm run eval:offline`，离线回归底线门禁跑 `npm run eval:gate`，三臂合成任务效果评价跑 `npm run eval:task-effect -- --json`（合成数据不冒充 L3），汇总质量报告跑 `npm run quality`。隔离 S1–S6 产品场景验证跑 `npm run verify:scenarios -- --json`（`nebis-scenario-validation/v1`）；修改文档或行为时保持 docs-sync/rfc-guards/host-support/version-compatibility/cross-agent-reuse/first-value/defaults-sync 守卫通过。修改 `src/client/` 后用 `npm run client:build` 重新生成浏览器包。文档索引见 [docs/README.md](docs/README.md)；历史记录在 [docs/archive/](docs/archive/README.md)。

## 许可

MIT。见 [LICENSE](./LICENSE)。
