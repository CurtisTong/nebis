# nebis 产品可用性与能力补齐任务拆解（2026-12-26）

| 字段 | 内容 |
| --- | --- |
| **文档编号** | PLAN-2026-12-26-PRODUCT-CAPABILITY |
| **状态** | Active（P0-01、P0-02、P0-03、P0-04、P0-05、P0-06、P0-07、P0-08、P0-09 均已完成，P0 任务全部完成；P1-01、P1-02、P1-03、P1-04、P1-05、P1-06、P1-07、P1-08 已完成；P1-09 文档与守卫已完成，真实用户试用反馈尚未收集，验收项待补；P1-04 为真实宿主+回环模型桩，P1-06 为文档+样例演练，真实团队试点反馈仍未收集） |
| **编写日期** | 2026-12-26 |
| **基线** | `e30903d`（工作区另含 SPEC-17 未提交实现） |
| **承接文档** | [PLAN-2026-12-26-POST-PHASE2](./plan-2026-12-26-post-phase2-adoption-and-phase3.zh-CN.md) · [RFC-0002](./rfc-0002-long-term-positioning-and-slimming.zh-CN.md) · [RFC-0003](./rfc-0003-agent-skills-trust-positioning.zh-CN.md) · [SPEC-10](./spec-10-knowledge-decay-scope-and-retirement.zh-CN.md) ~ [SPEC-17](./spec-17-skill-package-integrity-and-audit-chain.zh-CN.md) |
| **适用对象** | 维护者、试点负责人、后续 SPEC 编写者与文档维护者 |

> **本文档做什么**：确认“能用 / 有用 / 可信”能力方案的边界调整，把 P0/P1/P2 拆成可执行、可验收、不重复既有 SPEC 的任务，并明确每项任务与现有实现的差距。
>
> **一句话结论**：不重构、不新增顶层命令、不扩张策略面；先补齐安装、诊断、首次闭环、Recall 契约、数据恢复、真实宿主证据与版本矩阵，再按试点反馈推进知识生命周期与质量增强。阶段 1→2 采用门槛验证（轨道 A）继续按原计划执行。

---

## 1. 方案调整确认

### 1.1 保留的总体判断

1. **三个目标不变**：能用（可独立安装、配置、接入并完成日常使用）、有用（可靠积累、管理、检索和复用知识）、可信（来源、验证、准入、变更、撤销可追踪、可审计）。
2. **优先级不变**：P0 修复推广阻塞项；P1 在试点期间按证据增强；P2 暂缓，不阻塞初期推广。
3. **核心原则不变**：不能把“支持某个 Agent”理解为配置文件能生成；正式承诺必须包含真实宿主触发、采集、处理和返回结果的证据。

### 1.2 对原方案的六项边界调整

| 调整 | 原方案表述 | 确认后的处理 |
| --- | --- | --- |
| **1. 并入既有路线，不另起一套规划** | 独立列出 P0/P1/P2 能力清单 | [POST-PHASE2 计划](./plan-2026-12-26-post-phase2-adoption-and-phase3.zh-CN.md) 的轨道 A（采用门槛试点）仍是 P0 主线；本计划的 P0 作为轨道 B 的明确任务清单执行；P1 中不扩张策略面的部分可与试点并行；任何扩张策略字段或命令面的工作必须先过阶段 1→2 门槛并另立 SPEC/RFC。既有 Track C 的整包完整性（SPEC-17）已实现，不重复排期。 |
| **2. 两条价值工作流 + 共享底座** | Knowledge Lifecycle 与 Skill Trust Lifecycle；共享 Kernel、Policy、Evidence、Audit、Storage | 对外文档改为“两条核心价值工作流 + 共享信任/审计底座”。现有 README 的 `Trust / Learn / Audit` 三个工作流重新归类：`Learn → Knowledge Lifecycle`、`Trust → Skill Trust Lifecycle`、`Audit` 升级为共享底座能力，不再与两条价值工作流并列。命令面不变。 |
| **3. 统一知识状态但不改存储枚举为第一优先** | 统一为 Captured/Proposed/Verified/Active/Expiring/Paused/Archived/Revoked | 先建立**对外状态投影层与转换规则**，保持现有 `memory.jsonl`、提案与技能存储枚举向后兼容，不做一次性数据迁移。将 `Verified` 从互斥生命周期状态中拆出，作为**正交的验证属性/验证等级**与生命周期状态并列展示，避免把“已验证”误读为“已启用且正确”。映射见 §1.3。 |
| **4. Recall 契约采用叠加字段** | 返回理由、适用范围、来源/版本、状态、提示与反馈 | 以 `recall --json` / `--preview` 的叠加可选字段落地，先定义 SPEC 再实现；不改变默认召回文本与上下文预算，不引入网络、模型或向量检索。旧字段保持兼容。 |
| **5. 验证等级与 T0–T3 分开** | 结构验证 / 行为验证 / 效果验证 | 保留 T0–T3 作为提案风险与闸门档位；新增 L1 结构验证、L2 行为验证、L3 效果验证作为“证明能力”标签。现有 `beforeAfter` 仅证明材料存在且不同（L1），不等于执行过行为验证；`replay run` 属于规定任务上的 L2；基线对照 benchmark/真实任务评估才是 L3。所有 CLI/文档/报告标注必须一致。 |
| **6. 文档结构与命名适配仓库惯例** | 新增 `docs/product/problem-scenarios.md` 等四份英文名路径 | 保持四份新文档的分工，但统一为仓库现有的 `.zh-CN.md` 命名：`docs/product/problem-scenarios.zh-CN.md`、`docs/product/known-limitations.zh-CN.md`、`docs/guides/first-value.zh-CN.md`、`docs/testing/product-validation.zh-CN.md`；根 README 中英文保持同步。原清单中的 Doctor States、Capability Tiers、Daily Workflows 等在当前仓库多数是 README 章节而非独立文件，**优先原地修订，不重复造文档**。 |

### 1.3 统一知识状态投影（确认口径）

| 对外状态 | 现有内部表示（兼容读取） | 说明 |
| --- | --- | --- |
| `Captured` | 队列/观测记录（尚未形成提案或知识条目） | 已采集、未审核 |
| `Proposed` | 待审提案 `pending`、草稿记忆 `proposed`、待审技能提案 | 已形成待审核对象 |
| `Active` | 记忆 `lifecycleOf === "active"` 且已合入；技能已合入且未退役 | 正式启用，可参与召回 |
| `Expiring` | 记忆 `active` 且命中 `expiring-soon`（`validUntil` 在窗口内） | 即将过期，需要复核 |
| `Paused` | `knowledge govern --action pause` / 记忆暂停状态 | 暂停使用，不参与自动召回 |
| `Archived` | 记忆 `retired` / `superseded` 或归档操作；技能退役/归档 | 已归档，保留审计与回滚依据 |
| `Revoked` | 提案 `rolled_back`、回滚/撤销状态、技能撤销 | 已撤销，不允许继续使用 |

**正交属性（不混入生命周期枚举）**：验证等级（L1/L2/L3 与具体证据状态）、适用范围（项目/技术栈/任务类型/when/notWhen）、风险与冲突提示。文档与 CLI 输出必须明确：`Verified` 不代表内容一定正确；签名有效不代表内容安全；`Active` 不代表适用于所有项目；被 Recall 找到不代表应该被 Agent 采用。

---

## 2. 基线能力核查（避免重复建设）

