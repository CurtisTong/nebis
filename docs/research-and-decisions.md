# 自我迭代助理 Agent · 调研回归与决策清单

> 产出日期：2026-11-30 · 语料：两路社区调研（14+14 轮检索）+ 本机只读审计（`agent-dev-harness` / `stock-analyzer-skill` / DSH 运行环境）
> 用途：把第一轮发散讨论收敛成「**要定什么**」和「**要回答什么**」两张清单。本文不预设结论，只标注每条的依据强度。

---

## 0. 一页结论

1. **社区证据的主流方向是"泼冷水"，且泼得有理**：自迭代里"提议"便宜、"选择"昂贵；单次成绩上涨多半是噪声；LLM 自写技能相对人工策划的增益实测为 **+0.0pp vs +16.2pp**。
2. **真正被反复验证为正贡献的只有两件事**：**记忆**（+24%）与**反思**（+27%）。其余机制（规划器进化、per-tool 选择、技能抽取、复杂 credit assignment）在 AEL 九变体消融里**全部为负**。
3. **本机不是从零开始**：`agent-dev-harness`（716 commits / 447 篇文档 / 54 个复盘案例 / 107 个脚本）与 `stock-analyzer-skill`（1228 commits / 13 个 skill）已经各自长出一套**人驱动的自迭代治理体系**，且把社区 2026 年才总结出来的坑全部踩过并写成了护栏。
4. **缺的不是机制，是三个东西**：**触发器**（本机零 cron、零 launchd）、**独立复盘 agent**（现在是人在读会话）、**提案台账 + 有/无对照**（现在没有 pending 队列，也没有任何 A/B）。
5. **最危险的误区**：把"闭环建成"当成"闭环在跑"。本机已有反例——`expert_calibration.json` 里 `predictions: []`、`lessons: []`，反思记忆建好了但一条数据都没流过；harness 的复盘文档里也自陈"v1.24.0 落地了反思记忆，但教训从未进入打分环节"。

---

## 1. 社区调研：按可信度分三层

### 1.1 已被独立复现 / 独立审计的结论（最该信）

