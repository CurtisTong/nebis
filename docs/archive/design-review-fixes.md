# 落地方案推演与设计：审查优化点

> **归档文档**：本文为历史记录，不再维护；当前行为以 [当前文档索引](../README.md)、源码和测试为准。

> 本文是 [`review-deepseek-2026-12-09.md`](review-deepseek-2026-12-09.md) 的设计稿：先推演，再定方案，最后给实施顺序。
>
> **状态**：设计稿，未改动任何代码。基线 `main` @ `864d0bb`（复核期间已前进到 `f35982b`，只动版本号与 release 工作流）。
>
> **范围**：复核确认的 6 个优化点。P0 需要真正的设计（新判定、新标签、新测试），P1 是文档与定位，P2/P3 是小改动。排序原则只有一条：**先用现有数据、先不动信任模型**。

---

## 0. 顺序与理由

| 顺序 | 项 | 为什么排这里 |
|---|---|---|
| 1 | P0 重放运行的选择偏差守卫 | 唯一一个「现有门禁拦不住、且不需要新状态」的缺口；数据已在 `replay/runs/` |
| 2 | P1 定位首屏与验证矩阵对齐 | 纯文档；决定了别人怎么理解 P0 之外的一切 |
| 3 | P1 采用路径写进 README | 纯文档；降低首次使用门槛 |
| 4 | P2 批内多重比较提示 | 只改输出，不改判定 |
| 5 | P2 重复提案计数 | 新标签，但数据已在 `proposals/rejected/` |
| 6 | P2 任务卡模板 + 形状提示 | 采用体验；`replay --examples` 只读 |
| 7 | P3 效应量可选门槛 | 产品取舍，默认关闭 |

---

## 1. P0 — 重放运行的选择偏差守卫

### 1.1 一句话

**同一次「卡片 + 候选正文 + 基线正文」的多次测量里，只有第一次可以免审；引用第 k 次（k>1）的提案升级为高风险，需要人 `--force`。**

### 1.2 威胁模型

| 角色 | 能做什么 | 不能做什么 |
|---|---|---|
| 反射会话里的代理 | 任意次 `replay run`；写提案 JSON 交给 `propose`；读仓库里的任何文件（包括任务卡） | 改 `config.json`（`rule-tampering`）、改风险规则、伪造 `candidateHash`（内核自己算）、伪造运行文件（内核写） |
| 人 | 写任务卡、跑 `accept`、`--force` | —— |

关键点：**代理不需要伪造任何字段**。它只需要多跑几次，挑一次好看的。

### 1.3 推演：一次不需要伪造的 p-hacking

| 步 | 动作 | 内核看到什么 |
|---|---|---|
| 1 | 代理在反思批次里看到 S1（某个测试失败） | 一条真实记录 |
| 2 | 它写一个 skill `add` 提案：候选正文放进 `.nebis/replay/candidates/foo.md`，任务卡 `rt-foo` 的 `candidate.cmd` 读这个文件跑测试 | 提案与卡都是合法输入 |
| 3 | `replay run rt-foo` | 结果 `tie`（真实收益还没出现，或者这本来就是噪声） |
| 4 | 再跑两次 | 其中一次偶然 `improved`（零效应下单次概率 ≈ 5.8%，见下表） |
| 5 | 提案引用第 3 次运行 | `candidateHash === sha256(patch.after)` ✓；`verdict: improved` ✓；`runs: 3` ✓；`taskHash` 未变 ✓ |
| 6 | `classify()` | `low` —— 所有它查的东西都没问题 |
| 7 | `proposal accept` | 无需 `--force`，规则写入技能库，之后每个会话都加载 |

第 6 步不是 bug：**门禁问的是「这个数字是否来自一次可验证的运行，且仍对应当前正文」**（README:150），它从不问「你是不是跑了很多次才挑出这一次」。这就是缺口。

**量化**（零效应，3+3 样本，df≈4，单次单侧 p≈0.058）：

| 跑了几次 | 至少一次 `improved` 的概率 |
|---|---|
| 1 | 5.8% |
| 2 | 11.3% |
| 3 | 16.4% |
| 5 | 25.9% |
| 10 | 45.0% |
| 20 | 69.8% |
| 50 | 95.0% |

