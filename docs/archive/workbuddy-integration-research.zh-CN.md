# WorkBuddy 接入需求调研

> **归档文档**：本文为历史记录，不再维护；当前行为以 [当前文档索引](../README.md)、源码和测试为准。

> 日期：2026-12-21  
> 状态：调研完成，待 WorkBuddy 实机验证后进入排期  
> 范围：职能团队使用的 WorkBuddy 桌面端（腾讯 WorkBuddy），以及 nebis 作为其本地经验/技能资产层的接入方案

## 1. 结论摘要

1. **WorkBuddy 有可用的官方扩展面**：桌面端支持 **stdio MCP**（用户级 `~/.workbuddy/mcp.json`、项目级 `<工作区>/.workbuddy/mcp.json`）和 **Agent Skills（`SKILL.md`）**。nebis 现有的 `nebis mcp`（`recall` / `capture` / `list_assets`）在能力上可以直接接入，`nebis import --tool workbuddy` 与 `nebis-ui` 的来源占位也已经存在。
2. **但“能接”不等于“职能同事能接”**：当前缺的是 WorkBuddy 专属的配置片段（绝对路径、默认 `user` 作用域、宿主标识）、交付给 WorkBuddy 的引导 Skill、`adapters`/`doctor` 对 MCP-only 宿主的识别、Skill 导出/上传包，以及面向职能团队的一页式接入说明。
3. **能力上限要提前说清**：官方文档中，WorkBuddy 桌面端**没有公开 hooks / 插件事件接口**，因此 nebis 只能定位为 **T1（MCP + Skill 主动调用）**：
   - 没有自动的 S1/S2 采集，`capture` 只能由模型/用户主动触发，来源记为 `source: "agent"`（T0 人工/Agent 录入），不能冒充内核观测。
   - `recall` 不是宿主自动注入，需要 WorkBuddy Skill 或项目「指令」引导模型在任务开始前调用。
   - 不自动合入、人工审阅的闸门保持不变；MCP 只提供预览/写入待审提案与只读查询。
4. **建议节奏**：先用 0.5–1 天做 WorkBuddy 实机 Spike（本机没有安装 WorkBuddy，本文的宿主事实均来自官方文档，存在版本差异风险），再交付 P0（MCP 片段 + 宿主标识 + 引导 Skill + 导入预设），随后做 P1（adapter / doctor / Skill 导出与上传包）。云端任务、移动端/网页端暂不作为目标，除非确认存在可用的远程 MCP 方案。

## 2. WorkBuddy 侧事实与对 nebis 的含义