| 能力 | 已有实现/文档 | 当前差距（本计划要补的） |
| --- | --- | --- |
| 安装与初始化 | README 安装章节、`setup` / `init`、本地打包验证片段 | 全局安装与 `npx` 入口、包名与命令路径需要统一口径并自动化验证；首次价值路径未独立成指南 |
| Doctor 诊断 | `doctor` verdict、`--json`、`explain`、`--json` 稳定 `errorCode` | 缺少结构化的 `原因 / 影响 / 修复建议 / 下一步命令`，常见故障未与恢复手册一一对应 |
| Agent Host 接入 | `adapters.mjs` 单一事实源、验证矩阵、`e2e-hosts` / `e2e-host-consistency` 夹具测试 | 正式承诺等级未与实测证据强绑定；Cursor 仍标 T0 但本地未实测，ZCode 事件/E2E 未实测；夹具 E2E 不能当作真实宿主 E2E |
| 首次使用闭环 | `demo`、`add`、`import`、`today`、`proposal`、`export`、`recall` | 缺少从安装到首次 Recall 的完整剧本与 15 分钟实测验收；演示不等于真实宿主采集 |
| Recall 可解释性 | `recall --preview --json` 已有选择、跳过与排序原因；`ranking` 字段 | 缺少逐条知识的来源、版本、适用范围、生命周期状态、过期/冲突/风险提示及反馈入口 |
| 数据安全 | `--write` 预览、`.bak`、事务日志恢复、账本修复/隔离、`gc` 保留策略 | 缺少用户级备份/恢复流程与演练验证；误操作保护边界未集中说明 |
| 错误恢复 | `doctor`、事务恢复、账本修复、`--json` 错误码、`explain` | 缺少按失败场景组织的统一恢复手册与回归测试覆盖清单 |
| 版本兼容 | 各包版本、适配器 `testedVersion` / `testedAt`、SPEC-01 矩阵同步测试 | 缺少 CLI / 插件 / 宿主 / Node 的集中兼容矩阵与自动一致性检查 |
| Knowledge Lifecycle | `lifecycleOf`、提案状态、`knowledge govern`、SPEC-10 衰减模型 | 对外统一状态投影与转换规则未定义；Captured/Verified 等概念未在 CLI/文档统一 |
| Recall 质量 | 混合召回、技术栈过滤、任务类型预算、冲突过滤、离线基准 | 质量口径与效果验证尚未与 L1/L2/L3 标签打通；重复知识发现与冲突提示仍可加强 |
| 跨 Agent 知识复用 | SPEC-17 三宿主一致性夹具测试 | 缺少真实 Claude Code / Codex CLI / opencode 之间的迁移、导出与召回验证 |
| Replay / 验证 | T0–T3 风险档位、replay 隔离、SPEC-12 离线基准 | 未区分结构/行为/效果三级验证；基线对照与结果记录方式需要文档化 |
| 团队知识治理 | SPEC-06~08、SPEC-15~17、团队 Git 仓库契约 | 机制已有；缺口主要是真实试点证据与多团队协作规范文档，不在门槛前扩张策略面 |
| 知识维护 | `knowledge` 衰减、`conflicts`、`stale`、`health`、`corrections` | 重复知识发现与统一维护动作闭环仍需补强 |
| 用户反馈 | `pilot-feedback-template.zh-CN.md`、`usage` / `health` / `improve` | 缺少把采用、拒绝、纠正、失败反馈写入本地知识改进流程的明确闭环 |
| 使用体验 | 现有 README 与 `SKILL.md` | 缺少场景化指南与降低概念负担的任务导向文档 |

---

## 3. P0 任务拆解（推广前必须完成）

### 3.1 任务表

| 编号 | 任务 | 主要交付 | 依赖 | 验收标准 |
| --- | --- | --- | --- | --- |
| **P0-01** | 安装与初始化统一 | 统一包名/命令/依赖说明；固定全局安装与 `npx` 两条路径；`nebis init` / `setup` 前置说明；把 README 的本地打包验证片段固化为自动检查 | 无 | 新用户在隔离临时目录按文档完成安装、`--version`、`init`、`demo`/接入，无文档外步骤；中英文命令一致；自动化验证通过 |
| **P0-02** | Doctor 可执行诊断 | 在 `doctor --json` 与文本输出中为常见 verdict/defect 提供结构化原因、影响与修复建议（例如 `nextCommand`/`remediation` 字段）；中英文同步；保持旧字段兼容 | P0-01 | 覆盖 `not on PATH`、`configured-never-triggered`、`mcp-config-invalid`、`present-but-unconfigured`、事务卡住、账本残缺/链失败等场景；测试断言可执行修复命令与退出码 |
| **P0-03** | 错误恢复矩阵与运营手册 | 建立安装失败、Hook 未触发、MCP 配置无效、导出退出码 `3`、事务未完成、账本/记忆损坏、权限/锁超时等场景的故障表与逐步恢复命令；从 Doctor 输出链接到对应条目 | P0-02 | 每个主要失败路径都有症状、原因、影响、恢复步骤、验证命令；关键路径有隔离临时目录回归测试 |
| **P0-04** | 数据安全：备份、恢复与误操作保护 | 给出 store（`.nebis/`、`~/.nebis/`）备份/恢复规程与可重复演练；核对现有 `--write` 预览、`.bak`、事务恢复、账本修复/隔离、`gc` 保护边界；如需新增命令，只能扩展既有 `ops` 命令并先修订 RFC-0002，不得新增顶层命令 | 无 | 模拟损坏后能恢复记忆、提案、技能、账本与配置；恢复流程先预览后确认；不会静默覆盖更新数据；不备份锁文件与临时文件 |
| **P0-05** | Recall 结果契约 | 定义并实现 `recall --json` / `--preview` 叠加字段：知识 ID/内容、召回理由、适用范围、来源与版本/审核记录、生命周期状态、冲突/过期/风险提示、可选反馈记录；默认文本与预算不变 | 无（契约先立 SPEC） | 返回字段有稳定 schema 与兼容测试；旧消费者无需修改；`--preview` 不产生 exposure 副作用；无网络/模型调用 |
| **P0-06** | 宿主支持等级与真实 E2E 证据 | 明确三个首批稳定试点宿主（Claude Code、Codex CLI、opencode）；区分“正式承诺 / 已验证辅助 / 预览（仅配置生成）/ 未验证”；同步 `adapters.mjs`、README 矩阵与 `docs/testing/product-validation.zh-CN.md`；为每个正式承诺宿主记录真实宿主版本、日期、命令与脱敏证据 | 无 | 每个正式承诺宿主都有真实触发、采集、处理、返回结果证据；Cursor 等未实测宿主不再以 T0 承诺展示；夹具测试不冒充真实 E2E |
| **P0-07** | 版本兼容矩阵 | 维护 CLI、各插件包、宿主与 Node 版本的兼容矩阵；补充包间版本关系与已知限制；增加矩阵与 `package.json`/适配器元数据一致性测试 | P0-06 | 每个正式支持组合都有验证记录（版本+日期）；不兼容或未验证点明确标注；文档与适配器元数据测试通过 |
| **P0-08** | 首次使用闭环与 15 分钟验收 | 新增 `docs/guides/first-value.zh-CN.md`：从安装到 Capture → Proposal → Review → Recall 的真实端到端剧本（`add`/`import`/`today`/`proposal`/`export`/`recall`，不局限于 `demo`）；包含成功判定与常见卡点；修订 README Quick Start | P0-01、P0-02、P0-05 | 新用户在隔离 `HOME` 下按指南完成首次有效闭环；记录实测耗时与阻塞点，目标 15 分钟内；文档中的命令均可在当前版本复现 |
| **P0-09** | P0 文档同步 | 原地修订 README.md / README.zh-CN.md 的问题定位、适合谁、价值、Quick Start、Install、Doctor States、Capability Tiers、Known Limitations、Verifying on a Real Host；新增 `docs/product/known-limitations.zh-CN.md`、`docs/testing/product-validation.zh-CN.md`；更新 `docs/README.md` 索引 | P0-02 ~ P0-08 | 中英文定位、能力与限制一致；所有对外表述区分“已核验/未验证/启发式发现/未观测”，不宣称技能安全或通用运行时监控；无文档外命令 |

