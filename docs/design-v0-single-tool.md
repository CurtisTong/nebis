# 自我迭代闭环 v0 设计（记忆 + 技能 + 预设 · N任务+定时 · 只审高风险）

> 依据：你的三个拍板 —— ① 范围含**预设** ② 触发用 **N 任务 + 定时** ③ 人审只审**高风险**
> 前置调研：[self-iterating-agent-调研与决策清单.md](./self-iterating-agent-调研与决策清单.md)
> 状态：设计稿（未落地任何自动写入）

---

## 0. 结论先行

**三层拼装，不要从零自建。**

| 层 | 现状 | v0 动作 |
|---|---|---|
| **记忆** | dsh-mnemon 已装：runtime（热，7 条）+ Documents（冷，33 篇）+ auto-capture 策略（默认 disabled） | 打开 auto-capture，别自己写 |
| **技能** | **dsh-mnemon-source-skills v0.5.20 已装**，自带"回合复盘 → 建议 → 写新 SKILL.md → 与当前版本回测 → 你采纳"，含版本哈希、用例、ledger；**自进化默认关闭** | **打开它**，这是最容易被重复造轮子的一块 |
| **预设** | 无现成闭环 | 唯一需要自建的部分，v0 只出提案+读数，不自动落地 |
| **调度/台账** | 无 | 薄壳：N 任务计数 + 定时批 + 风险分级 + 三态台账 |

一句话：**A/B 两层买现成，C 层自己造，D 层写 200 行薄壳。**

---

## 1. 三个决策 → 参数

| 你的决策 | 落成参数 | 备注 |
|---|---|---|
| 范围含预设 | `scope = [memory, skill, preset]` | 预设永远 `risk=high`，无例外 |
| N 任务 + 定时 | `N = 5`；`daily_batch = 22:00`；`weekly = 周日 21:00` | 两条通道共用队列，先到先跑 |
| 只审高风险 | `auto_merge_risk = [low]`；`human_gate_risk = [high]` | 低风险自动 → 但必须带 **T+7 回滚** + **周报事后审计** |

---

## 2. 现成能力盘点（先把这块钉死）

`dsh-mnemon-source-skills`（`~/.dsh/profiles/web/node_modules/dsh-mnemon-source-skills`，v0.5.20）已提供：

| 能力 | 细节 | 对应本文哪一段 |
|---|---|---|
| 回合复盘 | 对话结束后台复盘，寻找"多次纠正 / '以后都这样做' / 工具失败 / 可复用流程" | L2 信号（**已覆盖 Q1 的 S1/S2**） |
| 建议可溯源 | 每条建议标出它依据的**步骤编号** | 防自证 |
| 草案生成 | 任务 Agent 写新 `SKILL.md` | L2 |
| 回测 | 与当前版本对比打分，用例来自复盘/对话/手写；图像用例记 **Not measured** | L4 |
| 采纳 | **默认手动**；可显式开自动采纳，条件是**完整回测不退步** | L5 |
| 版本 | 每次写入有哈希栅栏，留版本，可回滚 | L5 |
| 扫描路径 | `<project>/.dsh/skills`、`<project>/.agents/skills`、`~/.dsh/skills`、`~/.agents/skills` | 决定产物落点 |
| 设置项 | `allowCreate` / `allowUpdate` / `autoAdopt` / `minConfidence` / `expiry` | L3 风险分级 |
| 数据 | 存本地存储根目录，**不在备份内**；证据中机密已替换 | 备份策略要单独定 |

**本机现状**：`~/.mnemon/` 下只有 `documents/` 和 `runtime/`，`~/.dsh/storages/` 下无 `skills/` 台账 → 说明自进化尚未产生数据，与"默认关闭"一致。

> ⚠️ 这一项**不能由我用 CLI 打开**：`plugin_manager` 只能启停插件，自进化是 dsh-mnemon 的内部设置，需要你在 **插件 → 可组合记忆 → 技能管理** 里点开。这是本设计的第 0 步。

---

## 3. 总体架构