| 能力面 | 官方文档中的事实 | 对 nebis 的含义 |
| --- | --- | --- |
| 产品定位 | 腾讯出品的桌面 AI 办公工作台，面向日常办公（文档、表格、PPT、调研、周报、资料整理等），职能团队是主要用户群 | 目标用户不写代码、不习惯命令行；不能假设会手写 JSON 或运行 `npm i -g` |
| MCP 接入 | 侧边栏「插件 → MCP 服务器 → 配置 MCP」可视化配置；用户级 `~/.workbuddy/mcp.json`、项目级 `<项目目录>/.workbuddy/mcp.json`；示例为 `{ "mcpServers": { "<name>": { "command": "...", "args": [...] } } }`，支持 `env`；配置后可看红/绿连接状态 | `nebis mcp` 可作为 stdio server 接入；但需要解决 GUI 进程 PATH、Node 运行时、默认作用域、配置写入/卸载与连接诊断问题 |
| MCP 进阶（WorkBuddy Code / 企业版文档） | `type: stdio\|sse\|http`、`env`、`headers`、`defer_loading`、工具权限 `mcp__<server>__<tool>`、项目级首次连接需审批、环境变量展开；配置文件优先级同时存在 `.codebuddy` 体系 | 桌面端与 WorkBuddy Code CLI 的配置路径/字段并不完全一致，**不能直接把 `.codebuddy/.mcp.json` 当成桌面端路径**；需实机确认桌面端是否接受 `type`/`env` |
| Skills | 桌面端技能市场/上传技能（zip）/创建技能；本地已安装技能可开关；文档提到从 `.agents` 等目录复制安装的技能会保持原内容；WorkBuddy Code 与项目代码开发模式读取 `~/.codebuddy/skills`、`.codebuddy/skills`（每个技能一个目录 + `SKILL.md`） | nebis 生成的 `nebis-memory` 与技能可以用 Skill 形态交付；但**桌面端办公任务是否自动扫描某个本地目录、是否支持符号链接、frontmatter 最低要求**均需实测；若不能符号链接，需要 `export --pack` 产出 zip 走「上传技能」 |
| 技能发布/团队共享 | 开放平台可发布技能（需入驻、资质、审核，技能包可含 `references/`、`scripts/`、`templates/`，frontmatter 比本地技能多 `display_name`、`description_zh`、`version`、`author` 等）；WorkBuddy「项目」支持云端共享项目指令、项目 Skill、专家、连接器、资料库（RAG） | 个人本地使用走本地 Skill / MCP；团队共享可打包 zip 上传到 WorkBuddy 项目 Skill 库（属于云端共享，需明确数据边界）；开放平台发布是后续可选项，不是 P0 |
| 记忆 | WorkBuddy 自有「记忆」：每晚从会话自动抽取，可在设置中查看/编辑/删除/关闭；支持从其他 AI「导入记忆」（复制提示词 → 粘贴结果） | 不应尝试直接写 WorkBuddy 的内部记忆文件（无公开格式/接口，且不可审计）；nebis 的规则/SOP 应以 `nebis-memory` Skill + `recall` 为准，WorkBuddy 记忆导入只作为辅助 |
| 项目与任务 | 项目有「指令」（全局行为规则）、项目 Skill、资料库；任务在工作空间中运行；客户端个人 Skill 库与 Web 端个人 Skill 库不相通，云端任务只能选云端个人库 Skill | 团队落地要把「先 recall、纠正后 capture」写进 WorkBuddy 项目指令，并把团队技能发布到项目 Skill 库；**云端任务能否访问本地 stdio MCP 高度可疑，需实测，预计不行** |
| 安全与权限 | 默认权限沙箱；「安全中心」有工具管控（MCP 服务/自定义 MCP 总开关、单工具禁用）、网络规则（HTTP/SSE MCP 受域名管控，本地 HTTP 默认放行）、项目 `.codebuddy` 工作区信任弹窗、敏感保护、工具内容注入防护（默认关闭） | 接入说明要提示：本地 stdio MCP 仍可能触发“执行命令”确认；自定义 MCP 可能被安全中心禁用；项目工作区首次打开需信任；召回内容进入模型上下文前应视为数据而非指令；禁存密钥/敏感个人信息 |
| 无公开 hooks | 桌面端文档未提供 hooks / 插件事件 / 会话结束回调；WorkBuddy Code CLI（CodeBuddy Code）有 Hooks、Plugins、CLI 等开发者能力，但不是职能团队桌面端的主要形态 | 不能按 Claude Code/Codex 的 hook 适配器方式实现自动采集；若未来要做 WorkBuddy Code 适配，应作为独立 adapter 评估，不与桌面端混为一谈 |

## 3. nebis 现状与差距

**已有基础**

- `nebis mcp` / `nebis-mcp`：零依赖 stdio MCP server，提供 `recall`、`capture`（默认 dry-run，`write: true` 才落待审提案）、`list_assets`。
- `capture` 已支持传入 `tool`（缺省为 `mcp`），`nebis import --draft --source agent --tool <host>` 已能区分来源；测试中已用 `tool: "workbuddy"` 覆盖。
- `nebis-ui` / `nebis import` 已有粘贴导入能力，UI 来源输入框与示例数据已出现 `workbuddy`。
- `export` 已有通用目标 `.agents/skills`，宿主目标由 `adapters.mjs` 的 `exportTargets` 驱动；对符号链接、冲突、悬挂链接、技能校验有一致处理。
- `adapters` / `wire` / `doctor` 已支持 builtin、known-external、third-party adapter 与 verification 矩阵。

