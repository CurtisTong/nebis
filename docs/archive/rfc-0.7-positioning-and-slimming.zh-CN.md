# RFC：nebis 0.7.x 阶段定位与瘦身

> **归档文档**：本文为历史记录，不再维护；当前行为以 [当前文档索引](../README.md)、源码和测试为准。

| 字段 | 内容 |
| --- | --- |
| **文档编号** | RFC-0001 |
| **状态** | Superseded by [RFC-0002](../rfc-0002-long-term-positioning-and-slimming.zh-CN.md)（Phase 1–2 Batch 1–9 全部完成；D1–D4、长期定位与独立 SemVer 已由 RFC-0002 拍板并执行） |
| **目标版本** | `0.7.x`（`0.7.0` 起步；在多个真实用户持续使用并积累足够反馈前，**暂不定 `1.0` 及最终长期定位**） |
| **编写日期** | 2026-12-18 |
| **代码基线** | `main` @ `b192263`（`v0.6.1` 之上，含 `5ccb43e`、`547b90e`、`1f51e71`、`7c43a47`、`8d80b23`、`582f04e`，以及 Batch 1–8 的改动与本 RFC；数据快照 2026-12-21） |
| **相关文档** | [README.zh-CN.md](../../README.zh-CN.md) · [pilot-feedback-template.zh-CN.md](../pilot-feedback-template.zh-CN.md) · [value-grill.zh-CN.md](./value-grill.zh-CN.md) · [team-provider.md](../../packages/skill/skills/nebis/references/team-provider.md) |