`2 SE` 门禁的设计意图是 5% 左右的误纳率；允许无限重跑后，实际误纳率由「跑几次」决定，而不是由门禁决定。

**加上守卫后**：只有「该分组里的第一次有效运行」可以免审。要免审地放进一条噪声规则，第一次就必须恰好 `improved` —— 回到 5.8%。之后的每次尝试都带 `run-selected(k/n)`，需要一个人签字。**守卫不消灭误报（那是 α 的定义），它让「重复尝试」变得可见。**

### 1.4 为什么不在 `replay run` 里拦

- 重复运行本身是正当的：机器抖动、修环境、加样本量（`--runs`）、容器首次拉镜像失败。
- 运行是**测量**，不是提案。在测量阶段拒绝，会把「再测一次」这件正常事变成错误。
- 判定属于「要不要人看」，属于风险层（`classify`），不属于执行层。

所以：**运行照常记录，判定在 `propose`/`accept` 时做。**

### 1.5 数据源对比

| 方案 | 数据 | 优点 | 缺点 | 结论 |
|---|---|---|---|---|
| **A 运行目录推导** | `replay/runs/*.json` | 零新状态；用 `ls`/`jq` 就能自行核对；accept 时重算，等待期间新出现的运行会被算进去 | 受 `REPLAY_RETENTION_DAYS`（90 天）窗口限制；每次 propose/accept 解析一遍 runs | **采用** |
| B ledger 计数 | `ledger.jsonl` 的 `replay:run` | 无保留策略，不会被 gc 重置 | 现有事件只有 `id/task/verdict`，没有 `taskHash`/`candidateHash`/`targetHash`，无法分组；补字段是 schema 变更 | **2026-12-11 已补**：事件加这三个字段，`nebis replay` 增加 `ledger` 块（按测量分组）与 `pruned`（账本里有、`replay/runs/` 已没有的条数）。仍然只报告，不改变 A 的判定路径 |
| C 专用计数器文件 | `.nebis/replay/attempts.json` | 便宜、可跨窗口 | 派生状态与证据分离，损坏后无法与运行文件对账；多一个要维护的不变式 | 不做 |
| D 运行时写入序号 | 运行文件加 `attempt` 字段 | 抗剪枝；`replay` 列表可直接显示 | 读时仍要扫；并发 `replay run` 会算出同一个序号；旧运行没有该字段，仍需推导路径 | 不做（A 已够） |

选 A 的取舍写在明处：**计数只覆盖保留窗口内的运行**。这与项目对 `usage`/`audit` 的既有说法一致（「计数覆盖最近 N 天；更早的被 gc 清理」），也符合「不可读/已清理的证据不能当作不存在，也不能当作存在」的规则——窗口外的运行无法证明，也无法证伪，所以标签只报告窗口内的 k/n，不做更强断言。

### 1.6 判定语义

**分组键** = `taskHash` + `candidateHash` + `targetHash`。

- 三个都来自运行文件，都由内核在运行前写入：卡片内容、候选正文、基线正文。
- **故意不把 `environmentHash` 放进分组**：它含 `pathHash`，改一下 `PATH` 就能重置计数，把守卫变成摆设。代价是跨机器的两次运行会被算进同一组（安全方向：多升级，不少升级）。
- 换卡片 → `taskHash` 变 → 新组（正当的卡片迭代不受影响）。
- 换候选正文 → `candidateHash` 变 → 新组（正当的正文迭代不受影响）。
- 基线正文变了（技能被 amend/回滚）→ `targetHash` 变 → 新组。

**有效运行**：没有 `command-did-not-run(...)`、没有 `command-failed(...)` 警告的运行。从未执行、命令失败、被截断的运行不是测量，不进入计数——否则「修好环境再跑」会被误算成第二次尝试。

**k 与 n**：该组内有效运行按 `finished` 升序排列，被引用运行的 1-based 序号是 k，组内总数是 n。并列时间戳按 id 兜底。

**标签**：