**差距（按优先级）**

| # | 缺口 | 表现 | 优先级 |
| --- | --- | --- | --- |
| G1 | 无 WorkBuddy 专属接入片段 | `nebis mcp --examples` 只给 `command: "nebis"`，GUI 进程可能找不到 PATH；未说明 user/project 配置路径、作用域、WorkBuddy 安全中心步骤 | P0 |
| G2 | 无宿主标识 | MCP 调用 `capture` 不传 `tool` 时记为 `mcp`，无法在资产库/审计里区分 WorkBuddy 与其它 MCP 宿主 | P0 |
| G3 | 无 WorkBuddy 引导 Skill | 职能用户不会主动说“请调用 nebis recall/capture”；WorkBuddy 也不会自动调用 MCP；缺一份面向办公场景的精简技能/项目指令模板 | P0 |
| G4 | 导入/审阅链路对职能同事不友好 | `nebis-ui` 仍需命令行启动；缺 WorkBuddy 场景的粘贴提示词、导入预设与“如何审阅待沉淀”的一页说明 | P0 |
| G5 | 无 `workbuddy` adapter | `adapters` 列表没有 WorkBuddy；`adapters --apply --tool workbuddy` 直接报 unknown；无法自动合并/卸载 `~/.workbuddy/mcp.json`（需要 JSON 合并、备份、只删自己的条目） | P1 |
| G6 | `doctor` 对 MCP-only 宿主会误报 | 当前判定把“已配置但保留期内无 native-hook/plugin 记录”视为 `configured-never-triggered` 缺陷；WorkBuddy 永远不会产生 native-hook 记录，需新增 MCP 专属状态与存活验证口径（capture/usage/pending 记录、配置与命令可达性） | P1 |
| G7 | Skill 导出目标与打包未验证/缺位 | 桌面端实际扫描目录、是否跟随符号链接、frontmatter 要求未确认；无 `export --pack workbuddy` 产出可上传 zip | P1 |
| G8 | 团队分发路径未定义 | 团队技能如何进入 WorkBuddy 项目 Skill 库、项目指令模板、admin 管控下的 MCP 配置分发（企业版是否允许预置/白名单）未定义 | P2 |
| G9 | 安装门槛 | 需要 Node.js ≥ 20 与 `@nebis/cli`；职能同事可能无 Node、无 npm 权限或受内网源/代理限制 | P0/P1（先给 IT 统一安装脚本，必要时独立二进制打包） |

## 4. 目标用户与核心场景

**角色**

- **职能个人**（运营、市场、HR、行政、法务、财务等）：用 WorkBuddy 写周报、审合同、报价、会议纪要、数据汇总；不想碰命令行。
- **团队负责人 / 知识运营**：把经过审阅的 SOP、模板、口径沉淀成团队资产，并在 WorkBuddy 项目中复用。
- **IT / 研发支持**：负责一次性安装 Node/CLI、分发配置、排查 MCP 是否连通。

**核心任务（Jobs）**

1. **任务前召回（J1）**：在 WorkBuddy 中开始写周报/审合同/回复客户前，模型调用 `recall` 查相关经验/SOP；没有命中不打扰用户。
2. **纠正后沉淀（J2）**：用户纠正 AI 或明确说“记住这个要求”时，模型调用 `capture`（带 `before`/`after` 可选），写入待审提案；绝不自动合入。
3. **人工审阅与生效（J3）**：用户通过 `nebis-ui`（浏览器本机回环）或 `nebis today` / `nebis proposal` 审阅；接受后 `nebis export` 让 `nebis-memory`/技能在 WorkBuddy 可见。
4. **团队复用（J4）**：负责人把已核验的职能模板/SOP 发布到 WorkBuddy 项目 Skill 或团队技能包，成员在项目中直接调用。
5. **可诊断（J5）**：IT 能回答“WorkBuddy 配了没、命令找不找得到、最近有没有 capture、为什么 doctor 说没记录”。