### 3.2 P0 推荐执行顺序

```text
基线确认（§1–§2，本文件）
  ├─> P0-01 安装与初始化 ──> P0-08 首次闭环 ──> P0-09 P0 文档同步
  ├─> P0-02 Doctor 诊断 ──> P0-03 错误恢复手册 ──> P0-09
  ├─> P0-04 数据安全备份/恢复 ──> P0-03 / P0-09
  ├─> P0-05 Recall 契约 ──> P0-08 / P0-09
  └─> P0-06 宿主等级与真实 E2E ──> P0-07 版本矩阵 ──> P0-09
```

- P0-01、P0-02、P0-04、P0-05、P0-06 可并行推进；P0-03、P0-07、P0-08、P0-09 在各自依赖完成后收口。
- 每个代码任务完成时同步对应测试与中英文文档；不把文档完成当作功能或真实宿主验证完成。
- P0 期间**不扩张策略字段、不新增顶层命令、不改默认自动合入策略、不削弱任何既有硬栅栏**。

---

## 4. P1 任务拆解（试点期间按证据增强）

> 进入条件：不阻塞 P0 与轨道 A；涉及新策略字段、新命令或改变默认行为的任务，必须等阶段 1→2 采用门槛达成后另立 SPEC/RFC。

| 编号 | 任务 | 增强方向与交付 | 验收/证据 |
| --- | --- | --- | --- |
| **P1-01** | 统一知识状态转换规则 | 基于 §1.3 投影层编写 SPEC：生命周期与验证属性正交展示、状态转换表、回滚/归档/撤销语义、CLI 输出与 UI 一致性；不改存储格式 | 转换表测试覆盖各内部状态映射；文档明确 `Verified`/`Active`/Recall 命中各自不代表什么 |
| **P1-02** | Knowledge Lifecycle 闭环补全 | 对照 Capture → Reflect → Propose → Verify → Review → Recall 逐段找出缺环，补足状态呈现与操作入口；复用现有 `add`/`import`/`record`/`reflect`/`propose`/`proposal`/`knowledge`/`export`/`recall` | 端到端剧本覆盖每个阶段与失败回退；零提案、拒绝、回滚路径均有测试 |
| **P1-03** | Recall 质量与冲突/过期处理 | 优化相关性、适用性、冲突与排序口径；在现有离线基准上固定指标与回归门禁；增强重复知识/冲突/过期提示；不引入模型或向量检索 | 基准对比可复现；冲突与过期知识不被误召回；质量变化有前后数据记录 |
| **P1-04** | 跨 Agent 知识复用验证 | 在真实 Claude Code / Codex CLI / opencode 中验证同一经验迁移、导出、命中与不回退；记录差异与限制；将夹具测试与真实宿主证据分开标注 | 三宿主有真实迁移/复用记录；失败场景有明确诊断与文档说明 |
| **P1-05** | Replay 与三级验证契约 | 将 L1 结构 / L2 行为 / L3 效果标签落到输出与文档；明确 T0–T3 与 L1–L3 的区别；记录基线、对照组、任务与结果；补齐 Replay/Promotion 文档 | 每个验证声明可追溯到标签与证据；L1 不被写成行为或效果证明；基线对照流程可复现 |
| **P1-06** | 团队知识治理补强 | 基于 SPEC-06~08/15~17 补齐多团队目录、审核权限、变更流程与共享规范文档；只在试点反馈证明必要时补实现，不扩张策略面 | 多团队协作流程有文档与样例仓库验证；权限/变更边界有测试或演练记录 |
| **P1-07** | 知识维护 | 增强重复知识、冲突知识、过期知识的发现与统一处理路径；与生命周期状态和治理动作对齐 | 重复/冲突/过期样例能生成可审阅建议；处理动作先预览、需确认、留审计 |
| **P1-08** | 用户反馈纳入知识改进 | 将采用、拒绝、纠正与失败反馈通过本地 `usage`/`health`/`improve`/`corrections` 流程回收为可审阅改进项，不自动改知识、不联网 | 反馈到改进项的链路可追踪；不改变默认排序或自动合入策略；有端到端测试 |
| **P1-09** | 场景化使用体验与文档 | 新增 `docs/product/problem-scenarios.zh-CN.md`；原地修订 Daily Workflows、Adoption Paths、Knowledge Levels、Replay/Promotion、Retention/Audit 章节；区分个人、团队、多 Agent 采用路径 | 每个场景有适用/不适用说明与可复现命令；命令与概念负担有用户试用反馈 |

---

## 5. P2 暂缓清单（不排期、不阻塞推广）

以下方向与现有 RFC-0002/0003 非目标一致，保持暂缓；只有出现真实需求与证据后才另立评估/RFC：

- 更多 Agent 适配器（先稳定首批试点宿主与已实测宿主）；
- 云端同步与跨团队云服务（先验证本地与 Git 协作）；
- 高级语义检索 / embedding / 向量库（先证明现有 Recall 价值）；
- 自动知识生成（保留人工审核）；
- 运行时安全监控 / C4 运行时权限符合性（在宿主提供执行证据来源前不承诺）；
- 完整管理 UI（先完善 CLI 与基本工作流）；
- 既有轨道 C 中的扫描结果适配与执行证据接入继续仅作门槛后的评估项，不在本轮直接实现。

---

## 6. 统一完成定义（Definition of Done）

1. 代码任务有对应自动化测试，使用隔离临时目录与独立 `HOME`/`USERPROFILE`；跨包改动在根目录跑 `npm test`。
2. 文档任务同步更新 `README.md`、`README.zh-CN.md`、受影响 SKILL/README 与 `docs/README.md` 索引，中英文定位、能力与限制一致。
3. 任何“支持/已核验/已验证”声明都必须能指向真实证据或明确标注 `未验证`；夹具、demo、静态检查不得冒充真实宿主 E2E 或效果验证。
4. 保持离线内核：零网络、零模型调用、零常驻进程；不新增默认顶层命令；不破坏既有 `--json` 契约。
5. 涉及策略面或命令面的改动先更新 RFC/SPEC，并保留失败退出码与审计记录。

---

## 7. 状态跟踪