- `run-selected(k/n)`：k > 1 时升级为 high。例如 `run-selected(3/3)`、`run-selected(2/5)`。
- `run-history-unreadable(n)`：`replay/runs/` 里有 n 个文件读不出来时升级。读不了就无法证明这是第一次，按项目既有规则（`ledger` 读不了就停止清理、`usage` 读不了就不判陈旧）升级给人工。

**不变的东西**：低风险仍可免 `--force`；`--force` 仍可覆盖，并在合并记录里写 `risk:run-selected(3/3)`；哈希围栏、`rule-tampering`、`second-control-layer` 照旧不可覆盖。

### 1.7 改动清单

| 文件 | 位置 | 改什么 |
|---|---|---|
| `packages/cli/src/risk.mjs` | `passesGate()` 前 | 抽出 `runBlocker(run)`（现有 `deadSamples` / `failedSamples` 两段内联判断），供多处共用 |
| `packages/cli/src/risk.mjs` | `classify()` 的 `if (proposal.scope === 'skill')` 块 | 读 `proposal.replay.selection`，push `run-history-unreadable(n)` / `run-selected(k/n)` |
| `packages/cli/src/proposal.mjs` | `hydrateReplay()` 末尾 | 调 `replayRunHistory()`，把 `selection` 挂进 `proposal.replay` |
| `packages/cli/src/proposal.mjs` | 新增 `replayRunHistory(scope, citedId, {cwd})` | 扫 `listReplayRuns`，分组、过滤、排序、定位 k |
| `packages/cli/src/cli.mjs` | `replay run` 写完之后 | 打印一行 `selection: attempt k of n …`（只在 n>1 时） |
| `packages/skill/skills/nebis/references/risk-rules.md` | 标签表 | 加两条：`run-selected(k/n)`、`run-history-unreadable(n)` |
| `packages/cli/test/smoke.mjs` | 新增 check | 见 §1.11 |
| `README.md` / `README.zh-CN.md` | 回放一节 | 一句话说明这条规则（双语） |

`classify()` 保持纯函数（不读文件）：历史在 `hydrateReplay` 里算好挂上去，和 `candidateVerified`、`taskChanged` 完全同一种做法（`risk.mjs:390-394` 的注释就是这个模式）。

### 1.8 伪代码

```js
// risk.mjs —— 抽出共用谓词；返回「哪一种坏」，让两个既有标签原样保留
export function runBlocker(run) {
  const warnings = Array.isArray(run?.warnings) ? run.warnings : []
  const dead = warnings.find((w) => typeof w === 'string' && w.startsWith('command-did-not-run('))
  if (dead) return { label: 'replay-command-did-not-run', warning: dead }
  const failed = warnings.find((w) => typeof w === 'string' && w.startsWith('command-failed('))
  if (failed) return { label: 'replay-command-failed', warning: failed }
  return null
}

// risk.mjs —— passesGate() 用它替换现在两段内联 find（行为不变）
const blocker = runBlocker(replayRun)
if (blocker) return { pass: false, reason: `${blocker.label}(${blocker.warning})` }

// risk.mjs —— classify()，现有 replay 块内
const selection = proposal.replay?.selection
if (selection) {
  if (selection.unreadable > 0) escalate.push(`run-history-unreadable(${selection.unreadable})`)
  if (selection.attempt > 1) escalate.push(`run-selected(${selection.attempt}/${selection.total})`)
}

// proposal.mjs —— 新增
export function replayRunHistory(scope, citedId, { cwd } = {}) {
  let unreadable = 0
  const runs = listReplayRuns(scope, { cwd, onError: () => { unreadable += 1 } })
  const cited = runs.find((r) => r.id === citedId)
  if (!cited) return { attempt: 1, total: 0, unreadable }
  const group = (r) =>
    [r.taskHash, r.candidateHash, r.targetHash].map((v) => (typeof v === 'string' ? v : 'none')).join(':')
  const measured = runs
    .filter((r) => group(r) === group(cited) && runBlocker(r) === null)
    .sort((a, b) => String(a.finished ?? a.id).localeCompare(String(b.finished ?? b.id)))
  const index = measured.findIndex((r) => r.id === citedId)
  return { attempt: index < 0 ? 1 : index + 1, total: measured.length, unreadable }
}

// proposal.mjs —— hydrateReplay() 末尾
proposal.replay = { ...existingFields, selection: replayRunHistory(scope, runId, { cwd }) }
```