```
                  ┌──────────── L1 采集 ────────────┐
  turn/end ──────▶ compact record (≤300 tok) ──▶ queue.jsonl
                   counter++  ──(≥N)──┐
                                      ├──▶ 触发 A: 立即批（N 任务）
  定时 22:00 ────────────────────────┴──▶ 触发 B: 每日批
                                      │
                  ┌──────────── L2 反思 ────────────▼────────┐
                  │ 独立 agent（新 session，无任务上下文）      │
                  │ 只看：queue 记录 + 现有 MEMORY/SKILL 目录  │
                  │ 产出：proposal JSON（无 evidence 即丢弃）  │
                  └───────────────┬──────────────────────────┘
                                  ▼
                  ┌──────────── L3 风险分级（机械规则）───────┐
                  │ low  → 自动合并（T+7 回滚 + 周报审计）      │
                  │ high → 进 pending，等周报批量人审          │
                  └───────────────┬──────────────────────────┘
                                  ▼
                  ┌──────────── L4 回测 ─────────────────────┐
                  │ 该技能用例 ×1 遍；有争议跑 3 遍取均值       │
                  │ 判据：增益 > 2σ（σ 来自 P1 噪声底）        │
                  └───────────────┬──────────────────────────┘
                                  ▼
                  ┌──────────── L5 合并/台账（三态）──────────┐
                  │ proposed → verified → merged → retired   │
                  └───────────────────────────────────────────┘
```

---

## 4. L1 采集与触发（hook 落点）

### 4.1 记录什么（`queue/YYYY-MM-DD.jsonl`，一行一条）

```json
{"ts":"2026-11-30T16:58:00+08:00","session":"fce12947…","workspace":"…/default-workspace",
 "task":"抽 20 个历史会话做失败信号标注","tokens":{"in":182000,"out":9000},
 "signals":[{"type":"S1","name":"tool_exit_nonzero","n":2,"where":"turn 14"},
            {"type":"S2","name":"user_correction","n":1,"where":"turn 21"}],
 "artifact":{"skills_used":["agent-dev-harness"],"files_written":3},
 "outcome":"partial"}
```

**记录裁剪是硬约束**：单条 ≤300 tokens，只放摘要与信号，**绝不放完整轨迹**（RSI Tax：验证开销会吃掉全部收益）。

### 4.2 信号定义（Q1 的可执行版）

| 级别 | 信号 | 检测方式 | 用途 |
|---|---|---|---|
| **S1 强** | 工具退出码 ≠0；测试/构建失败；命令 not found；同一失败命令 ≥2 次；文件被回滚 | 从 `tool/result` 机械读 | **才允许生成提案** |
| **S2 中** | 用户纠正（"不对/不是这样/重新做/还是不行"）；"以后都这样做" | 关键词 + 位置（下一轮 user message） | 才允许生成提案 |
| **S3 弱** | 无信号（假定成功） | — | 只入回放基线，**不学习** |
| **S0 禁止** | 模型自评"我做得不错" | — | **永不作为证据** |

> 依据：Reflexion 复现显示 binary feedback 下反思是错误放大器（RRR 0.64），改成程序化抽取失败信号后降到 0.10。

### 4.3 触发

| 触发 | 条件 | 实现 |
|---|---|---|
| A · N 任务 | `counter ≥ 5` | 一个监听 `turn/end` 的极小插件：写 queue + 自增 counter；达标后 `agent.followup()` 注入一行"复盘到期"（**不新建 turn 打断用户**） |
| B · 定时 | 每日 22:00 | `schedule_create`（`target: new`），跑批处理 |
| C · 手动 | 用户说"复盘" | 同一个 skill 入口 |

插件只做"记账+计数+一行提醒"，**不做判断**（判断在 L2 独立 agent）。若不想写插件，P0 可先用 git/会话目录的 mtime 兜底，但会丢 turn 粒度。

---

## 5. L2 反思与提案

### 5.1 硬约束（违反即设计失效）

1. **必须新 session / 新 subagent**，不给它干活时的上下文（本机 `lib/ai-review-protocol.md` 已成规：生成方不得自评）
2. **输入只有 queue 记录 + 目标文件清单**，不给完整轨迹
3. **每条提案必须带 evidence 行号**，无 evidence 直接丢弃
4. **一次最多 3 条提案**（有界笔记基线胜过复杂机制）

### 5.2 提案 JSON Schema