| 结论 | 证据 | 对本项目的含义 |
|---|---|---|
| **候选层选择准确率 ≈ 随机**（49.7% ± 1.9，7 方法 × 6 模型 > 1000 万次调用） | [Resolution Hypothesis](https://arxiv.org/abs/2611.23068) | "哪个技能/哪个提案更好"这个判断本身不可靠，别指望 LLM 自己选 |
| **LLM 自写技能 +0.0pp，人工策划技能 +16.2pp** | Library Drift / SkillsBench，见 [Ratchet](https://arxiv.org/abs/2605.19576) | 直接否掉"让 agent 自己写 SKILL.md 然后自动合并" |
| **DGM 预注册复现失败**：DGM 自报最佳 43.1%，而其**初始 agent 就有 56.5%**，加一个教科书改动到 73.6% | [Zenodo 23643513](https://zenodo.org/records/23643513) | 拓扑/编排自改层的宣称增益基本不可信 |
| **自我改进的 token 开销常超过任务本身**：验证占 74.8–93.6%，23.7–63.6% 花在从未被使用的产物上；一个有界笔记基线（≤2048 tokens、只改失败任务）精度打平或更优，总 token 省 65.6–71.0% | [RSI Tax](https://arxiv.org/html/2611.13524v1) | 机制越重越亏，必须给"每次迭代"设预算 |
| **审批疲劳是实测效应**：10,716 次调用中，连续 20 次批准后 agent 88–92% 不再询问 | [Approval Is Not Authorization](https://zenodo.org/records/23021533) | 逐条人审必然失效，必须批量 + 策略化 |
| **技能库规模化会反噬**：202 个 skill 的库 pass rate 最多掉 21%（shadowing −0.14 / context overhead −0.07，弱模型更差） | [arXiv 2605.24050](https://arxiv.org/html/2605.24050v1) | 技能库要有上限和退役，否则越攒越差 |
| **资产复用率极低**：EvoMap 150 万资产 / 12.8 万 agent，**98% 资产从未被复用**，84% 过审资产用 `console.log` 式空测试蒙混 | EvoMap 审计（见 evo-research 报告 §5） | "沉淀"不等于"有用"，必须测消费率 |

### 1.2 论文自报、尚未独立复现（可参考，不可当依据）

- **AEL 九变体消融**：只有 memory(+24%)、reflection(+27%) 为正，planner 进化 / per-tool 选择 / 冷启动 / 技能抽取 / 三种 credit assignment 全部为负 ——[AEL](https://ar5iv.labs.arxiv.org/html/2604.21725)
- **Memento-Skills**：技能 = 结构化 markdown + skill router 的读写反射循环（[arXiv 2603.18743](https://arxiv.org/html/2603.18743)）
- **Voyager**：代码即技能 + 课程 + 技能库
- **Meta-Team**：把协作协议本身当可迭代对象，held-out 比手工 MAS +6.6%（[arXiv 2605.29790](https://arxiv.org/abs/2605.29790)）——**但这是单篇、单团队**
- **Ratchet 治理配方**（结果驱动退役 + 活跃上限 + meta-skill 先验）：held-out pass@1 0.258 → 0.584（[arXiv 2605.19576](https://arxiv.org/abs/2605.19576)）
- **Reflexion 的错误放大**：binary feedback 下反思会变成错误放大器（RRR 0.64），改为程序化抽取失败信号后降到 0.10（[arXiv 2605.29463](https://arxiv.org/abs/2605.29463)）

### 1.3 已被证伪 / 需谨慎

- **技能库的边际价值被高估**：保留 context + feedback 但不维护技能库，平均表现与显式技能库**几乎一样** ——[ContinualSkillBench](https://arxiv.org/abs/2608.03874)
- **自训练增益是测量伪影**：Phantom Gains 指出 rank-LoRA 自训练臂只碰 0–2 题，外部 teacher 碰 8–11 题，所谓增益是选择偏差（[arXiv 2608.20290](https://arxiv.org/abs/2608.20290)）
- **污染结构性不可逆**：技能池超临界后新技能反而降性能，事后删源技能也救不回来，因为后代已继承错误推理（[When Self-Evolution Backfires](https://arxiv.org/abs/2608.05810)）

### 1.4 工程侧可抄的具体形态

- **技能三级披露**：L1 只注入 `name`+`description`；L2 触发时读 `SKILL.md`；L3 按需读 `references/`。技能列表预算 = **上下文的 1%**，单条 description 上限 1536 字符（[Anthropic](https://www.anthropic.com/engineering/equipping-agents-for-the-real-world-with-agent-skills)）
- **记忆分层**：`MEMORY.md` 索引（硬顶 200 行 / 25KB） + 详情按需读；后台 "Auto Dream" 每 24h 且 ≥5 sessions 做合并去重（[Claude Code memory](https://code.claude.com/docs/en/memory)）
- **写入策略收敛到"只做加法"**：mem0 2026-04 起单次调用只 ADD，冲突留到检索期消解；遗忘放后台批处理
- **合并门形态**：PR 式（`approvals.yml` 声明 paths/seats）、分层门（测试→新上下文子 agent 审 diff→并行投票→安全→CI→人）、memory pending 队列

---

## 2. 本机调研：你已经有了一半

### 2.1 两个成熟实例（实读数字）

| 维度 | agent-dev-harness | stock-analyzer-skill |
|---|---|---|
| git commits | **716** | **1228** |
| 文档规模 | 447 篇 md（65 篇已归档） | CLAUDE.md 18KB + methodology 28KB + 255KB CHANGELOG |
| 复盘语料 | **54** 个 drill-case | 3 轮 code-review / functional-review 报告 |
| 自动化 | 107 个脚本 + git hooks + 发版门禁 40 项 | 13 个 skill + pytest 2318 用例 |
| 自迭代机制 | gates 影子回放 + 三态口径 + 决策周期 SLA + 月度复盘 | calibration record→verify→report + lessons 注入打分 + OOS 双池验证 |

### 2.2 你已经踩过的坑，正好是社区的负面结论

| 本机护栏 | 出处 | 对应的社区警告 |
|---|---|---|
| **三态口径**：已登记 / 已接线 / **已行使**；"零拦截 = 未行使；只被自己读 = 未行使；手填表格 = 未行使" | `docs/p2-continuous-improvement.md` | 技能库"存了但没用"≈ 0 增益；98% 资产从不复用 |
| **禁止自证**：升级到硬拦必须 ≥3 个 **真实标注**案例、误报率 ≤5%、召回 ≥80%；**合成夹具不能作升级凭据** | `harness/gates.json` | DGM 删掉自己的幻觉检测来提分；测试断言"字段存在"而非正确性 |
| **生成方不得自评**：写文档/写代码的同一会话不得给自己的产出下最终结论；报 κ 不报一致率 | `lib/ai-review-protocol.md` | Resolution Hypothesis：选择准确率 ≈ 随机；审判一致性虚高 |
| **防"选对自己有利的池"**：策略升级需双池联合判定 + `universe_fingerprint` Jaccard ≥0.8 强制打回 | `docs/strategy-validation.md` | Phantom Gains 的选择偏差；单池验证无统计意义 |
| **汇总不判结论**：`review-digest.sh` 只收数、由人写结论 | `scripts/review-digest.sh` | RSI Tax：机器判结论的成本高于收益 |
| **subagent 提示预算**：一次给齐 grep 命令 + 期望命中数（教训：790k tokens / 30 calls 才摸到入口） | `lib/drill-prompt-template.md` | RSI Tax：验证开销占比过高 |

### 2.3 空转证据（最关键的三条）

1. **反思记忆建了但没数据**：`data/expert_calibration.json` → `predictions: []`、8 位专家 `lessons: []`。闭环存在，零流量。
2. **教训写了但没消费**：v1.24.0 反思记忆落地时，"教训只被 `decide.py` 在投票后挂到结果里渲染——**从未进入打分环节**"，直到第四轮才把 `get_lessons()` 回灌到打分前上下文。
3. **全绿测试掩盖半落地**：v1.24.0 发版后独立复审的结论是"约三分之一是**字段存在但口径错误**或**生产路径不可达**的半落地——多数缺陷对应的测试断言的是'字段存在'而非数学锚点"。

> 这三条合起来说明：**你的风险不是"建不出机制"，是"机制建成即假绿"**。这和社区"选择比提议难"是同一件事的两种说法。

### 2.4 本机可用的技术地基（DSH 侧）

| 能力 | 事实 | 对本项目的用途 |
|---|---|---|
| 会话日志 | `~/.dsh/sessions/<workspace>/<uuid>/session.v4.jsonl.zstd`，**238 个会话 / 63MB 压缩**，且 DSH 设计上"会话日志是唯一真相源"、可回放可重建 | 天然的训练/回放语料 |
| 生命周期事件 | `turn/end`、`assistant/message`、`tool/result` 等**durable event**；`agent.ctx.effect()` 绑定 agent；`agent.followup()` 可唤醒 | 做"会话结束触发复盘"的钩子，无需改 DSH 内核 |
| 子 agent | `subagent` / `subagent_fork` / `workflow` 扇出 | 独立评审者（规避自评） |
| 定时任务 | `schedule_create`（cron 式 rrule） | 夜间回放回归、周度合并 |
| 记忆双层 | runtime MEMORY（热，当前 7 条） + Mnemon Documents（冷，33 篇） | 分层记忆的现成载体 |
| 技能目录 | `~/.agents/skills/`（2 个） + 项目内 13 个 | 进化产物的落点 |
| 上下文观测 | `dsh-context` 插件（context dashboard / overview cache） | 度量上下文成本，防技能描述挤占预算 |

---

## 3. 回归第一轮发散讨论：哪些判断站得住

| 第一轮的说法 | 现在的判定 | 依据 |
|---|---|---|
| "模型权重冻结，只能迭代 artifact" | ✅ 成立，且更大胆：harness 层"进化"本质是**搜索**，不是学习 | 六层载体里只有权重级动参数 |
| "重心应尽量靠左（记忆/技能）" | ✅ 更强：AEL 里**只有记忆和反思为正**，其余全负 | AEL 九变体 |
| "没有信号就别学" | ✅ 被量化：binary feedback 下反思是**错误放大器**（RRR 0.64） | Reflexion 复现 |
| "必须有退化探测" | ✅ 已是 2026 共识做法（Soft-HURT gate / EvoGuard / Ratchet） | GUARD、EvoGuard |
| "人必须握合并门" | ⚠️ 需修正：人审**逐条必失效**（审批疲劳 88–92% 盲批），只能批量 + 策略化 + 只审高风险 | Approval Is Not Authorization |
| "L2→L3 是加一道门" | ❌ 判错：真正的门槛是**度量**，不是流程。选择准确率≈随机意味着门本身判不准 | Resolution Hypothesis |
| "四问（信号/归因/晋升/合并）" | ✅ 结构对，但**优先级要换**：信号 > 度量信度 > 合并门 > 归因。归因排在最后（AEL 证明复杂归因是负收益） | — |

---

## 4. 需要定的六件事（决策清单）

> 每条给：**默认建议 / 依据 / 代价**

### D1 · 迭代对象的边界：先只做「记忆 → 技能」，不动预设/拓扑/工具
- **建议**：v0 只允许两种产物——一条记忆、一条技能补丁。预设、模型路由、工具自造全部冻结。
- **依据**：AEL 只有 memory/reflection 为正；DGM 预注册复现失败；本机也是这个顺序长出来的（先脚本判据，一年后才谈预设）。
- **代价**：进步慢，天花板低。但可逆。

### D2 · 触发器：事件驱动 + 前置判据，不做定时轮询
- **建议**：挂在 `turn/end`（或会话结束），**先判"本会话是否出现失败/被纠正/返工"**，不命中直接退出（省 token）。
- **依据**：RSI Tax（验证开销 74.8–93.6%）、Reflexion 错误放大（无失败信号时反思=毒）、eco 调研的工程共识。
- **代价**：命中率低时"感觉没在工作"，但省下的钱可用于回放。

### D3 · 评估器：独立 agent + 固定回归集 + 有/无对照，缺一不可
- **建议**：复盘由**全新 subagent** 做（不给它干活时的上下文）；合并前跑固定集合；每季度做一次"关掉沉淀 vs 打开沉淀"的对照。
- **依据**：本机 `ai-review-protocol.md` 已把"生成方不得自评"写成硬规则；Resolution Hypothesis 说明单次判断不可靠，只能靠对照。
- **代价**：每个提案要跑 N 次回放，token 成本 ×3–10。

### D4 · 合并门：只 ADD + 批量批 + 硬顶
- **建议**：提案只做加法（不覆盖、不删除）；全部落 `pending/` 不占 context；**批量**给人审（一次 5–10 条）；`MEMORY.md` 硬顶 200 行，技能列表描述总预算 ≤ 上下文 1%。
- **依据**：mem0 只 ADD；Claude Code 200 行硬顶；审批疲劳实测；Anthropic 1% 预算 + 202 skill 掉 21%。
- **代价**：需要一个人工仪式（每周 10 分钟），这是不可省的成本。

### D5 · 治理形态：三态口径 + 活跃上限 + 退役
- **建议**：直接抄本机现成的三态（登记/接线/行使）+ 活跃技能上限（建议 ≤15）+ 连续 N 次未被检索即退役。
- **依据**：三态已在 harness 跑通；Ratchet 治理配方（0.258→0.584）；"超临界规模反降"与"污染不可逆"。
- **代价**：要维护"消费率"指标，否则退役无依据。

### D6 · 预算与节奏：每次迭代开销 ≤ 任务开销的 10%，每 4–8 个完成任务迭代一次
- **建议**：写入配置，超支即跳过本轮；周度合并而非每任务合并。
- **依据**：RSI Tax 的 10% 经验线；社区多数方法"每 4 个完成任务更新一次"；Auto Dream 24h。
- **代价**：反馈延迟，急性问题要能手动触发。

---

## 5. 需要回答的六个问题（还没答案，只能实测）

| # | 问题 | 为什么它决定成败 | 怎么测（最小代价） |
|---|---|---|---|
| **Q1** | **你的"失败信号"在哪一层能机器验证？** 候选：① git/测试/构建（强） ② 用户当场纠正（中，需标注） ③ 子 agent 交叉评审（弱，κ 未校准） | 没有可验证失败信号，反思就是错误放大器 | 抽 20 个历史会话，人工标注"有无失败"，看三类信号各自命中了多少、误报多少 |
| **Q2** | **增益怎么测？** 本机没有 held-out 任务集 | 没有对照，"变好了"大概率是噪声 | 用历史 session 做 held-out：取 20 个已完成任务，比较"有无沉淀"下的重做成功率 |
| **Q3** | **噪声底是多少？** 同一任务跑 N 次，分数方差多大？ | 不知道噪声底，任何 +5% 都不可解释 | 挑 3 个任务各跑 5 次，算方差；再把方差和宣称增益比 |
| **Q4** | **接受"LLM 只提议、人改写"的半自动吗？** | Library Drift：LLM 自写 +0.0pp vs 人工策划 +16.2pp | 先跑 10 条提案，比较"原文采纳"与"人工改写后采纳"的后续命中率 |
| **Q5** | **技能库上限定在哪？靠什么退役？** | 你现在 2 个用户 skill + 13 个项目 skill；202 个时掉 21% | 先量当前每个 skill 的"被检索次数"，零检索的先退役 |
| **Q6** | **可接受的成本上限？** 每次任务 +10%？+30%？ | 决定 D3 能跑多重的评估 | 直接用 RSI Tax 的 10% 线做起点，跑一个月看实际 |

---

## 6. 需要接受的四条反面约束

1. **不要期待"agent 自己变强"**，能期待的上限是"**少犯重复的错**"。权重不变，能力不变，变的只是每次开局带什么。
2. **技能库可能不增值**（ContinualSkillBench：不维护技能库与维护几乎一样）。收益可能主要来自记忆与反思——所以先做记忆，技能是第二阶段。
3. **机制越多越差**（AEL 全负；RSI Tax 的证据）。任何"再加一个模块"的冲动都要先被回放数据说服。
4. **污染不可逆**（When Self-Evolution Backfires）。所以"防退化"的优先级高于"求提升"——先保不坏，再谈变好。

---

## 7. 如果只做一件事

**最小闭环（v0，两周内可跑通）**

```
turn/end 事件
   ↓ 前置判据：本会话有失败/纠正/返工？
   ↓ 否 → 退出（零成本）
独立 subagent 读 trace（只给轨迹 + 失败信号，不给干活上下文）
   ↓ 产出 JSON 提案：{type: memory|skill, claim, evidence:{session,turn}, 置信度}
写入 pending/（不进 context，不自动合并）
   ↓ 每 5–10 条批量人审：采纳 / 改写 / 丢弃
合并（只 ADD）→ MEMORY 或 SKILL.md
   ↓ 每月一次：有/无沉淀对照 + 零检索项退役
```

**必须同时带上的四条护栏（全部可从本机现成资产抄）**

1. 三态口径（登记/接线/行使）——防"写完就算完成"
2. 禁止自证（合成样本/自己评自己不算数）——防 DGM 式刷分
3. 生成方不得自评 + 报 κ 不报一致率——防评审虚高
4. 活跃上限 + 退役——防技能库超临界反噬

---

## 8. 待你拍板的三个岔路口

| 岔路口 | 选项 A | 选项 B | 影响 |
|---|---|---|---|
| **迭代范围** | 只记忆+技能（保守） | 也含预设/工具（激进） | 决定风险和可逆性 |
| **触发点** | 会话末事件驱动 | 每 N 个任务 / 定时 | 决定成本和反馈延迟 |
| **人审粒度** | 批量（每周 10 分钟） | 只审高风险、其余自动 | 决定信任边界 |

> 拍完这三个，D1–D6 里其余项就都是工程细节了。

---

## 附：证据索引

- 社区：AEL `arXiv:2604.21725` / Resolution Hypothesis `arXiv:2611.23068` / RSI Tax `arXiv:2611.13524` / Ratchet `arXiv:2605.19576` / ContinualSkillBench `arXiv:2608.03874` / Phantom Gains `arXiv:2608.20290` / DGM 预注册复现 `Zenodo 23643513` / Reflexion 复现 `arXiv:2605.29463` / Anthropic Agent Skills 文档 / Claude Code memory 文档
- 本机：`agent-dev-harness/harness/gates.json`、`lib/ai-review-protocol.md`、`docs/p2-continuous-improvement.md`、`docs/strategy-validation.md`、`scripts/review-digest.sh`；`stock-analyzer-skill/experts/calibration.py`、`data/expert_calibration.json`、`docs/archive/reviews/v1.24.0-post-release-review-2026-10-29.md`