### 1.9 边界与失败模式

| 场景 | 行为 | 理由 |
|---|---|---|
| 同一张卡、同一正文，第一次运行就 `improved`，只引用它 | k=1，无标签 | 没有选择发生 |
| 第一次 `tie`，第二次 `improved`，引用第二次 | `run-selected(2/2)` → high | 正是要抓的形态 |
| 第一次 `command-did-not-run`，第二次成功 | 第一次不计，k=1 | 坏运行不是测量 |
| 换了候选正文再跑 | 新组，k=1 | 正文变了，测的是别的东西 |
| 编辑了任务卡再跑 | 新 `taskHash`，新组 | 卡变了，旧数字属于另一张卡；`replay-task-changed` 已在管 |
| `runs/` 里有文件损坏 | `run-history-unreadable(n)` → high | 无法证明这是第一次 |
| 运行已被 `gc` 清理 | 计数只含窗口内；k 可能被低估 | 方向安全（少升级而非多升级）；标签如实只报窗口内数字 |
| 提案等待期间又出现新运行 | `accept` 时重算，按最新历史判 | hydrate 在 accept 已经重跑，同一机制 |
| 两个并发 `propose` 引用同一运行 | 都算 k=1（只读，无状态） | 无竞态可被利用 |
| 运行文件缺少 `taskHash`（旧内核） | 分组键为 `none`，可能与他人同组 | 旧运行本就无法绑定正文，`replay-unverified` 已在管；不额外处理 |
| `targetHash` 为 `null` 的新增技能 | 键里是 `none`，同组仍正确 | add 本来就没有基线正文 |
| 组内 20 次运行、引用第 2 次 | `run-selected(2/20)` | 数字本身就是给人看的信息 |

### 1.10 副作用、兼容与性能

- **不改任何 schema**：`selection` 是 `proposal.replay` 里的新可选字段，旧提案没有它 → 不升级（但 accept 会重新 hydrate，届时补上）。
- **提案文件会带上 `selection`**：`propose` 保存时 `writeProposal({...proposal, risk, escalate})` 已经会持久化 `replay` 块，因此 `proposal list` 的方括号里直接出现 `[run-selected(2/3)]`，不需要改渲染。
- **`proposal show` 自动多一行**：它打印 `replay: {…}` JSON，`selection` 在里面。
- **性能**：`hydrateReplay` 原来读 1 个运行；现在多一次 `listReplayRuns`（解析整个目录）。500 次运行 × ~3 KB ≈ 1.5 MB JSON，只在 `propose`/`accept` 发生；验收里加一条「500 次运行的存储库上 `propose` 增量 ≤ 50 ms」。
- **`replay run` 输出**：只在 n>1 时打印 attempt，不改变退出码、不改变 `--json` 形状（新增字段要同步 `json-contract.mjs`）。

### 1.11 测试计划（`packages/cli/test/smoke.mjs`）

| # | 测试 | 断言 |
|---|---|---|
| T1 | 同一张卡跑两次，引用第二次提案 | `propose` 返回 `risk: high`，`escalate` 含 `run-selected(2/2)`；`accept` 不带 `--force` 退出 3 |
| T2 | 同一张卡跑两次，引用第一次 | `risk: low`，`escalate` 不含 `run-selected` |
| T3 | 第一次 `command-did-not-run`，第二次成功，引用第二次 | 无 `run-selected`（坏运行不计数） |
| T4 | 同一张卡、两个不同 artifact，各自跑一次，引用第二次那个 | 无 `run-selected`（新组） |
| T5 | 手写一个损坏的运行 JSON，再提案 | `run-history-unreadable(1)` |
| T6 | `proposal list` / `proposal show` 显示新标签 | 文本含 `run-selected`；`--json` 的 `replay.selection` 有 `attempt`/`total` |
| T7 | `replay run` 第二次时打印 attempt 提示 | stdout 含 `attempt 2 of 2` |
| T8 | `risk-rules.md` 收录两个新标签 | 现有 check（从 `risk.mjs` 解析标签并要求文档存在）自动覆盖，跑通即可 |