```json
{
  "$id": "self-iter/proposal",
  "type": "object",
  "required": ["id","ts","scope","risk","action","target","claim","evidence","status"],
  "properties": {
    "id":       {"type":"string","pattern":"^p-\\d{8}-\\d{3}$"},
    "ts":       {"type":"string","format":"date-time"},
    "scope":    {"enum":["memory","skill","preset"]},
    "action":   {"enum":["add","amend","retire","config"]},
    "target":   {"type":"string","description":"文件路径或 preset id"},
    "risk":     {"enum":["low","high"]},
    "claim":    {"type":"string","maxLength":300},
    "evidence": {"type":"array","minItems":1,"items":{
                  "type":"object","required":["session","step","signal"],
                  "properties":{"session":{"type":"string"},"step":{"type":"integer"},
                                "signal":{"enum":["S1","S2"]},
                                "excerpt":{"type":"string","maxLength":200}}}},
    "patch":    {"type":"object","properties":{"before":{"type":"string"},"after":{"type":"string"}}},
    "replay":   {"type":"object","properties":{
                  "cases":{"type":"integer"},"runs":{"type":"integer"},
                  "baseline":{"type":"number"},"candidate":{"type":"number"},
                  "sigma":{"type":"number"},"verdict":{"enum":["improved","tie","regressed","not_run"]}}},
    "cost":     {"type":"object","properties":{"tokens":{"type":"integer"},"usd":{"type":"number"}}},
    "status":   {"enum":["proposed","verified","merged","rejected","rolled_back","retired"]}
  }
}
```

---

## 6. L3 风险分级（"只审高风险"的可执行定义）

**这是整套设计的裁判规则，必须是机械的、不可被 agent 修改的。**

| 变更 | 风险 | 处理 |
|---|---|---|
| 新增一条记忆（不覆盖、不改既有条目） | **low** | 自动合并 + T+7 回滚 |
| 修正既有记忆条目 | **high** | 人审（会抹掉真实偏好） |
| 新增一个技能（且描述总预算未超、回测不退步） | **low** | 自动合并 + T+7 回滚 |
| 修改既有技能正文 | **high** | 人审 |
| 删除 / 退役技能 | **high** | 人审（污染不可逆） |
| **任何 preset / prompt / 工具 / 模型路由改动** | **high（无例外）** | 人审 + 必须先有回放读数 |
| **任何改判据 / 阈值 / 预算 / 本风险表本身** | **禁止** | 提案直接拒绝并记 `rejected:rule-tampering` |

**自动升级为 high 的触发器**（任一命中即降级为人审）：

- `minConfidence` 未达标
- 回测未跑，或 `verdict ∈ {tie, regressed}`
- 目标技能在最近 3 个会话被使用过（动热门技能）
- 技能数量将 > **15**，或技能描述总预算 > **上下文 1%**（Anthropic 预算；202 个技能会掉 21%）
- 提案触碰 `~/.dsh/profiles/*/cordis.patch.yml`

> **为什么 low 可以自动**：这三条依据——① mem0 的"只 ADD"实践；② Claude Code memory 的 200 行硬顶 + 后台合并；③ 审批疲劳实测（连续 20 次批准后 88–92% 盲批）。低风险自动 + 事后审计，比逐条人审**更安全**，因为人会盲批。

---

## 7. L4 回放集怎么攒（Q2/Q3 的答案）

### 7.1 选例标准（从 238 个历史会话里挑）

同时满足才入集：

1. 任务**可复述**（一句话能重写 prompt）
2. 结果**可机械验证**（有测试命令 / 构建 / 文件产出可 diff）
3. 出现过 S1 或 S2 信号（失败过才有改进空间）
4. 不依赖当时的临时凭据/内网状态（否则不可重放）

### 7.2 任务卡格式（`replay/tasks/<id>.json`）

```json
{"id":"rt-001","source_session":"…","workspace":"…",
 "prompt":"修复 scripts/x.py 在 Python 3.9 下的 f-string 语法错误",
 "verify":{"cmd":"./run-tests.sh","expect_exit":0},
 "difficulty":"easy","tags":["bugfix"],"split":"build"}
```

- **build 集 10 例**（可见，用来跑回测）
- **holdout 集 10 例**（不看，只用于季度"有/无沉淀"对照）
- 每例至少 1 条机械验收命令

### 7.3 噪声底（P1 必须先做，否则后面所有数字都不可信）