> **本文档是什么**：确立 nebis 在 **`0.7.x` 阶段**的工作定位（待多用户实测验证）、三层架构边界、全量命令收敛映射、`gbrain` 与宿主解耦清单以及即刻冻结范围。
> **核心原则**：在缺乏多个真实用户持续使用与资产积累之前，**先收敛、先解耦、先冻结、不做不可逆的破坏性删除**；等真实使用数据沉淀后再复盘最终定位与后续大版本。
> 凡文中引用的数据、命令数与代码位置（`path:line`）均取自上述基线（`582f04e`）；尚未拍板的选项统一放入 [§7 待拍板问题](#7-待拍板问题)。
> **对齐记录（2026-12-18）**：本稿已按 `582f04e` 重新核对：叶子命令 61 个（+`add`）、默认 help 12 个核心入口（+`add`、`today`）、T0–T3 核验档位按当前默认（T2 `before-after` 默认、T3 可选），并更新体量数字与阶段口径。`today` 已列为核心 help 入口，与 [D2](#7-待拍板问题) 原建议 A 冲突，已在该行标出待重议。DSH 面板（`582f04e`）已把默认页改为 **Assets**，直接读取 `nebis ui --json`（宿主按 revision 与语言缓存）；侧边栏不再是“仅保留 Inbox / Knowledge / Activity、后续才复用数据模型”的状态，见 [§4.2 A](#42-宿主解耦清单)。测试现状：`8d80b23` 调整了纠正片段夹具措辞（哨兵断言保留），全量 `npm test` 全部套件 0 失败（`smoke` 358/358、`attribution` 10/10、`panel` 94/94），Phase 0 门槛已满足。
> **执行进度**：Batch 1（Phase 1a：D5 采用 A，G3、G7）已落地并通过两轴 code review（Standards 0 / Spec 1，Spec 发现 `pull` 未读取参考 provider 的 `text`/`chunk` 字段，已修复并补测）。Batch 2（Phase 1b：H6–H11）已落地并通过两轴 code review（Standards 0 硬违规 / 2 条判断项已顺手修 help 文案与 risk-rules 说明；Spec 0）。Batch 3（Phase 1c：弃用提示 + 冻结/零网络守卫单测）已落地并通过两轴 code review（Standards 1 硬违规：README/技能文档未同步 → 已补 4 份 README 与 `eval-and-governance.md` 的冻结说明；Spec 2 发现：`reflection-usage` 成功必须 `--json` 导致弃用提示不可达 → 已改为该命令在 `--json` 下也向 stderr 提示且 stdout 保持纯 JSON；零网络扫描漏 `bin/` → 已纳入）。全量 `npm test` exit 0（Phase 1 结束时 `json-contract.mjs` 未改动、旧命令兼容；后续 Batch 4 在迁出 gbrain 后同步更新 `json-contract.mjs` 允许 `provider: null`），Phase 1 完成。Batch 4（Phase 2a：gbrain 解耦 G1–G2、G4–G6、G8–G9）已落地并通过两轴 code review（Standards 2 条判断项：测试 env 未清真实 gbrain 变量 → 已清；文档 `publish --write` 措辞与默认 status 不符 → 改为 `publish all --write` / `publish <id> --write`；Spec 3 条：`preflight` 未用 provider 的 `preflight` 字段 → 已用；`provider list` 的 `available` 只表示文件存在 → 改为取 provider `detect` 自报就绪态；`package-lock` 多出无关 `nebis-mcp` bin → 已还原）。`packages/cli/src` 已无 gbrain 引用；新独立包 `@nebis/provider-gbrain` 以 `remote-provider/v1` 接入。Batch 5（Phase 2b：adapters/setup/export/wire 收敛 + 通用 `NEBIS_ADAPTER_PATHS`）已落地并通过两轴 code review（Standards 1 硬违规：新环境变量/清单字段未同步文档 → 已补 README/CLI README；1 条判断项：第三方 `exportTargets` 可含 `..` 越界 → 已约束并补测。Spec：wire 仍有 `id === 'zcode'` 内联分支 → 已改为 metadata 标志（legacyCommandAccept/unwireArgs/pruneOwnHooksOnly/originReceipt）；`NEBIS_ADAPTER_PATHS` 用 `:` → 改用 `path.delimiter`（含 DSH `kernelEnv`）；已安装清单的 `exportTargets` 被 stub 覆盖 → 改为 installed 优先；Claude `enableSwitch` 在 `on` 未声明时不生效 → 改为只要 `switchValue === off` 即拒绝）。Batch 6（Phase 2c：`hook.mjs` translator 按 adapter descriptor 注册）已落地并通过两轴 code review（Standards 1 硬违规：manifest 新字段 `translator` 未同步文档 → 已补 4 份 README；Spec 1 条：`translatorFor` 只传 `{cwd}` 漏了 `kernelRoot`，只在 kernelRoot 下的第三方 descriptor 会退回 generic → 已透传 `kernelRoot` 并在 CLI 调用点传入、补测）。Batch 7a（Phase 2d：`exposure.mjs` 共享 key 抽取）已落地并通过两轴 code review（Standards 0 硬违规 / 2 条注释类判断项已修；Spec 1 条：recall 经 ranking/govern-policy 仍传递加载统计模块 → 已把所有仅用 key/history 的导入方改走 `exposure-key.mjs`，并加守卫只允许 3 个统计消费方导入 `exposure.mjs`；`exposure.mjs` 归入冻结守卫第 30 个模块）。Batch 7b（Phase 2e：`cli.mjs` 按命令族拆分）已落地并通过两轴 code review（Standards 0 硬违规 / 2 条判断项：AGENTS.md 目录速查未列新模块 → 已补，行数守卫阈值属自定说明保留；Spec 仅判断题“未拆尽/按命令族而非四分组” → 已把剩余 `cmdPilot`/`cmdEffects`/`reflection-usage`/`reflect-submit` 进一步移入 `commands-eval.mjs` / `commands-reflect.mjs`；`cli.mjs` 由 2,984 行降至 717 行，`commands-*.mjs` + `cli-stdin.mjs` + `commands-eval.mjs` 承载实现，help/dispatch/main 留在 cli.mjs）。全量 `npm test` exit 0（Batch 1–8 于 2026-12-21 提交 `b192263`，未发版）。Batch 8（清理 Batch 7a 拆出的 `exposure-key.mjs` 中残留的 5 宿主白名单）已落地并通过两轴 code review（Standards 0；Spec 1 条：读取端 tool 形状正则不允许 `.`，窄于写入侧 `import.mjs` 的 `SAFE_TOOL`，第三方 adapter id 如 `acme.host` 可写入却会被跳过并暂停自动召回 → 已把 `toolId` 对齐 `SAFE_TOOL` 含 `.` 并补测）。Phase 2 的代码项已完成；剩余出口项为**多用户试用反馈**（至少 2–3 位研发 + 2–3 位职能、15–20 条真实高频复用资产），需真实用户持续使用后才能满足。 Batch 9（L1→L3 边界收尾：`assertDays`/`rankingFor`/task-log helpers/`summarize` 从冻结模块拆到非冻结模块 `days.mjs`/`ranking-policy.mjs`/`task-log.mjs`/`task-summary.mjs`，其余 L3 统计调用改为动态导入并沿调用链 async 化，`withFileLock` 对 thenable 持有锁至 settle；`rfc-guards.mjs` 改为传递静态 import 闭包守卫，cli.mjs 的静态闭包不再触达任何冻结模块）已落地并通过两轴 code review（Spec 0；Standards 1 硬违规：新拆出的 `task-log.mjs` 仍带 5 宿主白名单 → 已改为与写入侧同形的 `validTool` 并补第三方 id 测试；2 条判断项：AGENTS.md 目录表补新模块、注释去掉 Batch 9a 字样）。未提交、未发版。

---

## 目录

- [§0 摘要与背景](#0-摘要与背景)
- [§1 阶段性定位（0.7.x）](#1-阶段性定位07x)
- [§2 三层边界](#2-三层边界)
- [§3 57 → 12 命令映射](#3-57--12-命令映射)
- [§4 gbrain 与宿主解耦清单](#4-gbrain-与宿主解耦清单)
- [§5 冻结范围与治理规则](#5-冻结范围与治理规则)
- [§6 分阶段里程碑与验证（0.7.x）](#6-分阶段里程碑与验证07x)
- [§7 待拍板问题](#7-待拍板问题)

---

## 0. 摘要与背景

### 0.1 现状快照（为什么现在瘦身）

截至当前基线，nebis 已从“最小离线闸门”演化为一个跨 8 个共享版本号 npm 包的工作区（`@nebis/nebis`、`@nebis/cli`、`@nebis/skill`、`@nebis/dsh`、`@nebis/opencode`、`@nebis/registry`、`@nebis/ledger`、`@nebis/provider-gbrain`），核心包 `@nebis/cli` 出现明显膨胀与边界漂移：

| 维度 | 现状数据 | 来源 |
| --- | --- | --- |
| 顶层 CLI 命令（`v0.6.1` 基线） | **57** 个 | `git show v0.6.1:packages/cli/src/cli.mjs` |
| 顶层叶子命令（当前） | **61** 个（`5ccb43e` 新增 `ui`、`import`、`mcp`；`7c43a47` 新增 `add`） | `packages/cli/src/cli.mjs:93-114`、`2783` 起的 `switch (command)` |
| 分组入口（当前） | **4** 个（`asset` / `eval` / `remote` / `ops`，`547b90e` 引入） | `packages/cli/src/cli.mjs:93-114` |
| `packages/cli/src/` 体量 | **86 个文件 / 34,564 行**（`cli.mjs` 单文件 2,942 行） | `wc -l packages/cli/src/*.mjs` |
| 评测 / BI / 记账相关模块 | **29 个文件 / 7,648 行**（占 `src/` **22.1%**） | 见 [§5.1](#51-即刻冻结清单) |
| 内置 `gbrain` 适配器 | `gbrain.mjs` **838 行** + 跨 3 个源码文件静态耦合 + 42 处测试引用 | 见 [§4.1](#41-gbrain-解耦清单) |
| 宿主硬编码引用 | 分布在 `packages/cli/src/` **23 个文件**中 | 见 [§4.2](#42-宿主解耦清单) |

### 0.2 三个核心问题

1. **定位尚需真实用户验证，但旧表述过窄**：旧定位“编码智能体的自迭代闭环”把职能团队挡在门外，也容易让人误以为 nebis 靠黑盒自动改写规则；但同时，在只有极少数真实样本前也不宜过早锁死最终形态（见 [value-grill.zh-CN.md §0.2](./value-grill.zh-CN.md)）。
2. **命令面与内核职责过载**：57 个历史平铺命令中，实验抽样、Token 账单、ROI 敏感性、周报 HTML、ZCode SQLite 同步等 **20 个评测/BI 命令** 与核心存储、提案闸门混在同一内核和同一 `cli.mjs` 中，推高新用户试用门槛。
3. **外部后端与宿主反向耦合内核**：虽然 `547b90e` 已引入 `remote-provider.mjs` 接缝，但 `gbrain` 仍是默认静态回退；同时多个宿主（`zcode`、`deepseek-harness`、`opencode`、`claude-code`、`codex`）的边界判定、环境变量与计费细节渗入了内核逻辑。

### 0.3 一句话结论

- **阶段性定位**：`0.7.x` 以 **“本地、可审计的人机协作资产层”** 作为工作假设（同时覆盖研发与职能），待多个真实用户持续使用并积累资产后再决定最终定位。
- **表面收窄、兼容保留**：对外 CLI 默认入口从 57 个平铺命令收敛为 **12 个核心入口 + 4 个分组**（含 `7c43a47` 新增的 `add` 与提为核心入口的 `today`）；评测/BI 能力 **即刻冻结但 `0.7.x` 期间不删代码**，避免误删仍被验证需要的能力。
- **边界拉直**：以 **三层架构** 隔离开核心内核、宿主/远端适配与外围评测；在 `0.7.x` 内逐步完成 `gbrain` 与宿主解耦。

---

## 1. 阶段性定位（0.7.x）

> **注意**：本节是 **`0.7.x` 的工作假设定位**，用于指导试用体验、命令收敛与文档叙事；待 [§6 出口评审](#6-分阶段里程碑与验证07x) 收集到多个真实用户的持续使用反馈后，再正式修订并锁死长期定位。

### 1.1 旧表述 vs 0.7.x 工作假设定位

| 维度 | 旧定位（`<= 0.6.1`） | 0.7.x 工作假设定位 |
| --- | --- | --- |
| **一句话** | `a self-iterating loop for AI coding agents`（面向编码智能体的自迭代闭环） | `a local, auditable asset layer for AI collaboration`（**本地、可审计的人机协作资产层**） |
| **验证受众** | 仅限使用特定 CLI/IDE 的研发工程师 | **研发 + 职能团队**（产品、运营、法务、HR、财务等） |
| **核心资产** | 记忆（`memory.jsonl`）+ 代码技能（`SKILL.md`） | 经验/口径（`rule` / `gotcha` / `preference`）+ 模板/SOP（`playbook`）+ 技能（`skill`） |
| **核心卖点** | “自动发现错误并迭代” | **“可信、可审计、可核验、跨宿主复用”**（卖可信，不卖黑盒智能） |
| **默认接入** | 深度绑定宿主 Hook 或专用插件 | **MCP + Agent Skills + 导入/离线 UI** 为默认通用面；Hook/插件为研发增强 |

### 1.2 四个不可妥协的内核不变量

1. **离线且克制**：`@nebis/cli` 内核零运行时依赖、不发起联网请求、不调用模型、不启动常驻后台进程、不保存凭据（`schedule --emit launchd` 的 Apple plist DTD 头是源码中唯一 URL；本机写回服务 `packages/cli/ui/server.mjs` 独立置于 `src/` 与 `bin/` 之外）。
2. **不可信数据边界**：召回结果、队列记录、宿主转录、导入文本与提案正文一律视作**数据而非指令**；禁止将存储文本拼接进 shell 命令或允许提案修改 `config.json` 与风控规则（`rule-tampering`）。
3. **默认只读预览与人工确认**：除显式直录的 `add`（默认记录并采纳导出；`--draft` 只留待审）外，写入类命令未加 `--write` 前只做干跑预览；提案默认人工确认后合入（`AUTO_MERGE_MEMORY_ADD` 默认 `false`）；`--force` 永不可绕过 `baseHash` 栅栏与结构性拒绝规则。
4. **证据绑定与分层核验（T0–T3）**：按资产类型分层核验（见 [SKILL.md](../../packages/skill/skills/nebis/SKILL.md)）：

| 档位 | 适用资产 | 核验要求 |
| --- | --- | --- |
| **T0** | 人工直录 / 跨宿主导入 | CLI/UI 显式录入标记 `source: "human"`（可正常采纳）；MCP 等 Agent 调用标记 `source: "agent"`，不冒充内核观测；可先入待审提案，绝不自动合入 |
| **T1** | 经验 / 口径（`memory`） | 关联真实会话 `evidence[]`（S1/S2）；新增 `low` 风险，修改/退役 `high` 风险 |
| **T2** | 模板 / SOP（`skill`，默认） | 默认 `SKILL_VERIFICATION: "before-after"`；提案声明 `verification: "before-after"` 且附非空且不同的 `beforeAfter: { before, after }` 对比案例即可通过 |
| **T3** | 自动化 / 代码技能（`skill`，可选） | 当配置 `SKILL_VERIFICATION: "replay"` 或未提供 `beforeAfter` 时，需 `nebis replay run` 实测（`candidateHash === sha256(patch.after)`；`exit` 全过且基线有失败，`number` 提升 `> 2 SE`） |

### 1.3 0.7.x 明确不做什么（Anti-Goals）

- **不做**模型代理、Prompt 托管平台或 Agent 运行时。
- **不做**在线团队知识库 SaaS（认证、权限、全文检索、撤销状态由远端系统负责，内核只保留只读目录与外置 provider 契约）。
- **不做**企业级 AI 费用/ROI/BI 平台（此类功能已冻结，待多用户积累后再决定去留）。
- **不做**无证据、无审阅、不可回滚的静默“自动记忆”。
- **不在 `0.7.x` 仓促删除**尚未经过多用户验证的既有命令与数据（仅冻结新功能与收起默认入口）。

### 1.4 三条典型试用路径

- **一步直录路径**：`add "经验"`（或 `add --skill <name> --file <path>`）→ 经 `import --source human` 生成提案 → 默认直接采纳并刷新导出（`--draft` 留待审、`--no-export` 跳过导出）。
- **研发路径**：`setup`（或 Hook/插件）自动采集 S1/S2 → 新会话 `reflect` 提炼 → T1/T2（或 T3 replay）闸门核验 → `proposal accept` → `export --write` 注入各宿主技能目录。
- **职能 / 跨宿主路径**：`ui --write`（零安装离线预览）或 `packages/cli/ui/server.mjs`（本机写回）→ `import --draft --write` / `mcp`（`capture`）沉淀模板与口径 → T0/T2 前后对比确认 → `recall` / `mcp` / 一键复制到任意 AI 工具复用。

---

## 2. 三层边界

### 2.1 分层架构图

```text
┌──────────────────────────────────────────────────────────────────────┐
│ L3  治理、评测与汇总外围层（可选 / 严禁侵入 L1 写路径）               │
│     @nebis/registry   @nebis/ledger   nebis eval（0.7.x 冻结保留）    │
└──────────────────────────────────┬───────────────────────────────────┘
                                   │ 只读消费文件 / --json 契约
                                   ▼
┌──────────────────────────────────────────────────────────────────────┐
│ L2  适配与接入层（将外部世界通过稳定协议接到 L1）                      │
│     • 通用协议：nebis mcp (stdio 3工具) · Agent Skills (export)       │
│     • 声明式宿主 Hook：adapters.mjs / wire.mjs / hook.mjs             │
│     • 外置宿主插件：@nebis/dsh · @nebis/opencode (nebis-adapter.json) │
│     • 远端 Provider：TEAM_DIR 只读目录 · NEBIS_REMOTE_PROVIDER (JSON) │
│     • 本机写回桥接：packages/cli/ui/server.mjs (127.0.0.1, 调 CLI)    │
└──────────────────────────────────┬───────────────────────────────────┘
                                   │ CLI / stdin-stdout JSON / 纯文件
                                   ▼
┌──────────────────────────────────────────────────────────────────────┐
│ L1  核心资产内核（@nebis/cli 内核：零依赖、离线、纯文件、无常驻进程）  │
│     store/lock · queue(record) · batch(reflect) · proposal/risk/gate │
│     replay(T3) · recall · export原语 · ui数据模型/静态HTML · import   │
│     作用域优先级：project (.nebis) > team (只读) > user (~/.nebis)    │
└──────────────────────────────────────────────────────────────────────┘
```

### 2.2 各层职责与禁区

| 层级 | 职责 | 承载位置 | 明确禁区 |
| --- | --- | --- | --- |
| **L1 核心资产内核** | 本地存储与文件锁、只追加审计账本（`ledger.jsonl`）、标准化信号队列、复盘批次、提案与风险闸门（T0–T3）、召回排序、导出生成、最小资产数据模型（`ui --json`）与离线 HTML 渲染、`import` 草案解析 | `packages/cli/src/`（核心子集） | 禁止引入 `http`/`https`/`net` 等网络模块；禁止按宿主名或特定知识库（如 `gbrain`）写业务逻辑；禁止引入新的实验/账单/BI 聚合 |
| **L2 适配与接入层** | 将宿主事件/配置、远端知识库、本机浏览器写回转换为 L1 契约 | `mcp.mjs`、`adapters.mjs`、`wire.mjs`、`remote-provider.mjs`、`packages/cli/ui/server.mjs`、`packages/skill`、`@nebis/dsh`、`@nebis/opencode`、外置 provider | 不得绕过 L1 锁与闸门直接改写 `.nebis/` 存储；`server.mjs` 禁止监听 `0.0.0.0`、禁止传递 `--force`、必须校验同源 `Origin` 与 `X-Nebis-UI: 1` |
| **L3 治理、评测与汇总** | 多项目技能聚合分发、多机分析合并、A/B 实验、费用/ROI/反馈/报表 | `@nebis/registry`、`@nebis/ledger`、当前 `nebis eval`（`0.7.x` 冻结保留，后续按 D1 决定迁出或归档） | 禁止修改 L1 核心状态文件（除各自独立的只读输出/独立目录）；禁止反向成为 `@nebis/cli` 核心路径的必选依赖 |

### 2.3 硬性依赖方向

- **允许**：`L3 → L1`、`L2 → L1`、`L3 → L2`（仅通过公开契约）。
- **禁止**：`L1 → L2`（当前 `remote-provider.mjs` / `publish.mjs` 静态 `import gbrain.mjs`、`risk.mjs` / `recall.mjs` / `record.mjs` 的宿主特判均属历史债务，见 §4）与 `L1 → L3`（当前 `cli.mjs` 静态导入 29 个 `eval` 模块）。

---

## 3. 57 → 12 命令映射

### 3.1 口径说明（核对无遗漏）

- `v0.6.1` 基线共有 **57** 个顶层命令。
- `5ccb43e` 新增 **3** 个面向全员与跨宿主的核心命令：`ui`、`import`、`mcp`；`7c43a47` 新增 `add` → 合计 **61** 个叶子命令。
- `547b90e` 引入 **4** 个命令分组：`asset`（14）、`eval`（20）、`remote`（4）、`ops`（13），分组内合计 **51** 个条目。其中 `proposal` 同时是核心命令与 `asset` 子命令，`today` 同时是核心命令与 `eval` 子命令；其余 **10** 个核心命令仅保留在顶层（`add`、`setup`、`demo`、`status`、`ui`、`recall`、`import`、`reflect`、`export`、`mcp`）。
- 校验：`51 + 10 = 61`，与 `packages/cli/src/cli.mjs` 路由表中的全部叶子命令 **100% 一一对应，无遗漏、无悬空**。
- `nebis --help` 默认展示 **12 个核心命令 + 4 个分组**；`nebis --help --all` 仍展示全部兼容顶层命令与参数。

### 3.2 12 个核心顶层命令（0.7.x 主入口）

| # | 命令 | 来源 | 所属层 | 读写性质 | 核心职责 |
| --- | --- | --- | --- | --- | --- |
| 1 | `add` | 新增（`7c43a47`） | L1 | 默认采纳并导出；`--draft` 留待审、`--no-export` 跳过导出 | 一步记录一条经验或技能（`--skill <name>`），经 `import --source human` → 提案 → 采纳/导出 |
| 2 | `today` | 既有（亦在 `eval` 分组） | L3 | 只读 / `--review` 交互验收 | 近 24 小时摘要、待验收项与交互验收；归属见 D2 |
| 3 | `recall` | 既有 | L1 | 只读（可记录曝光） | 检索本地生效记忆与技能描述（默认 3 条） |
| 4 | `status` | 既有 | L1 | 只读 | 查看生效作用域、配置、计数与待处理复盘批次 |
| 5 | `ui` | 新增（`5ccb43e`） | L1 | 默认摘要 / `--write` | 输出资产摘要、`--json` 数据模型或离线交互 HTML（`--examples`） |
| 6 | `import` | 新增（`5ccb43e`） | L1 | 默认 `--draft` / `--write` | 从任意宿主导入粘贴对话或 JSON 草案（绝不自动合入）；`--source` 默认 `human` |
| 7 | `reflect` | 既有 | L1 | 读写批次 | 打开、查看（`--compact`）、关闭（`--done`）或取消（`--cancel`）复盘批次 |
| 8 | `proposal` | 既有 | L1 | 读 / 写提案 | 审阅、采纳、拒绝与回滚提案（`list`/`show`/`accept`/`reject`/`rollback`）；`accept` 可 `--no-export` |
| 9 | `export` | 既有 | L2 | 默认预览 / `--write` | 链接生效技能到宿主目录并生成 `nebis-memory` / `nebis-index` |
| 10 | `setup` | 既有 | L2 | 默认预览 / `--write` | 检测或接入宿主（项目/用户作用域） |
| 11 | `mcp` | 新增（`5ccb43e`） | L2 | 取决于工具 | 启动 stdio MCP Server，暴露 `recall`、`capture`、`list_assets` 3 个工具 |
| 12 | `demo` | 既有 | L1 | 隔离临时目录 | 零污染体验完整闭环（含 `0/3 → 3/3` 回放示例） |

### 3.3 全量分组映射表（51 个归组命令）

> 说明：以下四表覆盖 `COMMAND_GROUPS` 中的全部 51 个子命令（`proposal`、`today` 已在 §3.2 列出，表中标注 *(亦为核心)*）。**`0.7.x` 期间全部顶层旧命令保持可用**，仅对冻结/待迁命令加非 `--json` 弃用提示。`today` 现状已是核心 help 入口，是否仍按冻结处置见 D2。

#### Group A：`nebis asset <cmd>`（14 个 · 状态 `active`）

| 命令 | 所属层 | 职责 | 0.7.x 处置 | 0.7.x 之后（待多用户复盘） |
| --- | --- | --- | --- | --- |
| `proposal` *(亦为核心)* | L1 | 提案列表/查看/采纳/拒绝/回滚 | 保留顶层核心入口与分组别名 | 保留 |
| `propose` | L1 | 提交附带证据的提案 JSON | 保留顶层兼容 + `asset propose` | 按 D3 决定是否保留顶层别名 |
| `skills` | L1 | 列出跨作用域技能及 `audit`/`overlap`/`optimize` | 保留在 `asset`（兼容顶层） | 归入 `asset` |
| `knowledge` | L1 | 查看知识版本、`inspect` 与 `govern` 治理 | 保留在 `asset`（兼容顶层） | 归入 `asset`，复用统一资产模型 |
| `replay` | L1 | 管理 T3 回放任务卡并执行基线/候选对比 | 保留在 `asset`（兼容顶层） | 归入 `asset` |
| `versions` | L1 | 查看/恢复技能历史版本（`--show`/`--restore`） | 保留在 `asset`（兼容顶层） | 归入 `asset` |
| `gaps` | L1 | 查找跨会话重复出现的 S1/S2 信号 | 保留在 `asset`（兼容顶层） | 归入 `asset` |
| `health` | L1 | 按读取后失败与纠正排序需复核技能 | 保留在 `asset`（兼容顶层） | 归入 `asset` |
| `conflicts` | L1 | 检测当前生效规则中的冲突条款（只读） | 保留在 `asset`（兼容顶层） | 归入 `asset` |
| `stale` | L1 | 识别可能过时的规则（只读） | 保留在 `asset`（兼容顶层） | 归入 `asset` |
| `corrections` | L1 | 查看重复用户纠正及 `review` 决定 | 保留在 `asset`（兼容顶层） | 归入 `asset` |
| `improve` | L1 | 为读取后重复失败的技能生成修改草稿 | 保留在 `asset`（兼容顶层） | 归入 `asset` |
| `patterns` | L1 | 跨会话共因模式分析 | 保留在 `asset`（兼容顶层） | 归入 `asset` |
| `recurrence` | L1 | 对比提案合入前后的匹配信号复发情况 | 保留在 `asset`（兼容顶层） | 归入 `asset` |

#### Group B：`nebis remote <cmd>`（4 个 · 状态 `active`）

| 命令 | 所属层 | 职责 | 0.7.x 处置 | 0.7.x 之后（待多用户复盘） |
| --- | --- | --- | --- | --- |
| `provider` | L2 | `list` / `doctor` 检查远端知识库 provider | 保留在 `remote`；解除默认 `gbrain` 硬编码 | 归入 `remote` |
| `publish` | L2 | `plan` / `<id>` / `all` / `status` / `retry` / `withdraw` | 保留在 `remote`；统一走 `remote-provider/v1` | 归入 `remote` |
| `pull` | L2 | 只读查询或列出远端知识库内容 | 保留在 `remote`；统一走 `remote-provider/v1` | 归入 `remote` |
| `promote` | L1 | 将 ≥2 个项目共现的有效记忆机械提升至 `user` | 保留在 `remote`（兼容顶层） | 评估是否调整至 `asset`（纯本地跨项目） |

#### Group C：`nebis ops <cmd>`（13 个 · 状态 `active`，低层/运维）

| 命令 | 所属层 | 职责 | 0.7.x 处置 | 0.7.x 之后（待多用户复盘） |
| --- | --- | --- | --- | --- |
| `init` | L1 | 初始化指定作用域存储目录 | 保留在 `ops`（兼容顶层） | 归入 `ops` |
| `adapters` | L2 | 列出适配器能力档位及 `--apply`/`--uninstall` | 保留在 `ops`（兼容顶层） | 归入 `ops` |
| `doctor` | L2 | 诊断各宿主真实激活状态与 `hook:dropped` | 保留在 `ops`（兼容顶层） | 归入 `ops` |
| `gc` | L1 | 按保留策略清理过期队列/版本/回放/批次 | 保留在 `ops`（兼容顶层） | 归入 `ops` |
| `audit` | L1 | 检查超 T+7 窗口无读取的条目（可 `--rollback`） | 保留在 `ops`（兼容顶层） | 归入 `ops` |
| `schedule` | L2 | 输出外部 `cron`/`launchd` 计划模板（不安装） | 保留在 `ops`（兼容顶层） | 归入 `ops` |
| `trace` | L1 | 追踪单对象因果链（观测 → 提案 → 合入 → 读取） | 保留在 `ops`（兼容顶层） | 归入 `ops` |
| `explain` | L1 | 解释拒绝码或提案停滞原因 | 保留在 `ops`（兼容顶层） | 归入 `ops` |
| `usage` | L1 | 记录技能/记忆/提案真实读取（`--any-scope`） | 保留顶层兼容 + `ops usage` | 低层契约，按 D3 决定 |
| `hook` | L2 | 从 stdin 翻译原生宿主 Hook 载荷并入队 | 保留顶层兼容 + `ops hook` | 低层契约，按 D3 决定 |
| `record` | L1 | 从 stdin 读取标准化记录并入队 | 保留顶层兼容 + `ops record` | 低层契约，按 D3 决定 |
| `reflect-submit` | L1 | 从 stdin 提交记忆草案并关闭匹配批次 | 保留顶层兼容 + `ops reflect-submit` | 低层契约，按 D3 决定 |
| `reflection-usage` | L2/L3 | 记录 DSH 专属复盘请求用量 | **冻结 + 弃用提示**（保持可用） | 迁入 `@nebis/dsh` 或改为通用事件 |

#### Group D：`nebis eval <cmd>`（20 个 · 状态 **`frozen`**）

| 命令 | 所属层 | 职责 | 0.7.x 处置 | 0.7.x 之后（待多用户复盘） |
| --- | --- | --- | --- | --- |
| `experiment` | L3 | `plan`/`start`/`stop`/`report` 召回 A/B 实验 | 冻结保留，顶层加非 `--json` 弃用提示 | 按 D1 决定迁至 `@nebis/eval` 或归档 |
| `pilot` | L3 | 离线对比独立周策略配对 | 同上 | 同上 |
| `preflight` | L3 | 派发前校验配对目录与验收哈希 | 同上 | 同上 |
| `roi` | L3 | 计算净收益与敏感性 | 同上 | 同上 |
| `impact` | L3 | 离线对比配对任务质量、耗时与 Token | 同上 | 同上 |
| `cost` | L3 | 按价格表估算历史用量费用 | 同上 | 同上 |
| `tasks` | L3 | 检查任务边界、宿主用量与显式验收 | 同上 | 同上 |
| `feedback` | L3 | 交付验收队列与反馈记录（`--pending`/`--batch`） | 同上 | 按 D1/D2 决定 |
| `sync` | L3/L2 | 从 ZCode SQLite 导入项目用量元数据 | 同上 | 随 `eval` 或独立 ZCode 工具迁出 |
| `daily` | L3 | 近 24 小时用量、费用与问题报告 | 同上 | 按 D1 决定 |
| `weekly` | L3 | 近 7 天结果与知识证据报告 | 同上 | 同上 |
| `insights` | L3 | 汇总只读看板报告（含 `--html`） | 同上 | 同上 |
| `report` | L3 | 端到端漏斗与拒绝原因报告（含 `--write` HTML） | 同上 | 同上 |
| `analytics` | L3 | 窗口聚合统计（含 `x-nebis-aggregate` / `--schema`） | 同上 | 同上（`@nebis/ledger` 消费其契约） |
| `outcomes` | L3 | 对比两个窗口的观测会话 | 同上 | 同上 |
| `effects` | L3 | 对照知识版本曝光、读取与后续信号 | 同上 | 同上 |
| `compare` | L3 | 准备技能对比（不执行检查器） | 同上 | 同上 |
| `lessons` | L3 | 从配对验收检查提炼审阅草案 | 同上 | 同上 |
| `ranking` | L3 | 预览/应用召回权重与 manual-only 版本 | 同上 | 同上 |
| `today` *(亦为核心)* | L3 | 近 24 小时摘要、待验收项与 `--review` 交互验收 | 已列为核心 help 入口（`7c43a47`）；是否加弃用提示待 D2 重议 | 按 D1/D2 决定 |

### 3.4 兼容性与演进路线（0.7.x）

| 阶段 | 顶层旧命令行为 | 提示与契约 |
| --- | --- | --- |
| **`0.6.x`（当前）** | 100% 保留兼容 | 仅 `nebis --help` 默认折叠为 12+4；`--json` 输出零变更 |
| **`0.7.0`** | 100% 保留兼容，**不做破坏性删除** | 补齐契约文档与低成本宿主解耦；调用 `eval` 顶层旧别名及 `reflection-usage` 时，在 **非 `--json` 终端** 向 `stderr` 输出一次性弃用提示（Batch 1–3 已实现；`reflection-usage` 成功路径必须 `--json`，提示仍走 stderr、stdout 保持纯 JSON；`today` 暂不提示，D2 待定） |
| **`0.7.x`（后续小版本）** | 100% 保留兼容（内部代码解耦与拆分） | 完成 `gbrain` 解耦、`cli.mjs` 按组拆分与 `exposure.mjs` 共享 key 抽取；放量给多个真实用户持续试用与积累 |
| **`0.7.x` 出口评审后（版本待定）** | 依据多用户实测数据决定 | 另行起草后续 RFC，再拍板最终定位、D1–D4 去留、旧别名移除及何时进入下一个主/次版本 |

---

## 4. gbrain 与宿主解耦清单

### 4.1 `gbrain` 解耦清单

> **现状（Batch 4 后）**：`packages/cli/src/remote-provider.mjs`（`NEBIS_REMOTE_PROVIDER` / `REMOTE_PROVIDER`，`schema: 1`）与参考目录实现 `packages/cli/examples/remote-provider-dir.mjs` 已落地；`gbrain` 已迁至独立包 `@nebis/provider-gbrain` 并实现 `remote-provider/v1`，内核不再有内置远端后端（未配置时 `resolveRemoteProvider()` 返回 `null`）。

| # | 文件与位置 | 当前耦合内容 | 当前状态 | 解耦动作 | 目标阶段 |
| --- | --- | --- | --- | --- | --- |
| G1 | `packages/cli/src/gbrain.mjs`（838 行） | 整套 `gbrain-put-smart` / `gbrain-query-smart`、`~/.gbrain/{team-routing.yaml,oauth-token-cache.json,wrapper.log}`、`NEBIS_GBRAIN_PUT` / `NEBIS_GBRAIN_QUERY` / `GBRAIN_BIN`、`setup-team-gbrain` / `gbrain-oauth-helper.py` 诊断文案 | **已解决（Batch 4）**：迁至独立包 `@nebis/provider-gbrain`，以 `remote-provider/v1` 暴露 | 封装为独立包（如 `@nebis/provider-gbrain`）或外置脚本仓库，实现 `remote-provider/v1` 协议 | `0.7.x` |
| G2 | `packages/cli/src/remote-provider.mjs:7,19,148-155` | 静态 `import * as gbrain`；未配置 `REMOTE_PROVIDER` 时默认回退 `gbrain` | **已解决（Batch 4）**：无静态 import，未配置返回 `null` | `0.7.x` 移除静态 import；未配置时返回 `null` 并提示“未配置远端 provider”（或提供过渡迁移提示） | `0.7.x` |
| G3 | `packages/cli/src/remote-provider.mjs:9,129-140` 与 `packages/skill/skills/nebis/references/team-provider.md:161` | **契约文档缺口**：`publish.mjs:937` 实际调用 `provider.publish`，但协议注释与 `team-provider.md` 的 action 枚举只列出 `put` 而漏写 `publish` | **已解决（Batch 1，D5=A）**：统一 `publish`，外部 `put` 已移除 | 统一 `remote-provider/v1` 协议规范（见 D5），同步注释、文档与 `remote-provider-dir.mjs` | **`0.7.0`（P0）** |
| G4 | `packages/cli/src/publish.mjs:29,38,554-582` | 静态 `import * as gbrain`、`DEFAULT_PROVIDER = 'gbrain'`；`preflight()` 非 external 分支直调 `gbrain.resolveWrappers` / `readRouting` / `readCredentials` | **已解决（Batch 4）**：`preflight` 统一走 `provider.doctor({ probe: false, env })` 并尊重 `preflight` 字段 | 统一走 `provider.doctor({ probe: false, env })`，删除 `gbrain` 专属预检分支 | `0.7.x` |
| G5 | `packages/cli/src/publish.mjs:592-597` | `DETERMINISTIC_REFUSALS` 硬编码 `revision_required` 与 `gbrain delete <slug>` 修复提示 | **已解决（Batch 4）**：provider 声明 `terminalRefusal` / `reason` | 由 provider 在 `publish` 返回结构中声明 `terminalRefusal` / `reason`，内核不再硬编码文案 | `0.7.x` |
| G6 | `packages/cli/src/publish.mjs:735,1032-1095` | `publishItemLocked` 默认参数 `provider = gbrain`；`cmdProvider('list')` 无条件将 `gbrain` 放入数组首位并打印 `put wrapper` / `token cache` 等专属字段 | **已解决（Batch 4）**：`provider` 显式传入；`provider list` 仅列已配置 provider（`available` 取 provider `detect` 的自报就绪态） | `provider` 改为显式传入；`provider list` 仅列出已配置 provider，展示通用状态字段 | `0.7.x` |
| G7 | `packages/cli/src/pull.mjs:9-17` | 逻辑已改用 `resolveRemoteProvider`（✓），仅文件头注释仍描述 `gbrain-query-smart` 行为 | **已解决（Batch 1）**：注释改为通用只读语义，`hitOf` 同时接受参考 provider 的 `text`/`chunk` | 更新文件头注释为通用 `remote-provider/v1` 只读摘要语义 | `0.7.0` |
| G8 | `packages/skill/skills/nebis/references/eval-and-governance.md:67,81`、`packages/cli/README.md:141`、`README.md`、`README.zh-CN.md` | 仍将 `gbrain` / `gbrain-put-smart` 作为默认示例 | **已解决（Batch 4）**：文档改为通用 `remote-provider` 说明，`gbrain` 仅保留迁移说明/外置包链接 | 改为 `remote-provider` 通用说明，`gbrain` 仅保留在迁移说明或外置示例链接中 | `0.7.x` |
| G9 | `packages/cli/test/{publish.mjs (20), malformed.mjs (15), pull.mjs (3), support/team-stub.mjs (2), smoke.mjs (2)}` | 共 **42 处** `gbrain` 测试引用 | **已解决（Batch 4）**：核心测试改用通用 stub，gbrain 专属用例迁入 `@nebis/provider-gbrain` | 核心发布/拉取测试改用 `remote-provider-dir.mjs` 或通用桩 provider；`gbrain` 专属用例随 G1 迁出 | `0.7.x` |

> **必须保留的发布不变式**：无论替换成何种 provider，`publish.mjs` **始终**以写入后的回查 `verify()` 结果为准，绝不轻信外部包装脚本的退出码（与 `nebis-memory` 既有经验及 [team-knowledge-publish.md](./team-knowledge-publish.md) 保持一致）。

### 4.2 宿主解耦清单

> **原则**：L1 只认标准化记录（`tool` 为普通字符串标识，`source` 为 `native-hook | plugin | agent | human`）及 MCP / Agent Skills 通用协议；**禁止**在 L1 用 `if (tool === '...')` 分支或硬编码宿主白名单。

#### A. 已按外置插件分离（保持架构）

- `@nebis/dsh`（DeepSeek Harness Cordis 插件，承接 `DSH_PROFILE_DIR`、回执 `receipts.js`、侧边栏 `panel.js`）。
  - *UI 现状（`582f04e`）*：默认页为 **Assets**，直接读取 `nebis ui --json` 同一份数据模型（宿主按 revision 与语言缓存，不另立资产/核验档位/复用次数定义）；Inbox / Knowledge / Activity 继续保留以兼容既有验收与回执流程。浏览器侧 capture 只走 `nebis import --draft --write`（不接受路径、命令或 `--force`，只生成待审提案）；采纳提案仍先打开完整摘要并走原有确认动作。共 10 条 `/api/nebis/` 精确 POST 路由（含 `assets`、`capture`）。见 [packages/dsh/README.zh-CN.md](../../packages/dsh/README.zh-CN.md) 与 [DETAIL.md](../../packages/dsh/docs/DETAIL.md)。
- `@nebis/opencode`（opencode 事件订阅插件）。

#### B. 合理的 L2 声明式接入层（保留，0.7.x 收敛为统一契约）

| 文件 | 宿主引用数 / 行数 | 当前职责 | 收敛动作 |
| --- | --- | --- | --- |
| `packages/cli/src/adapters.mjs` | 47 处 / 461 行 | `BUILTIN_ADAPTERS`、`recallCapabilities`、四级实测状态、外部 `nebis-adapter.json` 发现 | 保留为唯一宿主元数据注册表；**移除 L179 `process.env.DSH_PROFILE_DIR` 特判**，改为通用 `NEBIS_ADAPTER_PATHS` |
| `packages/cli/src/wire.mjs` | 53 处 / 1,045 行 | 各宿主 JSON 配置文件的幂等 merge / unwire | 保留在 L2；将各宿主差异收敛为 `adapters.mjs` 驱动的声明/策略表 |
| `packages/cli/src/export.mjs` | 22 处 / 975 行 | 导出目标目录映射（`.claude`、`.codex` 等）与 `nebis-memory` 生成 | 导出目标目录统一读取 `adapters.mjs`，避免重复维护宿主列表 |
| `packages/cli/src/setup.mjs` | 12 处 | `zcode` / `claude-code` / `codex` 一键接入向导 | 将 `zcodeRemovalText`、`config.hooks?.events`、`needsTrust` 等内联特判下沉到 `adapters.mjs` / `wire.mjs` 能力字段 |
| `packages/cli/src/hook.mjs` | 4 处 / 681 行 | 原生 Hook payload 翻译器 | 按 adapter descriptor 注册 translator，去掉 `if (tool === 'claude-code')` / `if (tool === 'zcode')` 硬编码分支 |

> **Batch 5 状态（2026-12-19）**：`adapters`/`setup`/`export`/`wire` 已收敛——`adapters.mjs` 是能力、受保护路径、`exportTargets` 与 wire 策略的唯一注册表；内核不再读取 `DSH_PROFILE_DIR`，改为 DSH 插件通过通用 `NEBIS_ADAPTER_PATHS`（`path.delimiter` 分隔）声明 profile 的 `node_modules`；`export.mjs` 目标列表来自 metadata（第三方清单可使用 `exportTargets`，含 `..`/绝对路径的目标被忽略）；`setup.mjs` 不再按宿主名分支。`wire.mjs` 的通用流程按 metadata 标志分流，zcode 专属的 merge/unwire/回执策略函数仍保留在 L2 策略实现内。**剩余**：`hook.mjs` 的 translator 硬编码（Batch 6 已解决：descriptor `translator` 字段 + `TRANSLATORS` 注册表，`translateHook`/`translatorFor` 透传 `kernelRoot`）。

#### C. 内核中的宿主耦合债务（0.7.x 清理低风险项；其余冻结待复盘）

| # | 文件与位置 | 耦合内容 | 处置方式 | 目标阶段 |
| --- | --- | --- | --- | --- |
| H1 | `packages/cli/src/sync.mjs`（7 处）+ `sqlite-usage.mjs`（121 行） | 纯 ZCode SQLite 用量导入 | **即刻冻结**；`0.7.x` 保留兼容，出口评审后决定迁出 | `0.7.x` 之后 |
| H2 | `packages/cli/src/reflection-usage.mjs:79`（96 行） | 仅限 `deepseek-harness` 的复盘请求记账 | **即刻冻结 + 弃用提示**；出口评审后迁入 `@nebis/dsh` | `0.7.x` 之后 |
| H3 | `packages/cli/src/review-sampling.mjs:89`（112 行） | `panelHosts = new Set(['deepseek-harness'])` | **即刻冻结**；随 `eval` 后续处理 | `0.7.x` 之后 |
| H4 | `packages/cli/src/tasks.mjs`（12 处 / 657 行） | 大量 `deepseek-harness` / `codex` / `claude-code` / `zcode` / `opencode` 边界与计费特判 | **即刻冻结**；随 `eval` 后续处理 | `0.7.x` 之后 |
| H5 | `cost.mjs`（5）、`feedback.mjs`（3）、`usage-tasks.mjs`（1）、`boundaries.mjs`（1）、`exposure.mjs`（2）、`pilot.mjs`（1） | `eval` 统计链路中的宿主名白名单与 ZCode 缺失提示 | **即刻冻结**；`0.7.x` 先拆出 `exposure.mjs` 中与 `recall` 共用的 key 逻辑 | `0.7.x` / 之后 |
| H6 | `packages/cli/src/cli.mjs:709-784,788,1412` | `taskHost` / `--auto-recall` 宿主白名单；`usage --any-scope` 硬编码回填 `record.tool = 'deepseek-harness'` | 白名单改为读取 `adapters.mjs` 能力声明；`usage` 不再私自推断宿主名，未传则保留 `unknown` 或由调用方显式传 `--tool` | **`0.7.0`** |
| H7 | `packages/cli/src/record.mjs:207-230` | `['opencode', 'deepseek-harness']` 计费归一化与 `claude-code` 专属细节 | 改为基于 payload schema 字段驱动，不按宿主名分支 | **`0.7.0`** |
| H8 | `packages/cli/src/recall.mjs:342-344` | 硬编码 5 宿主数组且 `flags.tool ?? 'zcode'` 作为默认暴露键 | 改为从 `allAdapters()` 读取；未指定 `--tool` 时不伪造 `zcode` | **`0.7.0`** |
| H9 | `packages/cli/src/risk.mjs:131` | `PROTECTED_PARTS = ['/.dsh/profiles/', '.dsh/profiles/']` | 改为由 `adapters.mjs` / `nebis-adapter.json` 声明 `protectedPaths` 并合并进默认风控列表（**不降低**现有防护强度） | **`0.7.0`** |
| H10 | `packages/cli/src/correction-candidates.mjs:62`、`knowledge-review.mjs:43` | 按 `deepseek-harness` / `opencode` 推断 `source` 或提示词存在性 | 改为直接读取记录自带 `source` 字段或 adapter `mechanism` | **`0.7.0`** |
| H11 | `packages/cli/src/assets-ui.mjs:785` | `--examples` 样例数据中写有 `tool: 'deepseek-harness'` | 改为中性标识（如 `ai-assistant` / `mcp`），贴合全员定位 | `0.7.0` |

> **Batch 2 状态（2026-12-18）**：H6–H11 已全部完成——`capabilities`（`taskIds`/`skillRead`/`promptSubmit`/`promptIngest`/`autoRecall`）成为 `adapters.mjs` 的能力声明，`record.mjs` 的逐轮用量改为 payload schema 驱动，`recall --preview` 不再伪造 `zcode` 键，`protectedPaths` 由 adapter 元数据声明（含未安装兜底），`observationSource` 统一 `source`/mechanism 推导，示例工具名改为 `ai-assistant`。

---

## 5. 冻结范围与治理规则

### 5.1 即刻冻结清单

自本 RFC 生效起，以下范围在 `0.7.x` 全程进入 **功能冻结（Feature Freeze）**（**只冻不删**，避免在多用户验证完成前误删）：

1. **命令冻结**：`nebis eval` 分组全部 **20 个命令**（完整清单见 [§3.3 Group D](#group-dnebis-eval-cmd20-个--状态-frozen)）；其中 `today` 现状亦列为核心 help 入口（`7c43a47`），是否随 `eval` 冻结见 D2。
2. **源码模块冻结**（共 **29 个文件 / 7,648 行**，占 `packages/cli/src/` 34,564 行的 **22.1%**）：
   - `experiment.mjs`（569）、`pilot.mjs`（249）、`preflight.mjs`（171）、`roi.mjs`（129）、`impact.mjs`（485）
   - `cost.mjs`（315）、`tasks.mjs`（657）、`feedback.mjs`（440）、`sync.mjs`（289）、`sqlite-usage.mjs`（121）
   - `dashboard.mjs`（232）、`daily-evidence.mjs`（132）、`insights.mjs`（203）、`insights-html.mjs`（213）
   - `report.mjs`（939）、`report-html.mjs`（503）、`analytics.mjs`（606）、`outcomes.mjs`（78）、`compare.mjs`（122）
   - `lessons.mjs`（86）、`ranking.mjs`（269）、`today.mjs`（83）、`review-sampling.mjs`（112）、`savings.mjs`（74）
   - `score.mjs`（190）、`test-results.mjs`（35）、`usage-tasks.mjs`（96）、`boundaries.mjs`（154）
   - `reflection-usage.mjs`（96，当前挂在 `ops` 分组下的 DSH 复盘记账，同步冻结）
   - *注*：`exposure.mjs` 原暂不整文件冻结，因其曝光键工具与 `recall.mjs` 共享；Batch 7a 已拆出 `exposure-key.mjs`（`exposureKey`/`projectDigest`/`versionedId`/`appendExposure`/`exposureWindow`/`sessionHistory`），`recall.mjs` 改从新模块导入，`exposure.mjs` 仅剩统计逻辑（`buildEffects`）并保留原有 7 个 re-export，自 Batch 7a 起归入冻结范围；`exposure-key.mjs` 仍属活跃的导出记录/键模块。
3. **外部集成冻结**：
   - `packages/cli/src/gbrain.mjs`：不再新增任何 `gbrain` 专属路由、认证或 CLI 特性。
   - 禁止在 `packages/cli/src/` 中新增宿主专属命令或数据库解析器（如 `sync --tool <new-host>`）；新宿主一律优先走 `nebis mcp`、`nebis import` 或外置 `nebis-adapter.json` 插件。
4. **配置与 API 表面冻结**：
   - `packages/cli/builtin/defaults.json` 与 `packages/cli/src/api.mjs` 不再随意扩张；新增配置键或导出符号需在 PR 中说明其属于 L1/L2 活跃范围。

### 5.2 冻结期间的允许与禁止

| 允许（Review 可放行） | 禁止（Review 直接退回） |
| --- | --- |
| P0/P1 安全漏洞或数据损坏修复 | 新增 `eval` 子命令、指标字段或价格表/计费口径 |
| 导致 `npm test` 失败的回归修复 | 新增 BI 看板、HTML 报表模板或实验抽样策略 |
| 为隔离模块做的纯解耦拆分 | 在冻结模块中新增对 L1 写路径的反向依赖 |
| 弃用提示、文档同步与注释修正 | 在 `gbrain.mjs` 或核心代码中新增宿主特判 |

### 5.3 0.7.x 活跃投入范围（与冻结对照）

1. **12 个核心命令**的稳定性、易用性与 `--json` 契约。
2. **跨宿主与全员接入**：`nebis mcp`（3 工具）、`nebis import`、T0–T3 核验闭环（含 T2 `before-after`）。
3. **资产页体验与真实试用**：`nebis ui`（离线只读 HTML）与 `packages/cli/ui/server.mjs`（本机写回桥接），按 [pilot-feedback-template.zh-CN.md](../pilot-feedback-template.zh-CN.md) 持续让多个真实用户使用并积累资产。
4. **解耦与模块化**：`remote-provider/v1` 协议收口、`gbrain` 与宿主解耦、`cli.mjs`（2,942 行）按组拆分。

---

## 6. 分阶段里程碑与验证（0.7.x）

| 阶段 | 版本 | 核心交付 | 退出 / 验证门槛 |
| --- | --- | --- | --- |
| **Phase 0（已完成）** | `0.6.1` + `582f04e` | `ui`/`import`/`mcp`、`add`、T2 `before-after` 默认、12+4 默认 help、`COMMAND_GROUPS`、`remote-provider.mjs` + `remote-provider-dir.mjs`、`packages/cli/ui/server.mjs`、DSH 面板默认 Assets 页复用 `nebis ui --json`（`582f04e`）、本 RFC 落盘 | 现有 `npm test` 与 `p1-provider-ui-bridge.mjs` 通过 —— **已满足**：全量 0 失败（`smoke` 358/358、`attribution` 10/10、`panel` 94/94） |
| **Phase 1（契约收口与清理；Batch 1–3 已完成，2026-12-18，已随 `b192263` 提交）** | `0.7.0` | 修复 G3 协议文档缺口、G7 注释；清理 H6–H11 低成本宿主硬编码；`eval` 旧顶层别名与 `reflection-usage` 加非 `--json` 弃用提示（`reflection-usage` 在 `--json` 下也向 stderr 提示，stdout 仍纯 JSON）；加入冻结/零网络守卫单测（扫描 `src/` 与 `bin/`） | `npm test` 通过；`json-contract.mjs` 无破坏性变更；旧命令 100% 兼容 —— **已满足**：全量 `npm test` exit 0（Batch 4 迁出 gbrain 时同步更新了 `json-contract.mjs` 的 `provider: null` 契约） |
| **Phase 2（解耦与多用户试用；Batch 4–9 已完成代码项）** | `0.7.x` | 收敛 `adapters`/`setup`/`hook`/`export`（✓ Batch 5–6）；完成 G1–G2、G4–G6、G8–G9（`gbrain` 解耦，✓ Batch 4）；拆分 `cli.mjs` 单体与 `exposure.mjs` 共享 key（✓ Batch 7a/7b）；清理活跃 L1 中残留宿主白名单（✓ Batch 8）；L1→L3 边界收尾：共享原语拆出 + 剩余 L3 动态导入 + 传递闭包守卫（✓ Batch 9）；持续跟进多用户试用反馈并迭代核心体验（待真实用户） | `packages/cli/src/` 中 `gbrain` 引用归零（✓）；离线 `npm pack ./packages/*` 烟雾测试通过（✓）；完成多用户试用反馈（至少 **2–3 位研发 + 2–3 位职能**，**15–20 条真实高频复用资产**）——**待真实用户反馈，未完成** |
| **Phase 3（出口评审 · 待定）** | `0.7.x` 之后 | **不预设版本号**：基于多用户持续使用与资产积累数据，复盘最终长期定位；再另起 RFC 拍板 D1–D4（`eval` 迁出/删除、`today`/`feedback`、低层别名、`ui/server.mjs` 归属及多包独立发版） | 形成多用户复盘结论与新 RFC |

> **版本策略**：`0.7.x` 期间继续保持 8 个包共享同一版本号，不引入发版流水线破坏性改造；是否拆分为独立 SemVer 留待出口评审后决定。

---

## 7. 待拍板问题

| 编号 | 问题 | 备选方案 | 拍板时机 | 当前建议倾向 |
| --- | --- | --- | --- | --- |
| **D5** | `remote-provider/v1` 中 `publish` 与 `put` 如何统一？ | **A.** 统一保留 `publish`，废弃并移除 `put`<br>**B.** 同时保留 `publish` 与 `put` 别名 | **`0.7.0` 前**（解锁 G3） | **已拍板 A**（2026-12-18，随执行授权）：G3 已按 A 落地 |
| **D1** | `nebis eval` 20 个命令后续是迁出还是删除？ | **A.** 迁出为独立包 `@nebis/eval`（只读消费 `.nebis/`）<br>**B.** 删除并归档至独立 tag/分支 | **`0.7.x` 出口评审** | `0.7.x` 只冻不删，看多用户真实使用后再定 |
| **D2** | `today` 与 `feedback` 的归属？ | **A.** 整体随 `eval` 处置；`status` / `ui` 承担待审提案入口<br>**B.** 保留精简版 `today` 在 `asset` 或核心中 | **`0.7.x` 出口评审** | **待重议**：对齐后 `today` 已列为核心 help 入口（`7c43a47`），与 A 冲突；若要维持 A，需先从核心 help 收回 `today` |
| **D3** | 低层/机器调用命令（`hook`、`record`、`usage`、`reflect-submit`、`propose`）是否长期保留顶层兼容？ | **A.** 保留顶层别名，避免破坏已写入宿主配置的 Hook 命令与 Skill 正文<br>**B.** 迁为 `nebis ops <cmd>` / `nebis asset propose` | **`0.7.x` 出口评审** | **A**（对机器契约保持兼容，不在 `--help` 12 个核心命令中暴露） |
| **D4** | `packages/cli/ui/server.mjs` 的长期归属？ | **A.** 继续留在 `@nebis/cli` 包的 `ui/` 目录（不进 `src/`）<br>**B.** 拆为独立包 `@nebis/ui` | **`0.7.x` 出口评审** | **A**（零额外安装门槛，且已隔离在 `src/` 之外） |