反例检查也很重要：**T2 必须证明守卫不会误伤「只跑一次」的常规路径**——这是回归的第一道闸。

### 1.12 验收标准（可执行）

在临时目录里：

```bash
nebis init
# 写一张 number 卡，命令有随机性
nebis replay run rt-x        # 第一次
nebis replay run rt-x        # 第二次：输出 attempt 2 of 2
# 提案引用第二次 → proposal list 显示 [run-selected(2/2)]，risk high
nebis proposal accept <id>  # 退出 3，提示 needs --force
nebis proposal accept <id> --force   # 通过，合并记录含 risk:run-selected(2/2)
```

以及 `npm test` 全绿、`doctor` 无新增缺陷。

### 1.13 明确不做

| 不做 | 为什么 |
|---|---|
| 时间冷却（拒绝后 N 小时不能再提案） | 冷却可以被等待绕过；而且它管的是「提案」不是「测量」。真正的偏差在测量选择，P0 直接管它 |
| 在 `replay run` 阶段拦重复运行 | 重复运行是正当操作；运行是测量，不是提案 |
| 把 `run-selected` 做成不可覆盖的拒绝 | 它是判断而非结构违规。项目里不可覆盖的只有 `second-control-layer` 和哈希围栏 |
| 加配置开关 | 开关会被关掉；要更宽松的人可以用 `--force`，且有记录 |
| 卡片级链式检测**升级**（同一正文换卡多次 → 高风险） | 会把「作者改进卡片」误伤成攻击；改为在 `proposal show` 里**只报告**（见审查结论 §四 D），判不判由人看卡决定 |

### 1.14 残余风险（写在这里，而不是假装没有）

1. **卡片轮换**（已两次收紧，见 `code-review-2026-12-09.md` §四）：原分组用卡片**全文**哈希，加一个注释字段就换一组，计数归 1。现在分组改成卡片 **id** + 候选正文 + 基线正文（改卡片不再重置）；**复制**一张卡会被 `card-copy` 拦住——判据是运行记录里的「测量定义」（两条命令、`score`、`runs`、`executor`、`cwd`）相同却被不同卡 id 跑过。同正文的两张卡只有在测**不同**东西时才正当，那种情况只报告（`proposal list` 的 `[measured-by-N-cards]` 与 `proposal show` 的点名）。剩下的只有「全新且命令也不同的卡」，那已经属于另一次测量。
2. **首跑即 `improved`**：那是 α 本身，任何门禁都拦不住；P0 只保证「重复尝试需要人签字」。
3. **90 天窗口**：等过保留期再试可以重置计数。代价是等待与遗忘，且 `gc` 是人跑的；可接受。

---

## 2. P1 — 定位首屏与验证矩阵对齐

**改什么**：`README.md` 与 `README.zh-CN.md` 第一屏的「支持六个工具」改成带层级的版本，例如：