对每个 build 例**跑 3 遍**，记录 pass/score → 得到 `μ` 与 `σ`。

**采纳判据**：`candidate − baseline > 2σ`，否则记 `tie`，不合并。

> 依据：Resolution Hypothesis 的选择准确率 49.7%±1.9 与 Phantom Gains 的测量伪影——没有噪声底的"+5%"无法与随机区分。

### 7.4 预算（D6 的 10% 线）

| 项 | 单次成本（估） | 上限 |
|---|---|---|
| 单任务记录 | ≤300 tokens | 硬顶 |
| 一批反思（5 条记录） | ~3k in / 2k out | ≤ 任务总开销 10% |
| 一次回测（5 用例 ×1 遍） | ~30k | 仅在有提案时跑 |
| 周回放（10 例 ×3 遍） | ~900k | **每周日一次，超预算顺延** |

统一闸门：`budget/weekly.json` 记录本周已花；超过上周任务 token 的 **10%** 即暂停回测（保留采纳）。

---

## 8. L5 合并与台账

### 8.1 三态（直接抄 `agent-dev-harness` 的口径）

| 状态 | 含义 | 判定 |
|---|---|---|
| `proposed` | 已登记（提案存在） | 文件存在即算 |
| `verified` | 已接线（跑过回测且有读数） | 有 `replay.verdict` ≠ `not_run` |
| `merged` | 已行使（合并后**被真实任务消费过**） | 该记忆/技能在后续会话中被检索或加载 ≥1 次 |

> "零消费 = 未行使"——这条正是你自己项目里写的 `零拦截 = 未行使；只被自己读 = 未行使`。

### 8.2 T+7 回滚（低风险自动的安全网）

自动合并的每条提案在 `merged` 后 7 天内，若出现任一条即自动回滚：

- 该技能/记忆在 7 天内**零检索**
- 使用它的会话出现新的 S1 失败，且失败点与提案声称修复的点相关
- 周报审计时人工标记"有害"

### 8.3 周报（唯一的人审界面，10 分钟）

```markdown
# 2026-W48 自迭代周报
## A. 待批高风险（3）
   - p-20261130-002 改 agent-dev-harness/SKILL.md §4 …（回测 +2 例，Δ=+0.08 < 2σ=0.12）→ 建议拒
## B. 已自动合并，待事后审计（5）
   - p-20261128-001 新增记忆"mvn 3.6.3 必须配 JDK8" → 已被消费 4 次 ✅
## C. 已回滚（1）
   - p-20261126-003 新增技能"xxx" → 7 天零检索，自动退役
## D. 读数
   - 本周提案 9 / 自动合并 5 / 人审 3 / 拒绝 1
   - 回测预算消耗 62%，噪声底 σ=0.041
```

人审动作只有三个键：`采纳 / 改写 / 丢弃`，**批量**。

---

## 9. 预设层专项（唯一自建，且 v0 不落地）

预设的问题：**影响全部 session，且无法回放到旧会话**（会话固化了启动时的插件修订）。

### 9.1 三条可行路径（按可信度排序）

| 路径 | 做法 | 本机可行性 |
|---|---|---|
| **A · headless + patch 覆盖** | `dsh --patch ./proposal.yml headless "<回放任务>"`，用 patch 携带预设改动，对比读数 | ⚠️ **实测受阻**：当前会话沙箱下 `dsh headless` 报 `EPERM: ~/.dsh/profiles/headless/cordis.yml`，需 full-access 或你在终端手动跑 |
| **B · 新 session 对照** | 建两个新 session，一个用现预设、一个用候选预设，跑同一任务 | ✅ 可行但贵，且不可重复（对话不可复现） |
| **C · 人工影子** | 先只写提案 + 人工读 diff，不做 A/B | ✅ v0 采用 |

### 9.2 v0 规则

- 预设提案**永远 `risk=high`**，永远不自动合并
- 提案必须附：改了什么、影响面（哪些 session 类型）、预期收益、回滚方式
- 至少积累 **3 条真实读数**（路径 A 或 B）才允许合并
- 合并 = 改 `cordis.patch.yml` 或安装 bundle，属 full-access 操作，**只能你本人执行**

> 诚实结论：**预设层在本机 v0 阶段无法闭环**，只能做到"提案 + 让人判断"。这符合社区证据——拓扑/编排层的宣称增益在独立复现里基本消失（DGM 43.1% vs 其初始 56.5%）。