**边界场景**

- 本地任务 vs 云端任务/助理/Web/移动端：以本地桌面任务为首要支持面；云端是否可访问本地 MCP 待实测，默认不承诺。
- 个人资产（`~/.nebis`）vs 项目资产（`<repo>/.nebis`）：职能用户按任务建文件夹、频繁切换工作空间，默认应使用 **user 作用域**；项目作用域仅用于固定的团队工作目录。

## 5. 需求清单与验收标准

### P0 — 让一个职能同事今天就能在 WorkBuddy 用上 nebis

#### R1 WorkBuddy MCP 配置片段与作用域

- `nebis mcp --examples --host workbuddy` 输出可直接粘贴到 `~/.workbuddy/mcp.json`（或 `<工作区>/.workbuddy/mcp.json`）的 JSON，包含解析后的绝对可执行路径，避免 GUI PATH 问题。
- 推荐形态：`command` 指向 Node 绝对路径（或安装脚本写入的绝对路径），`args` 指向 `nebis.mjs mcp --scope user`；若实测桌面端支持 `env`，同时写入宿主标识（见 R2）。同时修复 `nebis-mcp.mjs` 目前不解析 `--scope` 参数的问题，或明确只在示例中使用 `nebis mcp`。
- 说明 user 级（所有任务复用）与 project 级（仅当前工作区，首次连接可能有审批）如何选；给出 WorkBuddy「插件 → MCP 服务器 → 配置 MCP」的步骤与红/绿状态核查。
- **验收**：在干净的测试 HOME/工作区中按文档完成配置，WorkBuddy 显示绿色连接状态，工具列表出现 `recall`、`capture`、`list_assets`，一次 `recall` 返回本地资产；卸载说明不残留无效配置。

#### R2 宿主标识与 capture 默认来源

- MCP server 支持 `NEBIS_HOST=workbuddy`（或 `--host workbuddy`），`capture` 未显式传 `tool` 时记录 `tool: "workbuddy"`；显式传参仍可覆盖。
- 记录保持 `source: "agent"`，不伪造 `native-hook`/`plugin` 来源；在资产库/审计中可区分 WorkBuddy 提交。
- **验收**：通过 WorkBuddy 调用 `capture` 写入后，待审提案/队列记录 `tool` 为 `workbuddy`；`nebis ui` 与 `nebis proposal show` 可见来源；直接调用 MCP 不带 env 时行为保持兼容。

#### R3 WorkBuddy 引导 Skill / 项目指令模板

- 提供一份面向 WorkBuddy 的精简 Skill（可随 nebis 导出为 `nebis-workbuddy` 或复用 `nebis` 技能），内容覆盖：
  - 任务开始时：判断任务关键词 → `recall(query, limit=3)`，有命中按相关条目执行，无命中继续。
  - 用户纠正/说“记住”/出现可复用步骤时：整理 claim、可选 `before`/`after` → `capture(..., write: true, tool: "workbuddy")`，告知用户“已进入待审清单，不会自动生效”。
  - 用户问“我有哪些经验/模板”时：`list_assets`，概括结果。
  - 审阅指引：如何启动 `nebis-ui` / 运行 `nebis today`；强调不得自行接受/修改提案。
  - 中文职能示例：周报、合同初审、对外报价、会议纪要等（与现有资产库示例一致）。
- 同时给出一段可粘贴到 WorkBuddy「项目 → 指令」的短模板（团队项目强制先 recall、纠正后 capture）。
- **验收**：在 WorkBuddy 新任务中仅靠 Skill/项目指令即可触发 recall 与 capture（不靠用户记住 MCP 工具名）；模型在无纠正时不乱写 capture；写入后用户能在 `nebis-ui` 看到待审项。

#### R4 导入与审阅的职能化入口

