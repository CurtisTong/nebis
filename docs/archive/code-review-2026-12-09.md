# 代码审查：P0–P3 落地改动（`86252be`…）

> **归档文档**：本文为历史记录，不再维护；当前行为以 [当前文档索引](../README.md)、源码和测试为准。

> 审查范围：`86252be`（重复运行即选择证据 + P1/P2/P3 主体）、`ce786ae`（验收缺口）、`139537d`（`min_effect` 校验）三个提交，以及本次审查中新增的修复。
>
> 验证方式：逐行读 diff；对可疑边界做可复现实验（临时存储库 + 沙箱 `HOME`）；跑 `npm test`。
>
> 结论：**1 个高优先级缺陷（已修复）、2 个中优先级（1 修复、1 留作产品决策）、若干低优先级观察**。核心判定逻辑（`runBlocker` 抽取、`replayRunHistory`、`hydrateReplay` 派生字段）语义正确，且沿用既有的「派生值不信任提案文件」模式。

---

## 一、结论汇总

| # | 级别 | 位置 | 问题 | 状态 |
|---|---|---|---|---|
| F1 | **高** | `proposal.mjs` 重复提案计数 | 用 `target` 当主体，而记忆提案的 `target` 恒为 `memory.jsonl`：三条无关主张被拒后，第四条全新主张被升为高风险 | **已修复** |
| F2 | 中 | `json-contract.mjs` | `proposal list` 的 `notes` 总会输出，却只在 `allowed` 里；契约应当把它列入 `required` | **已修复** |
| F3 | 中 | `replayRunHistory` 分组 | 分组键含 `taskHash`，**改一个字段即可把计数重置**（实测 `description` 一行让 attempt 从 3 回到 1） | **已修复**（按卡片 id 分组；复制卡片由 `card-copy` 拦截；跨卡提示进 `list`/`show`） |
| F4 | 低 | `cli.mjs` `replay run` | 每次运行都扫整个 `runs/` 目录（O(n)）；实测 401 条运行 0.05 s，可接受 | 已优化（`--json` 跳过） |
| F5 | 低 | `proposal show` | 展示的是 propose 时存下的 `selection`/`repeatRejected`；等待期间新增运行不会反映，accept 时才会重算 | 记录 |
| F6 | 低 | 并发 `gc` | `listReplayRuns` 读取瞬间被 `gc` 删掉的文件会被算成 `run-history-unreadable`，导致一次误升级 | 记录 |
| F7 | 低 | `--examples` | `replay --examples list` 原本不报错（`list` 与默认值相同），语义上仍算误用 | **已修复** |
| F8 | 信息 | `classify` | `min_effect` 只在 `passesGate` 生效，提案在列表里仍显示 `low`，accept 时才以 `gate:below-min-effect` 拒绝 | 有意为之 |

---

## 二、F1（高）：记忆提案的「同一目标」不是同一件事

### 复现

```bash
nebis init
# 三条互不相关的主张，全部 target=memory.jsonl
for i in 1 2 3; do
  propose --file p$i.json      # claim = "unrelated claim $i"
  proposal reject p$i --reason no
done
# 第四条，全新主张
propose --file p4.json         # claim = "a genuinely new claim"
```

修复前：`risk: high`，`escalate: ["repeat-rejected(3)"]`。

### 原因

`repeat-rejected` 的判据是 `entry.target === proposal.target`。技能提案里 `target` 是技能名，可以当主体；记忆提案的 `target` 是固定的 `memory.jsonl`（`validate.mjs` 的 schema 决定），所以它不携带任何身份信息。后果比「多一个告警」严重：记忆 `add` 是唯一被设计成**增量、可单独回滚、可以低风险直接采纳**的改动，把它误升为高风险等于让 `--force` 变成常态，也让 `AUTO_MERGE_MEMORY_ADD` 这条窄路径永远走不到。

### 修复

`proposal.mjs`：技能提案仍按 `target` 比对；记忆提案按主张文本（复用与 `duplicates`/`revives` 相同的归一化：合并空白 + 小写）比对。