---

## 10. 目录与文件清单

```
~/.dsh/storages/self-iter/          # 数据层（不进 context、不随备份）
├── queue/2026-11-30.jsonl
├── counter.json
├── proposals/{pending,approved,rejected,merged,rolled_back}/
├── ledger.jsonl                    # 三态台账
├── replay/tasks/*.json             # 回放任务卡
├── replay/runs/*.json              # 回测读数 + 噪声底
├── budget/weekly.json
└── reports/2026-W48.md

~/.agents/skills/self-iter/         # 唯一新增技能（执行入口）
├── SKILL.md                        # /self-iter reflect|audit|replay|report
└── references/
    ├── risk-rules.md               # 第 6 节的风险表（只读，禁止 agent 改）
    ├── proposal.schema.json
    └── weekly-report.template.md
```

**插件（可选，P2 再做）**：监听 `turn/end` 的薄插件，只写 queue + 计数 + 一行提醒。约 80 行。

---

## 11. 分阶段与验收（三态）

| 阶段 | 周期 | 做什么 | 验收（必须是"已行使"而非"已登记"） |
|---|---|---|---|
| **P0** | 2h | ① 你打开 mnemon 技能自进化 ② 配 `autoAdopt=false`、`minConfidence` 中档 ③ 建目录 ④ 写 3 张回放卡 | 技能页出现**第一条真实建议**（proposed） |
| **P1** | 1 周 | 采集 + 信号验证：20 个历史会话人工标注，比对 S1/S2 命中 | 产出命中率/误报率读数；noise floor σ |
| **P2** | 2 周 | 记忆+技能 low 自动合并 + T+7 回滚 | ≥1 条自动合并被**消费**（merged→行使）；≥1 条被回滚 |
| **P3** | 3–4 周 | 预设影子回放（路径 A 或 B） | 一次完整 A/B 读数（含 2σ 判据） |
| **P4** | 季度 | 有/无沉淀对照（holdout 10 例） | 对照报告：增益是否 > 2σ |

**任一步的"完成"标准**：产出可复核记录（脚本输出/读数文件），不是"文件写好了"。

---

## 12. 参数表（默认值）

| 参数 | 默认 | 说明 |
|---|---|---|
| `N_TASKS` | 5 | N 任务触发 |
| `DAILY_BATCH` | 22:00 | 每日批 |
| `WEEKLY_REPLAY` | 周日 21:00 | 回放 + 周报 |
| `MAX_PROPOSALS_PER_BATCH` | 3 | 有界 |
| `AUTO_MERGE_ROLLBACK_DAYS` | 7 | T+7 回滚 |
| `MIN_CONFIDENCE` | `medium` | 低于此 → high |
| `MAX_SKILLS` | 15 | 活跃技能上限 |
| `SKILL_DESC_BUDGET` | 上下文 1% | 描述总预算 |
| `BUDGET_RATIO` | 10% | 迭代开销/任务开销 |
| `SIGMA_MULTIPLIER` | 2.0 | 采纳判据 |

---

## 13. 明确不做

1. **不自建技能管理层**——mnemon 已有，重复造等于负收益
2. **不做权重/训练**——无意义
3. **不让 agent 自改代码或改自己的判据**——DGM 式刷分
4. **不做逐条人审**——审批疲劳实测 88–92% 盲批
5. **不追"每次任务都复盘"**——RSI Tax 证明会亏
6. **不在 v0 自动落地预设**——无法回放，风险不可控

---

## 14. 待验证清单（我无法在本机替你确认的）

| # | 事项 | 阻塞点 |
|---|---|---|
| V1 | 技能自进化开启后的实际复盘频率与建议质量 | 需你在 UI 点开，观察 3 天 |
| V2 | `dsh headless --patch` 能否作为预设 A/B 通道 | 当前沙箱 `EPERM`，需 full-access 或终端手跑 |
| V3 | mnemon 技能数据目录位置（是否在 `~/.dsh/storages` 之外） | 开启后才会生成，届时定位 |
| V4 | 你的模型路由对"独立评审"的可用性（换模型还是同模型换 session） | 需确认有几个可用 provider |
| V5 | 信号关键词的中文误报率 | P1 标注得出 |