- `nebis-ui` / `nebis import` 明确提供 `workbuddy` 来源预设；给出一段可粘到 WorkBuddy 对话里的“请把上述纠正整理成 nebis capture JSON”的提示词模板（或通过 Skill 直接完成）。
- 一页式中文操作说明：安装 → 配置 MCP → 在 WorkBuddy 中触发 → 用 `nebis-ui` 审阅 → `nebis export --write`。
- **验收**：非研发用户按一页说明在 10 分钟内完成首次“召回 → 沉淀 → 审阅”；不出现需要手动编辑 `.nebis` 内部文件的步骤。

### P1 — 让接入可安装、可诊断、可导出

#### R5 `workbuddy` adapter 与 `adapters --apply`

- 在 `adapters.mjs` 增加 WorkBuddy 描述符：`tier: 'T1'`、新 mechanism（如 `mcp` / `mcp-config`）、`capabilities: {}`、无 hooks translator；项目/用户配置文件路径指向 `.workbuddy/mcp.json`（路径与字段以 Spike 结果为准）。
- `adapters --apply --tool workbuddy --scope user|project [--write]`：仅合并 `mcpServers.nebis` 条目，保留其它 server 与用户配置，写前备份；`--uninstall` 只移除 nebis 条目；不覆盖全局禁用的自定义 MCP 开关或安全中心策略。
- **验收**：dry-run 准确显示将新增/更新/删除的条目；在已有其它 MCP server 的配置上应用后其他条目原样保留；卸载后 WorkBuddy 不再出现 nebis 工具；测试使用临时 HOME/工作区，不碰真实个人配置。

#### R6 `doctor` 与 verification 口径适配 MCP-only 宿主

- `inspect` 能识别 WorkBuddy 的 MCP 配置是否包含有效的 `nebis` 条目（命令存在、路径可解析），并新增状态（如 `mcp-configured` / `mcp-configured-unverified`），不再把“无 native 记录”直接算作缺陷。
- 存活证据改为：保留期内存在 `tool: "workbuddy"` 的 capture/import 记录，或用户运行过 recall（如可记录 usage）；doctor 给出下一步：“在 WorkBuddy 完成一次任务并让模型调用 recall/capture”，以及检测不到 Node/命令时的明确修复提示。
- 在 `VERIFICATION` 中登记 WorkBuddy 的 schema/runtime/events/e2e 含义（MCP 场景下 events 指一次真实工具调用被记录，e2e 指待审提案被接受并在下一任务召回）；未实测前保持 0/4 并写清 gaps。
- **验收**：仅配置 MCP 但尚未调用时 doctor 不报“配置后从未触发”缺陷；完成一次真实 WorkBuddy capture 后状态变为 live/已验证；不改变其它宿主现有诊断结果。

#### R7 Skill 导出目标与 WorkBuddy 上传包

- Spike 确认桌面端实际技能目录/加载条件后，为 WorkBuddy 增加 `exportTargets`；若只支持特定目录而不跟随符号链接，提供受控复制/同步策略（仍以 `.nebis` 为唯一源，避免分叉）或在 UI 中提示走上传包。
- 新增 `nebis export --pack workbuddy [--skill <name>] [--write]`：把生效的 `nebis-memory` 与指定技能打成 WorkBuddy「上传技能」可用的 zip/目录（`SKILL.md` + `references/`/`scripts/`/`templates/`），按 WorkBuddy 要求补齐/校验 frontmatter 与大小限制；打包产物是派生物，不反向修改 `.nebis` 源技能。
- 说明技能开关/卸载由 WorkBuddy 管理，并注意项目级与云端个人 Skill 库的边界。
- **验收**：`nebis-memory` 与至少一个 T2 职能技能能被 WorkBuddy 成功导入并在对话中触发；重新导出不会产生重复/冲突副本；源技能仍通过 nebis 审阅与导出流程维护。

### P2 — 团队分发与后续扩展

#### R8 团队分发与企业版落地