> 通过一个中立的存储库接入六个工具；能力与验证状态不同：Claude Code（T0，端到端验证）、Codex（T0，钩子未受信）、Cursor（T0，schema 仅文档）、ZCode（T0\*，0.18.0 验证）、opencode（T1，端到端验证）、DeepSeek Harness（T1，端到端验证）。见[能力层级](#能力层级)。

**验收**：只读第一屏的人不会以为 Cursor 与 Claude Code 同等支持；措辞与 README:183-212 的表格一致。

**不做**：不改适配器代码，不改 doctor 输出；GitHub 仓库描述是仓库外设置，单独改。

## 3. P1 — 采用路径写进 README

**骨架**（约 30 行，放在「工作原理」之后）：

| 档位 | 你跑什么 | 内核做什么 | 适合谁 |
|---|---|---|---|
| observe | `init` + 接线，让 hook 采集；不跑 `reflect` | 只入库 | 想先看它会提什么 |
| suggest | `reflect` + `propose`，人工读 `proposal list`，不 `accept` | 生成提案、算风险 | 想先审一遍再决定 |
| enforce（默认） | `accept` + `export --write` | 门禁 + 写入 + 导出 | 正常使用 |
| strict | 技能变更一律 `--force` | 高风险仍要人 | 对自我修改零信任的团队 |

一句话：**档位由人决定，代理不能自切**——档位落在 `config.json`，而它是 `rule-tampering` 保护的。

## 4. P2 — 批内多重比较提示

**在哪算**：`proposal list`（和 `doctor` 的缺陷摘要）里，统计当前待审、需要回放门禁的提案数 m。

**输出**：

```
note: 3 pending skill proposals were each judged on their own; judging several at
once raises the chance that at least one is noise.
```

**为什么不在 CLI 里算精确 FWER**：需要 t 分布 CDF，且依赖样本量；一个「≈16%」的假精度比一句准确的话更糟。精确数字放文档（复核报告 §3.4），CLI 只做提醒。

**不做**：不改门禁阈值，不做 Bonferroni 自动校正（会改变已有运行的判定语义）。

## 5. P2 — 重复提案计数

**数据**：`proposals/rejected/`（永不清理）+ `rejectedAt`。

**规则**：`propose` 时统计同 scope、同**主体**在审计窗口（`AUTO_MERGE_ROLLBACK_DAYS`，默认 7 天）内被拒的次数；≥3 → 升级 `repeat-rejected(n)`。主体在技能提案里是 target（技能名），在记忆提案里是主张文本——记忆提案的 `target` 恒为 `memory.jsonl`，按 target 计数会把三条无关主张算成一次重复。

**边界**：跨 target 不合并（不同技能是不同的事）；被回滚的不算（回滚是「曾经通过、后来失效」，与反复被拒不同）。“近”与 `audit` 用同一个窗口，否则同一个词在两处含义不同；`rejectedAt` 优先、没有则用提案的 `ts`，两者都解析不出来就**不计入**——一份没有日期的旧副本无法证明它还在窗口内，猜一下要么掩盖一次重复、要么凭空造出一次。

**验收**：连续三次被拒后第四次提案显示 `repeat-rejected(3)`；第四次仍可提（高风险管理，不是拒绝）。

## 6. P2 — 任务卡模板 + 形状提示

**模板**：`packages/cli/builtin/replay-tasks/` 放 3 张卡（`number` / `exit` / `docker`），新增只读命令 `nebis replay --examples` 打印到 stdout，并提示「复制到 `.nebis/replay/tasks/` 后改成你的命令」。

**为什么不随 `init` 落盘**：任务卡是信任根，由人放进存储库。`init` 自动写卡等于内核替人写了测量定义。

**形状提示**：`proposal show` 的 `measured:` 行之后，若 `baseline.cmd === candidate.cmd`，加一行：

```
note: baseline and candidate are the same command — this run measures nothing about the change
```

只报告这一种**可判定**的情况。不猜「命令有没有读 artifact」——那既非必要也非充分（`measuredCommands` 的注释已经把这个理由写清楚了）。

## 7. P3 — 效应量可选门槛

**字段**：任务卡 `min_effect: <number>`（绝对增益），默认不设。

**判定**：`number` 卡在现有 `delta > k·SE` 之外，若卡片声明了 `min_effect` 且 `delta < min_effect` → gate 拒绝 `below-min-effect(delta=…, min=…)`。

**边界**：只对 `number` 卡；`exit` 卡没有「效应量」概念；默认不设以免误伤真实的小改进。

---

## 8. 实施顺序与 PR 切分

| PR | 内容 | 依赖 | 验收 |
|---|---|---|---|
| 1 | `runBlocker` 抽取（纯重构，无行为变化） | 无 | `npm test` 全绿 |
| 2 | P0：`replayRunHistory` + `classify` 标签 + `replay run` 提示 + 冒烟测试 + 双语文档 | PR1 | §1.12 的手工序列 + `npm test` |
| 3 | P1 两处文档（定位首屏、采用路径） | 无 | 阅读验收，无测试 |
| 4 | P2 多重比较提示 + 重复提案计数 | 无 | 各自 1–2 条测试 |
| 5 | P2 模板卡与 `replay --examples` + 形状提示 | 无 | `replay --examples` 可解析；提示只在同命令时出现 |
| 6 | P3 `min_effect` | 无 | 卡片声明与不声明两种路径 |

PR2 是唯一需要 review 判定的：它改变了「哪种提案算低风险」，属于产品语义变化。

---

## 9. 决策与落地状态

设计时留了五个待定项，实现按下面的取值落地（都是设计稿里的推荐值）：

| 决策 | 取值 | 理由 |
|---|---|---|
| 阈值 | **k>1 即升级** | 两次尝试已把误纳率翻倍；`--force` 只是一个参数 |
| 分组 | `taskHash + candidateHash + targetHash`，**排除 `environmentHash`** | `environmentHash` 含 `pathHash`，改 `PATH` 可重置计数 |
| 不可读运行历史 | **升级** `run-history-unreadable(n)` | 与 ledger/usage 的既有处理一致 |
| 配置开关 | **不加** | 开关会被关掉；`--force` 是带记录的逃生口 |
| 首屏措辞 | 一句「层级不同，见能力层级」 | 正文的能力层级表已经足够 |

落地状态（`0.1.7` 之后）：

- P0：`runBlocker` 抽取、`replayRunHistory`、`run-selected` / `run-history-unreadable`、`replay run` 的 attempt 行 —— 已实现。
- P1：双语首屏层级说明、`## 采用路径` / `## Adoption paths`（含“档位由人设定，代理不能自切”）—— 已实现。
- P2：`proposal list` 的 `notes` 批内提示、`repeat-rejected(n)`（审计窗口计数）、`replay --examples` 三张模板卡、`proposal show` 的同命令形状提示 —— 已实现。
- P3：`min_effect`（卡片顶层字段，仅 `number` 卡；跑进 `replayRun.minEffect`，闸门给 `below-min-effect`）—— 已实现。

## 10. 收尾验证（本次补齐的护栏）

P1/P2/P3 落地后，用一轮“验收对齐”把规格与实现之间的缝补上：

| 项 | 补了什么 |
|---|---|
| JSON 契约 | `replay --examples` 原先只是复用 `replay` 的 `allowed`，形状没有任何断言；现在它是独立契约条目（`required: ['examples']`）+ 独立探针。 |
| 模板卡 | 除“存在且没写盘”外，断言每张卡的 `id` 与文件名一致、`target` 是可用技能名、`score.type` 合法、`baseline.cmd` 非空；并把 `exit` 卡复制进存储库**真跑一次**，得到 `improved` —— 模板是可执行的卡，不是能解析的 JSON。 |
| `--examples` 误用 | `replay --examples run` 以 `2` 退出（`--examples prints the starter cards and takes no task id`）。 |
| `min_effect` 校验 | `0` / 负数 / 字符串 → `2` 退出；写在 `exit` 卡上 → `2` 退出（“有增益门槛”的承诺不会落空）。 |
| `repeat-rejected` 窗口 | 三次拒绝全部改到 90 天前，第四次提案**不再**带该标签；窗口内三次仍然带。 |
| 文档一致性 | 复核报告里的 `effect-too-small` 更正为实际标签 `below-min-effect`；README 双语各补 3 条（重复拒绝、批内提示、同命令提示），结构计数与翻译校验保持一致。 |

新增冒烟检查共 11 条（`a repeated replay run…`、`a run that never ran…`、`a new candidate body…`、`unreadable run history…`、`proposal list warns…`、`a target that keeps coming back…`、`replay --examples prints…`、`min_effect is refused…`、`a rejection outside the window…`、`a card that asks for a smallest effect…`、`proposal show says a card measures…`）。

---

## 附：本次推演用到的实测数据

在 `/tmp` 的临时存储库里对同一张卡连跑两次，得到两个独立运行文件（`r-mxftd07h-9brhsx`、`r-mxftd0az-5efu4c`），运行记录里的分组字段齐备：

```jsonc
{"id":"r-mxftd07h-9brhsx","task":"rt-flaky","taskHash":"63fd128705e5",
 "candidateHash":null,"targetHash":null,"verdict":"tie",
 "warnings":["few-samples(3/5): …"],"se":0,"delta":2,
 "finished":"2026-12-09T07:35:35.505Z"}
```

`taskHash`、`candidateHash`、`targetHash` 三个字段都在，因此 A 方案（运行目录推导）不需要任何新状态。