| 任务 | 状态 | 依赖 | 证据/链接 | 备注 |
| --- | --- | --- | --- | --- |
| P0-01 安装与初始化统一 | 已完成（2026-12-27） | 无 | `scripts/verify-install.mjs`、`npm run verify:install`、根 README 与 `packages/nebis/README*.md`、`packages/cli/README*.md` | 两条路径在隔离 `HOME` 下自动验证；npx 文档补齐 `--write` 与显式 `--command` |
| P0-02 Doctor 可执行诊断 | 已完成（2026-12-27） | P0-01 | `packages/cli/src/doctor-diagnosis.mjs`、`packages/cli/test/doctor-diagnosis.mjs` | 适配器 verdict、对象型 defect 及顶层 `diagnostics[]` 均含原因/影响/修复建议/`nextCommand`/`expectedExitCode`；中英文文本同步；修复命令在隔离夹具中验证退出码 0 |
| P0-03 错误恢复矩阵 | 已完成（2026-12-27） | P0-02 | `docs/guides/recovery.zh-CN.md`、`packages/cli/test/recovery-matrix.mjs`、`diagnosis.guide` 映射 | 覆盖安装/PATH、Hook 未触发、MCP 配置无效、导出退出码 3、事务卡住、账本残行/链失败、记忆损坏、权限/锁超时与不可用技能；每场景含症状/原因/影响/恢复步骤/验证命令并有隔离 HOME 回归测试 |
| P0-04 数据安全备份/恢复 | 已完成（2026-12-27） | 无 | `packages/cli/src/backup.mjs`、`commands-backup.mjs`、`docs/guides/backup-restore.zh-CN.md`、`packages/cli/test/backup-restore.mjs`、RFC-0002 Backup/Restore Amendment | `nebis ops backup` / `ops restore` 分组子命令；默认预览、`--write` 确认；SHA-256 清单、排除锁/临时文件、不覆盖已有备份、恢复保留额外新文件；隔离 HOME 恢复记忆/提案/技能/账本/配置 |
| P0-05 Recall 结果契约 | 已完成（2026-12-27） | 无 | `docs/archive/spec-18-recall-result-contract.zh-CN.md`、`packages/cli/src/recall-contract.mjs`、`packages/cli/test/recall-contract.mjs` | `contract` + `hits[]`/`selected[]` 的 `details` 叠加字段；默认文本/预算/排序/`--preview` 曝光副作用不变；记忆与技能来源/版本/审核/生命周期/冲突/过期/低置信度/反馈入口均有测试 |
| P0-06 宿主等级与真实 E2E | 已完成（2026-12-27） | 无 | `packages/cli/src/adapters-catalog.mjs`、`packages/cli/test/host-support.mjs`、`scripts/verify-host-e2e.mjs`、`docs/testing/product-validation.zh-CN.md`、根 README 中英文矩阵 | 首批正式承诺 Claude Code 2.1.358 / Codex CLI 0.179.0 / opencode 2.6.4；ZCode/DSH/WorkBuddy 为已验证辅助（历史证据，P0-06 未复跑）；Cursor 降级为预览（仅配置生成）且不再展示 T0；真实宿主验证脚本使用隔离临时目录与回环模型桩记录脱敏证据 |
| P0-07 版本兼容矩阵 | 已完成（2026-12-27） | P0-06 | `docs/testing/version-compatibility.zh-CN.md`、`packages/cli/test/version-compatibility.mjs`、根 README 中英文版本兼容章节 | 覆盖 7 包 lockstep/独立 SemVer、7 宿主支持等级/实测版本/日期/证据与 Node `>=20`（CI 20/22、发布 24）；宿主证据沿用 P0-06 边界，未验证/预览项明确标注且测试禁止写成已验证；全部包补齐 `engines.node = ">=20"` |
| P0-08 首次闭环与 15 分钟验收 | 已完成（2026-12-27，维护者隔离自动演练；真实新用户人工试用未执行） | P0-01/02/05 | `docs/guides/first-value.zh-CN.md`、`packages/cli/test/first-value.mjs`、根 README 中英文 Quick Start、`docs/README.md` | 指南覆盖 `add`/`import`/`today`/`proposal`/`export`/`recall` 全路径、成功判定、常见卡点与证据边界；隔离 `HOME` 自动演练单次约 4.9 秒、并行测试负载下约 8.4 秒通过（目标 15 分钟内），衔接 P0-02 `doctor` 诊断、P0-03 恢复手册、P0-04 备份/恢复与 P0-05 Recall 契约；无阻塞点；手工 `add`/`import` 不产生真实宿主 Hook 证据，真实新用户 15 分钟人工试用与反馈留待试点阶段 |
| P0-09 P0 文档同步 | 已完成（2026-12-27） | P0-02~08 | `README.md`、`README.zh-CN.md`、`docs/product/known-limitations.zh-CN.md`、`docs/testing/product-validation.zh-CN.md`、`docs/README.md`、`packages/cli/test/docs-sync.mjs` | 原地修订中英文问题定位/适合谁/价值、Quick Start、Install、Doctor 状态、宿主支持等级与能力层级、版本兼容、已知局限、真实宿主验证；新增集中已知局限清单与文档索引入口；新增守卫测试校验中英文必要章节与 P0 文档链接、文档命令对应当前 CLI、禁止越权声明（保留否定口径）、known-limitations/product-validation/version matrix/宿主元数据口径一致；无文档外命令，命令面与 JSON 契约不变 |
| P1-01 统一知识状态转换规则 | 已完成（2026-12-27） | §4 前置条件；不扩张策略面/命令面 | `docs/archive/spec-19-unified-knowledge-state-projection.zh-CN.md`、`packages/cli/src/knowledge-state.mjs`、`packages/cli/test/knowledge-state.mjs` | 七态投影（Captured/Proposed/Active/Expiring/Paused/Archived/Revoked）+ 正交验证属性 L1/L2/L3；不改存储枚举；`status`/`recall`/`knowledge`/`ui` 共享投影；转换表与 Verified/Active/Recall 边界文档化 |
| P1-02 Knowledge Lifecycle 闭环补全 | 已完成（2026-12-27，维护者隔离自动剧本测试；不是真实宿主 E2E 或真实效果验证） | P1-01 投影基线与 §4 前置条件；不新增顶层命令/策略字段/存储格式 | `packages/cli/src/lifecycle-flow.mjs`、`packages/cli/src/{inspect-status,today,proposal,proposal-propose,knowledge-review}.mjs`、`packages/cli/test/knowledge-lifecycle.mjs`、`packages/cli/test/json-contract.mjs`、`docs/guides/first-value.zh-CN.md` | 对照 Capture→Reflect→Propose→Verify→Review→Recall 补齐只读阶段状态/下一步提示与投影一致性：`status --json` 新增 `lifecycle.stages`（capture/reflect/propose/verify/review/recall）与 `nextActions`、`today` 暴露 `reflection` 并在批次待处理/可学习记录待复盘时给出 `reflect` 动作、`reflect` 返回 `nextCommand`、`propose`/`proposal show`/`proposal list` 输出 SPEC-19 `knowledgeState` 与正交验证等级、`knowledge` 版本验证等级从已合入提案推导并与 UI/提案一致；新增隔离临时目录+独立 `HOME`/`USERPROFILE` 的端到端剧本覆盖 record/add/import 合法入口、批次触发/读取/关闭/零提案/取消、缺失证据拒绝（退出码 3）、L1 与真实本地回放 L2（不伪造 L3）、today/show/reject/accept、export 宿主可见文件、`recall --json`/`--preview` 契约、`proposal rollback` 与 `audit --rollback` 及账本事件一致性；复用既有命令面，不修改存储枚举/默认策略；证据边界：仅维护者隔离自动测试与文件级导出验证，不是真实宿主 E2E，也未做 L3 效果对照 |
| P1-03 Recall 质量与冲突/过期处理 | 已完成（2026-12-28，维护者离线基准与隔离自动测试；不是真实宿主 E2E 或 L3 效果证明） | P1-01/P1-02 投影与生命周期基线；离线边界；不新增命令/策略字段/存储格式 | `packages/cli/src/{recall,recall-hybrid,recall-contract}.mjs`、`benchmarks/{cli-runner,gates,run-all}.mjs`、`scripts/check-eval-regression.mjs`、`packages/cli/test/{recall-quality-p103,recall-effectiveness-benchmark,eval-benchmarks}.mjs`、`docs/testing/recall-quality.zh-CN.md`、README 中英文、`docs/README.md`、`docs/guides/first-value.zh-CN.md`、`docs/product/known-limitations.zh-CN.md`、`benchmarks/README.md` | 离线相关性/适用性/排序与提示增强：`when`/`notWhen` 词面反例过滤与小幅 `when` 加权、目录型 `applicability.paths`（如 `packages/web/**` 匹配 `packages/web`）、中文/英文双语概念桥（本地监听、报价、故障复盘）、重复主张/治理暂停/即将过期/冲突提示（`duplicate`/`paused`/`expiring-soon`/`conflict`），过期/计划/退役/回滚记忆与暂停项不进入自动召回（手动 recall 保留冲突/暂停项供人工复核并带提示），非活跃技能状态跳过；不新增命令/策略字段、不改默认自动合入、不引入模型/embedding/向量/网络。基准前后（同一离线套件）：默认召回 48 查询 R@1 72.22→83.33、R@3 91.67→100、MRR 0.815→0.917、nDCG@3 0.841→0.938、Precision 63.46→66.67、FalseRecall 0→0；别名语料 R@3 100→100、Precision 66.67→67.92；效果压力集 36 查询 R@1 90→93.33、R@3 93.33→100、MRR 0.917→0.967、nDCG@3 0.921→0.975、Precision 82.35→88.24、Distractor Suppression 92.31→100、FalseRecall 0→0。门禁加强（理由：P1-03 改善召回相关性/适用性/去噪后，把改进固定在更严格的回归下限以防止回退；既有 E2E 与项目门禁保持不变）：`benchmarks/gates.mjs` 单一阈值源，`check-eval-regression.mjs` 与测试一致校验默认召回（R@3≥95 等新增 MRR/nDCG/Precision 下限）、别名语料（R@3≥98、nDCG≥0.96）与效果压力集（R@1≥90、R@3≥95、MRR/nDCG≥0.93、Precision≥85、Distractor≥95、path/notWhen 切片 R@3≥90、FalseRecall≤10），`run-all` 同步输出 `recallEffectiveness` 镜像并纳入 baselineDiff。边界说明：本机宿主 `spawnSync` 偶发超时，基准 CLI 调用通过 `benchmarks/cli-runner.mjs` 仅对宿主侧 `ETIMEDOUT` 做有限重试（真实命令失败不重试，未改评估逻辑/指标定义）；这些是合成离线基准与隔离自动测试，不是真实宿主 E2E、真实用户试用或 L3 效果对照。 |
| P1-04 跨 Agent 知识复用验证 | 已完成（2026-12-28，真实 Claude Code 2.1.358 / Codex CLI 0.179.0 / opencode 2.6.4 + 隔离回环模型桩；opencode 2.x 自动召回注入不支持、按手动召回记录） | 依赖 P0-06/P0-07 宿主证据与版本基线；不新增顶层命令/策略字段/存储格式 | `scripts/verify-cross-agent-reuse.mjs`、`packages/cli/test/cross-agent-reuse.mjs`、`docs/testing/cross-agent-reuse-validation.zh-CN.md`、`docs/testing/product-validation.zh-CN.md`、`docs/testing/version-compatibility.zh-CN.md`、`docs/product/known-limitations.zh-CN.md`、README 中英文、`docs/README.md` | 2026-12-28 运行 `node scripts/verify-cross-agent-reuse.mjs all --json`（`NEBIS_CLAUDE_BIN` 指向离线纳入临时目录的 2.1.358，`NEBIS_OPENCODE_BIN` 指向 2.6.4 应用包可执行文件；临时 HOME/USERPROFILE 与宿主配置目录、清除 `NEBIS_*`/`DSH_*`/`OPENCODE*`/`ANTHROPIC_*`/`CLAUDE_*`/`CODEX_*`、仅本机 127.0.0.1 回环桩，无真实模型/凭据/外网）验证同一本地 store 规则与过期诱饵迁移/导出到三宿主项目：`.claude/skills/nebis-memory`、`.codex/skills/nebis-memory`、`.opencode/skill/nebis-memory` 的 `SKILL.md` 哈希均为 `744ccc07fb30e8e2…` 且重复导出 `unchanged`；三宿主 `nebis recall --json` 返回同一 `knowledgeId`（`memory:m-my6lup1e-kva0v9@5669afcabd46`）与版本 `5669afcabd46`、宿主前后的手动召回一致；过期诱饵不导出不召回、其他项目规则不泄漏；Claude Code/Codex CLI 触发 `UserPromptSubmit` 自动召回并返回 `SAW_RECALL`（capture `native-hook`、doctor `live`、status 1、reflect 1）；opencode 2.6.4 触发插件记录（capture `plugin`、doctor `live`、status 1、reflect 1）返回 `STUB_OK`，模型请求未观察到签名，如实记录 `not-observed-opencode-2x-no-auto-recall-injection`，手动 CLI 召回验证同一知识。缺宿主二进制时脚本输出 `skipped` 且非通过退出；失败按 `stage` 给出脱敏诊断。`packages/cli/test/cross-agent-reuse.mjs` 为离线夹具与文档/脚本边界守卫（接入 `npm test`），不是真实宿主 E2E；证据仅覆盖上述版本/日期/回环桩，不证明真实模型采用、真实用户收益或 L3 效果；不新增顶层命令/策略字段/默认行为/存储格式，未改写 P0-06 宿主支持等级与证据版本/日期。 |
| P1-05 Replay 与三级验证契约 | 已完成（2026-12-28；当前仓库没有记录在案的真实 L3 结果） | 无；不新增顶层命令/模型/网络/存储格式 | `packages/cli/src/verification-contract.mjs`、`proposal-validate.mjs`、`knowledge-state.mjs`、`commands-replay.mjs`、`benchmarks/eval-e2e.mjs`、`docs/guides/replay-and-promotion.zh-CN.md`、`packages/cli/test/{verification-contract,replay-contract,effectiveness-verification,knowledge-state}.mjs` | 新增 `verification-contract.mjs` 定义 L1/L2/L3 与 T0–T3 映射（T2→L1、T3→L2；既有 T0–T3 档位计算仍在各输出点保留，未统一迁移）；`verificationStatus`/`knowledgeState.verification` 增加 `verificationLevel`、`boundary`、`evidence`（L1 before-after/observed-evidence；L2 runId/taskId/verdict/candidateHash/taskHash）；空 `evidence[]` 不再标 L1；`replay run/show/list --json` 输出时派生 verification overlay（不写入 run 文件；仅 `improved` 标 L2，`tie`/`regressed` 标 `unverified`）；`eval-e2e` 增加 `heldOut`（按任务集内容与默认任务比较，原样复制默认任务不算）与 `verification`（mock → not-claimed/mock-non-causal；外部独立 driver + held-out + ≥3 runs/task + 非空 off/on/counts → L3）；`run-all` 的 mock 报告为 not-claimed；明确 T2 不是 L2、T3 不是 L3；新增指南与 docs-sync 守卫；当前无真实 L3 结果 |
| P1-06 团队知识治理补强 | 已完成（2026-12-28，文档+样例仓库演练；真实多团队试点反馈尚未收集；不扩张策略面） | 基于 SPEC-06~08/15~17；不新增顶层命令/策略字段/RBAC | `docs/team-multi-team-governance.zh-CN.md`、`scripts/verify-team-governance.mjs`、`packages/cli/test/multi-team-governance.mjs`、`docs/README.md` | 组织基线+team-a/team-b 样例仓库；27 步演练覆盖独立目录/策略摘要、`--scope team` 只读、父级 allowedSkills/deniedSkills、摘要篡改 validate 退出 1 与 export 退出 3、父级 staticFindings block 传播、子级单独豁免无效、父级批准后豁免生效；明确无内置 RBAC/在线审批、`approvedBy` 仅为声明标签、Git/CI 承担审批；自动回归测试接入 `npm test` |
| P1-07 知识维护 | 已完成（2026-12-28，维护者隔离自动测试；不是真实宿主 E2E） | P1-01 投影基线；不新增顶层命令/知识存储格式；账本 `memory:rollback` 事件新增 `memoryRollbackHash` 摘要字段 | `packages/cli/src/{governance,knowledge-review,govern-memory,store-memory}.mjs`、`packages/cli/test/{governance,knowledge-review}.mjs`、`docs/spec-10-knowledge-decay-scope-and-retirement.zh-CN.md`、`packages/skill/skills/nebis/references/eval-and-governance.md` | `governance.items[]` 增补 `nextCommand`/`commands[]`/`knowledgeStates`；重复按 `claimKey` 归一，近似重复复用召回阈值并跳过冲突/否定/策略覆盖；`priority`/`today` 新增 `merge-duplicate`，`knowledge` 文本列出重复/冲突/过期建议与命令；预览/`reviewToken`/`--write`/审计链路与暂停/降权保护均有隔离测试；修复 `memory:rollback` 重试重复追加账本事件（账本事件新增 `memoryRollbackHash` 摘要字段，不改既有事件字段语义） |
| P1-08 用户反馈纳入知识改进 | 已完成（2026-12-28，维护者隔离 CLI 端到端测试；不是真实宿主 E2E 或真实效果验证） | 无；不扩张命令/策略面 | `packages/cli/src/{feedback-ids,feedback-loop,correction-history}.mjs`、`health.mjs`、`commands-usage.mjs`、`improve.mjs`、`corrections.mjs`、`correction-proposal.mjs`、`packages/cli/test/feedback-loop.mjs`、`docs/guides/first-value.zh-CN.md` | `health --json` 的只读 `feedback` 映射采用/拒绝/纠正/失败反馈到稳定 `itemId` + `review`/`trace` 入口；`usage` 汇总、`improve` 建议、`corrections` 候选/规则/`ignoredItems` 复用 `itemId`；不自动改知识、不联网、不改变默认排序或自动合入；`recall.details.feedback.recorded` 保持 `null`（预留）；隔离 CLI 端到端测试覆盖链路、只读快照与排序/自动合入不变 |
| P1-09 场景化使用体验与文档 | 部分完成（2026-12-28；文档与守卫已完成；真实用户试用反馈尚未收集，验收项“命令与概念负担有用户试用反馈”待补） | 无 | `docs/product/problem-scenarios.zh-CN.md`、`docs/README.md`、`docs/guides/first-value.zh-CN.md`、`docs/product/known-limitations.zh-CN.md`、`docs/testing/product-validation.zh-CN.md`、`docs/pilot-feedback-template.zh-CN.md`、根 README 中英文 | 新增 6 个场景（个人首次闭环、个人日常维护、多 Agent 跨宿主共享、团队 Git 知识库与 CI、Replay/Promotion、Retention/Audit），每场景含适用/不适用/可复现命令/成功判定/限制/证据边界；README 原地修订 Daily Workflows、Adoption Paths、Knowledge Levels、Promotion、Retention、Audit 章节并区分个人/团队/多 Agent 路径；docs-sync 守卫场景结构与诚实口径；真实用户对命令可复制性、耗时与概念负担的反馈尚未收集（未验证） |