```js
if (proposal.scope === 'skill') {
  if (entry.target !== proposal.target) return false
} else if (claimWords(entry.claim) !== wantedClaim) {
  return false
}
```

### 回归

新增 `memory proposals are counted by claim, not by the shared target`：三条无关主张被拒后，第四条保持 `low`；三条**相同**主张被拒后，第四条仍带 `repeat-rejected(3)`。

---

## 三、F2（中）：`proposal list` 的 `notes` 契约

`notes` 是无条件输出的键（无提示时为空数组），但 `json-contract.mjs` 只把它放进 `allowed`。契约的语义是 `required` = 每次成功响应都有；一个脚本可以依赖空数组，但读契约的人无法从 `allowed` 看出这一点。已移入 `required`。

这是本次唯一一处「实现比契约更宽」的地方；`proposal show` 的 `notes` 是条件输出（只有同命令卡才出现），保持 `allowed` 正确。

---

## 四、F3（中，已修复）：卡片轮换可重置计数

`replayRunHistory` 原分组是 `taskHash + candidateHash + targetHash`。代理若在两次运行之间改任务卡，`taskHash` 变化 → 新分组 → `attempt` 回到 1。实测：同一张 `rt-a` 连跑两次得到 `attempt 2 of 2`，给卡片加上 `"description": "notes for humans"`（不影响任何命令）后第三次运行**没有** attempt 行，提案里 `selection.attempt = 1`、`taskChanged = false`，`run-selected` 完全消失。

关键点在 `taskHash` 不是身份：它是卡片**全文**的哈希，加一个注释字段就变，而「跑起来的东西」一个字节都没变。守卫因此只挡得住手滑的重跑。

**修复（B + D）**：

- **B**：分组改成「卡片 **id** + 候选正文 + 基线正文」。改卡片不再重置计数；写一张**新卡**才是一次新测量。选 id 而不是全文哈希，是因为「同一张卡改了命令再跑」本来就该由人看一眼（旧运行也已被 `replay-task-changed` 判为失效），而「加个注释字段就能归零」是不可接受的。
- **D**：`proposal show` 现场统计同一个（候选正文, 基线正文）被哪些卡片测过，多张时打印一行只读提示（不升级）——两张卡测同一个正文也可能是在测这次改动的两个方面，只有审阅者能分辨，所以给证据而不是给判定。同一计数也进了 `proposal list` 的方括号（`[measured-by-2-cards]`），用的是提案里存下的快照（`accept` 会重新 hydrate）。

实现 D 时踩到一个自己挖的坑，记在这里：`otherCards.slice(0, 3).map(oneLine)` 会把数组下标当作 `oneLine(value, max)` 的 `max`，于是第二个卡名被截成 1 个字符、第三个截成 2 个字符（实测输出 `(rt-c1, r, rt, +1 more)`）。已改为显式箭头函数，并加了一条断言「四个卡名完整、第五个进 `+1 more`」的测试——只测一个卡名的用例恰好看不出这个问题。

**仍然保留的口子（已二次收紧）**：新建一张卡本身不会重置计数，但**复制**一张卡会让 attempt 回到 1。实测三张内容相同的卡、引用第三张运行 → `attempt 1/1`、`risk: low`、`accept` 不带 `--force` 直接 `exit=0`，也就是说 B+D 之后这条路仍然能免审通过。

于是补了 **E（`card-copy`）**：判据来自运行记录本身，不需要读卡片文件——同一正文 + 同一「测量定义」（两条命令、`score`、`runs`、`executor`、两边 `cwd`）被 **>1 个卡片 id** 跑过 → `card-copy(<cards>)` 升级为高风险。实测：

| 场景 | 结果 |
|---|---|
| 三张内容相同的卡，引用第三张 | `risk: high`，`card-copy(rt-a, rt-b)`，`accept` 不带 `--force` → `exit=3` |
| 两张卡测同一正文的**不同**方面（命令不同） | `risk: low`，无升级，列表显示 `[measured-by-2-cards]` |