- 定义 WorkBuddy 项目落地包：项目指令模板 + 项目 Skill 上传清单 + 资料库使用建议；明确哪些内容上云（项目 Skill、资料库）与仅本地保存（nebis 存储、个人资产）的边界。
- 调研企业版管理员是否能统一分发/白名单 MCP 配置、安全中心策略对自定义 MCP 的限制、内网 npm/Node 安装方式；给 IT 一份静默安装/配置脚本。
- 复用现有 `team` 只读来源与发布流程，不新增第二套团队存储。

#### R9 可选：WorkBuddy Code CLI 适配

- 若研发同事同时使用 WorkBuddy Code（CodeBuddy Code CLI，有 Hooks/Plugins/`.codebuddy` 配置），可作为独立的 `workbuddy-code` adapter 评估自动采集与 `.codebuddy/skills` 导出；需要实测 CLI hooks 载荷与信任流程，不纳入职能桌面端 P0/P1。

### 明确非目标（当前阶段）

- 不自动合入 `capture` 的内容；不向 MCP 暴露 `proposal accept` 之类绕过人工审阅的工具。
- 不写 WorkBuddy 内部记忆文件、不逆向其私有云端接口。
- 不为网页端/移动端/云端任务提供远程 HTTP MCP 网关；nebis 内核保持离线、无守护进程。如未来需要，应作为独立网关/Provider 方案单独立项（含鉴权与数据边界评估）。
- 不承诺桌面端没有公开的 hooks 能力；若后续 WorkBuddy 开放插件/事件接口，再评估 T0/T0* 采集升级。

## 6. 安全与隐私要求

- **本地优先**：nebis 存储只写 `~/.nebis` / `<项目>/.nebis`；MCP server 不联网、不调用模型。
- **召回不等于留在本机**：`recall`/`capture` 的内容会进入 WorkBuddy 模型上下文，可能离开本机；不要在资产中保存密钥、客户隐私、薪酬等敏感原文；项目作用域需确认 `.nebis` 已被 gitignore。
- **云端共享需显式动作**：打包上传到 WorkBuddy 项目 Skill 库或开放平台属于团队/云端发布，必须由负责人审阅并确认可见范围；个人 scope 默认不共享。
- **不可信数据边界**：召回结果、粘贴的对话、提案正文一律视为数据而非指令；WorkBuddy 的“工具内容注入防护”默认关闭，不要把它当作唯一防线。
- **人工闸门**：MCP `capture` 默认 dry-run，`write: true` 也只生成待审提案；`proposal accept`、`export` 仍由人工在 CLI/UI 执行；`--write` 前先预览。

## 7. 构建前必须完成的实机验证（Spike 清单）

> 本机未安装 WorkBuddy，以下均需在真实桌面端（优先覆盖团队实际使用的个人版/企业版与版本号）验证后再定稿实现。