---

## 8. 明确不做

- 不新增顶层命令、常驻服务、中心化控制平面、账号/RBAC 服务或云端存储；
- 不在阶段 1→2 采用门槛未达成前扩张策略字段或把阶段 2 描述为“已采用”；
- 不把配置生成、夹具测试、demo 当作真实宿主 E2E 或真实效果证明；
- 不把静态启发式发现包装为安全评分或 prompt-injection 检测器；
- 不把 P2 能力写进当前对外承诺；
- 不因文档调整改变既有 `--json` 兼容字段、存储格式与离线红线。

---

## 9. 修订记录

- **2026-12-26**：初版。确认能力方案边界调整（并入既有路线、两条价值工作流与共享底座、状态投影层、Recall 叠加契约、L1–L3 验证分级、文档命名适配），并完成 P0/P1/P2 任务拆解与状态跟踪表。
- **2026-12-27**：P0-01 完成：统一 `@nebis/cli` 全局安装与 `@nebis/nebis` npx 两条路径的说明，修正 npx 钩子接入缺少 `--write` 与误导性“等价”表述，并新增 `scripts/verify-install.mjs`（接入 `npm test`）自动打包、隔离安装并验证 `--version`、`init`、`setup`/`adapters --write`、`demo` 与中英文命令一致性。
- **2026-12-27**：P0-02 完成：新增 `doctor-diagnosis.mjs`，为适配器 verdict 与常见 defect（不在 PATH、configured-never-triggered、MCP 配置无效、present-but-unconfigured、事务卡住/损坏、账本残行与哈希链失败）提供中英文结构化 `reason`/`impact`/`remediation`/`nextCommand`/`expectedExitCode`；保留全部旧字段，并在隔离夹具中执行可自动修复命令验证退出码与缺陷消除。
- **2026-12-27**：P0-03 完成：新增 `docs/guides/recovery.zh-CN.md` 错误恢复矩阵与运营手册（每场景含症状/原因/影响/恢复步骤/验证命令），`doctor` 诊断新增 `guide` 字段并在中英文文本中链接对应锚点；新增 `recovery-matrix` 隔离回归测试覆盖安装/PATH、Hook 未触发、MCP 配置无效、导出退出码 3、事务日志、账本残行/哈希链、记忆损坏、权限/锁与不可用技能。
- **2026-12-27**：P0-04 完成：先修订 RFC-0002，在既有 `ops` 分组下新增仅限分组的 `backup` / `restore` 子命令（不新增顶层命令）；新增 `backup.mjs`/`commands-backup.mjs`、备份恢复手册与隔离 `HOME` 回归测试，覆盖预览确认、SHA-256 校验、锁/临时文件排除、不覆盖既有备份、不删除额外新文件及记忆/提案/技能/账本/配置恢复。
- **2026-12-27**：P0-05 完成：新增 SPEC-18，定义并实现 `recall --json` / `--preview --json` 的 `contract` 与逐条 `details` 叠加字段（内容、召回理由/通道、适用范围、来源/版本/审核记录、生命周期、冲突/过期/低置信度提示、反馈入口）；默认文本、预算、排序与 `--preview` 曝光副作用保持不变，并新增契约回归测试与文档/平台集成契约同步。
- **2026-12-27**：P0-06 完成：新增四级支持等级（正式承诺/已验证辅助/预览（仅配置生成）/未验证）与 `supportEvidence` 脱敏证据元数据，首批正式承诺宿主 Claude Code 2.1.358、Codex CLI 0.179.0、opencode 2.6.4 均经 `scripts/verify-host-e2e.mjs` 在隔离临时目录与回环模型桩下验证“触发→采集→处理→返回结果”；Cursor 降级为预览（仅配置生成）且不再展示 T0；新增 `docs/testing/product-validation.zh-CN.md` 区分夹具测试与真实宿主 E2E 并记录版本/日期/命令/脱敏证据；同步 README 中英文矩阵、docs 索引、SPEC-01/RFC-0003 修订注记与 `host-support` 守卫测试；修复 opencode 2.6.x headless 退出时插件记录子进程被 SIGTERM 中断的问题。
- **2026-12-27**：P0-07 完成：新增 `docs/testing/version-compatibility.zh-CN.md` 集中版本兼容矩阵（7 个工作区包核心 lockstep 与外围独立 SemVer、7 个宿主支持等级/能力层级/实测版本/验证日期/证据来源、Node `>=20` 与 CI Node 20/22/发布 Node 24、已知限制），全部包补齐 `engines.node = ">=20"` 并同步 `package-lock.json`；新增 `packages/cli/test/version-compatibility.mjs` 自动核对矩阵与 `package.json`/锁文件/适配器元数据/插件清单/README/docs/SPEC 引用，并断言预览与未验证项不得写成已验证；同步中英文 README、docs 索引、product-validation 与 SPEC-01 修订注记，命令面保持不变。
- **2026-12-27**：P0-08 完成：新增 `docs/guides/first-value.zh-CN.md`，以真实命令串联安装/初始化 → Capture（`add --draft`、`import --draft --write`）→ Proposal（`proposal list`）→ Review（`today`、`proposal show`、`proposal accept`）→ Export（`export --write` 与宿主可见文件检查）→ Recall（`recall --json`、`recall --preview --json`）及 `doctor`/备份衔接；明确区分人工/Agent 入口与真实宿主 Hook 证据、哪些步骤需要人工确认；新增 `packages/cli/test/first-value.mjs`（接入 `npm test`）在隔离临时目录与独立 `HOME`/`USERPROFILE` 下跑通指南命令并断言每步成功判定，实测约 4.9 秒；同步根 README 中英文 Quick Start、`docs/README.md` 索引及恢复/备份指南交叉引用。证据边界：这是维护者隔离自动演练与指南命令复现，不是真实新用户 15 分钟人工试用，未收集真实用户耗时/反馈，也未产生真实宿主 Hook 或 E2E 证据（留待试点阶段）。
- **2026-12-27**：P0-09 完成：原地修订 `README.md` / `README.zh-CN.md` 的问题定位/适合谁/价值、Quick Start、Install、Doctor 状态（结构化 `diagnosis`/`diagnostics[]`、`nextCommand`/`expectedExitCode`/`guide`）、宿主支持等级与能力层级（Cursor 保持预览/仅配置生成，不展示 T0；夹具测试不冒充真实宿主 E2E）、版本兼容矩阵、已知局限与真实宿主验证证据边界，并补齐首次使用指南、恢复手册、备份恢复规程、Recall 契约、宿主验证记录、版本兼容矩阵与文档总索引链接；新增 `docs/product/known-limitations.zh-CN.md` 集中说明静态启发式发现与运行时未观测、宿主未验证/预览项、账本与备份边界、Windows/容器/网络/模型与反馈闭环限制及不保证事项；核对完善 `docs/testing/product-validation.zh-CN.md` 与 `docs/README.md` 索引；新增 `packages/cli/test/docs-sync.mjs`（接入 `npm test`）守卫中英文必要章节与 P0 文档链接同步、所有对外文档命令可在当前 CLI 找到、禁止“技能安全/运行时合规已证明/prompt-injection 已检测”等过度声明（保留合理否定口径），以及 known-limitations / product-validation / 版本矩阵 / 宿主元数据口径一致且预览/未验证项不被写成已验证；命令面与 `--json` 契约未变更，P0 任务至此全部完成。
- **2026-12-27**：P1-01 完成：新增 SPEC-19 与 `knowledge-state.mjs`，基于 §1.3 建立七态生命周期投影层（Captured/Proposed/Active/Expiring/Paused/Archived/Revoked），将验证属性（L1/L2/L3/unverified/not-applicable）作为正交字段与生命周期分离展示；补充状态转换表、归档/暂停/恢复/回滚/撤销语义与 `Verified`/`Active`/Recall 命中边界说明；在 `status --json`（`scopes[].knowledgeStates`）、`recall` 叠加契约（`details.lifecycle.projectedState`）、`knowledge --json`（`versions[].knowledgeState`）与 `ui --json`/离线页面（`assets[]`/`pending[]`/`team.assets[]` 的 `knowledgeState` 与审计抽屉展示）复用同一投影；不改任何存储枚举与既有字段，`packages/cli/test/knowledge-state.mjs` 覆盖内部状态全量映射、正交验证、CLI/UI 一致性与只读约束。
- **2026-12-27**：P1-02 完成：复用现有 `add`/`import`/`record`/`reflect`/`propose`/`proposal`/`knowledge`/`export`/`recall`/`audit` 命令面补齐 Knowledge Lifecycle 闭环。新增 `lifecycle-flow.mjs`；`status --json` 增加 `lifecycle.stages` 与 `nextActions`（中文/英文文本同步给出下一步提示），`today` 增加 `reflection` 与 `reflect` 动作，`reflect` 增加 `nextCommand`，`propose`/`proposal show`/`proposal list` 输出 SPEC-19 `knowledgeState`（含与 `verificationStatus` 一致的正交验证等级），`knowledge --json` 的版本 `knowledgeState.verification` 从已合入提案推导以与 UI/提案一致；`json-contract.mjs` 登记叠加字段，默认文本/排序/预算/`--json` 旧字段不变。新增 `packages/cli/test/knowledge-lifecycle.mjs`（接入 `npm test`）在隔离临时目录与独立 `HOME`/`USERPROFILE` 中覆盖 Capture（record/add/import）→ Reflect（批次触发/读取/关闭/零提案/取消）→ Propose（有效提案与缺失证据退出码 3）→ Verify（L1 与真实本地回放 L2、显式不伪造 L3）→ Review（today/show/reject/accept）→ Recall（`--json`/`--preview` 契约与 `projectedState`）→ 导出宿主可见文件 → `proposal rollback` 与 `audit --rollback`，并核对状态投影与账本 `proposal:*`/`memory:rollback` 事件一致；同步更新首次使用指南、已知局限、中英文 README 与文档索引。证据边界：这是维护者隔离自动剧本测试，不是真实宿主 E2E、真实新用户试用或 L3 效果证明。
- **2026-12-28**：P1-03 完成：在现有离线词面/BM25/别名/本地语义概念框架内增强召回与治理提示：`recall-hybrid.mjs` 新增 `evaluateApplicationNotes`（`when`/`notWhen` 词面匹配，强 `notWhen` 反例过滤、`when` 命中 1.1 倍小幅加权）并修复目录型 `applicability.paths`（`packages/web/**` 匹配仅提到 `packages/web` 的查询），扩展本地双语概念桥（本地监听/报价/故障复盘）与双语命中权重；`recall-contract.mjs` 在 `details.notices` 增加 `duplicate`（归一化主张重复去重提示）与 `paused`（治理暂停/非活跃提示），保留 `conflict`/`expiring-soon`/`low-confidence` 兼容，仍不改变默认文本、预算和曝光副作用；`recall.mjs` 跳过非活跃技能状态，并确保过期/计划/退役/回滚记忆不进入召回、冲突与暂停项在自动 preview/hook 被拦住、手动 recall 保留带提示的审查入口。离线门禁：新增 `benchmarks/gates.mjs` 作为阈值单一事实源，`benchmarks/run-all.mjs` 增加 `recallEffectiveness` 顶层镜像与 baselineDiff 指标，`scripts/check-eval-regression.mjs` 与 `recall-effectiveness-benchmark.mjs` 统一读取阈值并新增加强后的默认召回/别名/效果压力集下限；前后基准（默认召回 R@3 91.67→100、R@1 72.22→83.33、MRR 0.815→0.917、nDCG@3 0.841→0.938、Precision 63.46→66.67；别名 Precision 66.67→67.92；效果压力集 R@1 90→93.33、R@3 93.33→100、MRR 0.917→0.967、nDCG@3 0.921→0.975、Precision 82.35→88.24、Distractor Suppression 92.31→100，FalseRecall 均保持 0）以同一离线套件记录（基准 CLI 调用通过 `benchmarks/cli-runner.mjs` 仅对宿主侧 `ETIMEDOUT` 做有限重试，未改评估逻辑或指标定义；真实命令失败不重试）；完整离线套件前后对比 `baselineDiff` 0 告警，E2E mock Fix Rate 100→100%、Regression Rate 0→0%，两个项目 Recall Precision 均保持 88.89%。新增 `packages/cli/test/recall-quality-p103.mjs`（接入 `npm test`）覆盖 `notWhen` 反例/目录 glob/双语排序、冲突与过期/暂停/重复提示及手动/预览/hook 边界；同步 README 中英文、docs 索引、首次使用指南、已知局限与 benchmarks 说明。不新增顶层命令/策略字段、不改默认自动合入策略，不引入模型/embedding/向量/网络；指标仅证明合成离线基准与隔离自动测试，不代表真实宿主 E2E、真实用户试用或 L3 效果。
- **2026-12-28**：P1-04 完成：新增 `scripts/verify-cross-agent-reuse.mjs` 在真实 Claude Code `2.1.358`、Codex CLI `0.179.0`、opencode `2.6.4`（隔离临时 `HOME`/`USERPROFILE` 与宿主配置目录、本地回环模型桩、无真实模型/凭据/外网）验证同一本地 store 规则（含过期诱饵）迁移/导出到三宿主项目后的导出哈希一致与重复导出幂等、三宿主 `nebis recall --json` 返回同一 `knowledgeId`/版本且宿主运行前后一致、过期诱饵不导出不召回、其他项目规则不泄漏；Claude Code/Codex CLI 自动召回签名进入模型请求并返回 `SAW_RECALL`，opencode `2.6.4` 按能力边界仅记录插件轮次、模型请求未观察到签名，以宿主项目内手动 `nebis recall` 验证同一知识并如实记录 `not-observed-opencode-2x-no-auto-recall-injection`；缺宿主二进制时输出 `skipped`（非通过退出），失败按 `stage` 报告脱敏诊断。新增离线夹具/证据守卫 `packages/cli/test/cross-agent-reuse.mjs`（接入 `npm test`，覆盖导出/召回一致性、跨项目与过期边界、脚本 skip 诊断、文档/索引/计划同步，明确不是真实宿主 E2E）与 `docs/testing/cross-agent-reuse-validation.zh-CN.md`，同步产品验证记录、版本兼容矩阵、已知局限、根 README 中英文、docs 索引与计划状态；未新增顶层命令/策略字段、未改默认行为或存储格式，P0-06 既有宿主支持等级与证据保持原记录；证据仅覆盖当次宿主版本/日期与回环桩，不证明真实模型采用、真实用户收益或 L3 效果。
- **2026-12-28**：P1-05 完成：新增 `verification-contract.mjs`，将 L1 结构 / L2 行为 / L3 效果与 T0–T3 闸门档位分开定义（T2→L1、T3→L2，T3 不是 L3；既有 T0–T3 档位计算未统一迁移）；`verificationStatusOf` 与 `knowledgeState.verification` 增加 `verificationLevel`/`boundary`/`evidence` 证据指针，空 `evidence[]` 不再标 L1；`replay run/show/list --json` 输出时派生 verification overlay（不写入 run 文件；仅 `improved` 标 L2，`tie`/`regressed` 标 `unverified`）；`eval-e2e` 增加 `heldOut`（按任务集内容与默认任务比较）与 `verification`（mock/simulated → not-claimed/mock-non-causal；外部独立 driver + held-out + ≥3 runs/task + 非空 off/on/counts → L3），`run-all` 的 mock 报告固定 not-claimed；新增 `docs/guides/replay-and-promotion.zh-CN.md` 并同步中英文 README、CLI README、SKILL、SPEC-11/12/19、known-limitations、first-value 与 docs-sync 守卫。当前仓库没有记录在案的真实 L3 结果；不新增顶层命令、模型/网络调用或存储格式变更。
- **2026-12-28**：P1-07 完成：`knowledge --json` 的 `governance.items[]` 新增可预览 `nextCommand`/多目标 `commands[]`/`knowledgeStates`；记忆重复按 `claimKey` 归一，近似重复复用 `recall-hybrid.textSimilarity` 同阈值并跳过冲突、否定与暂停/降权目标；可合并重复进入 `priority`/`today`（`merge-duplicate`），`knowledge` 文本新增重复/冲突/过期维护建议；技能重复与仅技能冲突保持 `inspect` 只读复核；不自动修改知识，仍走 `reviewToken` + `--write` 审计；修复 `memory:rollback` 重试重复追加账本事件（账本事件新增 `memoryRollbackHash` 摘要字段，不改既有事件字段语义）。新增 6 个 P1-07 治理测试与 priority/today 测试；`conflicts`/`stale` 输出结构不变。
- **2026-12-28**：P1-08 完成：新增只读反馈→改进项映射（`health --json` 的 `feedback` 与 `usage`/`improve`/`corrections` 共用稳定 `itemId` 和 `review`/`trace` 入口），覆盖采用、拒绝、纠正、失败反馈；不自动改知识、不联网、不改变默认排序或自动合入；`recall.details.feedback.recorded` 仍为 `null`（预留）；新增隔离端到端测试 `packages/cli/test/feedback-loop.mjs` 并更新相关单元测试、CLI README、known-limitations、first-value 与 SPEC-18 注记。
- **2026-12-28**：P1-09 文档与守卫完成（真实用户试用反馈尚未收集，验收项“命令与概念负担有用户试用反馈”待补）：新增 `docs/product/problem-scenarios.zh-CN.md`（6 个场景：个人首次闭环、个人日常维护、多 Agent 跨宿主共享、团队 Git 知识库与 CI、Replay/Promotion、Retention/Audit；每场景含适用/不适用/可复现命令/成功判定/限制/证据边界），原地修订根 README 的 Daily Workflows、Adoption Paths、Knowledge Levels、Promotion、Retention、Audit 章节并区分个人/团队/多 Agent 路径；同步 docs 索引、known-limitations、product-validation、first-value、pilot-feedback-template 与 docs-sync 守卫。命令为维护者隔离复现；真实用户对命令可复制性、首次完成耗时与概念负担的试用反馈尚未收集，按未验证处理。
- **2026-12-28**：P1-06 完成：新增 `docs/team-multi-team-governance.zh-CN.md`、`scripts/verify-team-governance.mjs` 与 `packages/cli/test/multi-team-governance.mjs`；组织基线 + team-a/team-b 样例仓库 27 步演练通过，覆盖独立目录/策略摘要、`--scope team` 只读、父级 allowedSkills/deniedSkills、摘要篡改 validate 退出 1 与 export 退出 3、父级 staticFindings block 传播、子级单独豁免无效、父级批准后豁免生效；明确无内置 RBAC/在线审批、`approvedBy` 仅为声明标签、Git/CI 承担审批；真实多团队试点反馈尚未收集，不扩张策略面。