老 store 里没有 `candidateHash` 的遗留运行被排除在判定之外（`none:none` 会把无关的旧测量并成一组）。同时把 D 的提示补进了 `proposal list` 的方括号（`[measured-by-2-cards]`），批量审阅不需要逐份打开。

剩下的口子才是真正无法在本地关闭的：**一个从不复制的、全新的、命令也不同的卡**——但那已经是「另一项测量」，而「两次不同测量各自 improved」是正常工程实践，不是挑选。

---

## 五、其余观察

- **F4**：`replay run` 为了打印 attempt 行会 `listReplayRuns` 整目录。实测 401 条运行 0.04–0.05 s，可以接受；本次已让 `--json` 跳过这次扫描（该行只是文本视图的提示，脚本读的是 payload）。
- **F5**：`proposal show` 打印的是提案文件里存的 `selection` 与 `repeatRejected`，是 propose 时刻的快照；等待期间新增的运行/拒绝不会反映到展示里。accept 用 `hydrateReplay` 重算，因此**判定不会错**，只是展示会旧。与 `candidateVerified` 等字段的处理一致，不单独修。
- **F6**：`listReplayRuns` 在 `readdir` 与读取之间若撞上 `gc --write` 删除文件，会把该文件计为 unreadable，进而 `run-history-unreadable(n)` 升级。方向安全（多问人一次），窗口很窄；`gc` 需要人跑，不常见。
- **F8**：`min_effect` 不进 `classify`，与 `below-noise-floor` 同类——它在 accept 阶段以 `gate:below-min-effect` 拒绝，提案列表仍显示 `low`。这是既有模式（风险分类只看来源与结构，不看测量强弱），README 已写明。
- **遗留运行**：没有 `taskHash` 的旧运行会落到 `none` 分组。由于 `hydrateReplay` 会先校验 `run.target === proposal.target`，同组实际上被限制在同一技能内；只有当「同一技能的两次旧运行」被引用较晚那条时才会触发，方向安全。
- **同命令提示**：`baseline.cmd === candidate.cmd` 只是提示，不是证明（两条命令相同但 `cwd` 不同可以给出不同结果）；注释与 README 都写了这一点，措辞没有过度承诺。

---

## 六、复核过的正确点

- `runBlocker` 抽取保持原语义：先 `command-did-not-run` 后 `command-failed`，两个标签与原因串格式不变；既有测试（`a command that never ran is diagnosed…`、`a number printed by a failing command…`）全绿。
- `classify` 仍是纯函数：`selection` 由 `hydrateReplay` 派生后挂上，与 `candidateVerified`/`taskChanged` 同一模式；提案文件里手写的 `replay.selection` 会被整体覆盖，不能用来「自证是第一次」。
- `replayRunHistory` 的可用运行过滤（排除从未执行/命令失败）方向正确：修好环境再跑不会被算成第二次尝试。
- `propose` 在写盘前计算 `repeatRejected` 并持久化，`accept` 重新 `hydrate` 判定，二者不会互相矛盾。
- 新测试确定性良好：`false`/`true` 与计数器文件都不依赖时钟或网络。

---

## 七、验证

```bash
npm test
# smoke 345 passed / plugins 21 / malformed 29 / publish 27 / analytics-format 8 /
# registry 14 / ledger 24 / ledger-cli 15  → 483 passed, 0 failed, exit 0
# （publish 与 malformed 两套来自同一工作区里并行进行、不属于本次审查的改动）
```

F1 的手工复现（沙箱 `HOME`，避免读到本机 `~/.nebis`）：

```bash
HOME=/tmp/sbx nebis init
# 三条无关记忆主张 → 拒绝
# 第四条全新主张：risk low，repeat None（修复前为 high / repeat-rejected(3)）
```

> 注：审查期间工作区同时存在另一处**未提交**的 opencode 2.5.0 适配改动（`packages/opencode/`、`src/adapters.mjs`、`test/plugins.mjs`），不是本次审查对象，也未随本次提交；它导致过两次并发的测试运行相互干扰，最终绿跑是在它落地后完成的。