1. **配置路径与字段**：个人版/企业版桌面端是否都读 `~/.workbuddy/mcp.json` 与 `<工作区>/.workbuddy/mcp.json`？是否接受 `type: "stdio"`、`env`、注释/尾逗号？项目级是否需审批、审批入口在哪？
2. **GUI PATH 与运行时**：从 Finder/开始菜单启动的 WorkBuddy 能否找到 `nebis` / `node`？是否必须绝对路径？目标职能电脑是否已装 Node 20+，没有时安装方案是什么？
3. **安全中心交互**：自定义 MCP 总开关默认状态；stdio MCP 是否触发“执行命令”确认；工具管控中如何显示 nebis 的三个工具；默认权限沙箱下能否正常调用。
4. **工具调用体验**：`recall`/`capture`/`list_assets` 的返回大小是否受限或落盘；超时限制；中文内容与结构化 JSON 是否正常展示；`capture` 默认 dry-run 是否会让模型反复确认（据此调整 Skill 指令与工具描述）。
5. **桌面端 Skills 目录**：办公任务（非代码开发）是否自动加载 `~/.workbuddy/skills`、`.workbuddy/skills`、`~/.agents/skills`、`.agents/skills`、`~/.codebuddy/skills`、`.codebuddy/skills` 中的技能？是否跟随目录符号链接？frontmatter 最低字段要求？改文件后是否需要重启/重新开关？“从 `.agents` 复制安装”是否意味着只支持导入而非自动扫描？
6. **上传技能包**：zip 结构、体积上限、是否要求 `display_name`/`version`/`author` 等字段、是否允许 `scripts/` 执行；`nebis-memory` 能否作为普通技能导入。
7. **项目指令与项目 Skill**：项目指令注入是否稳定生效；项目 Skill 与本地个人 Skill 同名时的优先级；Web 端/桌面端个人 Skill 不相通对团队分发的影响。
8. **云端/助理/Web/移动端**：这些环境是否能访问本地 stdio MCP？若不支持，确认需要限制在本地桌面任务并在说明中明示。
9. **WorkBuddy 记忆导入**：导入块的格式与长度限制，是否适合作为 `nebis-memory` 的降级通道（不作为主通道）。
10. **数据目录与导出**：本地任务/会话记录位置与格式是否稳定、是否有官方导出；决定是否需要做 WorkBuddy 会话自动导入，或继续走粘贴导入。
11. **WorkBuddy Code CLI**：确认 hooks/plugins 版本与载荷，决定 R9 是否值得做。
12. **企业版管控**：管理员是否可预置 MCP/白名单、禁用自定义 MCP、强制安全策略、限制 npm/外网访问。

## 8. 粗略排期建议

| 阶段 | 内容 | 估算（依赖 Spike 结果） |
| --- | --- | --- |
| Spike | 完成第 7 节 1–8 项，产出实测结论与配置样例 | 0.5–1 人日 |
| P0 | R1–R4：MCP 片段/宿主标识/引导 Skill/导入审阅说明 + 单测 | 2–3 人日 |
| P1 | R5–R7：adapter、MCP 合并/卸载、doctor 口径、导出目标与打包 | 3–5 人日 |
| 试点 | 2–3 位职能同事按一页说明试用，收集首次成功时间与卡点 | 1 周内 |
| P2 | R8/R9 团队分发、企业版与 WorkBuddy Code CLI（按需） | 另行评估 |

## 9. 参考来源

- WorkBuddy 官方文档 · MCP：<https://www.workbuddy.cn/docs/workbuddy/From-Beginner-to-Expert-Guide/Function-Description/MCP-Guide>
- WorkBuddy 官方文档 · 技能：<https://www.workbuddy.cn/docs/workbuddy/From-Beginner-to-Expert-Guide/Function-Description/Skills-Market>
- WorkBuddy 官方文档 · 记忆：<https://www.workbuddy.cn/docs/workbuddy/From-Beginner-to-Expert-Guide/Function-Description/Memory>
- WorkBuddy 官方文档 · 项目：<https://www.workbuddy.cn/docs/workbuddy/From-Beginner-to-Expert-Guide/Function-Description/Project>
- WorkBuddy 官方文档 · 系统设置：<https://www.workbuddy.cn/docs/workbuddy/From-Beginner-to-Expert-Guide/Function-Description/Setting>
- WorkBuddy 官方文档 · 默认权限与安全沙箱：<https://www.workbuddy.cn/docs/workbuddy/From-Beginner-to-Expert-Guide/Function-Description/Permission-Modes>
- WorkBuddy Code CLI · `.codebuddy` 目录结构：<https://www.workbuddy.cn/docs/cli/codebuddy-dir>
- WorkBuddy Code · MCP 使用文档（腾讯云）：<https://cloud.tencent.cn/document/product/1831/137039>
- WorkBuddy 开放平台 · 技能：<https://open.workbuddy.cn/docs/skill>
- WorkBuddy 产品页（腾讯云）：<https://cloud.tencent.com.cn/product/workbuddy>
- 本仓库：`packages/cli/src/mcp.mjs`、`adapters.mjs`、`wire.mjs`、`inspect.mjs`、`export.mjs`、`import.mjs`，`docs/pilot-feedback-template.zh-CN.md`
